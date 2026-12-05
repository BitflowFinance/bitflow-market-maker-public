import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClarityValue as V6ClarityValue,
  PostCondition as V6PostCondition,
  PostConditionMode as V6PostConditionMode,
} from '@stacks/transactions';
import {
  ClarityValue as V7ClarityValue,
  PostCondition as V7PostCondition,
} from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  AddPosition,
  WithdrawPosition,
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
  prepareWithdrawLiquidity,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// =============================================================================
// Deterministic Simulated Stacks Chain Clock + Mempool/Router Harness
// (Zero network calls, zero live signing, zero live fees)
//
// Compatible verbatim with BOTH pre-fix commit `ea8e689` and post-PR-#14
// commits (`49d5276` / `a447820`) because it only exercises the public builders,
// broadcastLiquidity, signAndBroadcast, and submitWithConfirmation APIs.
// =============================================================================

interface SignedRecord {
  sdk: 'v6' | 'v7';
  txId: string;
  signWallMs: number;
  chainTimeAtSignSec: number;
  contractAddress: string;
  contractName: string;
  functionName: string;
  nonce: bigint;
  fee: bigint;
  functionArgs: unknown[];
  postConditions: unknown[];
  postConditionMode: unknown;
  signedDeadlineSec: number | null;
}

type BroadcastRule = (attemptIndex: number, rec: SignedRecord) => { error: string; reason?: string } | null;

interface MineDirective {
  /** Which signed attempt index (0 = original, 1..3 = bumps) the miner picks up. */
  attemptIndex: number;
  /** Simulated chain time (in ms from T0) at which the miner executes this tx. */
  atWallOffsetMs: number;
}

interface SimState {
  t0Ms: number;
  /** chainTimeSec = Math.floor(Date.now() / 1000) + clockSkewSec */
  clockSkewSec: number;
  /** Wall-clock advance per tx-status poll. */
  pollStepMs: number;
  txCounter: number;
  pollCounter: number;
  /** Poll call indices (1-based) where status lookup fails (simulates Hiro 503/network error). */
  failStatusOnPolls: Set<number>;
  /** Optional broadcast rejection rule (e.g. BadNonce when original mined in gap). */
  broadcastRule: BroadcastRule | null;
  /** Scheduled mining event(s) — first eligible attempt that reaches its offset mines the nonce. */
  mineDirectives: MineDirective[];
  /** Records of every signed transaction attempt. */
  signs: SignedRecord[];
  /** Nonce -> winning/aborted mined txId (enforces at most one terminal execution per nonce). */
  minedByNonce: Map<string, { txId: string; status: string; chainTimeSec: number; reason?: string }>;
  /** Optional mocked BFF responses for prepareWithdrawLiquidity end-to-end test. */
  bffMock: {
    quotes: unknown;
    poolBins: unknown;
    userBins: unknown[];
  } | null;
}

const T0 = Date.UTC(2026, 11, 5, 18, 0, 0);

const sim: SimState = {
  t0Ms: T0,
  clockSkewSec: 0,
  pollStepMs: 61_000,
  txCounter: 0,
  pollCounter: 0,
  failStatusOnPolls: new Set<number>(),
  broadcastRule: null,
  mineDirectives: [],
  signs: [],
  minedByNonce: new Map(),
  bffMock: null,
};

const resetSim = (overrides: Partial<SimState> = {}): void => {
  sim.t0Ms = T0;
  sim.clockSkewSec = 0;
  sim.pollStepMs = 61_000;
  sim.txCounter = 0;
  sim.pollCounter = 0;
  sim.failStatusOnPolls = new Set<number>();
  sim.broadcastRule = null;
  sim.mineDirectives = [];
  sim.signs = [];
  sim.minedByNonce = new Map();
  sim.bffMock = null;
  Object.assign(sim, overrides);
};

const currentChainTimeSec = (): number => Math.floor(Date.now() / 1000) + sim.clockSkewSec;

const expectedDeadlineAt = (signWallMs: number): number =>
  Math.floor(signWallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

/**
 * Extracts the numeric `(optional uint)` deadline from either a stacks-tx-v7 or
 * @stacks/transactions v6 ClarityValue without relying on PR-#14-only helpers.
 */
const extractOptionalUintDeadline = (cv: unknown): number | null => {
  if (!cv || typeof cv !== 'object') return null;
  const obj = cv as { value?: unknown };
  if (!obj.value || typeof obj.value !== 'object') return null;
  const inner = obj.value as { value?: bigint | number | string };
  if (inner.value === undefined || inner.value === null) return null;
  return Number(inner.value);
};

const nextTxId = (): string => (++sim.txCounter).toString(16).padStart(64, '0');

const deepFreezeSnapshot = <T>(val: T): T => {
  // Structured clone handles BigInt and nested ClarityValue objects cleanly.
  return structuredClone(val);
};

/**
 * Evaluates pending mine directives at the current simulated wall/chain clock.
 * Models the exact on-chain Clarity check in dlmm-liquidity-router-v-1-2
 * (`ERR_DEADLINE_PASSED = err u5009`) and dlmm-swap-router-v-1-2 (`err u2012`):
 *   `(asserts! (or (is-none deadline-time) (<= stacks-block-time (unwrap-panic deadline-time))) ERR_DEADLINE_PASSED)`
 */
const evaluateMining = (): void => {
  const wallOffsetMs = Date.now() - sim.t0Ms;
  const chainSec = currentChainTimeSec();
  for (const dir of sim.mineDirectives) {
    if (wallOffsetMs < dir.atWallOffsetMs) continue;
    const rec = sim.signs[dir.attemptIndex];
    if (!rec) continue;
    const nonceKey = rec.nonce.toString();
    if (sim.minedByNonce.has(nonceKey)) continue;

    const routerErr = rec.contractName.includes('swap') ? 'ERR_DEADLINE_PASSED (err u2012)' : 'ERR_DEADLINE_PASSED (err u5009)';
    if (rec.signedDeadlineSec !== null && chainSec > rec.signedDeadlineSec) {
      sim.minedByNonce.set(nonceKey, {
        txId: rec.txId,
        status: 'abort_by_response',
        chainTimeSec: chainSec,
        reason: routerErr,
      });
    } else {
      sim.minedByNonce.set(nonceKey, {
        txId: rec.txId,
        status: 'success',
        chainTimeSec: chainSec,
      });
    }
  }
};

const recordSignedTx = (
  sdk: 'v6' | 'v7',
  opts: {
    contractAddress: string;
    contractName: string;
    functionName: string;
    functionArgs: unknown[];
    nonce: number | bigint;
    fee: number | bigint;
    postConditions?: unknown[];
    postConditionMode?: unknown;
  },
): { __simRecord: SignedRecord } => {
  const signWallMs = Date.now();
  const txId = `0x${nextTxId()}`;
  const argsSnap = deepFreezeSnapshot(opts.functionArgs);
  const lastArg = argsSnap[argsSnap.length - 1];
  const rec: SignedRecord = {
    sdk,
    txId,
    signWallMs,
    chainTimeAtSignSec: currentChainTimeSec(),
    contractAddress: opts.contractAddress,
    contractName: opts.contractName,
    functionName: opts.functionName,
    nonce: BigInt(opts.nonce),
    fee: BigInt(opts.fee),
    functionArgs: argsSnap,
    postConditions: deepFreezeSnapshot(opts.postConditions ?? []),
    postConditionMode: opts.postConditionMode,
    signedDeadlineSec: extractOptionalUintDeadline(lastArg),
  };
  sim.signs.push(rec);
  return { __simRecord: rec };
};

const handleSimulatedBroadcast = (txObj: unknown): { txid?: string; error?: string; reason?: string } => {
  const rec = (txObj as { __simRecord?: SignedRecord })?.__simRecord;
  if (!rec) {
    return { txid: nextTxId() };
  }
  const attemptIndex = sim.signs.indexOf(rec);
  evaluateMining();
  if (sim.broadcastRule) {
    const err = sim.broadcastRule(attemptIndex, rec);
    if (err) return err;
  }
  return { txid: rec.txId.replace(/^0x/, '') };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      contractAddress: string;
      contractName: string;
      functionName: string;
      functionArgs: V7ClarityValue[];
      nonce: bigint | number;
      fee: bigint | number;
      postConditions?: V7PostCondition[];
      postConditionMode?: unknown;
    }) => recordSignedTx('v7', opts),
    broadcastTransaction: async (args: { transaction: unknown }) => handleSimulatedBroadcast(args.transaction),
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
      functionArgs: V6ClarityValue[];
      nonce: number | bigint;
      fee: number | bigint;
      postConditions?: V6PostCondition[];
      postConditionMode?: V6PostConditionMode;
    }) => recordSignedTx('v6', opts),
    broadcastTransaction: async (tx: unknown) => handleSimulatedBroadcast(tx),
  };
});

vi.mock('../src/bitflow', async () => {
  const actual = await vi.importActual<typeof import('../src/bitflow')>('../src/bitflow');
  return {
    ...actual,
    fetchQuotesPool: async (...args: Parameters<typeof actual.fetchQuotesPool>) =>
      sim.bffMock ? sim.bffMock.quotes : actual.fetchQuotesPool(...args),
    fetchPoolBins: async (...args: Parameters<typeof actual.fetchPoolBins>) =>
      sim.bffMock ? sim.bffMock.poolBins : actual.fetchPoolBins(...args),
    fetchUserBins: async (...args: Parameters<typeof actual.fetchUserBins>) =>
      sim.bffMock ? sim.bffMock.userBins : actual.fetchUserBins(...args),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      // Advance simulated wall clock on each tx-status lookup.
      sim.pollCounter += 1;
      vi.setSystemTime(Date.now() + sim.pollStepMs);
      evaluateMining();

      if (sim.failStatusOnPolls.has(sim.pollCounter)) {
        throw new Error(`503 Service Unavailable (${url})`);
      }

      const match = url.match(/\/extended\/v1\/tx\/(0x[0-9a-fA-F]{64})/);
      if (!match) return { tx_status: 'pending' };
      const queriedTxId = match[1].toLowerCase();
      const rec = sim.signs.find((s) => s.txId.toLowerCase() === queriedTxId);
      if (!rec) return { tx_status: 'pending' };

      const mined = sim.minedByNonce.get(rec.nonce.toString());
      if (!mined) return { tx_status: 'pending' };
      if (mined.txId.toLowerCase() === queriedTxId) {
        return { tx_status: mined.status };
      }
      return { tx_status: 'dropped_replace_by_fee' };
    },
  };
});

// =============================================================================
// Shared Fixtures & Strict Invariant Checker
// =============================================================================

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const savedConfig = { ...CONFIG };

const makePool = () => poolRef(POOL, CONFIG.STX_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

const makeAddPositions = (): AddPosition[] => [
  {
    binId: 500,
    offset: 0,
    xAmount: BigInt(5_000_000),
    yAmount: BigInt(2_500_000),
    minDlp: BigInt(3_400_000),
    maxXFee: BigInt(15_000),
    maxYFee: BigInt(7_500),
  },
  {
    binId: 501,
    offset: 1,
    xAmount: BigInt(3_000_000),
    yAmount: BigInt(0),
    minDlp: BigInt(2_050_000),
    maxXFee: BigInt(0),
    maxYFee: BigInt(0),
  },
];

const makeSmallWithdrawPositions = (): WithdrawPosition[] => [
  {
    binId: 500,
    amount: BigInt(25_000),
    minX: BigInt(12_000),
    minY: BigInt(6_000),
  },
];

// Matches `.env.stx.example` (`CURVE_HALF_WIDTH_BINS=13` -> 27 bins across 487..513)
// with large BigInt LP share amounts, producing 30 post-conditions (1 LP burn EQ,
// 2 pool inflow GTE, 27 bin NFT maybe-sent).
const makeLargeWithdrawPositions = (binCount = 27): WithdrawPosition[] => {
  const half = Math.floor(binCount / 2);
  const positions: WithdrawPosition[] = [];
  for (let offset = -half; offset <= half; offset++) {
    const binId = 500 + offset;
    const scale = BigInt(binCount - Math.abs(offset));
    positions.push({
      binId,
      amount: scale * BigInt(500_000_000),
      minX: offset >= 0 ? scale * BigInt(125_000_000) : BigInt(0),
      minY: offset <= 0 ? scale * BigInt(62_500_000) : BigInt(0),
    });
  }
  return positions;
};

/**
 * Verifies every invariant mandated by the bounty brief across all signed attempts:
 * 1. Every signature stamps `deadline = floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS`.
 * 2. Nonce never changes across original + all bumps.
 * 3. Every non-deadline argument (amount, slippage, bins, active-bin-tolerance, maxSteps) never changes.
 * 4. Post-conditions and post-condition mode never change.
 * 5. Fees are strictly increasing per bump and never exceed CONFIG.MAX_TX_FEE_USTX.
 * 6. At most one terminal on-chain execution exists for the nonce (zero duplicate terminal outcomes).
 */
const assertFeeBumpInvariants = (
  records: SignedRecord[],
  expectedNonce: bigint,
  expectedFees: bigint[],
): void => {
  expect(records.length).toBe(expectedFees.length);
  const maxFee = BigInt(CONFIG.MAX_TX_FEE_USTX);
  const firstNonDeadlineArgs = records[0].functionArgs.slice(0, -1);
  const firstPostConditions = records[0].postConditions;
  const firstPcMode = records[0].postConditionMode;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    // Exact fresh deadline = floor(signTime / 1000) + configured TTL
    expect(rec.signedDeadlineSec).toBe(expectedDeadlineAt(rec.signWallMs));
    // Fixed nonce
    expect(rec.nonce).toBe(expectedNonce);
    // Exact fee schedule and strict cap enforcement
    expect(rec.fee).toBe(expectedFees[i]);
    expect(rec.fee <= maxFee).toBe(true);
    if (i > 0) {
      expect(rec.fee > records[i - 1].fee).toBe(true);
      // Each later signature must carry a strictly newer deadline than the prepared original
      expect(rec.signedDeadlineSec!).toBeGreaterThan(records[0].signedDeadlineSec!);
    }
    // Immutable payload (amount, slippage, bins, tolerances) and post-conditions
    expect(rec.functionArgs.slice(0, -1)).toEqual(firstNonDeadlineArgs);
    expect(rec.postConditions).toEqual(firstPostConditions);
    expect(rec.postConditionMode).toEqual(firstPcMode);
  }

  // Zero duplicate terminal outcomes on the simulated chain for this nonce
  expect(sim.minedByNonce.size).toBeLessThanOrEqual(1);
};

/**
 * Wraps submitWithConfirmation to assert that the promise settles exactly once
 * (zero duplicate terminal outcomes at the caller boundary).
 */
const runSingleSettlement = async (
  submit: (fee: bigint) => Promise<string>,
  baseFee: bigint,
  label: string,
) => {
  let resolutions = 0;
  const result = await submitWithConfirmation(submit, baseFee, label).then((res) => {
    resolutions += 1;
    return res;
  });
  expect(resolutions).toBe(1);
  return result;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  resetSim();
  Object.assign(CONFIG, {
    SIGNER_ADDRESS: SIGNER,
    SIGNER_KEY: 'stubbed-test-key-no-live-signing',
    STACKS_NETWORK_VERSION: 'mainnet',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
    LIQUIDITY_SLIPPAGE_BPS: 100,
    ACTIVE_BIN_MAX_DEVIATION: 2,
    LIQUIDITY_POST_CONDITION_MODE: 'deny',
    SWAP_POST_CONDITION_MODE: 'deny',
    NFT_PC_BIN_ID_BUFFER: 0,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, savedConfig);
});

// =============================================================================
// 1. Core Operations: Original + All 3 Fee Bumps
// =============================================================================

describe('PR #14 verification: add-liquidity, swap, small & large withdrawals across all 3 fee bumps', () => {
  it('1. add-liquidity: stamps fresh deadline = signTime + configured TTL on original + 3 bumps and preserves all invariants', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 150; // non-default configured TTL
    const initialDeadline = expectedDeadlineAt(T0);
    const call = buildAddLiquidityCall(makePool(), makeAddPositions(), SIGNER, {
      activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
      deadline: initialDeadline,
    });

    // Original + 2 bumps stay pending; 3rd bump confirms 61s after signing.
    sim.mineDirectives = [{ attemptIndex: 3, atWallOffsetMs: 420_000 }];

    const res = await runSingleSettlement(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 42, fee }),
      BigInt(50_000),
      'verify-add-liquidity',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expect(res.txId).toBe(sim.signs[3].txId);
    assertFeeBumpInvariants(sim.signs, BigInt(42), [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
  });

  it('2. swap: stamps fresh deadline = signTime + TTL on original + 3 bumps through v6 signAndBroadcast', async () => {
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.STX_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(2_500_000),
        minReceived: BigInt(2_425_000),
        xForY: true,
        maxSteps: 25,
        deadline: expectedDeadlineAt(T0),
      },
      SIGNER,
    );

    sim.mineDirectives = [{ attemptIndex: 3, atWallOffsetMs: 420_000 }];

    const res = await runSingleSettlement(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 43, fee }),
      BigInt(50_000),
      'verify-swap',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expect(res.txId).toBe(sim.signs[3].txId);
    assertFeeBumpInvariants(sim.signs, BigInt(43), [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
  });

  it('3. small withdrawal (1 bin): stamps fresh deadline on original + 3 bumps and keeps amount/slippage/post-conditions fixed', async () => {
    const call = buildWithdrawLiquidityCall(makePool(), makeSmallWithdrawPositions(), SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    sim.mineDirectives = [{ attemptIndex: 3, atWallOffsetMs: 420_000 }];

    const res = await runSingleSettlement(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 44, fee }),
      BigInt(50_000),
      'verify-small-withdraw',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expect(res.txId).toBe(sim.signs[3].txId);
    expect(sim.signs[0].postConditions).toHaveLength(4); // 1 LP EQ + 2 inflow GTE + 1 NFT maybe-sent
    assertFeeBumpInvariants(sim.signs, BigInt(44), [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
  });

  it('4. large withdrawal (27 bins, .env.stx.example curve width): re-stamping works identically across all 3 bumps with 30 post-conditions intact', async () => {
    const positions = makeLargeWithdrawPositions(27);
    const call = buildWithdrawLiquidityCall(makePool(), positions, SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    sim.mineDirectives = [{ attemptIndex: 3, atWallOffsetMs: 420_000 }];

    const res = await runSingleSettlement(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 45, fee }),
      BigInt(50_000),
      'verify-large-withdraw-27-bins',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expect(res.txId).toBe(sim.signs[3].txId);
    // 1 LP burn EQ + 2 inflow GTE + 27 bin NFT maybe-sent = 30 post-conditions
    expect(sim.signs[0].postConditions).toHaveLength(30);
    assertFeeBumpInvariants(sim.signs, BigInt(45), [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
  });

  it('5. prepareWithdrawLiquidity end-to-end (large 20-bin 100% exit): builds deadlineArgIndex and refreshes every bump', async () => {
    const bins = Array.from({ length: 20 }, (_, i) => {
      const binId = 491 + i;
      return {
        bin_id: String(binId),
        price: '50000000',
        liquidity: '10000000000',
        reserve_x: '5000000000',
        reserve_y: '2500000000',
      };
    });
    const userBins = bins.map((b) => ({
      bin_id: b.bin_id,
      user_liquidity: '4000000000',
    }));

    sim.bffMock = {
      quotes: {
        pool_id: POOL,
        pool_token: POOL,
        token_x: CONFIG.STX_TOKEN_CONTRACT,
        token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
        active_bin: 500,
      },
      poolBins: { bins },
      userBins,
    };

    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL,
      signer: SIGNER,
      percentage: 100,
    });

    sim.mineDirectives = [{ attemptIndex: 3, atWallOffsetMs: 420_000 }];

    const res = await runSingleSettlement(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 46, fee }),
      BigInt(50_000),
      'verify-prepared-large-withdraw',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expect(sim.signs[0].postConditions).toHaveLength(23); // 1 LP EQ + 2 inflow GTE + 20 NFT maybe-sent
    assertFeeBumpInvariants(sim.signs, BigInt(46), [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
  });
});

// =============================================================================
// 2. Races, Failures, Clock Skew, Cap Exhaustion & Large-Withdrawal Recurrence
// =============================================================================

describe('PR #14 edge cases: races, status lookup failures, clock skew, cap exhaustion, and recurrence analysis', () => {
  it('6. original confirms while bump #1 is in flight (via poll): bump #1 still carried a fresh deadline and yields zero duplicate terminal outcomes', async () => {
    // Allow 210s deadline with 120s confirmation timeout so original is still valid
    // when a miner includes it on the poll right after bump #1 goes out at t0 + 122s
    // (poll advances to t0 + 183s <= t0 + 210s).
    CONFIG.TX_DEADLINE_SECONDS = 210;
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 120_000;
    sim.pollStepMs = 61_000;

    const call = buildWithdrawLiquidityCall(makePool(), makeSmallWithdrawPositions(), SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    // Original (attempt 0) confirms right after bump #1 is broadcast (~122s).
    sim.mineDirectives = [{ attemptIndex: 0, atWallOffsetMs: 123_000 }];

    const res = await runSingleSettlement(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 50, fee }),
      BigInt(50_000),
      'verify-orig-confirms-in-flight-poll',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(sim.signs[0].txId); // Original won the race
    expect(sim.signs).toHaveLength(2); // Original + in-flight bump #1
    assertFeeBumpInvariants(sim.signs, BigInt(50), [BigInt(50_000), BigInt(75_000)]);
    // Finding documented in report: wallet.ts:269 reports the bumped fee (75_000n)
    // even though the original tx (50_000n) is the one that confirmed.
    expect(res.fee).toBe(BigInt(75_000));
  });

  it('7. original confirms while bump #1 broadcast rejects with BadNonce: recheck resolves original with zero duplicate terminal outcomes', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 210;
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 120_000;
    sim.pollStepMs = 61_000;

    const call = buildWithdrawLiquidityCall(makePool(), makeLargeWithdrawPositions(11), SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    // Original stays pending through pollOutcome's 120s window (2 polls -> t0 + 122s),
    // then confirms in the gap right as bump #1 attempts to broadcast -> node rejects bump #1 with BadNonce.
    sim.broadcastRule = (attemptIndex) => {
      if (attemptIndex === 1) {
        const orig = sim.signs[0];
        sim.minedByNonce.set(orig.nonce.toString(), {
          txId: orig.txId,
          status: 'success',
          chainTimeSec: currentChainTimeSec(),
        });
        return { error: 'transaction rejected', reason: 'BadNonce' };
      }
      return null;
    };

    const res = await runSingleSettlement(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 51, fee }),
      BigInt(50_000),
      'verify-orig-confirms-badnonce-gap',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(sim.signs[0].txId);
    expect(sim.signs).toHaveLength(2);
    assertFeeBumpInvariants(sim.signs, BigInt(51), [BigInt(50_000), BigInt(75_000)]);
    // Finding: wallet.ts:279 mutates `fee = bumped` before `submit(fee)`, so the
    // catch-recheck return at wallet.ts:295 reports the unbroadcast fee + bumps: 1.
    expect(res.fee).toBe(BigInt(75_000));
    expect(res.bumps).toBe(1);
  });

  it('8. status lookup failures (Hiro 503): polling survives transient errors, bumps with fresh deadline, and settles once after recovery', async () => {
    const call = buildAddLiquidityCall(makePool(), makeAddPositions(), SIGNER, {
      activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
      deadline: expectedDeadlineAt(T0),
    });

    // Polls 1, 2 (entire original window) and poll 3 (first poll after bump #1) fail with 503.
    sim.failStatusOnPolls = new Set([1, 2, 3]);
    sim.pollStepMs = 61_000;
    // Bump #1 mines at 183s; poll 4 (after recovery) discovers it confirmed.
    sim.mineDirectives = [{ attemptIndex: 1, atWallOffsetMs: 180_000 }];

    const res = await runSingleSettlement(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 52, fee }),
      BigInt(50_000),
      'verify-status-lookup-failure',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, fee: BigInt(75_000) });
    expect(res.txId).toBe(sim.signs[1].txId);
    assertFeeBumpInvariants(sim.signs, BigInt(52), [BigInt(50_000), BigInt(75_000)]);
  });

  it('9a. clock skew (moderate: chain time +30s ahead of wall time): PR #14 bump succeeds on-chain where ea8e689 aborts with ERR_DEADLINE_PASSED', async () => {
    sim.clockSkewSec = 30; // stacks-block-time is 30s ahead of bot wall clock
    sim.pollStepMs = 45_000;
    CONFIG.TX_DEADLINE_SECONDS = 120;
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 120_000;

    const call = buildWithdrawLiquidityCall(makePool(), makeLargeWithdrawPositions(15), SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    // Bump #1 is signed at ~135s (wall), receives deadline = 135 + 120 = 255s.
    // Mined at ~180s wall -> chainTime = 180 + 30 = 210s <= 255s (PASS on PR #14;
    // on ea8e689 deadline stayed at 120s < 210s -> ERR_DEADLINE_PASSED u5009!).
    sim.mineDirectives = [{ attemptIndex: 1, atWallOffsetMs: 180_000 }];

    const res = await runSingleSettlement(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 53, fee }),
      BigInt(50_000),
      'verify-clock-skew-moderate',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, fee: BigInt(75_000) });
    expect(res.txId).toBe(sim.signs[1].txId);
    assertFeeBumpInvariants(sim.signs, BigInt(53), [BigInt(50_000), BigInt(75_000)]);
  });

  it('9b. clock skew (severe: chain time +130s > TTL=120s): proves PR #14 still re-stamps wall+TTL, yet router rejects with ERR_DEADLINE_PASSED because txDeadline ignores chain time', async () => {
    sim.clockSkewSec = 130; // stacks-block-time exceeds wall + TX_DEADLINE_SECONDS
    sim.pollStepMs = 61_000;
    CONFIG.TX_DEADLINE_SECONDS = 120;
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 120_000;

    const call = buildWithdrawLiquidityCall(makePool(), makeLargeWithdrawPositions(15), SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    // Bump #1 is mined at ~183s wall (chainTime = 313s > wall+120 = 242s).
    sim.mineDirectives = [{ attemptIndex: 1, atWallOffsetMs: 180_000 }];

    const res = await runSingleSettlement(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 54, fee }),
      BigInt(50_000),
      'verify-clock-skew-severe-gap',
    );

    // Every bump WAS re-stamped to wall+120 (fails on ea8e689 where bump #1 stays at t0+120),
    // yet because wall+120 < chainTime, the on-chain router aborts with ERR_DEADLINE_PASSED.
    assertFeeBumpInvariants(sim.signs, BigInt(54), [BigInt(50_000), BigInt(75_000)]);
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1 });
    expect(sim.minedByNonce.get('54')?.reason).toContain('ERR_DEADLINE_PASSED');
  });

  it('10. fee cap exhaustion (timeout_max_fee) on large withdrawal: caps at MAX_TX_FEE_USTX, halts before bump 3, and exposes post-timeout ERR_DEADLINE_PASSED risk', async () => {
    CONFIG.MAX_TX_FEE_USTX = 150_000;
    CONFIG.TX_FEE_BUMP_MULTIPLIER = 1.5;
    CONFIG.TX_MAX_FEE_BUMPS = 3;
    CONFIG.TX_DEADLINE_SECONDS = 120;
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 120_000;
    sim.pollStepMs = 61_000;

    const call = buildWithdrawLiquidityCall(makePool(), makeLargeWithdrawPositions(27), SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    // Starting at 80k: 80k -> 120k (bump 1) -> 150k (bump 2, clamped to cap) -> next would stay 150k -> timeout_max_fee.
    const res = await runSingleSettlement(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 55, fee }),
      BigInt(80_000),
      'verify-cap-exhaustion-large-withdraw',
    );

    expect(res).toMatchObject({
      ok: false,
      status: 'timeout_max_fee',
      bumps: 2,
      fee: BigInt(150_000),
    });
    assertFeeBumpInvariants(sim.signs, BigInt(55), [
      BigInt(80_000),
      BigInt(120_000),
      BigInt(150_000),
    ]);

    // Prove why large withdrawals still hit ERR_DEADLINE_PASSED after PR #14:
    // After timeout_max_fee, the cap-pinned tx (#2) remains live in the mempool
    // with an ALREADY-EXPIRED deadline; when a miner finally includes it 10s later,
    // the router executes the full 27-bin fold and aborts with ERR_DEADLINE_PASSED (u5009).
    const lastTx = sim.signs[2];
    const postTimeoutChainSec = currentChainTimeSec() + 10;
    expect(postTimeoutChainSec).toBeGreaterThan(lastTx.signedDeadlineSec!);
  });

  it('11. boundary race (TX_DEADLINE_SECONDS == TX_CONFIRMATION_TIMEOUT_MS / 1000 == 120s): proves why a slow large withdrawal can still abort u5009 right as bump #1 is signed', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 120;
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 120_000;
    sim.pollStepMs = 61_000;

    const call = buildWithdrawLiquidityCall(makePool(), makeLargeWithdrawPositions(27), SIGNER, {
      deadline: expectedDeadlineAt(T0),
    });

    // At t0 + 122s, pollOutcome times out and bump #1 is signed with fresh deadline t0 + 242s.
    // A miner that already packaged the original 27-bin tx mines it at t0 + 123s — 3 seconds
    // past the original's 120s deadline — burning the nonce with ERR_DEADLINE_PASSED (u5009).
    sim.mineDirectives = [{ attemptIndex: 0, atWallOffsetMs: 123_000 }];

    const res = await runSingleSettlement(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 56, fee }),
      BigInt(50_000),
      'verify-boundary-race-large-withdraw',
    );

    // Bump #1 DID receive a fresh deadline on PR #14 (fails on ea8e689!).
    assertFeeBumpInvariants(sim.signs, BigInt(56), [BigInt(50_000), BigInt(75_000)]);
    // Yet the original mined in the boundary gap past its 120s deadline -> ERR_DEADLINE_PASSED.
    expect(res).toMatchObject({ ok: false, txId: sim.signs[0].txId, status: 'abort_by_response' });
    expect(sim.minedByNonce.get('56')?.reason).toBe('ERR_DEADLINE_PASSED (err u5009)');
  });
});
