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
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

interface SignedBroadcastRecord {
  sdk: 'v6' | 'v7';
  signTimeMs: number;
  txId: string;
  contractAddress: string;
  contractName: string;
  functionName: string;
  functionArgs: unknown[];
  nonce: bigint;
  fee: bigint;
  postConditions: unknown[];
  postConditionMode: unknown;
}

const signedBroadcasts: SignedBroadcastRecord[] = [];
let nextTxSeq = 0;

// Optional hook allowing individual tests to fail a broadcast (for example,
// when the original transaction confirms right before a replacement is sent) or
// inspect real serialized transaction bytes via actual stacks-tx-v7.
let broadcastHook: ((rec: SignedBroadcastRecord, attemptIndex: number) => void) | null = null;

// Pluggable chain status responder. Defaults to advancing the simulated wall
// clock by 61s per poll while reporting 'pending', so each 120s confirmation
// window runs 2 polls (122s elapsed) before triggering replace-by-fee.
let statusResponder: (txId: string, pollIndex: number) => Promise<{ tx_status?: string }> = async () => {
  vi.setSystemTime(Date.now() + 61_000);
  return { tx_status: 'pending' };
};
let totalStatusPolls = 0;

// Mocked BFF fixtures for end-to-end prepareWithdrawLiquidity coverage (both
// small 2-bin and large 31-bin curve withdrawals, plus null-liquidity tail bins).
let mockedUserBins: Array<Record<string, unknown>> = [];
let mockedPoolBins: Array<Record<string, unknown>> = [];

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      contractAddress: string;
      contractName: string;
      functionName: string;
      functionArgs: unknown[];
      nonce: bigint;
      fee: bigint;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => ({
      __sdk: 'v7' as const,
      __signTimeMs: Date.now(),
      ...opts,
    }),
    broadcastTransaction: async ({ transaction }: { transaction: Record<string, unknown> }) => {
      const txId = (++nextTxSeq).toString(16).padStart(64, '0');
      const rec: SignedBroadcastRecord = {
        sdk: 'v7',
        signTimeMs: Number(transaction.__signTimeMs),
        txId: `0x${txId}`,
        contractAddress: String(transaction.contractAddress),
        contractName: String(transaction.contractName),
        functionName: String(transaction.functionName),
        functionArgs: [...(transaction.functionArgs as unknown[])],
        nonce: BigInt(transaction.nonce as bigint | number),
        fee: BigInt(transaction.fee as bigint | number),
        postConditions: [...(transaction.postConditions as unknown[])],
        postConditionMode: transaction.postConditionMode,
      };
      if (broadcastHook) {
        broadcastHook(rec, signedBroadcasts.length);
      }
      signedBroadcasts.push(rec);
      return { txid: txId };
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
      fee: bigint | number;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => ({
      __sdk: 'v6' as const,
      __signTimeMs: Date.now(),
      ...opts,
    }),
    broadcastTransaction: async (tx: Record<string, unknown>) => {
      const txId = (++nextTxSeq).toString(16).padStart(64, '0');
      const rec: SignedBroadcastRecord = {
        sdk: 'v6',
        signTimeMs: Number(tx.__signTimeMs),
        txId: `0x${txId}`,
        contractAddress: String(tx.contractAddress),
        contractName: String(tx.contractName),
        functionName: String(tx.functionName),
        functionArgs: [...(tx.functionArgs as unknown[])],
        nonce: BigInt(tx.nonce as bigint | number),
        fee: BigInt(tx.fee as bigint | number),
        postConditions: [...(tx.postConditions as unknown[])],
        postConditionMode: tx.postConditionMode,
      };
      if (broadcastHook) {
        broadcastHook(rec, signedBroadcasts.length);
      }
      signedBroadcasts.push(rec);
      return { txid: txId };
    },
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const match = /\/extended\/v1\/tx\/(0x[0-9a-fA-F]+|[0-9a-fA-F]+)$/.exec(url);
      const rawId = match ? match[1] : url;
      const txId = rawId.startsWith('0x') ? rawId : `0x${rawId}`;
      const idx = ++totalStatusPolls;
      return statusResponder(txId, idx);
    },
  };
});

vi.mock('../src/bitflow', async () => {
  const actual = await vi.importActual<typeof import('../src/bitflow')>('../src/bitflow');
  return {
    ...actual,
    fetchQuotesPool: async (poolId: string) => ({
      pool_id: poolId,
      pool_token: poolId,
      token_x: CONFIG.BASE_TOKEN_CONTRACT,
      token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
      active_bin: 500,
      bin_step: 10,
    }),
    fetchUserBins: async () => mockedUserBins,
    fetchPoolBins: async () => ({ bins: mockedPoolBins }),
  };
});

const POOL_SBTC = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const POOL_STX = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10';
const STX_WRAPPER = 'SM1793C4R5PZ4NS4VQ4WMP7SKKYVH8JZEWSZ9HCCR.token-stx-v-1-2';
const USDCX_TOKEN = 'SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0_MS = Date.UTC(2026, 11, 3, 18, 0, 0);
const EXPECTED_FEES = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)];

const savedConfig = { ...CONFIG };

// Works identically on both ea8e689 (pre-PR #14) and 49d5276/a447820 (post-PR #14)
// without importing symbols added in PR #14, so the exact same test file compiles
// and executes on both commits to prove RED before and GREEN after.
const expectedDeadlineFor = (signTimeMs: number): number =>
  Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const extractOptionalUintDeadline = (arg: unknown): bigint => {
  const cv = arg as { type?: unknown; value?: { value?: unknown } | bigint | string | number };
  if (cv && typeof cv === 'object' && 'value' in cv && cv.value && typeof cv.value === 'object' && 'value' in cv.value) {
    return BigInt((cv.value as { value: bigint | number | string }).value);
  }
  throw new Error(`Expected Clarity Some(UInt) deadline argument, got: ${JSON.stringify(arg)}`);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0_MS);
  signedBroadcasts.length = 0;
  nextTxSeq = 0;
  totalStatusPolls = 0;
  broadcastHook = null;
  mockedUserBins = [];
  mockedPoolBins = [];
  statusResponder = async () => {
    vi.setSystemTime(Date.now() + 61_000);
    return { tx_status: 'pending' };
  };
  Object.assign(CONFIG, {
    SIGNER_KEY: '010101010101010101010101010101010101010101010101010101010101010101',
    SIGNER_ADDRESS: SIGNER,
    BASE_TOKEN_CONTRACT: 'SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token',
    QUOTE_TOKEN_CONTRACT: USDCX_TOKEN,
    STX_TOKEN_CONTRACT: STX_WRAPPER,
    BASE_DECIMALS: 8,
    QUOTE_DECIMALS: 6,
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MIN_TX_FEE_USTX: 50_000,
    MAX_TX_FEE_USTX: 150_000,
    LIQUIDITY_SLIPPAGE_BPS: 50,
    LIQUIDITY_POST_CONDITION_MODE: 'deny',
    SWAP_POST_CONDITION_MODE: 'deny',
    NFT_PC_BIN_ID_BUFFER: 0,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, savedConfig);
});

const assertInvariantsAcrossAllFourBroadcasts = (
  expectedSdk: 'v6' | 'v7',
  expectedNonce: bigint,
  baselineArgsWithoutDeadline: unknown[],
  baselinePostConditions: unknown[],
  baselinePcMode: unknown,
): void => {
  expect(signedBroadcasts).toHaveLength(4);
  expect(signedBroadcasts.map((b) => b.fee)).toEqual(EXPECTED_FEES);

  const maxCap = BigInt(CONFIG.MAX_TX_FEE_USTX);
  const initialPrepareDeadline = BigInt(expectedDeadlineFor(T0_MS));

  // By bump 1 (t = T0 + 122s), the initial prepare-time deadline (T0 + 120s) has
  // already expired on-chain. Every replacement MUST carry a fresh deadline.
  expect(Math.floor(signedBroadcasts[1].signTimeMs / 1000)).toBeGreaterThan(Number(initialPrepareDeadline));

  for (let i = 0; i < signedBroadcasts.length; i++) {
    const rec = signedBroadcasts[i];
    expect(rec.sdk).toBe(expectedSdk);
    expect(rec.nonce).toBe(expectedNonce);
    expect(rec.fee).toBeLessThanOrEqual(maxCap);

    const deadlineArg = rec.functionArgs[rec.functionArgs.length - 1];
    const stampedDeadline = extractOptionalUintDeadline(deadlineArg);
    const expectedFreshDeadline = BigInt(expectedDeadlineFor(rec.signTimeMs));

    // Core PR #14 guarantee: deadline == floor(signTimeMs / 1000) + TX_DEADLINE_SECONDS
    expect(stampedDeadline).toBe(expectedFreshDeadline);
    expect(Number(stampedDeadline)).toBeGreaterThan(Math.floor(rec.signTimeMs / 1000));

    // Amounts, slippage floors, active-bin tolerance, post-conditions, and mode
    // must remain byte-for-byte identical across the original and all 3 bumps.
    expect(rec.functionArgs.slice(0, -1)).toEqual(baselineArgsWithoutDeadline);
    expect(rec.postConditions).toEqual(baselinePostConditions);
    expect(rec.postConditionMode).toBe(baselinePcMode);
  }
};

describe('PR #14 simulated-clock verification: original submit + 3 RBF bumps', () => {
  it('re-stamps deadline on add-liquidity (v7) across original + 3 bumps while preserving nonce, amounts, slippage, post-conditions, and fee cap', async () => {
    const pref = poolRef(POOL_SBTC, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildAddLiquidityCall(
      pref,
      [
        {
          binId: 499,
          offset: -1,
          xAmount: BigInt(0),
          yAmount: BigInt(250_000_000),
          minDlp: BigInt(248_750_000),
          maxXFee: BigInt(0),
          maxYFee: BigInt(250_000),
        },
        {
          binId: 500,
          offset: 0,
          xAmount: BigInt(500_000),
          yAmount: BigInt(250_000_000),
          minDlp: BigInt(497_500_000),
          maxXFee: BigInt(500),
          maxYFee: BigInt(250_000),
        },
      ],
      SIGNER,
      {
        activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
        deadline: expectedDeadlineFor(T0_MS),
      },
    );

    const baselineArgs = call.functionArgs.slice(0, -1);
    const baselinePcs = [...call.postConditions];

    // Advance 2 polls per txId check window: with growing txIds ([1], [1,2], [1,2,3], [1,2,3,4]),
    // step clock based on elapsed window so each 120s confirmation window expires deterministically.
    statusResponder = async () => {
      vi.setSystemTime(Date.now() + 61_000);
      return { tx_status: 'pending' };
    };

    const outcomes: unknown[] = [];
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 42, fee }),
      BigInt(50_000),
      'audit_add_liquidity nonce=42',
    ).then((r) => {
      outcomes.push(r);
      return r;
    });

    expect(outcomes).toHaveLength(1);
    expect(res).toEqual({
      ok: false,
      txId: signedBroadcasts[3].txId,
      status: 'timeout',
      fee: BigInt(150_000),
      bumps: 3,
    });

    assertInvariantsAcrossAllFourBroadcasts('v7', BigInt(42), baselineArgs, baselinePcs, 'deny');
  });

  it('re-stamps deadline on swap (v6) across original + 3 bumps while preserving nonce, amountIn, minReceived slippage floor, post-conditions, and fee cap', async () => {
    const call = buildSwapCall(
      {
        poolContract: POOL_SBTC,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(1_250_000),
        minReceived: BigInt(642_500_000),
        xForY: true,
        maxSteps: 8,
        deadline: expectedDeadlineFor(T0_MS),
      },
      SIGNER,
    );

    const baselineArgs = call.functionArgs.slice(0, -1);
    const baselinePcs = [...call.postConditions];

    const outcomes: unknown[] = [];
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 19, fee }),
      BigInt(50_000),
      'audit_swap nonce=19',
    ).then((r) => {
      outcomes.push(r);
      return r;
    });

    expect(outcomes).toHaveLength(1);
    expect(res).toEqual({
      ok: false,
      txId: signedBroadcasts[3].txId,
      status: 'timeout',
      fee: BigInt(150_000),
      bumps: 3,
    });

    assertInvariantsAcrossAllFourBroadcasts('v6', BigInt(19), baselineArgs, baselinePcs, v6.PostConditionMode.Deny);
  });

  it('re-stamps deadline on a small (2-bin) withdrawal prepared via prepareWithdrawLiquidity across original + 3 bumps', async () => {
    mockedUserBins = [
      { bin_id: 500, userShares: '1000000', liquidity: '1000000' },
      { bin_id: 501, userShares: '2000000', liquidity: '2000000' },
    ];
    mockedPoolBins = [
      { bin_id: 500, liquidity: '10000000', reserve_x: '5000000', reserve_y: '2500000000' },
      { bin_id: 501, liquidity: '20000000', reserve_x: '12000000', reserve_y: '0' },
    ];

    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_SBTC,
      signer: SIGNER,
      binIds: [500, 501],
      percentage: 100,
    });

    const baselineArgs = prepared.call.functionArgs.slice(0, -1);
    const baselinePcs = [...prepared.call.postConditions];

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 88, fee }),
      BigInt(50_000),
      'audit_small_withdraw nonce=88',
    );

    expect(res.status).toBe('timeout');
    expect(res.bumps).toBe(3);
    assertInvariantsAcrossAllFourBroadcasts('v7', BigInt(88), baselineArgs, baselinePcs, 'deny');
  });

  it('re-stamps deadline on a large (31-bin) curve withdrawal across original + 3 bumps while preserving all 31 bin slippage floors and 34 post-conditions', async () => {
    // 31 bins spanning activeBin (500) +/- 15, representative of STX/USDCx wide
    // curve withdrawals (CURVE_HALF_WIDTH_BINS=13, CURVE_MAX_HALF_WIDTH_BINS=18).
    const binIds = Array.from({ length: 31 }, (_, i) => 485 + i);
    mockedUserBins = binIds.map((id) => ({
      bin_id: id,
      userShares: '5000000',
      liquidity: '5000000',
    }));
    mockedPoolBins = binIds.map((id) => ({
      bin_id: id,
      liquidity: '50000000',
      reserve_x: id >= 500 ? '250000000' : '0',
      reserve_y: id <= 500 ? '60000000' : '0',
    }));

    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_STX,
      signer: SIGNER,
      binIds,
      percentage: 100,
    });

    // 1 FT burn (pool-token) + 2 inflows (X & Y) + 31 NFT maybe-sent PCs = 34 PCs
    expect(prepared.call.postConditions).toHaveLength(34);
    const baselineArgs = prepared.call.functionArgs.slice(0, -1);
    const baselinePcs = [...prepared.call.postConditions];

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 105, fee }),
      BigInt(50_000),
      'audit_large_withdraw_31bins nonce=105',
    );

    expect(res).toEqual({
      ok: false,
      txId: signedBroadcasts[3].txId,
      status: 'timeout',
      fee: BigInt(150_000),
      bumps: 3,
    });

    assertInvariantsAcrossAllFourBroadcasts('v7', BigInt(105), baselineArgs, baselinePcs, 'deny');
  });
});

describe('PR #14 edge cases and single-terminal-outcome guarantees', () => {
  it('resolves once with ok=true when the original tx confirms on-chain while bump 1 is in flight in the poll set', async () => {
    const pref = poolRef(POOL_SBTC, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(
      pref,
      [{ binId: 500, amount: BigInt(1_000_000), minX: BigInt(500), minY: BigInt(250_000) }],
      SIGNER,
      { deadline: expectedDeadlineFor(T0_MS) },
    );

    // Poll 1 & 2 (window 0): tx1 pending -> triggers bump 1 (tx2 broadcast at t=122s).
    // Poll 3 (window 1): tx1 reports 'success' while tx2 is in flight (would be
    // dropped_replace_by_fee). submitWithConfirmation must settle immediately on tx1.
    statusResponder = async (txId, pollIdx) => {
      vi.setSystemTime(Date.now() + 61_000);
      if (pollIdx >= 3 && txId === signedBroadcasts[0]?.txId) {
        return { tx_status: 'success' };
      }
      return { tx_status: 'pending' };
    };

    let settlements = 0;
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'race_confirm_in_poll',
    ).then((r) => {
      settlements += 1;
      return r;
    });

    expect(settlements).toBe(1);
    expect(signedBroadcasts).toHaveLength(2);
    // In-flight bump 1 must itself carry a fresh deadline at its own sign time.
    expect(extractOptionalUintDeadline(signedBroadcasts[1].functionArgs.at(-1))).toBe(
      BigInt(expectedDeadlineFor(signedBroadcasts[1].signTimeMs)),
    );
    expect(res).toEqual({
      ok: true,
      txId: signedBroadcasts[0].txId,
      status: 'success',
      fee: BigInt(75_000),
      bumps: 1,
    });
  });

  it('recovers the confirmed original tx via recheck (zero duplicate outcomes) when bump 2 broadcast rejects with BadNonce', async () => {
    const pref = poolRef(POOL_SBTC, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildAddLiquidityCall(
      pref,
      [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
      SIGNER,
      { deadline: expectedDeadlineFor(T0_MS) },
    );

    // Bump 1 broadcasts cleanly at t=122s; original confirms right before bump 2
    // broadcasts, causing broadcastTransaction on attempt 2 to reject with BadNonce.
    let origConfirmedInGap = false;
    broadcastHook = (_rec, attemptIdx) => {
      if (attemptIdx === 2) {
        origConfirmedInGap = true;
        throw new Error('broadcast failed: BadNonce');
      }
    };

    statusResponder = async (txId) => {
      if (origConfirmedInGap && txId === signedBroadcasts[0]?.txId) {
        return { tx_status: 'success' };
      }
      vi.setSystemTime(Date.now() + 61_000);
      return { tx_status: 'pending' };
    };

    let settlements = 0;
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'race_confirm_on_resubmit_throw',
    ).then((r) => {
      settlements += 1;
      return r;
    });

    expect(settlements).toBe(1);
    expect(signedBroadcasts).toHaveLength(2);
    expect(extractOptionalUintDeadline(signedBroadcasts[1].functionArgs.at(-1))).toBe(
      BigInt(expectedDeadlineFor(signedBroadcasts[1].signTimeMs)),
    );
    expect(res).toEqual({
      ok: true,
      txId: signedBroadcasts[0].txId,
      status: 'success',
      fee: BigInt(112_500),
      bumps: 2,
    });
  });

  it('survives transient tx-status lookup failures (HTTP/network errors) without crashing or emitting duplicate outcomes', async () => {
    const call = buildSwapCall(
      {
        poolContract: POOL_SBTC,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(500_000),
        minReceived: BigInt(250_000_000),
        xForY: true,
        maxSteps: 4,
        deadline: expectedDeadlineFor(T0_MS),
      },
      SIGNER,
    );

    // Polls 1..2 throw network/502 errors during initial window (t=122s) -> triggers bump 1
    // with fresh deadline T0 + 242s. Poll 3 (tx0) throws again (+61s -> t=183s); Poll 4 (tx1)
    // lands 30s later (t=213s <= 242s fresh deadline, but > 120s stale pre-fix deadline).
    statusResponder = async (txId, pollIdx) => {
      vi.setSystemTime(Date.now() + (pollIdx >= 4 ? 30_000 : 61_000));
      if (pollIdx <= 3) {
        throw new Error('502 Bad Gateway from Hiro API');
      }
      if (txId === signedBroadcasts[1]?.txId) {
        const stamped = Number(extractOptionalUintDeadline(signedBroadcasts[1].functionArgs.at(-1)));
        const chainNowSec = Math.floor(Date.now() / 1000);
        return { tx_status: chainNowSec <= stamped ? 'success' : 'abort_by_response' };
      }
      return { tx_status: 'pending' };
    };

    let settlements = 0;
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 31, fee }),
      BigInt(50_000),
      'status_lookup_failure',
    ).then((r) => {
      settlements += 1;
      return r;
    });

    expect(settlements).toBe(1);
    expect(signedBroadcasts).toHaveLength(2);
    expect(extractOptionalUintDeadline(signedBroadcasts[1].functionArgs.at(-1))).toBe(
      BigInt(expectedDeadlineFor(signedBroadcasts[1].signTimeMs)),
    );
    expect(res).toEqual({
      ok: true,
      txId: signedBroadcasts[1].txId,
      status: 'success',
      fee: BigInt(75_000),
      bumps: 1,
    });
  });

  it('models wall-clock vs chain-time skew: moderate skew succeeds, while lagging host clock (> TX_DEADLINE_SECONDS) still aborts on-chain with u5009', async () => {
    const pref = poolRef(POOL_SBTC, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(
      pref,
      [{ binId: 500, amount: BigInt(10_000), minX: BigInt(100), minY: BigInt(100) }],
      SIGNER,
      { deadline: expectedDeadlineFor(T0_MS) },
    );

    // Case 1: Host clock lags chain stacks-block-time by 125s (> 120s TTL).
    // Even when PR #14 stamps wallTime + 120s on bump 1, chainBlockTime is already
    // wallTime + 125s > stampedDeadline, so router aborts with ERR_DEADLINE_PASSED (u5009).
    const CHAIN_AHEAD_SKEW_SEC = 125;
    statusResponder = async (txId, pollIdx) => {
      vi.setSystemTime(Date.now() + 61_000);
      // Mine bump 1 on poll 4: evaluate router's `(<= stacks-block-time deadline)` check
      if (pollIdx >= 4 && txId === signedBroadcasts[1]?.txId) {
        const bumpRec = signedBroadcasts[1];
        const stamped = Number(extractOptionalUintDeadline(bumpRec.functionArgs[bumpRec.functionArgs.length - 1]));
        const simulatedStacksBlockTime = Math.floor(Date.now() / 1000) + CHAIN_AHEAD_SKEW_SEC;
        return {
          tx_status: simulatedStacksBlockTime <= stamped ? 'success' : 'abort_by_response',
        };
      }
      return { tx_status: 'pending' };
    };

    const skewedFail = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 50, fee }),
      BigInt(50_000),
      'clock_skew_lagging_host',
    );
    expect(skewedFail).toEqual({
      ok: false,
      txId: signedBroadcasts[1].txId,
      status: 'abort_by_response',
      fee: BigInt(75_000),
      bumps: 1,
    });

    // Case 2: Moderate +30s chain skew leaves 90s of usable window; mined at +61s after bump 1 succeeds.
    signedBroadcasts.length = 0;
    vi.setSystemTime(T0_MS);
    const MODERATE_SKEW_SEC = 30;
    statusResponder = async (txId, pollIdx) => {
      vi.setSystemTime(Date.now() + 61_000);
      if (pollIdx >= 3 && txId === signedBroadcasts[1]?.txId) {
        const bumpRec = signedBroadcasts[1];
        const stamped = Number(extractOptionalUintDeadline(bumpRec.functionArgs[bumpRec.functionArgs.length - 1]));
        const simulatedStacksBlockTime = Math.floor(bumpRec.signTimeMs / 1000) + 61 + MODERATE_SKEW_SEC;
        return {
          tx_status: simulatedStacksBlockTime <= stamped ? 'success' : 'abort_by_response',
        };
      }
      return { tx_status: 'pending' };
    };

    const skewedOk = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 51, fee }),
      BigInt(50_000),
      'clock_skew_moderate',
    );
    expect(skewedOk.ok).toBe(true);
    expect(skewedOk.status).toBe('success');
    expect(skewedOk.bumps).toBe(1);
  });

  it('halts cleanly with timeout_max_fee (single terminal outcome, never exceeding MAX_TX_FEE_USTX) when fee cap is exhausted early', async () => {
    const pref = poolRef(POOL_SBTC, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(
      pref,
      [{ binId: 500, amount: BigInt(10_000), minX: BigInt(100), minY: BigInt(100) }],
      SIGNER,
      { deadline: expectedDeadlineFor(T0_MS) },
    );

    // Start at 120,000 uSTX: bump 1 clamps 120k * 1.5 = 180k -> 150k (MAX_TX_FEE_USTX).
    // After bump 1's window expires, bump 2 computes bumped=150k <= fee=150k and exits
    // immediately with status='timeout_max_fee' without broadcasting a duplicate 150k tx.
    let settlements = 0;
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 64, fee }),
      BigInt(120_000),
      'cap_exhaustion_early',
    ).then((r) => {
      settlements += 1;
      return r;
    });

    expect(settlements).toBe(1);
    expect(signedBroadcasts).toHaveLength(2);
    expect(signedBroadcasts.map((b) => b.fee)).toEqual([BigInt(120_000), BigInt(150_000)]);
    // Even when capped at MAX_TX_FEE_USTX, the bump that hit the cap must carry a fresh deadline.
    expect(extractOptionalUintDeadline(signedBroadcasts[1].functionArgs.at(-1))).toBe(
      BigInt(expectedDeadlineFor(signedBroadcasts[1].signTimeMs)),
    );
    expect(res).toEqual({
      ok: false,
      txId: signedBroadcasts[1].txId,
      status: 'timeout_max_fee',
      fee: BigInt(150_000),
      bumps: 1,
    });
  });
});

describe('Why large withdrawals still fail in production after PR #14 (empirical proof)', () => {
  it('proves serialized byte-size bloat (~11x fee-rate dilution) + un-evicted final bump mining past T_bump3 + 120s + null-liquidity tail-bin drop', async () => {
    const actualV7 = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
    const dummyKey = '010101010101010101010101010101010101010101010101010101010101010101';
    const derivedSigner = actualV7.getAddressFromPrivateKey(dummyKey, 'mainnet');
    const pref = poolRef(POOL_STX, STX_WRAPPER, USDCX_TOKEN);

    const serializeWithdrawBytes = async (binCount: number): Promise<number> => {
      const positions = Array.from({ length: binCount }, (_, i) => ({
        binId: 485 + i,
        amount: BigInt(1_000_000),
        minX: BigInt(500_000),
        minY: BigInt(500_000),
      }));
      const call = buildWithdrawLiquidityCall(pref, positions, derivedSigner, {
        deadline: expectedDeadlineFor(T0_MS),
      });
      const [contractAddress, contractName] = call.contract.split('.');
      const tx = await actualV7.makeContractCall({
        contractAddress,
        contractName,
        functionName: call.functionName,
        functionArgs: call.functionArgs,
        senderKey: dummyKey,
        network: 'mainnet',
        nonce: BigInt(1),
        fee: BigInt(150_000),
        postConditions: call.postConditions,
        postConditionMode: call.postConditionMode,
      });
      return tx.serializeBytes().byteLength;
    };

    const bytes1Bin = await serializeWithdrawBytes(1);
    const bytes31Bins = await serializeWithdrawBytes(31);

    // 1) Byte-size & fee-rate dilution:
    // Each additional bin in withdraw-liquidity-same-multi adds BOTH a full tuple
    // containing a repeated `pool-trait` contract principal AND a NonFungiblePostCondition.
    // A 31-bin curve withdrawal is >10x larger in bytes than a 1-bin withdrawal,
    // collapsing its fee rate at MAX_TX_FEE_USTX (150,000 uSTX) below ~20 uSTX/byte!
    expect(bytes31Bins).toBeGreaterThan(bytes1Bin * 10);
    const maxFeeRate1Bin = 150_000 / bytes1Bin;
    const maxFeeRate31Bins = 150_000 / bytes31Bins;
    expect(maxFeeRate31Bins).toBeLessThan(25);
    expect(maxFeeRate1Bin / maxFeeRate31Bins).toBeGreaterThan(10);

    // 2) Post-timeout mempool lingering reproduces ERR_DEADLINE_PASSED (u5009) at 0.15 STX:
    // Because 31-bin withdrawal sits at <20 uSTX/byte even at the 0.15 STX cap,
    // congestion keeps bump 3 unmined past submitWithConfirmation's return (`status: 'timeout'`).
    // Bump 3 stays in the Stacks mempool un-cancelled; when congestion clears 30s later,
    // stacks-block-time > bump3.deadline (T_bump3 + 120s), aborting with u5009 at 0.15 STX!
    const call31 = buildWithdrawLiquidityCall(
      pref,
      Array.from({ length: 31 }, (_, i) => ({
        binId: 485 + i,
        amount: BigInt(1_000_000),
        minX: BigInt(500_000),
        minY: BigInt(500_000),
      })),
      SIGNER,
      { deadline: expectedDeadlineFor(T0_MS) },
    );

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call31, { address: SIGNER, nonce: 200, fee }),
      BigInt(50_000),
      'large_withdraw_lingering_bump3',
    );
    expect(res.status).toBe('timeout');
    expect(res.fee).toBe(BigInt(150_000));

    const finalBump = signedBroadcasts[3];
    const finalBumpDeadline = Number(
      extractOptionalUintDeadline(finalBump.functionArgs[finalBump.functionArgs.length - 1]),
    );
    // Verify PR #14 did re-stamp bump 3 to T_bump3 + 120s (fails on ea8e689),
    // yet by the time submitWithConfirmation returns `timeout`, even that fresh
    // deadline has already elapsed while bump 3 stays live in the mempool.
    expect(finalBumpDeadline).toBe(expectedDeadlineFor(finalBump.signTimeMs));
    const returnTimeSec = Math.floor(Date.now() / 1000);
    expect(returnTimeSec).toBeGreaterThan(finalBumpDeadline);

    // 3) prepareWithdrawLiquidity also omits resolveBinShares on BFF v2 null-liquidity tail bins:
    mockedUserBins = [
      { bin_id: 500, userShares: '1000000', liquidity: '1000000' },
      { bin_id: 515, userShares: '500000', liquidity: '500000' }, // tail bin
    ];
    mockedPoolBins = [
      { bin_id: 500, liquidity: '10000000', reserve_x: '5000000', reserve_y: '5000000' },
      { bin_id: 515, liquidity: null, reserve_x: '2000000', reserve_y: '0' }, // BFF v2 dust tail
    ];
    const preparedWithNullTail = await prepareWithdrawLiquidity({
      poolId: POOL_SBTC,
      signer: SIGNER,
      percentage: 100,
    });
    // Only 1 bin makes it into positions list; bin 515 is silently dropped (`pcs = 4` instead of `5`).
    expect(preparedWithNullTail.summary).toContain('bins=[500]');
    expect(preparedWithNullTail.summary).not.toContain('515');
  });
});
