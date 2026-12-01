import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
  prepareWithdrawLiquidity,
  WithdrawPosition,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

/**
 * Captured signing record for each original and replace-by-fee broadcast.
 * Captures wall clock at sign time, simulated chain time at sign/mine time,
 * nonce, fee, post-conditions, and Clarity function arguments.
 */
interface CapturedSign {
  atMs: number;
  chainTimeSec: number;
  contractAddress: string;
  contractName: string;
  functionName: string;
  functionArgs: unknown[];
  nonce: bigint | number;
  fee: bigint;
  postConditions: unknown[];
  postConditionMode: unknown;
}

const signs: CapturedSign[] = [];
const broadcastTxIds: string[] = [];
let txCounter = 0;

/** Simulated chain clock state: chainTimeSec = floor(wall / 1000) + chainSkewSec. */
let chainSkewSec = 0;
let pollStepMs = 25_000;
let broadcastImpl: (tx: { txid: string }) => Promise<{ txid?: string; error?: string; reason?: string }> = async (
  tx,
) => ({ txid: tx.txid });
let txStatusHandler: (txId: string, pollCount: number) => Promise<{ tx_status?: string }> = async () => ({
  tx_status: 'pending',
});
let statusPollCount = 0;

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const SMALL_WITHDRAW_POSITIONS: WithdrawPosition[] = [
  { binId: 500, amount: BigInt(10_000), minX: BigInt(500), minY: BigInt(2_500_000) },
];
const LARGE_BIN_IDS = Array.from({ length: 21 }, (_, idx) => 490 + idx);

const simulatedChainTimeSec = (): number => Math.floor(Date.now() / 1000) + chainSkewSec;
const expectedDeadlineAt = (ms: number): number => Math.floor(ms / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const extractOptionalUint = (cv: unknown): bigint | null => {
  const outer = cv as { value?: { value?: bigint } } | undefined;
  return typeof outer?.value?.value === 'bigint' ? outer.value.value : null;
};

const makeLargeWithdrawBffFixtures = () => {
  const userBins = LARGE_BIN_IDS.map((unsignedId, i) => ({
    binIdUnsigned: unsignedId,
    binIdSigned: unsignedId - 500,
    userShares: (BigInt(5_000_000) + BigInt(i) * BigInt(250_000)).toString(),
    binShares: '20000000',
    reserveX: (BigInt(400_000) + BigInt(i) * BigInt(10_000)).toString(),
    reserveY: (BigInt(80_000_000) + BigInt(i) * BigInt(2_000_000)).toString(),
  }));
  const ladderBins = LARGE_BIN_IDS.map((unsignedId, i) => ({
    bin_id: unsignedId - 500,
    liquidity: '20000000',
    reserve_x: userBins[i].reserveX,
    reserve_y: userBins[i].reserveY,
    price: '60000000000',
  }));
  return { userBins, ladderBins };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      contractAddress: string;
      contractName: string;
      functionName: string;
      functionArgs: unknown[];
      nonce: bigint | number;
      fee: bigint;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => {
      const idx = signs.length;
      signs.push({
        atMs: Date.now(),
        chainTimeSec: simulatedChainTimeSec(),
        contractAddress: opts.contractAddress,
        contractName: opts.contractName,
        functionName: opts.functionName,
        functionArgs: opts.functionArgs,
        nonce: opts.nonce,
        fee: opts.fee,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return { idx };
    },
    broadcastTransaction: async ({ transaction }: { transaction: { idx: number } }) => {
      const nextId = (++txCounter).toString(16).padStart(64, '0');
      const res = await broadcastImpl({ txid: nextId });
      if (res.txid) broadcastTxIds.push(`0x${res.txid}`);
      void transaction;
      return res;
    },
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: {
      contractAddress: string;
      contractName: string;
      functionName: string;
      functionArgs: unknown[];
      nonce: bigint | number;
      fee: bigint;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => {
      const idx = signs.length;
      signs.push({
        atMs: Date.now(),
        chainTimeSec: simulatedChainTimeSec(),
        contractAddress: opts.contractAddress,
        contractName: opts.contractName,
        functionName: opts.functionName,
        functionArgs: opts.functionArgs,
        nonce: opts.nonce,
        fee: opts.fee,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return { idx };
    },
    broadcastTransaction: async () => {
      const nextId = (++txCounter).toString(16).padStart(64, '0');
      const res = await broadcastImpl({ txid: nextId });
      if (res.txid) broadcastTxIds.push(`0x${res.txid}`);
      return res;
    },
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      if (url.includes('/extended/v1/tx/')) {
        statusPollCount += 1;
        vi.setSystemTime(Date.now() + pollStepMs);
        const txId = url.split('/extended/v1/tx/')[1] ?? '';
        return txStatusHandler(txId, statusPollCount);
      }
      if (url.includes('/quotes/v2/pools/')) {
        return {
          pool_id: POOL,
          pool_token: POOL,
          active_bin: 0,
          token_x: CONFIG.BASE_TOKEN_CONTRACT,
          token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
        };
      }
      if (url.includes('/current-bins')) {
        const { userBins } = makeLargeWithdrawBffFixtures();
        return { clean: true, complete: true, tipLag: 0, bins: userBins };
      }
      if (url.includes('/quotes/v2/bins/')) {
        const { ladderBins } = makeLargeWithdrawBffFixtures();
        return { success: true, bins: ladderBins };
      }
      throw new Error(`Unexpected unmocked fetchJson URL: ${url}`);
    },
  };
});

const savedConfig = { ...CONFIG };
const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

function assertInvariantsAcrossSigns(
  captured: CapturedSign[],
  baselineArgs: unknown[],
  baselinePostConditions: unknown[],
  baselinePostConditionMode: unknown,
  expectedNonce: bigint | number,
  maxFeeUstx: bigint,
  isV7: boolean,
): void {
  const deadlineIdx = baselineArgs.length - 1;
  const baselinePrefix = baselineArgs.slice(0, deadlineIdx);
  for (let i = 0; i < captured.length; i++) {
    const s = captured[i];
    const expDeadline = expectedDeadlineAt(s.atMs);
    const expectedCv = isV7 ? v7.someCV(v7.uintCV(expDeadline)) : v6.someCV(v6.uintCV(expDeadline));
    expect(s.functionArgs[deadlineIdx]).toEqual(expectedCv);
    expect(extractOptionalUint(s.functionArgs[deadlineIdx])).toBe(BigInt(expDeadline));
    expect(s.functionArgs.slice(0, deadlineIdx)).toEqual(baselinePrefix);
    expect(s.postConditions).toEqual(baselinePostConditions);
    expect(s.postConditionMode).toEqual(baselinePostConditionMode);
    expect(Number(s.nonce)).toBe(Number(expectedNonce));
    expect(s.fee <= maxFeeUstx).toBe(true);
    if (i > 0) {
      expect(s.fee >= captured[i - 1].fee).toBe(true);
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  broadcastTxIds.length = 0;
  txCounter = 0;
  statusPollCount = 0;
  chainSkewSec = 0;
  pollStepMs = 25_000;
  broadcastImpl = async (tx) => ({ txid: tx.txid });
  txStatusHandler = async () => ({ tx_status: 'pending' });
  Object.assign(CONFIG, {
    ENVIRONMENT_TYPE: 'dev',
    EXECUTION_MODE: 'dry_run',
    SIGNER_ADDRESS: SIGNER,
    SIGNER_KEY: 'stubbed-key-no-mainnet',
    BFF_API_VERSION: 'v2',
    BFF_MAX_TIP_LAG: 0,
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
  Object.assign(CONFIG, savedConfig);
});

describe('PR #14 verification with simulated chain clock', () => {
  it('re-stamps add-liquidity deadline on original + all 3 fee bumps while preserving slippage, PCs, nonce, and fee cap', async () => {
    const initialDeadline = expectedDeadlineAt(T0);
    const call = buildAddLiquidityCall(
      pool(),
      [
        {
          binId: 500,
          offset: 0,
          xAmount: BigInt(10_000),
          yAmount: BigInt(6_000_000),
          minDlp: BigInt(95_000),
          maxXFee: BigInt(30),
          maxYFee: BigInt(18_000),
        },
      ],
      SIGNER,
      {
        activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
        deadline: initialDeadline,
      },
    );

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'add-liquidity verify',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expect(signs.map((s) => s.fee)).toEqual([
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    assertInvariantsAcrossSigns(
      signs,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
      11,
      BigInt(150_000),
      true,
    );
    // All 3 bumps hold strictly future deadlines against chain time at broadcast.
    for (const s of signs.slice(1)) {
      const d = Number(extractOptionalUint(s.functionArgs[s.functionArgs.length - 1]));
      expect(d).toBeGreaterThan(s.chainTimeSec);
      expect(s.chainTimeSec).toBeGreaterThan(initialDeadline);
    }
  });

  it('re-stamps swap deadline on original + all 3 fee bumps while preserving amount, slippage, post-conditions, nonce, and fee cap', async () => {
    const initialDeadline = expectedDeadlineAt(T0);
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(250_000),
        minReceived: BigInt(242_500),
        xForY: true,
        maxSteps: 12,
        deadline: initialDeadline,
      },
      SIGNER,
    );

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 12, fee }),
      BigInt(40_000),
      'swap verify',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(135_000) });
    expect(signs).toHaveLength(4);
    assertInvariantsAcrossSigns(
      signs,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
      12,
      BigInt(150_000),
      false,
    );
    expect(Number(extractOptionalUint(signs[3].functionArgs[signs[3].functionArgs.length - 1]))).toBeGreaterThan(
      signs[3].chainTimeSec,
    );
  });

  it('re-stamps small withdrawal (1 bin) deadline on original + all 3 fee bumps with invariants intact', async () => {
    const initialDeadline = expectedDeadlineAt(T0);
    const call = buildWithdrawLiquidityCall(pool(), SMALL_WITHDRAW_POSITIONS, SIGNER, {
      deadline: initialDeadline,
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 13, fee }),
      BigInt(50_000),
      'small withdraw verify',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    assertInvariantsAcrossSigns(
      signs,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
      13,
      BigInt(150_000),
      true,
    );
  });

  it('re-stamps large multi-bin withdrawal (21 bins via prepareWithdrawLiquidity) on original + all 3 bumps', async () => {
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL,
      signer: SIGNER,
      percentage: 100,
    });
    expect(prepared.call.functionName).toBe('withdraw-liquidity-same-multi');
    // 21 bins => 1 DLP PC + 2 token inflow PCs + 21 NFT maybe-sent PCs = 24 post-conditions.
    expect(prepared.call.postConditions.length).toBeGreaterThanOrEqual(24);

    // Simulated chain router rejects any tx whose deadline <= blockTime at mine time.
    let settledRes: Awaited<ReturnType<typeof submitWithConfirmation>> | null = null;
    txStatusHandler = async (txId) => {
      if (txId === broadcastTxIds[3]) {
        const lastSign = signs[3];
        const signedDeadline = Number(
          extractOptionalUint(lastSign.functionArgs[lastSign.functionArgs.length - 1]),
        );
        const mineBlockTime = simulatedChainTimeSec();
        return {
          tx_status: signedDeadline > mineBlockTime ? 'success' : 'abort_by_post_condition',
        };
      }
      return { tx_status: 'pending' };
    };

    settledRes = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 14, fee }),
      BigInt(50_000),
      'large 21-bin withdraw verify',
    );

    expect(settledRes).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    assertInvariantsAcrossSigns(
      signs,
      prepared.call.functionArgs,
      prepared.call.postConditions,
      prepared.call.postConditionMode,
      14,
      BigInt(150_000),
      true,
    );
  });

  it('handles original confirming while a bump is in flight with a fresh bump deadline and zero duplicate terminal outcomes', async () => {
    const call = buildWithdrawLiquidityCall(pool(), SMALL_WITHDRAW_POSITIONS, SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    // After bump #1 is broadcast (broadcastTxIds.length >= 2), original tx0 wins the race.
    txStatusHandler = async (txId) => {
      if (txId === broadcastTxIds[0] && broadcastTxIds.length >= 2) {
        return { tx_status: 'success' };
      }
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 15, fee }),
      BigInt(50_000),
      'orig confirms after bump broadcast',
    );

    expect(signs).toHaveLength(2);
    expect(broadcastTxIds).toHaveLength(2);
    assertInvariantsAcrossSigns(
      signs,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
      15,
      BigInt(150_000),
      true,
    );
    expect(res).toEqual({
      ok: true,
      txId: broadcastTxIds[0],
      status: 'success',
      fee: BigInt(75_000),
      bumps: 1,
    });
  });

  it('handles original confirming during bump resubmit BadNonce rejection with zero duplicate terminal outcomes', async () => {
    const call = buildWithdrawLiquidityCall(pool(), SMALL_WITHDRAW_POSITIONS, SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });
    let broadcastAttempt = 0;
    broadcastImpl = async (tx) => {
      broadcastAttempt += 1;
      if (broadcastAttempt === 2) {
        return { error: 'transaction rejected', reason: 'ConflictingNonceInMempool' };
      }
      return { txid: tx.txid };
    };
    txStatusHandler = async (txId) => {
      if (txId === broadcastTxIds[0] && signs.length >= 2) {
        return { tx_status: 'success' };
      }
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 16, fee }),
      BigInt(50_000),
      'orig confirms mid-resubmit',
    );

    expect(signs).toHaveLength(2);
    expect(broadcastTxIds).toHaveLength(1);
    assertInvariantsAcrossSigns(
      signs,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
      16,
      BigInt(150_000),
      true,
    );
    expect(res).toEqual({
      ok: true,
      txId: broadcastTxIds[0],
      status: 'success',
      fee: BigInt(75_000),
      bumps: 1,
    });
  });

  it('survives status lookup failures while bumping with fresh deadline and resolves cleanly once', async () => {
    const call = buildWithdrawLiquidityCall(pool(), SMALL_WITHDRAW_POSITIONS, SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    // First 5 status polls fail (5 * 25s = 125s > 120s timeout; getTransaction returns null -> forces bump 1).
    // Poll 6+ recovers and confirms bumped tx1.
    txStatusHandler = async (txId, pollIdx) => {
      if (pollIdx <= 5) throw new Error('502 Bad Gateway');
      if (txId === broadcastTxIds[1]) return { tx_status: 'success' };
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 17, fee }),
      BigInt(50_000),
      'status lookup failure recovery',
    );

    expect(signs).toHaveLength(2);
    assertInvariantsAcrossSigns(
      signs,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
      17,
      BigInt(150_000),
      true,
    );
    expect(res).toEqual({
      ok: true,
      txId: broadcastTxIds[1],
      status: 'success',
      fee: BigInt(75_000),
      bumps: 1,
    });
  });

  it('tolerates moderate +30s chain-ahead clock skew after PR #14 and exposes severe >TTL skew vulnerability', async () => {
    const call = buildWithdrawLiquidityCall(pool(), SMALL_WITHDRAW_POSITIONS, SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    // Sub-case A: +30s skew (chain clock ahead of local wall clock).
    chainSkewSec = 30;
    txStatusHandler = async (txId) => {
      if (txId === broadcastTxIds[1]) {
        const d = Number(extractOptionalUint(signs[1].functionArgs[signs[1].functionArgs.length - 1]));
        const blockTime = simulatedChainTimeSec();
        return { tx_status: d > blockTime ? 'success' : 'abort_by_response_u5009' };
      }
      return { tx_status: 'pending' };
    };

    const moderateRes = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 18, fee }),
      BigInt(50_000),
      'moderate skew +30s',
    );
    expect(signs).toHaveLength(2);
    assertInvariantsAcrossSigns(
      signs,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
      18,
      BigInt(150_000),
      true,
    );
    expect(moderateRes).toMatchObject({ ok: true, status: 'success', bumps: 1 });

    // Sub-case B: +130s skew (chain clock > TTL ahead of local wall clock).
    // PR #14 advances the deadline on bump #1 vs T0, yet Date.now()-based txDeadline()
    // still signs below stacks-block-time, triggering simulated u5009 ERR_DEADLINE_PASSED.
    signs.length = 0;
    broadcastTxIds.length = 0;
    txCounter = 0;
    statusPollCount = 0;
    vi.setSystemTime(T0);
    chainSkewSec = 130;

    txStatusHandler = async (txId) => {
      if (txId === broadcastTxIds[1]) {
        const d = Number(extractOptionalUint(signs[1].functionArgs[signs[1].functionArgs.length - 1]));
        const blockTime = simulatedChainTimeSec();
        return { tx_status: d > blockTime ? 'success' : 'abort_by_response' };
      }
      return { tx_status: 'pending' };
    };

    const severeRes = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 19, fee }),
      BigInt(50_000),
      'severe skew +130s',
    );
    expect(signs).toHaveLength(2);
    assertInvariantsAcrossSigns(
      signs,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
      19,
      BigInt(150_000),
      true,
    );
    // Re-stamping succeeded relative to wall clock, proving PR #14 is active,
    // while simulated router rejects because local wall lags chain time by > 120s.
    expect(Number(extractOptionalUint(signs[1].functionArgs[signs[1].functionArgs.length - 1]))).toBeGreaterThan(
      Number(extractOptionalUint(signs[0].functionArgs[signs[0].functionArgs.length - 1])),
    );
    expect(severeRes).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1 });
  });

  it('halts cleanly on MAX_TX_FEE_USTX cap exhaustion with fresh deadline on final bump and zero duplicates', async () => {
    const call = buildWithdrawLiquidityCall(pool(), SMALL_WITHDRAW_POSITIONS, SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    // baseFee=100_000 * 1.5 = 150_000 (MAX_TX_FEE_USTX) on bump #1; bump #2 clamps to 150_000 <= fee -> stop.
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 20, fee }),
      BigInt(100_000),
      'cap exhaustion verify',
    );

    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(100_000), BigInt(150_000)]);
    assertInvariantsAcrossSigns(
      signs,
      call.functionArgs,
      call.postConditions,
      call.postConditionMode,
      20,
      BigInt(150_000),
      true,
    );
    expect(res).toEqual({
      ok: false,
      txId: broadcastTxIds[1],
      status: 'timeout_max_fee',
      fee: BigInt(150_000),
      bumps: 1,
    });
  });
});
