import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of the fee-bump deadline fix (PR #14, commit 49d5276)
// against the pre-fix code (ea8e689). This file deliberately uses only APIs that
// exist at BOTH commits -- no withFreshDeadline / txDeadline / deadlineArgIndex --
// so the same file runs red on ea8e689 and green on the fix. The expected
// deadline is computed here as sign time + CONFIG.TX_DEADLINE_SECONDS, and the
// stamped value is read back from the last functionArg, which is the router's
// (optional uint) deadline in all three builders at both commits.
//
// Signing and broadcasting are stubbed; everything between the call builders
// and makeContractCall is the real code path. The simulated chain clock is the
// fake Date: every tx-status lookup advances it, which is what runs each
// confirmation window out and forces submitWithConfirmation to replace-by-fee.
//
// The matrix below drives every scenario through all five router operations
// (add, swap both directions, 1-bin withdraw, 32-bin withdraw) so a builder or
// broadcast path that skipped the re-stamp would fail its own row.
interface CapturedSign {
  atMs: number;
  args: unknown[];
  nonce: unknown;
  fee: unknown;
  postConditions: unknown;
}
const signs: CapturedSign[] = [];
const txids: string[] = [];
let txCounter = 0;
let broadcastAttempts = 0;
const scenario = {
  throwFirstN: 0,
  confirmOriginalAfterSecondBroadcast: false,
  confirmFirstImmediately: false,
  failBroadcastOnAttempt: 0, // 0 = never fail
};

const captureSign = (opts: {
  functionArgs: unknown[];
  nonce?: unknown;
  fee?: unknown;
  postConditions?: unknown;
}): Record<string, never> => {
  signs.push({
    atMs: Date.now(),
    args: opts.functionArgs,
    nonce: opts.nonce,
    fee: opts.fee,
    postConditions: opts.postConditions,
  });
  return {};
};

const fakeBroadcast = async (): Promise<{ txid: string }> => {
  broadcastAttempts++;
  if (scenario.failBroadcastOnAttempt === broadcastAttempts) {
    throw new Error('simulated broadcast failure: nonce already used');
  }
  const txid = (++txCounter).toString(16).padStart(64, '0');
  txids.push(txid);
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionArgs: unknown[];
      nonce?: unknown;
      fee?: unknown;
      postConditions?: unknown;
    }) => captureSign(opts),
    // Wrapped so the factory does not evaluate fakeBroadcast before its
    // declaration runs (vi.mock factories are hoisted above the consts).
    broadcastTransaction: async () => fakeBroadcast(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionArgs: unknown[];
      nonce?: unknown;
      fee?: unknown;
      postConditions?: unknown;
    }) => captureSign(opts),
    broadcastTransaction: async () => fakeBroadcast(),
  };
});

const POLL_STEP_MS = 61_000;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      // Every lookup takes wall time on the simulated clock -- including the
      // failing ones -- so confirmation windows always expire and bumps fire.
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      if (scenario.throwFirstN > 0) {
        scenario.throwFirstN--;
        throw new Error('simulated status lookup failure');
      }
      const match = /\/tx\/0x([0-9a-fA-F]{64})/.exec(url);
      const txid = match ? match[1] : '';
      if (scenario.confirmFirstImmediately && txid === txids[0]) {
        return { tx_status: 'success' };
      }
      if (scenario.confirmOriginalAfterSecondBroadcast && broadcastAttempts >= 2 && txid === txids[0]) {
        return { tx_status: 'success' };
      }
      return { tx_status: 'pending' };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
// Same formula the kit uses for a fresh deadline, recomputed here so the test
// does not depend on helpers that only exist after the fix.
const deadlineFor = (atMs: number): number => Math.floor(atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;
// The trailing arg is (some (uint deadline)) in both stacks lib generations;
// .value.value is the uint's bigint either way.
const stampedDeadline = (args: unknown[]): number => {
  const last = args[args.length - 1] as { value: { value: bigint } };
  return Number(last.value.value);
};

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: deadlineFor(Date.now()) },
  );

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 500 + i,
      amount: BigInt(10 + i),
      minX: BigInt(1),
      minY: BigInt(1),
    })),
    SIGNER,
    { deadline: deadlineFor(Date.now()) },
  );

const swapCall = (xForY: boolean) =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1000),
      minReceived: BigInt(900),
      xForY,
      maxSteps: 10,
      deadline: deadlineFor(Date.now()),
    },
    SIGNER,
  );

interface AnyCall {
  functionArgs: unknown[];
}

interface Op {
  name: string;
  build: () => AnyCall;
  send: (call: AnyCall, fee: bigint) => Promise<string>;
  bins?: number;
}

const OPS: Op[] = [
  {
    name: 'add-liquidity',
    build: () => addCall() as unknown as AnyCall,
    send: (call, fee) =>
      broadcastLiquidity(call as Parameters<typeof broadcastLiquidity>[0], { address: SIGNER, nonce: 7, fee }),
  },
  {
    name: 'swap x-for-y',
    build: () => swapCall(true) as unknown as AnyCall,
    send: (call, fee) =>
      signAndBroadcast(call as Parameters<typeof signAndBroadcast>[0], { address: SIGNER, nonce: 7, fee }),
  },
  {
    name: 'swap y-for-x',
    build: () => swapCall(false) as unknown as AnyCall,
    send: (call, fee) =>
      signAndBroadcast(call as Parameters<typeof signAndBroadcast>[0], { address: SIGNER, nonce: 7, fee }),
  },
  {
    name: 'withdraw 1-bin',
    build: () => withdrawCall(1) as unknown as AnyCall,
    send: (call, fee) =>
      broadcastLiquidity(call as Parameters<typeof broadcastLiquidity>[0], { address: SIGNER, nonce: 7, fee }),
    bins: 1,
  },
  {
    name: 'withdraw 32-bin',
    build: () => withdrawCall(32) as unknown as AnyCall,
    send: (call, fee) =>
      broadcastLiquidity(call as Parameters<typeof broadcastLiquidity>[0], { address: SIGNER, nonce: 7, fee }),
    bins: 32,
  },
];

const expectFreshDeadlines = (captured: CapturedSign[]): void => {
  for (const s of captured) {
    expect(stampedDeadline(s.args)).toBe(deadlineFor(s.atMs));
  }
  for (let i = 1; i < captured.length; i++) {
    expect(stampedDeadline(captured[i].args)).toBeGreaterThan(stampedDeadline(captured[i - 1].args));
  }
};

// Invariants of a full original + 3-bump run at base fee 50_000 uSTX: the fee
// ladder 0.05 -> 0.075 -> 0.1125 -> 0.15 STX (capped), one shared nonce (a
// bump replaces, it must not queue behind), and every argument except the
// deadline slot -- amounts, slippage bounds, post-conditions -- fixed at
// prepare time by design.
const expectFullBumpLoop = (captured: CapturedSign[], preparedArgs: unknown[]): void => {
  expect(captured).toHaveLength(4);
  expect(captured.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
  expect(new Set(captured.map((s) => String(s.nonce))).size).toBe(1);
  expectFreshDeadlines(captured);
  const withoutDeadline = (args: unknown[]) => args.slice(0, -1);
  for (const s of captured) {
    expect(withoutDeadline(s.args)).toEqual(withoutDeadline(preparedArgs));
    expect(s.postConditions).toEqual(captured[0].postConditions);
  }
};

const runLoop = (op: Op, call: AnyCall, baseFee = BigInt(50_000)) =>
  submitWithConfirmation((fee) => op.send(call, fee), baseFee, `test ${op.name}`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txids.length = 0;
  txCounter = 0;
  broadcastAttempts = 0;
  Object.assign(scenario, {
    throwFirstN: 0,
    confirmOriginalAfterSecondBroadcast: false,
    confirmFirstImmediately: false,
    failBroadcastOnAttempt: 0,
  });
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe('fee-bump deadline freshness across the full replace-by-fee loop', () => {
  it.each(OPS)('$name: original + 3 bumps each sign a fresh deadline, nothing else moves', async (op) => {
    const call = op.build();
    const res = await runLoop(op, call);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFullBumpLoop(signs, call.functionArgs);
    if (op.bins) {
      // The deadline stamp is size-independent: the bin list rides along
      // untouched while only the trailing deadline slot changes per sign.
      const binList = signs[0].args[0] as { value: unknown[] };
      expect(binList.value).toHaveLength(op.bins);
    }
  });

  it.each(OPS)('$name: a call built 300s earlier still broadcasts a fresh deadline', async (op) => {
    const call = op.build(); // built at T0, carrying deadline T0 + TTL
    vi.setSystemTime(T0 + 300_000);
    const res = await runLoop(op, call);
    expect(res.status).toBe('timeout');
    expect(signs[0].atMs).toBe(T0 + 300_000);
    // First broadcast is stamped from its own sign time, not prepare time --
    // on the pre-fix code it would carry the long-expired prepare deadline.
    expect(stampedDeadline(signs[0].args)).toBe(deadlineFor(T0 + 300_000));
    expect(stampedDeadline(signs[0].args)).not.toBe(deadlineFor(T0));
    expectFreshDeadlines(signs);
  });

  it.each(OPS)('$name: confirms in the first window after a 30s-stale prepare, still fresh', async (op) => {
    const call = op.build();
    vi.setSystemTime(T0 + 30_000);
    scenario.confirmFirstImmediately = true;
    const res = await runLoop(op, call);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(stampedDeadline(signs[0].args)).toBe(deadlineFor(T0 + 30_000));
  });
});

describe('terminal-outcome races', () => {
  it.each(OPS)('$name: original confirms while a bump is in flight -- one outcome, no more bumps', async (op) => {
    scenario.confirmOriginalAfterSecondBroadcast = true;
    const call = op.build();
    const res = await runLoop(op, call);
    expect(res.ok).toBe(true);
    expect(res.txId).toBe(`0x${txids[0]}`);
    expect(res.bumps).toBe(1);
    // The loop stopped at the first terminal outcome instead of bumping again.
    expect(signs).toHaveLength(2);
    expectFreshDeadlines(signs);
  });

  it.each(OPS)('$name: resubmit throws (nonce used) -- recheck finds the original success', async (op) => {
    scenario.failBroadcastOnAttempt = 2;
    scenario.confirmOriginalAfterSecondBroadcast = true;
    const call = op.build();
    const res = await runLoop(op, call);
    expect(res.ok).toBe(true);
    expect(res.txId).toBe(`0x${txids[0]}`);
    expect(res.bumps).toBe(1);
    // The bump was signed (and freshly stamped) before its broadcast threw.
    expect(signs).toHaveLength(2);
    expectFreshDeadlines(signs);
  });
});

describe('degraded status lookups and fee cap', () => {
  it.each(OPS)('$name: status lookup failures (getTransaction null) do not stall the loop', async (op) => {
    scenario.throwFirstN = 3;
    const call = op.build();
    const res = await runLoop(op, call);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFullBumpLoop(signs, call.functionArgs);
  });

  it.each(OPS)('$name: cap exhaustion -- fee never exceeds MAX_TX_FEE_USTX, last stamp fresh', async (op) => {
    const call = op.build();
    const res = await runLoop(op, call, BigInt(140_000));
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(150_000) });
    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(140_000), BigInt(150_000)]);
    for (const s of signs) expect(Number(s.fee)).toBeLessThanOrEqual(CONFIG.MAX_TX_FEE_USTX);
    expectFreshDeadlines(signs);
  });
});

describe('clock basis of the stamp', () => {
  it.each(OPS)('$name: clock skew -- chain time 150s ahead already passes a fresh stamp', async (op) => {
    const CHAIN_SKEW_SECONDS = 150;
    const call = op.build();
    const res = await runLoop(op, call);
    expect(res.status).toBe('timeout');
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      const stamped = stampedDeadline(s.args);
      // Freshness holds against the wall clock the kit stamps from...
      expect(stamped).toBe(deadlineFor(s.atMs));
      // ...but the router compares against stacks block time. With chain time
      // ahead of wall time by more than the TTL, even a just-stamped deadline
      // is already in the chain's past -- the fix does not cover this.
      const chainNow = Math.floor(s.atMs / 1000) + CHAIN_SKEW_SECONDS;
      expect(stamped).toBeLessThan(chainNow);
    }
  });

  it.each(OPS)('$name: mined late -- inclusion 121s after sign lands past the 120s deadline', async (op) => {
    const MINE_DELAY_SECONDS = 121;
    const call = op.build();
    const res = await runLoop(op, call);
    expect(res.status).toBe('timeout');
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      const stamped = stampedDeadline(s.args);
      expect(stamped).toBe(deadlineFor(s.atMs));
      // Every broadcast gets its own full window, but the window is still only
      // TTL long: a tx first mined after it closes is rejected u5009 even on
      // the fixed code. The fix removes guaranteed expiry, not slow inclusion.
      const chainMineTime = Math.floor(s.atMs / 1000) + MINE_DELAY_SECONDS;
      expect(stamped).toBeLessThan(chainMineTime);
    }
  });
});

describe('TTL variants (CONFIG is read at sign time)', () => {
  it.each(
    OPS.flatMap((op) => [300, 600].map((ttl) => ({ op, ttl }))),
  )('$op.name at TTL $ttl s: full loop stamps sign time + TTL', async ({ op, ttl }) => {
    CONFIG.TX_DEADLINE_SECONDS = ttl;
    const call = op.build();
    const res = await runLoop(op, call);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(signs);
  });
});
