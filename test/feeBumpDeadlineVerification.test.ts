import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

interface SignedRecord {
  txId: string;
  signWallMs: number;
  signChainSec: number;
  nonce: bigint;
  fee: bigint;
  functionName: string;
  functionArgs: unknown[];
  postConditions: unknown[];
  postConditionMode: unknown;
  deadlineSec: number | null;
}

interface SimChainState {
  clockSkewSec: number;
  pollStepMs: number;
  broadcastLatencyMs: number;
  confirmOnAttempt: number | null;
  confirmPriorDuringInflightAttempt: number | null;
  failStatusPollsRemaining: number;
  lastSigned: Omit<SignedRecord, 'txId'> | null;
  broadcasts: SignedRecord[];
  txStatuses: Map<string, { tx_status: string; tx_result?: { repr: string } }>;
  pollLog: string[];
}

const sim: SimChainState = {
  clockSkewSec: 0,
  pollStepMs: 61_000,
  broadcastLatencyMs: 0,
  confirmOnAttempt: null,
  confirmPriorDuringInflightAttempt: null,
  failStatusPollsRemaining: 0,
  lastSigned: null,
  broadcasts: [],
  txStatuses: new Map(),
  pollLog: [],
};

let txSeq = 0;

const extractDeadlineSec = (cv: unknown): number | null => {
  const outer = cv as { value?: { value?: bigint | number | string } } | null | undefined;
  if (!outer?.value || outer.value.value === undefined) return null;
  return Number(outer.value.value);
};

const chainTimeSec = (): number => Math.floor(Date.now() / 1000) + sim.clockSkewSec;

const recordSign = (opts: {
  functionName: string;
  functionArgs: unknown[];
  nonce: number | bigint;
  fee: number | bigint;
  postConditions: unknown[];
  postConditionMode: unknown;
}): void => {
  const args = opts.functionArgs;
  sim.lastSigned = {
    signWallMs: Date.now(),
    signChainSec: chainTimeSec(),
    nonce: BigInt(opts.nonce),
    fee: BigInt(opts.fee),
    functionName: opts.functionName,
    functionArgs: args,
    postConditions: opts.postConditions,
    postConditionMode: opts.postConditionMode,
    deadlineSec: extractDeadlineSec(args[args.length - 1]),
  };
};

const handleBroadcast = async (): Promise<{ txid: string }> => {
  if (sim.broadcastLatencyMs > 0) {
    vi.setSystemTime(Date.now() + sim.broadcastLatencyMs);
  }
  const attemptIdx = sim.broadcasts.length;
  // Simulate the prior pending tx mining just before the replacement hits the mempool.
  if (
    sim.confirmPriorDuringInflightAttempt !== null &&
    attemptIdx === sim.confirmPriorDuringInflightAttempt &&
    sim.broadcasts.length > 0
  ) {
    const prior = sim.broadcasts[sim.broadcasts.length - 1];
    const okDeadline = prior.deadlineSec !== null && chainTimeSec() <= prior.deadlineSec;
    sim.txStatuses.set(prior.txId, {
      tx_status: okDeadline ? 'success' : 'abort_by_response',
      ...(okDeadline ? {} : { tx_result: { repr: '(err u5009)' } }),
    });
    return { error: 'ConflictingNonceInMempool', reason: 'BadNonce' } as unknown as { txid: string };
  }

  const txid = (++txSeq).toString(16).padStart(64, '0');
  const fullTxId = `0x${txid}`;
  if (!sim.lastSigned) throw new Error('broadcastTransaction called without makeContractCall');
  const rec: SignedRecord = { txId: fullTxId, ...sim.lastSigned };
  sim.broadcasts.push(rec);
  for (let i = 0; i < sim.broadcasts.length - 1; i++) {
    const prev = sim.broadcasts[i];
    if (sim.txStatuses.get(prev.txId)?.tx_status === 'pending') {
      sim.txStatuses.set(prev.txId, { tx_status: 'dropped_replace_by_fee' });
    }
  }
  sim.txStatuses.set(fullTxId, { tx_status: 'pending' });
  return { txid };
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
      recordSign(opts);
      return {};
    },
    broadcastTransaction: async () => handleBroadcast(),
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
      recordSign(opts);
      return {};
    },
    broadcastTransaction: async () => handleBroadcast(),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const txMatch = url.match(/\/tx\/(0x[0-9a-fA-F]{64})$/);
      const txId = txMatch ? txMatch[1] : url;
      sim.pollLog.push(txId);

      if (sim.failStatusPollsRemaining > 0) {
        sim.failStatusPollsRemaining -= 1;
        if (txId === sim.broadcasts[sim.broadcasts.length - 1]?.txId) {
          vi.setSystemTime(Date.now() + sim.pollStepMs);
        }
        throw new Error('503 Service Unavailable');
      }

      const currentAttempt = sim.broadcasts.length - 1;
      const latest = sim.broadcasts[currentAttempt];
      if (latest && txId === latest.txId) {
        // Advance one polling interval per round across txIds[].
        vi.setSystemTime(Date.now() + sim.pollStepMs);
        if (
          sim.confirmOnAttempt !== null &&
          currentAttempt >= sim.confirmOnAttempt &&
          sim.txStatuses.get(txId)?.tx_status === 'pending'
        ) {
          const nowChain = chainTimeSec();
          const okDeadline = latest.deadlineSec !== null && nowChain <= latest.deadlineSec;
          sim.txStatuses.set(
            txId,
            okDeadline
              ? { tx_status: 'success' }
              : { tx_status: 'abort_by_response', tx_result: { repr: '(err u5009)' } },
          );
        }
      }
      return sim.txStatuses.get(txId) ?? { tx_status: 'pending' };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const savedConfig = { ...CONFIG };

const expectedDeadlineAt = (ms: number): number => Math.floor(ms / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const makePositions = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    binId: 490 + i,
    amount: BigInt(1_000 + i * 10),
    minX: BigInt(100 + i),
    minY: BigInt(200 + i),
  }));

const assertSignatureInvariants = (records: SignedRecord[], expectedNonce: bigint, maxFee: bigint): void => {
  expect(records.length).toBeGreaterThan(0);
  const baseNonDeadline = records[0].functionArgs.slice(0, -1);
  const basePcs = records[0].postConditions;
  const baseMode = records[0].postConditionMode;

  for (const r of records) {
    expect(r.deadlineSec).toBe(expectedDeadlineAt(r.signWallMs));
    expect(r.nonce).toBe(expectedNonce);
    expect(r.fee <= maxFee).toBe(true);
    expect(r.functionArgs.slice(0, -1)).toEqual(baseNonDeadline);
    expect(r.postConditions).toEqual(basePcs);
    expect(r.postConditionMode).toEqual(baseMode);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  txSeq = 0;
  sim.clockSkewSec = 0;
  sim.pollStepMs = 30_000;
  sim.broadcastLatencyMs = 0;
  sim.confirmOnAttempt = null;
  sim.confirmPriorDuringInflightAttempt = null;
  sim.failStatusPollsRemaining = 0;
  sim.lastSigned = null;
  sim.broadcasts = [];
  sim.txStatuses.clear();
  sim.pollLog = [];
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing-key',
    BASE_TOKEN_CONTRACT: 'SM1793C4R5PZ4NS4VQ4WMP7SKKYVH8JZEWSZ9HCCR.token-stx-v-1-2',
    QUOTE_TOKEN_CONTRACT: 'SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx',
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

describe('PR #14 simulated-clock verification across add, swap, small & large withdrawals', () => {
  it('re-stamps deadline across original + all 3 fee bumps for add-liquidity and confirms on bump 3', async () => {
    sim.confirmOnAttempt = 3;
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildAddLiquidityCall(
      pool,
      [{ binId: 500, offset: 0, xAmount: BigInt(5000), yAmount: BigInt(2500), minDlp: BigInt(42), maxXFee: BigInt(5), maxYFee: BigInt(3) }],
      SIGNER,
      { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: expectedDeadlineAt(Date.now()) },
    );

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'verify-add',
    );

    expect(sim.broadcasts).toHaveLength(4);
    expect(sim.broadcasts.map((b) => b.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    assertSignatureInvariants(sim.broadcasts, BigInt(11), BigInt(150_000));
    expect(res).toEqual({ ok: true, txId: sim.broadcasts[3].txId, status: 'success', fee: BigInt(150_000), bumps: 3 });
  });

  it('re-stamps deadline across original + all 3 fee bumps for swap via signAndBroadcast', async () => {
    sim.confirmOnAttempt = 3;
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(250_000),
        minReceived: BigInt(240_000),
        xForY: true,
        maxSteps: 8,
        deadline: expectedDeadlineAt(Date.now()),
      },
      SIGNER,
    );

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 12, fee }),
      BigInt(50_000),
      'verify-swap',
    );

    expect(sim.broadcasts).toHaveLength(4);
    expect(sim.broadcasts.map((b) => b.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    assertSignatureInvariants(sim.broadcasts, BigInt(12), BigInt(150_000));
    expect(res).toEqual({ ok: true, txId: sim.broadcasts[3].txId, status: 'success', fee: BigInt(150_000), bumps: 3 });
  });

  it('re-stamps deadline across all 3 bumps for a small (1-bin) withdrawal', async () => {
    sim.confirmOnAttempt = 3;
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(pool, makePositions(1), SIGNER, {
      deadline: expectedDeadlineAt(Date.now()),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 13, fee }),
      BigInt(50_000),
      'verify-withdraw-small',
    );

    expect(sim.broadcasts).toHaveLength(4);
    expect(sim.broadcasts.map((b) => b.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    assertSignatureInvariants(sim.broadcasts, BigInt(13), BigInt(150_000));
    expect(res).toEqual({ ok: true, txId: sim.broadcasts[3].txId, status: 'success', fee: BigInt(150_000), bumps: 3 });
  });

  it('re-stamps deadline across all 3 bumps for a large (27-bin) withdrawal without reverting to prepared deadline', async () => {
    sim.confirmOnAttempt = 3;
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(pool, makePositions(27), SIGNER, {
      deadline: expectedDeadlineAt(Date.now()),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 14, fee }),
      BigInt(50_000),
      'verify-withdraw-large-27',
    );

    expect(sim.broadcasts).toHaveLength(4);
    expect(sim.broadcasts.map((b) => b.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    assertSignatureInvariants(sim.broadcasts, BigInt(14), BigInt(150_000));
    expect(res).toEqual({ ok: true, txId: sim.broadcasts[3].txId, status: 'success', fee: BigInt(150_000), bumps: 3 });
  });
});

describe('fee-bump edge cases, race conditions, clock skew & cap exhaustion', () => {
  it('resolves cleanly when the original confirms while bump 1 is in flight (zero duplicate terminal outcomes)', async () => {
    sim.confirmPriorDuringInflightAttempt = 1;
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(pool, makePositions(27), SIGNER, {
      deadline: expectedDeadlineAt(Date.now()),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 20, fee }),
      BigInt(50_000),
      'original-confirms-in-flight',
    );

    expect(sim.broadcasts).toHaveLength(1);
    assertSignatureInvariants(sim.broadcasts, BigInt(20), BigInt(150_000));
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(sim.broadcasts[0].txId);
    expect(sim.pollLog.filter((id) => sim.txStatuses.get(id)?.tx_status === 'success').length).toBeGreaterThanOrEqual(1);
  });

  it('resolves cleanly when bump 1 confirms while bump 2 is in flight (red on ea8e689, green on PR #14)', async () => {
    sim.confirmPriorDuringInflightAttempt = 2;
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(pool, makePositions(27), SIGNER, {
      deadline: expectedDeadlineAt(Date.now()),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 28, fee }),
      BigInt(50_000),
      'bump1-confirms-in-flight',
    );

    expect(sim.broadcasts).toHaveLength(2);
    assertSignatureInvariants(sim.broadcasts, BigInt(28), BigInt(150_000));
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(sim.broadcasts[1].txId);
  });

  it('survives transient status lookup failures without crashing or dropping confirmation', async () => {
    sim.failStatusPollsRemaining = 3;
    sim.confirmOnAttempt = 1;
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(pool, makePositions(5), SIGNER, {
      deadline: expectedDeadlineAt(Date.now()),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 21, fee }),
      BigInt(50_000),
      'status-lookup-failure-recovery',
    );

    expect(sim.failStatusPollsRemaining).toBe(0);
    assertSignatureInvariants(sim.broadcasts, BigInt(21), BigInt(150_000));
    expect(res).toEqual({ ok: true, txId: sim.broadcasts[1].txId, status: 'success', fee: BigInt(75_000), bumps: 1 });
  });

  it('handles moderate forward chain clock skew (+60s < 120s TTL) across bumps', async () => {
    sim.clockSkewSec = 60;
    sim.confirmOnAttempt = 3;
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(pool, makePositions(27), SIGNER, {
      deadline: expectedDeadlineAt(Date.now()),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 22, fee }),
      BigInt(50_000),
      'moderate-clock-skew',
    );

    expect(sim.broadcasts).toHaveLength(4);
    assertSignatureInvariants(sim.broadcasts, BigInt(22), BigInt(150_000));
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
  });

  it('documents residual gap: severe chain-ahead skew (+150s > 120s TTL) still hits ERR_DEADLINE_PASSED even with fresh deadlines', async () => {
    sim.clockSkewSec = 150;
    sim.confirmOnAttempt = 0;
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(pool, makePositions(27), SIGNER, {
      deadline: expectedDeadlineAt(Date.now()),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 23, fee }),
      BigInt(50_000),
      'severe-clock-skew',
    );

    expect(sim.broadcasts).toHaveLength(1);
    expect(res).toEqual({
      ok: false,
      txId: sim.broadcasts[0].txId,
      status: 'abort_by_response',
      fee: BigInt(50_000),
      bumps: 0,
    });
  });

  it('stops cleanly on fee cap exhaustion without exceeding MAX_TX_FEE_USTX', async () => {
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(pool, makePositions(37), SIGNER, {
      deadline: expectedDeadlineAt(Date.now()),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 24, fee }),
      BigInt(100_000),
      'cap-exhaustion',
    );

    expect(sim.broadcasts).toHaveLength(2);
    expect(sim.broadcasts.map((b) => b.fee)).toEqual([BigInt(100_000), BigInt(150_000)]);
    assertSignatureInvariants(sim.broadcasts, BigInt(24), BigInt(150_000));
    expect(res).toEqual({
      ok: false,
      txId: sim.broadcasts[1].txId,
      status: 'timeout_max_fee',
      fee: BigInt(150_000),
      bumps: 1,
    });
  });

  it('stops cleanly at TX_MAX_FEE_BUMPS=3 timeout when never confirmed', async () => {
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(pool, makePositions(27), SIGNER, {
      deadline: expectedDeadlineAt(Date.now()),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 25, fee }),
      BigInt(50_000),
      'max-bumps-timeout',
    );

    expect(sim.broadcasts).toHaveLength(4);
    assertSignatureInvariants(sim.broadcasts, BigInt(25), BigInt(150_000));
    expect(res).toEqual({
      ok: false,
      txId: sim.broadcasts[3].txId,
      status: 'timeout',
      fee: BigInt(150_000),
      bumps: 3,
    });
  });

  it('stops immediately with timeout_max_fee (0 bumps) when baseFee already equals MAX_TX_FEE_USTX', async () => {
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(pool, makePositions(27), SIGNER, {
      deadline: expectedDeadlineAt(Date.now()),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 26, fee }),
      BigInt(150_000),
      'already-at-cap',
    );

    expect(sim.broadcasts).toHaveLength(1);
    assertSignatureInvariants(sim.broadcasts, BigInt(26), BigInt(150_000));
    expect(res).toEqual({
      ok: false,
      txId: sim.broadcasts[0].txId,
      status: 'timeout_max_fee',
      fee: BigInt(150_000),
      bumps: 0,
    });
  });

  it('documents residual gap: broadcast latency (15s) lets the tail of TX_CONFIRMATION_TIMEOUT_MS outlive the 120s deadline', async () => {
    sim.broadcastLatencyMs = 15_000;
    sim.pollStepMs = 110_000;
    sim.confirmOnAttempt = 0;
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    const call = buildWithdrawLiquidityCall(pool, makePositions(27), SIGNER, {
      deadline: expectedDeadlineAt(Date.now()),
    });

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 27, fee }),
      BigInt(50_000),
      'broadcast-latency-gap',
    );

    // Signed at t=0 (deadline=120s); broadcast returned at t=15s; poll resolved at t=125s (>120s).
    expect(sim.broadcasts).toHaveLength(1);
    expect(res).toEqual({
      ok: false,
      txId: sim.broadcasts[0].txId,
      status: 'abort_by_response',
      fee: BigInt(50_000),
      bumps: 0,
    });
  });
});
