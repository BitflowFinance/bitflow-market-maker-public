// Independent verification of the PR #14 fee-bump deadline fix
// (AIBTC bounty mx54l5bq0831646b867f).
//
// Drives the original submit plus all three fee bumps through the real
// submitWithConfirmation with a simulated chain clock and mocked signing
// and broadcast. No network, no signing, no live fees.
//
// Deliberately imports only names that exist on BOTH the fix (49d5276)
// and the pre-fix code (ea8e689): txDeadline/withFreshDeadline are NOT
// imported, so this file runs on ea8e689 too -- the deadline-freshness
// tests fail there (stale prepared deadline on every bump) and pass here.
// The robustness tests (lookup failures, cap exhaustion, single outcome,
// clock skew) pass on both: they pin behaviour the fix does not change,
// and the skew test documents what the fix still misses.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Every recorded sign: when it happened, with which args, nonce, fee and
// post-conditions, and through which signing path (v7 = broadcastLiquidity,
// v6 = signAndBroadcast).
const signs: { atMs: number; via: 'v6' | 'v7'; args: unknown[]; nonce: unknown; fee: unknown; postConditions: unknown }[] = [];
let txCounter = 0;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; nonce: unknown; fee: unknown; postConditions: unknown }) => {
      signs.push({ atMs: Date.now(), via: 'v7', args: opts.functionArgs, nonce: opts.nonce, fee: opts.fee, postConditions: opts.postConditions });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; nonce: unknown; fee: unknown; postConditions: unknown }) => {
      signs.push({ atMs: Date.now(), via: 'v6', args: opts.functionArgs, nonce: opts.nonce, fee: opts.fee, postConditions: opts.postConditions });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

// The simulated chain clock: every status poll moves wall time on by 61s, so
// the 120s confirmation window runs out and submitWithConfirmation bumps.
// pollFn decides what the polled tx reports; tests replace it per scenario.
// A throw models a status-lookup failure (getTransaction turns it into null,
// i.e. "still pending").
const POLL_STEP_MS = 61_000;
let pollFn: (txId: string) => string | null = () => 'pending';
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      const m = /\/tx\/0x([0-9a-f]+)/.exec(url);
      const txId = m ? `0x${m[1]}` : '';
      return { tx_status: pollFn(txId) };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
// The deadline a call carries when it is prepared (before any re-stamp).
const preparedDeadline = (): number => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const expectedDeadline = (s: (typeof signs)[number]) =>
  s.via === 'v7' ? v7.someCV(v7.uintCV(deadlineAt(s.atMs))) : v6.someCV(v6.uintCV(deadlineAt(s.atMs)));
// Everything but the trailing deadline argument: amount, mins, slippage,
// tolerance and post-conditions must never change across bumps.
const withoutDeadline = (args: unknown[]) => args.slice(0, -1);
const withdrawCall = (binCount: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: binCount }, (_, i) => ({ binId: 500 + i, amount: BigInt(10 + i), minX: BigInt(1), minY: BigInt(1) })),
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

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  pollFn = () => 'pending';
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

// Every bump re-signs, so the deadline each broadcast carries is the one
// that decides whether the router mines it or rejects it as
// ERR_DEADLINE_PASSED. Without the fix every bump re-signed the prepared
// deadline, which had already passed when the first replacement went out.
const expectFreshDeadlines = (expectedSigns: number) => {
  expect(signs).toHaveLength(expectedSigns);
  for (const s of signs) {
    const last = s.args[s.args.length - 1];
    expect(last).toEqual(expectedDeadline(s));
    expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
  }
  for (const s of signs.slice(1)) {
    expect(withoutDeadline(s.args)).toEqual(withoutDeadline(signs[0].args));
    expect(s.postConditions).toEqual(signs[0].postConditions);
    expect(s.nonce).toEqual(signs[0].nonce);
  }
};

describe('withdrawals keep a live deadline through every fee bump', () => {
  it('small withdrawal (1 bin): original + 3 bumps, all fresh, nothing else moves', async () => {
    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw small',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(4);
    // 0.05 -> 0.075 -> 0.1125 -> 0.15 STX, capped at MAX_TX_FEE_USTX.
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    expect(signs[0].nonce).toBe(BigInt(7));
  });

  it('large withdrawal (13 bins): same, so the problem does not recur on size', async () => {
    const call = withdrawCall(13);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw large',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(4);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    // A large withdrawal is one call with 13 positions, not 13 calls: the
    // deadline slot is still the single trailing argument, re-stamped per sign.
    expect(signs[0].args.length).toBe(signs[3].args.length);
  });
});

describe('swaps through the bump loop', () => {
  it('swap: every bump re-stamps the deadline, amount and min-out never change', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test swap',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(4);
    expect(signs.every((s) => s.via === 'v6')).toBe(true);
  });
});

describe('confirmation races and lookup failures', () => {
  it('original confirms while a bump is in flight: exactly one terminal outcome', async () => {
    let calls = 0;
    let firstTx = '';
    pollFn = (txId) => {
      calls += 1;
      if (!firstTx) firstTx = txId;
      // Two pending polls burn the first 120s window; the first poll after
      // the bump reports the ORIGINAL as confirmed.
      return calls >= 3 && txId === firstTx ? 'success' : 'pending';
    };
    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw confirm-race',
    );

    expect(signs).toHaveLength(2);
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(firstTx);
    expect(res.bumps).toBe(1);
  });

  it('a superseded tx that drops is ignored; the bump success is the single outcome', async () => {
    let calls = 0;
    let firstTx = '';
    pollFn = (txId) => {
      calls += 1;
      if (!firstTx) firstTx = txId;
      if (calls === 3) return 'dropped_replace_by_fee';
      if (calls >= 4) return 'success';
      return 'pending';
    };
    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw dropped',
    );

    expect(signs).toHaveLength(2);
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    // The confirmed tx is the bump, not the dropped original.
    expect(res.txId).not.toBe(firstTx);
    expect(res.bumps).toBe(1);
  });

  it('status lookup failures do not crash the submit or fake a confirmation', async () => {
    let calls = 0;
    pollFn = () => {
      calls += 1;
      if (calls <= 2) throw new Error('status lookup failed');
      return 'pending';
    };
    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw lookup-failure',
    );

    // The two failed lookups read as "still pending"; the submit still runs
    // its full bump sequence and times out cleanly.
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectFreshDeadlines(4);
  });
});

describe('fee cap', () => {
  it('at the fee cap, no pointless re-sign happens', async () => {
    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(150_000),
      'test withdraw at-cap',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(150_000) });
    expect(signs).toHaveLength(1);
  });

  it('a bump that would pass the cap stops at the cap, then reports timeout_max_fee', async () => {
    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(100_000),
      'test withdraw cap-mid',
    );

    // 0.10 -> 0.15 (cap), then the next bump would also be 0.15: stop.
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(150_000) });
    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(100_000), BigInt(150_000)]);
    expectFreshDeadlines(2);
  });
});

describe('wall-clock skew (what the fix still misses)', () => {
  it('a chain running ahead of the wall clock sees even a fresh deadline as expired', () => {
    // The re-stamped deadline is wall time + TTL; the router enforces it
    // against stacks-block-time. If the wall clock trails the chain by more
    // than the TTL, every broadcast -- original or bump -- carries a deadline
    // the chain already passed. The fix re-stamps from Date.now() and never
    // reads chain time, so this gap survives it.
    const signWallMs = T0;
    const chainAheadMs = 180_000;
    const chainNowS = (signWallMs + chainAheadMs) / 1000;
    expect(deadlineAt(signWallMs)).toBeLessThan(chainNowS);
    // A 60s skew is still inside the 120s window: the deadline stays live.
    expect(deadlineAt(signWallMs)).toBeGreaterThan((signWallMs + 60_000) / 1000);
  });
});
