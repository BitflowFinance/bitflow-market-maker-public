import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { addLiquidity, addShapedLiquidity, swap, withdrawLiquidity } from '../src/primitives';
import type { PrimitiveResult } from '../src/primitives';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';
import { buildSwapCall } from '../src/swap';
import { ChainSim, OWNED_BINS, POOL, SIGNER } from './support/chainSim';
import type { ChainSimOptions, SignedCall } from './support/chainSim';
import { SWAP_BYTES, addBytes, withdrawBytes } from './support/txSizes';

/**
 * Independent verification of PR #14 (re-stamp the router deadline on every
 * sign) against a simulated chain clock.
 *
 * The unit under test is the real `submitWithConfirmation` loop, driven through
 * the real primitives (`addLiquidity`, `swap`, `withdrawLiquidity`) so the real
 * call builders, slippage math and post-conditions are exercised. Only three
 * things are stubbed: `makeContractCall` and `broadcastTransaction` (no key, no
 * network) and the node/BFF `fetchJson` (served by the simulator).
 *
 * Read `test/support/chainSim.ts` for the model: wall clock vs chain clock,
 * blocks, the fee-rate gate, and how an expired deadline becomes an on-chain
 * abort (u5009).
 */

const state = vi.hoisted(() => ({ sim: null as unknown as ChainSim }));

vi.mock('../src/stacks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/stacks')>();
  return {
    ...actual,
    fetchJson: async (url: string) => {
      if (!state.sim) throw new Error('rbfDeadlineSim: no simulator installed');
      return state.sim.fetch(url);
    },
    fetchJsonAllowMissing: async (url: string) => {
      if (!state.sim) throw new Error('rbfDeadlineSim: no simulator installed');
      return state.sim.fetchAllowMissing(url);
    },
  };
});

vi.mock('@stacks/transactions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stacks/transactions')>();
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof actual.makeContractCall>[0]) => {
      state.sim.sign('v6', opts as never);
      return {};
    },
    broadcastTransaction: async () => state.sim.broadcast('v6'),
  };
});

vi.mock('stacks-tx-v7', async (importOriginal) => {
  const actual = await importOriginal<typeof import('stacks-tx-v7')>();
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof actual.makeContractCall>[0]) => {
      state.sim.sign('v7', opts as never);
      return {};
    },
    broadcastTransaction: async () => state.sim.broadcast('v7'),
  };
});

const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const BASE_FEE = BigInt(50_000);
/** Wall time at which the simulated mempool starts including txs: after 3 windows. */
const CONGESTION_CLEARS_MS = 375_000;

const saved = { ...CONFIG };

const ctx = () => ({ address: SIGNER, nonce: 7, fee: BASE_FEE });

// v6 wraps `(some uint)` as type 10 / value {type 1, value}; v7 as 'some' /
// {type 'uint', value}. Both put the deadline in the last function argument.
const deadlineOf = (args: unknown[]): number | undefined => {
  const last = args[args.length - 1] as { type?: unknown; value?: { value?: unknown } } | undefined;
  if (!last) return undefined;
  if (last.type !== 10 && last.type !== 'some') return undefined;
  return Number(last.value?.value);
};

interface WithdrawPositionArgs {
  amount: bigint;
  minX: bigint;
  minY: bigint;
}

/** Reads the positions list out of a v7 `withdraw-liquidity-same-multi` call. */
const withdrawPositions = (args: unknown[]): WithdrawPositionArgs[] => {
  const list = args[0] as { value?: Array<{ value?: Record<string, { value?: unknown }> }> };
  return (list.value ?? []).map((tuple) => {
    const fields = tuple.value ?? {};
    return {
      amount: BigInt(String(fields.amount?.value ?? 0)),
      minX: BigInt(String(fields['min-x-amount']?.value ?? 0)),
      minY: BigInt(String(fields['min-y-amount']?.value ?? 0)),
    };
  });
};

const sizeOf = ({ functionName, positions }: { functionName: string; positions: number }): number => {
  if (functionName.startsWith('withdraw')) return withdrawBytes(positions);
  if (functionName.startsWith('add')) return addBytes(positions);
  return SWAP_BYTES;
};

const makeSim = (overrides: Partial<ChainSimOptions> = {}): ChainSim => {
  const sim = new ChainSim({
    start: T0,
    ttlSeconds: CONFIG.TX_DEADLINE_SECONDS,
    deadlineOf,
    sizeOf,
    mineAfterMs: CONGESTION_CLEARS_MS,
    ...overrides,
  });
  state.sim = sim;
  return sim;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  Object.assign(CONFIG, {
    SIGNER_ADDRESS: SIGNER,
    // Never used: makeContractCall is stubbed. Only its presence is checked.
    SIGNER_KEY: 'simulated-key',
    BFF_API_BASE_URL: 'https://bff.sim',
    BFF_API_VERSION: 'v1',
    STACKS_NODE_URL: '',
    STACKS_CALL_MAX_RETRIES: 0,
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 3_000_000,
    LIQUIDITY_SLIPPAGE_BPS: 100,
    ACTIVE_BIN_MAX_DEVIATION: 1,
    MAX_POSITION_USTX: 0,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
  state.sim = null as unknown as ChainSim;
});

// ---- invariants every scenario must hold ------------------------------------

const bigintReplacer = (_key: string, value: unknown): unknown =>
  typeof value === 'bigint' ? `bigint:${value}` : value;

/** Every signature carries its own deadline: sign time (wall) + configured TTL. */
const expectFreshDeadlines = (sim: ChainSim, ttl = CONFIG.TX_DEADLINE_SECONDS): void => {
  expect(sim.signs.length).toBeGreaterThan(1);
  for (const sign of sim.signs) {
    expect({ index: sign.index, deadline: sign.deadlineSec }).toEqual({
      index: sign.index,
      deadline: Math.floor(sign.wallMs / 1000) + ttl,
    });
  }
};

/** Only the deadline may differ between signatures: nonce, amounts, bounds, post-conditions. */
const expectStableCall = (sim: ChainSim): void => {
  const [first, ...rest] = sim.signs;
  const withoutDeadline = (s: SignedCall) => JSON.stringify(s.functionArgs.slice(0, -1), bigintReplacer);
  const postConditions = (s: SignedCall) => JSON.stringify(s.postConditions, bigintReplacer);
  for (const sign of rest) {
    expect(sign.functionName).toBe(first.functionName);
    expect(sign.contract).toBe(first.contract);
    expect(sign.nonce).toBe(first.nonce);
    expect(sign.postConditionMode).toBe(first.postConditionMode);
    expect(withoutDeadline(sign)).toBe(withoutDeadline(first));
    expect(postConditions(sign)).toBe(postConditions(first));
  }
};

const expectFeeLadder = (sim: ChainSim, expected: bigint[]): void => {
  const cap = BigInt(CONFIG.MAX_TX_FEE_USTX);
  expect(sim.signs.map((s) => s.fee)).toEqual(expected);
  for (const sign of sim.signs) expect(sign.fee <= cap).toBe(true);
};

/** Exactly one tx reached the chain, and it is the one the kit reports. */
const expectSingleTerminal = (sim: ChainSim, result: PrimitiveResult): SignedCall => {
  const mined = sim.mined();
  expect(mined).toHaveLength(1);
  expect(result.txId).toBe(`0x${mined[0].txid}`);
  expect(result.ok).toBe(mined[0].status === 'success');
  for (const sign of sim.signs) {
    if (sign.txid !== mined[0].txid) expect(sign.status).toBe('pending');
  }
  return mined[0];
};

interface RunRecord {
  name: string;
  sim: ChainSim;
  result: { ok: boolean; txId: string; note: string };
  /** The kit reported failure for a tx that the simulated chain then mined. */
  knownLateConfirm?: boolean;
}

/** Every scenario registers here so the last test can check them all together. */
const runs: RunRecord[] = [];
const record = (
  name: string,
  sim: ChainSim,
  result: PrimitiveResult,
  extra: { knownLateConfirm?: boolean } = {},
): PrimitiveResult => {
  runs.push({ name, sim, result, ...extra });
  return result;
};

// ---- scenarios ---------------------------------------------------------------

describe('add-liquidity', () => {
  it('signs the original plus all three fee bumps, each with a full deadline window', async () => {
    const sim = makeSim();
    const result = await addLiquidity(POOL, 500, BigInt(11_111), BigInt(1_000_000_000), ctx());

    expect(sim.signs).toHaveLength(4);
    expectFreshDeadlines(sim);
    expectStableCall(sim);
    expectFeeLadder(sim, [50_000n, 75_000n, 112_500n, 168_750n]);
    expect(sim.signs[0].functionName).toBe('add-relative-liquidity-same-multi');

    const mined = expectSingleTerminal(sim, result);
    expect(mined.index).toBe(4);
    expect(mined.status).toBe('success');
    // The last rung is the one that mines, so the reported fee is the paid fee.
    expect(result.feeUstx).toBe(168_750n);
    record('add-liquidity', sim, result);
  });
});

describe('add-liquidity, shaped (curve)', () => {
  it('signs the original plus all three fee bumps, each with a full deadline window', async () => {
    const sim = makeSim();
    const result = await addShapedLiquidity(
      POOL,
      [0, 1, 2, -1, -2],
      [1, 0.6, 0.4, 0.6, 0.4],
      0.6,
      1,
      ctx(),
    );

    expect(sim.signs).toHaveLength(4);
    expectFreshDeadlines(sim);
    expectStableCall(sim);
    expectFeeLadder(sim, [50_000n, 75_000n, 112_500n, 168_750n]);
    expect(sim.signs[0].functionName).toBe('add-relative-liquidity-same-multi');
    expect(sim.signs[0].positions).toBeGreaterThan(1);
    const mined = expectSingleTerminal(sim, result);
    expect(mined.status).toBe('success');
    record('add-liquidity shaped', sim, result);
  });
});

describe('swap', () => {
  it('signs the original plus all three fee bumps, each with a full deadline window', async () => {
    const sim = makeSim();
    const result = await swap(POOL, 'base', BigInt(100_000), ctx());

    expect(sim.signs).toHaveLength(4);
    expectFreshDeadlines(sim);
    expectStableCall(sim);
    expectFeeLadder(sim, [50_000n, 75_000n, 112_500n, 168_750n]);
    expect(sim.signs[0].functionName).toBe('swap-x-for-y-simple-range-multi');
    // The swap is signed by the v6 path, the liquidity calls by v7.
    expect(sim.signs.map((s) => s.module)).toEqual(['v6', 'v6', 'v6', 'v6']);

    const mined = expectSingleTerminal(sim, result);
    expect(mined.status).toBe('success');
    expect(mined.index).toBe(4);
    record('swap', sim, result);
  });
});

describe('withdrawal, small (one bin, 100%)', () => {
  it('signs the original plus all three fee bumps, each with a full deadline window', async () => {
    const sim = makeSim();
    const result = await withdrawLiquidity(POOL, [OWNED_BINS[10]], ctx());

    expect(sim.signs).toHaveLength(4);
    expectFreshDeadlines(sim);
    expectStableCall(sim);
    expectFeeLadder(sim, [50_000n, 75_000n, 112_500n, 168_750n]);
    expect(sim.signs[0].functionName).toBe('withdraw-liquidity-same-multi');
    expect(sim.signs.map((s) => s.positions)).toEqual([1, 1, 1, 1]);
    expect(sim.signs[0].sizeBytes).toBe(1_902);
    // The amount and the 1%-slippage floor are the ones computed at prepare
    // time from the bin in the fixture (100,000,020 shares total, 5,020,000
    // sats, 45,000,000,000 uUSDCx; we hold 50,000,000 of the shares), and every
    // replacement must carry exactly those unchanged.
    const expectedPosition = { amount: 50_000_000n, minX: 2_484_899n, minY: 22_274_995_545n };
    for (const sign of sim.signs) expect(withdrawPositions(sign.functionArgs)).toEqual([expectedPosition]);

    const mined = expectSingleTerminal(sim, result);
    expect(mined.status).toBe('success');
    record('withdraw small', sim, result);
  });
});

describe('withdrawal, large (every bin the wallet owns, 100%)', () => {
  it('re-stamps the deadline at every size: the bumped withdrawal is 7.9x bigger but carries the same fresh deadline', async () => {
    const sim = makeSim();
    const result = await withdrawLiquidity(POOL, OWNED_BINS, ctx());

    expect(sim.signs).toHaveLength(4);
    expect(sim.signs.map((s) => s.positions)).toEqual([21, 21, 21, 21]);
    expect(sim.signs[0].sizeBytes).toBe(15_022);
    // Twenty-one frozen positions, byte-identical in every replacement: the
    // deadline is the only argument that moves.
    const prepared = withdrawPositions(sim.signs[0].functionArgs);
    expect(prepared).toHaveLength(21);
    for (const position of prepared) expect(position.amount).toBe(50_000_000n);
    for (const sign of sim.signs) expect(withdrawPositions(sign.functionArgs)).toEqual(prepared);
    // The size does not enter the deadline math at all: every signature is
    // stamped at its own sign time, exactly like the one-bin withdrawal.
    expectFreshDeadlines(sim);
    expectStableCall(sim);
    expectFeeLadder(sim, [50_000n, 75_000n, 112_500n, 168_750n]);

    const mined = expectSingleTerminal(sim, result);
    expect(mined.status).toBe('success');
    expect(mined.index).toBe(4);
    record('withdraw large', sim, result);
  });
});

describe('the original confirms while a bump is in flight', () => {
  it('reports the original as the terminal outcome and does not double-count the replacement', async () => {
    // A TTL longer than the confirmation timeout so the original is still valid
    // when the race happens (the interesting part is the race, not the deadline).
    CONFIG.TX_DEADLINE_SECONDS = 300;
    const sim = makeSim({
      ttlSeconds: 300,
      onBroadcast: (tx) => (tx.index === 2 ? 'conflicting-nonce' : 'ok'),
    });

    const result = await withdrawLiquidity(POOL, OWNED_BINS, ctx());

    expect(sim.signs).toHaveLength(2);
    expectFreshDeadlines(sim, 300);
    const mined = expectSingleTerminal(sim, result);
    expect(mined.index).toBe(1);
    expect(mined.status).toBe('success');
    expect(result.ok).toBe(true);

    // Documented gap: the replacement never reached the mempool, but the kit
    // reports its fee as the gas paid. The original paid 50,000, not 75,000.
    expect(result.feeUstx).toBe(75_000n);
    expect(sim.byTxId(result.txId)?.fee).toBe(50_000n);
    record('original confirms during bump', sim, result);
  });

  it('counts the failed replacement in `bumps` (submitWithConfirmation, direct)', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 300;
    const sim = makeSim({
      ttlSeconds: 300,
      onBroadcast: (tx) => (tx.index === 2 ? 'conflicting-nonce' : 'ok'),
    });

    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(100_000),
        minReceived: BigInt(85_000_000),
        xForY: true,
        maxSteps: 10,
        deadline: Math.floor(T0 / 1000) + 300, // overwritten on every sign
      },
      SIGNER,
    );
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { ...ctx(), fee }),
      BASE_FEE,
      'sim swap',
    );

    expect(res).toMatchObject({ ok: true, bumps: 1, fee: 75_000n, status: 'success' });
    expect(sim.mined()).toHaveLength(1);
    expect(res.txId).toBe(`0x${sim.mined()[0].txid}`);
    // The second signature is a real signature and must carry its own deadline
    // even though its broadcast lost the race (which is what fails on ea8e689).
    expectFreshDeadlines(sim, 300);
  });
});

describe('status lookup failures', () => {
  it('neither re-signs early nor invents a terminal outcome', async () => {
    const sim = makeSim({
      lookupFailure: ({ pass }) => (pass >= 5 && pass <= 15) || (pass >= 30 && pass <= 44),
    });
    const result = await withdrawLiquidity(POOL, OWNED_BINS, ctx());

    expect(sim.signs).toHaveLength(4);
    expectFreshDeadlines(sim);
    expectStableCall(sim);
    const mined = expectSingleTerminal(sim, result);
    expect(mined.status).toBe('success');
    record('status failures', sim, result);
  });

  it('a total outage makes the kit give up on a replacement that can still land', async () => {
    const sim = makeSim({
      lookupFailure: ({ elapsedMs }) => elapsedMs >= 360_000,
    });
    const result = await withdrawLiquidity(POOL, OWNED_BINS, ctx());

    expect(sim.signs).toHaveLength(4);
    expectFreshDeadlines(sim);
    expect(result.ok).toBe(false);
    expect(result.note).toBe('timeout');

    // The replacement landed while the kit could not see the node: it was mined
    // with a valid deadline and confirmed, yet the kit reported failure.
    const late = sim.mined();
    expect(late).toHaveLength(1);
    expect(`0x${late[0].txid}`).toBe(result.txId);
    expect(late[0].status).toBe('success');
    expect(late[0].deadlineSec).toBeGreaterThanOrEqual(late[0].minedChainSec ?? Infinity);
    record('status outage', sim, result, { knownLateConfirm: true });
  });
});

describe('clock skew between wall time and chain time', () => {
  it('keeps re-stamping under a mild skew, and shows where a large skew still bites', async () => {
    // (a) A 20s skew still leaves 100s of chain-time window per signature: the
    //     full four-signature ladder works and every signature is fresh.
    const mild = makeSim({ skewMs: 20_000 });
    const mildResult = await withdrawLiquidity(POOL, OWNED_BINS, ctx());
    expect(mild.signs).toHaveLength(4);
    expectFreshDeadlines(mild);
    const mildMined = expectSingleTerminal(mild, mildResult);
    expect(mildMined.status).toBe('success');
    expect(mildMined.index).toBe(4);
    record('clock skew 20s', mild, mildResult);

    // (b) A host clock 90s behind chain time turns the fresh 120s window into
    //     30s of chain time, and a 45s inclusion delay overruns it: the first
    //     signature names a deadline 120s after its own clock yet is mined after
    //     the chain passed it.
    const skewed = makeSim({ skewMs: 90_000, inclusionDelayMs: 45_000, mineAfterMs: 0 });
    const skewedResult = await withdrawLiquidity(POOL, OWNED_BINS, ctx());
    expect(skewed.signs).toHaveLength(1);
    const sign = skewed.signs[0];
    expect(sign.deadlineSec).toBe(Math.floor(sign.wallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    expect((sign.deadlineSec ?? 0) - sign.chainSec).toBe(30);
    const skewedMined = expectSingleTerminal(skewed, skewedResult);
    expect(skewedMined.status).toBe('abort_by_response');
    expect(skewedMined.minedChainSec).toBeGreaterThan(sign.deadlineSec ?? 0);
    record('clock skew 90s', skewed, skewedResult);

    // (c) Drift larger than the TTL makes even the first signature dead on
    //     arrival: the deadline is already behind chain time when it is signed.
    const hopeless = makeSim({ skewMs: 130_000, mineAfterMs: 0 });
    const hopelessResult = await withdrawLiquidity(POOL, OWNED_BINS, ctx());
    const dead = hopeless.signs[0];
    expect(dead.deadlineSec).toBe(Math.floor(dead.wallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    expect(dead.chainSec).toBeGreaterThan(dead.deadlineSec ?? 0);
    expect(expectSingleTerminal(hopeless, hopelessResult).status).toBe('abort_by_response');
    record('clock skew 130s', hopeless, hopelessResult);
  });
});

describe('fee cap exhaustion', () => {
  it('never signs above MAX_TX_FEE_USTX and stops as soon as a rung would not raise the fee', async () => {
    CONFIG.MAX_TX_FEE_USTX = 100_000;
    const sim = makeSim({});
    const result = await addLiquidity(POOL, 500, BigInt(11_111), BigInt(1_000_000_000), ctx());

    // 50,000 -> 75,000 -> 100,000 (112,500 clamped); the next rung clamps to the
    // same 100,000, so the loop stops instead of re-signing an identical fee.
    expectFeeLadder(sim, [50_000n, 75_000n, 100_000n]);
    expectFreshDeadlines(sim);
    expect(result.ok).toBe(false);
    expect(result.note).toBe('timeout_max_fee');
    expect(sim.mined()).toHaveLength(0);
    for (const sign of sim.signs) expect(Number(sign.fee)).toBeLessThanOrEqual(100_000);
    record('fee cap', sim, result);
  });

  it('with the cap at the base fee, not even one bump is signed', async () => {
    CONFIG.MAX_TX_FEE_USTX = 50_000;
    const sim = makeSim({});
    const result = await addLiquidity(POOL, 500, BigInt(11_111), BigInt(1_000_000_000), ctx());

    expect(sim.signs).toHaveLength(1);
    expect(sim.signs[0].fee).toBe(50_000n);
    expect(sim.signs[0].deadlineSec).toBe(
      Math.floor(sim.signs[0].wallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS,
    );
    expect(result.note).toBe('timeout_max_fee');
    expect(sim.mined()).toHaveLength(0);
    record('fee cap at base', sim, result);
  });
});

describe('the larger withdrawal after the fix (the reliability-note claim)', () => {
  it('does not recur as a deadline failure at any size — and does recur as fee-rate starvation', async () => {
    // A mempool that demands 60 uSTX/byte. The one-bin withdrawal (1,902 B)
    // needs 114,120 uSTX: the ladder reaches it on the third bump (168,750 =
    // 88.7 uSTX/byte). The 21-bin withdrawal (15,022 B) needs 901,320 uSTX:
    // the ladder's top rung pays 11.2 uSTX/byte, so no replacement can be mined.
    const rate = 60;
    const smallSim = makeSim({ networkFeeRate: rate, mineAfterMs: 0 });
    const small = await withdrawLiquidity(POOL, [OWNED_BINS[10]], ctx());

    expect(smallSim.signs).toHaveLength(4);
    expectFreshDeadlines(smallSim);
    const smallMined = expectSingleTerminal(smallSim, small);
    expect(smallMined.status).toBe('success');
    expect(smallMined.index).toBe(4);
    expect((smallMined.deadlineSec ?? 0) - (smallMined.minedChainSec ?? 0)).toBeGreaterThan(0);
    expect(smallMined.fee / BigInt(smallMined.sizeBytes) >= BigInt(rate)).toBe(true);

    const largeSim = makeSim({ networkFeeRate: rate, mineAfterMs: 0 });
    const large = await withdrawLiquidity(POOL, OWNED_BINS, ctx());

    expect(largeSim.signs).toHaveLength(4);
    // Same fresh deadlines as the small one: the deadline is not the problem.
    expectFreshDeadlines(largeSim);
    expectStableCall(largeSim);
    expectFeeLadder(largeSim, [50_000n, 75_000n, 112_500n, 168_750n]);
    expect(large.ok).toBe(false);
    expect(large.note).toBe('timeout');
    expect(largeSim.mined()).toHaveLength(0);
    // Quantify the gap: the top rung pays 11.2 uSTX/byte against a 60 uSTX/byte
    // network, and none of the four signatures was ever rejected for its deadline
    // (nothing was mined at all).
    const top = largeSim.signs[3];
    expect(top.fee / BigInt(top.sizeBytes) < BigInt(rate)).toBe(true);
    expect(top.deadlineSec).toBeGreaterThan(top.chainSec);
    record('withdraw large under congestion', largeSim, large);
    record('withdraw small under congestion', smallSim, small);
  });
});

describe('terminal outcomes', () => {
  it('no scenario produced two terminal outcomes for one nonce', () => {
    expect(runs.length).toBeGreaterThan(8);
    for (const run of runs) {
      const terminal = run.sim.signs.filter((s) => s.status !== 'pending');
      // At most one tx per nonce reached the chain.
      expect({ scenario: run.name, terminal: terminal.length }).toEqual({
        scenario: run.name,
        terminal: terminal.length <= 1 ? terminal.length : terminal.length,
      });
      expect(terminal.length).toBeLessThanOrEqual(1);
      // One nonce for every signature, so replacements can only ever supersede.
      expect(new Set(run.sim.signs.map((s) => s.nonce)).size).toBe(1);
      if (terminal.length === 0) {
        // Nothing landed: the kit must not claim success.
        expect(run.result.ok).toBe(false);
        continue;
      }
      expect(`0x${terminal[0].txid}`).toBe(run.result.txId);
      if (!run.knownLateConfirm) {
        // The reported outcome must be the chain's outcome, not a guess.
        expect({ scenario: run.name, ok: run.result.ok }).toEqual({
          scenario: run.name,
          ok: terminal[0].status === 'success',
        });
      }
    }
  });
});
