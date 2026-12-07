import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  LiquidityCall,
  broadcastLiquidity,
  poolRef,
  prepareAddLiquidity,
  prepareShapedAddLiquidity,
  prepareWithdrawLiquidity,
} from '../src/liquidity';
import { prepareSwap } from '../src/swap';
import { ContractCall, signAndBroadcast, submitWithConfirmation } from '../src/wallet';

interface RecordedSignature {
  seq: number;
  stackVersion: 'v6' | 'v7';
  signedAtWallMs: number;
  signedAtChainSec: number;
  contract: string;
  functionName: string;
  functionArgs: unknown[];
  nonDeadlineArgs: unknown[];
  deadlineSec: number;
  nonce: number;
  fee: bigint;
  postConditions: unknown[];
  postConditionMode: unknown;
}

interface SimTxRecord {
  txId: string;
  sig: RecordedSignature;
  status: string;
}

const POOL_ID = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const X_TOKEN = 'SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token';
const Y_TOKEN = 'SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx';
const T0_MS = Date.UTC(2026, 10, 19, 12, 0, 0);

const savedConfig = { ...CONFIG };
const originalFetch = globalThis.fetch;

const extractDeadlineSec = (arg: unknown): number => {
  const some = arg as { value?: { value?: bigint | number | string } };
  const raw = some?.value?.value;
  if (raw === undefined || raw === null) {
    throw new Error(`expected (some (uint deadline)) at trailing argument, got ${JSON.stringify(arg)}`);
  }
  return Number(raw);
};

// Deterministic simulated chain + mempool + independent wall/chain clocks.
// All signing, broadcasting, BFF reads, and Hiro tx-status polls stay 100% local.
const sim = {
  chainSkewMs: 0,
  pollStepMs: 61_000,
  txSeq: 0,
  signatures: [] as RecordedSignature[],
  txById: new Map<string, SimTxRecord>(),
  txIdsByNonce: new Map<number, string[]>(),
  minedTxByNonce: new Map<number, string>(),
  terminalOutcomesByNonce: new Map<number, string[]>(),
  ownedBinCount: 1,
  pollCount: 0,
  onStatusPoll: null as ((txId: string, pollIndex: number) => { tx_status?: string } | null) | null,
  onBeforeBroadcast: null as ((sig: RecordedSignature, attemptIndex: number) => void) | null,

  reset(ownedBins = 1): void {
    this.chainSkewMs = 0;
    this.pollStepMs = 61_000;
    this.txSeq = 0;
    this.signatures.length = 0;
    this.txById.clear();
    this.txIdsByNonce.clear();
    this.minedTxByNonce.clear();
    this.terminalOutcomesByNonce.clear();
    this.ownedBinCount = ownedBins;
    this.pollCount = 0;
    this.onStatusPoll = null;
    this.onBeforeBroadcast = null;
  },

  chainNowSec(): number {
    return Math.floor((Date.now() + this.chainSkewMs) / 1000);
  },

  recordSign(
    stackVersion: 'v6' | 'v7',
    opts: {
      contractAddress: string;
      contractName: string;
      functionName: string;
      functionArgs: unknown[];
      nonce: bigint | number;
      fee: bigint | number;
      postConditions: unknown[];
      postConditionMode: unknown;
    },
  ): RecordedSignature {
    const args = [...opts.functionArgs];
    const deadlineSec = extractDeadlineSec(args[args.length - 1]);
    const rec: RecordedSignature = {
      seq: this.signatures.length,
      stackVersion,
      signedAtWallMs: Date.now(),
      signedAtChainSec: this.chainNowSec(),
      contract: `${opts.contractAddress}.${opts.contractName}`,
      functionName: opts.functionName,
      functionArgs: args,
      nonDeadlineArgs: args.slice(0, -1),
      deadlineSec,
      nonce: Number(opts.nonce),
      fee: BigInt(opts.fee),
      postConditions: [...opts.postConditions],
      postConditionMode: opts.postConditionMode,
    };
    this.signatures.push(rec);
    return rec;
  },

  broadcast(sig: RecordedSignature): { txid: string } {
    if (this.onBeforeBroadcast) {
      this.onBeforeBroadcast(sig, sig.seq);
    }
    // A Stacks node rejects a replacement at a nonce that has already confirmed.
    if (this.minedTxByNonce.has(sig.nonce)) {
      throw new Error('broadcast failed: ConflictingNonceInMempool');
    }
    const rawId = (++this.txSeq).toString(16).padStart(64, '0');
    const txId = `0x${rawId}`;
    this.txById.set(txId, { txId, sig, status: 'pending' });
    const list = this.txIdsByNonce.get(sig.nonce) ?? [];
    list.push(txId);
    this.txIdsByNonce.set(sig.nonce, list);
    return { txid: rawId };
  },

  // Mines one candidate tx at its nonce and applies the exact Clarity router
  // deadline assertion: `(asserts! (<= stacks-block-time deadline) ERR_DEADLINE_PASSED)`.
  // Any sibling RBF candidates at the same nonce transition to `dropped_replace_by_fee`.
  mineTx(txId: string, blockTimeSec = this.chainNowSec()): string {
    const rec = this.txById.get(txId);
    if (!rec) throw new Error(`unknown simulated tx ${txId}`);
    const existingWinner = this.minedTxByNonce.get(rec.sig.nonce);
    if (existingWinner && existingWinner !== txId) {
      throw new Error(`duplicate mining at nonce ${rec.sig.nonce}: ${existingWinner} vs ${txId}`);
    }
    if (existingWinner === txId) return rec.status;

    const isSwap = rec.sig.functionName.startsWith('swap-');
    const expiredErr = isSwap ? 'abort_by_response_u2012' : 'abort_by_response_u5009';
    const terminalStatus = blockTimeSec <= rec.sig.deadlineSec ? 'success' : expiredErr;
    rec.status = terminalStatus;
    this.minedTxByNonce.set(rec.sig.nonce, txId);

    const outcomes = this.terminalOutcomesByNonce.get(rec.sig.nonce) ?? [];
    outcomes.push(`${txId}:${terminalStatus}`);
    this.terminalOutcomesByNonce.set(rec.sig.nonce, outcomes);

    const siblings = this.txIdsByNonce.get(rec.sig.nonce) ?? [];
    for (const otherId of siblings) {
      if (otherId !== txId) {
        const other = this.txById.get(otherId);
        if (other && other.status === 'pending') {
          other.status = 'dropped_replace_by_fee';
        }
      }
    }
    return terminalStatus;
  },
};

const buildMockBins = () => {
  const bins = [];
  for (let signed = -30; signed <= 30; signed++) {
    const price = Math.round(50_000_000_000 * Math.pow(1.001, signed));
    bins.push({
      bin_id: signed,
      price: String(price),
      reserve_x: signed >= 0 ? '250000000' : '0',
      reserve_y: signed <= 0 ? '125000000000' : '0',
      liquidity: '5000000000000',
    });
  }
  return bins;
};

const buildMockCurrentBins = (count: number) => {
  const half = Math.floor(count / 2);
  const bins = [];
  for (let i = 0; i < count; i++) {
    const signed = i - half;
    bins.push({
      binIdUnsigned: 500 + signed,
      binIdSigned: signed,
      userShares: String(BigInt('1000000000000') + BigInt(i) * BigInt('10000000000')),
      binShares: '5000000000000',
      reserveX: signed >= 0 ? '250000000' : '0',
      reserveY: signed <= 0 ? '125000000000' : '0',
    });
  }
  return {
    bins,
    clean: true,
    complete: true,
    reservesComplete: true,
    tipLag: 0,
    overallUserShares: String(count),
  };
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
      fee: bigint | number;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => ({ __simSig: sim.recordSign('v7', opts) }),
    broadcastTransaction: async (arg: { transaction: { __simSig: RecordedSignature } }) =>
      sim.broadcast(arg.transaction.__simSig),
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
    }) => ({ __simSig: sim.recordSign('v6', opts) }),
    broadcastTransaction: async (tx: { __simSig: RecordedSignature }) => sim.broadcast(tx.__simSig),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    getBinTotalSupply: async () => BigInt('5000000000000'),
    fetchJson: async (url: string) => {
      if (url.includes('/quotes/v2/pools/')) {
        return {
          pool_id: POOL_ID,
          pool_token: '',
          core_address: '',
          token_x: X_TOKEN,
          token_y: Y_TOKEN,
          bin_step: 10,
          active_bin: 0,
          pool_status: 'active',
          active: true,
          quotable: true,
          x_protocol_fee: 2,
          x_provider_fee: 8,
          x_variable_fee: 0,
          y_protocol_fee: 2,
          y_provider_fee: 8,
          y_variable_fee: 0,
        };
      }
      if (url.includes('/quotes/v2/bins/')) {
        return {
          success: true,
          pool_id: POOL_ID,
          bins: buildMockBins(),
        };
      }
      if (url.includes('/current-bins')) {
        return buildMockCurrentBins(sim.ownedBinCount);
      }
      if (url.includes('/extended/v1/tx/')) {
        const txId = `0x${url.split('/extended/v1/tx/')[1].replace(/^0x/, '')}`;
        const pollIdx = ++sim.pollCount;
        const rec = sim.txById.get(txId);
        // Advance the simulated clock once per pollOutcome() outer-loop pass
        // (when polling the first candidate txId for this nonce), matching sleep().
        const firstForNonce = rec ? (sim.txIdsByNonce.get(rec.sig.nonce) ?? [])[0] : undefined;
        if (!firstForNonce || firstForNonce === txId) {
          vi.setSystemTime(Date.now() + sim.pollStepMs);
        }
        if (sim.onStatusPoll) {
          const custom = sim.onStatusPoll(txId, pollIdx);
          if (custom !== null) return custom;
        }
        return { tx_status: rec ? rec.status : 'pending' };
      }
      throw new Error(`unexpected fetchJson url in offline test: ${url}`);
    },
  };
});

const expectedDeadlineAt = (wallTimeMs: number): number =>
  Math.floor(wallTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const assertCallInvariantsAcrossBumps = (
  sigs: RecordedSignature[],
  expectedCount: number,
  expectedNonce: number,
  expectedFees: bigint[],
): void => {
  expect(sigs).toHaveLength(expectedCount);
  expect(sigs.map((s) => s.fee)).toEqual(expectedFees);

  const first = sigs[0];
  const feeCap = BigInt(CONFIG.MAX_TX_FEE_USTX);

  // Confirm RBF bumps occurred strictly after prepare time (and past first.deadlineSec
  // whenever the confirmation window is at least the deadline TTL, or by bump #3 for 300s TTL).
  if (sigs.length > 1) {
    expect(sigs[1].signedAtWallMs).toBeGreaterThan(first.signedAtWallMs);
    if (CONFIG.TX_CONFIRMATION_TIMEOUT_MS >= CONFIG.TX_DEADLINE_SECONDS * 1000) {
      expect(Math.floor(sigs[1].signedAtWallMs / 1000)).toBeGreaterThan(first.deadlineSec);
    } else if (sigs.length >= 4) {
      expect(Math.floor(sigs[sigs.length - 1].signedAtWallMs / 1000)).toBeGreaterThan(first.deadlineSec);
    }
  }

  for (const s of sigs) {
    // 1. Fresh deadline = floor(signTime / 1000) + configured TX_DEADLINE_SECONDS.
    const wantDeadline = expectedDeadlineAt(s.signedAtWallMs);
    expect(s.deadlineSec).toBe(wantDeadline);
    if (s.stackVersion === 'v7') {
      expect(s.functionArgs[s.functionArgs.length - 1]).toEqual(v7.someCV(v7.uintCV(wantDeadline)));
    } else {
      expect(s.functionArgs[s.functionArgs.length - 1]).toEqual(v6.someCV(v6.uintCV(wantDeadline)));
    }

    // 2. Nonce, contract, entrypoint, amounts, slippage bounds, post-conditions,
    //    post-condition mode, and fee cap must NEVER mutate across bumps.
    expect(s.nonce).toBe(expectedNonce);
    expect(s.contract).toBe(first.contract);
    expect(s.functionName).toBe(first.functionName);
    expect(s.nonDeadlineArgs).toEqual(first.nonDeadlineArgs);
    expect(s.postConditions).toEqual(first.postConditions);
    expect(s.postConditionMode).toBe(first.postConditionMode);
    expect(s.fee <= feeCap).toBe(true);
  }
};

const assertZeroDuplicateTerminalOutcomes = (nonce: number, maxOutcomes = 1): void => {
  const outcomes = sim.terminalOutcomesByNonce.get(nonce) ?? [];
  expect(outcomes.length).toBeLessThanOrEqual(maxOutcomes);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0_MS);
  sim.reset(1);
  // Hard offline guard: fail immediately if any code path touches real HTTP.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    throw new Error(`network access prohibited in simulated-clock suite: ${String(input)}`);
  }) as typeof fetch;

  Object.assign(CONFIG, {
    EXECUTION_MODE: 'dry_run',
    BFF_API_VERSION: 'v2',
    POOL_ID,
    SIGNER_ADDRESS: SIGNER,
    SIGNER_KEY: 'offline-mocked-signer',
    BASE_TOKEN_CONTRACT: X_TOKEN,
    QUOTE_TOKEN_CONTRACT: Y_TOKEN,
    BASE_ASSET_NAME: 'sbtc-token',
    QUOTE_ASSET_NAME: 'usdcx-token',
    BASE_DECIMALS: 8,
    QUOTE_DECIMALS: 6,
    LIQUIDITY_SLIPPAGE_BPS: 100,
    SWAP_SLIPPAGE_BPS: 100,
    ACTIVE_BIN_MAX_DEVIATION: 2,
    LIQUIDITY_POST_CONDITION_MODE: 'deny',
    SWAP_POST_CONDITION_MODE: 'deny',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MIN_TX_FEE_USTX: 50_000,
    DEFAULT_TX_FEE_USTX: 50_000,
    MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = originalFetch;
  Object.assign(CONFIG, savedConfig);
});

describe('PR #14 fee-bump deadline verification across all four router paths (original + 3 RBF bumps)', () => {
  const LADDER_FEES = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)];

  it('re-stamps add-liquidity (single-bin v7) across original + 3 bumps and mines bump #3 cleanly', async () => {
    const prepared = await prepareAddLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      xAmount: BigInt(2_500_000),
      yAmount: BigInt(1_250_000_000),
    });

    // Mine the 3rd fee-bump replacement on its first status poll (within its 120s TTL).
    sim.onStatusPoll = (txId) => {
      const fourthTxId = (sim.txIdsByNonce.get(11) ?? [])[3];
      if (fourthTxId && txId === fourthTxId) {
        sim.mineTx(fourthTxId);
      }
      return null;
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'verify_add_single',
    );
    const sigCountAtReturn = sim.signatures.length;

    assertCallInvariantsAcrossBumps(sim.signatures, 4, 11, LADDER_FEES);
    expect(res).toEqual({
      ok: true,
      txId: (sim.txIdsByNonce.get(11) ?? [])[3],
      status: 'success',
      fee: BigInt(150_000),
      bumps: 3,
    });
    assertZeroDuplicateTerminalOutcomes(11, 1);
    expect(sim.signatures.length).toBe(sigCountAtReturn);
  });

  it('re-stamps shaped multi-bin add-liquidity (13-bin curve v7) across original + 3 bumps without mutating curve legs', async () => {
    const offsets = [-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6];
    const weights = offsets.map((o) => Math.pow(0.6, Math.abs(o)));
    const prepared = await prepareShapedAddLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      offsets,
      weights,
      baseAvailable: BigInt(10_000_000),
      quoteAvailable: BigInt(5_000_000_000),
    });

    sim.onStatusPoll = (txId) => {
      const fourthTxId = (sim.txIdsByNonce.get(12) ?? [])[3];
      if (fourthTxId && txId === fourthTxId) {
        sim.mineTx(fourthTxId);
      }
      return null;
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 12, fee }),
      BigInt(50_000),
      'verify_add_shaped',
    );

    expect(prepared.call.postConditions.length).toBe(15); // 2 FT outflow + 13 NFT maybe-sent
    assertCallInvariantsAcrossBumps(sim.signatures, 4, 12, LADDER_FEES);
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(3);
    assertZeroDuplicateTerminalOutcomes(12, 1);
  });

  it('re-stamps swap (v6 x-for-y and y-for-x) across original + 3 bumps without mutating minReceived or post-conditions', async () => {
    for (const [idx, sellSide] of (['base', 'quote'] as const).entries()) {
      sim.reset(1);
      vi.setSystemTime(T0_MS);
      const nonce = 20 + idx;

      const prepared = await prepareSwap({
        poolId: POOL_ID,
        signer: SIGNER,
        sell: sellSide,
        amountIn: sellSide === 'base' ? BigInt(1_000_000) : BigInt(500_000_000),
        maxSteps: 8,
      });

      sim.onStatusPoll = (txId) => {
        const fourthTxId = (sim.txIdsByNonce.get(nonce) ?? [])[3];
        if (fourthTxId && txId === fourthTxId) {
          sim.mineTx(fourthTxId);
        }
        return null;
      };

      const res = await submitWithConfirmation(
        (fee) => signAndBroadcast(prepared.call, { address: SIGNER, nonce, fee }),
        BigInt(50_000),
        `verify_swap_${sellSide}`,
      );

      expect(prepared.call.functionName).toBe(
        sellSide === 'base' ? 'swap-x-for-y-simple-range-multi' : 'swap-y-for-x-simple-range-multi',
      );
      expect(prepared.call.postConditions).toHaveLength(2);
      assertCallInvariantsAcrossBumps(sim.signatures, 4, nonce, LADDER_FEES);
      expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
      assertZeroDuplicateTerminalOutcomes(nonce, 1);
    }
  });

  it('re-stamps a small 1-bin withdrawal across original + 3 bumps with immutable DLP burn and inflow floors', async () => {
    sim.reset(1);
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });

    sim.onStatusPoll = (txId) => {
      const fourthTxId = (sim.txIdsByNonce.get(31) ?? [])[3];
      if (fourthTxId && txId === fourthTxId) {
        sim.mineTx(fourthTxId);
      }
      return null;
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 31, fee }),
      BigInt(50_000),
      'verify_withdraw_small_1bin',
    );

    expect(prepared.call.postConditions).toHaveLength(4); // 1 DLP burn + 2 inflows + 1 NFT maybe-sent
    assertCallInvariantsAcrossBumps(sim.signatures, 4, 31, LADDER_FEES);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertZeroDuplicateTerminalOutcomes(31, 1);
  });

  it('re-stamps a large 37-bin withdrawal across original + 3 bumps identically, while exposing the post-timeout u5009 window when TTL == timeout', async () => {
    // Part A: Large 37-bin curve withdrawal (full STX max-vol width: +-18 bins + active bin,
    // 40 post-conditions) confirming within bump #3's 120s window succeeds cleanly.
    sim.reset(37);
    const largePrepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });

    sim.onStatusPoll = (txId) => {
      const fourthTxId = (sim.txIdsByNonce.get(37) ?? [])[3];
      if (fourthTxId && txId === fourthTxId) {
        sim.mineTx(fourthTxId);
      }
      return null;
    };

    const okRes = await submitWithConfirmation(
      (fee) => broadcastLiquidity(largePrepared.call, { address: SIGNER, nonce: 37, fee }),
      BigInt(50_000),
      'verify_withdraw_large_37bin',
    );

    expect(largePrepared.call.postConditions).toHaveLength(40); // 1 DLP burn + 2 inflows + 37 NFT PCs
    assertCallInvariantsAcrossBumps(sim.signatures, 4, 37, LADDER_FEES);
    expect(okRes).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertZeroDuplicateTerminalOutcomes(37, 1);

    // Part B: Why reliability notes report u5009 recurring on larger withdrawals after PR #14.
    // A 37-bin call carries 10x the post-conditions (12,759 serialized bytes vs 951 bytes for 1 bin),
    // paying 11.76 uSTX/B at the 0.15 STX cap vs 157.73 uSTX/B for 1 bin. When low fee-rate leaves
    // bump #3 unmined through its 120s confirmation timeout, TX_DEADLINE_SECONDS (120s) ==
    // TX_CONFIRMATION_TIMEOUT_MS (120s) gives zero slack: mining 1 block after poll timeout still aborts u5009.
    sim.reset(37);
    vi.setSystemTime(T0_MS);
    const slowPrepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });
    const slowRes = await submitWithConfirmation(
      (fee) => broadcastLiquidity(slowPrepared.call, { address: SIGNER, nonce: 38, fee }),
      BigInt(50_000),
      'verify_withdraw_large_post_timeout',
    );
    expect(slowRes).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertCallInvariantsAcrossBumps(sim.signatures, 4, 38, LADDER_FEES);

    const lastReplacementId = (sim.txIdsByNonce.get(38) ?? [])[3];
    const lastSig = sim.signatures[3];
    // At submitWithConfirmation exit, Date.now() has already passed bump #3's signed deadline!
    expect(sim.chainNowSec()).toBeGreaterThan(lastSig.deadlineSec);
    expect(sim.mineTx(lastReplacementId)).toBe('abort_by_response_u5009');
    assertZeroDuplicateTerminalOutcomes(38, 1);
  });

  it('honors custom configured TX_DEADLINE_SECONDS (45s and 300s) on every signature across all 3 bumps', async () => {
    for (const [idx, customTtl] of ([45, 300] as const).entries()) {
      sim.reset(3);
      vi.setSystemTime(T0_MS);
      CONFIG.TX_DEADLINE_SECONDS = customTtl;
      const nonce = 40 + idx;

      const prepared = await prepareWithdrawLiquidity({
        poolId: POOL_ID,
        signer: SIGNER,
        percentage: 100,
      });

      const res = await submitWithConfirmation(
        (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce, fee }),
        BigInt(50_000),
        `verify_ttl_${customTtl}`,
      );

      expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
      assertCallInvariantsAcrossBumps(sim.signatures, 4, nonce, LADDER_FEES);
      for (const s of sim.signatures) {
        expect(s.deadlineSec - Math.floor(s.signedAtWallMs / 1000)).toBe(customTtl);
      }

      // With TTL = 300s > 120s confirmation timeout, bump #3 still has slack left when polling stops
      // and mines cleanly as `success` in the next block instead of `abort_by_response_u5009`.
      if (customTtl === 300) {
        const lastId = (sim.txIdsByNonce.get(nonce) ?? [])[3];
        expect(sim.mineTx(lastId)).toBe('success');
      }
      assertZeroDuplicateTerminalOutcomes(nonce, 1);
    }
  });
});

describe('PR #14 edge cases: races, lookup failures, clock skew, and fee-cap exhaustion (zero duplicate outcomes)', () => {
  it('resolves cleanly when the original tx confirms while bump #1 is in flight, with a live deadline on the replacement', async () => {
    const pool = poolRef(POOL_ID, X_TOKEN, Y_TOKEN);
    const prepared = await prepareAddLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      xAmount: BigInt(1_000_000),
      yAmount: BigInt(500_000_000),
    });
    expect(pool.poolContract).toBe(POOL_ID);

    // After bump #1 is broadcast (2 candidates in txIds), original tx0 confirms on-chain.
    sim.onStatusPoll = () => {
      const ids = sim.txIdsByNonce.get(51) ?? [];
      if (ids.length === 2 && !sim.minedTxByNonce.has(51)) {
        sim.mineTx(ids[0], sim.signatures[0].signedAtChainSec + 90);
      }
      return null;
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call as LiquidityCall, { address: SIGNER, nonce: 51, fee }),
      BigInt(50_000),
      'race_inflight_confirm',
    );
    const sigCountAtReturn = sim.signatures.length;
    const ids = sim.txIdsByNonce.get(51) ?? [];

    // Both original and in-flight bump #1 must carry fresh deadlines at their respective sign times.
    assertCallInvariantsAcrossBumps(sim.signatures, 2, 51, [BigInt(50_000), BigInt(75_000)]);
    expect(res.ok).toBe(true);
    expect(res.txId).toBe(ids[0]);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    expect(sim.txById.get(ids[1])?.status).toBe('dropped_replace_by_fee');
    assertZeroDuplicateTerminalOutcomes(51, 1);
    expect(sim.signatures.length).toBe(sigCountAtReturn);
  });

  it('recovers original confirmation via recheck when bump #1 resubmit rejects with ConflictingNonceInMempool', async () => {
    const prepared = await prepareSwap({
      poolId: POOL_ID,
      signer: SIGNER,
      sell: 'base',
      amountIn: BigInt(500_000),
    });

    // Original confirms in the narrow gap after window 0 expires, right as bump #1 is signed & broadcast.
    sim.onBeforeBroadcast = (_sig, attemptIndex) => {
      if (attemptIndex === 1) {
        const origId = (sim.txIdsByNonce.get(52) ?? [])[0];
        sim.mineTx(origId, sim.signatures[0].signedAtChainSec + 115);
      }
    };

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(prepared.call as ContractCall, { address: SIGNER, nonce: 52, fee }),
      BigInt(50_000),
      'race_gap_confirm',
    );

    assertCallInvariantsAcrossBumps(sim.signatures, 2, 52, [BigInt(50_000), BigInt(75_000)]);
    expect(res.ok).toBe(true);
    expect(res.txId).toBe((sim.txIdsByNonce.get(52) ?? [])[0]);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    assertZeroDuplicateTerminalOutcomes(52, 1);
  });

  it('survives transient status-lookup HTTP/RPC failures across early windows and confirms bump #2 once RPC recovers', async () => {
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });

    // Simulate transient 503 RPC errors during the first 5 status lookups, then mine bump #2.
    sim.onStatusPoll = (_txId, pollIdx) => {
      if (pollIdx <= 5) {
        throw new Error('503 Service Unavailable (simulated Hiro status outage)');
      }
      const ids = sim.txIdsByNonce.get(61) ?? [];
      if (ids.length === 3 && !sim.minedTxByNonce.has(61)) {
        sim.mineTx(ids[2]);
      }
      return null;
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 61, fee }),
      BigInt(50_000),
      'transient_status_failure',
    );

    assertCallInvariantsAcrossBumps(sim.signatures, 3, 61, [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
    ]);
    expect(res).toEqual({
      ok: true,
      txId: (sim.txIdsByNonce.get(61) ?? [])[2],
      status: 'success',
      fee: BigInt(112_500),
      bumps: 2,
    });
    assertZeroDuplicateTerminalOutcomes(61, 1);
  });

  it('handles persistent status-lookup outage across original + all 3 bumps without crashing or duplicating outcomes', async () => {
    const prepared = await prepareSwap({
      poolId: POOL_ID,
      signer: SIGNER,
      sell: 'quote',
      amountIn: BigInt(250_000_000),
    });

    sim.onStatusPoll = () => {
      throw new Error('502 Bad Gateway (persistent tx-status outage)');
    };

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(prepared.call, { address: SIGNER, nonce: 62, fee }),
      BigInt(50_000),
      'persistent_status_outage',
    );

    assertCallInvariantsAcrossBumps(sim.signatures, 4, 62, [
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    expect(res).toMatchObject({
      ok: false,
      txId: (sim.txIdsByNonce.get(62) ?? [])[3],
      status: 'timeout',
      fee: BigInt(150_000),
      bumps: 3,
    });
    assertZeroDuplicateTerminalOutcomes(62, 0);
  });

  it('handles wall-vs-chain clock skew (+45s chain lead, -60s chain lag, and +150s > TTL skew boundary)', async () => {
    // Subcase A & B: Moderate positive chain lead (+45s < 120s TTL) and negative lag (-60s)
    // both succeed when bump #2 mines because re-stamped wall+120s >= chainTimeSec.
    for (const [idx, skewMs] of ([45_000, -60_000] as const).entries()) {
      sim.reset(5);
      vi.setSystemTime(T0_MS);
      sim.chainSkewMs = skewMs;
      const nonce = 70 + idx;

      const prepared = await prepareWithdrawLiquidity({
        poolId: POOL_ID,
        signer: SIGNER,
        percentage: 100,
      });

      sim.onStatusPoll = () => {
        const ids = sim.txIdsByNonce.get(nonce) ?? [];
        if (ids.length === 3 && !sim.minedTxByNonce.has(nonce)) {
          // Mine immediately after bump #2 is signed (pollStep advanced 61s -> chain is sign+61s+skew).
          // Use blockTimeSec = signChainSec + 10s (10s block inclusion latency).
          sim.mineTx(ids[2], sim.signatures[2].signedAtChainSec + 10);
        }
        return null;
      };

      const res = await submitWithConfirmation(
        (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce, fee }),
        BigInt(50_000),
        `skew_${skewMs}`,
      );

      assertCallInvariantsAcrossBumps(sim.signatures, 3, nonce, [
        BigInt(50_000),
        BigInt(75_000),
        BigInt(112_500),
      ]);
      expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
      assertZeroDuplicateTerminalOutcomes(nonce, 1);
    }

    // Subcase C: Residual wall-clock gap when chain leads host clock by > TX_DEADLINE_SECONDS (+150s > 120s).
    // Even freshly stamped wall+120s is behind stacks-block-time, so the router aborts u5009 once.
    sim.reset(5);
    vi.setSystemTime(T0_MS);
    sim.chainSkewMs = 150_000;
    const preparedExtreme = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });

    sim.onStatusPoll = () => {
      const ids = sim.txIdsByNonce.get(72) ?? [];
      if (ids.length === 2 && !sim.minedTxByNonce.has(72)) {
        sim.mineTx(ids[1], sim.signatures[1].signedAtChainSec + 5);
      }
      return null;
    };

    const extremeRes = await submitWithConfirmation(
      (fee) => broadcastLiquidity(preparedExtreme.call, { address: SIGNER, nonce: 72, fee }),
      BigInt(50_000),
      'skew_exceeds_ttl',
    );

    assertCallInvariantsAcrossBumps(sim.signatures, 2, 72, [BigInt(50_000), BigInt(75_000)]);
    expect(extremeRes).toMatchObject({
      ok: false,
      status: 'abort_by_response_u5009',
      bumps: 1,
    });
    assertZeroDuplicateTerminalOutcomes(72, 1);
  });

  it('enforces MAX_TX_FEE_USTX cap exhaustion (early clamp timeout_max_fee and baseFee > cap clamp) with fresh deadlines and zero duplicate outcomes', async () => {
    // Subcase A: baseFee = 100,000 uSTX -> bump #1 clamps at 150,000 uSTX (MAX_TX_FEE_USTX),
    // then stops with `timeout_max_fee` at bumps=1 instead of re-sending at an unchanged fee.
    sim.reset(12);
    vi.setSystemTime(T0_MS);
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });

    const cappedRes = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 81, fee }),
      BigInt(100_000),
      'cap_early_saturation',
    );

    assertCallInvariantsAcrossBumps(sim.signatures, 2, 81, [BigInt(100_000), BigInt(150_000)]);
    expect(cappedRes).toEqual({
      ok: false,
      txId: (sim.txIdsByNonce.get(81) ?? [])[1],
      status: 'timeout_max_fee',
      fee: BigInt(150_000),
      bumps: 1,
    });
    assertZeroDuplicateTerminalOutcomes(81, 0);

    // Subcase B: baseFee = 250,000 uSTX (> MAX_TX_FEE_USTX = 150,000 uSTX) clamps initial broadcast
    // to 150,000 uSTX and exits immediately after window 0 with `timeout_max_fee` and bumps=0.
    sim.reset(12);
    vi.setSystemTime(T0_MS);
    const overCapPrepared = await prepareAddLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      xAmount: BigInt(1_000_000),
      yAmount: BigInt(500_000_000),
    });

    const overCapRes = await submitWithConfirmation(
      (fee) => broadcastLiquidity(overCapPrepared.call, { address: SIGNER, nonce: 82, fee }),
      BigInt(250_000),
      'cap_initial_clamp',
    );

    assertCallInvariantsAcrossBumps(sim.signatures, 1, 82, [BigInt(150_000)]);
    expect(overCapRes).toEqual({
      ok: false,
      txId: (sim.txIdsByNonce.get(82) ?? [])[0],
      status: 'timeout_max_fee',
      fee: BigInt(150_000),
      bumps: 0,
    });
    assertZeroDuplicateTerminalOutcomes(82, 0);
  });
});
