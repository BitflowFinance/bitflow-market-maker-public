import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of the PR #14 router-deadline fix (commit 49d5276).
// Signing and broadcast are stubbed; everything between the call builders and
// makeContractCall is the real code path. Each recorded sign captures the
// arguments, nonce, fee and post-conditions that the real signer would consume.

interface SignRecord {
  atMs: number;
  args: unknown[];
  nonce: bigint;
  fee: bigint;
  pcs: unknown;
}

const signs: SignRecord[] = [];
let txCounter = 0;

// Programmable status script for the tx-status poll (mock of ../src/stacks).
const poll = {
  successFromFetch: Number.POSITIVE_INFINITY, // first fetch index (1-based) that reports 'success'
  failEveryOther: false,
};
let fetchCount = 0;

const POLL_STEP_MS = 61_000;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; nonce: bigint; fee: bigint; postConditions?: unknown }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs, nonce: BigInt(String(opts.nonce)), fee: BigInt(String(opts.fee)), pcs: opts.postConditions });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; nonce: number; fee: bigint; postConditions?: unknown }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs, nonce: BigInt(String(opts.nonce)), fee: BigInt(String(opts.fee)), pcs: opts.postConditions });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async () => {
      fetchCount++;
      if (poll.failEveryOther && fetchCount % 2 === 1) throw new Error('simulated node outage');
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      const status = fetchCount >= poll.successFromFetch ? 'success' : 'pending';
      return { tx_status: status };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = (deadline: number) =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline },
  );

const withdrawCall = (bins: number, deadline: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({ binId: 490 + i, amount: BigInt(1000), minX: BigInt(900), minY: BigInt(900) })),
    SIGNER,
    { deadline },
  );

const swapCall = (deadline: number) =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1000),
      minReceived: BigInt(900),
      xForY: true,
      maxSteps: 10,
      deadline,
    },
    SIGNER,
  );

// Deadline slot of a prepared call: the builders record it on the fixed code;
// on the pre-fix code the trailing (optional uint) deadline is still the last
// argument, so falling back to the last slot keeps the red-run meaningful.
const deadlineIdx = (call: { deadlineArgIndex?: number; functionArgs: unknown[] }): number =>
  call.deadlineArgIndex ?? call.functionArgs.length - 1;

const withoutSlot = (args: unknown[], idx: number): string =>
  JSON.stringify(args.filter((_, i) => i !== idx), (_k, v) => (typeof v === 'bigint' ? `bigint:${v}` : v));

const withoutDeadline = (call: { functionArgs: unknown[] }, idx: number): string => withoutSlot(call.functionArgs, idx);

// Whether the fixed wallet helpers exist (red-run on ea8e689 lacks them).
const walletMod = await import('../src/wallet');
const fixPresent = typeof (walletMod as unknown as { withFreshDeadline?: unknown }).withFreshDeadline === 'function';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  fetchCount = 0;
  poll.successFromFetch = Number.POSITIVE_INFINITY;
  poll.failEveryOther = false;
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
    MIN_TX_FEE_USTX: 10_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe('replace-by-fee re-signs a fresh router deadline on every broadcast', () => {
  it('add-liquidity: original + 3 bumps each carry deadline = sign time + TTL', async () => {
    const call = addCall(deadlineAt(T0));
    const idx = deadlineIdx(call);

    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'add');

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(s.args[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
    }
  });

  it('swap (v6 path): deadline is re-stamped per sign, rest of the call never changes', async () => {
    const call = swapCall(deadlineAt(T0));
    const idx = deadlineIdx(call);
    const baseline = withoutDeadline(call, idx);

    const res = await submitWithConfirmation((fee) => signAndBroadcast(call, { address: SIGNER, nonce: 3, fee }), BigInt(50_000), 'swap');

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    for (const s of signs) {
      expect(s.args[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(s.atMs))));
      expect(withoutSlot(s.args, idx)).toBe(baseline); // amount, slippage, steps, PCs argument slots unchanged
      expect(s.pcs).toBe(signs[0].pcs); // post-conditions object is never rebuilt
    }
  });

  it('small withdrawal: all four broadcasts carry a live deadline and identical bounds', async () => {
    const call = withdrawCall(1, deadlineAt(T0));
    const idx = deadlineIdx(call);
    const baseline = withoutDeadline(call, idx);

    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 11, fee }), BigInt(50_000), 'withdraw small');

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(s.args[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
      expect(withoutSlot(s.args, idx)).toBe(baseline); // min-x/min-y (slippage) frozen at prepare time
      expect(s.nonce).toBe(BigInt(11));
    }
  });

  it('large withdrawal (24 bins): deadline fix holds across bumps with unchanged amounts and PCs', async () => {
    const call = withdrawCall(24, deadlineAt(T0));
    const idx = deadlineIdx(call);
    const baseline = withoutDeadline(call, idx);

    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 11, fee }), BigInt(50_000), 'withdraw large');

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(s.args[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
      expect(withoutSlot(s.args, idx)).toBe(baseline);
      expect(s.nonce).toBe(BigInt(11));
      expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
    }
  });
});

describe('terminal-outcome correctness of submitWithConfirmation', () => {
  it('original confirming during the initial poll window: success, zero bumps, one outcome', async () => {
    const call = addCall(deadlineAt(T0));
    poll.successFromFetch = 2; // second status lookup reports success

    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'add');

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expect(signs).toHaveLength(1);
  });

  it('original confirming while a bump is in flight: resubmit throws, recheck confirms, no duplicate terminal outcome', async () => {
    const call = addCall(deadlineAt(T0));
    poll.successFromFetch = 3; // first window pending, recheck window succeeds

    const res = await submitWithConfirmation(
      (fee) => {
        if (fee > BigInt(50_000)) throw new Error('Nonce used (replaced tx already mined)');
        return broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
      },
      BigInt(50_000),
      'add',
    );

    // Only the original was signed; the failed bump attempt never broadcast, and
    // the recheck attributed the success to the original tx id.
    expect(signs).toHaveLength(1);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${'0'.repeat(63)}1`); // first broadcast id, never a bump id
  });

  it('status lookup failures are tolerated and never produce a false terminal outcome', async () => {
    const call = addCall(deadlineAt(T0));
    poll.failEveryOther = true; // every other node query throws

    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'add');

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
  });
});

describe('residual gaps the deadline fix does not close', () => {
  it('fee-cap exhaustion: a bump that would exceed MAX_TX_FEE_USTX stops with timeout_max_fee', async () => {
    const call = addCall(deadlineAt(T0));

    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(120_000), 'add');

    // 120k -> ceil(180k) capped to 150k; the next bump would cap back to 150k,
    // which does not exceed the current fee, so RBF gives up after one bump.
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(150_000) });
    expect(signs).toHaveLength(2);
  });

  it('a large tx whose base fee already equals the cap gets zero effective replacements', async () => {
    const call = withdrawCall(24, deadlineAt(T0)); // large withdrawal

    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 11, fee }), BigInt(150_000), 'withdraw large');

    // baseFee == cap: the first bump computes ceil(150k*1.5)=225k, caps back to
    // 150k and is not larger than the current fee, so no replacement is ever
    // broadcast. This is the recurrence path for larger withdrawals: a more
    // expensive tx that still stays pending cannot be bumped at all.
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(150_000) });
    expect(signs).toHaveLength(1);
  });

  it('deadline is wall-clock based: chain time ahead of wall time shrinks the effective window', async () => {
    // txDeadline() uses Date.now() only; the router enforces stacks-block-time.
    // With the chain 181s ahead of our wall clock, a freshly stamped deadline is
    // already 61s in the past on chain when the replacement is signed.
    const skewMs = 181_000;
    const signWallMs = T0 + 121_000; // first replacement sign time
    const stampedDeadline = Math.floor(signWallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;
    const chainNowSec = Math.floor((signWallMs + skewMs) / 1000);

    expect(stampedDeadline - chainNowSec).toBe(CONFIG.TX_DEADLINE_SECONDS - Math.floor(skewMs / 1000)); // = -61
    expect(stampedDeadline).toBeLessThan(chainNowSec); // ERR_DEADLINE_PASSED again, despite the fix
  });
});

describe('withFreshDeadline (fix-only helper)', () => {
  it.skipIf(!fixPresent)('re-stamps only the deadline slot and leaves other args untouched', async () => {
    const { withFreshDeadline } = await import('../src/wallet');
    const args = ['a', 'b', 'old'];
    expect((withFreshDeadline as (a: unknown[], i: number | undefined, m: (d: number) => unknown) => unknown[])(args, 2, (d) => `deadline:${d}`)).toEqual([
      'a',
      'b',
      `deadline:${deadlineAt(T0)}`,
    ]);
    expect(args).toEqual(['a', 'b', 'old']);
  });
});
