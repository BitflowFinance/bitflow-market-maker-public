import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildWithdrawLiquidityCall, poolRef, prepareWithdrawLiquidity } from '../src/liquidity';
import { executePlan } from '../src/plan';
import { addLiquidity, swap, withdrawLiquidity } from '../src/primitives';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

interface CapturedSign {
  path: 'v6' | 'v7';
  atMs: number;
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
const loggedLines: string[] = [];
let txCounter = 0;

vi.mock('../src/logger', async () => {
  const actual = await vi.importActual<typeof import('../src/logger')>('../src/logger');
  return {
    ...actual,
    logInfo: (msg: string) => {
      loggedLines.push(msg);
      actual.logInfo(msg);
    },
    logWarn: (msg: string) => {
      loggedLines.push(msg);
      actual.logWarn(msg);
    },
    logError: (msg: string) => {
      loggedLines.push(msg);
      actual.logError(msg);
    },
  };
});

let txStatusHandler: (txId: string, url: string) => Promise<{ tx_status?: string } | null> = async () => {
  vi.setSystemTime(Date.now() + 61_000);
  return { tx_status: 'pending' };
};

let broadcastHandler: (attempt: number) => Promise<{ txid?: string; error?: string; reason?: string }> = async () => ({
  txid: (++txCounter).toString(16).padStart(64, '0'),
});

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
    }) => {
      signs.push({
        path: 'v7',
        atMs: Date.now(),
        contractAddress: opts.contractAddress,
        contractName: opts.contractName,
        functionName: opts.functionName,
        functionArgs: opts.functionArgs,
        nonce: opts.nonce,
        fee: opts.fee,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return {};
    },
    broadcastTransaction: async () => broadcastHandler(signs.length - 1),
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
      nonce: number;
      fee: bigint;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => {
      signs.push({
        path: 'v6',
        atMs: Date.now(),
        contractAddress: opts.contractAddress,
        contractName: opts.contractName,
        functionName: opts.functionName,
        functionArgs: opts.functionArgs,
        nonce: opts.nonce,
        fee: opts.fee,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return {};
    },
    broadcastTransaction: async () => broadcastHandler(signs.length - 1),
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';

// 11-bin dataset for small (1-bin) and large (multi-bin) withdrawals + swaps + adds.
// BFF v2 uses signed bin ids centered at BIN_CENTER (500): signed 0 == unsigned 500.
const BIN_OFFSETS = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5];
let activeUserBins = [500];
let largePositionMode = false;

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      if (url.includes('/extended/v1/tx/')) {
        const txId = url.split('/extended/v1/tx/')[1] ?? '';
        return txStatusHandler(txId, url);
      }
      if (url.includes('/extended/v1/address/') && url.endsWith('/balances')) {
        return {
          stx: { balance: '50000000' },
          fungible_tokens: {
            [`${CONFIG.BASE_TOKEN_CONTRACT}::${CONFIG.BASE_ASSET_NAME}`]: { balance: '50000000' },
            [`${CONFIG.QUOTE_TOKEN_CONTRACT}::${CONFIG.QUOTE_ASSET_NAME}`]: { balance: '5000000000' },
          },
        };
      }
      if (url.includes('/quotes/v2/pools/')) {
        return {
          pool_id: POOL,
          pool_token: POOL,
          core_address: 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-core-v-1-1',
          token_x: CONFIG.BASE_TOKEN_CONTRACT,
          token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
          bin_step: 10,
          active_bin: 0,
          pool_status: 'active',
          active: true,
          quotable: true,
          x_protocol_fee: 5,
          x_provider_fee: 15,
          x_variable_fee: 0,
          y_protocol_fee: 5,
          y_provider_fee: 15,
          y_variable_fee: 0,
        };
      }
      if (url.includes('/quotes/v2/bins/')) {
        const mult = largePositionMode ? 1000 : 1;
        return {
          success: true,
          pool_id: POOL,
          bins: BIN_OFFSETS.map((signed) => ({
            bin_id: signed,
            reserve_x: String(1_000_000 * mult),
            reserve_y: String(100_000_000 * mult),
            price: String(10_000_000_000), // 100 quote/base scaled by 1e8
            liquidity: String(20_000_000 * mult),
          })),
        };
      }
      if (url.includes('/current-bins')) {
        const mult = largePositionMode ? 1000 : 1;
        return {
          clean: true,
          complete: true,
          reservesComplete: true,
          tipLag: 0,
          bins: activeUserBins.map((unsignedId) => ({
            binIdUnsigned: unsignedId,
            binIdSigned: unsignedId - 500,
            userShares: String(5_000_000 * mult),
            binShares: String(20_000_000 * mult),
            reserveX: String(1_000_000 * mult),
            reserveY: String(100_000_000 * mult),
          })),
        };
      }
      throw new Error(`unexpected fetchJson url in test: ${url}`);
    },
  };
});

const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const deadlineAt = (signTimeMs: number): number =>
  Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const defaultCtx = (nonce = 7, fee = BigInt(50_000)) => ({
  address: SIGNER,
  nonce,
  fee,
});

const assertFeeScheduleAndCap = (captured: CapturedSign[], maxFeeUstx: number) => {
  expect(captured.map((s) => s.fee)).toEqual([
    BigInt(50_000),
    BigInt(75_000),
    BigInt(112_500),
    BigInt(150_000),
  ]);
  for (let i = 1; i < captured.length; i++) {
    expect(captured[i].fee > captured[i - 1].fee).toBe(true);
  }
  for (const s of captured) {
    expect(s.fee <= BigInt(maxFeeUstx)).toBe(true);
  }
};

const assertInvarianceAcrossBumps = (captured: CapturedSign[], expectedNonce: bigint | number) => {
  const first = captured[0];
  const leadingArgs = (s: CapturedSign) => s.functionArgs.slice(0, s.functionArgs.length - 1);
  for (const s of captured) {
    expect(s.nonce).toBe(expectedNonce);
    expect(s.contractAddress).toBe(first.contractAddress);
    expect(s.contractName).toBe(first.contractName);
    expect(s.functionName).toBe(first.functionName);
    expect(leadingArgs(s)).toEqual(leadingArgs(first));
    expect(s.postConditions).toEqual(first.postConditions);
    expect(s.postConditionMode).toBe(first.postConditionMode);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  loggedLines.length = 0;
  txCounter = 0;
  activeUserBins = [500];
  largePositionMode = false;
  txStatusHandler = async () => {
    vi.setSystemTime(Date.now() + 61_000);
    return { tx_status: 'pending' };
  };
  broadcastHandler = async () => ({
    txid: (++txCounter).toString(16).padStart(64, '0'),
  });
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    SIGNER_ADDRESS: SIGNER,
    BFF_API_VERSION: 'v2',
    BFF_MAX_TIP_LAG: 0,
    ENABLE_ADD_LIQUIDITY: true,
    ENABLE_WITHDRAW_LIQUIDITY: true,
    ENABLE_SWAP: true,
    MAX_POSITION_USTX: 0,
    LIQUIDITY_SLIPPAGE_BPS: 100,
    SWAP_SLIPPAGE_BPS: 100,
    LIQUIDITY_POST_CONDITION_MODE: 'deny',
    SWAP_POST_CONDITION_MODE: 'deny',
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
  vi.restoreAllMocks();
  Object.assign(CONFIG, saved);
});

describe('RBF verification matrix across all operation paths', () => {
  it('add-liquidity via primitives.addLiquidity drives original + 3 bumps with fresh deadlines and invariant call fields', async () => {
    const res = await addLiquidity(POOL, 500, BigInt(10_000), BigInt(1_000_000), defaultCtx(11));

    expect(res).toMatchObject({ ok: false, submitted: true, note: 'timeout', feeUstx: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    assertFeeScheduleAndCap(signs, 150_000);
    assertInvarianceAcrossBumps(signs, BigInt(11));

    const preparedDeadline = deadlineAt(T0);
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline);
    for (const s of signs) {
      expect(s.path).toBe('v7');
      const idx = s.functionArgs.length - 1;
      expect(s.functionArgs[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(Math.floor(s.atMs / 1000));
    }
  });

  it('swap via primitives.swap drives original + 3 bumps through submitWithConfirmation with fresh v6 deadlines and invariant bounds', async () => {
    const res = await swap(POOL, 'base', BigInt(100_000), defaultCtx(12), 5);

    expect(res).toMatchObject({ ok: false, submitted: true, note: 'timeout', feeUstx: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    assertFeeScheduleAndCap(signs, 150_000);
    assertInvarianceAcrossBumps(signs, 12);

    const preparedDeadline = deadlineAt(T0);
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline);
    for (const s of signs) {
      expect(s.path).toBe('v6');
      const idx = s.functionArgs.length - 1;
      expect(s.functionArgs[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(s.atMs))));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(Math.floor(s.atMs / 1000));
    }
  });

  it('small withdrawal (1 bin) via liquidity.ts -> primitives.withdrawLiquidity re-stamps deadlines and preserves nonce/amount/slippage/PCs', async () => {
    activeUserBins = [500];
    largePositionMode = false;

    const res = await withdrawLiquidity(POOL, [500], defaultCtx(13));

    expect(res).toMatchObject({ ok: false, submitted: true, note: 'timeout', feeUstx: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    assertFeeScheduleAndCap(signs, 150_000);
    assertInvarianceAcrossBumps(signs, BigInt(13));

    // Verify withdraw-specific amount (DLP), per-bin slippage, totalMinX/Y, and NFT/FT PCs stayed intact.
    const firstArgs = signs[0].functionArgs as [v7.ListCV, unknown, unknown, v7.UIntCV, v7.UIntCV, unknown];
    expect(firstArgs[0].value).toHaveLength(1);
    // 100% of 5_000_000 userShares = 5_000_000 DLP; totalMinX = 247_500, totalMinY = 24_750_000
    expect(firstArgs[3]).toEqual(v7.uintCV(BigInt(247_500)));
    expect(firstArgs[4]).toEqual(v7.uintCV(BigInt(24_750_000)));
    expect(signs[0].postConditions.length).toBeGreaterThanOrEqual(4); // DLP eq + X gte + Y gte + NFT maybe-sent

    for (const s of signs) {
      expect(s.path).toBe('v7');
      expect(s.functionName).toBe('withdraw-liquidity-same-multi');
      const idx = s.functionArgs.length - 1;
      expect(s.functionArgs[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(Math.floor(s.atMs / 1000));
    }
  });

  it('large withdrawal (multi-bin, large reserves/DLP) via liquidity.ts -> primitives.withdrawLiquidity re-stamps deadlines across all 3 bumps and preserves all bin amounts/slippage/PCs', async () => {
    activeUserBins = [495, 496, 497, 498, 499, 500, 501, 502, 503, 504, 505];
    largePositionMode = true;

    const res = await withdrawLiquidity(POOL, activeUserBins, defaultCtx(14));

    expect(res).toMatchObject({ ok: false, submitted: true, note: 'timeout', feeUstx: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    assertFeeScheduleAndCap(signs, 150_000);
    assertInvarianceAcrossBumps(signs, BigInt(14));

    const firstArgs = signs[0].functionArgs as [v7.ListCV, unknown, unknown, v7.UIntCV, v7.UIntCV, unknown];
    expect(firstArgs[0].value).toHaveLength(11);
    // 11 bins * (1000x scaled: 250_000_000 * 0.99 = 247_500_000 minX; 25_000_000_000 * 0.99 = 24_750_000_000 minY)
    expect(firstArgs[3]).toEqual(v7.uintCV(BigInt(11) * BigInt(247_500_000)));
    expect(firstArgs[4]).toEqual(v7.uintCV(BigInt(11) * BigInt(24_750_000_000)));
    expect(signs[0].postConditions.length).toBe(14); // 1 DLP eq + 1 X gte + 1 Y gte + 11 NFT maybe-sent

    for (const s of signs) {
      expect(s.path).toBe('v7');
      expect(s.functionName).toBe('withdraw-liquidity-same-multi');
      const idx = s.functionArgs.length - 1;
      expect(s.functionArgs[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(Math.floor(s.atMs / 1000));
    }
  });
});

describe('RBF edge cases, failure modes, and residual behaviors', () => {
  it('resolves cleanly if the original tx confirms while an RBF bump is in flight (and documents fee-reporting quirk)', async () => {
    activeUserBins = [498, 499, 500, 501, 502];
    largePositionMode = true;
    const prepared = await prepareWithdrawLiquidity({ poolId: POOL, signer: SIGNER, percentage: 100 });

    const seenTxIds: string[] = [];
    txStatusHandler = async (txId) => {
      if (!seenTxIds.includes(txId)) seenTxIds.push(txId);
      // Original tx (0x...0001) stays pending during window 0, then confirms on window 1 while bump 1 (0x...0002) is pending.
      if (signs.length >= 2 && txId.endsWith('0001')) {
        return { tx_status: 'success' };
      }
      vi.setSystemTime(Date.now() + 61_000);
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 20, fee }),
      BigInt(50_000),
      'in-flight original confirm',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(`0x${'1'.padStart(64, '0')}`);
    expect(res.bumps).toBe(1);
    expect(signs).toHaveLength(2);
    // Residual quirk documented: submitWithConfirmation returns the latest `fee` variable (75_000)
    // rather than the fee actually attached to tx0 (50_000).
    expect(res.fee).toBe(BigInt(75_000));
    expect(signs[0].fee).toBe(BigInt(50_000));
  });

  it('recovers via recheck when the original tx confirmed in the gap and RBF resubmit throws', async () => {
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(10_000),
        minReceived: BigInt(9_000),
        xForY: true,
        maxSteps: 5,
        deadline: deadlineAt(T0),
      },
      SIGNER,
    );

    let pollCount = 0;
    txStatusHandler = async (txId) => {
      pollCount++;
      // Window 0: node lags and reports pending; after bump 1 fails to broadcast, recheck sees tx0 succeeded.
      if (pollCount >= 3 && txId.endsWith('0001')) {
        return { tx_status: 'success' };
      }
      vi.setSystemTime(Date.now() + 61_000);
      return { tx_status: 'pending' };
    };

    broadcastHandler = async (attempt) => {
      if (attempt === 1) throw new Error('broadcast failed: ConflictingNonceInMempool');
      return { txid: (++txCounter).toString(16).padStart(64, '0') };
    };

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 21, fee }),
      BigInt(50_000),
      'confirm-in-gap',
    );

    expect(res).toMatchObject({
      ok: true,
      txId: `0x${'1'.padStart(64, '0')}`,
      status: 'success',
    });
  });

  it('survives transient status-lookup failures and confirms once lookup recovers', async () => {
    activeUserBins = [500];
    const prepared = await prepareWithdrawLiquidity({ poolId: POOL, signer: SIGNER, percentage: 100 });

    let lookupAttempts = 0;
    txStatusHandler = async (txId) => {
      lookupAttempts++;
      if (lookupAttempts <= 3) {
        vi.setSystemTime(Date.now() + 50_000);
        throw new Error('503 Service Unavailable');
      }
      if (txId.endsWith('0002')) return { tx_status: 'success' };
      if (txId.endsWith('0001')) return { tx_status: 'dropped_replace_by_fee' };
      vi.setSystemTime(Date.now() + 50_000);
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 22, fee }),
      BigInt(50_000),
      'status-lookup-transient-failure',
    );

    // Transient errors caused getTransaction() -> null -> pollOutcome treated null as pending -> bumped once -> recovered.
    expect(res).toMatchObject({
      ok: true,
      txId: `0x${'2'.padStart(64, '0')}`,
      status: 'success',
      bumps: 1,
      fee: BigInt(75_000),
    });
    expect(signs).toHaveLength(2);
    const idx = prepared.call.deadlineArgIndex as number;
    expect(signs[1].functionArgs[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(signs[1].atMs))));
  });

  it('pins residual status-lookup failure hazard: persistent API outage during recheck returns rbf_resubmit_failed even if tx0 confirmed', async () => {
    const prepared = await prepareWithdrawLiquidity({ poolId: POOL, signer: SIGNER, percentage: 100 });

    txStatusHandler = async () => {
      vi.setSystemTime(Date.now() + 61_000);
      throw new Error('502 Bad Gateway');
    };
    broadcastHandler = async (attempt) => {
      if (attempt === 1) throw new Error('broadcast failed: ConflictingNonceInMempool');
      return { txid: (++txCounter).toString(16).padStart(64, '0') };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 23, fee }),
      BigInt(50_000),
      'status-lookup-outage-recheck',
    );

    expect(res.ok).toBe(false);
    expect(res.status).toBe('rbf_resubmit_failed');
  });

  it('hits timeout_max_fee at the 4th bump attempt when fee cap (150_000) is exhausted before TX_MAX_FEE_BUMPS', async () => {
    activeUserBins = [496, 497, 498, 499, 500, 501, 502, 503, 504];
    largePositionMode = true;
    CONFIG.TX_MAX_FEE_BUMPS = 4; // allows evaluating the 4th bump attempt after bump 3 hit 150_000
    CONFIG.MAX_TX_FEE_USTX = 150_000;

    const res = await withdrawLiquidity(POOL, activeUserBins, defaultCtx(24, BigInt(50_000)));

    // Broadcasts: 50_000 (orig), 75_000 (bump 1), 112_500 (bump 2), 150_000 (bump 3).
    // 4th bump computes min(225_000, 150_000) <= 150_000 -> aborts with timeout_max_fee without a 5th broadcast.
    expect(res).toMatchObject({
      ok: false,
      submitted: true,
      note: 'timeout_max_fee',
      feeUstx: BigInt(150_000),
    });
    expect(signs).toHaveLength(4);
    assertFeeScheduleAndCap(signs, 150_000);
    for (const s of signs) {
      const idx = s.functionArgs.length - 1;
      expect(s.functionArgs[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
    }
  });

  it('pins residual wall-clock vs chain-clock skew: positive chain-clock lead (>120s) causes signed deadlines to already be expired at sign time', async () => {
    // Simulate a Stacks chain clock (stacks-block-time) running 130s ahead of local wall clock.
    const CHAIN_SKEW_SEC = 130;
    const chainBlockTimeAt = (wallMs: number) => Math.floor(wallMs / 1000) + CHAIN_SKEW_SEC;

    activeUserBins = [500, 501, 502];
    largePositionMode = true;
    const prepared = await prepareWithdrawLiquidity({ poolId: POOL, signer: SIGNER, percentage: 100 });

    await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 25, fee }),
      BigInt(50_000),
      'chain-clock-skew',
    );

    expect(signs).toHaveLength(4);
    const idx = prepared.call.deadlineArgIndex as number;
    for (const s of signs) {
      // Code re-stamps using Date.now() + 120s, which is still <= chainBlockTime (Date.now() + 130s)!
      const stamped = deadlineAt(s.atMs);
      expect(s.functionArgs[idx]).toEqual(v7.someCV(v7.uintCV(stamped)));
      expect(stamped).toBeLessThan(chainBlockTimeAt(s.atMs));
    }
  });

  it('pins residual wall-clock jump bug in pollOutcome: forward jump >= TX_CONFIRMATION_TIMEOUT_MS cuts polling short to 1 poll per window', async () => {
    const call = buildWithdrawLiquidityCall(
      poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT),
      [{ binId: 500, amount: BigInt(100), minX: BigInt(1), minY: BigInt(1) }],
      SIGNER,
      { deadline: deadlineAt(T0) },
    );

    let statusPolls = 0;
    txStatusHandler = async () => {
      statusPolls++;
      // Simulate NTP / VM clock stepping forward +125s during the very first poll in each window
      // (only 1ms of real time elapsed, yet Date.now() >= deadlineMs terminates pollOutcome immediately).
      vi.setSystemTime(Date.now() + CONFIG.TX_CONFIRMATION_TIMEOUT_MS + 5_000);
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 26, fee }),
      BigInt(50_000),
      'wall-clock-jump',
    );

    // Original + 3 bumps = 4 windows; each window exits after just 1 poll of its txIds list:
    // window 0 (1 txId) + window 1 (2 txIds) + window 2 (3 txIds) + window 3 (4 txIds) = 10 polls total (1 iteration each).
    expect(statusPolls).toBe(10);
    expect(signs).toHaveLength(4);
    expect(res.ok).toBe(false);
    expect(res.status).toBe('timeout');
  });

  it('emits no duplicate terminal outcomes or notifications across superseded, winning, or aborted txs', async () => {
    activeUserBins = [499, 500, 501];
    loggedLines.length = 0;

    let step = 0;
    txStatusHandler = async (txId) => {
      step++;
      if (txId.endsWith('0001')) {
        if (step <= 2) {
          vi.setSystemTime(Date.now() + 61_000);
          return { tx_status: 'pending' };
        }
        return { tx_status: 'dropped_replace_by_fee' };
      }
      if (txId.endsWith('0002')) {
        // Both tx0 (dropped) and tx1 (success) settle on the same round; only one terminal outcome must fire.
        return { tx_status: 'success' };
      }
      return { tx_status: 'pending' };
    };

    const results = await executePlan(
      {
        poolId: POOL,
        type: 'reposition',
        reason: 'test single terminal outcome',
        targetBinId: 500,
        steps: [
          {
            kind: 'withdraw_liquidity',
            binIds: activeUserBins,
            rationale: 'vacate old bins',
            estimated: true,
          },
        ],
        notes: [],
        inventoryBlocked: false,
        inventoryRebalanceOnly: false,
      },
      {
        address: SIGNER,
        nonce: 27,
        fee: BigInt(50_000),
        stxBalance: BigInt(50_000_000),
        mempoolPending: false,
        missingNonces: [],
      },
    );

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      ok: true,
      submitted: true,
      txId: `0x${'2'.padStart(64, '0')}`,
      note: 'success',
      feeUstx: BigInt(75_000),
    });

    const primitiveSettleLines = loggedLines.filter((l) => l.includes('[primitive] withdraw_liquidity'));
    const planStepLines = loggedLines.filter((l) => l.includes('[plan] step 1/1 withdraw_liquidity'));
    expect(primitiveSettleLines).toHaveLength(1);
    expect(planStepLines).toHaveLength(1);

    // Also verify an on-chain abort (e.g. abort_by_response / ERR_DEADLINE_PASSED) emits a single
    // terminal failure and stops both further RBF bumps and subsequent plan steps.
    loggedLines.length = 0;
    signs.length = 0;
    txStatusHandler = async () => ({ tx_status: 'abort_by_response' });

    const abortResults = await executePlan(
      {
        poolId: POOL,
        type: 'reposition',
        reason: 'test single abort terminal outcome',
        targetBinId: 500,
        steps: [
          { kind: 'withdraw_liquidity', binIds: activeUserBins, rationale: 'vacate', estimated: true },
          { kind: 'swap', sell: 'base', amountIn: BigInt(10_000), crossedBins: 1, rationale: 'swap', estimated: true },
        ],
        notes: [],
        inventoryBlocked: false,
        inventoryRebalanceOnly: false,
      },
      {
        address: SIGNER,
        nonce: 28,
        fee: BigInt(50_000),
        stxBalance: BigInt(50_000_000),
        mempoolPending: false,
        missingNonces: [],
      },
    );

    expect(signs).toHaveLength(1);
    expect(abortResults).toHaveLength(1);
    expect(abortResults[0]).toMatchObject({ ok: false, submitted: true, note: 'abort_by_response' });
    expect(loggedLines.filter((l) => l.includes('[primitive] withdraw_liquidity'))).toHaveLength(1);
    expect(loggedLines.filter((l) => l.includes('[plan] step 1/2 withdraw_liquidity'))).toHaveLength(1);
  });
});
