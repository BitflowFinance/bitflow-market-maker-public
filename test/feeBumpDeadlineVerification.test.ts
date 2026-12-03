// Independent verification of the Bitflow market-maker kit PR #14 fee-bump
// deadline fix, with a simulated clock. Drives the real
// submitWithConfirmation loop; only signing, broadcast and tx-status are
// stubbed. Modelled on the repo's own test/txDeadline.test.ts.
//
// Cross-commit note: the pre-fix commit ea8e689 does NOT export txDeadline
// from src/wallet and has no deadlineArgIndex on ContractCall (both were
// added by PR #14). The test therefore defines txDeadline locally with the
// identical formula and resolves the deadline arg as
// call.deadlineArgIndex ?? last function arg (the deadline is the last arg
// in every builder on all three pins). Assertions are unchanged, so the
// same file runs RED on ea8e689 and GREEN on 49d5276 / a447820.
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

// Local copy of the fix commit's txDeadline export (identical formula to
// src/wallet.ts:319 on 49d5276 and to liquidity.ts's local deadline() on
// ea8e689). Defined here so the same file runs on both sides of the fix.
const txDeadline = (nowMs = Date.now()): number =>
  Math.floor(nowMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const signs: { atMs: number; args: unknown[] }[] = [];
const issued: string[] = [];
let txCounter = 0;

// Simulated chain: every tx-status lookup advances the fake wall clock by
// stepMs and answers from statusFor (per txid, per wall time). throwOnFetch /
// alwaysThrow simulate a failing status API (getTransaction swallows the
// error and reads it as "pending").
const sim = vi.hoisted(() => ({
  stepMs: 61_000,
  throwOnFetch: 0,
  alwaysThrow: false,
  statusFor: (_txId: string, _nowMs: number): string | null => 'pending',
}));

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[] }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs });
      return {};
    },
    broadcastTransaction: async () => {
      const id = (++txCounter).toString(16).padStart(64, '0');
      issued.push(`0x${id}`);
      return { txid: id };
    },
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[] }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs });
      return {};
    },
    broadcastTransaction: async () => {
      const id = (++txCounter).toString(16).padStart(64, '0');
      issued.push(`0x${id}`);
      return { txid: id };
    },
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      // Every lookup consumes wall-clock time, failed ones included: advance
      // the simulated clock first so pollOutcome's while-loop can terminate
      // even when the status API keeps throwing.
      const now = Date.now();
      vi.setSystemTime(now + sim.stepMs);
      if (sim.alwaysThrow || sim.throwOnFetch > 0) {
        if (sim.throwOnFetch > 0) sim.throwOnFetch--;
        throw new Error('simulated tx-status lookup failure');
      }
      const m = url.match(/\/tx\/0x([0-9a-f]+)/);
      const txId = m ? `0x${m[1]}` : '';
      const status = sim.statusFor(txId, now);
      return { tx_status: status };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (signTimeMs: number): number =>
  Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = (n = 1) =>
  buildAddLiquidityCall(
    pool(),
    Array.from({ length: n }, (_, i) => ({
      binId: 500 + i,
      offset: i,
      xAmount: BigInt(1000),
      yAmount: BigInt(1000),
      minDlp: BigInt(1),
      maxXFee: BigInt(0),
      maxYFee: BigInt(0),
    })),
    SIGNER,
    {
      activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
      deadline: txDeadline(),
    },
  );

const withdrawCall = (n = 1) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: n }, (_, i) => ({
      binId: 500 + i,
      amount: BigInt(10),
      minX: BigInt(1),
      minY: BigInt(1),
    })),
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

// Every broadcast must carry deadline = sign time + TTL, with everything else
// byte-stable, and the fee ladder must be 0.05 -> 0.075 -> 0.1125 -> 0.15 STX.
const expectFreshDeadlines = (
  call: { functionArgs: unknown[]; deadlineArgIndex?: number },
  cv: (d: number) => unknown,
) => {
  const idx = (call.deadlineArgIndex as number | undefined) ?? call.functionArgs.length - 1;
  expect(signs).toHaveLength(4);
  for (const s of signs) {
    expect(s.args[idx]).toEqual(cv(deadlineAt(s.atMs)));
    expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
    expect(s.args.slice(0, idx)).toEqual(call.functionArgs.slice(0, idx));
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  issued.length = 0;
  txCounter = 0;
  sim.stepMs = 61_000;
  sim.throwOnFetch = 0;
  sim.alwaysThrow = false;
  sim.statusFor = () => 'pending';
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

describe('PR #14: every fee bump re-stamps the router deadline', () => {
  it('add-liquidity: original + 3 bumps, fresh deadline each sign', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(call, (d) => v7.someCV(v7.uintCV(d)));
  });

  it('swap (v6 path): original + 3 bumps, fresh deadline each sign', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(call, (d) => v6.someCV(v6.uintCV(d)));
  });

  it('small withdrawal (1 bin): original + 3 bumps, fresh deadline each sign', async () => {
    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw 1 bin',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(call, (d) => v7.someCV(v7.uintCV(d)));
  });

  it('large withdrawal (30 bins): original + 3 bumps, fresh deadline each sign', async () => {
    const call = withdrawCall(30);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test withdraw 30 bins',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(call, (d) => v7.someCV(v7.uintCV(d)));
    // Post-conditions grow with the bin count (one NFT maybe-sent PC per bin):
    // the call's payload — and therefore the fee rate the flat ladder buys —
    // is size-dependent even though the deadline arithmetic is not.
    expect(call.postConditions.length).toBeGreaterThan(withdrawCall(1).postConditions.length);
  });

  it('shaped-add shape (30 positions, one call): original + 3 bumps, fresh deadline each sign', async () => {
    // prepareShapedAddLiquidity builds exactly this shape through
    // buildAddLiquidityCall (deadline: txDeadline()); this drives the same
    // broadcastLiquidity path the curve strategy uses every tick.
    const call = addCall(30);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test shaped add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(call, (d) => v7.someCV(v7.uintCV(d)));
  });
});

describe('edge cases of the confirmation loop', () => {
  it('original confirms while a bump is in flight: exactly one terminal outcome', async () => {
    const call = addCall();
    // Pending through the first window, then the ORIGINAL reports success.
    sim.statusFor = (txId) => (issued.length > 1 && txId === issued[0] ? 'success' : 'pending');
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test confirm-in-flight',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', txId: issued[0], bumps: 1 });
    // KNOWN GAP (already reported by others, not new): the result reports the
    // bumped fee even though the original — which paid the base fee — mined.
    expect(res.fee).toBe(BigInt(75_000));
  });

  it('transient tx-status lookup failures do not crash the loop', async () => {
    const call = addCall();
    sim.throwOnFetch = 3;
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test transient lookup failure',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
  });

  it('persistent tx-status lookup failure ends in timeout, not a crash', async () => {
    const call = addCall();
    sim.alwaysThrow = true;
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test persistent lookup failure',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
  });

  it('fee-cap exhaustion at the first bump reports timeout_max_fee', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(150_000),
      'test cap exhaustion',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(150_000) });
    expect(signs).toHaveLength(1);
  });

  it('chain clock 200s ahead: the original aborts on arrival (known skew gap)', async () => {
    // Chain time = wall + 200s, so the original's T0+120s deadline is already
    // past in chain time at the first poll: the router aborts it. The abort
    // is terminal — and correctly so, because the mined abort consumed the
    // nonce, so no bump with the same nonce could ever be broadcast. This
    // documents known gap (1); it is NOT a new bug.
    const call = addCall();
    const preparedDeadline = deadlineAt(T0);
    sim.statusFor = (_txId, nowMs) =>
      Math.floor(nowMs / 1000) + 200 > preparedDeadline ? 'abort_by_response' : 'pending';
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test skew abort',
    );
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 0 });
    expect(signs).toHaveLength(1);
  });
});

describe('NEW finding F1: pollOutcome skips the final status check', () => {
  it('a confirmation landing in the last poll interval must not trigger a bump', async () => {
    // Poll every 5s in SIMULATED time over a 120s window (stepMs advances
    // the fake clock 5s per lookup; the real sleep stays at the beforeEach
    // default of 1ms — fake timers fake only Date, so a real 5s sleep per
    // poll would cost 24 x 5s = 120s of real time and blow the test
    // timeout). The tx confirms at T0+117s, inside the final sleep
    // (115s -> 120s). pollOutcome's `while (Date.now() < deadlineMs)`
    // exits at 120s WITHOUT one last status check, so the loop reports
    // timeout and broadcasts a spurious replacement for a nonce that is
    // already spent. On current code this test FAILS (2 signs, bumps 1);
    // after a final poll before returning 'timeout' it PASSES (1 sign).
    sim.stepMs = 5_000;
    const call = addCall();
    sim.statusFor = (_txId, nowMs) => (nowMs >= T0 + 117_000 ? 'success' : 'pending');
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test final-poll skip',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', txId: issued[0], bumps: 0 });
    expect(signs).toHaveLength(1);
  });
});
