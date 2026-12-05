// Independent verification of PR #14 ("re-stamp the router deadline on every
// sign so fee bumps can succeed") for the AIBTC bounty.
//
// The test drives the real submitWithConfirmation retry loop. Only three things
// are mocked: signing (makeContractCall), broadcast (broadcastTransaction) and
// the Hiro status endpoint (fetchJson). Everything between the call builders and
// those three seams -- the RBF fee ladder, the polling loop, the deadline
// re-stamp, the nonce and the post-conditions -- is the code under test.
//
// The simulated chain keeps two clocks: the host wall clock (fake Date) and the
// chain clock (wall + skew). Blocks arrive every 15s. A transaction is included
// once its fee clears the execution-cost threshold for that block; if the
// block's time is past the call's deadline the router aborts it with
// ERR_DEADLINE_PASSED (err u5009), exactly like the on-chain check against
// stacks-block-time. Transactions at the same nonce replace each other
// (dropped_replace_by_fee), a nonce that is already mined rejects a resubmit,
// and the status endpoint can lag or fail.
//
// This file uses only symbols that exist both at ea8e689 (old) and at the fix,
// so the same file can be run against both commits for the red/green proof.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

type SignRecord = {
  module: 'v6' | 'v7';
  atMs: number;
  fee: number;
  nonce: number;
  functionName: string;
  argsText: string[];
  postConditions: unknown;
  postConditionMode: unknown;
  deadlineSec: number;
};

type SimTx = {
  id: string;
  nonce: number;
  fee: number;
  deadlineSec: number;
  executionCost: number;
  status: 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';
  reason?: string;
  signIndex: number;
};

type Terminal = { id: string; status: string; blockTimeSec: number; deadlineSec: number };

const h = vi.hoisted(() => {
  const state = {
    startMs: 0,
    wallMs: 0,
    skewMs: 0,
    blockIntervalMs: 15_000,
    nextBlockWallMs: 0,
    pollStepMs: 1_000,
    statusCalls: 0,
    failStatusCalls: 0,
    txs: new Map<string, SimTx>(),
    mined: new Map<number, string>(),
    expectedNonce: 0,
    executionCost: 20_000,
    congestionUntilMs: 0,
    congestionFee: 0,
    holdStatusFor: null as string | null,
    holdFirstTx: false,
    signs: [] as SignRecord[],
    broadcastTxs: [] as { id: string; fee: number; nonce: number }[],
    terminal: [] as Terminal[],
    pendingSign: null as null | { fee: number; nonce: number; deadlineSec: number; atMs: number; signIndex: number },
    txSeq: 0,
  };

  const reset = (startMs: number): void => {
    state.startMs = startMs;
    state.wallMs = startMs;
    state.skewMs = 0;
    state.blockIntervalMs = 15_000;
    state.nextBlockWallMs = startMs + state.blockIntervalMs;
    state.pollStepMs = 1_000;
    state.statusCalls = 0;
    state.failStatusCalls = 0;
    state.txs.clear();
    state.mined.clear();
    state.expectedNonce = 7;
    state.executionCost = 20_000;
    state.congestionUntilMs = 0;
    state.congestionFee = 0;
    state.holdStatusFor = null;
    state.holdFirstTx = false;
    state.signs = [];
    state.broadcastTxs = [];
    state.terminal = [];
    state.pendingSign = null;
    state.txSeq = 0;
  };

  const inclusionThreshold = (tx: SimTx, blockWallMs: number): number =>
    state.congestionFee > 0 && blockWallMs < state.congestionUntilMs
      ? Math.max(state.congestionFee, tx.executionCost)
      : tx.executionCost;

  const produceBlock = (blockWallMs: number): void => {
    const blockTimeSec = Math.floor((blockWallMs + state.skewMs) / 1000);
    let best: SimTx | undefined;
    for (const tx of state.txs.values()) {
      if (tx.status !== 'pending' || tx.nonce !== state.expectedNonce) continue;
      if (!best || tx.fee > best.fee) best = tx;
    }
    if (!best) return;
    if (best.fee < inclusionThreshold(best, blockWallMs)) return;
    if (blockTimeSec > best.deadlineSec) {
      best.status = 'abort_by_response';
      best.reason = `ERR_DEADLINE_PASSED (err u5009): block=${blockTimeSec} deadline=${best.deadlineSec}`;
    } else {
      best.status = 'success';
    }
    state.mined.set(best.nonce, best.id);
    state.expectedNonce += 1;
    state.terminal.push({ id: best.id, status: best.status, blockTimeSec, deadlineSec: best.deadlineSec });
  };

  const advance = (ms: number): void => {
    state.wallMs += ms;
    while (state.wallMs >= state.nextBlockWallMs) {
      const blockAt = state.nextBlockWallMs;
      state.nextBlockWallMs += state.blockIntervalMs;
      produceBlock(blockAt);
    }
  };

  const recordSign = (
    module: 'v6' | 'v7',
    opts: { fee: unknown; nonce: unknown; functionName: string; functionArgs: unknown[]; postConditions: unknown; postConditionMode: unknown },
    cvToString: (cv: unknown) => string,
  ): void => {
    const argsText = opts.functionArgs.map((arg) => cvToString(arg));
    const last = argsText[argsText.length - 1] ?? '';
    const match = /u(\d+)/.exec(last);
    const fee = Number(opts.fee);
    const nonce = Number(opts.nonce);
    state.signs.push({
      module,
      atMs: state.wallMs,
      fee,
      nonce,
      functionName: opts.functionName,
      argsText,
      postConditions: opts.postConditions,
      postConditionMode: opts.postConditionMode,
      deadlineSec: match ? Number(match[1]) : NaN,
    });
    state.pendingSign = {
      fee,
      nonce,
      deadlineSec: match ? Number(match[1]) : NaN,
      atMs: state.wallMs,
      signIndex: state.signs.length - 1,
    };
  };

  const broadcast = (): { txid: string } | { error: string; reason: string } => {
    const sign = state.pendingSign;
    if (!sign) throw new Error('broadcast without a sign');
    state.pendingSign = null;
    if (state.mined.has(sign.nonce)) {
      // The original was mined while the replacement was being built; a real
      // node rejects the same nonce. submitWithConfirmation must re-check.
      state.holdStatusFor = null;
      return { error: 'ConflictingNonceInMempool', reason: 'nonce already used' };
    }
    for (const tx of state.txs.values()) {
      if (tx.nonce === sign.nonce && tx.status === 'pending') {
        tx.status = 'dropped_replace_by_fee';
        tx.reason = 'replaced by a higher fee at the same nonce';
      }
    }
    const id = (++state.txSeq).toString(16).padStart(64, '0');
    const tx: SimTx = {
      id,
      nonce: sign.nonce,
      fee: sign.fee,
      deadlineSec: sign.deadlineSec,
      executionCost: state.executionCost,
      status: 'pending',
      signIndex: sign.signIndex,
    };
    state.txs.set(id, tx);
    state.broadcastTxs.push({ id, fee: sign.fee, nonce: sign.nonce });
    // Optional: pretend the status endpoint keeps returning "pending" for the
    // original even after it is mined, until a conflicting resubmit arrives.
    if (state.holdFirstTx && state.broadcastTxs.length === 1) state.holdStatusFor = id;
    return { txid: id };
  };

  const statusOf = (id: string): { tx_status: string; reason?: string } => {
    state.statusCalls += 1;
    advance(state.pollStepMs);
    if (state.statusCalls <= state.failStatusCalls) throw new Error('status lookup failed: 503');
    const tx = state.txs.get(id);
    if (!tx) return { tx_status: 'not_found' };
    if (state.holdStatusFor === id) return { tx_status: 'pending' };
    return { tx_status: tx.status, ...(tx.reason ? { reason: tx.reason } : {}) };
  };

  return { state, reset, recordSign, broadcast, statusOf };
});

// Signing and broadcasting are stubbed per module; the deadline is read back out
// of the Clarity value that would have been signed.
vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof actual.makeContractCall>[0]) => {
      h.recordSign('v7', opts as never, (cv) => actual.cvToString(cv as never));
      return {};
    },
    broadcastTransaction: async () => h.broadcast(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof actual.makeContractCall>[0]) => {
      h.recordSign('v6', opts as never, (cv) => actual.cvToString(cv as never));
      return {};
    },
    broadcastTransaction: async () => h.broadcast(),
  };
});

// Only the tx-status endpoint is faked. Every status call advances the wall
// clock by one poll step and produces any blocks that have come due.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const match = /\/extended\/v1\/tx\/0x([0-9a-f]+)/.exec(String(url));
      if (!match) return {};
      try {
        return h.statusOf(match[1]);
      } finally {
        // Time passes even when the lookup fails, or the retry window never ends.
        vi.setSystemTime(h.state.wallMs);
      }
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 7;
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = () => Math.floor(T0 / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [
      {
        binId: 500,
        offset: 0,
        xAmount: BigInt(1_000_000),
        yAmount: BigInt(1_000_000),
        minDlp: BigInt(1),
        maxXFee: BigInt(0),
        maxYFee: BigInt(0),
      },
    ],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
  );

const swapCall = () =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1_000_000),
      minReceived: BigInt(980_000),
      xForY: true,
      maxSteps: 8,
      deadline: preparedDeadline(),
    },
    SIGNER,
  );

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 480 + i,
      amount: BigInt(10_000),
      minX: BigInt(100),
      minY: BigInt(100),
    })),
    SIGNER,
    { deadline: preparedDeadline() },
  );

type SubmitFn = (call: never, ctx: { address: string; nonce: number; fee: bigint }) => Promise<string>;

const drive = async (call: unknown, submit: SubmitFn) =>
  submitWithConfirmation(
    (fee) => submit(call as never, { address: SIGNER, nonce: NONCE, fee }),
    BigInt(50_000),
    'audit',
  );

const liquiditySubmit: SubmitFn = (call, ctx) => broadcastLiquidity(call, ctx);
const swapSubmit: SubmitFn = (call, ctx) => signAndBroadcast(call, ctx);

const expectFreshDeadlineOnEverySign = (): void => {
  expect(h.state.signs.length).toBeGreaterThan(0);
  for (const sign of h.state.signs) {
    // The whole point of PR #14: deadline == this signature's own sign time + TTL.
    expect(sign.deadlineSec).toBe(Math.floor(sign.atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
  }
};

const expectUnchangedAcrossBumps = (preparedArgsText: string[]): void => {
  const first = h.state.signs[0];
  for (const sign of h.state.signs) {
    // nonce and fee are checked per test; amount, slippage bounds and every other
    // argument except the trailing deadline must be byte-identical.
    expect(sign.nonce).toBe(NONCE);
    expect(sign.argsText.slice(0, -1)).toEqual(preparedArgsText.slice(0, -1));
    expect(sign.postConditions).toEqual(first.postConditions);
    expect(sign.postConditionMode).toBe(first.postConditionMode);
  }
};

const expectSingleTerminal = (): void => {
  expect(h.state.terminal).toHaveLength(1);
  const ids = new Set(h.state.terminal.map((t) => t.id));
  expect(ids.size).toBe(1);
  expect(h.state.mined.size).toBe(1);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  h.reset(T0);
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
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
  Object.assign(CONFIG, saved);
});

describe('add liquidity: original + three fee bumps', () => {
  it('every signature carries a fresh 120s deadline and the rest of the call is unchanged', async () => {
    const call = addCall();
    const prepared = call.functionArgs.map((a) => v7.cvToString(a));
    h.state.congestionFee = 400_000;
    h.state.congestionUntilMs = T0 + 400_000;

    const res = await drive(call, liquiditySubmit);

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(3);
    expect(h.state.signs.map((s) => s.fee)).toEqual([50_000, 75_000, 112_500, 150_000]);
    expect(h.state.signs.every((s) => s.functionName === 'add-relative-liquidity-same-multi')).toBe(true);
    expectFreshDeadlineOnEverySign();
    expectUnchangedAcrossBumps(prepared);
    for (const sign of h.state.signs) expect(sign.fee).toBeLessThanOrEqual(CONFIG.MAX_TX_FEE_USTX);
    expectSingleTerminal();
  });
});

describe('swap: original + three fee bumps', () => {
  it('swaps signed through signAndBroadcast get a fresh deadline on every bump', async () => {
    const call = swapCall();
    const prepared = call.functionArgs.map((a) => v6.cvToString(a));
    h.state.congestionFee = 400_000;
    h.state.congestionUntilMs = T0 + 400_000;

    const res = await drive(call, swapSubmit);

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(3);
    expect(h.state.signs.map((s) => s.fee)).toEqual([50_000, 75_000, 112_500, 150_000]);
    expect(h.state.signs.every((s) => s.functionName.startsWith('swap-'))).toBe(true);
    expectFreshDeadlineOnEverySign();
    expectUnchangedAcrossBumps(prepared);
    expectSingleTerminal();
  });
});

describe('withdrawals', () => {
  it('small (1-bin) withdrawal survives three bumps with fresh deadlines', async () => {
    const call = withdrawCall(1);
    const prepared = call.functionArgs.map((a) => v7.cvToString(a));
    h.state.congestionFee = 400_000;
    h.state.congestionUntilMs = T0 + 400_000;

    const res = await drive(call, liquiditySubmit);

    expect(res.ok).toBe(true);
    expect(res.bumps).toBe(3);
    expect(h.state.signs).toHaveLength(4);
    expectFreshDeadlineOnEverySign();
    expectUnchangedAcrossBumps(prepared);
    expectSingleTerminal();
  });

  it('large (40-bin) withdrawal needs the third bump and succeeds when clocks agree', async () => {
    const call = withdrawCall(40);
    const prepared = call.functionArgs.map((a) => v7.cvToString(a));
    // A 40-bin withdraw costs more to execute, so it only clears at the 0.15 STX
    // bump -- exactly the transaction the old code re-signed with an expired
    // deadline.
    h.state.executionCost = 120_000;

    const res = await drive(call, liquiditySubmit);

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(3);
    expect(h.state.signs).toHaveLength(4);
    expectFreshDeadlineOnEverySign();
    expectUnchangedAcrossBumps(prepared);
    expectSingleTerminal();
  });

  it('large withdrawal with chain clock ahead: the deadline still bites (recurrence)', async () => {
    const call = withdrawCall(40);
    h.state.executionCost = 120_000;
    h.state.skewMs = 90_000; // chain time is 90s ahead of the bot's wall clock
    h.state.congestionFee = 400_000;
    h.state.congestionUntilMs = T0 + 400_000;

    const res = await drive(call, liquiditySubmit);

    // Every signature did get deadline = sign time + 120s: PR #14 works as
    // designed. But the last bump was signed at T+360s (deadline T+480s wall,
    // T+570s chain) and only mined at chain T+495s after the fee spike cleared,
    // so the router aborted it with u5009.
    expectFreshDeadlineOnEverySign();
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(res.bumps).toBe(3);
    const terminal = h.state.terminal[0];
    expect(terminal.deadlineSec).toBe(Math.floor((T0 + 360_000) / 1000) + 120);
    expect(terminal.blockTimeSec).toBeGreaterThan(terminal.deadlineSec);
    expect(h.state.txs.get(terminal.id)?.reason).toContain('u5009');
  });

  it('control: same congestion without clock skew mines the last bump in time', async () => {
    const call = withdrawCall(40);
    h.state.executionCost = 120_000;
    h.state.congestionFee = 400_000;
    h.state.congestionUntilMs = T0 + 400_000;

    const res = await drive(call, liquiditySubmit);

    expect(res.ok).toBe(true);
    expect(res.bumps).toBe(3);
    expect(h.state.terminal[0].blockTimeSec).toBeLessThanOrEqual(h.state.terminal[0].deadlineSec);
  });
});

describe('retry lifecycle edge cases', () => {
  it('original confirms while a bump is in flight: one success, no duplicate result', async () => {
    const call = withdrawCall(1);
    // The original only clears at T+105s (fee spike below the base fee until
    // then) and is mined while the client is still polling.
    h.state.congestionFee = 100_000;
    h.state.congestionUntilMs = T0 + 100_000;

    // The status endpoint lags: it keeps reporting the mined original as
    // pending until the replacement is attempted, which then hits used-nonce.
    h.state.holdFirstTx = true;
    const res = await drive(call, liquiditySubmit);

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    expect(res.txId).toBe(`0x${h.state.broadcastTxs[0].id}`);
    // Minor reporting wrinkle: fee is the attempted 0.075 STX bump, not the
    // 0.05 STX the mined original actually paid.
    expect(res.fee).toBe(BigInt(75_000));
    expectSingleTerminal();
  });

  it('status lookup failure: transient 503s are retried without a needless bump', async () => {
    const call = swapCall();
    h.state.failStatusCalls = 5;

    const res = await drive(call, swapSubmit);

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(0);
    expect(h.state.signs).toHaveLength(1);
    expectSingleTerminal();
  });

  it('status outage for a whole window reports rbf_resubmit_failed while the chain has a success', async () => {
    const call = swapCall();
    // Every lookup fails for the first 130 calls: the whole first confirmation
    // window, the bump attempt and the two-call re-check.
    h.state.failStatusCalls = 130;

    const res = await drive(call, swapSubmit);
    expect(res.ok).toBe(false);
    expect(res.status).toBe('rbf_resubmit_failed');
    // The original actually mined at T+15s; the client could not see it.
    expect(h.state.terminal).toHaveLength(1);
    expect(h.state.terminal[0].status).toBe('success');
  });

  it('wall clock far behind chain time: a freshly signed tx is born expired', async () => {
    const call = swapCall();
    h.state.skewMs = 180_000; // chain 3 minutes ahead

    const res = await drive(call, swapSubmit);

    expectFreshDeadlineOnEverySign();
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(res.bumps).toBe(0);
    expect(h.state.terminal[0].blockTimeSec).toBeGreaterThan(h.state.terminal[0].deadlineSec);
  });

  it('fee cap exhaustion: stops at the cap with timeout_max_fee and never overpays', async () => {
    const call = swapCall();
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 100_000 });
    h.state.executionCost = 400_000; // market never clears at or below the cap

    const res = await drive(call, swapSubmit);

    expect(res.ok).toBe(false);
    expect(res.status).toBe('timeout_max_fee');
    expect(res.bumps).toBe(2);
    expect(h.state.signs.map((s) => s.fee)).toEqual([50_000, 75_000, 100_000]);
    expect(h.state.signs.every((s) => s.fee <= CONFIG.MAX_TX_FEE_USTX)).toBe(true);
    expectFreshDeadlineOnEverySign();
    expect(h.state.terminal).toHaveLength(0);
  });
});

describe('prepared call immutability', () => {
  it('a bumped run never mutates the prepared deadline or arguments', async () => {
    const call = withdrawCall(1);
    const before = call.functionArgs.map((a) => v7.cvToString(a));
    const deadlineBefore = before[before.length - 1];
    h.state.congestionFee = 400_000;
    h.state.congestionUntilMs = T0 + 400_000;

    await drive(call, liquiditySubmit);

    const after = call.functionArgs.map((a) => v7.cvToString(a));
    expect(after).toEqual(before);
    expect(after[after.length - 1]).toBe(deadlineBefore);
    expect(h.state.signs[0].argsText[0]).toBe(before[0]);
  });
});
