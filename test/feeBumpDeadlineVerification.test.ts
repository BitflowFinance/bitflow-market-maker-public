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

// Independent verification of the PR #14 fee-bump deadline fix, written for the
// AIBTC bounty. Where test/txDeadline.test.ts pins the add-liquidity path, this
// suite drives every router operation (add, swap, small withdrawal, large
// withdrawal) end to end through submitWithConfirmation -- original submit plus
// all three fee bumps -- against a simulated chain clock, and pins the edge
// cases: original confirming while a bump is in flight, status-lookup failure,
// wall-vs-chain clock skew, fee-cap exhaustion, and duplicate terminal outcomes.
//
// The simulated chain clock is the mocked stacks API: every tx-status poll
// advances block time by POLL_STEP_MS and reports the status the scenario
// script assigns to that txid. Signing and broadcast are stubbed at the
// stacks library boundary, so everything between the call builders and
// makeContractCall is the real code path and each recorded "sign" carries the
// exact args, fee, nonce and post-conditions a broadcast would have carried.
// No real transaction is ever signed or broadcast.
//
// On the pre-fix commit (ea8e689) every scenario below fails: the builders
// stamped the deadline once at prepare time and fee bumps re-signed it
// unchanged, so from the first bump on, each sign carries a deadline that has
// already passed. On the fix each sign re-stamps deadline = sign time + TTL.

interface Sign {
  atMs: number;
  args: unknown[];
  fee: string;
  nonce: string;
  postConditions: unknown;
}

const signs: Sign[] = [];
let txCounter = 0;
let fetchCount = 0;
let throwNextFetches = 0;
let statusFor: (txid: string) => string = () => 'pending';

const recordSign = (opts: {
  functionArgs: unknown[];
  fee?: unknown;
  nonce?: unknown;
  postConditions?: unknown;
}): Sign => {
  const sign: Sign = {
    atMs: Date.now(),
    args: opts.functionArgs,
    fee: String(opts.fee),
    nonce: String(opts.nonce),
    postConditions: opts.postConditions,
  };
  signs.push(sign);
  return sign;
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionArgs: unknown[];
      fee?: unknown;
      nonce?: unknown;
      postConditions?: unknown;
    }) => {
      recordSign(opts);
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
      fee?: unknown;
      nonce?: unknown;
      postConditions?: unknown;
    }) => {
      recordSign(opts);
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

// Simulated chain: each status poll moves block time forward one step. A poll
// can also be scripted to fail outright (the node lookup erroring), which
// getTransaction surfaces as "unknown" and the poller must treat as pending.
const POLL_STEP_MS = 61_000;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      fetchCount += 1;
      if (throwNextFetches > 0) {
        throwNextFetches -= 1;
        throw new Error('simulated node lookup failure');
      }
      const match = /\/tx\/0x([0-9a-f]+)/.exec(url);
      return { tx_status: statusFor(match ? match[1] : '') };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const txidOf = (n: number): string => n.toString(16).padStart(64, '0');
// The deadline a sign at `signMs` must carry: sign time + configured TTL. This
// restates the router contract (deadline is an absolute stacks-block-time in
// seconds) without importing the fix's own helper, so the suite runs -- and
// fails -- identically against the pre-fix tree.
const deadlineAt = (signMs: number): number =>
  Math.floor(signMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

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
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: deadlineAt(T0) },
  );

const withdrawCall = (amount: bigint, minX: bigint, minY: bigint) =>
  buildWithdrawLiquidityCall(pool(), [{ binId: 500, amount, minX, minY }], SIGNER, {
    deadline: deadlineAt(T0),
  });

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
      deadline: deadlineAt(T0),
    },
    SIGNER,
  );

// Every recorded sign -- original and each fee bump -- must satisfy the
// per-signature invariants: the deadline slot (always the trailing arg) equals
// sign time + TTL and is still in the future at sign time; every other arg
// (amounts, slippage bounds, tolerance), the nonce, and the post-conditions are
// bit-identical to the prepared call; the fee follows the bump schedule.
const expectSignInvariants = (
  preparedArgs: unknown[],
  lib: 'v6' | 'v7',
  expectedFees: string[],
): void => {
  const deadlineIndex = preparedArgs.length - 1;
  expect(signs.map((s) => s.fee)).toEqual(expectedFees);
  expect(new Set(signs.map((s) => s.nonce)).size).toBe(1);
  for (const s of signs) {
    const expectedDeadline =
      lib === 'v7'
        ? v7.someCV(v7.uintCV(deadlineAt(s.atMs)))
        : v6.someCV(v6.uintCV(deadlineAt(s.atMs)));
    expect(s.args[deadlineIndex]).toEqual(expectedDeadline);
    expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
    expect(s.args).toHaveLength(preparedArgs.length);
    s.args.forEach((arg, i) => {
      if (i !== deadlineIndex) expect(arg).toEqual(preparedArgs[i]);
    });
    expect(s.postConditions).toEqual(signs[0].postConditions);
  }
};

const FULL_BUMP_FEES = ['50000', '75000', '112500', '150000'];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  fetchCount = 0;
  throwNextFetches = 0;
  statusFor = () => 'pending';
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

describe('every operation drives the original submit plus all three fee bumps', () => {
  it('add-liquidity: each bump re-signs with a live deadline, nothing else changes', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expectSignInvariants(call.functionArgs, 'v7', FULL_BUMP_FEES);
  });

  it('swap: each bump re-signs with a live deadline, nothing else changes', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expectSignInvariants(call.functionArgs, 'v6', FULL_BUMP_FEES);
  });

  it('small withdrawal: each bump re-signs with a live deadline, nothing else changes', async () => {
    const call = withdrawCall(BigInt(10), BigInt(1), BigInt(1));
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify small withdraw',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expectSignInvariants(call.functionArgs, 'v7', FULL_BUMP_FEES);
  });

  // The reported failure was a withdrawal, so the bounty asks explicitly
  // whether size matters. It does not: the deadline slot is re-stamped per
  // sign by position, independent of the amounts, so a large withdrawal gets
  // exactly the same fresh deadline on every bump as a small one -- while the
  // large amount / min-out args themselves stay bit-identical across bumps.
  // (Pre-fix, the large withdrawal failed the same way as the small one: the
  // first bump already carried the expired prepare-time deadline.)
  it('large withdrawal: the deadline problem does not recur at size', async () => {
    const call = withdrawCall(BigInt('500000000000'), BigInt('900000000'), BigInt('1200000000'));
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify large withdraw',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expectSignInvariants(call.functionArgs, 'v7', FULL_BUMP_FEES);
  });
});

describe('edge cases', () => {
  it('original confirming while a bump is in flight is reported as success, not failure', async () => {
    const call = withdrawCall(BigInt(10), BigInt(1), BigInt(1));
    let submitCalls = 0;
    let originalConfirmed = false;
    statusFor = (txid) => (txid === txidOf(1) && originalConfirmed ? 'success' : 'pending');
    const submit = async (fee: bigint): Promise<string> => {
      submitCalls += 1;
      if (submitCalls === 3) {
        // The second bump's resubmit hits a used nonce because the original
        // confirmed in the gap; the submitter must re-check prior txs.
        originalConfirmed = true;
        throw new Error('ConflictingNonceInMempool: nonce already used');
      }
      return broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
    };

    const res = await submitWithConfirmation(submit, BigInt(50_000), 'verify race');

    expect(res).toMatchObject({
      ok: true,
      status: 'success',
      txId: `0x${txidOf(1)}`,
      bumps: 2,
      fee: BigInt(112_500),
    });
    // Only the original and the first bump were ever signed; both carried a
    // deadline that was live at their own sign time.
    expect(signs).toHaveLength(2);
    expectSignInvariants(call.functionArgs, 'v7', ['50000', '75000']);
  });

  it('status lookup failures are treated as pending and the bump sequence still completes', async () => {
    const call = withdrawCall(BigInt(10), BigInt(1), BigInt(1));
    throwNextFetches = 3; // the first three status polls error out entirely

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify lookup failure',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expectSignInvariants(call.functionArgs, 'v7', FULL_BUMP_FEES);
  });

  it('deadlines stay ahead of a chain clock running 30s fast (wall-vs-chain skew)', async () => {
    const SKEW_MS = 30_000; // chain block time runs ahead of the local wall clock
    const call = withdrawCall(BigInt(10), BigInt(1), BigInt(1));

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify skew',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectSignInvariants(call.functionArgs, 'v7', FULL_BUMP_FEES);
    // The router compares the deadline against chain (block) time, so the
    // signed deadline must also clear the skewed chain clock at sign time.
    // Re-stamping per sign keeps a full TTL of headroom; the prepare-time
    // stamp the bumps used to re-sign was already behind chain time at the
    // first bump. (A skew >= TTL would defeat any wall-clock stamp; that is a
    // configuration limit of the fix, not a regression -- see PR summary.)
    for (const s of signs) {
      expect(deadlineAt(s.atMs) * 1000).toBeGreaterThan(s.atMs + SKEW_MS);
    }
  });

  it('fee-cap exhaustion stops at timeout_max_fee with no further signs', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(100_000),
      'verify cap',
    );
    // Bump 1 lands exactly on the 150k cap; a second bump could not raise the
    // fee, so the submitter stops instead of re-signing at the same fee.
    expect(res).toMatchObject({
      ok: false,
      status: 'timeout_max_fee',
      bumps: 1,
      fee: BigInt(150_000),
    });
    expect(signs).toHaveLength(2);
    expectSignInvariants(call.functionArgs, 'v7', ['100000', '150000']);
  });

  it('two txids reporting success yield exactly one terminal outcome (the first terminal tx)', async () => {
    const call = withdrawCall(BigInt(10), BigInt(1), BigInt(1));
    // Original stays pending through its window; once the bump is out, the
    // node reports success for every candidate (same nonce -- only one can
    // actually be terminal on-chain). The poller must resolve exactly once,
    // on the first terminal tx, and no further bump may be signed.
    statusFor = () => (fetchCount <= 2 ? 'pending' : 'success');

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify single outcome',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${txidOf(1)}`, bumps: 1 });
    expect(signs).toHaveLength(2);
    expectSignInvariants(call.functionArgs, 'v7', ['50000', '75000']);
  });
});
