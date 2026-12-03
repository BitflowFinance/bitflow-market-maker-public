import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Fee-bump deadline verification against a simulated chain.
//
// Everything between the call builders and the network is the real code path:
// builders -> signAndBroadcast / broadcastLiquidity -> submitWithConfirmation
// (poll, replace-by-fee, re-check). Only three things are replaced:
//   * makeContractCall (v6 and v7)  records what would have been signed,
//   * broadcastTransaction          hands the record to SimChain,
//   * fetchJson                     answers tx-status lookups from SimChain.
// No network, no key, no signing. Time is fully virtual (fake Date + setTimeout);
// SimChain keeps its own "chain time" = wall time + skew, which is what the
// router's deadline check compares against (stacks-block-time).
//
// These tests only use symbols that exist both on ea8e689 (before PR #14) and on
// 49d5276 / main, so the same file can be run on both commits.

interface SignRecord {
  signedAtMs: number; // wall clock when the call was signed
  nonce: number;
  fee: number;
  args: unknown[];
  postConditions: unknown;
  postConditionMode: unknown;
}

type Outcome = 'success' | 'abort_by_response' | 'pending' | 'dropped_replace_by_fee';

interface SimTx {
  id: string;
  rec: SignRecord;
  broadcastAtMs: number;
  mineAtMs: number; // wall time at which a miner would include it (Infinity = never)
  status: Outcome;
  executedAtChainMs?: number;
  deadlineS: number;
}

// The router errors with ERR_DEADLINE_PASSED (err u5009) when stacks-block-time is
// past the deadline; the tx is then mined as abort_by_response and still pays the fee.
class SimChain {
  txs: SimTx[] = [];
  nonceUsed = new Set<number>();
  broadcasts = 0;
  lookupFailsWhen: (nowMs: number) => boolean = () => false;
  constructor(
    public skewMs: number,
    // inclusion time of a tx given its fee and its position in the attempt ladder
    public mineAfterMs: (fee: number, attempt: number) => number,
  ) {}

  private advance(nowMs: number): void {
    const due = this.txs
      .filter((t) => t.status === 'pending' && t.mineAtMs <= nowMs)
      .sort((a, b) => a.mineAtMs - b.mineAtMs);
    for (const t of due) {
      if (t.status !== 'pending' || this.nonceUsed.has(t.rec.nonce)) continue;
      this.nonceUsed.add(t.rec.nonce);
      t.executedAtChainMs = t.mineAtMs + this.skewMs;
      t.status = t.executedAtChainMs / 1000 > t.deadlineS ? 'abort_by_response' : 'success';
      for (const o of this.txs) if (o !== t && o.rec.nonce === t.rec.nonce && o.status === 'pending') o.status = 'dropped_replace_by_fee';
    }
  }

  broadcast(rec: SignRecord, deadlineS: number): { txid?: string; error?: string; reason?: string } {
    const now = Date.now();
    this.advance(now);
    if (this.nonceUsed.has(rec.nonce)) return { error: 'transaction rejected', reason: 'BadNonce' };
    const live = this.txs.find((t) => t.rec.nonce === rec.nonce && t.status === 'pending');
    if (live) {
      if (rec.fee <= live.rec.fee) return { error: 'transaction rejected', reason: 'ConflictingNonceInMempool' };
      live.status = 'dropped_replace_by_fee';
    }
    const attempt = this.txs.filter((t) => t.rec.nonce === rec.nonce).length;
    const id = (++this.broadcasts).toString(16).padStart(64, '0');
    this.txs.push({
      id,
      rec,
      broadcastAtMs: now,
      mineAtMs: now + this.mineAfterMs(rec.fee, attempt),
      status: 'pending',
      deadlineS,
    });
    return { txid: id };
  }

  status(id: string): { tx_status: string } {
    const now = Date.now();
    if (this.lookupFailsWhen(now)) throw new Error('simulated status lookup failure (HTTP 503)');
    this.advance(now);
    const t = this.txs.find((x) => x.id === id);
    if (!t) throw new Error('404');
    return { tx_status: t.status };
  }

  executed(): SimTx[] {
    return this.txs.filter((t) => t.status === 'success' || t.status === 'abort_by_response');
  }
}

let chain: SimChain;
const signs: SignRecord[] = [];

const deadlineOf = (args: unknown[]): number => {
  // Every router call ends in (optional uint); v6 values carry bigint, v7 strings.
  const opt = args[args.length - 1] as { type: unknown; value?: { value: unknown } };
  return Number(opt.value?.value);
};

const fakeSign = async (opts: {
  functionArgs: unknown[];
  nonce: number | bigint;
  fee: number | bigint;
  postConditions: unknown;
  postConditionMode: unknown;
}) => {
  const rec: SignRecord = {
    signedAtMs: Date.now(),
    nonce: Number(opts.nonce),
    fee: Number(opts.fee),
    args: opts.functionArgs,
    postConditions: opts.postConditions,
    postConditionMode: opts.postConditionMode,
  };
  signs.push(rec);
  return { rec };
};
// v6 passes the signed tx, v7 passes { transaction }.
const fakeBroadcast = async (arg: { rec?: SignRecord; transaction?: { rec: SignRecord } }) => {
  const rec = (arg.rec ?? arg.transaction?.rec) as SignRecord;
  return chain.broadcast(rec, deadlineOf(rec.args));
};

vi.mock('stacks-tx-v7', async () => ({
  ...(await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7')),
  makeContractCall: (o: Parameters<typeof fakeSign>[0]) => fakeSign(o),
  broadcastTransaction: (tx: Parameters<typeof fakeBroadcast>[0]) => fakeBroadcast(tx),
}));
vi.mock('@stacks/transactions', async () => ({
  ...(await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions')),
  makeContractCall: (o: Parameters<typeof fakeSign>[0]) => fakeSign(o),
  broadcastTransaction: (tx: Parameters<typeof fakeBroadcast>[0]) => fakeBroadcast(tx),
}));
vi.mock('../src/stacks', async () => ({
  ...(await vi.importActual<typeof import('../src/stacks')>('../src/stacks')),
  fetchJson: async (url: string) => {
    const m = /\/extended\/v1\/tx\/0x([0-9a-f]+)$/.exec(url);
    if (!m) throw new Error(`unexpected fetch ${url}`);
    return chain.status(m[1]);
  },
}));

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const TTL = 120;
const NONCE = 7;
const saved = { ...CONFIG };
const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const prepareDeadline = () => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS; // what the prepare* helpers stamp

type OpName = 'add-liquidity' | 'swap' | 'small withdrawal' | 'large withdrawal';
const makeOp = (name: OpName): ((fee: bigint) => Promise<string>) => {
  const deadline = prepareDeadline();
  const ctx = (fee: bigint) => ({ address: SIGNER, nonce: NONCE, fee });
  if (name === 'add-liquidity') {
    const call = buildAddLiquidityCall(
      pool(),
      [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
      SIGNER,
      { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline },
    );
    return (fee) => broadcastLiquidity(call, ctx(fee));
  }
  if (name === 'swap') {
    const call = buildSwapCall(
      { poolContract: POOL, xToken: CONFIG.BASE_TOKEN_CONTRACT, yToken: CONFIG.QUOTE_TOKEN_CONTRACT, amountIn: BigInt(1000), minReceived: BigInt(900), xForY: true, maxSteps: 10, deadline },
      SIGNER,
    );
    return (fee) => signAndBroadcast(call, ctx(fee));
  }
  const bins = name === 'small withdrawal' ? 1 : 40;
  const call = buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({ binId: 500 + i, amount: BigInt(10 + i), minX: BigInt(1), minY: BigInt(1) })),
    SIGNER,
    { deadline },
  );
  return (fee) => broadcastLiquidity(call, ctx(fee));
};
const OPS: OpName[] = ['add-liquidity', 'swap', 'small withdrawal', 'large withdrawal'];

const run = async (op: (fee: bigint) => Promise<string>, baseFee = 50_000) => {
  const p = submitWithConfirmation(op, BigInt(baseFee), 'sim');
  await vi.runAllTimersAsync();
  return p;
};

// Everything except the deadline slot must be identical across every signature.
const withoutDeadline = (r: SignRecord) => r.args.slice(0, -1);
const expectOnlyFeeAndDeadlineVary = () => {
  for (const s of signs) {
    expect(s.nonce).toBe(NONCE);
    expect(withoutDeadline(s)).toEqual(withoutDeadline(signs[0])); // amounts, slippage bounds, bins
    expect(s.postConditions).toEqual(signs[0].postConditions);
    expect(s.postConditionMode).toEqual(signs[0].postConditionMode);
    expect(s.fee).toBeLessThanOrEqual(CONFIG.MAX_TX_FEE_USTX);
  }
};
const expectEverySignHasFreshDeadline = () => {
  for (const s of signs) expect(deadlineOf(s.args)).toBe(Math.floor(s.signedAtMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  signs.length = 0;
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: TTL,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000, // as shipped: same as the deadline window
    TX_POLL_INTERVAL_MS: 5_000,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 3_000_000,
  });
  chain = new SimChain(0, () => 30_000);
});
afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe.each(OPS)('%s: original + three bumps on a congested chain', (name) => {
  // Miners ignore anything under 140k uSTX, so only the 4th signature (168.75k) is mined.
  beforeEach(() => {
    chain = new SimChain(0, (fee) => (fee >= 140_000 ? 20_000 : Infinity));
  });

  it('signs 4 times, each with deadline = sign time + TTL, and the last bump confirms', async () => {
    const res = await run(makeOp(name));
    expect(signs).toHaveLength(4);
    expect(signs.map((s) => s.fee)).toEqual([50_000, 75_000, 112_500, 168_750]);
    // The wall clock moved by a full confirmation window between signatures, so a
    // deadline carried over from prepare time would already be in the past here.
    for (const s of signs.slice(1)) expect(s.signedAtMs / 1000).toBeGreaterThanOrEqual(T0 / 1000 + TTL); // prepare-time deadline
    expectEverySignHasFreshDeadline();
    expectOnlyFeeAndDeadlineVary();
    expect(chain.executed()).toHaveLength(1);
    expect(chain.executed()[0].status).toBe('success'); // not abort_by_response (err u5009)
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(168_750) });
  });
});

describe('large withdrawal vs small withdrawal: does the problem recur?', () => {
  // Model: a many-bin withdrawal is expensive to include, so the miners only take it
  // at a higher fee than a one-bin withdrawal. Whether it recurs then depends on the
  // fee ladder, not on the deadline.
  const congested = (minFee: number) => new SimChain(0, (fee) => (fee >= minFee ? 15_000 : Infinity));

  it('small withdrawal confirms on the first broadcast', async () => {
    chain = congested(40_000);
    const res = await run(makeOp('small withdrawal'));
    expect(res).toMatchObject({ ok: true, bumps: 0 });
    expect(signs).toHaveLength(1);
  });

  it('large withdrawal needing a fee above the ladder times out with valid deadlines: not a deadline failure', async () => {
    chain = congested(400_000); // ladder tops out at 168,750
    const res = await run(makeOp('large withdrawal'));
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectEverySignHasFreshDeadline();
    expect(chain.executed()).toHaveLength(0); // nothing was mined, so nothing aborted on u5009
  });

  it('KNOWN GAP: at the fee cap the kit stops watching exactly when the deadline lapses; the tx is later mined as u5009', async () => {
    // Cap == base fee, so no bump is possible. The router deadline (sign + 120s) and
    // the confirmation window (120s) end together, so a tx that is merely slow (+125s)
    // is reported as a timeout and then fails on chain, paying its fee.
    CONFIG.MAX_TX_FEE_USTX = 50_000;
    chain = new SimChain(0, () => 125_000);
    const res = await run(makeOp('large withdrawal'));
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(chain.status(chain.txs[0].id).tx_status).toBe('abort_by_response');
  });
});

describe('original confirms while a bump is in flight', () => {
  it.each(OPS)('%s: the confirmed original is reported, once, and no second tx executes', async (name) => {
    // Mined at +119s: after the last poll of the first window (+115s) but before the bump goes out (+120s).
    chain = new SimChain(0, (_fee, attempt) => (attempt === 0 ? 119_000 : Infinity));
    const res = await run(makeOp(name));
    expect(signs).toHaveLength(2); // the bump was signed ...
    expect(chain.broadcasts).toBe(1); // ... but the node refused it (nonce already used)
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${'1'.padStart(64, '0')}`, bumps: 1 });
    expect(chain.executed()).toHaveLength(1);
    expectEverySignHasFreshDeadline();
  });

  it('the bump is mined first: the dropped original is ignored and the bump is the single outcome', async () => {
    chain = new SimChain(0, (_fee, attempt) => (attempt === 0 ? Infinity : 10_000));
    const res = await run(makeOp('swap'));
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${'2'.padStart(64, '0')}`, bumps: 1 });
    expect(chain.txs.map((t) => t.status)).toEqual(['dropped_replace_by_fee', 'success']);
  });
});

describe('status lookup failure', () => {
  it('lookups failing for the whole first window do not stop the bump from landing', async () => {
    chain = new SimChain(0, (fee) => (fee >= 75_000 ? 10_000 : Infinity));
    chain.lookupFailsWhen = (now) => now < T0 + 120_000;
    const res = await run(makeOp('add-liquidity'));
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expectEverySignHasFreshDeadline();
  });

  it('KNOWN GAP: lookups failing while the original confirms report failure ("rbf_resubmit_failed") although it succeeded', async () => {
    chain = new SimChain(0, (_fee, attempt) => (attempt === 0 ? 30_000 : Infinity));
    chain.lookupFailsWhen = () => true;
    const res = await run(makeOp('swap'));
    expect(chain.executed().map((t) => t.status)).toEqual(['success']); // on chain it worked
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed' }); // the kit says it failed
    expect(chain.broadcasts).toBe(1); // still exactly one terminal outcome and no extra tx
  });

  it('lookups failing forever with nothing mined: 4 broadcasts, then a single timeout', async () => {
    chain = new SimChain(0, () => Infinity);
    chain.lookupFailsWhen = () => true;
    const res = await run(makeOp('small withdrawal'));
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectEverySignHasFreshDeadline();
  });
});

describe('clock skew between wall time and chain time', () => {
  it('chain 30s ahead of the wall clock: a TTL of 120s still leaves the bumped txs valid', async () => {
    chain = new SimChain(30_000, (fee) => (fee >= 140_000 ? 20_000 : Infinity));
    const res = await run(makeOp('large withdrawal'));
    expect(res).toMatchObject({ ok: true, bumps: 3 });
    expect(chain.executed()[0].status).toBe('success');
  });

  it('chain 60s behind the wall clock: only makes the deadline more lenient', async () => {
    chain = new SimChain(-60_000, (fee) => (fee >= 140_000 ? 20_000 : Infinity));
    const res = await run(makeOp('swap'));
    expect(res).toMatchObject({ ok: true, bumps: 3 });
  });

  it('KNOWN GAP: chain more than TTL ahead of the wall clock: every signature is dead on arrival, fix or not', async () => {
    chain = new SimChain(150_000, () => 20_000); // chain is 150s ahead; deadline = wall + 120s
    const res = await run(makeOp('add-liquidity'));
    expect(chain.executed().map((t) => t.status)).toEqual(['abort_by_response']);
    expect(res).toMatchObject({ ok: false });
    expect(res.status).toMatch(/^abort/);
    expectEverySignHasFreshDeadline(); // the fix stamps from the wall clock, which is the wrong clock here
  });
});

describe('fee cap exhaustion', () => {
  it('cap reached mid-ladder: stops with timeout_max_fee, never signs above the cap, deadlines stay fresh', async () => {
    CONFIG.MAX_TX_FEE_USTX = 100_000;
    chain = new SimChain(0, () => Infinity);
    const res = await run(makeOp('large withdrawal'));
    expect(signs.map((s) => s.fee)).toEqual([50_000, 75_000, 100_000]);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 2, fee: BigInt(100_000) });
    expectEverySignHasFreshDeadline();
    expectOnlyFeeAndDeadlineVary();
  });

  it('base fee above the cap is clamped to the cap and not bumped', async () => {
    CONFIG.MAX_TX_FEE_USTX = 60_000;
    chain = new SimChain(0, () => Infinity);
    const res = await run(makeOp('add-liquidity'), 90_000);
    expect(signs.map((s) => s.fee)).toEqual([60_000]);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0 });
  });

  it('a tx that confirms at the capped fee is a success, not a cap failure', async () => {
    CONFIG.MAX_TX_FEE_USTX = 100_000;
    chain = new SimChain(0, (fee) => (fee >= 100_000 ? 10_000 : Infinity));
    const res = await run(makeOp('swap'));
    expect(res).toMatchObject({ ok: true, bumps: 2, fee: BigInt(100_000) });
  });
});

describe('no duplicate terminal outcomes', () => {
  it.each(OPS)('%s: exactly one tx executes per nonce however the race falls', async (name) => {
    for (const lag of [1_000, 60_000, 119_000, 121_000, 125_000, 241_000, 361_000, 479_000]) {
      signs.length = 0;
      vi.setSystemTime(Date.now() + 3_600_000);
      chain = new SimChain(0, () => lag);
      const res = await run(makeOp(name));
      const done = chain.executed();
      expect(done.length).toBeLessThanOrEqual(1);
      if (res.ok) expect(done[0]?.status).toBe('success');
      for (const t of chain.txs) if (t !== done[0]) expect(['dropped_replace_by_fee', 'pending']).toContain(t.status);
    }
  });
});
