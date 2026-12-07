import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  LiquidityCall,
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
  prepareAddLiquidity,
  prepareShapedAddLiquidity,
  prepareWithdrawLiquidity,
} from '../src/liquidity';
import { buildSwapCall, prepareSwap } from '../src/swap';
import { ContractCall, SubmitResult, signAndBroadcast, submitWithConfirmation } from '../src/wallet';

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const TEST_KEY = '000000000000000000000000000000000000000000000000000000000000000101';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const NONCE = 7;
const BASE_FEE = BigInt(50_000);
const FEE_CAP = BigInt(150_000);

type TxStatus = 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';

interface SignedRecord {
  lib: 'v6' | 'v7';
  signWallMs: number;
  signChainSec: number;
  contractAddress: string;
  contractName: string;
  functionName: string;
  functionArgs: unknown[];
  deadline: bigint | null;
  nonce: bigint;
  fee: bigint;
  postConditions: unknown[];
  postConditionMode: unknown;
}

interface PendingTx {
  txid: string;
  nonce: bigint;
  fee: bigint;
  deadline: bigint | null;
  status: TxStatus;
  abortReason?: string;
}

interface SimConfig {
  pollStepMs: number;
  skewMs: number;
  includeAtWallMs: number | null;
  includeTargetAttempt: number | null;
  allowDualMempoolRace: boolean;
  failStatusUntilWallMs: number;
  onBeforeBroadcast: ((attemptIndex: number, tx: PendingTx) => void) | null;
}

const sim: SimConfig = {
  pollStepMs: 30_000,
  skewMs: 0,
  includeAtWallMs: null,
  includeTargetAttempt: null,
  allowDualMempoolRace: false,
  failStatusUntilWallMs: 0,
  onBeforeBroadcast: null,
};

const signs: SignedRecord[] = [];
const mempoolByTxId = new Map<string, PendingTx>();
const minedByNonce = new Map<string, PendingTx[]>();
const seenInSweep = new Set<string>();
let txSeq = 0;
let statusErrorsInjected = 0;
let largeBookBins = 60;

// Both v6 and v7 encode `(optional uint)` as `{ type, value: { value: bigint } }`,
// though their enum/string tags differ. Decode structurally so the suite compiles
// and executes directly against both ea8e689 and PR #14 without PR-only exports.
const extractOptionalUint = (arg: unknown): bigint | null => {
  if (!arg || typeof arg !== 'object') return null;
  const outer = arg as { type?: unknown; value?: unknown };
  if (outer.value === undefined || outer.value === null) return null;
  if (typeof outer.value !== 'object') return null;
  const inner = outer.value as { value?: unknown };
  if (inner.value === undefined || inner.value === null) return null;
  return BigInt(String(inner.value));
};

const chainTimeSec = (): number => Math.floor((Date.now() + sim.skewMs) / 1000);
const expectedDeadlineSec = (wallMs: number): bigint =>
  BigInt(Math.floor(wallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);

const advanceClock = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms);
};

const resetSim = (overrides: Partial<SimConfig> = {}): void => {
  sim.pollStepMs = 30_000;
  sim.skewMs = 0;
  sim.includeAtWallMs = null;
  sim.includeTargetAttempt = null;
  sim.allowDualMempoolRace = false;
  sim.failStatusUntilWallMs = 0;
  sim.onBeforeBroadcast = null;
  Object.assign(sim, overrides);
  signs.length = 0;
  mempoolByTxId.clear();
  minedByNonce.clear();
  seenInSweep.clear();
  txSeq = 0;
  statusErrorsInjected = 0;
};

const mineTx = (tx: PendingTx): void => {
  if (tx.status !== 'pending') return;
  const nonceKey = tx.nonce.toString();
  const alreadyMined = minedByNonce.get(nonceKey) ?? [];
  if (alreadyMined.length > 0) {
    tx.status = 'dropped_replace_by_fee';
    return;
  }
  const nowChain = BigInt(chainTimeSec());
  if (tx.deadline !== null && nowChain > tx.deadline) {
    tx.status = 'abort_by_response';
    tx.abortReason = 'ERR_DEADLINE_PASSED (u5009)';
  } else {
    tx.status = 'success';
  }
  alreadyMined.push(tx);
  minedByNonce.set(nonceKey, alreadyMined);
  for (const other of mempoolByTxId.values()) {
    if (other.txid !== tx.txid && other.nonce === tx.nonce && other.status === 'pending') {
      other.status = 'dropped_replace_by_fee';
    }
  }
};

const maybeMineScheduled = (): void => {
  if (sim.includeAtWallMs === null || Date.now() < sim.includeAtWallMs) return;
  const active = Array.from(mempoolByTxId.values()).filter((t) => t.status === 'pending');
  if (active.length === 0) return;
  if (sim.includeTargetAttempt !== null) {
    const targetTxId = `0x${sim.includeTargetAttempt.toString(16).padStart(64, '0')}`;
    const target = mempoolByTxId.get(targetTxId);
    if (!target || target.status !== 'pending') return;
    mineTx(target);
    return;
  }
  // Pick highest-fee pending tx at the current nonce, mirroring miner RBF selection.
  active.sort((a, b) => (a.fee > b.fee ? -1 : a.fee < b.fee ? 1 : 0));
  mineTx(active[0]);
};

const recordSign = (
  lib: 'v6' | 'v7',
  opts: {
    contractAddress: string;
    contractName: string;
    functionName: string;
    functionArgs: unknown[];
    nonce: number | bigint;
    fee: bigint;
    postConditions?: unknown[];
    postConditionMode?: unknown;
  },
): { __simTx: PendingTx } => {
  const signWallMs = Date.now();
  const signChainSec = chainTimeSec();
  const lastArg = opts.functionArgs[opts.functionArgs.length - 1];
  const deadline = extractOptionalUint(lastArg);
  const nonce = BigInt(opts.nonce);
  signs.push({
    lib,
    signWallMs,
    signChainSec,
    contractAddress: opts.contractAddress,
    contractName: opts.contractName,
    functionName: opts.functionName,
    functionArgs: [...opts.functionArgs],
    deadline,
    nonce,
    fee: opts.fee,
    postConditions: [...(opts.postConditions ?? [])],
    postConditionMode: opts.postConditionMode,
  });
  const txid = (++txSeq).toString(16).padStart(64, '0');
  return {
    __simTx: {
      txid,
      nonce,
      fee: opts.fee,
      deadline,
      status: 'pending',
    },
  };
};

const submitToMempool = (txWrap: unknown): { txid: string } | { error: string; reason: string } => {
  const tx = (txWrap as { __simTx: PendingTx }).__simTx;
  const attemptIndex = signs.length;
  if (sim.onBeforeBroadcast) sim.onBeforeBroadcast(attemptIndex, tx);

  const nonceKey = tx.nonce.toString();
  if ((minedByNonce.get(nonceKey) ?? []).length > 0) {
    return { error: 'transaction rejected', reason: 'ConflictingNonceInMempool' };
  }

  for (const existing of mempoolByTxId.values()) {
    if (existing.nonce === tx.nonce && existing.status === 'pending') {
      if (tx.fee <= existing.fee) {
        return { error: 'transaction rejected', reason: 'FeeTooLow' };
      }
      if (!sim.allowDualMempoolRace) {
        existing.status = 'dropped_replace_by_fee';
      }
    }
  }
  mempoolByTxId.set(`0x${tx.txid}`, tx);
  return { txid: tx.txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof actual.makeContractCall>[0]) =>
      recordSign('v7', {
        contractAddress: opts.contractAddress,
        contractName: opts.contractName,
        functionName: opts.functionName,
        functionArgs: opts.functionArgs as unknown[],
        nonce: opts.nonce ?? BigInt(0),
        fee: BigInt(opts.fee ?? 0),
        postConditions: opts.postConditions as unknown[],
        postConditionMode: opts.postConditionMode,
      }),
    broadcastTransaction: async (opts: { transaction: unknown }) => submitToMempool(opts.transaction),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof actual.makeContractCall>[0]) =>
      recordSign('v6', {
        contractAddress: opts.contractAddress,
        contractName: opts.contractName,
        functionName: opts.functionName,
        functionArgs: opts.functionArgs as unknown[],
        nonce: opts.nonce ?? 0,
        fee: BigInt(opts.fee ?? 0),
        postConditions: opts.postConditions as unknown[],
        postConditionMode: opts.postConditionMode,
      }),
    broadcastTransaction: async (tx: unknown) => submitToMempool(tx),
  };
});

const buildBinsPayload = (count: number) => {
  const half = Math.floor(count / 2);
  const bins = [];
  for (let i = 0; i < count; i++) {
    const signedId = i - half;
    bins.push({
      bin_id: signedId,
      reserve_x: signedId >= 0 ? '50000000' : '0',
      reserve_y: signedId <= 0 ? '5000000000' : '0',
      price: String(10_000_000_000 + signedId * 1_000_000),
      liquidity: '10000000000',
    });
  }
  return { success: true, pool_id: POOL, bins };
};

const buildUserBinsPayload = (count: number) => {
  const half = Math.floor(count / 2);
  const bins = [];
  for (let i = 0; i < count; i++) {
    const signedId = count === 1 ? 0 : i - half;
    const unsignedId = signedId + 500;
    bins.push({
      binIdUnsigned: unsignedId,
      binIdSigned: signedId,
      userShares: count === 1 ? '1000000' : '1000000000',
      binShares: '10000000000',
      reserveX: signedId >= 0 ? '50000000' : '0',
      reserveY: signedId <= 0 ? '5000000000' : '0',
    });
  }
  return { clean: true, complete: true, reservesComplete: true, tipLag: 0, bins };
};

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      if (url.includes('/quotes/v2/pools/')) {
        return {
          pool_id: POOL,
          token_x: CONFIG.BASE_TOKEN_CONTRACT,
          token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
          bin_step: 10,
          active_bin: 0,
          pool_status: 'active',
          active: true,
          quotable: true,
          x_protocol_fee: 5,
          x_provider_fee: 20,
          x_variable_fee: 0,
          y_protocol_fee: 5,
          y_provider_fee: 20,
          y_variable_fee: 0,
          pool_token: POOL,
          core_address: '',
        };
      }
      if (url.includes('/quotes/v2/bins/')) {
        return buildBinsPayload(largeBookBins);
      }
      if (url.includes('/current-bins')) {
        return buildUserBinsPayload(largeBookBins);
      }
      if (url.includes('/extended/v1/tx/')) {
        const txId = url.slice(url.lastIndexOf('/') + 1);
        // Advance the simulated clock once per poll sweep (when the first tx in txIds repeats).
        if (seenInSweep.has(txId)) {
          seenInSweep.clear();
          advanceClock(sim.pollStepMs);
        }
        seenInSweep.add(txId);
        maybeMineScheduled();

        if (Date.now() < sim.failStatusUntilWallMs) {
          statusErrorsInjected += 1;
          throw new Error(`503 Service Unavailable (${url})`);
        }
        const tx = mempoolByTxId.get(txId);
        return tx ? { tx_status: tx.status } : { tx_status: 'pending' };
      }
      throw new Error(`unexpected fetchJson url in test: ${url}`);
    },
  };
});

const savedConfig = { ...CONFIG };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  largeBookBins = 60;
  resetSim();
  Object.assign(CONFIG, {
    SIGNER_KEY: TEST_KEY,
    SIGNER_ADDRESS: SIGNER,
    BFF_API_BASE_URL: 'https://bff.test/api',
    BFF_API_VERSION: 'v2',
    BFF_MAX_TIP_LAG: 0,
    STACKS_NODE_URL: 'https://stacks.test',
    STACKS_CALL_MAX_RETRIES: 0,
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    TX_MAX_FEE_BUMPS: 3,
    MAX_TX_FEE_USTX: Number(FEE_CAP),
    LIQUIDITY_SLIPPAGE_BPS: 100,
    SWAP_SLIPPAGE_BPS: 100,
    ACTIVE_BIN_MAX_DEVIATION: 1,
    NFT_PC_BIN_ID_BUFFER: 0,
    MAX_POSITION_USTX: 0,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, savedConfig);
});

const assertSignatureInvariants = (
  preparedCall: ContractCall | LiquidityCall,
  expectedFees: bigint[],
  expectedNonce = BigInt(NONCE),
  maxFeeCap = FEE_CAP,
): void => {
  expect(signs).toHaveLength(expectedFees.length);
  const nonDeadlineArgs = preparedCall.functionArgs.slice(0, -1);
  for (let i = 0; i < signs.length; i++) {
    const s = signs[i];
    expect(s.deadline).toBe(expectedDeadlineSec(s.signWallMs));
    expect(s.nonce).toBe(expectedNonce);
    expect(s.fee).toBe(expectedFees[i]);
    expect(s.fee <= maxFeeCap).toBe(true);
    expect(s.functionArgs.slice(0, -1)).toEqual(nonDeadlineArgs);
    expect(s.postConditions).toEqual(preparedCall.postConditions);
    expect(s.postConditionMode).toBe(preparedCall.postConditionMode);
    if (i > 0 && s.signWallMs > signs[i - 1].signWallMs) {
      expect(s.deadline!).toBeGreaterThan(signs[i - 1].deadline!);
    }
  }
  expect(BigInt(CONFIG.MAX_TX_FEE_USTX)).toBe(maxFeeCap);
};

const assertZeroDuplicateOutcomes = (nonce = BigInt(NONCE)): void => {
  const mined = minedByNonce.get(nonce.toString()) ?? [];
  expect(mined.length).toBeLessThanOrEqual(1);
};

describe('original submit + 3 fee bumps with simulated clock', () => {
  it('re-stamps add-liquidity across original + 3 bumps and confirms on bump 3', async () => {
    sim.includeAtWallMs = T0 + 390_000;
    const prepared = await prepareAddLiquidity({
      poolId: POOL,
      signer: SIGNER,
      xAmount: BigInt(100_000),
      yAmount: BigInt(10_000_000),
    });

    const res: SubmitResult = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'add-liquidity',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(prepared.call, [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    assertZeroDuplicateOutcomes();
  });

  it('re-stamps shaped multi-bin add-liquidity across original + 3 bumps', async () => {
    sim.includeAtWallMs = T0 + 390_000;
    const prepared = await prepareShapedAddLiquidity({
      poolId: POOL,
      signer: SIGNER,
      offsets: [-2, -1, 0, 1, 2],
      weights: [1, 2, 4, 2, 1],
      baseAvailable: BigInt(500_000),
      quoteAvailable: BigInt(50_000_000),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'shaped-add',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(prepared.call, [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    assertZeroDuplicateOutcomes();
  });

  it('re-stamps swap (signAndBroadcast) across original + 3 bumps and honors configured TTL', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 90;
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 90_000;
    sim.pollStepMs = 22_500;
    sim.includeAtWallMs = T0 + 292_500;

    const prepared = await prepareSwap({
      poolId: POOL,
      signer: SIGNER,
      sell: 'base',
      amountIn: BigInt(250_000),
      maxSteps: 5,
    });

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(prepared.call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'swap-x-for-y',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(prepared.call, [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    assertZeroDuplicateOutcomes();
  });

  it('re-stamps reverse swap (y-for-x) across original + 3 bumps', async () => {
    sim.includeAtWallMs = T0 + 390_000;
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(5_000_000),
        minReceived: BigInt(48_000),
        xForY: false,
        maxSteps: 8,
        deadline: Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS,
      },
      SIGNER,
    );

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'swap-y-for-x',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(call, [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    assertZeroDuplicateOutcomes();
  });

  it('re-stamps a small 1-bin withdrawal across original + 3 bumps', async () => {
    largeBookBins = 1;
    sim.includeAtWallMs = T0 + 390_000;
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL,
      signer: SIGNER,
      percentage: 100,
    });

    expect(prepared.call.postConditions).toHaveLength(4);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'small-withdraw',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(prepared.call, [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    assertZeroDuplicateOutcomes();
  });

  it('re-stamps a large 60-bin withdrawal across original + 3 bumps without stale-deadline recurrence', async () => {
    largeBookBins = 60;
    sim.includeAtWallMs = T0 + 390_000;
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL,
      signer: SIGNER,
      percentage: 100,
    });

    // 1 LP burn + 2 token inflows + 60 bin NFT maybe-sent PCs = 63 PCs (same flat fee path!).
    expect(prepared.call.postConditions).toHaveLength(63);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'large-withdraw',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(prepared.call, [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    assertZeroDuplicateOutcomes();
  });
});

describe('race conditions, status outages, clock skew, and cap exhaustion', () => {
  it('handles original confirming while bump 1 is in flight (nonce-conflict recheck, zero duplicate outcomes)', async () => {
    const origTxId = `0x${'1'.padStart(64, '0')}`;
    sim.skewMs = -5_000; // chain at T0+115s when wall hits T0+120s so orig is still within deadline
    sim.onBeforeBroadcast = (attemptIndex) => {
      if (attemptIndex === 2) {
        const orig = mempoolByTxId.get(origTxId);
        if (orig) mineTx(orig);
      }
    };

    const call = buildAddLiquidityCall(
      poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT),
      [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
      SIGNER,
      { activeBinTolerance: { maxDeviation: 1, expectedSignedBinId: 0 }, deadline: Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS },
    );

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'in-flight-orig-confirm',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(origTxId);
    assertSignatureInvariants(call, [BigInt(50_000), BigInt(75_000)]);
    assertZeroDuplicateOutcomes();
  });

  it('handles original confirming in same block after bump 1 enters mempool (superseded bump dropped)', async () => {
    const origTxId = `0x${'1'.padStart(64, '0')}`;
    sim.skewMs = -35_000;
    sim.allowDualMempoolRace = true;
    sim.includeAtWallMs = T0 + 150_000;
    sim.includeTargetAttempt = 1; // mine original (tx 1) while bump 1 (tx 2) is also in txIds

    const call = buildWithdrawLiquidityCall(
      poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT),
      [{ binId: 500, amount: BigInt(1000), minX: BigInt(10), minY: BigInt(10) }],
      SIGNER,
      { deadline: Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS },
    );

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'mempool-orig-wins',
    );

    expect(res).toMatchObject({ ok: true, txId: origTxId, status: 'success', bumps: 1 });
    expect(mempoolByTxId.get(`0x${'2'.padStart(64, '0')}`)?.status).toBe('dropped_replace_by_fee');
    assertSignatureInvariants(call, [BigInt(50_000), BigInt(75_000)]);
    assertZeroDuplicateOutcomes();
  });

  it('survives status lookup failures during early polls and confirms on bump 3', async () => {
    sim.failStatusUntilWallMs = T0 + 180_000;
    sim.includeAtWallMs = T0 + 390_000;

    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL,
      signer: SIGNER,
      percentage: 100,
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'status-outage-recovery',
    );

    expect(statusErrorsInjected).toBeGreaterThan(0);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(prepared.call, [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    assertZeroDuplicateOutcomes();
  });

  it('handles positive clock skew (chain time ahead of wall clock by 45s) on bump 1', async () => {
    sim.skewMs = 45_000; // chainSec = wallSec + 45
    sim.includeAtWallMs = T0 + 150_000; // chainSec = T0 + 195s (> orig 120s, <= bump1 240s)

    const prepared = await prepareSwap({
      poolId: POOL,
      signer: SIGNER,
      sell: 'base',
      amountIn: BigInt(100_000),
      maxSteps: 4,
    });

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(prepared.call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'positive-skew',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, fee: BigInt(75_000) });
    assertSignatureInvariants(prepared.call, [BigInt(50_000), BigInt(75_000)]);
    assertZeroDuplicateOutcomes();
  });

  it('handles negative clock skew (chain time behind wall clock by 45s) on bump 2', async () => {
    sim.skewMs = -45_000; // chainSec = wallSec - 45
    sim.includeAtWallMs = T0 + 270_000; // chainSec = T0 + 225s (> orig 120s, <= bump2 360s)

    const prepared = await prepareAddLiquidity({
      poolId: POOL,
      signer: SIGNER,
      xAmount: BigInt(100_000),
      yAmount: BigInt(10_000_000),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'negative-skew',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2, fee: BigInt(112_500) });
    assertSignatureInvariants(prepared.call, [BigInt(50_000), BigInt(75_000), BigInt(112_500)]);
    assertZeroDuplicateOutcomes();
  });

  it('exhausts TX_MAX_FEE_BUMPS cleanly with status timeout and zero duplicate outcomes', async () => {
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL,
      signer: SIGNER,
      percentage: 100,
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'bump-cap-exhaustion',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(prepared.call, [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    assertZeroDuplicateOutcomes();
  });

  it('exhausts MAX_TX_FEE_USTX early with status timeout_max_fee and never breaches fee cap', async () => {
    CONFIG.TX_MAX_FEE_BUMPS = 5;
    const prepared = await prepareSwap({
      poolId: POOL,
      signer: SIGNER,
      sell: 'base',
      amountIn: BigInt(100_000),
      maxSteps: 4,
    });

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(prepared.call, { address: SIGNER, nonce: NONCE, fee }),
      BigInt(100_000),
      'fee-cap-exhaustion',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(150_000) });
    assertSignatureInvariants(prepared.call, [BigInt(100_000), BigInt(150_000)]);
    assertZeroDuplicateOutcomes();
  });
});
