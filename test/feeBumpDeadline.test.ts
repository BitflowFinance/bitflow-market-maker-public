import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// NOTE: `txDeadline` is NOT imported from wallet.ts — the export only exists
// from PR #14 (49d5276) onward, so importing it would make this file fail to
// load on ea8e689 instead of failing per-test. The local copy is the identical
// formula (floor(now/1000) + TTL), matching the private `deadline()` helper
// that ea8e689's builders used. Likewise the deadline slot is located by
// position (the trailing function arg) rather than `call.deadlineArgIndex`,
// which PR #14 introduced; the builders stamp the deadline last on both
// commits, so the red on ea8e689 is genuinely about stale deadlines.
const txDeadline = (nowMs = Date.now()): number =>
  Math.floor(nowMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

// Fee-bump deadline verification (bounty: PR #14 simulated-clock check).
// Every test drives the ORIGINAL submit plus all three fee bumps through
// submitWithConfirmation with a simulated chain clock and mocked signing /
// broadcast, and asserts deadline = sign time + TTL on EVERY sign while
// nonce, amounts, slippage, post-conditions and the fee cap never change.
// Red on ea8e689 (bumps re-sign the prepared deadline, already past),
// green on the fix (49d5276 / main) — except the "known gaps" block,
// which documents what the fix does NOT close and passes on both by design.

type Sign = {
  atMs: number;
  args: unknown[];
  postConditions: unknown;
  postConditionMode: unknown;
  nonce: unknown;
  fee: unknown;
  via: 'v6' | 'v7';
};

const signs: Sign[] = [];
let txCounter = 0;
let broadcastCalls = 0;
let failBroadcastAt: number | null = null;
// fetchJson call counter + scripted statuses. The clock advances 61s per poll,
// mirroring test/txDeadline.test.ts, so the 120s confirmation budget expires
// after ~2 polls per round.
let fetchCalls = 0;
let statusScript: (callNo: number, txId: string) => string = () => 'pending';
let throwOnFetch: Set<number> = new Set();

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionArgs: unknown[];
      postConditions: unknown;
      postConditionMode: unknown;
      nonce: unknown;
      fee: unknown;
    }) => {
      signs.push({
        atMs: Date.now(),
        args: opts.functionArgs,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
        nonce: opts.nonce,
        fee: opts.fee,
        via: 'v7',
      });
      return {};
    },
    broadcastTransaction: async () => {
      broadcastCalls += 1;
      if (failBroadcastAt !== null && broadcastCalls === failBroadcastAt) {
        throw new Error('broadcast failed: nonce already used');
      }
      return { txid: (++txCounter).toString(16).padStart(64, '0') };
    },
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionArgs: unknown[];
      postConditions: unknown;
      postConditionMode: unknown;
      nonce: unknown;
      fee: unknown;
    }) => {
      signs.push({
        atMs: Date.now(),
        args: opts.functionArgs,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
        nonce: opts.nonce,
        fee: opts.fee,
        via: 'v6',
      });
      return {};
    },
    broadcastTransaction: async () => {
      broadcastCalls += 1;
      if (failBroadcastAt !== null && broadcastCalls === failBroadcastAt) {
        throw new Error('broadcast failed: nonce already used');
      }
      return { txid: (++txCounter).toString(16).padStart(64, '0') };
    },
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      fetchCalls += 1;
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      if (throwOnFetch.has(fetchCalls)) throw new Error('lookup down');
      const m = /\/tx\/0x([0-9a-f]+)/.exec(url);
      return { tx_status: statusScript(fetchCalls, m ? m[1] : '') };
    },
  };
});

const POLL_STEP_MS = 61_000;
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };
const txidAt = (n: number): string => n.toString(16).padStart(64, '0');
// submitWithConfirmation reports txids with the 0x prefix; the status
// lookup URL carries the bare hex, so the script keeps matching txidAt.
const txid0xAt = (n: number): string => `0x${txidAt(n)}`;
const deadlineAt = (signTimeMs: number): number =>
  Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

const addCall = (bins: number[]) =>
  buildAddLiquidityCall(
    pool(),
    bins.map((binId) => ({
      binId,
      offset: 0,
      xAmount: BigInt(1000),
      yAmount: BigInt(1000),
      minDlp: BigInt(1),
      maxXFee: BigInt(0),
      maxYFee: BigInt(0),
    })),
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: txDeadline() },
  );

const withdrawCall = (binIds: number[]) =>
  buildWithdrawLiquidityCall(
    pool(),
    binIds.map((binId, i) => ({ binId, amount: BigInt(10 + i), minX: BigInt(1), minY: BigInt(1) })),
    SIGNER,
    { deadline: txDeadline() },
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
      deadline: txDeadline(),
    },
    SIGNER,
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  broadcastCalls = 0;
  failBroadcastAt = null;
  fetchCalls = 0;
  statusScript = () => 'pending';
  throwOnFetch = new Set();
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

// The deadline lives in the trailing function arg on both commits (the
// builders stamp it last); locate it by position.
const deadlineIndex = (call: { functionArgs: unknown[] }): number => call.functionArgs.length - 1;

// Shared assertions: every sign re-stamps deadline = sign time + TTL, and
// everything else about the call is byte-identical across signs.
const expectFreshDeadlines = (
  call: { functionArgs: unknown[]; postConditions: unknown },
  cv: { someCV: (v: unknown) => unknown; uintCV: (n: number) => unknown },
) => {
  const idx = deadlineIndex(call);
  expect(signs.length).toBeGreaterThan(0);
  // The prepared call itself carries the build-time deadline (T0+TTL) in the
  // trailing slot — true on both commits; the per-sign checks below are what
  // distinguish the fix from the old code.
  expect(call.functionArgs[idx]).toEqual(cv.someCV(cv.uintCV(deadlineAt(T0))));
  const withoutDeadline = (args: unknown[]) => args.slice(0, idx);
  for (const s of signs) {
    expect(s.args[idx]).toEqual(cv.someCV(cv.uintCV(deadlineAt(s.atMs))));
    expect(deadlineAt(s.atMs)).toBeGreaterThan(Math.floor(s.atMs / 1000));
    expect(withoutDeadline(s.args)).toEqual(withoutDeadline(call.functionArgs));
    expect(s.postConditions).toEqual(call.postConditions);
    expect(String(s.nonce)).toBe('7');
  }
  expect(signs.map((s) => s.fee)).toEqual(
    [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)].slice(0, signs.length),
  );
};

describe('fee bumps re-stamp the deadline on every action', () => {
  it('add-liquidity (3 bins): original + 3 bumps, fresh deadline each sign', async () => {
    const call = addCall([499, 500, 501]);
    vi.setSystemTime(T0 + 130_000); // prepared deadline (T0+120) already past
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test add 3-bin',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expect(signs.every((s) => s.via === 'v7')).toBe(true);
    expectFreshDeadlines(call, v7);
  });

  it('swap via submitWithConfirmation: original + 3 bumps, fresh deadline each sign', async () => {
    const call = swapCall();
    vi.setSystemTime(T0 + 130_000);
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expect(signs.every((s) => s.via === 'v6')).toBe(true);
    expectFreshDeadlines(call, v6);
    expect(call.postConditions).toHaveLength(2);
  });

  it('withdraw small (1 bin): original + 3 bumps, fresh deadline each sign', async () => {
    const call = withdrawCall([500]);
    vi.setSystemTime(T0 + 130_000);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw 1-bin',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(call, v7);
  });

  it('withdraw large (32 bins): original + 3 bumps, fresh deadline each sign', async () => {
    const binIds = Array.from({ length: 32 }, (_, i) => 484 + i);
    const call = withdrawCall(binIds);
    // 1 LP-burn + 2 inflow + 32 NFT maybe-sent post-conditions, stable per sign.
    expect(call.postConditions).toHaveLength(35);
    vi.setSystemTime(T0 + 130_000);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw 32-bin',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    for (const s of signs) expect(s.postConditions).toHaveLength(35);
    expectFreshDeadlines(call, v7);
    // The 32-bin list itself is identical on every sign, deadline aside.
    const idx = deadlineIndex(call);
    for (const s of signs) expect(s.args.slice(0, idx)).toEqual(call.functionArgs.slice(0, idx));
  });

  it('large withdrawal confirms on the third broadcast (bump 2)', async () => {
    const call = withdrawCall(Array.from({ length: 32 }, (_, i) => 484 + i));
    // Polls: #1-#2 tx0 pending, #3-#4 tx0/tx1 pending, #5-#6 pending,
    // #7 tx2 (the bump-2 tx) succeeds. Clock +61s per poll call.
    statusScript = (callNo, txId) => (callNo >= 7 && txId === txidAt(3) ? 'success' : 'pending');
    vi.setSystemTime(T0 + 130_000);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw 32-bin confirm',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', txId: txid0xAt(3), bumps: 2, fee: BigInt(112_500) });
    expect(signs).toHaveLength(3);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500)]);
    const idx = deadlineIndex(call);
    for (const s of signs) {
      expect(s.args[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(Math.floor(s.atMs / 1000));
    }
  });
});

describe('original confirms while a bump is in flight', () => {
  it('poll notices the original success after one bump; exactly one outcome', async () => {
    const call = addCall([500]);
    // tx0 succeeds from poll #3 (first poll of round 2, after bump 1 went out).
    statusScript = (callNo, txId) => (callNo >= 3 && txId === txidAt(1) ? 'success' : 'pending');
    vi.setSystemTime(T0 + 130_000);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test original-wins race',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', txId: txid0xAt(1), bumps: 1, fee: BigInt(75_000) });
    expect(signs).toHaveLength(2); // no third broadcast after the success
    expectFreshDeadlines(call, v7);
  });

  it('resubmit throws (nonce already used) but the original had confirmed', async () => {
    const call = swapCall();
    failBroadcastAt = 2; // second broadcast attempt throws
    statusScript = (callNo, txId) => (callNo >= 3 && txId === txidAt(1) ? 'success' : 'pending');
    vi.setSystemTime(T0 + 130_000);
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test resubmit-throw race',
    );
    // The re-check after the failed resubmit finds the original success.
    expect(res).toMatchObject({ ok: true, status: 'success', txId: txid0xAt(1), bumps: 1, fee: BigInt(75_000) });
    expect(signs).toHaveLength(2); // the failed bump still signed (fresh deadline), then stopped
    expect(signs[1].args[deadlineIndex(call)]).toEqual(
      v6.someCV(v6.uintCV(deadlineAt(signs[1].atMs))),
    );
  });

  it('both original and bump report success; exactly one terminal outcome', async () => {
    const call = addCall([500]);
    statusScript = (callNo, txId) =>
      callNo >= 3 && (txId === txidAt(1) || txId === txidAt(2)) ? 'success' : 'pending';
    vi.setSystemTime(T0 + 130_000);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test duplicate-terminal',
    );
    // pollOutcome returns the first success in txIds order: the original.
    expect(res).toMatchObject({ ok: true, status: 'success', txId: txid0xAt(1), bumps: 1 });
    expect(signs).toHaveLength(2);
    expectFreshDeadlines(call, v7);
  });
});

describe('status lookup failures', () => {
  it('persistent lookup failure: all 4 broadcasts happen, timeout, no false success', async () => {
    const call = withdrawCall([500]);
    throwOnFetch = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]); // every poll throws
    vi.setSystemTime(T0 + 130_000);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test lookup-down',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4); // lookup failure never aborts the RBF loop
    expectFreshDeadlines(call, v7);
  });

  it('transient lookup failure: confirmation still found, single outcome', async () => {
    const call = swapCall();
    throwOnFetch = new Set([1, 2]); // first two polls throw, then the node answers
    statusScript = (callNo, txId) => (callNo >= 5 && txId === txidAt(1) ? 'success' : 'pending');
    vi.setSystemTime(T0 + 130_000);
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test lookup-transient',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', txId: txid0xAt(1), bumps: 2, fee: BigInt(112_500) });
    expect(signs).toHaveLength(3);
    // The confirmation was found on the original tx, but the two bumps that
    // went out before it still had to carry fresh deadlines.
    const idx = deadlineIndex(call);
    for (const s of signs) {
      expect(s.args[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(s.atMs))));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(Math.floor(s.atMs / 1000));
    }
  });
});

describe('fee-cap exhaustion', () => {
  it('cap binds after one bump: timeout_max_fee, no further broadcast', async () => {
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 60_000 });
    const call = addCall([500]);
    vi.setSystemTime(T0 + 130_000);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test fee-cap',
    );
    // 50k -> 60k (capped) -> next would be 60k again, so it stops.
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(60_000) });
    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(60_000)]);
    // Even the capped last broadcast carries a fresh deadline.
    const idx = deadlineIndex(call);
    for (const s of signs) {
      expect(s.args[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
    }
  });
});

describe('clock skew between wall time and chain time', () => {
  it('wall clock 60s AHEAD of chain time: fresh deadlines stay valid', async () => {
    const call = withdrawCall([500]);
    const chainSkewMs = -60_000; // chainNow = wallNow - 60s
    vi.setSystemTime(T0 + 130_000);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test skew-ahead',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    const idx = deadlineIndex(call);
    for (const s of signs) {
      const chainNowSec = Math.floor((s.atMs + chainSkewMs) / 1000);
      expect(deadlineAt(s.atMs)).toBeGreaterThan(chainNowSec);
      expect(s.args[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
    }
  });
});

describe('known gaps the fix does not close (pass on the fix AND on ea8e689 by design)', () => {
  it('wall clock 300s BEHIND chain time: every stamped deadline is born expired', () => {
    // txDeadline() reads the host wall clock; nothing in wallet.ts reads chain
    // time. While skew exceeds the TTL, re-stamping cannot save the tx: the
    // router (which checks stacks-block-time) sees a deadline already past.
    // This test documents the gap — it passes on both commits on purpose.
    const chainSkewMs = 300_000; // chainNow = wallNow + 300s
    const wallNow = T0 + 130_000;
    vi.setSystemTime(wallNow);
    const stamped = txDeadline();
    const chainNowSec = Math.floor((wallNow + chainSkewMs) / 1000);
    expect(stamped).toBe(Math.floor(wallNow / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    expect(stamped).toBeLessThan(chainNowSec);
    // Even a re-stamp one poll later is still expired while skew > TTL.
    vi.setSystemTime(wallNow + POLL_STEP_MS);
    expect(txDeadline()).toBeLessThan(Math.floor((wallNow + POLL_STEP_MS + chainSkewMs) / 1000));
  });
});
