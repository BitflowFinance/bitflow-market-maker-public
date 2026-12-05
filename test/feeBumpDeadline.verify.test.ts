import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  AddPosition,
  WithdrawPosition,
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import {
  addShapedLiquidity as addShapedLiquidityPrimitive,
  swap as swapPrimitive,
  withdrawLiquidity as withdrawLiquidityPrimitive,
} from '../src/primitives';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// ---------------------------------------------------------------------------
// Simulated Stacks chain, mempool, router deadline checker, and clock harness
// ---------------------------------------------------------------------------
// Everything between the call builders, submitWithConfirmation, signAndBroadcast
// (v6), and broadcastLiquidity (v7) executes real repository code. Only signing
// (makeContractCall), broadcast (broadcastTransaction), and status polling
// (fetchJson) are wired to this deterministic in-memory simulator.
//
// Deliberately avoids importing PR #14-only helpers (txDeadline, withFreshDeadline)
// so this exact test file executes unmodified against both pre-fix ea8e689 (red)
// and post-fix 49d5276 / a447820 (green).

interface SignedRecord {
  version: 'v6' | 'v7';
  signTimeMs: number;
  contractAddress: string;
  contractName: string;
  functionName: string;
  nonce: number;
  fee: bigint;
  postConditionMode: unknown;
  argsHex: string[];
  postConditionsHex: string[];
  deadline: number;
  payloadBytes: number;
}

interface SimTx {
  txId: string;
  record: SignedRecord;
  status: 'pending' | 'dropped_replace_by_fee' | 'success' | 'abort_by_response';
  abortCode?: string;
  minedAtChainSec?: number;
}

interface ChainBehavior {
  /** Wall-clock advance once per poll sweep (ms), applied when polling txIds[0]. */
  roundStepMs: number;
  /** Wall-clock advance per individual HTTP status lookup (ms). */
  rpcStepMs: number;
  /** stacks-block-time minus host wall time (seconds). Positive = chain ahead. */
  clockSkewSec: number;
  /** Optional hook executed before broadcasting a signed tx (e.g., to mine tx0 mid-flight). */
  onBeforeBroadcast?: (record: SignedRecord, chain: SimulatedChain) => void;
  /** Optional hook executed on each status poll before returning tx status. */
  onPoll?: (txId: string, pollIndex: number, chain: SimulatedChain) => void;
  /** Optional predicate returning an Error to simulate Hiro status API failure. */
  shouldFailLookup?: (txId: string, pollIndex: number, chain: SimulatedChain) => Error | null;
}

const extractOptionalUint = (cv: unknown): number => {
  const outer = cv as { type?: unknown; value?: { value?: bigint | number | string } };
  if (!outer || outer.value === undefined || outer.value === null) {
    throw new Error(`expected Some(Uint) deadline ClarityValue, got ${JSON.stringify(cv)}`);
  }
  const inner = outer.value;
  return Number(inner.value ?? inner);
};

const serializeV6Args = (args: v6.ClarityValue[]): string[] => args.map((a) => v6.cvToHex(a));
const serializeV7Args = (args: v7.ClarityValue[]): string[] => args.map((a) => v7.cvToHex(a));

const serializeV6PostConditions = (pcs: v6.PostCondition[]): string[] =>
  pcs.map((pc) => Buffer.from(v6.serializePostCondition(pc)).toString('hex'));

const serializeV7PostConditions = (pcs: v7.PostCondition[]): string[] =>
  pcs.map((pc) => v7.serializePostConditionWire(v7.postConditionToWire(pc)));

const measureV7PayloadBytes = (args: v7.ClarityValue[], pcs: v7.PostCondition[]): number => {
  const argsBytes = args.reduce((sum, a) => sum + v7.serializeCVBytes(a).length, 0);
  const pcBytes = pcs.reduce(
    (sum, pc) => sum + v7.serializePostConditionWire(v7.postConditionToWire(pc)).length / 2,
    0,
  );
  return argsBytes + pcBytes;
};

const measureV6PayloadBytes = (args: v6.ClarityValue[], pcs: v6.PostCondition[]): number => {
  const argsBytes = args.reduce((sum, a) => sum + (v6.cvToHex(a).length - 2) / 2, 0);
  const pcBytes = pcs.reduce((sum, pc) => sum + v6.serializePostCondition(pc).length, 0);
  return argsBytes + pcBytes;
};

class SimulatedChain {
  public signs: SignedRecord[] = [];
  public txs = new Map<string, SimTx>();
  public txsByNonce = new Map<number, SimTx[]>();
  public minedByNonce = new Map<number, SimTx>();
  public duplicateTerminalAttempts = 0;
  public lookupFailures = 0;
  public pollCount = 0;
  public behavior: ChainBehavior = { roundStepMs: 30_000, rpcStepMs: 500, clockSkewSec: 0 };

  private txSeq = 0;

  reset(behavior: Partial<ChainBehavior> = {}): void {
    this.signs = [];
    this.txs.clear();
    this.txsByNonce.clear();
    this.minedByNonce.clear();
    this.duplicateTerminalAttempts = 0;
    this.lookupFailures = 0;
    this.pollCount = 0;
    this.txSeq = 0;
    this.behavior = {
      roundStepMs: 30_000,
      rpcStepMs: 500,
      clockSkewSec: 0,
      ...behavior,
    };
  }

  nowMs(): number {
    return Date.now();
  }

  chainTimeSec(): number {
    return Math.floor(this.nowMs() / 1000) + this.behavior.clockSkewSec;
  }

  advanceWallMs(deltaMs: number): void {
    vi.setSystemTime(Date.now() + deltaMs);
  }

  recordSign(record: SignedRecord): SignedRecord {
    this.signs.push(record);
    return record;
  }

  broadcast(record: SignedRecord): { txid: string } | { error: string; reason: string } {
    this.behavior.onBeforeBroadcast?.(record, this);

    // If this nonce already reached a terminal state on chain, the node rejects
    // any further broadcast for it with BadNonce.
    if (this.minedByNonce.has(record.nonce)) {
      return { error: 'transaction rejected', reason: 'BadNonce' };
    }

    const prior = this.txsByNonce.get(record.nonce) ?? [];
    const active = prior.filter((t) => t.status === 'pending');
    if (active.length > 0) {
      const highestFee = active.reduce((max, t) => (t.record.fee > max ? t.record.fee : max), BigInt(0));
      if (record.fee <= highestFee) {
        return { error: 'transaction rejected', reason: 'ConflictingNonceInMempool' };
      }
      for (const prev of active) {
        prev.status = 'dropped_replace_by_fee';
      }
    }

    const rawTxId = (++this.txSeq).toString(16).padStart(64, '0');
    const txId = `0x${rawTxId}`;
    const simTx: SimTx = { txId, record, status: 'pending' };
    this.txs.set(txId, simTx);
    prior.push(simTx);
    this.txsByNonce.set(record.nonce, prior);
    return { txid: rawTxId };
  }

  /**
   * Simulates a block mining a specific broadcast tx (even a previously
   * superseded one still sitting in a miner's template). Enforces router
   * deadline validation against stacks-block-time and at-most-one terminal
   * execution per nonce.
   */
  mineTx(txId: string, overrideChainSec?: number): SimTx {
    const tx = this.txs.get(txId);
    if (!tx) throw new Error(`unknown txId ${txId}`);
    if (this.minedByNonce.has(tx.record.nonce)) {
      this.duplicateTerminalAttempts += 1;
      return this.minedByNonce.get(tx.record.nonce)!;
    }

    const mineSec = overrideChainSec ?? this.chainTimeSec();
    tx.minedAtChainSec = mineSec;
    // Bitflow DLMM routers reject with ERR_DEADLINE_PASSED (u5009) once
    // stacks-block-time > deadline.
    if (mineSec > tx.record.deadline) {
      tx.status = 'abort_by_response';
      tx.abortCode = 'u5009';
    } else {
      tx.status = 'success';
    }
    this.minedByNonce.set(tx.record.nonce, tx);

    // Any other candidate tx sharing this nonce can never execute once mined.
    for (const peer of this.txsByNonce.get(tx.record.nonce) ?? []) {
      if (peer.txId !== tx.txId && peer.status === 'pending') {
        peer.status = 'dropped_replace_by_fee';
      }
    }
    return tx;
  }

  pollTxStatus(url: string): { tx_status: string } {
    const match = /\/extended\/v1\/tx\/(0x[0-9a-fA-F]{64})$/.exec(url);
    if (!match) {
      throw new Error(`unexpected fetchJson URL in simulated-clock test: ${url}`);
    }
    const txId = match[1];
    this.pollCount += 1;
    const tx = this.txs.get(txId);
    const sameNonce = tx ? this.txsByNonce.get(tx.record.nonce) : undefined;
    const isSweepStart = !sameNonce || sameNonce[0]?.txId === txId;
    this.advanceWallMs((isSweepStart ? this.behavior.roundStepMs : 0) + this.behavior.rpcStepMs);
    this.behavior.onPoll?.(txId, this.pollCount, this);

    const err = this.behavior.shouldFailLookup?.(txId, this.pollCount, this);
    if (err) {
      this.lookupFailures += 1;
      throw err;
    }

    return { tx_status: tx?.status ?? 'pending' };
  }

  terminalTxsForNonce(nonce: number): SimTx[] {
    return (this.txsByNonce.get(nonce) ?? []).filter(
      (t) => t.status === 'success' || t.status.startsWith('abort'),
    );
  }
}

const chain = new SimulatedChain();
let mockHttpHandler: ((url: string) => unknown) | null = null;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      contractAddress: string;
      contractName: string;
      functionName: string;
      functionArgs: v7.ClarityValue[];
      nonce: bigint | number;
      fee: bigint;
      postConditions: v7.PostCondition[];
      postConditionMode: unknown;
    }) => {
      const argsHex = serializeV7Args(opts.functionArgs);
      const pcsHex = serializeV7PostConditions(opts.postConditions);
      const deadline = extractOptionalUint(opts.functionArgs[opts.functionArgs.length - 1]);
      return chain.recordSign({
        version: 'v7',
        signTimeMs: Date.now(),
        contractAddress: opts.contractAddress,
        contractName: opts.contractName,
        functionName: opts.functionName,
        nonce: Number(opts.nonce),
        fee: opts.fee,
        postConditionMode: opts.postConditionMode,
        argsHex,
        postConditionsHex: pcsHex,
        deadline,
        payloadBytes: measureV7PayloadBytes(opts.functionArgs, opts.postConditions),
      });
    },
    broadcastTransaction: async (opts: { transaction: SignedRecord }) =>
      chain.broadcast(opts.transaction),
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
      functionArgs: v6.ClarityValue[];
      nonce: bigint | number;
      fee: bigint;
      postConditions: v6.PostCondition[];
      postConditionMode: unknown;
    }) => {
      const argsHex = serializeV6Args(opts.functionArgs);
      const pcsHex = serializeV6PostConditions(opts.postConditions);
      const deadline = extractOptionalUint(opts.functionArgs[opts.functionArgs.length - 1]);
      return chain.recordSign({
        version: 'v6',
        signTimeMs: Date.now(),
        contractAddress: opts.contractAddress,
        contractName: opts.contractName,
        functionName: opts.functionName,
        nonce: Number(opts.nonce),
        fee: opts.fee,
        postConditionMode: opts.postConditionMode,
        argsHex,
        postConditionsHex: pcsHex,
        deadline,
        payloadBytes: measureV6PayloadBytes(opts.functionArgs, opts.postConditions),
      });
    },
    broadcastTransaction: async (tx: SignedRecord) => chain.broadcast(tx),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      if (/\/extended\/v1\/tx\/0x[0-9a-fA-F]{64}$/.test(url)) {
        return chain.pollTxStatus(url);
      }
      if (mockHttpHandler) {
        return mockHttpHandler(url);
      }
      throw new Error(`unexpected fetchJson URL in simulated-clock test: ${url}`);
    },
  };
});

// ---------------------------------------------------------------------------
// Shared fixtures & strict invariant verifier
// ---------------------------------------------------------------------------

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const savedConfig = { ...CONFIG };

const makeDeadline = (nowMs = Date.now()): number =>
  Math.floor(nowMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const testPool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

const makeAddPositions = (count: number): AddPosition[] => {
  const half = Math.floor(count / 2);
  return Array.from({ length: count }, (_, i) => {
    const offset = i - half;
    return {
      binId: 500 + offset,
      offset,
      xAmount: offset >= 0 ? BigInt(250_000 + i * 1_000) : BigInt(0),
      yAmount: offset <= 0 ? BigInt(225_000_000 + i * 100_000) : BigInt(0),
      minDlp: BigInt(10_000 + i * 50),
      maxXFee: offset === 0 ? BigInt(750) : BigInt(0),
      maxYFee: offset === 0 ? BigInt(675_000) : BigInt(0),
    };
  });
};

const makeWithdrawPositions = (count: number, shareScale = BigInt(1_000_000)): WithdrawPosition[] => {
  const half = Math.floor(count / 2);
  return Array.from({ length: count }, (_, i) => ({
    binId: 500 - half + i,
    amount: shareScale + BigInt(i * 123),
    minX: BigInt(50_000 + i * 100),
    minY: BigInt(45_000_000 + i * 10_000),
  }));
};

const assertSignatureInvariants = (
  records: SignedRecord[],
  expected: {
    nonce: number;
    fees: bigint[];
    initialArgsHex: string[];
    initialPostConditionsHex: string[];
    postConditionMode: unknown;
    maxFeeUstx?: bigint;
  },
): void => {
  const maxFee = expected.maxFeeUstx ?? BigInt(CONFIG.MAX_TX_FEE_USTX);
  expect(records).toHaveLength(expected.fees.length);

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const expectedDeadline = makeDeadline(rec.signTimeMs);

    // 1. Fresh deadline = floor(signTime / 1000) + configured TX_DEADLINE_SECONDS
    expect(rec.deadline).toBe(expectedDeadline);
    expect(rec.deadline).toBeGreaterThan(Math.floor(rec.signTimeMs / 1000));
    if (i > 0) {
      expect(rec.deadline).toBeGreaterThan(records[i - 1].deadline);
      expect(rec.fee).toBeGreaterThan(records[i - 1].fee);
      expect(rec.contractAddress).toBe(records[0].contractAddress);
      expect(rec.contractName).toBe(records[0].contractName);
      expect(rec.functionName).toBe(records[0].functionName);
    }

    // 2. Fixed nonce, bounded geometric fee schedule, and invariant fee cap
    expect(rec.nonce).toBe(expected.nonce);
    expect(rec.fee).toBe(expected.fees[i]);
    expect(rec.fee <= maxFee).toBe(true);
    expect(BigInt(CONFIG.MAX_TX_FEE_USTX)).toBe(maxFee);

    // 3. Every non-deadline arg (amounts, bins, slippage, min-out, tolerance) is byte-identical
    expect(rec.argsHex.slice(0, -1)).toEqual(expected.initialArgsHex.slice(0, -1));

    // 4. Post-conditions and post-condition mode are byte-identical
    expect(rec.postConditionsHex).toEqual(expected.initialPostConditionsHex);
    expect(rec.postConditionMode).toBe(expected.postConditionMode);
  }
};

const assertZeroDuplicateTerminalOutcomes = (nonce: number, expectedTerminalCount: 0 | 1): void => {
  expect(chain.duplicateTerminalAttempts).toBe(0);
  expect(chain.terminalTxsForNonce(nonce)).toHaveLength(expectedTerminalCount);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  vi.stubGlobal('fetch', async (url: unknown) => {
    throw new Error(`unexpected live network fetch in offline verification test: ${String(url)}`);
  });
  mockHttpHandler = null;
  chain.reset();
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-key-no-live-signing',
    BFF_API_BASE_URL: 'https://bff.offline.test',
    BFF_API_VERSION: 'v2',
    BFF_MAX_TIP_LAG: 0,
    ENABLE_ADD_LIQUIDITY: true,
    ENABLE_WITHDRAW_LIQUIDITY: true,
    ENABLE_SWAP: true,
    MAX_POSITION_USTX: 0,
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
    MIN_TX_FEE_USTX: 50_000,
    DEFAULT_TX_FEE_USTX: 50_000,
    NFT_PC_BIN_ID_BUFFER: 0,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  mockHttpHandler = null;
  Object.assign(CONFIG, savedConfig);
});

// ---------------------------------------------------------------------------
// 1. Add-liquidity (single-bin and multi-bin shaped curve, v7 path)
// ---------------------------------------------------------------------------

describe('add-liquidity RBF deadline verification (v7)', () => {
  it('re-stamps fresh deadlines across original + all 3 fee bumps with unchanged args and post-conditions', async () => {
    const call = buildAddLiquidityCall(testPool(), makeAddPositions(1), SIGNER, {
      activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
      deadline: makeDeadline(T0),
    });
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'verify add single-bin',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(chain.signs, {
      nonce: 11,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    // Caller's prepared LiquidityCall.functionArgs must never be mutated in place.
    expect(serializeV7Args(call.functionArgs)).toEqual(snapshotArgsHex);
    assertZeroDuplicateTerminalOutcomes(11, 0);
  });

  it('confirms a multi-bin shaped add-liquidity on the 3rd fee bump without ERR_DEADLINE_PASSED', async () => {
    const call = buildAddLiquidityCall(testPool(), makeAddPositions(5), SIGNER, {
      activeBinTolerance: { maxDeviation: 1, expectedSignedBinId: 0 },
      deadline: makeDeadline(T0),
    });
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    chain.reset({
      roundStepMs: 30_000,
      onPoll: (txId, _pollIdx, c) => {
        // Mine the 3rd bump (4th broadcast) 30s after it is signed.
        const txs = c.txsByNonce.get(12) ?? [];
        if (txs.length === 4 && txId === txs[3].txId && !c.minedByNonce.has(12)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 12, fee }),
      BigInt(50_000),
      'verify add shaped 5-bin',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expect(res.txId).toBe(chain.txsByNonce.get(12)![3].txId);
    assertSignatureInvariants(chain.signs, {
      nonce: 12,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    assertZeroDuplicateTerminalOutcomes(12, 1);
  });
});

// ---------------------------------------------------------------------------
// 2. Swap (x-for-y and y-for-x, v6 signAndBroadcast path)
// ---------------------------------------------------------------------------

describe('swap RBF deadline verification (v6)', () => {
  it('confirms swap-x-for-y on the 3rd fee bump with fresh deadlines and byte-stable slippage/post-conditions', async () => {
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(500_000),
        minReceived: BigInt(445_000_000),
        xForY: true,
        maxSteps: 8,
        deadline: makeDeadline(T0),
      },
      SIGNER,
    );
    const snapshotArgsHex = serializeV6Args(call.functionArgs);
    const snapshotPcsHex = serializeV6PostConditions(call.postConditions);

    chain.reset({
      roundStepMs: 35_000,
      onPoll: (txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(21) ?? [];
        if (txs.length === 4 && txId === txs[3].txId && !c.minedByNonce.has(21)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 21, fee }),
      BigInt(50_000),
      'verify swap x-for-y',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(chain.signs, {
      nonce: 21,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    expect(serializeV6Args(call.functionArgs)).toEqual(snapshotArgsHex);
    assertZeroDuplicateTerminalOutcomes(21, 1);
  });

  it('re-stamps swap-y-for-x across original + all 3 fee bumps until timeout without mutating call args', async () => {
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(1_000_000_000),
        minReceived: BigInt(1_080_000),
        xForY: false,
        maxSteps: 12,
        deadline: makeDeadline(T0),
      },
      SIGNER,
    );
    const snapshotArgsHex = serializeV6Args(call.functionArgs);
    const snapshotPcsHex = serializeV6PostConditions(call.postConditions);

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 22, fee }),
      BigInt(50_000),
      'verify swap y-for-x',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(chain.signs, {
      nonce: 22,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    expect(serializeV6Args(call.functionArgs)).toEqual(snapshotArgsHex);
    assertZeroDuplicateTerminalOutcomes(22, 0);
  });
});

// ---------------------------------------------------------------------------
// 3. Small vs. large withdrawals + why ERR_DEADLINE_PASSED can still recur
// ---------------------------------------------------------------------------

describe('small and large withdrawal RBF verification (v7)', () => {
  it('small 2-bin withdrawal confirms on bump #3 with fresh deadlines and unchanged slippage/PCs', async () => {
    const call = buildWithdrawLiquidityCall(testPool(), makeWithdrawPositions(2), SIGNER, {
      deadline: makeDeadline(T0),
    });
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    chain.reset({
      roundStepMs: 25_000,
      onPoll: (txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(31) ?? [];
        if (txs.length === 4 && txId === txs[3].txId && !c.minedByNonce.has(31)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 31, fee }),
      BigInt(50_000),
      'verify small withdraw 2-bin',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(chain.signs, {
      nonce: 31,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    assertZeroDuplicateTerminalOutcomes(31, 1);
  });

  it('large 37-bin withdrawal (1e12 shares/bin) receives identical deadline re-stamping and confirms when mined within TTL', async () => {
    // 37 bins matches .env.stx.example CURVE_MAX_HALF_WIDTH_BINS=18 (2*18 + 1).
    const call = buildWithdrawLiquidityCall(
      testPool(),
      makeWithdrawPositions(37, BigInt(1_000_000_000_000)),
      SIGNER,
      { deadline: makeDeadline(T0) },
    );
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);
    expect(call.postConditions).toHaveLength(40); // 1 DLP burn + 2 token inflows + 37 NFT maybe-sent

    chain.reset({
      roundStepMs: 40_000,
      onPoll: (txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(32) ?? [];
        if (txs.length === 4 && txId === txs[3].txId && !c.minedByNonce.has(32)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 32, fee }),
      BigInt(50_000),
      'verify large withdraw 37-bin',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(chain.signs, {
      nonce: 32,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    assertZeroDuplicateTerminalOutcomes(32, 1);
  });

  it('reproduces why ERR_DEADLINE_PASSED still recurs on a large 37-bin withdrawal despite PR #14 (flat fee-rate starvation + zero 120s slack)', async () => {
    const smallCall = buildWithdrawLiquidityCall(testPool(), makeWithdrawPositions(1), SIGNER, {
      deadline: makeDeadline(T0),
    });
    const largeCall = buildWithdrawLiquidityCall(
      testPool(),
      makeWithdrawPositions(37, BigInt(1_000_000_000_000)),
      SIGNER,
      { deadline: makeDeadline(T0) },
    );
    const smallBytes = measureV7PayloadBytes(smallCall.functionArgs, smallCall.postConditions);
    const largeBytes = measureV7PayloadBytes(largeCall.functionArgs, largeCall.postConditions);

    // Empirically verify the >16x payload inflation (752 B vs 12,560 B; 328 B/bin).
    expect(smallBytes).toBe(752);
    expect(largeBytes).toBe(12_560);
    // Even at bump #3's 150,000 uSTX ceiling (.env.stx.example), a 37-bin withdraw
    // pays 11.9 uSTX/B vs 66.5 uSTX/B for an unbumped 1-bin withdraw at 50,000 uSTX.
    const smallBaseRate = 50_000 / smallBytes;
    const largeMaxRate = 150_000 / largeBytes;
    expect(largeMaxRate).toBeLessThan(smallBaseRate / 5);

    const snapshotArgsHex = serializeV7Args(largeCall.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(largeCall.postConditions);

    // Suppose the mempool clears >= 25 uSTX/B promptly, while low fee-rate txs
    // (~11.9 uSTX/B) wait ~125s to be included. Because TX_DEADLINE_SECONDS (120)
    // equals TX_CONFIRMATION_TIMEOUT_MS (120s) with zero slack, bump #3 sits past
    // its own 120s deadline and aborts on-chain with u5009 when finally mined.
    chain.reset({
      roundStepMs: 25_000,
      onPoll: (_txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(33) ?? [];
        if (txs.length === 4 && !c.minedByNonce.has(33)) {
          const bump3 = txs[3];
          const elapsedSec = (c.nowMs() - bump3.record.signTimeMs) / 1000;
          if (elapsedSec >= 125) {
            c.mineTx(bump3.txId);
          }
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(largeCall, { address: SIGNER, nonce: 33, fee }),
      BigInt(50_000),
      'verify large withdraw recurrence',
    );

    // Every single signature WAS cleanly re-stamped by PR #14 (fails on ea8e689):
    assertSignatureInvariants(chain.signs, {
      nonce: 33,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: largeCall.postConditionMode,
    });

    // Even though PR #14 re-stamped bump #3 cleanly, bump #3 is mined 5s+ after
    // its 120s TTL during the final poll sweep overshoot, so submitWithConfirmation
    // itself observes abort_by_response (ERR_DEADLINE_PASSED / u5009).
    expect(res).toMatchObject({
      ok: false,
      status: 'abort_by_response',
      bumps: 3,
      fee: BigInt(150_000),
    });
    const mined = chain.minedByNonce.get(33);
    expect(mined?.txId).toBe(chain.txsByNonce.get(33)![3].txId);
    expect(mined?.abortCode).toBe('u5009');
    assertZeroDuplicateTerminalOutcomes(33, 1);
  });
});

// ---------------------------------------------------------------------------
// 4. Original confirming while a bump is in flight (zero duplicate outcomes)
// ---------------------------------------------------------------------------

describe('original confirming while a bump is in flight', () => {
  it('recovers via BadNonce re-check when original confirms right as bump #1 broadcasts', async () => {
    const call = buildWithdrawLiquidityCall(testPool(), makeWithdrawPositions(3), SIGNER, {
      deadline: makeDeadline(T0),
    });
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    chain.reset({
      roundStepMs: 61_000,
      onBeforeBroadcast: (rec, c) => {
        // Right as bump #1 is about to broadcast (after signing at T0+122s),
        // the original tx0 confirms on chain within its deadline (T0+115s).
        if (rec.fee === BigInt(75_000)) {
          const tx0 = c.txsByNonce.get(41)![0];
          c.mineTx(tx0.txId, Math.floor(T0 / 1000) + 115);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 41, fee }),
      BigInt(50_000),
      'verify original confirms during bump broadcast',
    );

    const tx0 = chain.txsByNonce.get(41)![0];
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(tx0.txId);
    // Residual accounting quirk in src/wallet.ts:295: returns the bumped fee (75_000)
    // and bumps=1 even though tx0 (50_000) confirmed and bump #1 was rejected.
    expect(res.fee).toBe(BigInt(75_000));
    expect(res.bumps).toBe(1);

    // Both original and attempted bump #1 were signed with fresh deadlines (red on ea8e689).
    assertSignatureInvariants(chain.signs, {
      nonce: 41,
      fees: [BigInt(50_000), BigInt(75_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    // Zero broadcasts after return and strictly one terminal outcome on chain.
    expect(chain.txsByNonce.get(41)).toHaveLength(1);
    assertZeroDuplicateTerminalOutcomes(41, 1);
  });

  it('resolves once with original txId when tx0 confirms from a miner template after bump #1 entered mempool', async () => {
    const call = buildAddLiquidityCall(testPool(), makeAddPositions(3), SIGNER, {
      activeBinTolerance: { maxDeviation: 1, expectedSignedBinId: 0 },
      deadline: makeDeadline(T0),
    });
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    chain.reset({
      roundStepMs: 61_000,
      onPoll: (_txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(42) ?? [];
        // After bump #1 is in the mempool, tx0 is mined from an earlier block template
        // (mined at T0+119s, just inside tx0's deadline).
        if (txs.length === 2 && !c.minedByNonce.has(42)) {
          c.mineTx(txs[0].txId, Math.floor(T0 / 1000) + 119);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 42, fee }),
      BigInt(50_000),
      'verify original confirms after bump broadcast',
    );

    const txs = chain.txsByNonce.get(42)!;
    expect(txs).toHaveLength(2);
    expect(res).toMatchObject({ ok: true, status: 'success', txId: txs[0].txId, bumps: 1 });
    assertSignatureInvariants(chain.signs, {
      nonce: 42,
      fees: [BigInt(50_000), BigInt(75_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    // Attempting to also mine tx1 must be rejected as a duplicate nonce execution.
    expect(txs[1].status).toBe('dropped_replace_by_fee');
    assertZeroDuplicateTerminalOutcomes(42, 1);
  });
});

// ---------------------------------------------------------------------------
// 5. Status lookup failures (transient and sustained RPC outages)
// ---------------------------------------------------------------------------

describe('tx status lookup failure handling', () => {
  it('survives transient status API outages without crashing and confirms bump #2 once RPC recovers', async () => {
    const call = buildWithdrawLiquidityCall(testPool(), makeWithdrawPositions(4), SIGNER, {
      deadline: makeDeadline(T0),
    });
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    chain.reset({
      roundStepMs: 61_000,
      shouldFailLookup: (_txId, pollIdx) =>
        pollIdx <= 5 ? new Error('503 Service Unavailable') : null,
      onPoll: (txId, pollIdx, c) => {
        const txs = c.txsByNonce.get(51) ?? [];
        if (pollIdx >= 6 && txs.length === 3 && txId === txs[2].txId && !c.minedByNonce.has(51)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 51, fee }),
      BigInt(50_000),
      'verify transient status lookup failure',
    );

    expect(chain.lookupFailures).toBe(5);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2, fee: BigInt(112_500) });
    assertSignatureInvariants(chain.signs, {
      nonce: 51,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    assertZeroDuplicateTerminalOutcomes(51, 1);
  });

  it('documents residual gap: sustained lookup outage across BadNonce re-check reports a confirmed tx as rbf_resubmit_failed', async () => {
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(250_000),
        minReceived: BigInt(220_000_000),
        xForY: true,
        maxSteps: 6,
        deadline: makeDeadline(T0),
      },
      SIGNER,
    );
    const snapshotArgsHex = serializeV6Args(call.functionArgs);
    const snapshotPcsHex = serializeV6PostConditions(call.postConditions);

    chain.reset({
      roundStepMs: 61_000,
      shouldFailLookup: () => new Error('ETIMEDOUT host="api.hiro.so"'),
      onBeforeBroadcast: (rec, c) => {
        if (rec.fee === BigInt(75_000)) {
          const tx0 = c.txsByNonce.get(52)![0];
          c.mineTx(tx0.txId, Math.floor(T0 / 1000) + 90);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 52, fee }),
      BigInt(50_000),
      'verify sustained lookup outage',
    );

    // Bump #1 was still freshly stamped prior to BadNonce rejection (red on ea8e689).
    assertSignatureInvariants(chain.signs, {
      nonce: 52,
      fees: [BigInt(50_000), BigInt(75_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    // Because getTransaction swallows errors to null and the catch re-check window
    // (2 * TX_POLL_INTERVAL_MS) also fails, submitWithConfirmation reports failure
    // even though tx0 confirmed on-chain (single terminal outcome).
    expect(chain.lookupFailures).toBeGreaterThanOrEqual(3);
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed', bumps: 1 });
    expect(chain.minedByNonce.get(52)?.status).toBe('success');
    assertZeroDuplicateTerminalOutcomes(52, 1);
  });
});

// ---------------------------------------------------------------------------
// 6. Clock skew between host wall time and stacks-block-time
// ---------------------------------------------------------------------------

describe('clock skew between wall time and stacks-block-time', () => {
  it('survives moderate positive chain skew (+45s) when bump #2 mines within the shrunk 75s effective window', async () => {
    const call = buildWithdrawLiquidityCall(testPool(), makeWithdrawPositions(2), SIGNER, {
      deadline: makeDeadline(T0),
    });
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    chain.reset({
      roundStepMs: 61_000,
      clockSkewSec: 45,
      onPoll: (txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(61) ?? [];
        // Bump #2 mined at signTime + 61s wall => chainTime = signTime + 106s <= signTime + 120s.
        if (txs.length === 3 && txId === txs[2].txId && !c.minedByNonce.has(61)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 61, fee }),
      BigInt(50_000),
      'verify moderate positive clock skew',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2, fee: BigInt(112_500) });
    assertSignatureInvariants(chain.signs, {
      nonce: 61,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    assertZeroDuplicateTerminalOutcomes(61, 1);
  });

  it('proves residual gap: positive chain skew (+130s > 120s TTL) still causes ERR_DEADLINE_PASSED even on a freshly stamped bump', async () => {
    const call = buildWithdrawLiquidityCall(testPool(), makeWithdrawPositions(2), SIGNER, {
      deadline: makeDeadline(T0),
    });
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    chain.reset({
      roundStepMs: 61_000,
      clockSkewSec: 130,
      onPoll: (txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(62) ?? [];
        // Even if bump #1 is mined immediately after broadcast, stacks-block-time
        // leads host Date.now() by 130s > TX_DEADLINE_SECONDS (120s).
        if (txs.length === 2 && txId === txs[1].txId && !c.minedByNonce.has(62)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 62, fee }),
      BigInt(50_000),
      'verify severe positive clock skew',
    );

    // PR #14 re-stamped bump #1 to floor(wallTime/1000) + 120 (red on ea8e689),
    // yet because txDeadline never reads chain tip time, the router aborts u5009.
    assertSignatureInvariants(chain.signs, {
      nonce: 62,
      fees: [BigInt(50_000), BigInt(75_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1, fee: BigInt(75_000) });
    expect(chain.minedByNonce.get(62)?.abortCode).toBe('u5009');
    assertZeroDuplicateTerminalOutcomes(62, 1);
  });

  it('handles negative chain skew (-60s, wall clock ahead of chain) while still re-stamping every bump to wallTime + TTL', async () => {
    const call = buildAddLiquidityCall(testPool(), makeAddPositions(1), SIGNER, {
      activeBinTolerance: { maxDeviation: 1, expectedSignedBinId: 0 },
      deadline: makeDeadline(T0),
    });
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    chain.reset({
      roundStepMs: 61_000,
      clockSkewSec: -60,
      onPoll: (txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(63) ?? [];
        if (txs.length === 2 && txId === txs[1].txId && !c.minedByNonce.has(63)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 63, fee }),
      BigInt(50_000),
      'verify negative clock skew',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, fee: BigInt(75_000) });
    assertSignatureInvariants(chain.signs, {
      nonce: 63,
      fees: [BigInt(50_000), BigInt(75_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    assertZeroDuplicateTerminalOutcomes(63, 1);
  });
});

// ---------------------------------------------------------------------------
// 7. Fee-cap exhaustion & configured TTL adherence
// ---------------------------------------------------------------------------

describe('fee-cap exhaustion and configured TTL behavior', () => {
  it('stops with timeout_max_fee as soon as fee reaches MAX_TX_FEE_USTX before TX_MAX_FEE_BUMPS', async () => {
    CONFIG.MAX_TX_FEE_USTX = 150_000;
    CONFIG.TX_MAX_FEE_BUMPS = 3;
    CONFIG.TX_FEE_BUMP_MULTIPLIER = 1.5;

    const call = buildWithdrawLiquidityCall(testPool(), makeWithdrawPositions(2), SIGNER, {
      deadline: makeDeadline(T0),
    });
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 71, fee }),
      BigInt(100_000),
      'verify cap exhaustion before max bumps',
    );

    // 100_000 -> 150_000 (hits cap on bump 1); next bump clamps to 150_000 <= fee -> stop.
    expect(res).toMatchObject({
      ok: false,
      status: 'timeout_max_fee',
      fee: BigInt(150_000),
      bumps: 1,
    });
    assertSignatureInvariants(chain.signs, {
      nonce: 71,
      fees: [BigInt(100_000), BigInt(150_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
      maxFeeUstx: BigInt(150_000),
    });
    assertZeroDuplicateTerminalOutcomes(71, 0);
  });

  it('respects non-default configured TX_DEADLINE_SECONDS (240s) and proves slack eliminates the 120s===120s race', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 240;
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 120_000;

    const call = buildWithdrawLiquidityCall(
      testPool(),
      makeWithdrawPositions(37, BigInt(1_000_000_000_000)),
      SIGNER,
      { deadline: makeDeadline(T0) },
    );
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    chain.reset({
      roundStepMs: 61_000,
      onPoll: (txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(72) ?? [];
        // Even if bump #3 takes 150s to confirm, 240s TTL still succeeds!
        if (txs.length === 4 && txId === txs[3].txId && !c.minedByNonce.has(72)) {
          c.mineTx(txId, Math.floor(txs[3].record.signTimeMs / 1000) + 150);
        }
      },
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 72, fee }),
      BigInt(50_000),
      'verify custom 240s TTL with slack',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    assertSignatureInvariants(chain.signs, {
      nonce: 72,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
    });
    assertZeroDuplicateTerminalOutcomes(72, 1);
  });

  it('re-stamps even the original submit after prepare-to-sign delay and stops at bump 0 when already at fee cap', async () => {
    const call = buildWithdrawLiquidityCall(testPool(), makeWithdrawPositions(2), SIGNER, {
      deadline: makeDeadline(T0),
    });
    const snapshotArgsHex = serializeV7Args(call.functionArgs);
    const snapshotPcsHex = serializeV7PostConditions(call.postConditions);

    // Simulate 20s spent in preflight/prepare between call construction and first sign.
    chain.advanceWallMs(20_000);

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 73, fee }),
      BigInt(150_000),
      'verify cap exhaustion at bump 0 after prep delay',
    );

    expect(res).toMatchObject({
      ok: false,
      status: 'timeout_max_fee',
      fee: BigInt(150_000),
      bumps: 0,
    });
    // Original tx MUST carry floor((T0 + 20s) / 1000) + 120, not stale prepare-time T0 + 120.
    assertSignatureInvariants(chain.signs, {
      nonce: 73,
      fees: [BigInt(150_000)],
      initialArgsHex: snapshotArgsHex,
      initialPostConditionsHex: snapshotPcsHex,
      postConditionMode: call.postConditionMode,
      maxFeeUstx: BigInt(150_000),
    });
    assertZeroDuplicateTerminalOutcomes(73, 0);
  });
});

// ---------------------------------------------------------------------------
// 8. End-to-end primitive paths (BFF snapshot -> prepare* -> submitWithConfirmation)
// ---------------------------------------------------------------------------

const installMockBffFixture = (binCount: number, shareScale = BigInt(1_000_000)): number[] => {
  const half = Math.floor(binCount / 2);
  const signedIds = Array.from({ length: binCount }, (_, i) => i - half);
  const unsignedIds = signedIds.map((s) => s + 500);
  const totalShares = shareScale * BigInt(2);

  mockHttpHandler = (url: string) => {
    if (url.includes(`/quotes/v2/pools/${POOL}`)) {
      return {
        pool_id: POOL,
        pool_token: POOL,
        token_x: CONFIG.BASE_TOKEN_CONTRACT,
        token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
        bin_step: 10,
        active_bin: 0,
        pool_status: true,
        active: true,
        quotable: true,
        x_protocol_fee: 100,
        x_provider_fee: 900,
        x_variable_fee: 0,
        y_protocol_fee: 100,
        y_provider_fee: 900,
        y_variable_fee: 0,
        core_address: 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-core-v-1-1',
      };
    }
    if (url.includes(`/quotes/v2/bins/${POOL}`)) {
      return {
        success: true,
        pool_id: POOL,
        bins: signedIds.map((signed) => ({
          bin_id: signed,
          reserve_x: signed >= 0 ? '2000000' : '0',
          reserve_y: signed <= 0 ? '1200000000' : '0',
          price: String(Math.round(600 * (1 + signed * 0.001) * 1e8)),
          liquidity: totalShares.toString(),
        })),
      };
    }
    if (url.includes(`/app/v2/users/${SIGNER}/positions/${POOL}/current-bins`)) {
      return {
        clean: true,
        complete: true,
        reservesComplete: true,
        tipLag: 0,
        bins: signedIds.map((signed) => ({
          binIdUnsigned: signed + 500,
          binIdSigned: signed,
          userShares: shareScale.toString(),
          binShares: totalShares.toString(),
          reserveX: signed >= 0 ? '2000000' : '0',
          reserveY: signed <= 0 ? '1200000000' : '0',
        })),
      };
    }
    if (url.includes(`/extended/v1/address/${SIGNER}/balances`)) {
      return {
        stx: { balance: '10000000' },
        fungible_tokens: {
          [`${CONFIG.BASE_TOKEN_CONTRACT}::${CONFIG.BASE_ASSET_NAME}`]: { balance: '5000000' },
          [`${CONFIG.QUOTE_TOKEN_CONTRACT}::${CONFIG.QUOTE_ASSET_NAME}`]: { balance: '5000000000' },
        },
      };
    }
    throw new Error(`unexpected mocked BFF/API URL: ${url}`);
  };
  return unsignedIds;
};

describe('end-to-end primitives (BFF snapshot -> prepare* -> RBF confirmation)', () => {
  it('primitives.withdrawLiquidity drives a small 1-bin withdrawal through original + 3 bumps to success', async () => {
    const binIds = installMockBffFixture(1);

    chain.reset({
      roundStepMs: 30_000,
      onPoll: (txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(81) ?? [];
        if (txs.length === 4 && txId === txs[3].txId && !c.minedByNonce.has(81)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await withdrawLiquidityPrimitive(POOL, binIds, {
      address: SIGNER,
      nonce: 81,
      fee: BigInt(50_000),
    });

    expect(res).toMatchObject({
      ok: true,
      submitted: true,
      note: 'success',
      feeUstx: BigInt(150_000),
    });
    expect(chain.signs).toHaveLength(4);
    assertSignatureInvariants(chain.signs, {
      nonce: 81,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: chain.signs[0].argsHex,
      initialPostConditionsHex: chain.signs[0].postConditionsHex,
      postConditionMode: chain.signs[0].postConditionMode,
    });
    assertZeroDuplicateTerminalOutcomes(81, 1);
  });

  it('primitives.withdrawLiquidity drives a large 37-bin withdrawal (1e12 shares/bin) through original + 3 bumps to success', async () => {
    const binIds = installMockBffFixture(37, BigInt(1_000_000_000_000));

    chain.reset({
      roundStepMs: 35_000,
      onPoll: (txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(82) ?? [];
        if (txs.length === 4 && txId === txs[3].txId && !c.minedByNonce.has(82)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await withdrawLiquidityPrimitive(POOL, binIds, {
      address: SIGNER,
      nonce: 82,
      fee: BigInt(50_000),
    });

    expect(res).toMatchObject({
      ok: true,
      submitted: true,
      note: 'success',
      feeUstx: BigInt(150_000),
    });
    expect(chain.signs).toHaveLength(4);
    expect(chain.signs[0].postConditionsHex).toHaveLength(40);
    assertSignatureInvariants(chain.signs, {
      nonce: 82,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: chain.signs[0].argsHex,
      initialPostConditionsHex: chain.signs[0].postConditionsHex,
      postConditionMode: chain.signs[0].postConditionMode,
    });
    assertZeroDuplicateTerminalOutcomes(82, 1);
  });

  it('primitives.swap drives BFF-prepared swap through original + 3 bumps to success', async () => {
    installMockBffFixture(5);

    chain.reset({
      roundStepMs: 35_000,
      onPoll: (txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(83) ?? [];
        if (txs.length === 4 && txId === txs[3].txId && !c.minedByNonce.has(83)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await swapPrimitive(POOL, 'base', BigInt(500_000), {
      address: SIGNER,
      nonce: 83,
      fee: BigInt(50_000),
    });

    expect(res).toMatchObject({
      ok: true,
      submitted: true,
      note: 'success',
      feeUstx: BigInt(150_000),
    });
    expect(chain.signs).toHaveLength(4);
    assertSignatureInvariants(chain.signs, {
      nonce: 83,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: chain.signs[0].argsHex,
      initialPostConditionsHex: chain.signs[0].postConditionsHex,
      postConditionMode: chain.signs[0].postConditionMode,
    });
    assertZeroDuplicateTerminalOutcomes(83, 1);
  });

  it('primitives.addShapedLiquidity drives BFF-prepared 5-bin shaped add through original + 3 bumps to success', async () => {
    installMockBffFixture(5);

    chain.reset({
      roundStepMs: 35_000,
      onPoll: (txId, _pollIdx, c) => {
        const txs = c.txsByNonce.get(84) ?? [];
        if (txs.length === 4 && txId === txs[3].txId && !c.minedByNonce.has(84)) {
          c.mineTx(txId);
        }
      },
    });

    const res = await addShapedLiquidityPrimitive(POOL, [-2, -1, 0, 1, 2], [1, 2, 4, 2, 1], 0.6, 1.0, {
      address: SIGNER,
      nonce: 84,
      fee: BigInt(50_000),
    });

    expect(res).toMatchObject({
      ok: true,
      submitted: true,
      note: 'success',
      feeUstx: BigInt(150_000),
    });
    expect(chain.signs).toHaveLength(4);
    assertSignatureInvariants(chain.signs, {
      nonce: 84,
      fees: [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)],
      initialArgsHex: chain.signs[0].argsHex,
      initialPostConditionsHex: chain.signs[0].postConditionsHex,
      postConditionMode: chain.signs[0].postConditionMode,
    });
    assertZeroDuplicateTerminalOutcomes(84, 1);
  });
});
