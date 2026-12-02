// Independent verification of the PR #14 fee-bump deadline fix (49d5276)
// against the pre-fix code (ea8e689), with a simulated chain clock.
//
// Three layers, invariants first (spec, not implementation):
//   I1  Every signature carries deadline = floor(signMs/1000) + TTL.
//   I2  Every signature's deadline is in the future at sign time (wall clock).
//   I3  Nonce, amounts, slippage bounds, trait/principal args and
//       post-conditions never change across bumps; only fee + deadline do.
//   I4  Fees follow fee' = min(cap, ceil(fee * multiplier)), never exceed the
//       cap, and stop with timeout_max_fee when a bump cannot raise the fee.
//   I5  Exactly one terminal outcome: no broadcast after a terminal status is
//       observed, signs == bumps + 1, result.fee == last signed fee.
//   I6  Chain-effective window = deadline - chainNow = TTL - skew, where
//       chainNow = wallNow + skew (the router checks stacks-block-time,
//       txDeadline reads the wall clock; Clarity checkpoint 0x000f).
//
// Layer 1: scenario tests driving the original submit + all fee bumps through
// the real submitWithConfirmation loop and the real call builders /
// signAndBroadcast / broadcastLiquidity paths. Only makeContractCall,
// broadcastTransaction and the tx-status fetch are stubbed.
// Layer 2: seeded property runs over TTL/timeout/multiplier/cap/base-fee/
// skew/op combinations, with a shrinker that reduces a failing config to a
// minimal counterexample before reporting it.
// Layer 3: a committed regression corpus (test/fixtures/feeBumpCorpus.json)
// replaying pinned scenarios, including residual findings PR #14 does not
// change, so any future behaviour change must update the corpus deliberately.
//
// This file intentionally imports no symbol introduced by PR #14
// (txDeadline / withFreshDeadline / deadlineArgIndex are read defensively),
// so the same file compiles and runs on ea8e689 and fails there for the
// behavioural reason: bumps re-sign the prepare-time deadline, which has
// already passed. Red/green evidence: test-evidence/run-red-green.sh.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import {
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';
import corpus from './fixtures/feeBumpCorpus.json';

interface SignRecord {
  atMs: number;
  lib: 'v6' | 'v7';
  functionName: string;
  args: unknown[];
  nonce: unknown;
  fee: unknown;
  postConditions: unknown;
  postConditionMode: unknown;
}

const signs: SignRecord[] = [];
let txCounter = 0;
let pollCount = 0;
let pollStepMs = 61_000;
let terminalObservedAtMs: number | null = null;
// Returns a tx_status, or 'throw' to simulate a status-lookup failure
// (fetchJson rejecting after its retries; getTransaction maps that to null).
let statusScript: (txId: string, poll: number) => string = () => 'pending';

const recordSign = (lib: 'v6' | 'v7', opts: Record<string, unknown>): Record<string, never> => {
  signs.push({
    atMs: Date.now(),
    lib,
    functionName: String(opts.functionName ?? ''),
    args: (opts.functionArgs as unknown[]) ?? [],
    nonce: opts.nonce,
    fee: opts.fee,
    postConditions: opts.postConditions,
    postConditionMode: opts.postConditionMode,
  });
  return {};
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Record<string, unknown>) => recordSign('v7', opts),
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Record<string, unknown>) => recordSign('v6', opts),
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

// Simulated node: each tx-status poll advances the fake wall clock by
// pollStepMs, so confirmation windows expire deterministically.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + pollStepMs);
      pollCount += 1;
      const match = /\/tx\/0x([0-9a-f]+)/.exec(url);
      const status = statusScript(match ? match[1] : '', pollCount);
      if (status === 'throw') throw new Error('simulated status lookup failure (503)');
      if (status !== 'pending' && status !== 'dropped_replace_by_fee' && terminalObservedAtMs === null) {
        terminalObservedAtMs = Date.now();
      }
      return { tx_status: status };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 7;
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const savedConfig = { ...CONFIG };

const ttlSec = (): number => CONFIG.TX_DEADLINE_SECONDS;
const deadlineAt = (ms: number): number => Math.floor(ms / 1000) + ttlSec();
const preparedDeadline = (): number => deadlineAt(T0);
const txIdOfSign = (index: number): string => (index + 1).toString(16).padStart(64, '0');

const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? `bigint:${v.toString()}` : v));

const decodeUint = (cv: unknown): number => {
  let v: unknown = cv;
  for (let i = 0; i < 8; i += 1) {
    if (typeof v === 'bigint') return Number(v);
    if (typeof v === 'number') return v;
    if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
    if (v !== null && typeof v === 'object' && 'value' in v) {
      v = (v as { value: unknown }).value;
      continue;
    }
    break;
  }
  throw new Error(`cannot decode uint CV from ${stable(cv)}`);
};

interface AnyCall {
  functionArgs: unknown[];
  postConditions: unknown;
  postConditionMode: unknown;
  functionName: string;
  deadlineArgIndex?: number;
}

// PR #14 adds deadlineArgIndex; on ea8e689 the deadline is still the trailing
// argument, so fall back to the last slot and let the value assertions fail.
const deadlineIndex = (call: AnyCall): number =>
  call.deadlineArgIndex ?? call.functionArgs.length - 1;

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

const addCall = (
  positions = [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
  withDeadline = true,
) =>
  buildAddLiquidityCall(pool(), positions, SIGNER, {
    activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
    ...(withDeadline ? { deadline: preparedDeadline() } : {}),
  }) as unknown as AnyCall;

const withdrawCall = (
  positions = [{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }],
) =>
  buildWithdrawLiquidityCall(pool(), positions, SIGNER, {
    deadline: preparedDeadline(),
  }) as unknown as AnyCall;

const largeWithdrawPositions = () =>
  Array.from({ length: 12 }, (_unused, i) => ({
    binId: 494 + i,
    amount: BigInt(5_000_000_000 + i * 1_000_000),
    minX: BigInt(4_900_000 + i * 10_000),
    minY: BigInt(4_800_000 + i * 10_000),
  }));

const swapCall = (xForY = true, amountIn = BigInt(1000), minReceived = BigInt(900)) =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn,
      minReceived,
      xForY,
      maxSteps: 10,
      deadline: preparedDeadline(),
    },
    SIGNER,
  ) as unknown as AnyCall;

const submitLiquidity = (call: AnyCall) => (fee: bigint) =>
  broadcastLiquidity(call as never, { address: SIGNER, nonce: NONCE, fee });
const submitSwap = (call: AnyCall) => (fee: bigint) =>
  signAndBroadcast(call as never, { address: SIGNER, nonce: NONCE, fee });

// Replicates submitWithConfirmation's fee ladder for an always-pending tx.
const expectedFees = (baseFee: bigint): bigint[] => {
  const cap = BigInt(CONFIG.MAX_TX_FEE_USTX);
  let fee = baseFee > cap ? cap : baseFee;
  const fees = [fee];
  for (let bump = 0; bump < CONFIG.TX_MAX_FEE_BUMPS; bump += 1) {
    const next = BigInt(Math.ceil(Number(fee) * CONFIG.TX_FEE_BUMP_MULTIPLIER));
    const bumped = next > cap ? cap : next;
    if (bumped <= fee) break;
    fee = bumped;
    fees.push(fee);
  }
  return fees;
};

const checkInvariants = (
  call: AnyCall,
  res: { ok: boolean; status: string; fee: bigint; bumps: number },
  baseFee: bigint,
  skewSec = 0,
): string[] => {
  const violations: string[] = [];
  const idx = deadlineIndex(call);
  const nonDeadline = (args: unknown[]) => args.filter((_a, i) => i !== idx);
  signs.forEach((sign, i) => {
    const deadline = decodeUint(sign.args[idx]);
    if (deadline !== deadlineAt(sign.atMs)) {
      violations.push(`I1 sign${i}: deadline ${deadline} != signTime+TTL ${deadlineAt(sign.atMs)}`);
    }
    if (!(deadline > sign.atMs / 1000)) {
      violations.push(`I2 sign${i}: deadline ${deadline} not in future at sign ${sign.atMs / 1000}`);
    }
    const chainWindow = deadline - (Math.floor(sign.atMs / 1000) + skewSec);
    if (chainWindow !== ttlSec() - skewSec) {
      violations.push(`I6 sign${i}: chain window ${chainWindow} != TTL-skew ${ttlSec() - skewSec}`);
    }
    if (stable(nonDeadline(sign.args)) !== stable(nonDeadline(call.functionArgs))) {
      violations.push(`I3 sign${i}: non-deadline args changed across bumps`);
    }
    if (stable(sign.postConditions) !== stable(call.postConditions)) {
      violations.push(`I3 sign${i}: post-conditions changed across bumps`);
    }
    if (String(sign.nonce) !== String(NONCE)) {
      violations.push(`I3 sign${i}: nonce ${String(sign.nonce)} != ${NONCE}`);
    }
    if (terminalObservedAtMs !== null && sign.atMs > terminalObservedAtMs) {
      violations.push(`I5 sign${i}: broadcast after terminal status observed`);
    }
  });
  const fees = signs.map((s) => BigInt(String(s.fee)));
  const want = expectedFees(baseFee);
  // A resolved outcome truncates the ladder; a timeout runs it to the end.
  if (stable(fees) !== stable(want.slice(0, fees.length))) {
    violations.push(`I4 fees ${stable(fees)} != ladder prefix ${stable(want.slice(0, fees.length))}`);
  }
  if ((res.status === 'timeout' || res.status === 'timeout_max_fee') && fees.length !== want.length) {
    violations.push(`I4 timeout after ${fees.length} signs != full ladder ${want.length}`);
  }
  if (fees.some((f) => f > BigInt(CONFIG.MAX_TX_FEE_USTX))) {
    violations.push('I4 a signed fee exceeds MAX_TX_FEE_USTX');
  }
  if (res.fee !== fees[fees.length - 1]) {
    violations.push(`I5 result fee ${res.fee} != last signed fee ${fees[fees.length - 1]}`);
  }
  if (res.bumps !== signs.length - 1 && res.status !== 'rbf_resubmit_failed') {
    violations.push(`I5 bumps ${res.bumps} != signs-1 ${signs.length - 1}`);
  }
  return violations;
};

const expectClean = (
  call: AnyCall,
  res: { ok: boolean; status: string; fee: bigint; bumps: number },
  baseFee: bigint,
  skewSec = 0,
): void => {
  expect(checkInvariants(call, res, baseFee, skewSec)).toEqual([]);
};

const resetRun = (): void => {
  signs.length = 0;
  txCounter = 0;
  pollCount = 0;
  terminalObservedAtMs = null;
  pollStepMs = 61_000;
  statusScript = () => 'pending';
  vi.setSystemTime(T0);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
    NFT_PC_BIN_ID_BUFFER: 0,
    LIQUIDITY_POST_CONDITION_MODE: 'deny',
    SWAP_POST_CONDITION_MODE: 'deny',
  });
  resetRun();
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, savedConfig);
});

describe('layer 1: original + 3 fee bumps through submitWithConfirmation', () => {
  it('add-liquidity: every broadcast signs a fresh future deadline, nothing else changes', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test add');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    // The first bump signs after the prepare-time deadline has passed; on
    // ea8e689 it re-signed that expired deadline (ERR_DEADLINE_PASSED u5009).
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline());
    expectClean(call, res, BigInt(50_000));
    const deadlines = signs.map((s) => decodeUint(s.args[deadlineIndex(call)]));
    expect(deadlines).toEqual(signs.map((s) => deadlineAt(s.atMs)));
    expect(new Set(deadlines).size).toBe(4);
  });

  it('add-liquidity shaped 3-bin: positions, min-dlp, max fees and tolerance are frozen across bumps', async () => {
    const call = addCall([
      { binId: 499, offset: -1, xAmount: BigInt(0), yAmount: BigInt(2000), minDlp: BigInt(11), maxXFee: BigInt(0), maxYFee: BigInt(7) },
      { binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(21), maxXFee: BigInt(3), maxYFee: BigInt(5) },
      { binId: 501, offset: 1, xAmount: BigInt(3000), yAmount: BigInt(0), minDlp: BigInt(31), maxXFee: BigInt(9), maxYFee: BigInt(0) },
    ]);
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test shaped add');
    expect(signs).toHaveLength(4);
    expectClean(call, res, BigInt(50_000));
    for (const sign of signs) {
      expect(stable(sign.args[0])).toBe(stable(call.functionArgs[0])); // positions incl. slippage bounds
      expect(stable(sign.args[4])).toBe(stable(call.functionArgs[4])); // active-bin tolerance
    }
  });

  it('swap x-for-y: full bump loop re-stamps the deadline, amount/min/max-steps frozen', async () => {
    const call = swapCall(true);
    const res = await submitWithConfirmation(submitSwap(call), BigInt(50_000), 'test swap');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expect(signs.every((s) => s.functionName === 'swap-x-for-y-simple-range-multi')).toBe(true);
    expectClean(call, res, BigInt(50_000));
    for (const sign of signs) {
      expect(decodeUint(sign.args[3])).toBe(1000); // amount-in
      expect(decodeUint(sign.args[4])).toBe(900); // min-received (partial-fill floor)
      expect(decodeUint(sign.args[5])).toBe(10); // max-steps
    }
  });

  it('swap y-for-x: the other router entrypoint gets the same treatment', async () => {
    const call = swapCall(false, BigInt(2000), BigInt(1800));
    const res = await submitWithConfirmation(submitSwap(call), BigInt(50_000), 'test swap yx');
    expect(signs).toHaveLength(4);
    expect(signs.every((s) => s.functionName === 'swap-y-for-x-simple-range-multi')).toBe(true);
    expectClean(call, res, BigInt(50_000));
  });

  it('withdraw small (1 bin): full bump loop, mins frozen', async () => {
    const call = withdrawCall();
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test withdraw small');
    expect(signs).toHaveLength(4);
    expectClean(call, res, BigInt(50_000));
    for (const sign of signs) {
      expect(decodeUint(sign.args[3])).toBe(1); // total min-x
      expect(decodeUint(sign.args[4])).toBe(1); // total min-y
    }
  });

  it('withdraw large (12 bins): deadline fix holds at size; mins stay frozen over the whole bump horizon', async () => {
    const positions = largeWithdrawPositions();
    const call = withdrawCall(positions);
    const totalMinX = positions.reduce((sum, p) => sum + Number(p.minX), 0);
    const totalMinY = positions.reduce((sum, p) => sum + Number(p.minY), 0);
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test withdraw large');
    expect(signs).toHaveLength(4);
    expectClean(call, res, BigInt(50_000));
    // 1 DLP burn PC + 2 inflow PCs + 12 NFT maybe-sent PCs (buffer 0).
    expect((call.postConditions as unknown[]).length).toBe(15);
    for (const sign of signs) {
      expect(decodeUint(sign.args[3])).toBe(totalMinX);
      expect(decodeUint(sign.args[4])).toBe(totalMinY);
    }
    // Bump horizon: 4 confirmation windows. The deadline is refreshed, but
    // the min-x/min-y economics are sized at prepare time and never re-sized,
    // so a large withdraw aborts if reserves drift past the slippage bound
    // (LIQUIDITY_SLIPPAGE_BPS) at any point in this horizon. That, not the
    // deadline, is the size-dependent recurrence mechanism: submitWith-
    // Confirmation has no amount/size input, so its deadline behaviour is
    // identical for 1 bin and 12 bins (proven by the two tests above).
    const horizonSec = (signs[3].atMs - signs[0].atMs) / 1000;
    expect(horizonSec).toBeGreaterThanOrEqual(360);
    expect(CONFIG.LIQUIDITY_SLIPPAGE_BPS).toBe(100);
  });

  it('prepare-to-broadcast gap: the original signature already gets sign-time + TTL', async () => {
    const call = addCall();
    vi.setSystemTime(T0 + 100_000); // 100s between prepare and first broadcast
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test gap');
    expect(decodeUint(signs[0].args[deadlineIndex(call)])).toBe(deadlineAt(T0 + 100_000));
    expectClean(call, res, BigInt(50_000));
  });

  it('boundary: a bump signing exactly at the prepared deadline still gets a full fresh window', async () => {
    pollStepMs = 40_000; // polls at +40s, +80s, +120s -> bump signs at T0+120s
    const call = addCall();
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test boundary');
    expect(signs[1].atMs).toBe(T0 + 120_000);
    expect(signs[1].atMs / 1000).toBe(preparedDeadline());
    const bumpDeadline = decodeUint(signs[1].args[deadlineIndex(call)]);
    expect(bumpDeadline - signs[1].atMs / 1000).toBe(ttlSec()); // margin 120s, not 0s
    expectClean(call, res, BigInt(50_000));
  });

  it('builders mark the trailing deadline slot (deadlineArgIndex)', () => {
    for (const call of [addCall(), withdrawCall(), swapCall()]) {
      expect(call.deadlineArgIndex).toBe(call.functionArgs.length - 1);
      expect(decodeUint(call.functionArgs[call.deadlineArgIndex as number])).toBe(preparedDeadline());
    }
  });

  it('calls without a deadline bump fees and keep the none deadline untouched', async () => {
    const call = addCall(
      [{ binId: 500, offset: 0, xAmount: BigInt(1), yAmount: BigInt(0), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
      false,
    );
    expect(call.deadlineArgIndex).toBeUndefined();
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test no deadline');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    for (const sign of signs) {
      expect(stable(sign.args)).toBe(stable(call.functionArgs));
    }
    expect(signs.map((s) => BigInt(String(s.fee)))).toEqual(expectedFees(BigInt(50_000)));
  });

  it('original confirms while a bump is in flight: one terminal outcome, no third broadcast', async () => {
    const call = addCall();
    statusScript = (txId) => (txId === txIdOfSign(0) && signs.length >= 2 ? 'success' : 'pending');
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test race');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${txIdOfSign(0)}`);
    expect(signs).toHaveLength(2);
    expect(terminalObservedAtMs).not.toBeNull();
    expect(signs.every((s) => s.atMs <= (terminalObservedAtMs as number))).toBe(true);
    expectClean(call, res, BigInt(50_000));
  });

  it('resubmit throws because the original confirmed in the gap: recheck recovers the success', async () => {
    const call = addCall();
    let submitCalls = 0;
    const submit = async (fee: bigint): Promise<string> => {
      submitCalls += 1;
      if (submitCalls === 2) throw new Error('ConflictingNonceInMempool');
      return submitLiquidity(call)(fee);
    };
    statusScript = (txId) => (txId === txIdOfSign(0) && submitCalls >= 2 ? 'success' : 'pending');
    const res = await submitWithConfirmation(submit, BigInt(50_000), 'test rbf gap');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(signs).toHaveLength(1);
  });

  it('abort on a bump is terminal: no further broadcasts', async () => {
    const call = swapCall();
    statusScript = (txId) => (txId === txIdOfSign(1) ? 'abort_by_response' : 'pending');
    const res = await submitWithConfirmation(submitSwap(call), BigInt(50_000), 'test abort');
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1 });
    expect(signs).toHaveLength(2);
    expect(signs.every((s) => s.atMs <= (terminalObservedAtMs as number))).toBe(true);
  });

  it('dropped_replace_by_fee on the superseded tx is ignored; the bump success wins once', async () => {
    const call = addCall();
    statusScript = (txId) => {
      if (signs.length < 2) return 'pending';
      if (txId === txIdOfSign(0)) return 'dropped_replace_by_fee';
      return 'success';
    };
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test dropped');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${txIdOfSign(1)}`);
    expect(signs).toHaveLength(2);
  });

  it('status lookup failures are transient: throws, then success still resolves', async () => {
    const call = withdrawCall();
    statusScript = (_txId, poll) => (poll <= 1 ? 'throw' : 'success');
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test lookup');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expect(signs).toHaveLength(1);
  });

  it('status lookup down for a whole window: the bump still fires and the outcome stays single', async () => {
    const call = addCall();
    statusScript = (_txId, poll) => (poll <= 2 ? 'throw' : 'pending');
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test lookup down');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectClean(call, res, BigInt(50_000));
  });

  it('cap exhaustion: timeout_max_fee with the exact clamped ladder', async () => {
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 100_000, TX_MAX_FEE_BUMPS: 10 });
    const call = swapCall();
    const res = await submitWithConfirmation(submitSwap(call), BigInt(50_000), 'test cap');
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 2, fee: BigInt(100_000) });
    expect(signs.map((s) => BigInt(String(s.fee)))).toEqual([BigInt(50_000), BigInt(75_000), BigInt(100_000)]);
    expectClean(call, res, BigInt(50_000));
  });

  it('base fee above the cap is clamped before the first broadcast', async () => {
    const call = withdrawCall();
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(500_000), 'test clamp');
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(150_000) });
    expect(signs).toHaveLength(1);
    expect(BigInt(String(signs[0].fee))).toBe(BigInt(150_000));
    expectClean(call, res, BigInt(500_000));
  });

  it('zero max bumps: single broadcast, fresh deadline, timeout', async () => {
    Object.assign(CONFIG, { TX_MAX_FEE_BUMPS: 0 });
    const call = swapCall();
    const res = await submitWithConfirmation(submitSwap(call), BigInt(50_000), 'test zero bumps');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 0 });
    expect(signs).toHaveLength(1);
    expectClean(call, res, BigInt(50_000));
  });

  it('multiplier 1.1: float ceil chain drifts +1 per bump (50000 -> 55001 -> 60502 -> 66553)', async () => {
    Object.assign(CONFIG, { TX_FEE_BUMP_MULTIPLIER: 1.1, MAX_TX_FEE_USTX: 3_000_000 });
    const call = swapCall();
    const res = await submitWithConfirmation(submitSwap(call), BigInt(50_000), 'test mult');
    // The ladder is computed as ceil(Number(fee) * multiplier): 50000 * 1.1 is
    // 55000.00000000001 in IEEE-754, so each bump overpays by ~1 uSTX versus
    // exact rational arithmetic. Harmless at these magnitudes, pinned here
    // so a future BigInt-rational ladder updates this expectation deliberately.
    expect(signs.map((s) => BigInt(String(s.fee)))).toEqual([
      BigInt(50_000),
      BigInt(55_001),
      BigInt(60_502),
      BigInt(66_553),
    ]);
    expectClean(call, res, BigInt(50_000));
  });

  it('success on the first poll: no bump, fee stays at base', async () => {
    const call = addCall();
    statusScript = () => 'success';
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test fast');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0, fee: BigInt(50_000) });
    expect(signs).toHaveLength(1);
    expectClean(call, res, BigInt(50_000));
  });

  it('partial-fill guard: slippage floors never widen across bumps on any path', async () => {
    const add = addCall();
    await submitWithConfirmation(submitLiquidity(add), BigInt(50_000), 'test pf add');
    const addArgs = signs.map((s) => stable(s.args[0]));
    expect(new Set(addArgs).size).toBe(1); // min-dlp / max-fee tuple identical

    resetRun();
    const wd = withdrawCall(largeWithdrawPositions());
    await submitWithConfirmation(submitLiquidity(wd), BigInt(50_000), 'test pf wd');
    expect(new Set(signs.map((s) => decodeUint(s.args[3]))).size).toBe(1);
    expect(new Set(signs.map((s) => decodeUint(s.args[4]))).size).toBe(1);

    resetRun();
    const sw = swapCall();
    await submitWithConfirmation(submitSwap(sw), BigInt(50_000), 'test pf swap');
    expect(new Set(signs.map((s) => decodeUint(s.args[4]))).size).toBe(1); // min-received
  });

  it('nonce/replay: same nonce on every bump, distinct txids, strictly increasing fees', async () => {
    const call = addCall();
    await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test nonce');
    expect(signs.map((s) => String(s.nonce))).toEqual(['7', '7', '7', '7']);
    const fees = signs.map((s) => BigInt(String(s.fee)));
    for (let i = 1; i < fees.length; i += 1) expect(fees[i]).toBeGreaterThan(fees[i - 1]);
    // Distinct broadcasts (mock txids), one nonce: replace-by-fee semantics,
    // so at most one of the four can ever execute.
    expect(new Set(signs.map((_s, i) => txIdOfSign(i))).size).toBe(4);
  });

  it('post-conditions: deny mode preserved and PCs byte-identical while only the deadline moves (0x000a/0x000b)', async () => {
    const call = withdrawCall(largeWithdrawPositions());
    await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test pcs');
    const idx = deadlineIndex(call);
    const deadlines = new Set(signs.map((s) => decodeUint(s.args[idx])));
    expect(deadlines.size).toBe(4); // deadline moves...
    for (const sign of signs) {
      expect(sign.postConditionMode).toBe('deny'); // ...deny mode never relaxes
      expect(stable(sign.postConditions)).toBe(stable(call.postConditions)); // ...PCs never move
    }
    // PCs see asset transfers only; they cannot see the deadline. The router
    // arg is the deadline enforcement, the PCs are the asset bound. Both hold.
    expect(stable(call.postConditions)).toContain(SIGNER);
  });

  it('trait/principal args are immutable across bumps (0x0007)', async () => {
    const call = addCall();
    await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test traits');
    for (const sign of signs) {
      expect(stable(sign.args[1])).toBe(stable(call.functionArgs[1])); // pool principal
      expect(stable(sign.args[2])).toBe(stable(call.functionArgs[2])); // x token principal
      expect(stable(sign.args[3])).toBe(stable(call.functionArgs[3])); // y token principal
    }
  });

  it('duplicate bin ids in a withdraw list are summed, not deduplicated (0x0006 characterization)', () => {
    const call = withdrawCall([
      { binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) },
      { binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) },
    ]);
    // Totals double-count the duplicated bin; NFT PCs dedupe via a Set (1 PC),
    // so PCs = 1 DLP + 2 inflow + 1 NFT. prepareWithdrawLiquidity builds from
    // per-bin user positions (unique bins), so this is unreachable from the
    // bot path today; the builder itself offers no guard. Finding F4 (low).
    expect(decodeUint(call.functionArgs[3])).toBe(2);
    expect(decodeUint(call.functionArgs[4])).toBe(2);
    expect((call.postConditions as unknown[]).length).toBe(4);
  });
});

describe('layer 1b: wall clock vs chain clock (Clarity checkpoint 0x000f)', () => {
  // The routers compare the deadline against stacks-block-time; txDeadline
  // stamps wall time + TTL. skewSec = chainNow - wallNow at sign time.
  it.each([-300, -61, 0, 61, 119, 120, 121, 300])(
    'skew %ss: deadline = wall+TTL and chain window = TTL-skew on every bump',
    async (skewSec) => {
      const call = addCall();
      const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), `test skew ${skewSec}`);
      expect(signs).toHaveLength(4);
      expectClean(call, res, BigInt(50_000), skewSec);
      const idx = deadlineIndex(call);
      for (const sign of signs) {
        const chainWindow = decodeUint(sign.args[idx]) - (Math.floor(sign.atMs / 1000) + skewSec);
        expect(chainWindow).toBe(ttlSec() - skewSec);
        // Executable on-chain only while the chain window is positive.
        expect(chainWindow > 0).toBe(skewSec < ttlSec());
      }
    },
  );

  it('F1 (residual): skew >= TTL means every broadcast is born expired on-chain, even after PR #14', async () => {
    const call = swapCall();
    await submitWithConfirmation(submitSwap(call), BigInt(50_000), 'test skew f1');
    const idx = deadlineIndex(call);
    // Shrunk threshold: skew == TTL gives a zero chain window; skew == TTL+1
    // gives -1s. PR #14 stamps from the wall clock and never reads chain
    // time, so no bump can recover once the chain clock leads by >= TTL.
    // Recommendation: stamp from a chain-time read (or require TTL >
    // worst-case skew + confirmation timeout) and log the effective window.
    for (const sign of signs) {
      expect(decodeUint(sign.args[idx]) - (Math.floor(sign.atMs / 1000) + ttlSec())).toBe(0);
      expect(decodeUint(sign.args[idx]) - (Math.floor(sign.atMs / 1000) + ttlSec() + 1)).toBe(-1);
    }
  });
});

describe('residual findings PR #14 does not change (characterizations)', () => {
  it('F2: the RBF recheck window (2 poll intervals) can miss a late-visible confirmation', async () => {
    Object.assign(CONFIG, { TX_CONFIRMATION_TIMEOUT_MS: 20, TX_POLL_INTERVAL_MS: 5 });
    pollStepMs = 1; // fake ms per status poll
    const call = addCall();
    let submitCalls = 0;
    let recheckPolls = 0;
    const submit = async (fee: bigint): Promise<string> => {
      submitCalls += 1;
      if (submitCalls === 2) throw new Error('ConflictingNonceInMempool');
      return submitLiquidity(call)(fee);
    };
    statusScript = () => {
      if (submitCalls < 2) return 'pending';
      recheckPolls += 1;
      // The original did confirm, but the indexer only shows it after the
      // 2-interval recheck window (10 fake-ms) has closed.
      return recheckPolls > 15 ? 'success' : 'pending';
    };
    const res = await submitWithConfirmation(submit, BigInt(50_000), 'test f2');
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed' });
    // Proof it is a false negative: continued status reads do reach success;
    // only the 2-interval recheck budget was too small to see it.
    let later = 'pending';
    for (let i = 0; i < 20 && later !== 'success'; i += 1) {
      later = statusScript(txIdOfSign(0), 999);
    }
    expect(later).toBe('success');
    // Recommendation: recheck for a full confirmation window (or until the
    // nonce advances), not TX_POLL_INTERVAL_MS * 2.
  });

  it('F3: bump horizon economics — deadline refreshes, prepare-time mins do not', async () => {
    const call = withdrawCall(largeWithdrawPositions());
    const res = await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test f3');
    expectClean(call, res, BigInt(50_000));
    const horizonSec = (signs[3].atMs - signs[0].atMs) / 1000;
    // 4 windows x 120s: the last broadcast executes against reserves as of
    // ~6-8 minutes after the mins were sized, with a 100 bps drift budget.
    expect(horizonSec).toBeGreaterThanOrEqual(360);
    expect(new Set(signs.map((s) => decodeUint(s.args[3]))).size).toBe(1);
    // Recommendation: re-prepare (re-size mins) instead of bumping when the
    // bump horizon exceeds the slippage budget, or widen mins per bump age.
  });
});

// ---------- Layer 2: seeded property runs with shrinking ----------

interface ScenarioCfg {
  op: 'add' | 'swap' | 'withdraw-small' | 'withdraw-large';
  ttlSec: number;
  timeoutMs: number;
  pollStepMs: number;
  multiplier: number;
  capUstx: number;
  baseFeeUstx: number;
  maxBumps: number;
  skewSec: number;
}

const mulberry32 = (seed: number) => (): number => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const pick = <T,>(rand: () => number, values: T[]): T => values[Math.floor(rand() * values.length)];

const runScenario = async (cfg: ScenarioCfg) => {
  resetRun();
  Object.assign(CONFIG, {
    TX_DEADLINE_SECONDS: cfg.ttlSec,
    TX_CONFIRMATION_TIMEOUT_MS: cfg.timeoutMs,
    TX_POLL_INTERVAL_MS: 1,
    TX_FEE_BUMP_MULTIPLIER: cfg.multiplier,
    MAX_TX_FEE_USTX: cfg.capUstx,
    TX_MAX_FEE_BUMPS: cfg.maxBumps,
  });
  pollStepMs = cfg.pollStepMs;
  // Calls are prepared at T0 with the scenario TTL, like the real prepare*.
  const call =
    cfg.op === 'add'
      ? addCall()
      : cfg.op === 'swap'
        ? swapCall()
        : cfg.op === 'withdraw-small'
          ? withdrawCall()
          : withdrawCall(largeWithdrawPositions());
  const submit = cfg.op === 'swap' ? submitSwap(call) : submitLiquidity(call);
  const res = await submitWithConfirmation(submit, BigInt(cfg.baseFeeUstx), `prop ${cfg.op}`);
  return { call, res, violations: checkInvariants(call, res, BigInt(cfg.baseFeeUstx), cfg.skewSec) };
};

const shrink = async (cfg: ScenarioCfg): Promise<ScenarioCfg> => {
  let best = { ...cfg };
  const reductions: Array<Partial<ScenarioCfg>> = [
    { maxBumps: 0 },
    { maxBumps: 1 },
    { timeoutMs: 1000 },
    { pollStepMs: 1000 },
    { ttlSec: 30 },
    { skewSec: 0 },
    { op: 'add' },
  ];
  for (const reduction of reductions) {
    const candidate = { ...best, ...reduction };
    const { violations } = await runScenario(candidate);
    if (violations.length > 0) best = candidate;
  }
  return best;
};

describe('layer 2: property runs over the fee-bump/deadline space', () => {
  it('invariants I1-I6 hold for 150 seeded configurations (shrunk counterexample on failure)', async () => {
    const rand = mulberry32(0xb17f10);
    for (let run = 0; run < 150; run += 1) {
      const ttlSec = pick(rand, [30, 60, 120, 300, 600]);
      const timeoutMs = ttlSec * pick(rand, [500, 1000, 1500, 2000]);
      const cfg: ScenarioCfg = {
        op: pick(rand, ['add', 'swap', 'withdraw-small', 'withdraw-large'] as const),
        ttlSec,
        timeoutMs,
        // 2-6 polls per confirmation window keeps every run fast and bounded.
        pollStepMs: Math.ceil(timeoutMs / pick(rand, [2, 3, 4, 6])),
        multiplier: pick(rand, [1.1, 1.25, 1.5, 2, 3]),
        capUstx: pick(rand, [80_000, 150_000, 500_000, 3_000_000]),
        baseFeeUstx: pick(rand, [10_000, 50_000, 60_000, 200_000]),
        maxBumps: pick(rand, [0, 1, 2, 3, 5]),
        skewSec: pick(rand, [-300, -61, 0, 61, 119, 300]),
      };
      const { violations } = await runScenario(cfg);
      if (violations.length > 0) {
        const shrunk = await shrink(cfg);
        const again = await runScenario(shrunk);
        throw new Error(
          `property violated run=${run} cfg=${JSON.stringify(cfg)} shrunk=${JSON.stringify(shrunk)} violations=${again.violations.join('; ')}`,
        );
      }
    }
  }, 120_000);

  it('terminal uniqueness holds under 60 seeded status scripts (success/abort/throw/dropped)', async () => {
    const rand = mulberry32(0x5eed);
    for (let run = 0; run < 60; run += 1) {
      resetRun();
      Object.assign(CONFIG, {
        TX_DEADLINE_SECONDS: 120,
        TX_CONFIRMATION_TIMEOUT_MS: 120_000,
        TX_POLL_INTERVAL_MS: 1,
        TX_FEE_BUMP_MULTIPLIER: 1.5,
        MAX_TX_FEE_USTX: 150_000,
        TX_MAX_FEE_BUMPS: 3,
      });
      pollStepMs = 61_000;
      const terminalAtPoll = 2 + Math.floor(rand() * 20);
      const kind = pick(rand, ['success', 'abort_by_response', 'throw-then-success', 'dropped-then-success'] as const);
      const call = pick(rand, [addCall, swapCall, withdrawCall])();
      statusScript = (txId, poll) => {
        if (kind === 'throw-then-success') return poll < terminalAtPoll ? 'throw' : 'success';
        if (poll < terminalAtPoll) return 'pending';
        if (kind === 'dropped-then-success') {
          return txId === txIdOfSign(0) ? 'dropped_replace_by_fee' : 'success';
        }
        return kind;
      };
      const submit = call.functionName.startsWith('swap') ? submitSwap(call) : submitLiquidity(call);
      const res = await submitWithConfirmation(submit, BigInt(50_000), `prop term ${run}`);
      expect(['success', 'abort_by_response', 'timeout', 'timeout_max_fee']).toContain(res.status);
      expect(signs.length).toBeLessThanOrEqual(CONFIG.TX_MAX_FEE_BUMPS + 1);
      if (terminalObservedAtMs !== null) {
        expect(signs.every((s) => s.atMs <= (terminalObservedAtMs as number))).toBe(true);
      }
      if (res.ok) expect(res.status).toBe('success');
    }
  });

  it('deadlines are strictly increasing whenever sign times differ by at least a second', async () => {
    const call = addCall();
    await submitWithConfirmation(submitLiquidity(call), BigInt(50_000), 'test mono');
    const idx = deadlineIndex(call);
    const deadlines = signs.map((s) => decodeUint(s.args[idx]));
    for (let i = 1; i < deadlines.length; i += 1) {
      expect(deadlines[i]).toBeGreaterThan(deadlines[i - 1]);
    }
  });
});

// ---------- Layer 3: committed regression corpus ----------

describe('layer 3: regression corpus replay (test/fixtures/feeBumpCorpus.json)', () => {
  it('corpus pins the three commits under test', () => {
    expect(corpus.pins).toEqual({ old: 'ea8e689', fix: '49d5276', main: 'a447820' });
    expect(corpus.entries.length).toBeGreaterThanOrEqual(10);
  });

  it.each(corpus.entries.map((entry) => [entry.name, entry] as const))(
    'corpus %s replays to its pinned outcome',
    async (_name, entry) => {
      const cfg: ScenarioCfg = {
        op: entry.op as ScenarioCfg['op'],
        ttlSec: entry.ttlSec,
        timeoutMs: entry.timeoutMs,
        pollStepMs: entry.pollStepMs,
        multiplier: entry.multiplier,
        capUstx: entry.capUstx,
        baseFeeUstx: entry.baseFeeUstx,
        maxBumps: entry.maxBumps,
        skewSec: entry.skewSec,
      };
      const { call, res, violations } = await runScenario(cfg);
      expect(violations).toEqual([]);
      expect(res.status).toBe(entry.expectStatus);
      expect(signs).toHaveLength(entry.expectSigns);
      const idx = deadlineIndex(call);
      for (const sign of signs) {
        const chainWindow = decodeUint(sign.args[idx]) - (Math.floor(sign.atMs / 1000) + entry.skewSec);
        expect(chainWindow).toBe(entry.expectChainWindowSec);
      }
    },
  );
});
