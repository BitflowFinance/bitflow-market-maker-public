import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of the PR #14 fee-bump deadline fix.
//
// Only signing/broadcast and the tx-status lookup are mocked; the call
// builders, signAndBroadcast / broadcastLiquidity and the real
// submitWithConfirmation loop all run. A simulated clock drives the loop:
// every status poll advances wall time by POLL_STEP_MS, so confirmation
// windows expire deterministically and each fee bump signs at a known time.
//
// This file deliberately uses only the pre-fix (ea8e689) API surface: the
// deadline is the trailing function argument in every builder, and the
// expected value is computed as sign time + TX_DEADLINE_SECONDS. The same
// file therefore fails on ea8e689 (bumps re-sign the expired prepare-time
// deadline) and passes on the fix (every sign re-stamps it).

interface SignRecord {
  atMs: number;
  args: unknown[];
  nonce: string;
  fee: bigint;
  postConditions: unknown;
  postConditionMode: unknown;
  functionName: string;
}

const signs: SignRecord[] = [];
let txCounter = 0;
let broadcastAttempts = 0;
let failBroadcastOnAttempt = 0;
let fetchCalls = 0;
let throwOnFetchCalls = new Set<number>();
let statusScript: (txNumber: number) => string = () => 'pending';

const recordSign = (opts: {
  functionArgs: unknown[];
  nonce?: unknown;
  fee?: bigint;
  postConditions?: unknown;
  postConditionMode?: unknown;
  functionName?: string;
}): void => {
  signs.push({
    atMs: Date.now(),
    args: opts.functionArgs,
    nonce: String(opts.nonce),
    fee: opts.fee ?? BigInt(0),
    postConditions: opts.postConditions,
    postConditionMode: opts.postConditionMode,
    functionName: opts.functionName ?? '',
  });
};

const mockBroadcast = async (): Promise<{ txid: string }> => {
  broadcastAttempts++;
  if (broadcastAttempts === failBroadcastOnAttempt) {
    throw new Error('simulated broadcast failure: nonce already used');
  }
  return { txid: (++txCounter).toString(16).padStart(64, '0') };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof recordSign>[0]) => {
      recordSign(opts);
      return {};
    },
    broadcastTransaction: async () => mockBroadcast(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof recordSign>[0]) => {
      recordSign(opts);
      return {};
    },
    broadcastTransaction: async () => mockBroadcast(),
  };
});

const POLL_STEP_MS = 61_000;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      fetchCalls++;
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      if (throwOnFetchCalls.has(fetchCalls)) throw new Error('simulated status lookup failure');
      const id = url.split('/tx/')[1]?.replace(/^0x/, '') ?? '';
      return { tx_status: statusScript(parseInt(id, 16)) };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 7;
const T0 = Date.UTC(2026, 11, 2, 3, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineFor = (atMs: number): number => Math.floor(atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const preparedDeadline = (): number => deadlineFor(Date.now());
const txIdOf = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const v7Some = (d: number) => v7.someCV(v7.uintCV(d));
const v6Some = (d: number) => v6.someCV(v6.uintCV(d));

const resetRun = (): void => {
  signs.length = 0;
  txCounter = 0;
  broadcastAttempts = 0;
  failBroadcastOnAttempt = 0;
  fetchCalls = 0;
  throwOnFetchCalls = new Set<number>();
  statusScript = () => 'pending';
  vi.setSystemTime(T0);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  resetRun();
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

// Every signature must carry deadline = its own sign time + configured TTL,
// still in the future at sign time.
const expectFreshDeadlines = (make: (d: number) => unknown): void => {
  expect(signs.length).toBeGreaterThan(0);
  for (const s of signs) {
    expect(s.args[s.args.length - 1]).toEqual(make(deadlineFor(s.atMs)));
    expect(deadlineFor(s.atMs)).toBeGreaterThan(s.atMs / 1000);
  }
};

// Nothing but the deadline may move across bumps: amounts, slippage bounds
// (min-dlp / min-out / min-x / min-y live in the non-deadline args), nonce,
// post-conditions, post-condition mode and the fee cap stay fixed.
const expectInvariantCall = (preparedArgs: unknown[], preparedPcs: unknown, preparedMode: unknown): void => {
  const strip = (a: unknown[]): unknown[] => a.slice(0, -1);
  for (const s of signs) {
    expect(strip(s.args)).toEqual(strip(preparedArgs));
    expect(s.nonce).toBe(String(NONCE));
    expect(s.postConditions).toEqual(preparedPcs);
    expect(s.postConditionMode).toEqual(preparedMode);
    expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
  }
};

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Runs the real loop and asserts it produces exactly one terminal outcome.
const runSubmit = async (
  submit: (fee: bigint) => Promise<string>,
  baseFee: bigint,
  label: string,
): Promise<{ ok: boolean; txId: string; status: string; fee: bigint; bumps: number }> => {
  let terminals = 0;
  const promise = submitWithConfirmation(submit, baseFee, label);
  promise.then(() => {
    terminals++;
  });
  const res = await promise;
  await realSleep(10);
  expect(terminals).toBe(1);
  return res;
};

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [
      { binId: 499, offset: -1, xAmount: BigInt(1000), yAmount: BigInt(2000), minDlp: BigInt(10), maxXFee: BigInt(5), maxYFee: BigInt(5) },
      { binId: 500, offset: 0, xAmount: BigInt(3000), yAmount: BigInt(3000), minDlp: BigInt(30), maxXFee: BigInt(5), maxYFee: BigInt(5) },
      { binId: 501, offset: 1, xAmount: BigInt(2000), yAmount: BigInt(1000), minDlp: BigInt(20), maxXFee: BigInt(5), maxYFee: BigInt(5) },
    ],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
  );

const withdrawCall = (positions: { binId: number; amount: bigint; minX: bigint; minY: bigint }[]) =>
  buildWithdrawLiquidityCall(pool(), positions, SIGNER, { deadline: preparedDeadline() });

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
      deadline: preparedDeadline(),
    },
    SIGNER,
  );

const FULL_BUMP_FEES = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)];

describe('original submit plus all three fee bumps', () => {
  it('add-liquidity: every bump re-stamps the deadline, nothing else moves', async () => {
    const call = addCall();
    const prepared = preparedDeadline();

    const res = await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify add');

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expect(signs.map((s) => s.fee)).toEqual(FULL_BUMP_FEES);
    // The first bump signs after the prepare-time deadline has passed; on the
    // old code it re-signed that expired value.
    expect(signs[1].atMs / 1000).toBeGreaterThan(prepared);
    expectFreshDeadlines(v7Some);
    expectInvariantCall(call.functionArgs, call.postConditions, call.postConditionMode);
  });

  it.each([true, false])('swap xForY=%s: every bump re-stamps the deadline, amount and min-out fixed', async (xForY) => {
    const call = swapCall(xForY);

    const res = await runSubmit((fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify swap');

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expect(signs.map((s) => s.fee)).toEqual(FULL_BUMP_FEES);
    expectFreshDeadlines(v6Some);
    expectInvariantCall(call.functionArgs, call.postConditions, call.postConditionMode);
    // amountIn (arg 3) and minReceived (arg 4) are the slippage-bearing
    // values; pin them explicitly as well as through the invariant check.
    for (const s of signs) {
      expect(s.args[3]).toEqual(v6.uintCV(BigInt(1000)));
      expect(s.args[4]).toEqual(v6.uintCV(BigInt(900)));
    }
  });

  it('small withdrawal: every bump re-stamps the deadline', async () => {
    const call = withdrawCall([{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }]);

    const res = await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify withdraw small');

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expect(signs.map((s) => s.fee)).toEqual(FULL_BUMP_FEES);
    expectFreshDeadlines(v7Some);
    expectInvariantCall(call.functionArgs, call.postConditions, call.postConditionMode);
  });

  it('large withdrawal (48 bins, trillion-scale amounts): no deadline recurrence', async () => {
    const positions = Array.from({ length: 48 }, (_, i) => ({
      binId: 400 + i,
      amount: BigInt(1_000_000_000_000) + BigInt(i * 7919),
      minX: BigInt(500_000_000) + BigInt(i),
      minY: BigInt(250_000_000) + BigInt(i),
    }));
    const call = withdrawCall(positions);

    const res = await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify withdraw large');

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expect(signs.map((s) => s.fee)).toEqual(FULL_BUMP_FEES);
    // The re-stamp is size-independent: bin count and amounts never reach the
    // deadline slot, so the reported large-withdrawal recurrence does not
    // reproduce at the builder/sign layer.
    expectFreshDeadlines(v7Some);
    expectInvariantCall(call.functionArgs, call.postConditions, call.postConditionMode);
  });

  it('honours a non-default configured TTL instead of a hardcoded window', async () => {
    Object.assign(CONFIG, { TX_DEADLINE_SECONDS: 45 });
    const call = addCall();

    const res = await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify ttl');

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(v7Some);
    for (const s of signs) expect(deadlineFor(s.atMs) - Math.floor(s.atMs / 1000)).toBe(45);
  });
});

describe('terminal-outcome races', () => {
  it('original confirming while a bump is in flight wins, exactly once', async () => {
    const call = addCall();
    statusScript = (n) => (n === 1 && signs.length >= 2 ? 'success' : 'pending');

    const res = await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify orig wins');

    expect(res).toMatchObject({ ok: true, status: 'success', txId: txIdOf(1), bumps: 1, fee: BigInt(75_000) });
    expect(signs).toHaveLength(2);
    expectFreshDeadlines(v7Some);
    expectInvariantCall(call.functionArgs, call.postConditions, call.postConditionMode);
  });

  it('resubmit failing because the original confirmed in the gap still reports the original', async () => {
    const call = addCall();
    failBroadcastOnAttempt = 2;
    statusScript = (n) => (n === 1 && broadcastAttempts >= 2 ? 'success' : 'pending');

    const res = await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify gap confirm');

    expect(res).toMatchObject({ ok: true, status: 'success', txId: txIdOf(1), bumps: 1, fee: BigInt(75_000) });
    expect(signs).toHaveLength(2);
    expectFreshDeadlines(v7Some);
  });

  it('status lookup failures are treated as pending and the bump still confirms', async () => {
    const call = addCall();
    throwOnFetchCalls = new Set([1, 2]);
    statusScript = (n) => (n === 2 ? 'success' : 'pending');

    const res = await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify lookup failure');

    expect(res).toMatchObject({ ok: true, status: 'success', txId: txIdOf(2), bumps: 1 });
    expect(signs).toHaveLength(2);
    expect(fetchCalls).toBeGreaterThanOrEqual(4);
    expectFreshDeadlines(v7Some);
    expectInvariantCall(call.functionArgs, call.postConditions, call.postConditionMode);
  });

  it('two successes in one poll and a bump abort each yield a single terminal outcome', async () => {
    const call = addCall();
    statusScript = () => (signs.length >= 2 ? 'success' : 'pending');

    const both = await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify both success');
    expect(both).toMatchObject({ ok: true, status: 'success', txId: txIdOf(1), bumps: 1 });
    expect(signs).toHaveLength(2);
    expectFreshDeadlines(v7Some);

    resetRun();
    const call2 = addCall();
    statusScript = (n) => (n === 2 ? 'abort_by_response' : 'pending');

    const aborted = await runSubmit((fee) => broadcastLiquidity(call2, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify bump abort');
    expect(aborted).toMatchObject({ ok: false, status: 'abort_by_response', txId: txIdOf(2), bumps: 1 });
    expect(signs).toHaveLength(2);
    expectFreshDeadlines(v7Some);
  });
});

describe('clock skew and fee cap', () => {
  it('deadline follows wall time; chain time ahead of wall by more than the TTL still expires', async () => {
    const chainMargin = (s: SignRecord, skewSec: number): number => deadlineFor(s.atMs) - (Math.floor(s.atMs / 1000) + skewSec);

    // No skew: every broadcast is live on chain time at sign time.
    let call = addCall();
    await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify skew 0');
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(v7Some);
    for (const s of signs) expect(chainMargin(s, 0)).toBe(120);

    // Chain 180s ahead of wall (TTL 120s): the stamp is still sign time + TTL,
    // but stacks-block-time has already passed it. The fix does not cover
    // this; it has no chain-time source.
    resetRun();
    call = addCall();
    await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify skew +180');
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(v7Some);
    for (const s of signs) expect(chainMargin(s, 180)).toBe(-60);

    // Chain 300s behind wall: the same stamp has 420s of chain-time margin.
    resetRun();
    call = addCall();
    await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify skew -300');
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(v7Some);
    for (const s of signs) expect(chainMargin(s, -300)).toBe(420);
  });

  it('fee cap exhaustion stops bumping without an extra sign; an over-cap base fee clamps', async () => {
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 75_000 });
    let call = addCall();

    const capped = await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(50_000), 'verify cap');
    expect(capped).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(75_000) });
    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000)]);
    expectFreshDeadlines(v7Some);
    expectInvariantCall(call.functionArgs, call.postConditions, call.postConditionMode);

    resetRun();
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 150_000 });
    call = addCall();

    const clamped = await runSubmit((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), BigInt(200_000), 'verify clamp');
    expect(clamped).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(150_000) });
    expect(signs).toHaveLength(1);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(150_000)]);
    expectFreshDeadlines(v7Some);
  });
});
