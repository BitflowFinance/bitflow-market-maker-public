import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

const state = vi.hoisted(() => ({
  signs: [] as Array<{
    txId: string;
    atMs: number;
    chainTimeSec: number;
    sdk: 'v6' | 'v7';
    functionName: string;
    nonce: bigint;
    fee: bigint;
    functionArgs: unknown[];
    postConditions: unknown[];
    postConditionMode: unknown;
  }>,
  broadcastLog: [] as string[],
  txCounter: 0,
  chainClockOffsetSec: 0,
  pollStepMs: 61_000,
  broadcastErrorOnCall: null as number | null,
  pollCalls: 0,
  deadlineSeconds: 120,
  pollHandler: (async () => ({ tx_status: 'pending' })) as (
    txId: string,
    pollIndex: number,
  ) => Promise<{ tx_status?: string }>,
}));

type RecordedSign = (typeof state.signs)[number];
const { signs, broadcastLog } = state;

const simulatedChainTimeSec = (): number => Math.floor(Date.now() / 1000) + state.chainClockOffsetSec;
const expectedDeadline = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const extractOptionalUint = (arg: unknown): bigint | null => {
  const cv = arg as { value?: { value?: unknown } };
  if (cv && cv.value && cv.value.value !== undefined) {
    return BigInt(String(cv.value.value));
  }
  return null;
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionName: string;
      functionArgs: unknown[];
      nonce: number | bigint;
      fee: number | bigint;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => {
      const txId = `0x${(++state.txCounter).toString(16).padStart(64, '0')}`;
      state.signs.push({
        txId,
        atMs: Date.now(),
        chainTimeSec: Math.floor(Date.now() / 1000) + state.chainClockOffsetSec,
        sdk: 'v7',
        functionName: opts.functionName,
        nonce: BigInt(opts.nonce),
        fee: BigInt(opts.fee),
        functionArgs: opts.functionArgs,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return { _mockTxId: txId };
    },
    broadcastTransaction: async (opts: { transaction: unknown }) => {
      const callNum = state.broadcastLog.length + 1;
      if (state.broadcastErrorOnCall === callNum) {
        throw new Error('ConflictingNonceInMempool: original transaction already confirmed');
      }
      const txId = (opts.transaction as { _mockTxId: string })._mockTxId;
      state.broadcastLog.push(txId);
      return { txid: txId.slice(2) };
    },
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionName: string;
      functionArgs: unknown[];
      nonce: number | bigint;
      fee: number | bigint;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => {
      const txId = `0x${(++state.txCounter).toString(16).padStart(64, '0')}`;
      state.signs.push({
        txId,
        atMs: Date.now(),
        chainTimeSec: Math.floor(Date.now() / 1000) + state.chainClockOffsetSec,
        sdk: 'v6',
        functionName: opts.functionName,
        nonce: BigInt(opts.nonce),
        fee: BigInt(opts.fee),
        functionArgs: opts.functionArgs,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return { _mockTxId: txId };
    },
    // v6 takes (tx, network) while v7 takes ({ transaction, network })
    broadcastTransaction: async (txOrOpts: unknown) => {
      const callNum = state.broadcastLog.length + 1;
      if (state.broadcastErrorOnCall === callNum) {
        throw new Error('ConflictingNonceInMempool: original transaction already confirmed');
      }
      const tx =
        txOrOpts && typeof txOrOpts === 'object' && 'transaction' in txOrOpts
          ? (txOrOpts as { transaction: { _mockTxId: string } }).transaction
          : (txOrOpts as { _mockTxId: string });
      state.broadcastLog.push(tx._mockTxId);
      return { txid: tx._mockTxId.slice(2) };
    },
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      state.pollCalls += 1;
      vi.setSystemTime(Date.now() + state.pollStepMs);
      const txId = url.split('/').pop() || '';
      return state.pollHandler(txId, state.pollCalls);
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 6, 12, 0, 0);
const FIXED_NONCE = 7;
const savedConfig = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const initialDeadline = (): number => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const makeAddCall = () =>
  buildAddLiquidityCall(
    pool(),
    [
      {
        binId: 500,
        offset: 0,
        xAmount: BigInt(100_000),
        yAmount: BigInt(4_500_000),
        minDlp: BigInt(12_345),
        maxXFee: BigInt(500),
        maxYFee: BigInt(1_500),
      },
    ],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: initialDeadline() },
  );

const makeSwapCall = () =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(250_000),
      minReceived: BigInt(225_000_000),
      xForY: true,
      maxSteps: 8,
      deadline: initialDeadline(),
    },
    SIGNER,
  );

const makeSmallWithdrawCall = () =>
  buildWithdrawLiquidityCall(
    pool(),
    [{ binId: 500, amount: BigInt(50_000), minX: BigInt(1_000), minY: BigInt(45_000) }],
    SIGNER,
    { deadline: initialDeadline() },
  );

// Multi-bin large withdrawal spanning 27 bins (curve half-width 13, large balances/reserves).
const makeLargeWithdrawCall = () => {
  const bins = Array.from({ length: 27 }, (_, idx) => {
    const binId = 487 + idx;
    const distance = Math.abs(500 - binId);
    const scale = BigInt(14 - distance);
    return {
      binId,
      amount: BigInt(50_000_000) * scale,
      minX: binId >= 500 ? BigInt(2_500_000) * scale : BigInt(0),
      minY: binId <= 500 ? BigInt(120_000_000) * scale : BigInt(0),
    };
  });
  return buildWithdrawLiquidityCall(pool(), bins, SIGNER, { deadline: initialDeadline() });
};

const assertBumpedSignaturesValid = (
  deadlineIndex: number,
  expectedInitialArgs: unknown[],
  expectedPcs: unknown[],
  expectedPcMode: unknown,
) => {
  expect(signs).toHaveLength(4);
  expect(signs.map((s) => s.fee)).toEqual([
    BigInt(50_000),
    BigInt(75_000),
    BigInt(112_500),
    BigInt(150_000),
  ]);
  for (const s of signs) {
    expect(s.nonce).toBe(BigInt(FIXED_NONCE));
    expect(s.fee <= BigInt(CONFIG.MAX_TX_FEE_USTX)).toBe(true);
    expect(s.postConditions).toEqual(expectedPcs);
    expect(s.postConditionMode).toBe(expectedPcMode);
    // Amount, slippage, pool, and all non-deadline args stay identical across bumps.
    expect(s.functionArgs.slice(0, deadlineIndex)).toEqual(expectedInitialArgs.slice(0, deadlineIndex));

    const stamped = extractOptionalUint(s.functionArgs[deadlineIndex]);
    const want = BigInt(expectedDeadline(s.atMs));
    expect(stamped).toBe(want);
    expect(Number(stamped)).toBeGreaterThan(s.chainTimeSec);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  broadcastLog.length = 0;
  state.txCounter = 0;
  state.pollCalls = 0;
  state.chainClockOffsetSec = 0;
  state.pollStepMs = 61_000;
  state.broadcastErrorOnCall = null;
  state.pollHandler = async () => ({ tx_status: 'pending' });

  Object.assign(CONFIG, {
    SIGNER_KEY: '0'.repeat(64),
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MIN_TX_FEE_USTX: 50_000,
    MAX_TX_FEE_USTX: 150_000,
    NFT_PC_BIN_ID_BUFFER: 0,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, savedConfig);
});

describe('PR #14 fee-bump deadline verification across all router operations', () => {
  it('re-stamps add-liquidity across original + 3 bumps while keeping nonce/amounts/slippage/PCs/fee cap fixed', async () => {
    const call = makeAddCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: FIXED_NONCE, fee }),
      BigInt(50_000),
      'verify-add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertBumpedSignaturesValid(
      call.functionArgs.length - 1,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
    );
    expect(signs[3].functionArgs[call.functionArgs.length - 1]).toEqual(
      v7.someCV(v7.uintCV(expectedDeadline(signs[3].atMs))),
    );
  });

  it('re-stamps swap across original + 3 bumps while keeping nonce/amounts/slippage/PCs/fee cap fixed', async () => {
    const call = makeSwapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: FIXED_NONCE, fee }),
      BigInt(50_000),
      'verify-swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertBumpedSignaturesValid(
      call.functionArgs.length - 1,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
    );
    expect(signs[3].functionArgs[call.functionArgs.length - 1]).toEqual(
      v6.someCV(v6.uintCV(expectedDeadline(signs[3].atMs))),
    );
  });

  it('re-stamps a small 1-bin withdrawal across original + 3 bumps without mutating minX/minY/LP PCs', async () => {
    const call = makeSmallWithdrawCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: FIXED_NONCE, fee }),
      BigInt(50_000),
      'verify-small-withdraw',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertBumpedSignaturesValid(
      call.functionArgs.length - 1,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
    );
  });

  it('re-stamps a large 27-bin withdrawal across original + 3 bumps (re-stamp bug does not recur on large withdrawals)', async () => {
    const call = makeLargeWithdrawCall();
    expect(call.postConditions.length).toBeGreaterThanOrEqual(30);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: FIXED_NONCE, fee }),
      BigInt(50_000),
      'verify-large-withdraw',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertBumpedSignaturesValid(
      call.functionArgs.length - 1,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
    );
  });

  it('succeeds when a bumped large withdrawal mines against simulated chain clock without ERR_DEADLINE_PASSED', async () => {
    state.pollStepMs = 25_000;
    const call = makeLargeWithdrawCall();
    const deadlineIdx = call.functionArgs.length - 1;
    // Approve confirmation on bump #2 ONLY if its signed deadline >= simulated chain time.
    state.pollHandler = async (txId) => {
      const signed = signs.find((s) => s.txId === txId);
      if (signs.length >= 3 && signed && signed === signs[2]) {
        const dl = extractOptionalUint(signed.functionArgs[deadlineIdx]);
        if (dl !== null && Number(dl) >= simulatedChainTimeSec()) {
          return { tx_status: 'success' };
        }
        return { tx_status: 'abort_by_response' };
      }
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: FIXED_NONCE, fee }),
      BigInt(50_000),
      'verify-large-withdraw-confirm-on-bump2',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(2);
    expect(res.fee).toBe(BigInt(112_500));
    expect(res.txId).toBe(signs[2].txId);
  });
});

describe('Edge cases, failure recovery, clock skew, and cap exhaustion', () => {
  it('original confirming while a bump is in flight resolves once with zero duplicate terminal outcomes', async () => {
    const call = makeLargeWithdrawCall();
    // Broadcast #2 throws ConflictingNonceInMempool because tx #1 confirmed in the gap.
    state.broadcastErrorOnCall = 2;
    state.pollHandler = async (txId) => {
      if (broadcastLog.length === 1 && signs.length === 2 && txId === signs[0].txId) {
        return { tx_status: 'success' };
      }
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: FIXED_NONCE, fee }),
      BigInt(50_000),
      'verify-inflight-confirm',
    );
    expect(res).toEqual({
      ok: true,
      txId: signs[0].txId,
      status: 'success',
      fee: BigInt(75_000),
      bumps: 1,
    });
    expect(broadcastLog).toHaveLength(1);
  });

  it('recovers cleanly from transient status lookup failures (getTransaction throwing / returning null)', async () => {
    const call = makeSmallWithdrawCall();
    state.pollStepMs = 30_000;
    state.pollHandler = async (_txId, count) => {
      if (count <= 2) {
        // Simulates network failure caught inside getTransaction -> returns null; bump never even needed.
        throw new Error('503 service unavailable');
      }
      return { tx_status: 'success' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: FIXED_NONCE, fee }),
      BigInt(50_000),
      'verify-status-lookup-failure',
    );
    expect(res).toEqual({
      ok: true,
      txId: signs[0].txId,
      status: 'success',
      fee: BigInt(50_000),
      bumps: 0,
    });
    expect(signs).toHaveLength(1);
  });

  it('documents residual failure mode: severe host clock lag behind stacks-block-time still causes expired deadlines', async () => {
    // Wall clock Date.now() is 130s behind chain stacks-block-time (> TX_DEADLINE_SECONDS=120).
    // Because txDeadline() reads Date.now() rather than chain tip time, every broadcast still lands expired on-chain.
    state.chainClockOffsetSec = 130;
    const call = makeLargeWithdrawCall();
    const deadlineIdx = call.functionArgs.length - 1;
    let outcomeCount = 0;

    state.pollHandler = async (txId) => {
      const signed = signs.find((s) => s.txId === txId);
      if (signed) {
        const dl = extractOptionalUint(signed.functionArgs[deadlineIdx]);
        if (dl !== null && Number(dl) < simulatedChainTimeSec()) {
          outcomeCount += 1;
          return { tx_status: 'abort_by_response' };
        }
      }
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: FIXED_NONCE, fee }),
      BigInt(50_000),
      'verify-clock-skew',
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(res.bumps).toBe(0);
    expect(outcomeCount).toBe(1);
  });

  it('documents residual failure mode: late mining of stale original tx_0 aborts even after bump tx_1 re-stamps', async () => {
    const call = makeLargeWithdrawCall();
    const deadlineIdx = call.functionArgs.length - 1;
    // tx_0 has T0+120; once bump tx_1 is broadcast at T0+122, tx_0 is past its deadline.
    // Because pollOutcome still checks tx_0 in txIds, tx_0 mining late as abort_by_response aborts the call.
    state.pollHandler = async (txId) => {
      const signed = signs.find((s) => s.txId === txId);
      if (signs.length >= 2 && signed && signed === signs[0]) {
        const dl = extractOptionalUint(signed.functionArgs[deadlineIdx]);
        if (dl !== null && Number(dl) < simulatedChainTimeSec()) {
          return { tx_status: 'abort_by_response' };
        }
      }
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: FIXED_NONCE, fee }),
      BigInt(50_000),
      'verify-stale-tx0-abort',
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(res.txId).toBe(signs[0].txId);
    expect(res.bumps).toBe(1);
  });

  it('stops cleanly at MAX_TX_FEE_USTX cap exhaustion with status=timeout_max_fee and zero cap overrun', async () => {
    CONFIG.TX_MAX_FEE_BUMPS = 10;
    CONFIG.MAX_TX_FEE_USTX = 150_000;
    const call = makeLargeWithdrawCall();

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: FIXED_NONCE, fee }),
      BigInt(50_000),
      'verify-cap-exhaustion',
    );
    expect(res).toEqual({
      ok: false,
      txId: signs[3].txId,
      status: 'timeout_max_fee',
      fee: BigInt(150_000),
      bumps: 3,
    });
    expect(signs.map((s) => s.fee)).toEqual([
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
  });

  it('halts immediately with bumps=0 when baseFee already equals MAX_TX_FEE_USTX', async () => {
    CONFIG.MAX_TX_FEE_USTX = 150_000;
    const call = makeSmallWithdrawCall();

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: FIXED_NONCE, fee }),
      BigInt(150_000),
      'verify-already-at-cap',
    );
    expect(res).toEqual({
      ok: false,
      txId: signs[0].txId,
      status: 'timeout_max_fee',
      fee: BigInt(150_000),
      bumps: 0,
    });
    expect(signs).toHaveLength(1);
  });
});
