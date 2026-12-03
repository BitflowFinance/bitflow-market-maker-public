import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Fee-bump deadline verification on a simulated chain.
//
// Only three things are faked: the clock (Date), the signer/broadcaster of both
// stacks libraries, and the node's tx-status endpoint. Everything between the
// call builders and makeContractCall (prepare-time deadline, submitWithConfirmation,
// replace-by-fee, withFreshDeadline, signAndBroadcast / broadcastLiquidity) is the
// real code. No network, no key, no signing, no broadcast.
//
// The chain model: one nonce, replace-by-fee (the latest signed tx is the live
// one, earlier ones are dropped_replace_by_fee), and a single block at
// `mineAtMs` (wall time) that includes whichever tx is live. A tx whose router
// deadline is older than the chain time of that block aborts with ERR_DEADLINE_PASSED
// (err u5009) after paying its fee, which is the failure in the bug report.
// `skewMs` is chain time minus wall time.

interface SignedTx {
  id: string;
  atMs: number;
  args: unknown[];
  nonce: number;
  fee: bigint;
  postConditions: unknown;
}

const signs: SignedTx[] = [];
const accepted = new Set<string>(); // txs the node took into its mempool
const chain = { mineAtMs: Infinity, skewMs: 0, lookupFailsUntilMs: 0, mineWhenBumpSigned: false };
let counter = 0;

const makeTx = (o: { functionArgs: unknown[]; nonce: number | bigint; fee: number | bigint; postConditions: unknown }) => {
  const id = (++counter).toString(16).padStart(64, '0');
  signs.push({ id, atMs: Date.now(), args: o.functionArgs, nonce: Number(o.nonce), fee: BigInt(o.fee), postConditions: o.postConditions });
  // The original lands in a block while the bump is being signed.
  if (chain.mineWhenBumpSigned && signs.length === 2) chain.mineAtMs = Date.now();
  vi.setSystemTime(Date.now() + 1_000); // signing plus broadcast latency
  return { id };
};

// A nonce consumed by a mined tx makes the node reject any later broadcast.
const broadcast = (tx: { id: string }) => {
  if (Date.now() >= chain.mineAtMs) return { error: 'ConflictingNonceInMempool', reason: 'nonce already used' };
  accepted.add(tx.id);
  return { txid: tx.id };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (o: Parameters<typeof makeTx>[0]) => makeTx(o),
    broadcastTransaction: async (a: { transaction: { id: string } }) => broadcast(a.transaction),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (o: Parameters<typeof makeTx>[0]) => makeTx(o),
    broadcastTransaction: async (tx: { id: string }) => broadcast(tx),
  };
});

// The uint inside an (optional uint) Clarity value, for both library versions.
const uintOf = (cv: unknown): bigint | undefined => {
  let cur = cv as { value?: unknown } | undefined;
  while (cur && typeof cur === 'object') {
    if (typeof cur.value === 'bigint') return cur.value;
    cur = cur.value as { value?: unknown } | undefined;
  }
  return undefined;
};
const deadlineOf = (s: SignedTx): number | undefined => {
  const v = uintOf(s.args[s.args.length - 1]);
  return v === undefined ? undefined : Number(v);
};
const shape = (args: unknown[]): string =>
  JSON.stringify(args.slice(0, -1), (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));

const POLL_STEP_MS = 5_000;
let pollCount = 0;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      pollCount++;
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      const now = Date.now();
      if (now < chain.lookupFailsUntilMs) throw new Error('simulated status lookup failure');
      const id = url.split('/tx/0x')[1];
      if (now < chain.mineAtMs) return { tx_status: 'pending' };
      // The block at mineAtMs includes the tx that was live at that moment.
      const live = [...signs].reverse().find((s) => accepted.has(s.id) && s.atMs <= chain.mineAtMs);
      if (!live || live.id !== id) return { tx_status: 'dropped_replace_by_fee' };
      const chainSec = (chain.mineAtMs + chain.skewMs) / 1000;
      return { tx_status: chainSec > (deadlineOf(live) ?? Infinity) ? 'abort_by_response' : 'success' };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const NONCE = 7;
const saved = { ...CONFIG };
const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
// What the prepare functions do: stamp now + TTL when the plan is built.
const preparedDeadline = () => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;

type Kind = 'add' | 'swap' | 'withdraw-small' | 'withdraw-large';
const KINDS: Kind[] = ['add', 'swap', 'withdraw-small', 'withdraw-large'];

const bins = (n: number) =>
  Array.from({ length: n }, (_v, i) => ({ binId: 500 + i, amount: BigInt(1000 + i), minX: BigInt(1), minY: BigInt(1) }));

// Each kind returns the submit function the real callers pass to submitWithConfirmation.
const makeSubmit = (kind: Kind): ((fee: bigint) => Promise<string>) => {
  const deadline = preparedDeadline();
  if (kind === 'swap') {
    const call = buildSwapCall(
      { poolContract: POOL, xToken: CONFIG.BASE_TOKEN_CONTRACT, yToken: CONFIG.QUOTE_TOKEN_CONTRACT, amountIn: BigInt(1000), minReceived: BigInt(900), xForY: true, maxSteps: 10, deadline },
      SIGNER,
    );
    return (fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee });
  }
  const call =
    kind === 'add'
      ? buildAddLiquidityCall(
          pool(),
          [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
          SIGNER,
          { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline },
        )
      : buildWithdrawLiquidityCall(pool(), bins(kind === 'withdraw-small' ? 1 : 40), SIGNER, { deadline });
  return (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });
};

const BASE_FEE = BigInt(50_000);
const signSec = (s: SignedTx) => Math.floor(s.atMs / 1000);

// Invariants every signed tx must satisfy, whatever the scenario.
const expectUnchangedExceptDeadline = () => {
  expect(signs.length).toBeGreaterThan(0);
  for (const s of signs) {
    expect(s.nonce).toBe(NONCE);
    expect(shape(s.args)).toBe(shape(signs[0].args)); // amounts, slippage, pools, bins
    expect(JSON.stringify(s.postConditions, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v))).toBe(
      JSON.stringify(signs[0].postConditions, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v)),
    );
    expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
  }
  for (let i = 1; i < signs.length; i++) expect(signs[i].fee).toBeGreaterThan(signs[i - 1].fee);
};
// The fix: each signature carries sign time + TTL, never the stale prepare-time value.
const expectFreshDeadlines = () => {
  for (const s of signs) expect(deadlineOf(s)).toBe(signSec(s) + CONFIG.TX_DEADLINE_SECONDS);
};
// At most one mined outcome for the nonce; every other tx was replaced.
const terminalCount = async () => {
  const { fetchJson } = await import('../src/stacks');
  let n = 0;
  for (const s of signs) {
    const r = (await fetchJson(`https://node/tx/0x${s.id}`)) as { tx_status: string };
    if (r.tx_status === 'success' || r.tx_status.startsWith('abort')) n++;
  }
  return n;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  accepted.clear();
  counter = 0;
  pollCount = 0;
  Object.assign(chain, { mineAtMs: Infinity, skewMs: 0, lookupFailsUntilMs: 0, mineWhenBumpSigned: false });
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

describe.each(KINDS)('%s: original plus all three fee bumps', (kind) => {
  it('signs 4 txs, each with a deadline of its own sign time + TTL, and nothing else changes', async () => {
    const res = await submitWithConfirmation(makeSubmit(kind), BASE_FEE, `sim ${kind}`);
    // 0.05 -> 0.075 -> 0.1125 -> 0.15 STX, then the budget is spent.
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    // The prepare-time deadline had passed before the first bump went out.
    expect(signSec(signs[1])).toBeGreaterThanOrEqual(Math.floor(T0 / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    expectFreshDeadlines();
    expectUnchangedExceptDeadline();
  });

  it('a bump that is mined after the first confirmation window succeeds instead of aborting', async () => {
    // Stuck for 2.5 windows, then mined: this lands on the second bump.
    chain.mineAtMs = T0 + 300_000;
    const res = await submitWithConfirmation(makeSubmit(kind), BASE_FEE, `sim ${kind}`);
    expect(res.status).toBe('success');
    expect(res.ok).toBe(true);
    expect(res.bumps).toBeGreaterThanOrEqual(2);
    expectFreshDeadlines();
    expectUnchangedExceptDeadline();
    expect(await terminalCount()).toBe(1);
  });
});

describe.each<Kind>(['add', 'withdraw-large'])('%s: edge cases', (kind) => {
  it('original confirms while a bump is in flight: one success, no second terminal outcome', async () => {
    // A longer TTL isolates the race from the deadline: the original is still
    // valid when its block lands, just after the confirmation window closed.
    CONFIG.TX_DEADLINE_SECONDS = 300;
    chain.mineWhenBumpSigned = true;
    const res = await submitWithConfirmation(makeSubmit(kind), BASE_FEE, `sim ${kind}`);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${signs[0].id}`);
    // The bump was signed but the node refused it (nonce already used), so the
    // original is the only tx that was ever live.
    expect(signs).toHaveLength(2);
    expect([...accepted]).toEqual([signs[0].id]);
    expect(await terminalCount()).toBe(1);
  });

  it('a status lookup outage that ends before the first bump does not turn a mined tx into a failure', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 300;
    chain.mineAtMs = T0 + 60_000;
    chain.lookupFailsUntilMs = T0 + 100_000;
    const res = await submitWithConfirmation(makeSubmit(kind), BASE_FEE, `sim ${kind}`);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expect(await terminalCount()).toBe(1);
  });

  it('fee cap exhaustion stops after one bump, with one result and a fresh deadline on it', async () => {
    CONFIG.MAX_TX_FEE_USTX = 70_000;
    const res = await submitWithConfirmation(makeSubmit(kind), BASE_FEE, `sim ${kind}`);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', fee: BigInt(70_000), bumps: 1 });
    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(70_000)]);
    expectFreshDeadlines();
    expectUnchangedExceptDeadline();
  });

  it('clock skew: deadlines are stamped from wall time, so chain time running ahead shrinks the window', async () => {
    // Chain clock 90 s ahead of the wall clock. TTL 120 s leaves 30 s in chain terms.
    chain.skewMs = 90_000;
    chain.mineAtMs = T0 + 60_000;
    const res = await submitWithConfirmation(makeSubmit(kind), BASE_FEE, `sim ${kind}`);
    // Still pending at 60 s of wall time? No, it was mined then, 150 s of chain time
    // against a deadline of 120 s: the original aborts although wall time says 60 s.
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response' });
    expect(await terminalCount()).toBe(1);
  });

  it('clock skew: chain time running behind only makes the window longer', async () => {
    chain.skewMs = -90_000;
    chain.mineAtMs = T0 + 100_000;
    const res = await submitWithConfirmation(makeSubmit(kind), BASE_FEE, `sim ${kind}`);
    expect(res).toMatchObject({ ok: true, status: 'success' });
  });
});

describe('what the fix still misses', () => {
  it('a status lookup outage that outlasts the first window reports a mined tx as failed (rbf_resubmit_failed)', async () => {
    // The tx is mined at 60 s but the node cannot be queried until 170 s. The bump
    // at 120 s is refused (nonce used), the re-check is a single lookup that still
    // fails, and the result is ok:false although the tx succeeded. No funds move
    // wrongly, but callers such as cash-out abort a run that actually progressed.
    CONFIG.TX_DEADLINE_SECONDS = 300;
    chain.mineAtMs = T0 + 60_000;
    chain.lookupFailsUntilMs = T0 + 170_000;
    const res = await submitWithConfirmation(makeSubmit('withdraw-large'), BASE_FEE, 'sim large');
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed' });
    chain.lookupFailsUntilMs = 0; // outage over
    expect(await terminalCount()).toBe(1); // the chain did execute exactly one tx
  });

  it('the last bump can still sit in the mempool past its own deadline and then abort at the higher fee', async () => {
    // Large withdrawals are the usual case: the biggest txs are mined last, so
    // the block that finally takes the 4th signature can arrive after
    // sign time + TTL. The loop has used its 3 bumps by then, so nothing re-stamps.
    chain.mineAtMs = T0 + 600_000;
    const res = await submitWithConfirmation(makeSubmit('withdraw-large'), BASE_FEE, 'sim large');
    expect(res.status).toBe('timeout'); // reported as pending, with no further action
    const last = signs[signs.length - 1];
    expect(deadlineOf(last)).toBeLessThan(chain.mineAtMs / 1000);
    // When the block does arrive, the live tx aborts with u5009 and pays 0.15 STX.
    vi.setSystemTime(chain.mineAtMs + 1_000);
    const { fetchJson } = await import('../src/stacks');
    const status = (await fetchJson(`https://node/tx/0x${last.id}`)) as { tx_status: string };
    expect(status.tx_status).toBe('abort_by_response');
    expect(pollCount).toBeGreaterThan(0);
  });
});
