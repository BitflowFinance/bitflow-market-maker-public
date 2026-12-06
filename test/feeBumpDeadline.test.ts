import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import {
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
} from '../src/liquidity';
import type { LiquidityCall } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';
import type { ContractCall } from '../src/wallet';

// Independent verification of the replace-by-fee deadline fix (PR #14).
//
// Only makeContractCall / broadcastTransaction / tx-status fetch are stubbed;
// submitWithConfirmation, the call builders and signAndBroadcast are the real
// code paths. The fake chain reports a transaction as mined at a chosen wall
// time and compares its Clarity deadline against that block's chain time, so
// the add / withdraw / swap deadline arguments are exercised exactly as the
// router would see them.
//
// This file deliberately does not import withFreshDeadline or deadlineArgIndex:
// it has to run against ea8e689 (pre-fix) to show the red-before result. The
// deadline is always the last function argument in both revisions.

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const POLL_STEP_MS = 61_000;
const TTL = 120;
const BASE_FEE = BigInt(50_000);
const MAX_FEE = BigInt(150_000);

type Codec = 'v6' | 'v7';

interface Sign {
  atMs: number;
  args: unknown[];
  fee: bigint;
  nonce: bigint;
  pcs: unknown[];
  mode: unknown;
  fn: string;
  txid: string;
  codec: Codec;
}

const H = vi.hoisted(() => ({
  signs: [] as Sign[],
  // Wall time at which a tx id is included in a block.
  mineAt: new Map<string, number>(),
  // chain time - wall time. Negative means the chain clock lags the local clock.
  chainOffsetMs: 0,
  lookupFailures: 0,
  seq: 0,
  pending: null as Sign | null,
  broadcasts: 0,
  resubmitThrows: 0,
}));

const txid = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;

// Deadline is the trailing (optional uint) argument for add / withdraw / swap.
function lastDeadline(s: { args: unknown[] }): number {
  const last = s.args[s.args.length - 1] as { value?: { value?: unknown } };
  return Number(last?.value?.value);
}

function deadlineAt(ms: number): number {
  return Math.floor(ms / 1000) + TTL;
}

// Every signed transaction must carry deadline = its own sign time + TTL.
function expectFreshDeadlines(): void {
  for (const s of H.signs) {
    expect(lastDeadline(s)).toBe(deadlineAt(s.atMs));
  }
}

function record(opts: Record<string, any>, codec: Codec): Sign {
  const s: Sign = {
    atMs: Date.now(),
    args: opts.functionArgs as unknown[],
    fee: BigInt(opts.fee),
    nonce: BigInt(opts.nonce),
    pcs: opts.postConditions as unknown[],
    mode: opts.postConditionMode,
    fn: opts.functionName,
    txid: txid(++H.seq),
    codec,
  };
  H.signs.push(s);
  H.pending = s;
  return s;
}

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Record<string, any>) => {
      record(opts, 'v7');
      return {};
    },
    broadcastTransaction: async () => {
      H.broadcasts++;
      if (H.resubmitThrows > 0 && H.broadcasts > 1) {
        H.resubmitThrows--;
        H.pending = null;
        throw new Error('nonce already used');
      }
      const s = H.pending!;
      H.pending = null;
      return { txid: s.txid.slice(2) };
    },
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Record<string, any>) => {
      record(opts, 'v6');
      return {};
    },
    broadcastTransaction: async () => {
      H.broadcasts++;
      if (H.resubmitThrows > 0 && H.broadcasts > 1) {
        H.resubmitThrows--;
        H.pending = null;
        throw new Error('nonce already used');
      }
      const s = H.pending!;
      H.pending = null;
      return { txid: s.txid.slice(2) };
    },
  };
});

// Moves the wall clock forward one poll step on every status read, like the
// existing deadline test, and derives the block time from the tx's mine time.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const match = /\/extended\/v1\/tx\/(0x[0-9a-fA-F]+)/.exec(url);
      if (!match) return {};

      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      if (H.lookupFailures > 0) {
        H.lookupFailures--;
        throw new Error('simulated status lookup failure');
      }

      const id = match[1];
      const sign = H.signs.find((s) => s.txid === id);
      const mineAt = H.mineAt.get(id);
      if (!sign || mineAt === undefined || Date.now() < mineAt) {
        return { tx_status: 'pending' };
      }

      const chainSec = Math.floor((mineAt + H.chainOffsetMs) / 1000);
      return {
        tx_status: lastDeadline(sign) <= chainSec ? 'abort_by_response' : 'success',
      };
    },
  };
});

const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = () => Math.floor(T0 / 1000) + TTL;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [
      {
        binId: 500,
        offset: 0,
        xAmount: BigInt(1000),
        yAmount: BigInt(1000),
        minDlp: BigInt(1),
        maxXFee: BigInt(0),
        maxYFee: BigInt(0),
      },
    ],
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

// Small: one bin. Large: five bins with 1e15 micro-units each, the shape a big
// withdrawal has (more entries, more post-conditions, slower to propagate).
const withdrawCall = (large: boolean) =>
  buildWithdrawLiquidityCall(
    pool(),
    large
      ? Array.from({ length: 5 }, (_, i) => ({
          binId: 498 + i,
          amount: BigInt('1000000000000000') + BigInt(i),
          minX: BigInt('100000000000000'),
          minY: BigInt('100000000000000'),
        }))
      : [{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }],
    SIGNER,
    { deadline: preparedDeadline() },
  );

const runLiquidity = (call: LiquidityCall, baseFee = BASE_FEE) =>
  submitWithConfirmation(
    (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
    baseFee,
    'test-liquidity',
  );

const runSwap = (call: ContractCall, baseFee = BASE_FEE) =>
  submitWithConfirmation(
    (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
    baseFee,
    'test-swap',
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  H.signs.length = 0;
  H.mineAt.clear();
  H.chainOffsetMs = 0;
  H.lookupFailures = 0;
  H.seq = 0;
  H.pending = null;
  H.broadcasts = 0;
  H.resubmitThrows = 0;
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: TTL,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: Number(MAX_FEE),
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe('every sign re-stamps the deadline (the fix)', () => {
  it('add-liquidity: original plus all three fee bumps carry sign time + TTL', async () => {
    const call = addCall();
    const res = await runLiquidity(call);

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: MAX_FEE });
    expect(H.signs).toHaveLength(4);
    expect(H.signs.map((s) => s.fee)).toEqual([
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      MAX_FEE,
    ]);

    for (const s of H.signs) {
      expect(lastDeadline(s)).toBe(deadlineAt(s.atMs));
      expect(lastDeadline(s)).toBeGreaterThan(Math.floor(s.atMs / 1000));
      // Everything except the deadline is byte-for-byte the prepared call.
      expect(s.args.slice(0, -1)).toEqual(call.functionArgs.slice(0, -1));
      expect(s.pcs).toEqual(call.postConditions);
      expect(s.nonce).toBe(BigInt(7));
      expect(s.fee).toBeLessThanOrEqual(MAX_FEE);
    }
  });

  it('swap: every v6 sign gets its own deadline', async () => {
    const call = swapCall();
    const res = await runSwap(call);

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(H.signs).toHaveLength(4);
    for (const s of H.signs) {
      expect(s.codec).toBe('v6');
      expect(lastDeadline(s)).toBe(deadlineAt(s.atMs));
      expect(s.args.slice(0, -1)).toEqual(call.functionArgs.slice(0, -1));
      expect(s.pcs).toEqual(call.postConditions);
    }
  });

  it('small withdrawal: every v7 sign gets its own deadline', async () => {
    const call = withdrawCall(false);
    const res = await runLiquidity(call);

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(H.signs).toHaveLength(4);
    for (const s of H.signs) {
      expect(lastDeadline(s)).toBe(deadlineAt(s.atMs));
      expect(s.args.slice(0, -1)).toEqual(call.functionArgs.slice(0, -1));
      expect(s.pcs).toEqual(call.postConditions);
    }
  });

  it('large withdrawal: every v7 sign gets its own deadline', async () => {
    const call = withdrawCall(true);
    const res = await runLiquidity(call);

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(H.signs).toHaveLength(4);
    for (const s of H.signs) {
      expect(lastDeadline(s)).toBe(deadlineAt(s.atMs));
      expect(s.args.slice(0, -1)).toEqual(call.functionArgs.slice(0, -1));
      expect(s.pcs).toEqual(call.postConditions);
    }
  });
});

describe('confirmation and replacement races', () => {
  it('the original confirming while a bump is in flight is reported once, as success', async () => {
    // Chain clock is 30s behind wall time, so the original mined after the first
    // bump (wall +123s) still carries a live deadline.
    H.chainOffsetMs = -30_000;
    H.mineAt.set(txid(1), T0 + 123_000);

    const res = await runLiquidity(addCall());

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: txid(1) });
    expect(H.signs).toHaveLength(2);
    expect(H.broadcasts).toBe(2);
    expectFreshDeadlines();
  });

  it('a bump rejected because the original won the nonce is re-checked once', async () => {
    H.chainOffsetMs = -30_000;
    H.mineAt.set(txid(1), T0 + 123_000);
    H.resubmitThrows = 1;

    const res = await runLiquidity(addCall());

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: txid(1) });
    // The bump was signed and broadcast, then rejected; no third broadcast.
    expect(H.signs).toHaveLength(2);
    expect(H.broadcasts).toBe(2);
    expectFreshDeadlines();
  });

  it('a failed status lookup does not resolve or stop the bump loop', async () => {
    H.lookupFailures = 2; // every poll of the first confirmation window
    H.mineAt.set(txid(2), T0 + 1);

    const res = await runLiquidity(addCall());

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(H.signs).toHaveLength(2);
    expectFreshDeadlines();
  });

  it('fee-cap exhaustion stops without signing past the cap', async () => {
    const atCap = await runLiquidity(addCall(), MAX_FEE);
    expect(atCap).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: MAX_FEE });
    expect(H.signs).toHaveLength(1);

    H.signs.length = 0;
    H.seq = 0;
    H.broadcasts = 0;
    H.pending = null;

    const belowCap = await runLiquidity(addCall(), MAX_FEE - BigInt(10_000));
    expect(belowCap).toMatchObject({
      ok: false,
      status: 'timeout_max_fee',
      bumps: 1,
      fee: MAX_FEE,
    });
    expect(H.signs.map((s) => s.fee)).toEqual([MAX_FEE - BigInt(10_000), MAX_FEE]);
    expectFreshDeadlines();
  });
});

describe('what the fix still misses', () => {
  it('a large withdrawal can still fail on the original tx after the first bump', async () => {
    // No clock skew: the original was mined at wall +123s, after its wall +120s
    // deadline. The replacement has a fresh deadline, but the original already
    // occupied the nonce, so the run fails on the abort.
    H.mineAt.set(txid(1), T0 + 123_000);

    const res = await runLiquidity(withdrawCall(true));

    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1 });
    expect(H.signs).toHaveLength(2);
    // The replacement did carry a live deadline; it was simply never mined.
    expect(lastDeadline(H.signs[1])).toBe(deadlineAt(H.signs[1].atMs));
  });

  it('a chain clock ahead of wall time can expire even a freshly stamped deadline', async () => {
    // Chain is 180s ahead of wall time. The original is mined after the first
    // bump, but its block time is already past its (wall-clock) deadline, so it
    // aborts; the replacement's fresh deadline is also behind that chain time.
    H.chainOffsetMs = 180_000;
    H.mineAt.set(txid(1), T0 + 123_000);

    const res = await runLiquidity(addCall());

    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1 });
    expect(H.signs).toHaveLength(2);
    expectFreshDeadlines();
    expect(lastDeadline(H.signs[1])).toBeLessThanOrEqual(
      Math.floor((H.mineAt.get(txid(1))! + H.chainOffsetMs) / 1000),
    );
  });
});
