import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of the fee-bump deadline fix (PR #14).
//
// Everything between the call builders and makeContractCall/broadcastTransaction
// is the real code path (builders -> broadcastLiquidity / signAndBroadcast ->
// submitWithConfirmation -> pollOutcome). The chain is a small simulation:
//   - a wall clock (vi fake Date) and a separate chain clock = wall + skew;
//   - a mempool keyed by nonce with replace-by-fee semantics;
//   - miners that include a tx once its fee reaches the congestion floor; the
//     router then aborts it (abort_by_response, err u5009) when the chain clock
//     has passed the deadline the tx was SIGNED with, otherwise it succeeds.
// No network, no signing, no real keys. The test only uses exports that exist
// both on ea8e689 (before the fix) and on 49d5276 (the fix), so the same file
// runs red on the old code and green on the new code.

// ---------- simulated chain ----------
type SimTx = {
  id: string;
  nonce: number;
  fee: bigint;
  deadlineSec: number | undefined;
  signedAtMs: number;
  args: unknown[];
  postConditions: unknown;
  postConditionMode: unknown;
  status: 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';
  minedAtChainSec?: number;
};

const sim = {
  txs: [] as SimTx[],
  counter: 0,
  pollStepMs: 61_000,
  skewMs: 0, // chain clock minus wall clock
  feeFloor: BigInt(0), // a tx is mined on a poll when fee >= floor
  mineableFromMs: 0, // nothing is mined before this wall time (models a congested mempool)
  failStatusLookups: new Set<number>(), // 1-based poll numbers whose lookup throws
  polls: 0,
  onBroadcast: undefined as undefined | ((tx: SimTx) => void),
  reset() {
    this.txs = [];
    this.counter = 0;
    this.pollStepMs = 61_000;
    this.skewMs = 0;
    this.feeFloor = BigInt(0);
    this.mineableFromMs = 0;
    this.failStatusLookups = new Set();
    this.polls = 0;
    this.onBroadcast = undefined;
  },
  chainSec: () => Math.floor((Date.now() + sim.skewMs) / 1000),
  mine(tx: SimTx, atChainSec = sim.chainSec()) {
    tx.minedAtChainSec = atChainSec;
    tx.status = tx.deadlineSec !== undefined && tx.minedAtChainSec > tx.deadlineSec ? 'abort_by_response' : 'success';
  },
  // One block: mine the live tx of each nonce if it pays enough and the nonce is free.
  block() {
    if (Date.now() < sim.mineableFromMs) return;
    const nonces = new Set(sim.txs.map((t) => t.nonce));
    for (const n of nonces) {
      const mined = sim.txs.some((t) => t.nonce === n && (t.status === 'success' || t.status === 'abort_by_response'));
      if (mined) continue;
      const live = sim.txs.filter((t) => t.nonce === n && t.status === 'pending');
      const top = live.sort((a, b) => Number(b.fee - a.fee))[0];
      if (top && top.fee >= sim.feeFloor) sim.mine(top);
    }
  },
  terminal: () => sim.txs.filter((t) => t.status === 'success' || t.status === 'abort_by_response'),
};

const deadlineOf = (arg: unknown): number | undefined => {
  // v6: {type:10,value:{type:1,value:n}}  v7: {type:'some',value:{type:'uint',value:n}}
  const a = arg as { type: unknown; value?: { value: unknown } };
  if (a.type === 9 || a.type === 'none') return undefined;
  return Number(a.value?.value);
};

const fakeMakeContractCall = async (opts: {
  functionArgs: unknown[];
  nonce: number | bigint;
  fee: number | bigint;
  postConditions: unknown;
  postConditionMode: unknown;
}) => ({ opts, signedAtMs: Date.now() });

type Signed = { opts: Parameters<typeof fakeMakeContractCall>[0]; signedAtMs: number };
// v6 broadcasts (tx, network); v7 broadcasts ({ transaction, network }).
const fakeBroadcast = async (arg: Signed | { transaction: Signed }) => {
  const tx = 'transaction' in arg ? arg.transaction : arg;
  const nonce = Number(tx.opts.nonce);
  const fee = BigInt(tx.opts.fee);
  const args = tx.opts.functionArgs;
  const rec: SimTx = {
    id: (++sim.counter).toString(16).padStart(64, '0'),
    nonce,
    fee,
    deadlineSec: deadlineOf(args[args.length - 1]),
    signedAtMs: tx.signedAtMs,
    args,
    postConditions: tx.opts.postConditions,
    postConditionMode: tx.opts.postConditionMode,
    status: 'pending',
  };
  sim.onBroadcast?.(rec);
  if (sim.txs.some((t) => t.nonce === nonce && (t.status === 'success' || t.status === 'abort_by_response'))) {
    return { error: 'transaction rejected', reason: 'BadNonce' };
  }
  const live = sim.txs.find((t) => t.nonce === nonce && t.status === 'pending');
  if (live) {
    if (fee <= live.fee) return { error: 'transaction rejected', reason: 'ConflictingNonceInMempool' };
    live.status = 'dropped_replace_by_fee';
  }
  sim.txs.push(rec);
  return { txid: rec.id };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return { ...actual, makeContractCall: (o: never) => fakeMakeContractCall(o), broadcastTransaction: (t: never) => fakeBroadcast(t) };
});
vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return { ...actual, makeContractCall: (o: never) => fakeMakeContractCall(o), broadcastTransaction: (t: never) => fakeBroadcast(t) };
});
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const m = /\/tx\/0x([0-9a-f]{64})$/.exec(url);
      if (!m) throw new Error(`unexpected url ${url}`);
      sim.polls += 1;
      vi.setSystemTime(Date.now() + sim.pollStepMs);
      sim.block();
      if (sim.failStatusLookups.has(sim.polls)) throw new Error('status lookup failed');
      const tx = sim.txs.find((t) => t.id === m[1]);
      return { tx_status: tx ? tx.status : 'pending' };
    },
  };
});

// ---------- fixtures ----------
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 7;
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };
const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const prepareDeadline = () => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const deadlineAt = (ms: number) => Math.floor(ms / 1000) + CONFIG.TX_DEADLINE_SECONDS;

type Case = { name: string; submit: (fee: bigint) => Promise<string> };
const makeCases = (): Case[] => {
  const ctx = (fee: bigint) => ({ address: SIGNER, nonce: NONCE, fee });
  const add = buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: prepareDeadline() },
  );
  const swap = buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1000),
      minReceived: BigInt(900),
      xForY: true,
      maxSteps: 10,
      deadline: prepareDeadline(),
    },
    SIGNER,
  );
  const withdrawOf = (bins: number) =>
    buildWithdrawLiquidityCall(
      pool(),
      Array.from({ length: bins }, (_, i) => ({ binId: 480 + i, amount: BigInt(10_000 + i), minX: BigInt(1 + i), minY: BigInt(2 + i) })),
      SIGNER,
      { deadline: prepareDeadline() },
    );
  const small = withdrawOf(1);
  const large = withdrawOf(40);
  return [
    { name: 'add-liquidity', submit: (fee) => broadcastLiquidity(add, ctx(fee)) },
    { name: 'swap', submit: (fee) => signAndBroadcast(swap, ctx(fee)) },
    { name: 'withdraw (small, 1 bin)', submit: (fee) => broadcastLiquidity(small, ctx(fee)) },
    { name: 'withdraw (large, 40 bins)', submit: (fee) => broadcastLiquidity(large, ctx(fee)) },
  ];
};

const BASE_FEE = BigInt(50_000);
const serial = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x));
const withoutDeadline = (args: unknown[]) => args.slice(0, -1);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  sim.reset();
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

// ---------- 1. deadline = sign time + TTL on every signature ----------
describe.each([0, 1, 2, 3])('mined after %i fee bump(s): every signature carries sign time + TTL', (bumpsNeeded) => {
  for (const idx of [0, 1, 2, 3]) {
    it(`case ${idx}`, async () => {
      const c = makeCases()[idx];
      // fee floor such that the tx mines once it has been bumped `bumpsNeeded` times
      sim.feeFloor = BigInt(Math.min(Math.ceil(50_000 * 1.5 ** bumpsNeeded), CONFIG.MAX_TX_FEE_USTX));
      const res = await submitWithConfirmation(c.submit, BASE_FEE, c.name);

      expect(sim.txs.length).toBe(bumpsNeeded + 1);
      for (const t of sim.txs) expect(t.deadlineSec).toBe(deadlineAt(t.signedAtMs));
      // the tx that finally mines must be a success: its deadline was live when it mined
      expect(res).toMatchObject({ ok: true, status: 'success', bumps: bumpsNeeded });
      expect(sim.terminal()).toHaveLength(1);
      expect(sim.terminal()[0].status).toBe('success');
    });
  }
});

// ---------- 2. nothing but the deadline changes between signatures ----------
describe('replacement txs differ from the original only in fee and deadline', () => {
  for (let idx = 0; idx < 4; idx++) {
    it(`case ${idx}: nonce, args, post-conditions and mode are identical; fee only rises, never above the cap`, async () => {
      const c = makeCases()[idx];
      sim.feeFloor = BigInt(10_000_000); // never mines: original + 3 bumps
      const res = await submitWithConfirmation(c.submit, BASE_FEE, c.name);
      expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
      expect(sim.txs).toHaveLength(4);
      // 50k -> 75k -> 112.5k -> 150k (cap)
      expect(sim.txs.map((t) => Number(t.fee))).toEqual([50_000, 75_000, 112_500, 150_000]);
      const first = sim.txs[0];
      for (const t of sim.txs) {
        expect(t.nonce).toBe(NONCE);
        expect(serial(withoutDeadline(t.args))).toBe(serial(withoutDeadline(first.args)));
        expect(serial(t.postConditions)).toBe(serial(first.postConditions));
        expect(t.postConditionMode).toBe(first.postConditionMode);
        expect(t.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
      }
      // never mined, so no terminal outcome at all (and certainly not two)
      expect(sim.terminal()).toHaveLength(0);
    });
  }
});

// ---------- 3. the original confirms while a bump is in flight ----------
describe('original confirms while a bump is in flight', () => {
  for (let idx = 0; idx < 4; idx++) {
    it(`case ${idx}: reported once, as the original's success, with no second terminal outcome`, async () => {
      const c = makeCases()[idx];
      sim.feeFloor = BigInt(10_000_000);
      // Between the last poll and the first bump's broadcast the network mined the
      // original, inside its own deadline window (5s before it ran out).
      sim.onBroadcast = (rec) => {
        if (rec.fee > BASE_FEE && !sim.terminal().length) {
          const original = sim.txs[0];
          sim.mine(original, (original.deadlineSec as number) - 5);
        }
      };
      const res = await submitWithConfirmation(c.submit, BASE_FEE, c.name);
      expect(sim.terminal()).toHaveLength(1);
      expect(sim.terminal()[0].id).toBe(sim.txs[0].id);
      expect(res.ok).toBe(true);
      expect(res.status).toBe('success');
      expect(res.txId.replace(/^0x/, '')).toBe(sim.txs[0].id);
      expect(res.bumps).toBe(1); // the bump was attempted, rejected with BadNonce, original re-checked
      expect(sim.txs).toHaveLength(1); // the rejected bump never entered the mempool
    });
  }
});

// ---------- 4. status lookup failure ----------
describe('status lookup failure', () => {
  for (let idx = 0; idx < 4; idx++) {
    it(`case ${idx}: failed lookups are treated as "pending"; the next bump still carries a fresh deadline and the tx mines`, async () => {
      const c = makeCases()[idx];
      sim.feeFloor = BigInt(112_500); // mines at the 2nd bump
      sim.failStatusLookups = new Set([1, 2, 3, 4]); // every lookup in the first windows fails
      const res = await submitWithConfirmation(c.submit, BASE_FEE, c.name);
      for (const t of sim.txs) expect(t.deadlineSec).toBe(deadlineAt(t.signedAtMs));
      expect(res).toMatchObject({ ok: true, status: 'success' });
      expect(sim.terminal()).toHaveLength(1);
    });
  }
});

// ---------- 5. fee cap exhaustion ----------
describe('fee cap exhaustion', () => {
  it('stops after TX_MAX_FEE_BUMPS with status "timeout" and never signs above the cap', async () => {
    const c = makeCases()[3];
    sim.feeFloor = BigInt(10_000_000);
    const res = await submitWithConfirmation(c.submit, BASE_FEE, c.name);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(Math.max(...sim.txs.map((t) => Number(t.fee)))).toBeLessThanOrEqual(CONFIG.MAX_TX_FEE_USTX);
    expect(sim.txs).toHaveLength(4);
    expect(sim.terminal()).toHaveLength(0);
  });

  it('stops with "timeout_max_fee" when the cap leaves no room for a higher fee', async () => {
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 60_000 });
    const c = makeCases()[2];
    sim.feeFloor = BigInt(10_000_000);
    const res = await submitWithConfirmation(c.submit, BASE_FEE, c.name);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee' });
    expect(sim.txs.map((t) => Number(t.fee))).toEqual([50_000, 60_000]);
    for (const t of sim.txs) expect(t.deadlineSec).toBe(deadlineAt(t.signedAtMs));
  });

  it('a base fee above the cap is clamped to the cap', async () => {
    const c = makeCases()[0];
    sim.feeFloor = BigInt(0);
    await submitWithConfirmation(c.submit, BigInt(900_000), c.name);
    expect(sim.txs[0].fee).toBe(BigInt(150_000));
  });
});

// ---------- 6. wall clock vs chain clock ----------
describe('clock skew between wall time and chain time', () => {
  it('a chain clock that runs behind the wall clock only widens the window: fixed code still succeeds', async () => {
    sim.skewMs = -30_000;
    sim.feeFloor = BigInt(112_500);
    const c = makeCases()[2];
    const res = await submitWithConfirmation(c.submit, BASE_FEE, c.name);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
  });

  it('a chain clock ahead of the wall clock shrinks the window by the skew; skew below TTL minus mining delay is survivable', async () => {
    sim.skewMs = 30_000; // 120s TTL -> 90s effective
    sim.pollStepMs = 20_000; // tx is mined 20s after signing
    sim.feeFloor = BigInt(50_000);
    const c = makeCases()[0];
    const res = await submitWithConfirmation(c.submit, BASE_FEE, c.name);
    expect(res).toMatchObject({ ok: true, status: 'success' });
  });

  it('KNOWN GAP: a deadline stamped from the wall clock has no skew margin; skew >= TTL aborts every attempt, bumps cannot help', async () => {
    // Router compares against stacks-block-time. If the host clock is >= TTL
    // behind chain time, even a freshly stamped deadline is already in the past
    // at signing time. Re-stamping fixes staleness, not skew.
    sim.skewMs = 130_000;
    sim.feeFloor = BigInt(50_000);
    const c = makeCases()[3];
    const res = await submitWithConfirmation(c.submit, BASE_FEE, c.name);
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(sim.terminal()).toHaveLength(1);
  });
});

// ---------- 7. reproduces the original bug: the stale deadline ----------
describe('the original bug, stated directly', () => {
  it('the deadline stamped at prepare time is already in the past when the first replacement is signed', async () => {
    const c = makeCases()[3]; // withdraw, large
    const preparedDeadline = prepareDeadline();
    sim.feeFloor = BigInt(75_000); // mines on the first bump
    const res = await submitWithConfirmation(c.submit, BASE_FEE, c.name);
    expect(sim.txs[1].signedAtMs / 1000).toBeGreaterThan(preparedDeadline); // replacement signed after the prepared deadline
    // Fixed: the replacement carries its own window and succeeds.
    // Before the fix it carried preparedDeadline and the router aborted it (u5009) while still charging the higher fee.
    expect(sim.txs[1].deadlineSec).toBeGreaterThan(preparedDeadline);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
  });
});

// ---------- 8. the boundary the fix does not move ----------
describe('KNOWN GAP: confirmation timeout equals the deadline window', () => {
  it('a tx that finally mines just after its own deadline aborts and ends the run; no bump is sent', async () => {
    // TX_CONFIRMATION_TIMEOUT_MS (120s) == TX_DEADLINE_SECONDS (120s), so by the time the
    // first replacement is signed the original's deadline is already gone. If the original
    // is included in that gap it aborts with u5009 (fee still paid) and submitWithConfirmation
    // reports a failure instead of trying a bump. Re-stamping cannot help: the aborted tx owns the nonce.
    const c = makeCases()[3];
    sim.mineableFromMs = T0 + 121_000;
    sim.feeFloor = BigInt(50_000);
    const res = await submitWithConfirmation(c.submit, BASE_FEE, c.name);
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(sim.txs).toHaveLength(1);
    expect(sim.terminal()).toHaveLength(1);
  });
});
