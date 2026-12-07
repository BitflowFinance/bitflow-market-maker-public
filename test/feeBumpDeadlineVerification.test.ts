// Independent verification of the PR #14 fee-bump deadline fix, written for
// AIBTC bounty mx54l5bq0831646b867f by agent bubu. This file intentionally
// imports only APIs that exist on BOTH the pre-fix commit (ea8e689) and the
// fix (49d5276 and later), so the exact same file runs red on the old code
// and green on the fix — no edits in between.
//
// Method: the real call builders (add / swap / withdraw) and the real
// submitWithConfirmation loop run end to end. Only the two leaf operations
// are stubbed — makeContractCall (signing) and broadcastTransaction — plus
// the tx-status reads behind getTransaction. A simulated chain clock is
// modelled as wall time + a configurable skew; every status lookup advances
// the clock, so confirmation windows expire exactly as they do live. No
// network, no real keys, no broadcasts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

interface SignEvent {
  wallMs: number;
  fee: string;
  nonce: string;
  functionName: string;
  argsHex: string[]; // serialized Clarity args, in order
  pcsHex: string[]; // serialized post-conditions, in order
  deadline: number; // decoded value of the trailing (optional uint) deadline arg
  firstArgListLen: number; // length of args[0] when it is a list (withdraw/add bins)
}

const signs: SignEvent[] = [];
const broadcastTxIds: string[] = [];
let txCounter = 0;

// Simulated chain clock: chain time = wall time + skewMs (set per test).
let skewMs = 0;
// Each tx-status lookup moves time forward, so windows run out.
let advanceMs = 61_000;
type LookupResult = 'pending' | 'success' | 'abort' | 'throw';
let behavior: (txid: string, perTxCount: number, globalCount: number) => LookupResult = () => 'pending';
const lookupCounts = new Map<string, number>();
let globalLookups = 0;

const hex = (bytes: Uint8Array | string): string =>
  typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('hex');

// The deadline arg is some(uint): 0x0a (some) || 0x01 (uint) || 16-byte BE value.
const decodeDeadline = (argHex: string): number => {
  const bytes = Buffer.from(argHex, 'hex');
  expect(bytes[0]).toBe(0x0a);
  expect(bytes[1]).toBe(0x01);
  return Number(BigInt(`0x${bytes.subarray(2, 18).toString('hex')}`));
};

const recordSign = (
  opts: {
    functionName: string;
    functionArgs: unknown[];
    postConditions?: unknown[];
    fee?: unknown;
    nonce?: unknown;
  },
  lib: 'v6' | 'v7',
): void => {
  const serializeCV = lib === 'v7' ? v7.serializeCV : v6.serializeCV;
  const argsHex = (opts.functionArgs as never[]).map((a) => hex(serializeCV(a)));
  const pcsHex = (opts.postConditions ?? []).map((pc) =>
    lib === 'v7'
      ? v7.postConditionToHex(pc as never)
      : hex(v6.serializePostCondition(pc as never)),
  );
  const first = opts.functionArgs[0] as { value?: unknown[] } | undefined;
  signs.push({
    wallMs: Date.now(),
    fee: String(opts.fee),
    nonce: String(opts.nonce),
    functionName: opts.functionName,
    argsHex,
    pcsHex,
    deadline: decodeDeadline(argsHex[argsHex.length - 1]),
    firstArgListLen: Array.isArray(first?.value) ? first.value.length : -1,
  });
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof recordSign>[0]) => {
      recordSign(opts, 'v7');
      return {};
    },
    broadcastTransaction: async () => {
      const txid = (++txCounter).toString(16).padStart(64, '0');
      broadcastTxIds.push(txid);
      return { txid };
    },
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof recordSign>[0]) => {
      recordSign(opts, 'v6');
      return {};
    },
    broadcastTransaction: async () => {
      const txid = (++txCounter).toString(16).padStart(64, '0');
      broadcastTxIds.push(txid);
      return { txid };
    },
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + advanceMs);
      const match = /tx\/0x([0-9a-f]+)/.exec(url);
      const txid = match ? match[1] : '';
      globalLookups += 1;
      const perTx = (lookupCounts.get(txid) ?? 0) + 1;
      lookupCounts.set(txid, perTx);
      const result = behavior(txid, perTx, globalLookups);
      if (result === 'throw') throw new Error('simulated node unreachable');
      return { tx_status: result === 'pending' ? 'pending' : result === 'success' ? 'success' : 'abort_by_post_condition' };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const TTL = 120;
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = (): number => Math.floor(Date.now() / 1000) + TTL;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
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

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 500 - i,
      amount: BigInt(10 + i),
      minX: BigInt(1),
      minY: BigInt(1),
    })),
    SIGNER,
    { deadline: preparedDeadline() },
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  broadcastTxIds.length = 0;
  txCounter = 0;
  skewMs = 0;
  advanceMs = 61_000;
  behavior = () => 'pending';
  lookupCounts.clear();
  globalLookups = 0;
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: TTL,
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

// The core property PR #14 claims: EVERY broadcast — the original and each
// fee bump — is signed with deadline = its own sign time + TTL, so it is
// still live at the chain clock when broadcast; and apart from the deadline
// and the fee, nothing about the call ever changes (same nonce, same args,
// same post-conditions).
const expectFreshDeadlineRun = (expectedFees: string[]): void => {
  expect(signs.length).toBe(expectedFees.length);
  expect(signs.map((s) => s.fee)).toEqual(expectedFees);
  const first = signs[0];
  for (const s of signs) {
    // deadline = sign time + configured TTL, exactly
    expect(s.deadline).toBe(Math.floor(s.wallMs / 1000) + TTL);
    // ...and therefore still ahead of the chain clock at broadcast time
    expect(s.deadline).toBeGreaterThan(Math.floor((s.wallMs + skewMs) / 1000));
    // nonce never changes (replacements must share it)
    expect(s.nonce).toBe(first.nonce);
    // every argument except the trailing deadline is byte-identical
    expect(s.argsHex.slice(0, -1)).toEqual(first.argsHex.slice(0, -1));
    // post-conditions (amounts / slippage bounds) are byte-identical
    expect(s.pcsHex).toEqual(first.pcsHex);
    // fee never exceeds the configured cap
    expect(BigInt(s.fee)).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
  }
};

const FEE_SCHEDULE = ['50000', '75000', '112500', '150000'];

describe('fee-bump deadline verification (simulated chain clock)', () => {
  it('add-liquidity: original + all 3 bumps carry deadline = sign time + TTL', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlineRun(FEE_SCHEDULE);
  });

  it('swap: original + all 3 bumps carry deadline = sign time + TTL', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlineRun(FEE_SCHEDULE);
  });

  it('small withdrawal (1 bin): original + all 3 bumps carry deadline = sign time + TTL', async () => {
    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify small withdraw',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectFreshDeadlineRun(FEE_SCHEDULE);
  });

  it('large withdrawal (32 bins): deadlines stay fresh, and the fee schedule is identical to the 1-bin run', async () => {
    // Small run first, for the fee-schedule comparison.
    const small = withdrawCall(1);
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(small, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify small withdraw (comparison)',
    );
    const smallFees = signs.map((s) => s.fee);
    const smallPcCount = signs[0].pcsHex.length;
    signs.length = 0;
    vi.setSystemTime(T0);

    const large = withdrawCall(32);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(large, { address: SIGNER, nonce: 9, fee }),
      BigInt(50_000),
      'verify large withdraw',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    // The reported recurrence is NOT a deadline failure on the fixed code:
    // every one of the 4 broadcasts of the 32-bin call is signed with a
    // fresh deadline and is minable when broadcast.
    expectFreshDeadlineRun(FEE_SCHEDULE);
    expect(signs[0].firstArgListLen).toBe(32);
    // But the fee offered never scales with the call: 32 bins carrying far
    // more post-conditions are bumped on exactly the 1-bin fee schedule and
    // stop at the same cap — the fee side, not the deadline side, is what
    // still strands large withdrawals.
    expect(signs.map((s) => s.fee)).toEqual(smallFees);
    expect(signs[0].pcsHex.length).toBeGreaterThan(smallPcCount);
  });

  it('original confirming while a bump is in flight resolves once, to the original', async () => {
    behavior = (txid) => (signs.length >= 2 && txid === broadcastTxIds[0] ? 'success' : 'pending');
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify race',
    );
    // Exactly one terminal outcome: the original's success, reported once,
    // with no further broadcasts after it resolves.
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${broadcastTxIds[0]}`);
    expect(signs.length).toBe(2);
    // The bump that was in flight was itself signed with a live deadline.
    expect(signs[1].deadline).toBe(Math.floor(signs[1].wallMs / 1000) + TTL);
  });

  it('status lookup failures neither crash the loop nor skip the bumps', async () => {
    behavior = (txid, _perTx, global) => {
      if (global <= 2) return 'throw';
      return signs.length >= 2 && txid === broadcastTxIds[0] ? 'success' : 'pending';
    };
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify lookup failure',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(signs.length).toBe(2);
    for (const s of signs) {
      expect(s.deadline).toBe(Math.floor(s.wallMs / 1000) + TTL);
    }
  });

  it('cap exhaustion stops at MAX_TX_FEE with timeout_max_fee, deadlines still fresh', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(120_000),
      'verify cap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(150_000) });
    expectFreshDeadlineRun(['120000', '150000']);
  });

  it('clock skew: the effective window is TTL minus the wall/chain skew on every broadcast', async () => {
    const call = addCall();
    // Chain 30s ahead of the wall clock: each broadcast keeps 90s of window.
    skewMs = 30_000;
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify skew +30s',
    );
    expect(signs.length).toBe(4);
    for (const s of signs) {
      expect(s.deadline - Math.floor((s.wallMs + skewMs) / 1000)).toBe(TTL - 30);
    }
    // Chain 30s behind: each broadcast gets 150s of window.
    signs.length = 0;
    vi.setSystemTime(T0);
    skewMs = -30_000;
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify skew -30s',
    );
    expect(signs.length).toBe(4);
    for (const s of signs) {
      expect(s.deadline - Math.floor((s.wallMs + skewMs) / 1000)).toBe(TTL + 30);
    }
  });
});
