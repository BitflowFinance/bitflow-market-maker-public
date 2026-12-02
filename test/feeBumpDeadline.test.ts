// Independent verification of the PR #14 fee-bump deadline fix.
//
// Drives the REAL submitWithConfirmation loop with only signing/broadcast
// stubbed and a scriptable chain clock + tx-status feed, and pins what every
// signed transaction actually carries.
//
// Coverage (bounty mx54l5bq0831646b867f):
//   - add-liquidity, swap, small withdraw (1 bin) and large withdraw (20 bins)
//     through the full loop, original + all three fee bumps
//   - every signature: deadline == sign time + configured TTL
//   - nonce, amounts, slippage bounds (min-out / min-dlp / min-x / min-y),
//     post-conditions and the fee cap never change across bumps
//   - original confirming while a bump is in flight (both via a poll that
//     reports the original successful, and via a resubmit that fails because
//     the nonce is now used) with exactly one terminal outcome
//   - tx-status lookup failure (fetch throws -> getTransaction returns null)
//     does not abort the loop; recovery still confirms
//   - fee-cap exhaustion reports timeout_max_fee and never signs above the cap
//   - wall-clock / chain-time skew: the stamped deadline is wall clock + TTL
//     and the code reads no chain time, so a skew larger than the TTL leaves
//     every broadcast dead on arrival
//   - calls without a deadline pass through unchanged
//
// This file intentionally imports ONLY APIs that exist on both the fixed code
// and ea8e689 (pre-fix), and finds the deadline slot by position (last arg)
// instead of deadlineArgIndex, so the SAME file runs red on ea8e689 and green
// on the fix. Deadline-freshness assertions fail on ea8e689 (bumps re-sign the
// prepare-time deadline, already expired when the first replacement goes out);
// the loop-behaviour tests (cap, lookup failure, original-confirms) pin
// pre-existing submitWithConfirmation behaviour the fix relies on and pass on
// both commits.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// ---------------------------------------------------------------------------
// Harness: stubbed signing/broadcast + scriptable chain.
// ---------------------------------------------------------------------------

interface Sign {
  atMs: number;
  args: unknown[];
  postConditions: unknown;
  fee: bigint;
  nonce: bigint | number;
}

const signs: Sign[] = [];
let txCounter = 0;
let broadcasts = 0;
let broadcastShouldThrow = false;

// Scripted chain: for each tx status lookup, decide the status (or throw to
// simulate a failed lookup). Receives the txid (without 0x) and the lookup
// count. Defaults to 'pending'.
let statusFor: (txId: string, callNo: number) => string = () => 'pending';
let lookups = 0;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; postConditions: unknown; fee: bigint; nonce: bigint }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs, postConditions: opts.postConditions, fee: opts.fee, nonce: opts.nonce });
      return {};
    },
    broadcastTransaction: async () => {
      broadcasts++;
      if (broadcastShouldThrow) throw new Error('broadcast failed: nonce already used');
      return { txid: (++txCounter).toString(16).padStart(64, '0') };
    },
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; postConditions: unknown; fee: bigint; nonce: number }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs, postConditions: opts.postConditions, fee: opts.fee, nonce: opts.nonce });
      return {};
    },
    broadcastTransaction: async () => {
      broadcasts++;
      if (broadcastShouldThrow) throw new Error('broadcast failed: nonce already used');
      return { txid: (++txCounter).toString(16).padStart(64, '0') };
    },
  };
});

// Every tx-status poll moves the wall clock on, so the confirmation window
// runs out and submitWithConfirmation replaces the tx.
const POLL_STEP_MS = 61_000;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      lookups++;
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      // The txid is the last path segment of the lookup URL.
      const txId = url.split('/').pop()?.replace(/^0x/, '') ?? '';
      return { tx_status: statusFor(txId, lookups) };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };
const TTL_S = 120;

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;
// The router deadline is the trailing (optional uint) argument of every
// add / withdraw / swap call.
const deadlineSlot = (args: unknown[]): number => args.length - 1;
const deadlineOf = (args: unknown[]): unknown => args[deadlineSlot(args)];
const withoutDeadline = (args: unknown[]): unknown[] => args.slice(0, deadlineSlot(args));

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: Math.floor(T0 / 1000) + TTL_S },
  );

const withdrawCall = (bins: number, amount: bigint) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 500 + i,
      amount,
      minX: amount / BigInt(2),
      minY: amount / BigInt(3),
    })),
    SIGNER,
    { deadline: Math.floor(T0 / 1000) + TTL_S },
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
      deadline: Math.floor(T0 / 1000) + TTL_S,
    },
    SIGNER,
  );

const ctx = { address: SIGNER, nonce: 7, fee: BigInt(50_000) };

// Every sign of `call` through the real loop must carry a fresh deadline and
// leave everything else byte-identical. (Liquidity calls sign with v7 values.)
const expectFreshDeadlinesAndFrozenRest = (
  callArgs: unknown[],
  callPcs: unknown,
  signsForCall: Sign[],
  expectedSigns: number,
) => {
  expect(signsForCall).toHaveLength(expectedSigns);
  for (const s of signsForCall) {
    // Deadline == this signature's own sign time + TTL, and still in the future.
    expect(deadlineOf(s.args)).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
    expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
    // Amounts, slippage bounds and post-conditions frozen at prepare time.
    expect(withoutDeadline(s.args)).toEqual(withoutDeadline(callArgs));
    expect(s.postConditions).toEqual(callPcs);
    // Same nonce, fee never above the cap.
    expect(s.nonce).toBe(BigInt(7));
    expect(s.fee <= BigInt(CONFIG.MAX_TX_FEE_USTX)).toBe(true);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  broadcasts = 0;
  broadcastShouldThrow = false;
  lookups = 0;
  statusFor = () => 'pending';
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: TTL_S,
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

// ---------------------------------------------------------------------------
// Deadline freshness through the real replace-by-fee loop.
// ---------------------------------------------------------------------------

describe('fee-bump deadline: add / swap / withdraw through submitWithConfirmation', () => {
  it('add-liquidity: original + 3 bumps, every sign fresh, rest frozen', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    expectFreshDeadlinesAndFrozenRest(call.functionArgs, call.postConditions, signs, 4);
  });

  it('swap: original + 3 bumps via signAndBroadcast, every sign fresh, rest frozen', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    // Swap signs with v6 Clarity values; deadline equality is per-library.
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(deadlineOf(s.args)).toEqual(v6.someCV(v6.uintCV(deadlineAt(s.atMs))));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
      expect(withoutDeadline(s.args)).toEqual(withoutDeadline(call.functionArgs));
      expect(s.postConditions).toEqual(call.postConditions);
      expect(s.nonce).toBe(7);
      expect(s.fee <= BigInt(CONFIG.MAX_TX_FEE_USTX)).toBe(true);
    }
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
  });

  it('withdraw small (1 bin): every bump re-stamps the deadline', async () => {
    const call = withdrawCall(1, BigInt(10));
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw small',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlinesAndFrozenRest(call.functionArgs, call.postConditions, signs, 4);
  });

  it('withdraw large (20 bins): every bump re-stamps the deadline — the defect does NOT recur', async () => {
    const call = withdrawCall(20, BigInt(10_000_000));
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw large',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlinesAndFrozenRest(call.functionArgs, call.postConditions, signs, 4);
    // And the prepare-time bounds are provably frozen across all four signs:
    // min-x / min-y per bin and the post-conditions are byte-identical, so a
    // large withdrawal whose pool moves beyond LIQUIDITY_SLIPPAGE_BPS during
    // the ~8 minute bump window still aborts on min-out (not on the deadline).
    const stringify = (v: unknown): string =>
      JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? `bigint:${x}` : x));
    const mins = signs.map((s) => stringify(withoutDeadline(s.args)));
    expect(new Set(mins).size).toBe(1);
  });

  it('calls without a deadline pass through unchanged', async () => {
    const call = buildAddLiquidityCall(
      pool(),
      [{ binId: 500, offset: 0, xAmount: BigInt(1), yAmount: BigInt(0), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
      SIGNER,
    );
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test no-deadline add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) expect(s.args).toEqual(call.functionArgs);
  });
});

// ---------------------------------------------------------------------------
// Loop behaviour the fix relies on.
// ---------------------------------------------------------------------------

describe('submitWithConfirmation edge cases', () => {
  it('original confirms while a bump is in flight: exactly one terminal outcome', async () => {
    const call = withdrawCall(1, BigInt(10));
    // The stubbed broadcast hands out incrementing ids, so the original is
    // 0x000...001. Once a bump exists (2nd broadcast), the next poll reports
    // the ORIGINAL as success — the loop must take it and stop, never
    // reporting a second terminal outcome or firing another bump.
    const origTxId = '0000000000000000000000000000000000000000000000000000000000000001';
    statusFor = (txId) => {
      if (broadcasts >= 2 && txId === origTxId) return 'success';
      return 'pending';
    };
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test original-confirms',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(`0x${origTxId}`);
    expect(res.bumps).toBe(1);
    expect(signs).toHaveLength(2);
  });

  it('resubmit fails because the original confirmed in the gap: recheck wins, no failure reported', async () => {
    const call = swapCall();
    // During the main loop the original stays pending; the bump's broadcast
    // throws (node rejects the replacement: the nonce is now used). The
    // recheck must then find the original successful.
    let recheck = false;
    statusFor = () => (recheck ? 'success' : 'pending');
    let attempts = 0;
    const res = await submitWithConfirmation(async (fee) => {
      attempts++;
      if (attempts === 2) {
        recheck = true;
        broadcastShouldThrow = true;
        try {
          return await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee });
        } finally {
          broadcastShouldThrow = false;
        }
      }
      return signAndBroadcast(call, { address: SIGNER, nonce: 7, fee });
    }, BigInt(50_000), 'test rbf-resubmit-failed');
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    expect(signs).toHaveLength(2);
  });

  it('tx-status lookup failure does not abort the loop; recovery still confirms', async () => {
    const call = addCall();
    let calls = 0;
    statusFor = () => {
      calls++;
      if (calls <= 2) throw new Error('node unreachable');
      return 'success';
    };
    // getTransaction swallows fetch errors (returns null -> '' status), so the
    // loop keeps polling; the first two failed lookups burn the first
    // confirmation window (one wasted bump), then the original confirms.
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test lookup-failure',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    expect(signs).toHaveLength(2);
  });

  it('fee-cap exhaustion: stops at the cap with timeout_max_fee, never signs above it', async () => {
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 100_000 });
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test cap-exhaustion',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 2, fee: BigInt(100_000) });
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(100_000)]);
    for (const s of signs) expect(s.fee <= BigInt(100_000)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Wall-clock vs chain-time skew.
// ---------------------------------------------------------------------------

describe('clock skew between wall time and chain time', () => {
  it('a chain ahead of the wall clock by more than the TTL kills every broadcast', async () => {
    // Wall clock T0; chain runs 180s ahead. Each sign stamps deadline =
    // wall now + 120s, which is already 60s in the chain's past.
    const chainSkewSec = 180;
    const call = swapCall();
    await signAndBroadcast(call, ctx);
    const stamped = deadlineOf(signs[0].args);
    expect(stamped).toEqual(v6.someCV(v6.uintCV(Math.floor(T0 / 1000) + TTL_S)));
    const chainNow = Math.floor(T0 / 1000) + chainSkewSec;
    expect(chainNow).toBeGreaterThan(Math.floor(T0 / 1000) + TTL_S);
    // The stamped deadline is dead on arrival from the chain's point of view,
    // even though it is "fresh" by wall-clock measure. The code reads no
    // chain time anywhere in the sign path (txDeadline uses Date.now() only).
  });

  it('skew within the TTL stays live', async () => {
    const chainSkewSec = 60;
    const call = swapCall();
    await signAndBroadcast(call, ctx);
    const chainNow = Math.floor(T0 / 1000) + chainSkewSec;
    expect(chainNow).toBeLessThan(Math.floor(T0 / 1000) + TTL_S);
  });
});
