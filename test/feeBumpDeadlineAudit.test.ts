import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
  prepareAddLiquidity,
  prepareShapedAddLiquidity,
  prepareWithdrawLiquidity,
} from '../src/liquidity';
import { buildSwapCall, prepareSwap } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent simulated-clock verification of PR #14 (49d5276) across all
// submitWithConfirmation paths without importing PR #14-only helpers, so this
// exact file runs unmodified on both pre-fix ea8e689 (red) and main a447820 (green).

interface SignedRecord {
  version: 'v6' | 'v7';
  atWallMs: number;
  atChainSec: number;
  contractAddress: string;
  contractName: string;
  functionName: string;
  functionArgs: unknown[];
  nonce: bigint;
  fee: bigint;
  postConditions: unknown[];
  postConditionMode: unknown;
  txid: string;
}

interface ChainTxState {
  txid: string;
  nonce: bigint;
  fee: bigint;
  deadlineSec: number | null;
  signedAtWallMs: number;
  status: 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';
  errorCode?: string;
}

class SimulatedStacksChain {
  wallMs: number;
  clockSkewSec: number;
  pollStepMs: number;
  txCounter = 0;
  signs: SignedRecord[] = [];
  txs = new Map<string, ChainTxState>();
  terminalOutcomes: { txid: string; nonce: bigint; status: string; chainSec: number }[] = [];
  private nextBroadcastHook: ((rec: SignedRecord, chain: SimulatedStacksChain) => void) | null = null;
  private statusHook: ((txid: string, pollIndex: number, chain: SimulatedStacksChain) => { tx_status?: string } | null | 'THROW') | null = null;
  private pollCalls = 0;

  constructor(startWallMs: number, opts: { clockSkewSec?: number; pollStepMs?: number } = {}) {
    this.wallMs = startWallMs;
    this.clockSkewSec = opts.clockSkewSec ?? 0;
    this.pollStepMs = opts.pollStepMs ?? 61_000;
  }

  get chainSec(): number {
    return Math.floor(this.wallMs / 1000) + this.clockSkewSec;
  }

  advanceWallMs(ms: number): void {
    this.wallMs += ms;
    vi.setSystemTime(this.wallMs);
  }

  setBroadcastHook(fn: ((rec: SignedRecord, chain: SimulatedStacksChain) => void) | null): void {
    this.nextBroadcastHook = fn;
  }

  setStatusHook(
    fn: ((txid: string, pollIndex: number, chain: SimulatedStacksChain) => { tx_status?: string } | null | 'THROW') | null,
  ): void {
    this.statusHook = fn;
  }

  recordSign(
    version: 'v6' | 'v7',
    opts: {
      contractAddress: string;
      contractName: string;
      functionName: string;
      functionArgs: unknown[];
      nonce: number | bigint;
      fee: bigint;
      postConditions: unknown[];
      postConditionMode: unknown;
    },
  ): SignedRecord {
    const txid = (++this.txCounter).toString(16).padStart(64, '0');
    const rec: SignedRecord = {
      version,
      atWallMs: this.wallMs,
      atChainSec: this.chainSec,
      contractAddress: opts.contractAddress,
      contractName: opts.contractName,
      functionName: opts.functionName,
      functionArgs: opts.functionArgs,
      nonce: BigInt(opts.nonce),
      fee: BigInt(opts.fee),
      postConditions: opts.postConditions,
      postConditionMode: opts.postConditionMode,
      txid,
    };
    this.signs.push(rec);
    return rec;
  }

  broadcast(rec: SignedRecord): { txid: string } | { error: string; reason: string } {
    if (this.nextBroadcastHook) {
      this.nextBroadcastHook(rec, this);
    }
    const alreadyMinedSameNonce = [...this.txs.values()].some(
      (t) => t.nonce === rec.nonce && (t.status === 'success' || t.status === 'abort_by_response'),
    );
    if (alreadyMinedSameNonce) {
      return { error: 'transaction rejected', reason: 'BadNonce' };
    }
    // Enforce monotonic RBF replacement on same nonce in simulated mempool.
    const pendingSameNonce = [...this.txs.values()].filter(
      (t) => t.nonce === rec.nonce && t.status === 'pending',
    );
    for (const prev of pendingSameNonce) {
      if (rec.fee <= prev.fee) {
        return { error: 'transaction rejected', reason: 'FeeTooLow' };
      }
    }
    const deadlineSec = extractOptionalUint(rec.functionArgs[rec.functionArgs.length - 1]);
    this.txs.set(`0x${rec.txid}`, {
      txid: `0x${rec.txid}`,
      nonce: rec.nonce,
      fee: rec.fee,
      deadlineSec,
      signedAtWallMs: rec.atWallMs,
      status: 'pending',
    });
    return { txid: rec.txid };
  }

  /** Mines one candidate tx at current chainSec, enforcing router ERR_DEADLINE_PASSED (u5009) and RBF drops. */
  mineTx(txid: string): ChainTxState {
    const target = this.txs.get(txid);
    if (!target) throw new Error(`unknown txid ${txid}`);
    const alreadyTerminal = this.terminalOutcomes.some((o) => o.nonce === target.nonce);
    if (alreadyTerminal) {
      throw new Error(`invariant breach: duplicate terminal outcome for nonce ${target.nonce}`);
    }
    const expired = target.deadlineSec !== null && this.chainSec > target.deadlineSec;
    target.status = expired ? 'abort_by_response' : 'success';
    if (expired) target.errorCode = 'u5009';
    for (const other of this.txs.values()) {
      if (other.txid !== txid && other.nonce === target.nonce && other.status === 'pending') {
        other.status = 'dropped_replace_by_fee';
      }
    }
    this.terminalOutcomes.push({
      txid,
      nonce: target.nonce,
      status: target.status,
      chainSec: this.chainSec,
    });
    return target;
  }

  pollTx(url: string): { tx_status?: string } | null {
    const m = /\/extended\/v1\/tx\/(0x[0-9a-fA-F]{64})/.exec(url);
    if (!m) throw new Error(`unexpected fetchJson url: ${url}`);
    const txid = m[1];
    const idx = this.pollCalls++;
    if (this.statusHook) {
      const overridden = this.statusHook(txid, idx, this);
      if (overridden === 'THROW') throw new Error('simulated status lookup failure (HTTP 503)');
      if (overridden !== null) return overridden;
    }
    const st = this.txs.get(txid);
    if (st && st.status !== 'pending') {
      return { tx_status: st.status };
    }
    // Only advance the simulated clock once per poll pass (after inspecting the latest candidate)
    // so multi-txId passes don't fast-forward N times faster as txIds grows.
    const latestTx = `0x${this.signs[this.signs.length - 1]?.txid ?? ''}`;
    if (txid === latestTx && this.pollStepMs > 0) {
      this.advanceWallMs(this.pollStepMs);
    }
    return { tx_status: st?.status ?? 'pending' };
  }
}

const extractOptionalUint = (cv: unknown): number | null => {
  if (!cv || typeof cv !== 'object') return null;
  const obj = cv as { type?: unknown; value?: { value?: bigint | number | string } };
  if (obj.value && typeof obj.value === 'object' && 'value' in obj.value) {
    return Number(obj.value.value);
  }
  return null;
};

const POOL_ID = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);

let chain = new SimulatedStacksChain(T0);
let mockQuotes: Record<string, unknown> = {};
let mockPoolBins: { bins: Record<string, unknown>[] } = { bins: [] };
let mockUserBins: Record<string, unknown>[] = [];
let lastSignedV6: SignedRecord | null = null;
let lastSignedV7: SignedRecord | null = null;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      contractAddress: string;
      contractName: string;
      functionName: string;
      functionArgs: unknown[];
      nonce: number | bigint;
      fee: bigint;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => {
      lastSignedV7 = chain.recordSign('v7', opts);
      return { __rec: lastSignedV7 };
    },
    broadcastTransaction: async ({ transaction }: { transaction: { __rec: SignedRecord } }) =>
      chain.broadcast(transaction.__rec),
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
      nonce: number | bigint;
      fee: bigint;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => {
      lastSignedV6 = chain.recordSign('v6', opts);
      return { __rec: lastSignedV6 };
    },
    broadcastTransaction: async (tx: { __rec: SignedRecord }) => chain.broadcast(tx.__rec),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => chain.pollTx(url),
    getBinTotalSupply: async () => BigInt(1_000_000_000),
  };
});

vi.mock('../src/bitflow', async () => {
  const actual = await vi.importActual<typeof import('../src/bitflow')>('../src/bitflow');
  return {
    ...actual,
    fetchQuotesPool: async () => mockQuotes,
    fetchPoolBins: async () => mockPoolBins,
    fetchUserBins: async () => mockUserBins,
  };
});

const savedConfig = { ...CONFIG };

const makePoolFixtures = (binCount: number, nullLiquidityTailBins: number[] = []) => {
  const activeBin = 500;
  mockQuotes = {
    pool_id: POOL_ID,
    pool_token: POOL_ID,
    token_x: CONFIG.BASE_TOKEN_CONTRACT,
    token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
    active_bin: activeBin,
    x_protocol_fee: '10',
    x_provider_fee: '20',
    x_variable_fee: '5',
    y_protocol_fee: '10',
    y_provider_fee: '20',
    y_variable_fee: '5',
  };
  const half = Math.floor(binCount / 2);
  const start = activeBin - half;
  const nullSet = new Set(nullLiquidityTailBins);
  mockPoolBins = {
    bins: Array.from({ length: binCount }, (_, idx) => {
      const binId = start + idx;
      const isBelow = binId < activeBin;
      const isAbove = binId > activeBin;
      return {
        bin_id: binId,
        price: String(Math.round((95_000 + (binId - activeBin) * 100) * 1e8)),
        reserve_x: isBelow ? '0' : '500000000',
        reserve_y: isAbove ? '0' : '50000000000',
        liquidity: nullSet.has(binId) ? null : '2000000000',
      };
    }),
  };
  mockUserBins = mockPoolBins.bins.map((b) => ({
    bin_id: b.bin_id,
    user_liquidity: '500000000',
    liquidity: '2000000000',
    reserve_x: b.reserve_x,
    reserve_y: b.reserve_y,
  }));
};

const assertBumpsPreserveCallAndRestampDeadline = (
  records: SignedRecord[],
  expectedNonce: bigint,
  expectedFees: bigint[],
  maxFeeCap: bigint,
  originalArgsSnapshot: unknown[],
) => {
  expect(records).toHaveLength(expectedFees.length);
  const first = records[0];
  const deadlineIdx = first.functionArgs.length - 1;
  const preparedDeadline = extractOptionalUint(originalArgsSnapshot[deadlineIdx]);
  expect(preparedDeadline).not.toBeNull();

  // Original caller array must never be mutated in place.
  expect(originalArgsSnapshot[deadlineIdx]).toEqual(first.functionArgs[deadlineIdx]);

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const expectedDeadline = Math.floor(rec.atWallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;
    const actualDeadline = extractOptionalUint(rec.functionArgs[deadlineIdx]);

    // 1. Fresh deadline = sign time + configured TTL on every signature.
    expect(actualDeadline).toBe(expectedDeadline);
    expect(actualDeadline!).toBeGreaterThan(rec.atWallMs / 1000);
    if (i > 0) {
      expect(actualDeadline!).toBeGreaterThan(extractOptionalUint(records[i - 1].functionArgs[deadlineIdx])!);
      // Without PR #14, bumps stay pinned at preparedDeadline which is already in the past.
      expect(rec.atWallMs / 1000).toBeGreaterThan(preparedDeadline!);
    }

    // 2. Nonce, contract, function, amounts, slippage, post-conditions, PC mode never change.
    expect(rec.nonce).toBe(expectedNonce);
    expect(rec.contractAddress).toBe(first.contractAddress);
    expect(rec.contractName).toBe(first.contractName);
    expect(rec.functionName).toBe(first.functionName);
    expect(rec.functionArgs.slice(0, deadlineIdx)).toEqual(originalArgsSnapshot.slice(0, deadlineIdx));
    expect(rec.postConditions).toEqual(first.postConditions);
    expect(rec.postConditionMode).toEqual(first.postConditionMode);

    // 3. Monotonic fee schedule within MAX_TX_FEE_USTX cap.
    expect(rec.fee).toBe(expectedFees[i]);
    expect(rec.fee <= maxFeeCap).toBe(true);
    if (i > 0) expect(rec.fee > records[i - 1].fee).toBe(true);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  chain = new SimulatedStacksChain(T0, { clockSkewSec: 0, pollStepMs: 61_000 });
  lastSignedV6 = null;
  lastSignedV7 = null;
  Object.assign(CONFIG, {
    SIGNER_ADDRESS: SIGNER,
    SIGNER_KEY: '0'.repeat(64) + '01',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
    LIQUIDITY_SLIPPAGE_BPS: 100,
    SWAP_SLIPPAGE_BPS: 100,
    ACTIVE_BIN_MAX_DEVIATION: 2,
    MAX_POSITION_USTX: 0,
    NFT_PC_BIN_ID_BUFFER: 0,
    LIQUIDITY_POST_CONDITION_MODE: 'deny',
    SWAP_POST_CONDITION_MODE: 'deny',
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, savedConfig);
});

describe('PR #14 simulated-clock verification across all operation paths', () => {
  const EXPECTED_FEES = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)];

  it('add-liquidity (single-bin & shaped multi-bin): original + 3 RBF bumps re-stamp deadline and preserve all fields', async () => {
    makePoolFixtures(11);

    // Single-bin add via prepareAddLiquidity
    const single = await prepareAddLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      binId: 500,
      xAmount: BigInt(10_000),
      yAmount: BigInt(1_000_000),
    });
    const singleArgsCopy = [...single.call.functionArgs];
    const res1 = await submitWithConfirmation(
      (fee) => broadcastLiquidity(single.call, { address: SIGNER, nonce: 10, fee }),
      BigInt(50_000),
      'audit add single',
    );
    expect(res1).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertBumpsPreserveCallAndRestampDeadline(chain.signs, BigInt(10), EXPECTED_FEES, BigInt(150_000), singleArgsCopy);
    expect(chain.terminalOutcomes).toHaveLength(0);

    // Shaped multi-bin add via prepareShapedAddLiquidity
    vi.setSystemTime(T0);
    chain = new SimulatedStacksChain(T0, { clockSkewSec: 0, pollStepMs: 61_000 });
    const shaped = await prepareShapedAddLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      offsets: [-2, -1, 0, 1, 2],
      weights: [0.36, 0.6, 1.0, 0.6, 0.36],
      baseAvailable: BigInt(50_000),
      quoteAvailable: BigInt(5_000_000),
    });
    const shapedArgsCopy = [...shaped.call.functionArgs];
    const res2 = await submitWithConfirmation(
      (fee) => broadcastLiquidity(shaped.call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'audit add shaped',
    );
    expect(res2).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertBumpsPreserveCallAndRestampDeadline(chain.signs, BigInt(11), EXPECTED_FEES, BigInt(150_000), shapedArgsCopy);
  });

  it('swap (v6 signAndBroadcast): original + 3 RBF bumps re-stamp deadline and preserve amounts, slippage, and post-conditions', async () => {
    makePoolFixtures(11);
    const prepared = await prepareSwap({
      poolId: POOL_ID,
      signer: SIGNER,
      sell: 'base',
      amountIn: BigInt(25_000),
      maxSteps: 10,
    });
    const argsCopy = [...prepared.call.functionArgs];

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(prepared.call, { address: SIGNER, nonce: 20, fee }),
      BigInt(50_000),
      'audit swap',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertBumpsPreserveCallAndRestampDeadline(chain.signs, BigInt(20), EXPECTED_FEES, BigInt(150_000), argsCopy);
    // Confirm 3rd bump is still valid on-chain if mined inside its refreshed TTL window
    const bump3 = chain.signs[3];
    const bump3Deadline = extractOptionalUint(bump3.functionArgs[bump3.functionArgs.length - 1])!;
    expect(bump3Deadline).toBe(Math.floor(bump3.atWallMs / 1000) + 120);
  });

  it('small withdrawal (1 bin): original + 3 RBF bumps re-stamp deadline and preserve DLP/minX/minY/PCs', async () => {
    makePoolFixtures(1);
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      binIds: [500],
      percentage: 100,
    });
    const argsCopy = [...prepared.call.functionArgs];
    expect(prepared.call.postConditions.length).toBeGreaterThanOrEqual(3);

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 30, fee }),
      BigInt(50_000),
      'audit withdraw small',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertBumpsPreserveCallAndRestampDeadline(chain.signs, BigInt(30), EXPECTED_FEES, BigInt(150_000), argsCopy);
  });

  it('large withdrawal (15 bins): original + 3 RBF bumps re-stamp deadline identically to small withdrawal', async () => {
    makePoolFixtures(15);
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });
    const argsCopy = [...prepared.call.functionArgs];
    // 1 LP burn PC + 2 inflow PCs (X & Y) + 15 bin NFT maybe-sent PCs = 18 post-conditions
    expect(prepared.call.postConditions).toHaveLength(18);

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 31, fee }),
      BigInt(50_000),
      'audit withdraw large',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertBumpsPreserveCallAndRestampDeadline(chain.signs, BigInt(31), EXPECTED_FEES, BigInt(150_000), argsCopy);
  });

  it('large withdrawal bump 3 succeeds on-chain when mined inside its refreshed TTL (would fail u5009 on ea8e689)', async () => {
    makePoolFixtures(15);
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });

    // Mine bump 3 right after it broadcasts (at ~T0 + 366s, well past prepared deadline T0 + 120s).
    chain.setBroadcastHook((rec, c) => {
      if (c.signs.length === 4) {
        queueMicrotask(() => c.mineTx(`0x${rec.txid}`));
      }
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 32, fee }),
      BigInt(50_000),
      'audit withdraw large bump3 mines',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(3);
    expect(res.txId).toBe(`0x${chain.signs[3].txid}`);
    expect(chain.terminalOutcomes).toHaveLength(1);
    expect(chain.txs.get(`0x${chain.signs[0].txid}`)?.status).toBe('dropped_replace_by_fee');
  });
});

describe('RBF edge cases, failure modes, and zero duplicate terminal outcomes', () => {
  it('original confirming while bump 1 broadcast is in flight resolves cleanly to original with zero duplicate outcomes', async () => {
    makePoolFixtures(11);
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });

    // When bump 1 attempts to broadcast, the original (tx0) mines first at the same nonce
    // while still inside its deadline window, causing bump 1 broadcast to fail with BadNonce.
    chain.setBroadcastHook((rec, c) => {
      if (c.signs.length === 2) {
        // Mine tx0 at T0 + 115s (before its deadline T0 + 120s) to model confirmation in the gap.
        c.wallMs = T0 + 115_000;
        vi.setSystemTime(c.wallMs);
        c.mineTx(`0x${c.signs[0].txid}`);
      }
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 40, fee }),
      BigInt(50_000),
      'audit orig confirms during bump broadcast',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(`0x${chain.signs[0].txid}`);
    expect(chain.terminalOutcomes).toHaveLength(1);
    // Residual finding pinned: wallet.ts reports the un-broadcast bumped fee & bump count
    // even though tx0 (at baseFee 50_000, 0 bumps) was the transaction that actually mined.
    expect(res.fee).toBe(BigInt(75_000));
    expect(res.bumps).toBe(1);
  });

  it('original confirming after bump 1 already broadcast resolves to original and marks bump 1 dropped_replace_by_fee', async () => {
    makePoolFixtures(5);
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });

    let mined = false;
    chain.setStatusHook((txid, _idx, c) => {
      if (!mined && c.signs.length === 2) {
        mined = true;
        // Original wins the race inside its deadline; bump 1 is dropped.
        c.wallMs = T0 + 119_000;
        vi.setSystemTime(c.wallMs);
        c.mineTx(`0x${c.signs[0].txid}`);
      }
      return null;
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 41, fee }),
      BigInt(50_000),
      'audit orig wins race after bump1 broadcast',
    );

    expect(res.ok).toBe(true);
    expect(res.txId).toBe(`0x${chain.signs[0].txid}`);
    expect(chain.terminalOutcomes).toHaveLength(1);
    expect(chain.txs.get(`0x${chain.signs[1].txid}`)?.status).toBe('dropped_replace_by_fee');
  });

  it('transient status lookup failures recover cleanly; persistent lookup failures time out without duplicate outcomes', async () => {
    makePoolFixtures(1);
    const call = buildWithdrawLiquidityCall(
      poolRef(POOL_ID, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT),
      [{ binId: 500, amount: BigInt(100), minX: BigInt(1), minY: BigInt(1) }],
      SIGNER,
      { deadline: Math.floor(T0 / 1000) + 120 },
    );

    // 3 consecutive HTTP 503 status lookup errors, then tx0 confirms on poll 4.
    let calls = 0;
    chain.setStatusHook((txid, _idx, c) => {
      calls++;
      if (calls <= 3) {
        c.advanceWallMs(10_000);
        return 'THROW';
      }
      if (c.terminalOutcomes.length === 0) c.mineTx(txid);
      return { tx_status: c.txs.get(txid)?.status };
    });

    const recovered = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 50, fee }),
      BigInt(50_000),
      'audit transient status failure',
    );
    expect(recovered).toMatchObject({ ok: true, status: 'success', bumps: 0, fee: BigInt(50_000) });
    expect(chain.terminalOutcomes).toHaveLength(1);

    // Persistent lookup failures across all confirmation windows still re-stamp deadlines on every bump
    // and terminate cleanly with status='timeout' and 0 duplicate outcomes.
    vi.setSystemTime(T0);
    chain = new SimulatedStacksChain(T0, { clockSkewSec: 0, pollStepMs: 61_000 });
    chain.setStatusHook((_txid, _idx, c) => {
      c.advanceWallMs(61_000);
      return 'THROW';
    });

    const exhausted = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 51, fee }),
      BigInt(50_000),
      'audit persistent status failure',
    );
    expect(exhausted).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(chain.signs).toHaveLength(4);
    for (const s of chain.signs) {
      expect(extractOptionalUint(s.functionArgs[s.functionArgs.length - 1])).toBe(
        Math.floor(s.atWallMs / 1000) + 120,
      );
    }
    expect(chain.terminalOutcomes).toHaveLength(0);
  });

  it('clock skew (chain ahead of wall clock) still triggers ERR_DEADLINE_PASSED (u5009) before RBF fires', async () => {
    makePoolFixtures(15);
    // Chain stacks-block-time is +30s ahead of local host wall clock.
    // Effective on-chain TTL is only 90s while TX_CONFIRMATION_TIMEOUT_MS waits 120s.
    chain = new SimulatedStacksChain(T0, { clockSkewSec: 30, pollStepMs: 50_000 });
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });

    let mined = false;
    chain.setStatusHook((txid, _idx, c) => {
      // At wall T0 + 100s (before the 120s RBF timer fires), chainSec = T0/1000 + 130 > deadline (T0/1000 + 120).
      if (!mined && c.wallMs - T0 >= 100_000) {
        mined = true;
        c.mineTx(txid);
        return { tx_status: c.txs.get(txid)?.status };
      }
      return null;
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 60, fee }),
      BigInt(50_000),
      'audit positive clock skew',
    );

    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(res.bumps).toBe(0);
    expect(chain.txs.get(res.txId)?.errorCode).toBe('u5009');
    expect(chain.terminalOutcomes).toHaveLength(1);
    // Even on PR #14, signature still used wall time + 120s, leaving a 30s expired dead-zone before bump 1.
    expect(extractOptionalUint(chain.signs[0].functionArgs[5])).toBe(Math.floor(T0 / 1000) + 120);
  });

  it('poll-interval overshoot past TX_CONFIRMATION_TIMEOUT_MS (120s == TX_DEADLINE_SECONDS) can mine expired before bump fires', async () => {
    makePoolFixtures(15);
    // Zero clock skew, realistic 5s poll interval (plus 1s broadcast RTT before poll loop starts):
    // tx0 is signed at T0 (deadline = T0 + 120s). Poll at T0 + 116s sees pending and sleeps 5s to T0 + 121s.
    // While bump 1 is being broadcast at T0 + 121s, tx0 mines at chainSec = T0 + 121s > deadline -> aborts u5009!
    chain = new SimulatedStacksChain(T0, { clockSkewSec: 0, pollStepMs: 5_000 });
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });

    chain.setBroadcastHook((_rec, c) => {
      if (c.signs.length === 1) {
        // 1s broadcast RTT before submitWithConfirmation enters pollOutcome
        c.advanceWallMs(1_000);
      } else if (c.signs.length === 2) {
        // Bump 1 fires at T0 + 121s (after the final 5s poll sleep). tx0 mines at T0 + 121s (> T0 + 120s)!
        expect(c.chainSec).toBeGreaterThan(Math.floor(T0 / 1000) + 120);
        c.mineTx(`0x${c.signs[0].txid}`);
      }
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 61, fee }),
      BigInt(50_000),
      'audit poll overshoot large withdraw',
    );

    // Proves exact mechanism: when TX_DEADLINE_SECONDS === TX_CONFIRMATION_TIMEOUT_MS / 1000,
    // a slow large tx mined in the poll/bump overshoot window aborts u5009 despite zero clock skew and PR #14.
    expect(chain.signs).toHaveLength(2);
    expect(chain.terminalOutcomes).toHaveLength(1);
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(chain.txs.get(res.txId)?.errorCode).toBe('u5009');
  });

  it('negative clock skew (chain behind wall clock) increases effective TTL and confirms cleanly on bump 1', async () => {
    makePoolFixtures(15);
    chain = new SimulatedStacksChain(T0, { clockSkewSec: -45, pollStepMs: 61_000 });
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });

    chain.setBroadcastHook((rec, c) => {
      if (c.signs.length === 2) {
        queueMicrotask(() => c.mineTx(`0x${rec.txid}`));
      }
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { address: SIGNER, nonce: 62, fee }),
      BigInt(50_000),
      'audit negative clock skew',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, fee: BigInt(75_000) });
    expect(chain.terminalOutcomes).toHaveLength(1);
    expect(extractOptionalUint(chain.signs[1].functionArgs[5])).toBe(
      Math.floor(chain.signs[1].atWallMs / 1000) + 120,
    );
  });

  it('fee cap exhaustion: baseFee >= cap stops at 0 bumps; mid-loop cap clamps then exits timeout_max_fee without exceeding cap', async () => {
    const swapCall = buildSwapCall(
      {
        poolContract: POOL_ID,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(10_000),
        minReceived: BigInt(9_000),
        xForY: true,
        maxSteps: 10,
        deadline: Math.floor(T0 / 1000) + 120,
      },
      SIGNER,
    );

    // Case A: baseFee > MAX_TX_FEE_USTX -> clamped immediately, 0 bumps
    CONFIG.MAX_TX_FEE_USTX = 80_000;
    const resAtCap = await submitWithConfirmation(
      (fee) => signAndBroadcast(swapCall, { address: SIGNER, nonce: 70, fee }),
      BigInt(120_000),
      'audit base above cap',
    );
    expect(resAtCap).toMatchObject({
      ok: false,
      status: 'timeout_max_fee',
      bumps: 0,
      fee: BigInt(80_000),
    });
    expect(chain.signs).toHaveLength(1);
    expect(chain.signs[0].fee).toBe(BigInt(80_000));

    // Case B: mid-loop cap hit (100_000 -> clamped 120_000 -> timeout_max_fee at bump 1)
    vi.setSystemTime(T0);
    chain = new SimulatedStacksChain(T0, { clockSkewSec: 0, pollStepMs: 61_000 });
    CONFIG.MAX_TX_FEE_USTX = 120_000;
    const resMidCap = await submitWithConfirmation(
      (fee) => signAndBroadcast(swapCall, { address: SIGNER, nonce: 71, fee }),
      BigInt(100_000),
      'audit mid-loop cap',
    );
    expect(resMidCap).toMatchObject({
      ok: false,
      status: 'timeout_max_fee',
      bumps: 1,
      fee: BigInt(120_000),
    });
    expect(chain.signs).toHaveLength(2);
    expect(chain.signs.map((s) => s.fee)).toEqual([BigInt(100_000), BigInt(120_000)]);
    // Bump 1 still got a fresh deadline!
    expect(extractOptionalUint(chain.signs[1].functionArgs[6])).toBe(
      Math.floor(chain.signs[1].atWallMs / 1000) + 120,
    );
    expect(chain.terminalOutcomes).toHaveLength(0);
  });

  it('residual large-withdrawal gap: prepareWithdrawLiquidity silently skips outer bins when BFF v2 returns null ladder liquidity', async () => {
    // Under BFF v2, outer dust bins have pb.liquidity === null while ub.liquidity is populated.
    // prepareAddLiquidity calls resolveBinShares() and deployedPositionValue falls back to ub.liquidity,
    // but prepareWithdrawLiquidity reads only pb.liquidity -> toBig(null) === 0n -> skips those bins!
    makePoolFixtures(15, [493, 507]);
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      percentage: 100,
    });
    // 15 owned bins, 2 had null pb.liquidity -> only 13 bins included (2 stranded).
    expect(prepared.summary).not.toContain('493');
    expect(prepared.summary).not.toContain('507');
    expect(prepared.call.postConditions).toHaveLength(16); // 1 LP + 2 inflow + 13 NFT PCs instead of 18
  });

  it('add-liquidity without deadline option leaves deadlineArgIndex undefined and never injects a deadline on bumps', async () => {
    const call = buildAddLiquidityCall(
      poolRef(POOL_ID, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT),
      [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
      SIGNER,
    );
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 80, fee }),
      BigInt(50_000),
      'audit add no deadline',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(chain.signs).toHaveLength(4);
    for (const s of chain.signs) {
      expect(s.functionArgs[5]).toEqual(v7.noneCV());
    }
  });
});
