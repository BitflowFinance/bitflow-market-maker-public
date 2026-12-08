import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of PR #14 (commit 49d5276) for aibtc bounty
// mx54l5bq0831646b867f. Drives the real submitWithConfirmation replace-by-fee
// loop for add / swap / small+large withdraw with signing and broadcast
// stubbed and a simulated chain that keeps its own clock (wall time + skew)
// and decides inclusion per tx. Every assertion about the stamped deadline is
// computed from the sign timestamp, so the same file is red on ea8e689
// (bumps re-sign the prepare-time deadline) and green on the fix.
//
// The deadline `(optional uint)` is the trailing function argument in all
// three router calls on both revisions, so tests locate it as args.at(-1)
// rather than via deadlineArgIndex (which does not exist before the fix).

interface SignRecord {
  atMs: number;
  via: 'v6' | 'v7';
  nonce: number;
  fee: bigint;
  functionArgs: unknown[];
  postConditions: unknown;
  postConditionMode: unknown;
}

const signs: SignRecord[] = [];
let txCounter = 0;

interface SimTx {
  txid: string;
  nonce: number;
  fee: bigint;
  signedAtWallMs: number;
  signedAtChainMs: number;
  deadlineChainMs: number;
  sizeCostMs: number;
  status: string;
}

// Simulated chain. `skewMs` is chain-time minus wall-time; `tickAdvanceMs` is
// how much wall/chain time each tx-status lookup consumes (the poll cadence).
// statusFor is consulted only for txs still 'pending'; sticky states
// ('dropped_replace_by_fee', 'success', 'abort*') are returned as stored.
const sim = {
  skewMs: 0,
  tickAdvanceMs: 61_000,
  txSizeCostMs: 0,
  statusFor: null as null | ((tx: SimTx, chainNowMs: number) => string),
  lookupFailures: 0,
  // 1-based ordinals of broadcastTransaction calls the node rejects (e.g.
  // nonce already consumed because the original confirmed in the gap).
  failBroadcastNumbers: new Set<number>(),
  broadcastsAttempted: 0,
  lookups: 0,
  unexpectedFetches: [] as string[],
  txs: new Map<string, SimTx>(),
};

const chainNowMs = (): number => Date.now() + sim.skewMs;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionArgs: unknown[];
      nonce: number;
      fee: bigint;
      postConditions: unknown;
      postConditionMode: unknown;
    }) => {
      signs.push({
        atMs: Date.now(),
        via: 'v7',
        nonce: opts.nonce,
        fee: opts.fee,
        functionArgs: opts.functionArgs,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return {
        __mm: {
          atMs: Date.now(),
          nonce: opts.nonce,
          fee: opts.fee,
          args: opts.functionArgs,
        },
      };
    },
    broadcastTransaction: async (arg: { transaction?: { __mm?: Record<string, unknown> }; __mm?: Record<string, unknown> }) => {
      sim.broadcastsAttempted += 1;
      if (sim.failBroadcastNumbers.has(sim.broadcastsAttempted)) {
        throw new Error('simulated broadcast rejection: nonce already used');
      }
      const meta = (arg.__mm ?? arg.transaction?.__mm) as {
        atMs: number;
        nonce: number;
        fee: bigint;
        args: unknown[];
      };
      for (const t of sim.txs.values()) {
        if (t.nonce === meta.nonce && t.status === 'pending') t.status = 'dropped_replace_by_fee';
      }
      const txid = (++txCounter).toString(16).padStart(64, '0');
      const dl = deadlineValueOf(meta.args[meta.args.length - 1]);
      sim.txs.set(txid, {
        txid,
        nonce: meta.nonce,
        fee: meta.fee,
        signedAtWallMs: meta.atMs,
        signedAtChainMs: chainNowMs(),
        deadlineChainMs: dl === null ? Number.POSITIVE_INFINITY : Number(dl) * 1000,
        sizeCostMs: sim.txSizeCostMs,
        status: 'pending',
      });
      return { txid };
    },
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionArgs: unknown[];
      nonce: number;
      fee: bigint;
      postConditions: unknown;
      postConditionMode: unknown;
    }) => {
      signs.push({
        atMs: Date.now(),
        via: 'v6',
        nonce: opts.nonce,
        fee: opts.fee,
        functionArgs: opts.functionArgs,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return {
        __mm: {
          atMs: Date.now(),
          nonce: opts.nonce,
          fee: opts.fee,
          args: opts.functionArgs,
        },
      };
    },
    broadcastTransaction: async (arg: unknown) => {
      sim.broadcastsAttempted += 1;
      if (sim.failBroadcastNumbers.has(sim.broadcastsAttempted)) {
        throw new Error('simulated broadcast rejection: nonce already used');
      }
      const meta = ((arg as { __mm?: Record<string, unknown> }).__mm ??
        (arg as { transaction?: { __mm?: Record<string, unknown> } }).transaction?.__mm) as {
        atMs: number;
        nonce: number;
        fee: bigint;
        args: unknown[];
      };
      for (const t of sim.txs.values()) {
        if (t.nonce === meta.nonce && t.status === 'pending') t.status = 'dropped_replace_by_fee';
      }
      const txid = (++txCounter).toString(16).padStart(64, '0');
      const dl = deadlineValueOf(meta.args[meta.args.length - 1]);
      sim.txs.set(txid, {
        txid,
        nonce: meta.nonce,
        fee: meta.fee,
        signedAtWallMs: meta.atMs,
        signedAtChainMs: chainNowMs(),
        deadlineChainMs: dl === null ? Number.POSITIVE_INFINITY : Number(dl) * 1000,
        sizeCostMs: sim.txSizeCostMs,
        status: 'pending',
      });
      return { txid };
    },
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      sim.lookups += 1;
      vi.setSystemTime(Date.now() + sim.tickAdvanceMs);
      const m = /\/tx\/0x([0-9a-fA-F]+)/.exec(url);
      if (!m) {
        sim.unexpectedFetches.push(url);
        throw new Error(`unexpected fetchJson url=${url}`);
      }
      if (sim.lookupFailures > 0) {
        sim.lookupFailures -= 1;
        throw new Error('simulated tx-status lookup failure');
      }
      const tx = sim.txs.get(m[1].toLowerCase());
      if (!tx) return { tx_status: 'pending' };
      if (tx.status !== 'pending') return { tx_status: tx.status };
      const status = sim.statusFor ? sim.statusFor(tx, chainNowMs()) : 'pending';
      tx.status = status;
      return { tx_status: status };
    },
  };
});

// The `(optional uint)` deadline decodes to a bigint under both ClarityValue
// shapes: v6 {type:10(some), value:{type:1(uint), value:bigint}} and
// v7 {type:'some', value:{type:'uint', value:bigint}}.
const deadlineValueOf = (arg: unknown): bigint | null => {
  const a = arg as { type?: unknown; value?: { value?: unknown } } | null | undefined;
  if (a?.type !== 'some' && a?.type !== 10) return null;
  const v = a.value?.value;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' || typeof v === 'string') return BigInt(v);
  return null;
};

const expectedDeadline = (signMs: number): bigint =>
  BigInt(Math.floor(signMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);
const BASE_FEE = BigInt(50_000);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = (): number => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = (positions = 1) =>
  buildAddLiquidityCall(
    pool(),
    Array.from({ length: positions }, (_, i) => ({
      binId: 500 + i,
      offset: i,
      xAmount: BigInt(1000 + i),
      yAmount: BigInt(2000 + i),
      minDlp: BigInt(1),
      maxXFee: BigInt(0),
      maxYFee: BigInt(0),
    })),
    SIGNER,
    {
      activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
      deadline: preparedDeadline(),
    },
  );

const withdrawCall = (positions: number, large = false) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: positions }, (_, i) => ({
      binId: 400 + i,
      amount: large ? BigInt('9000000000000') + BigInt(i) : BigInt(1000 + i),
      minX: large ? BigInt('8000000000000') + BigInt(i) : BigInt(500 + i),
      minY: large ? BigInt('8000000000000') + BigInt(i) : BigInt(500 + i),
    })),
    SIGNER,
    { deadline: preparedDeadline() },
  );

const swapCall = () =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1000),
      minReceived: BigInt(900),
      xForY: true,
      maxSteps: 10,
      deadline: preparedDeadline(),
    },
    SIGNER,
  );

const driveLiquidity = (call: ReturnType<typeof addCall>) =>
  submitWithConfirmation(
    (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
    BASE_FEE,
    'test liquidity',
  );

const driveSwap = (call: ReturnType<typeof swapCall>) =>
  submitWithConfirmation(
    (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
    BASE_FEE,
    'test swap',
  );

const txidsInOrder = (): string[] => [...sim.txs.keys()];

// Every signature must carry deadline = its own sign time + TTL; the old code
// re-signs the prepare-time deadline on every bump, so signs after the first
// poll window fail this assertion (the red half of red/green).
const expectFreshDeadlines = (label: string) => {
  expect(signs.length, `${label}: expected signatures`).toBeGreaterThan(0);
  for (const s of signs) {
    const d = deadlineValueOf(s.functionArgs[s.functionArgs.length - 1]);
    expect(d, `${label}: sign@${s.atMs} deadline arg`).toBe(expectedDeadline(s.atMs));
    expect(d as bigint).toBeGreaterThan(BigInt(Math.floor(s.atMs / 1000)));
  }
};

// Nothing but the deadline slot may differ between signatures: nonce, amounts,
// slippage bounds, post-conditions and post-condition mode are frozen at
// prepare time and must survive every bump untouched.
const expectInvariantPayload = (preparedArgs: unknown[]) => {
  const strip = (args: unknown[]) => args.slice(0, -1);
  for (const s of signs) expect(strip(s.functionArgs)).toEqual(strip(preparedArgs));
  for (const s of signs.slice(1)) {
    expect(s.nonce).toBe(signs[0].nonce);
    expect(s.postConditions).toEqual(signs[0].postConditions);
    expect(s.postConditionMode).toBe(signs[0].postConditionMode);
  }
};

const expectFeeProgression = () => {
  const cap = BigInt(CONFIG.MAX_TX_FEE_USTX);
  expect(signs[0].fee).toBe(BASE_FEE > cap ? cap : BASE_FEE);
  for (let i = 1; i < signs.length; i++) {
    const prev = signs[i - 1].fee;
    const next = BigInt(Math.ceil(Number(prev) * CONFIG.TX_FEE_BUMP_MULTIPLIER));
    expect(signs[i].fee).toBe(next > cap ? cap : next);
    expect(signs[i].fee).toBeGreaterThanOrEqual(prev);
  }
  for (const s of signs) expect(s.fee).toBeLessThanOrEqual(cap);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  sim.skewMs = 0;
  sim.tickAdvanceMs = 61_000;
  sim.txSizeCostMs = 0;
  sim.statusFor = null;
  sim.lookupFailures = 0;
  sim.failBroadcastNumbers = new Set<number>();
  sim.broadcastsAttempted = 0;
  sim.lookups = 0;
  sim.unexpectedFetches.length = 0;
  sim.txs.clear();
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 3_000_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe('fee-bump deadline matrix: original + 3 bumps through submitWithConfirmation', () => {
  it('add-liquidity: all four broadcasts sign a fresh deadline and an identical payload', async () => {
    const call = addCall();
    const res = await driveLiquidity(call);

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectFreshDeadlines('add');
    expectInvariantPayload(call.functionArgs);
    expectFeeProgression();
    // Feeds reported in the original bug: 0.05 -> 0.075 -> 0.1125 -> 0.15 STX.
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(168_750)]);
  });

  it('swap (v6 signAndBroadcast path): same guarantee through the other signer', async () => {
    const call = swapCall();
    const res = await driveSwap(call);

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expect(signs.every((s) => s.via === 'v6')).toBe(true);
    expectFreshDeadlines('swap');
    expectInvariantPayload(call.functionArgs);
    expectFeeProgression();
  });

  it('small withdrawal (1 bin): fresh deadline on every bump', async () => {
    const call = withdrawCall(1);
    const res = await driveLiquidity(call);

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectFreshDeadlines('withdraw-1');
    expectInvariantPayload(call.functionArgs);
    expectFeeProgression();
  });

  it('large withdrawal (48 bins, whale amounts): fresh deadline on every bump', async () => {
    const call = withdrawCall(48, true);
    expect(call.functionArgs.length).toBeGreaterThan(5);
    const res = await driveLiquidity(call);

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectFreshDeadlines('withdraw-48');
    expectInvariantPayload(call.functionArgs);
    expectFeeProgression();
  });
});

describe('terminal-state races', () => {
  it('original confirms while a bump is in flight: rejected resubmit rechecks and resolves on the original txid', async () => {
    const call = addCall();
    const flipAt = T0 + 150_000; // original mines during the second poll window
    sim.statusFor = (_tx, now) => (now >= flipAt ? 'success' : 'pending');
    // The bump's broadcast (attempt #2) is rejected: the original already
    // consumed the nonce between the last poll and the resubmit.
    sim.failBroadcastNumbers = new Set([2]);

    const res = await driveLiquidity(call);

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    // Exactly one terminal outcome: the original tx, not the rejected bump.
    expect(res.txId).toBe(`0x${txidsInOrder()[0]}`);
    expect(signs).toHaveLength(2); // original + the rejected bump's signature
    expectFreshDeadlines('confirm-in-flight');
    const lookupsAtReturn = sim.lookups;
    await new Promise((r) => setTimeout(r, 30));
    expect(sim.lookups).toBe(lookupsAtReturn); // no polling after resolution
    expect(signs).toHaveLength(2); // and no extra submits
  });

  it('the bump (not the original) is the tx that confirms', async () => {
    const call = addCall();
    const flipAt = T0 + 150_000;
    sim.statusFor = (_tx, now) => (now >= flipAt ? 'success' : 'pending');

    const res = await driveLiquidity(call);

    expect(res.ok).toBe(true);
    expect(res.bumps).toBe(1);
    // The original was dropped_replace_by_fee by the bump; the winner is tx #2.
    expect(res.txId).toBe(`0x${txidsInOrder()[1]}`);
    expect(signs).toHaveLength(2);
    expectFreshDeadlines('bump-wins');
  });

  it('a status lookup failure is treated as pending and the loop recovers', async () => {
    const call = addCall();
    sim.lookupFailures = 3;
    const flipAt = T0 + 200_000;
    sim.statusFor = (_tx, now) => (now >= flipAt ? 'success' : 'pending');

    const res = await driveLiquidity(call);

    expect(res.ok).toBe(true);
    expect(sim.lookups).toBeGreaterThanOrEqual(4);
    expect(signs.length).toBeLessThanOrEqual(4);
  });

  it('persistent lookup failure stays bounded: full bump ladder then timeout, no hang', async () => {
    const call = addCall();
    sim.lookupFailures = Number.MAX_SAFE_INTEGER;

    const res = await driveLiquidity(call);

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectFreshDeadlines('lookup-failure');
  });
});

describe('clock skew between signer wall time and stacks-block-time', () => {
  it('skew >= TTL makes the first broadcast stillborn: stamped deadline is already past on chain', async () => {
    const call = addCall();
    sim.skewMs = 130_000; // chain runs 130s ahead; TTL is 120s
    // Deadline check compares the stamped deadline (chain seconds) to chain
    // now; with +130s skew the stamp is already expired at sign time.
    sim.statusFor = (tx, now) => (now >= tx.deadlineChainMs ? 'abort_by_response' : 'pending');

    const res = await driveLiquidity(call);

    // The stamp contract still holds: deadline = wall sign time + TTL.
    expectFreshDeadlines('skew-130');
    expect(signs).toHaveLength(1);
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    // And the sim proves it was born dead: chain now at sign > stamped deadline.
    const t0 = sim.txs.get(txidsInOrder()[0]) as SimTx;
    expect(t0.signedAtChainMs).toBeGreaterThan(t0.deadlineChainMs);
  });

  it('moderate skew (+60s) halves the effective window: a tx needing 90s of chain time aborts', async () => {
    const call = addCall();
    sim.skewMs = 60_000;
    sim.tickAdvanceMs = 5_000;
    // Inclusion needs 90s of chain time after signing; effective window is
    // TTL - skew = 60s, so the tx is mined after its deadline -> abort.
    sim.statusFor = (tx, now) => {
      const includeAt = tx.signedAtChainMs + 90_000;
      if (now >= tx.deadlineChainMs) return 'abort_by_response';
      if (now >= includeAt) return 'success';
      return 'pending';
    };

    const res = await driveLiquidity(call);

    expectFreshDeadlines('skew-60');
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
  });
});

describe('fee-cap exhaustion', () => {
  it('bumping stops at MAX_TX_FEE_USTX and reports timeout_max_fee', async () => {
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 100_000 });
    const call = addCall();

    const res = await driveLiquidity(call);

    // 50k -> 75k -> 100k (cap); next bump would be capped at the same fee, so
    // submitWithConfirmation stops with timeout_max_fee after 3 signatures.
    expect(res.status).toBe('timeout_max_fee');
    expect(signs).toHaveLength(3);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(100_000)]);
    for (const s of signs) expect(s.fee).toBeLessThanOrEqual(BigInt(100_000));
    expectFreshDeadlines('fee-cap');
    expectInvariantPayload(call.functionArgs);
  });
});

describe('the large-withdrawal recurrence under congestion', () => {
  it('fresh deadlines do not help when inclusion latency exceeds the TTL', async () => {
    // A 48-bin withdraw is a large tx: more args, more post-conditions, slower
    // to propagate and be mined. Model +200s of chain-time inclusion delay on
    // top of a 30s base; the 120s TTL can never cover it, so every broadcast
    // (however freshly stamped) is mined after its deadline and aborts.
    sim.tickAdvanceMs = 5_000;
    sim.txSizeCostMs = 200_000;
    sim.statusFor = (tx, now) => {
      const includeAt = tx.signedAtChainMs + 30_000 + tx.sizeCostMs;
      if (now >= tx.deadlineChainMs) return 'abort_by_response';
      if (now >= includeAt) return 'success';
      return 'pending';
    };

    const call = withdrawCall(48, true);
    const res = await driveLiquidity(call);

    // Every sign still got deadline = sign time + TTL (the fix works as
    // designed) ...
    expectFreshDeadlines('congested-withdraw');
    // ... yet the operation still fails: the first broadcast's deadline passes
    // long before the chain can include a tx this size, so pollOutcome reports
    // abort_by_response (ERR_DEADLINE_PASSED) without ever reaching a bump.
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
  });

  it('contrast: a small withdraw under the same congestion confirms once fee buys enough speed', async () => {
    sim.tickAdvanceMs = 5_000;
    sim.txSizeCostMs = 60_000; // small tx: 30s base + 60s size = 90s nominal
    // Higher fee shortens inclusion: discount up to 25s for the largest bump.
    sim.statusFor = (tx, now) => {
      const feeDiscount = Math.min(25_000, Number(tx.fee) / 4);
      const includeAt = tx.signedAtChainMs + 30_000 + tx.sizeCostMs - feeDiscount;
      if (now >= tx.deadlineChainMs) return 'abort_by_response';
      if (now >= includeAt) return 'success';
      return 'pending';
    };

    const call = withdrawCall(1);
    const res = await driveLiquidity(call);

    expect(res.ok).toBe(true);
    expectFreshDeadlines('congested-small');
  });
});

describe('calls without a router deadline pass through untouched', () => {
  it('signAndBroadcast leaves a deadline-less call byte-identical across signs', async () => {
    const call = {
      contract: POOL,
      functionName: 'transfer',
      functionArgs: [v6.uintCV(BigInt(1_000))],
      postConditions: [],
      postConditionMode: v6.PostConditionMode.Allow as never,
    };
    await signAndBroadcast(call, { address: SIGNER, nonce: 3, fee: BASE_FEE });
    vi.setSystemTime(T0 + 300_000);
    await signAndBroadcast(call, { address: SIGNER, nonce: 3, fee: BigInt(75_000) });

    expect(signs).toHaveLength(2);
    expect(signs[0].functionArgs).toEqual(call.functionArgs);
    expect(signs[1].functionArgs).toEqual(call.functionArgs);
    expect(signs[0].nonce).toBe(3);
    expect(signs[1].nonce).toBe(3);
  });
});
