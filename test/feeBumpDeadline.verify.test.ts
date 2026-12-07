// Independent verification of the PR #14 fee-bump deadline fix.
//
// Method: the real call builders (add / swap / withdraw) and the real
// submitWithConfirmation drive a simulated chain clock. Signing and
// broadcast are stubbed at makeContractCall/broadcastTransaction; tx-status
// polls are scripted. The simulated chain enforces the router deadline the
// way the DLMM routers do: a tx that mines after its deadline aborts
// (ERR_DEADLINE_PASSED), a tx that mines in-window succeeds.
//
// Red/green: this file imports only symbols that exist on ea8e689 (pre-fix)
// and on 49d5276 (PR #14). On ea8e689 every bump re-signs the prepare-time
// deadline, so the freshness assertions fail and bumped txs abort; on the
// fix each sign carries sign-time + TTL and the same scenarios succeed.
// Two tests are marked RESIDUAL GAP: they pin behaviour the fix does not
// change and document what still misses (mining-time expiry and
// chain-time skew beyond the TTL).
//
// No network, no keys, no broadcasts: CONFIG.SIGNER_KEY is a stub string
// and both broadcast paths are mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// ---------------------------------------------------------------------------
// Simulated chain
// ---------------------------------------------------------------------------
interface Broadcast {
  txid: string;
  atMs: number; // wall clock at sign
  nonce: string;
  fee: bigint;
  functionArgs: unknown[];
  postConditions: unknown;
  deadline: number | null; // extracted from the trailing (optional uint)
}

const broadcasts: Broadcast[] = [];
let txCounter = 0;

// Chain clock = wall clock + skew. A tx mines at mineAtChainMs[txIndex]
// (chain time); mining after its deadline aborts it.
const chain = {
  skewMs: 0,
  mineAtChainMs: [] as number[],
  // Indexer visibility lag: a tx's terminal status is only observable once
  // chain time reaches visibleAtChainMs (defaults to its mining time). The
  // deadline itself is judged at mining time, as the routers do — a tx that
  // mined in-window stays successful however late the indexer reports it.
  visibleAtChainMs: [] as number[],
  lookupFailuresLeft: 0, // next N status polls throw (Hiro unreachable)
  broadcastFailAt: -1, // broadcast index that returns a broadcast error
  forceStatus: new Map<number, string>(), // txIndex -> forced tx_status
};
const POLL_STEP_MS = 30_000;
const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);
const TTL_S = 120;

const chainNowMs = (): number => Date.now() + chain.skewMs;

function extractDeadline(args: unknown[]): number | null {
  const last = args[args.length - 1];
  const found: bigint[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'bigint') found.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(last);
  const plausible = found.filter((x) => x > 1_700_000_000n && x < 2_100_000_000n);
  return plausible.length ? Number(plausible[0]) : null;
}

function recordSign(opts: {
  functionArgs: unknown[];
  postConditions?: unknown;
  nonce?: unknown;
  fee?: unknown;
}): void {
  broadcasts.push({
    txid: '',
    atMs: Date.now(),
    nonce: String(opts.nonce),
    fee: BigInt(String(opts.fee ?? 0)),
    functionArgs: opts.functionArgs,
    postConditions: opts.postConditions,
    deadline: extractDeadline(opts.functionArgs),
  });
}

async function fakeBroadcast(): Promise<{ txid: string } | { error: string; reason: string }> {
  const idx = txCounter++;
  const txid = (idx + 1).toString(16).padStart(64, '0');
  if (broadcasts[idx]) broadcasts[idx].txid = txid;
  if (idx === chain.broadcastFailAt) return { error: 'broadcast rejected', reason: 'ConflictingNonceInMempool' };
  return { txid };
}

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: never) => { recordSign(opts); return {}; },
    broadcastTransaction: async () => fakeBroadcast(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: never) => { recordSign(opts); return {}; },
    broadcastTransaction: async () => fakeBroadcast(),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      if (chain.lookupFailuresLeft > 0) {
        chain.lookupFailuresLeft--;
        throw new Error('simulated Hiro outage');
      }
      const m = /tx\/0x([0-9a-f]{64})/.exec(url);
      const txid = m ? m[1] : '';
      const idx = broadcasts.findIndex((b) => b.txid === txid);
      if (idx < 0) return { tx_status: 'pending' };
      const forced = chain.forceStatus.get(idx);
      if (forced) return { tx_status: forced };
      const mineAt = chain.mineAtChainMs[idx] ?? Number.POSITIVE_INFINITY;
      const visibleAt = chain.visibleAtChainMs[idx] ?? mineAt;
      if (chainNowMs() < visibleAt) return { tx_status: 'pending' };
      const dl = broadcasts[idx].deadline;
      if (dl !== null && mineAt / 1000 > dl) return { tx_status: 'abort_by_response' };
      return { tx_status: 'success' };
    },
  };
});

// ---------------------------------------------------------------------------
// Call builders under test
// ---------------------------------------------------------------------------
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 7;
const preparedDeadline = (): number => Math.floor(T0 / 1000) + TTL_S;

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: 1000n, yAmount: 1000n, minDlp: 1n, maxXFee: 0n, maxYFee: 0n }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
  );
const swapCall = () =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: 1000n,
      minReceived: 900n,
      xForY: true,
      maxSteps: 10,
      deadline: preparedDeadline(),
    },
    SIGNER,
  );
const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 500 + i,
      amount: 10n + BigInt(i),
      minX: 1n,
      minY: 1n,
    })),
    SIGNER,
    { deadline: preparedDeadline() },
  );

const submitLiquidity = (call: ReturnType<typeof addCall>, baseFee = 50_000n) =>
  submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }), baseFee, 'verify liquidity');
const submitSwap = (baseFee = 50_000n) => {
  const call = swapCall();
  return submitWithConfirmation((fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }), baseFee, 'verify swap');
};

const json = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `bigint:${x}` : x));

// Invariants every broadcast sequence must keep, on either commit.
function expectInvariants(fees: bigint[]): void {
  expect(broadcasts.map((b) => b.fee)).toEqual(fees);
  for (const b of broadcasts) {
    expect(b.nonce).toBe(String(NONCE));
    expect(b.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
  }
  const stripDeadline = (args: unknown[]) => json(args.slice(0, -1));
  for (const b of broadcasts) {
    expect(stripDeadline(b.functionArgs)).toBe(stripDeadline(broadcasts[0].functionArgs));
    expect(json(b.postConditions)).toBe(json(broadcasts[0].postConditions));
  }
}

// The PR #14 property: every signature's deadline is sign-time + TTL.
// FAILS on ea8e689 (deadline stays at the prepare-time value).
function expectFreshDeadlines(): void {
  for (const b of broadcasts) {
    expect(b.deadline).toBe(Math.floor(b.atMs / 1000) + TTL_S);
    expect(b.deadline as number).toBeGreaterThan(b.atMs / 1000);
  }
}

const saved = { ...CONFIG };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  broadcasts.length = 0;
  txCounter = 0;
  chain.skewMs = 0;
  chain.mineAtChainMs = [];
  chain.visibleAtChainMs = [];
  chain.lookupFailuresLeft = 0;
  chain.broadcastFailAt = -1;
  chain.forceStatus.clear();
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: TTL_S,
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

// ---------------------------------------------------------------------------
describe('fee-bump deadline fix: bumped txs mine in-window', () => {
  it('add: original stalls, bump 1 mines in its fresh window', async () => {
    chain.mineAtChainMs = [Number.POSITIVE_INFINITY, T0 + 150_000];
    const res = await submitLiquidity(addCall());
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${broadcasts[1].txid}`);
    expectInvariants([50_000n, 75_000n]);
    expectFreshDeadlines();
    // On ea8e689 bump 1 carries preparedDeadline (T0+120s) and aborts at
    // T0+150s mining; here it must be strictly after the mining time.
    expect((broadcasts[1].deadline as number) * 1000).toBeGreaterThan(T0 + 150_000);
  });

  it('swap: original stalls, bump 2 mines in its fresh window', async () => {
    chain.mineAtChainMs = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, T0 + 270_000];
    const res = await submitSwap();
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expectInvariants([50_000n, 75_000n, 112_500n]);
    expectFreshDeadlines();
  });

  it('small withdrawal (1 bin): bump 1 mines in-window', async () => {
    chain.mineAtChainMs = [Number.POSITIVE_INFINITY, T0 + 150_000];
    const res = await submitLiquidity(withdrawCall(1));
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expectInvariants([50_000n, 75_000n]);
    expectFreshDeadlines();
  });

  it('large withdrawal (32 bins): bump 1 mines in-window, amounts unchanged', async () => {
    chain.mineAtChainMs = [Number.POSITIVE_INFINITY, T0 + 150_000];
    const res = await submitLiquidity(withdrawCall(32));
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expectInvariants([50_000n, 75_000n]);
    expectFreshDeadlines();
  });

  it('full exhaustion: original + 3 bumps, cap respected, timeout reported', async () => {
    chain.mineAtChainMs = [1e15, 1e15, 1e15, 1e15];
    const res = await submitLiquidity(addCall());
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: 150_000n });
    expect(broadcasts).toHaveLength(4);
    expectInvariants([50_000n, 75_000n, 112_500n, 150_000n]);
    expectFreshDeadlines();
  });
});

describe('races and lookup failures', () => {
  it('original confirms while bump 1 is in flight: original wins, one terminal outcome', async () => {
    // Original mines in-window at T0+110s, but the indexer only reports it
    // at T0+150s — after the confirmation timeout broadcast bump 1 at
    // ~T0+120s. The original's success must win over the in-flight bump.
    chain.mineAtChainMs = [T0 + 110_000, T0 + 400_000];
    chain.visibleAtChainMs = [T0 + 150_000, T0 + 400_000];
    const res = await submitLiquidity(addCall());
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${broadcasts[0].txid}`);
    expectFreshDeadlines();
    // RESIDUAL GAP (pinned): the result reports the bumped fee (75_000)
    // although the winning original was charged 50_000. feeUstx accounting
    // downstream therefore overstates gas for this race.
    expect(res.fee).toBe(75_000n);
    expect(broadcasts[0].fee).toBe(50_000n);
  });

  it('transient status-lookup failures do not trigger a spurious bump', async () => {
    chain.lookupFailuresLeft = 3;
    chain.mineAtChainMs = [T0 + 90_000];
    const res = await submitLiquidity(addCall());
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expect(broadcasts).toHaveLength(1);
    expectFreshDeadlines();
  });

  it('persistent lookup failure bumps to exhaustion, never reports success', async () => {
    chain.lookupFailuresLeft = 10_000;
    const res = await submitLiquidity(addCall());
    expect(res.ok).toBe(false);
    expect(broadcasts).toHaveLength(4);
    expectFreshDeadlines();
  });

  it('bump broadcast rejected (nonce consumed) + recheck finds original success', async () => {
    chain.broadcastFailAt = 1;
    // Original mined in-window at T0+110s (consuming the nonce, hence the
    // bump rejection); its success becomes visible during the recheck.
    chain.mineAtChainMs = [T0 + 110_000];
    chain.visibleAtChainMs = [T0 + 130_000];
    const res = await submitLiquidity(addCall());
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${broadcasts[0].txid}`);
  });

  it('bump broadcast rejected + recheck unresolved: rbf_resubmit_failed, no duplicate terminal', async () => {
    chain.broadcastFailAt = 1;
    chain.mineAtChainMs = [Number.POSITIVE_INFINITY];
    const res = await submitLiquidity(addCall());
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed', bumps: 1 });
    expect(broadcasts).toHaveLength(2);
  });
});

describe('fee cap exhaustion', () => {
  it('base fee above cap is clamped; first timeout ends as timeout_max_fee', async () => {
    chain.mineAtChainMs = [Number.POSITIVE_INFINITY];
    const res = await submitLiquidity(addCall(), 200_000n);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: 150_000n });
    expect(broadcasts).toHaveLength(1);
    expectFreshDeadlines();
  });

  it('cap reached mid-ladder: no fee ever exceeds the cap', async () => {
    chain.mineAtChainMs = [1e15, 1e15, 1e15, 1e15];
    const res = await submitLiquidity(addCall(), 100_000n);
    expect(res.fee).toBe(150_000n);
    expectInvariants([100_000n, 150_000n]);
    expect(res.status).toBe('timeout_max_fee');
  });
});

describe('wall-clock vs chain-time skew', () => {
  it('chain 90s ahead of wall: fresh deadline still has 30s of chain margin', async () => {
    chain.skewMs = 90_000;
    chain.mineAtChainMs = [Number.POSITIVE_INFINITY, T0 + 240_000];
    const res = await submitLiquidity(addCall());
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expectFreshDeadlines();
    const marginS = (broadcasts[1].deadline as number) - (broadcasts[1].atMs + 90_000) / 1000;
    expect(marginS).toBe(30);
  });

  it('RESIDUAL GAP: chain 150s ahead of wall defeats re-stamping (deadline past at sign)', async () => {
    chain.skewMs = 150_000;
    chain.mineAtChainMs = [T0 + 200_000, T0 + 400_000];
    const res = await submitLiquidity(addCall());
    // Deadline is still stamped sign+TTL (the fix working as written)…
    expectFreshDeadlines();
    // …but chain time at sign is already past it, so the first mined tx
    // aborts and pollOutcome treats the abort as terminal.
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response' });
  });
});

describe('large-withdrawal recurrence', () => {
  it('RESIDUAL GAP: bump that mines after its own window aborts terminally, abandoning a live bump 2', async () => {
    // 32-bin withdrawal: bump 1 signs at ~T0+120s with deadline ~T0+240s
    // but congestion delays its mining to T0+300s, so it aborts. Bump 2 is
    // broadcast at ~T0+240s with a fresh deadline (~T0+360s) and would
    // mine in-window at T0+330s — yet the submission still ends as
    // abort_by_response: pollOutcome returns on bump 1's abort the moment
    // it is observed and never waits for bump 2. Re-stamping fixed
    // sign-time staleness; mining-time expiry plus terminal-abort
    // handling is the reported large-withdrawal recurrence (bigger txs
    // mine slower, so they hit this more often).
    chain.mineAtChainMs = [Number.POSITIVE_INFINITY, T0 + 300_000, T0 + 330_000];
    const res = await submitLiquidity(withdrawCall(32));
    expectFreshDeadlines();
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 2 });
    expect(broadcasts).toHaveLength(3);
    // Bump 2 was live and in-window when the submission gave up on it.
    expect((broadcasts[2].deadline as number) * 1000).toBeGreaterThan(T0 + 330_000);
  });

  it('same congestion, small withdrawal mining in-window succeeds (contrast)', async () => {
    chain.mineAtChainMs = [Number.POSITIVE_INFINITY, T0 + 200_000];
    const res = await submitLiquidity(withdrawCall(1));
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expectFreshDeadlines();
  });
});

describe('deadline stamping details', () => {
  it('deadline equals floor(signMs/1000)+TTL at a fractional sign time', async () => {
    vi.setSystemTime(T0 + 119_900);
    chain.mineAtChainMs = [T0 + 150_000];
    const res = await submitLiquidity(addCall());
    expect(res.ok).toBe(true);
    expect(broadcasts[0].deadline).toBe(Math.floor((T0 + 119_900) / 1000) + TTL_S);
  });

  it('call built without a deadline keeps noneCV across bumps', async () => {
    const call = buildAddLiquidityCall(
      pool(),
      [{ binId: 500, offset: 0, xAmount: 1n, yAmount: 0n, minDlp: 1n, maxXFee: 0n, maxYFee: 0n }],
      SIGNER,
    );
    chain.mineAtChainMs = [Number.POSITIVE_INFINITY, T0 + 150_000];
    const res = await submitLiquidity(call);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(broadcasts.map((b) => b.deadline)).toEqual([null, null]);
    expectInvariants([50_000n, 75_000n]);
  });
});
