import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of the PR #14 fee-bump deadline fix (AIBTC bounty
// mx54l5bq0831646b867f). Only signing/broadcasting and the tx-status lookup are
// stubbed; the call builders, both sign paths and the real
// submitWithConfirmation replace-by-fee loop run unmodified.
//
// Deliberately written against the pre-fix API surface too: expected deadlines
// are computed locally (sign time + TTL) and the deadline slot is located as
// `deadlineArgIndex ?? last arg`, so this file runs on ea8e689 as well -- where
// the loop tests must FAIL (every bump re-signs the prepare-time deadline)
// -- and passes on the fix. That red/green pair is the verification.
//
// No network, no real signing, no broadcasts: every tx id is synthetic and
// every status comes from the scripted clock below.
type Sign = {
  atMs: number;
  args: unknown[];
  nonce: string;
  fee: bigint;
  postConditions: unknown;
  postConditionMode: unknown;
};

const signs: Sign[] = [];
let txCounter = 0;
// Scripted chain: consulted on every tx-status poll. Tests replace it.
let pollStatus: (txId: string) => string | null = () => 'pending';
let fetchCalls = 0;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionArgs: unknown[];
      nonce: bigint | number;
      fee: bigint;
      postConditions: unknown;
      postConditionMode: unknown;
    }) => {
      signs.push({
        atMs: Date.now(),
        args: opts.functionArgs,
        nonce: String(opts.nonce),
        fee: opts.fee,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionArgs: unknown[];
      nonce: bigint | number;
      fee: bigint;
      postConditions: unknown;
      postConditionMode: unknown;
    }) => {
      signs.push({
        atMs: Date.now(),
        args: opts.functionArgs,
        nonce: String(opts.nonce),
        fee: opts.fee,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

// Every status poll moves the simulated chain clock forward, so the
// confirmation window eventually runs out and the loop replaces the tx.
const POLL_STEP_MS = 61_000;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      fetchCalls += 1;
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      const txId = url.split('/').pop() ?? '';
      const status = pollStatus(txId);
      if (status === null) throw new Error('simulated status lookup failure');
      return { tx_status: status };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const TTL_S = 120;
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
// Sign time + TTL, computed locally so the file also runs on the pre-fix code.
const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + TTL_S;
const deadlineIdx = (call: { deadlineArgIndex?: number; functionArgs: unknown[] }): number =>
  call.deadlineArgIndex ?? call.functionArgs.length - 1;
const withoutDeadline = (args: unknown[], idx: number) => args.slice(0, idx);

const addCall = (deadline: number) =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline },
  );
const withdrawCall = (deadline: number, positions: { binId: number; amount: bigint; minX: bigint; minY: bigint }[]) =>
  buildWithdrawLiquidityCall(pool(), positions, SIGNER, { deadline });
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

// Every broadcast of one call must carry a deadline stamped at its own sign
// time, with nothing else about the call changing.
const expectFreshDeadlines = (
  call: { functionArgs: unknown[]; postConditions: unknown; postConditionMode: unknown },
  expectedCv: (deadline: number) => unknown,
  expectedFees: bigint[],
) => {
  const idx = deadlineIdx(call);
  expect(signs).toHaveLength(expectedFees.length);
  for (let i = 0; i < signs.length; i++) {
    const s = signs[i];
    expect(s.args[idx]).toEqual(expectedCv(deadlineAt(s.atMs)));
    expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
    expect(withoutDeadline(s.args, idx)).toEqual(withoutDeadline(call.functionArgs, idx));
    expect(s.nonce).toBe(signs[0].nonce);
    expect(s.fee).toBe(expectedFees[i]);
    expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
    expect(s.postConditions).toEqual(call.postConditions);
    expect(s.postConditionMode).toBe(call.postConditionMode);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  fetchCalls = 0;
  pollStatus = () => 'pending';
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

describe('fee-bump deadline verification (independent, PR #14)', () => {
  it('add-liquidity: original + 3 bumps each sign a fresh deadline', async () => {
    const call = addCall(deadlineAt(T0));
    const preparedDeadline = deadlineAt(T0);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test add',
    );
    // 0.05 -> 0.075 -> 0.1125 -> 0.15 STX, as in the original report.
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline);
    expectFreshDeadlines(call, (d) => v7.someCV(v7.uintCV(d)), [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
  });

  it('swap: original + 3 bumps through the v6 sign path each sign a fresh deadline', async () => {
    const call = swapCall(deadlineAt(T0));
    const preparedDeadline = deadlineAt(T0);
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline);
    expectFreshDeadlines(call, (d) => v6.someCV(v6.uintCV(d)), [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
  });

  it('small withdrawal: original + 3 bumps each sign a fresh deadline', async () => {
    const call = withdrawCall(deadlineAt(T0), [{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }]);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test small withdraw',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(call, (d) => v7.someCV(v7.uintCV(d)), [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
  });

  it('large withdrawal: a multi-bin, large-amount withdraw keeps fresh deadlines too', async () => {
    // The reliability notes report the stale-deadline problem recurring on a
    // larger withdrawal after the fix; the withdraw builder and the v7 sign
    // path are amount-independent, so the same loop must hold here.
    const positions = [498, 499, 500, 501, 502].map((binId) => ({
      binId,
      amount: BigInt('1000000000000'),
      minX: BigInt('999000000000'),
      minY: BigInt('999000000000'),
    }));
    const call = withdrawCall(deadlineAt(T0), positions);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test large withdraw',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(call, (d) => v7.someCV(v7.uintCV(d)), [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    // Slippage bounds are from prepare time and must survive every bump.
    expect(call.functionArgs[0]).toBeDefined();
  });

  it('original confirming while a bump is in flight resolves once, on the original', async () => {
    const call = addCall(deadlineAt(T0));
    const originalTxId = '0x' + '1'.padStart(64, '0');
    pollStatus = (txId) => (signs.length >= 2 && txId === originalTxId ? 'success' : 'pending');
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test confirm-in-flight',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', txId: originalTxId, bumps: 1 });
    // Exactly one terminal outcome: no further broadcast after resolution.
    expect(signs).toHaveLength(2);
    await Promise.resolve();
    expect(signs).toHaveLength(2);
  });

  it('status lookup failures do not lose the submission', async () => {
    const call = addCall(deadlineAt(T0));
    const originalTxId = '0x' + '1'.padStart(64, '0');
    let calls = 0;
    pollStatus = (txId) => {
      calls += 1;
      if (calls <= 3) return null; // getTransaction swallows this as "pending"
      return signs.length >= 2 && txId === originalTxId ? 'success' : 'pending';
    };
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test lookup-failure',
    );
    expect(calls).toBeGreaterThan(3);
    expect(res).toMatchObject({ ok: true, status: 'success', txId: originalTxId });
  });

  it('deadline is stamped from the signer wall clock with no chain-time input', async () => {
    // The router enforces the deadline against Stacks block time, but the
    // sign path never reads chain time: stamping consults Date.now() only.
    // So a wall clock lagging chain time by more than TTL stamps a deadline
    // that is already past from the router's view. Pin the behaviour here;
    // the skew margin itself is a finding, see the PR summary.
    const before = fetchCalls;
    const call = swapCall(deadlineAt(T0));
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(50_000) });
    expect(fetchCalls).toBe(before); // no chain-time lookup while signing
    const idx = deadlineIdx(call);
    expect(signs[0].args[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(T0))));
    const chainLeadsByS = 300;
    expect(deadlineAt(T0) - (Math.floor(T0 / 1000) + chainLeadsByS)).toBeLessThan(0);
  });

  it('cap exhaustion: a fee already at the cap never signs above it', async () => {
    const call = addCall(deadlineAt(T0));
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(150_000),
      'test cap-exhausted',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(150_000) });
    expect(signs).toHaveLength(1);
    expect(signs[0].fee).toBe(BigInt(150_000));
  });

  it('cap exhaustion mid-bump: the bump stops at the cap instead of overshooting', async () => {
    const call = addCall(deadlineAt(T0));
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(100_000),
      'test cap-mid-bump',
    );
    // 100k -> 150k (capped), then the next bump cannot exceed the cap.
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(150_000) });
    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(100_000), BigInt(150_000)]);
  });
});
