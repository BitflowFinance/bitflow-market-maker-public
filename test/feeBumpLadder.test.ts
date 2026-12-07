import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import {
  LiquidityCall,
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { ContractCall, signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Full-ladder verification of the PR #14 fee-bump deadline fix.
//
// Everything between the real call builders and makeContractCall is the real
// code path (builders -> broadcastLiquidity / signAndBroadcast ->
// submitWithConfirmation). Only three things are stubbed:
//   - makeContractCall (v6 + v7): captures exactly what would be signed --
//     function args, nonce, fee, post-conditions -- and when. No real signing.
//   - broadcastTransaction: hands the signed tx to the simulated chain and
//     returns its txid. No network.
//   - fetchJson (the tx-status lookup): answers from the simulated chain.
//
// The simulated chain has its own clock (wall clock + a configurable skew),
// a miner that includes a tx after a dwell time and only at or above a fee
// floor, and the router's deadline rule: a tx mined after its deadline
// argument aborts (ERR_DEADLINE_PASSED), otherwise it succeeds. A superseded
// same-nonce tx reads 'dropped_replace_by_fee', which the poller ignores.
//
// This file intentionally uses only APIs that exist both before and after
// PR #14 (the builders always took a prepare-time `deadline` and appended it
// as the last function argument), so the same suite runs against ea8e689,
// where it must fail, and against the fix, where it must pass.

const TTL = 120; // TX_DEADLINE_SECONDS in the harness config below
const TIMEOUT_MS = 120_000; // TX_CONFIRMATION_TIMEOUT_MS
const CAP = BigInt(150_000); // MAX_TX_FEE_USTX: the incident ladder's top fee
const BASE_FEE = BigInt(50_000);
const NONCE = 7;
// Each status lookup moves the wall clock on, so confirmation windows elapse.
const LOOKUP_STEP_MS = 15_000;

interface SignRecord {
  atMs: number;
  functionName: string;
  args: unknown[];
  nonce: string;
  fee: bigint;
  postConditions: unknown;
  postConditionMode: unknown;
}

interface ChainTx {
  txid: string;
  signIndex: number;
  mineAtChainMs: number; // Infinity when the miner never takes it
  revealAtChainMs: number; // when the status endpoint first reports the outcome
  status: string;
  terminal: boolean;
}

const signs: SignRecord[] = [];
const chainTxs = new Map<string, ChainTx>();
const terminalOutcomes: { txid: string; status: string }[] = [];
let broadcastAttempts = 0;

const sim = {
  skewMs: 0,
  dwellMs: Number.POSITIVE_INFINITY,
  dwellFor: null as null | ((signIndex: number) => number),
  minFeeToMine: BigInt(0),
  revealLagMs: 0,
  lookupFailures: 0,
  failBroadcastOnAttempt: -1,
};

const chainNowMs = (): number => Date.now() + sim.skewMs;

// The deadline argument is the trailing (optional uint) in every router call
// the builders produce; unwrap some(uint) in either library's value shape.
const deadlineOf = (arg: unknown): number | null => {
  let cur: unknown = arg;
  for (let depth = 0; depth < 4 && cur !== null && typeof cur === 'object'; depth++) {
    const rec = cur as { value?: unknown };
    if (typeof rec.value === 'bigint') return Number(rec.value);
    cur = rec.value;
  }
  return null;
};

const registerBroadcast = (signIndex: number): string => {
  const sign = signs[signIndex];
  const txid = (signIndex + 1).toString(16).padStart(64, '0');
  const dwell = sim.dwellFor ? sim.dwellFor(signIndex) : sim.dwellMs;
  const mineAtChainMs =
    sign.fee >= sim.minFeeToMine ? sign.atMs + sim.skewMs + dwell : Number.POSITIVE_INFINITY;
  chainTxs.set(txid, {
    txid,
    signIndex,
    mineAtChainMs,
    revealAtChainMs: mineAtChainMs + sim.revealLagMs,
    status: 'pending',
    terminal: false,
  });
  return txid;
};

// One status lookup against the simulated chain.
const chainLookup = (txid: string): { tx_status: string } => {
  const tx = chainTxs.get(txid);
  if (!tx) return { tx_status: 'pending' };
  if (tx.terminal) return { tx_status: tx.status };
  // A same-nonce sibling reached a terminal state first: this one is dropped.
  for (const other of chainTxs.values()) {
    if (other !== tx && other.terminal && signs[other.signIndex].nonce === signs[tx.signIndex].nonce) {
      tx.status = 'dropped_replace_by_fee';
      return { tx_status: tx.status };
    }
  }
  const now = chainNowMs();
  if (now < tx.revealAtChainMs) return { tx_status: 'pending' };
  // Mined at mineAtChainMs; the router compares the deadline to chain time at
  // inclusion, not to when anyone happened to look.
  const deadlineSec = deadlineOf(signs[tx.signIndex].args[signs[tx.signIndex].args.length - 1]);
  tx.status =
    deadlineSec !== null && Math.floor(tx.mineAtChainMs / 1000) > deadlineSec
      ? 'abort_by_response'
      : 'success';
  tx.terminal = true;
  terminalOutcomes.push({ txid, status: tx.status });
  return { tx_status: tx.status };
};

const captureSign = (opts: {
  functionName: string;
  functionArgs: unknown[];
  nonce: unknown;
  fee: unknown;
  postConditions: unknown;
  postConditionMode: unknown;
}): Promise<unknown> => {
  signs.push({
    atMs: Date.now(),
    functionName: opts.functionName,
    args: opts.functionArgs,
    nonce: String(opts.nonce),
    fee: BigInt(opts.fee as bigint),
    postConditions: opts.postConditions,
    postConditionMode: opts.postConditionMode,
  });
  return Promise.resolve({});
};

const fakeBroadcast = (): Promise<{ txid: string }> => {
  broadcastAttempts += 1;
  if (broadcastAttempts === sim.failBroadcastOnAttempt) {
    // The nonce is already consumed on-chain (the original confirmed in the
    // gap), so the node refuses the replacement outright.
    return Promise.reject(new Error('ConflictingNonceInQueue'));
  }
  return Promise.resolve({ txid: registerBroadcast(signs.length - 1) });
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: (opts: Parameters<typeof captureSign>[0]) => captureSign(opts),
    broadcastTransaction: () => fakeBroadcast(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: (opts: Parameters<typeof captureSign>[0]) => captureSign(opts),
    broadcastTransaction: () => fakeBroadcast(),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      // The clock moves even when the lookup fails: a dead status endpoint
      // does not stop the confirmation window from running out.
      vi.setSystemTime(Date.now() + LOOKUP_STEP_MS);
      if (sim.lookupFailures > 0) {
        sim.lookupFailures -= 1;
        throw new Error('status lookup failed: 503 from the node');
      }
      const txid = url.split('/tx/').pop()?.replace(/^0x/, '') ?? '';
      return chainLookup(txid);
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (ms: number): number => Math.floor(ms / 1000) + TTL;
const preparedDeadline = (): number => deadlineAt(T0);

const addCall = (): LiquidityCall =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
  );

const swapCall = (): ContractCall =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1000),
      minReceived: BigInt(900),
      xForY: true,
      maxSteps: 10,
      deadline: preparedDeadline(),
    },
    SIGNER,
  );

const withdrawCall = (bins: number): LiquidityCall => {
  const positions = Array.from({ length: bins }, (_, i) => ({
    binId: 460 + i,
    amount: BigInt(10_000) * BigInt(bins),
    minX: BigInt(900) * BigInt(bins),
    minY: BigInt(900) * BigInt(bins),
  }));
  return buildWithdrawLiquidityCall(pool(), positions, SIGNER, { deadline: preparedDeadline() });
};

const submitLiquidity = (call: LiquidityCall, label: string) =>
  submitWithConfirmation(
    (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
    BASE_FEE,
    label,
  );

const submitSwap = (call: ContractCall, label: string) =>
  submitWithConfirmation(
    (fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }),
    BASE_FEE,
    label,
  );

// The invariants PR #14 is supposed to guarantee, checked over every captured
// signature of a run: a fresh deadline per sign, and nothing else about the
// call -- nonce, amounts, slippage bounds, post-conditions -- ever changes.
const expectLadderInvariants = (
  call: { functionArgs: unknown[]; postConditions: unknown },
  expectedFees: bigint[],
) => {
  expect(signs).toHaveLength(expectedFees.length);
  const last = call.functionArgs.length - 1;
  signs.forEach((sign, i) => {
    expect(sign.fee).toBe(expectedFees[i]);
    expect(sign.fee).toBeLessThanOrEqual(CAP);
    expect(sign.nonce).toBe(String(NONCE));
    expect(sign.args).toHaveLength(call.functionArgs.length);
    // Deadline = this signature's own sign time + TTL, never the stale
    // prepare-time stamp. On ea8e689 every bump fails this line.
    expect(deadlineOf(sign.args[last])).toBe(deadlineAt(sign.atMs));
    // Every other argument is the identical value the builder produced:
    // amounts, min-out / min-dlp slippage bounds, tolerance, pool refs.
    for (let a = 0; a < last; a++) expect(sign.args[a]).toBe(call.functionArgs[a]);
    expect(sign.postConditions).toBe(call.postConditions);
  });
  // Each bump's deadline is strictly later than the prepare-time one.
  for (const sign of signs.slice(1)) {
    expect(deadlineOf(sign.args[last]) as number).toBeGreaterThan(preparedDeadline());
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  chainTxs.clear();
  terminalOutcomes.length = 0;
  broadcastAttempts = 0;
  Object.assign(sim, {
    skewMs: 0,
    dwellMs: Number.POSITIVE_INFINITY,
    dwellFor: null,
    minFeeToMine: BigInt(0),
    revealLagMs: 0,
    lookupFailures: 0,
    failBroadcastOnAttempt: -1,
  });
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: TTL,
    TX_CONFIRMATION_TIMEOUT_MS: TIMEOUT_MS,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: Number(CAP),
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe('fee-bump ladder: original + all three bumps, per call type', () => {
  const ladderFees = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)];

  it('add-liquidity: every broadcast re-stamps the deadline, nothing else moves', async () => {
    const call = addCall();
    const res = await submitLiquidity(call, 'ladder add');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: CAP });
    expectLadderInvariants(call, ladderFees);
    // Nothing ever mined, so no terminal outcome exists to duplicate.
    expect(terminalOutcomes).toHaveLength(0);
  });

  it('swap: every broadcast re-stamps the deadline, nothing else moves', async () => {
    const call = swapCall();
    const res = await submitSwap(call, 'ladder swap');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: CAP });
    expectLadderInvariants(call, ladderFees);
    expect(terminalOutcomes).toHaveLength(0);
  });

  it('small withdrawal (1 bin): every broadcast re-stamps the deadline', async () => {
    const call = withdrawCall(1);
    const res = await submitLiquidity(call, 'ladder withdraw small');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: CAP });
    expectLadderInvariants(call, ladderFees);
    expect(terminalOutcomes).toHaveLength(0);
  });

  it('large withdrawal (40 bins): every broadcast re-stamps the deadline', async () => {
    const call = withdrawCall(40);
    const res = await submitLiquidity(call, 'ladder withdraw large');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: CAP });
    expectLadderInvariants(call, ladderFees);
    expect(terminalOutcomes).toHaveLength(0);
  });

  it('a call built without a deadline passes through the ladder untouched', async () => {
    const call = buildAddLiquidityCall(
      pool(),
      [{ binId: 500, offset: 0, xAmount: BigInt(5), yAmount: BigInt(5), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
      SIGNER,
    );
    const res = await submitLiquidity(call, 'ladder no-deadline add');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const sign of signs) {
      sign.args.forEach((arg, i) => expect(arg).toBe(call.functionArgs[i]));
    }
  });
});

describe('the original confirming while a bump is in flight', () => {
  it('a late-revealed success of the original wins; exactly one terminal outcome', async () => {
    // The original is mined 100s in (inside its deadline) but the status
    // endpoint only reveals it 40s later -- after the first window closed and
    // bump 1 was already broadcast.
    sim.dwellMs = 100_000;
    sim.revealLagMs = 40_000;
    const call = addCall();
    const res = await submitLiquidity(call, 'original confirms late');
    expect(signs).toHaveLength(2); // original + bump 1
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    // The result names the original tx, not the replacement.
    expect(res.txId).toBe(`0x${(1).toString(16).padStart(64, '0')}`);
    expect(terminalOutcomes).toEqual([{ txid: (1).toString(16).padStart(64, '0'), status: 'success' }]);
  });

  it('resubmit refused because the original confirmed in the gap: recheck finds it', async () => {
    // The original is mined at +110s and revealed at +135s. The first window
    // ends at +120s unrevealed; the bump's broadcast is refused (nonce already
    // consumed), and the loop's recheck must surface the original's success
    // instead of reporting a failure.
    sim.dwellMs = 110_000;
    sim.revealLagMs = 25_000;
    sim.failBroadcastOnAttempt = 2;
    const call = withdrawCall(1);
    const res = await submitLiquidity(call, 'resubmit refused');
    expect(broadcastAttempts).toBe(2);
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(`0x${(1).toString(16).padStart(64, '0')}`);
    expect(terminalOutcomes).toEqual([{ txid: (1).toString(16).padStart(64, '0'), status: 'success' }]);
  });
});

describe('status lookup failures', () => {
  it('a failed lookup is treated as still-pending, not as a failure', async () => {
    sim.lookupFailures = 1;
    sim.dwellMs = 30_000;
    const call = swapCall();
    const res = await submitSwap(call, 'one lookup fails');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(terminalOutcomes).toHaveLength(1);
  });

  it('a whole window of failed lookups bumps once, then resolves via the bump', async () => {
    // Every lookup in the first window fails (8 lookups x 15s = the window).
    // The original never mines; the bump does, and it is the run's only
    // terminal outcome.
    sim.lookupFailures = 8;
    sim.dwellFor = (i) => (i === 0 ? Number.POSITIVE_INFINITY : 30_000);
    const call = addCall();
    const res = await submitLiquidity(call, 'window of lookup failures');
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    expect(signs).toHaveLength(2);
    expect(res.txId).toBe(`0x${(2).toString(16).padStart(64, '0')}`);
    expect(terminalOutcomes).toEqual([{ txid: (2).toString(16).padStart(64, '0'), status: 'success' }]);
  });
});

describe('clock skew between wall time and chain time', () => {
  it('chain 300s ahead: stamps are fresh in wall time yet already expired on-chain', async () => {
    // txDeadline() reads the local wall clock; the router compares against
    // chain block time. With the wall clock 300s behind the chain, even a
    // perfectly re-stamped deadline (sign time + TTL) is 180s in the chain's
    // past the moment it is signed. The ladder still runs and every stamp
    // satisfies the fix's invariant -- and the tx the chain finally mines
    // aborts on the deadline anyway.
    sim.skewMs = 300_000;
    const call = withdrawCall(1);
    const res = await submitLiquidity(call, 'skewed withdraw');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectLadderInvariants(call, [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    // Force the mempool to clear after the loop gave up: the last broadcast
    // is mined at the current chain time, far past its deadline.
    const last = signs[signs.length - 1];
    const lastTxid = (signs.length).toString(16).padStart(64, '0');
    const tx = chainTxs.get(lastTxid) as ChainTx;
    tx.mineAtChainMs = chainNowMs();
    tx.revealAtChainMs = chainNowMs();
    expect(chainLookup(lastTxid)).toEqual({ tx_status: 'abort_by_response' });
    expect(deadlineOf(last.args[last.args.length - 1]) as number).toBeLessThan(
      Math.floor(chainNowMs() / 1000),
    );
    expect(terminalOutcomes).toEqual([{ txid: lastTxid, status: 'abort_by_response' }]);
  });

  it('chain 300s behind: the same stamps gain a long effective window and confirm', async () => {
    sim.skewMs = -300_000;
    sim.dwellMs = 100_000;
    const call = swapCall();
    const res = await submitSwap(call, 'reverse-skew swap');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expect(terminalOutcomes).toHaveLength(1);
  });
});

describe('fee-cap exhaustion', () => {
  it('the ladder stops at the cap instead of signing a fee above it', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BigInt(140_000),
      'cap exhaustion',
    );
    // 140k -> 150k (capped) -> next step would not raise the fee, so the loop
    // ends as timeout_max_fee after one real bump.
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: CAP });
    expect(signs.map((s) => s.fee)).toEqual([BigInt(140_000), CAP]);
    for (const sign of signs) expect(sign.fee).toBeLessThanOrEqual(CAP);
  });

  it('a base fee already at the cap is never bumped', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      CAP,
      'already at cap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: CAP });
    expect(signs).toHaveLength(1);
  });
});

describe('the large-withdrawal question', () => {
  // Miner model for this describe only: inclusion is priced against the
  // transaction's size/cost, so the fee a miner requires grows with the bin
  // count -- 20k uSTX base + 10k per bin. The kit's fee ladder never looks at
  // the call it carries: the base fee comes from a size-blind mempool
  // percentile and every bump is capped by MAX_TX_FEE_USTX.
  const requiredFee = (bins: number): bigint => BigInt(20_000 + bins * 10_000);

  it('small withdrawal: the base fee clears the floor and it confirms unbumped', async () => {
    sim.minFeeToMine = requiredFee(1);
    sim.dwellMs = 30_000;
    const call = withdrawCall(1);
    const res = await submitLiquidity(call, 'small withdraw mining');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0, fee: BASE_FEE });
    expect(signs).toHaveLength(1);
    expect(terminalOutcomes).toHaveLength(1);
  });

  it('large withdrawal: re-stamped deadlines still lapse before inclusion', async () => {
    // 40 bins need 420k uSTX before this miner includes the tx at all; the
    // ladder tops out at the 150k cap, so no broadcast is ever taken inside
    // its window. PR #14's re-stamp holds for every signature (asserted by
    // the ladder invariants), yet when the mempool finally clears the last
    // broadcast it is mined after its fresh deadline and aborts with the
    // same ERR_DEADLINE_PASSED the fix set out to remove.
    sim.minFeeToMine = requiredFee(40);
    const call = withdrawCall(40);
    const res = await submitLiquidity(call, 'large withdraw mining');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: CAP });
    expectLadderInvariants(call, [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    expect(terminalOutcomes).toHaveLength(0);

    // Ten minutes later the mempool clears and the surviving broadcast is
    // mined -- into an abort, because its (fresh, correctly stamped)
    // deadline passed while it waited for a fee the ladder could not offer.
    vi.setSystemTime(Date.now() + 600_000);
    const lastTxid = (signs.length).toString(16).padStart(64, '0');
    const tx = chainTxs.get(lastTxid) as ChainTx;
    tx.mineAtChainMs = chainNowMs();
    tx.revealAtChainMs = chainNowMs();
    expect(chainLookup(lastTxid)).toEqual({ tx_status: 'abort_by_response' });
    expect(terminalOutcomes).toEqual([{ txid: lastTxid, status: 'abort_by_response' }]);
    // The earlier broadcasts were superseded, never terminal.
    for (const earlier of [...chainTxs.keys()].filter((id) => id !== lastTxid)) {
      expect(chainLookup(earlier)).toEqual({ tx_status: 'dropped_replace_by_fee' });
    }
  });
});
