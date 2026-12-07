// Independent verification of PR #14 (49d5276): "re-stamp the router deadline on
// every sign so fee bumps can succeed".
//
// Everything between the real prepare* functions and makeContractCall is the
// shipped code path: prepareAddLiquidity / prepareSwap / prepareWithdrawLiquidity
// -> submitWithConfirmation -> broadcastLiquidity (v7) or signAndBroadcast (v6).
// Only three edges are replaced, all offline:
//   - makeContractCall / broadcastTransaction (v6 and v7): record the signed call
//     and hand it to a simulated mempool. No key, no signature, no network.
//   - fetchJson (the Hiro tx-status read): answered by the simulated chain.
//     Any other URL throws, so a stray network read fails the test.
//   - the Bitflow BFF reads used by prepare*: fixed fixtures.
// The simulated chain keeps its own clock (wall + skew), applies Stacks
// replace-by-fee (a higher-fee tx at the same nonce supersedes the live one),
// mines a tx when the scenario says a block would include it, and enforces the
// router rule: the call reverts with ERR_DEADLINE_PASSED (err u5009) when the
// block's stacks-block-time is past the signed deadline. Indexer lag (block mined
// but not yet visible to the status endpoint) can be modelled per test.
//
// The file only imports APIs that already existed at ea8e689, and derives the
// expected deadline itself, so the same bytes run on the pre-fix commit (red) and
// on 49d5276 / a447820 (green). Tests named "FINDING" pin behaviour the fix does
// not change; they stay green on the fix and document what it still misses.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, prepareAddLiquidity, prepareWithdrawLiquidity } from '../src/liquidity';
import { prepareSwap } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

/* eslint-disable @typescript-eslint/no-explicit-any */

const sim = vi.hoisted(() => {
  interface Sign { lib: 'v6' | 'v7'; wallMs: number; chainMs: number; opts: any; deadline: number | null }
  interface Tx {
    index: number; txid: string; nonce: number; fee: bigint; deadline: number | null;
    sign: Sign; broadcastChainMs: number; replacedChainMs: number;
  }
  interface Mined { nonce: number; txid: string; index: number; status: string; blockChainMs: number; fee: bigint }
  const s = {
    skewMs: 0, // chain clock minus wall clock
    lookupStepMs: 300, // wall time one status lookup takes (round trip)
    indexerLagMs: 0,
    // ms after a tx's broadcast (chain clock) at which a block would include it,
    // or null if no block includes it while it is the live tx at its nonce.
    includeAfterMs: (_tx: Tx): number | null => null,
    lookupFails: (_wallMs: number): boolean => false,
    fx: { quotes: null as any, bins: null as any, userBins: null as any },
    signs: [] as Sign[],
    txs: [] as Tx[],
    mined: new Map<number, Mined>(),
    terminal: [] as Mined[],
    rejected: [] as { nonce: number; reason: string; wallMs: number }[],
    lookups: 0,
    failedLookups: 0,
  };
  const chainNow = () => Date.now() + s.skewMs;
  // add, swap and withdraw all carry the router deadline as their LAST argument,
  // `(optional uint)`. v6: {type, value:{type, value: bigint}}; v7: {type:'some', value:{type:'uint', value:'n'}}.
  const deadlineOf = (args: any[]): number | null => {
    const last = args[args.length - 1];
    const inner = last && last.value && last.value.value;
    return inner === undefined || inner === null ? null : Number(inner);
  };
  const settle = () => {
    const now = chainNow();
    const nonces = new Set(s.txs.map((t) => t.nonce));
    for (const nonce of nonces) {
      if (s.mined.has(nonce)) continue;
      let best: { tx: Tx; at: number } | null = null;
      for (const tx of s.txs.filter((t) => t.nonce === nonce)) {
        const after = s.includeAfterMs(tx);
        if (after === null) continue;
        const at = tx.broadcastChainMs + after;
        if (at >= tx.replacedChainMs || at > now) continue; // superseded first, or not yet
        if (!best || at < best.at) best = { tx, at };
      }
      if (!best) continue;
      const { tx, at } = best;
      const ok = tx.deadline === null || Math.floor(at / 1000) <= tx.deadline;
      const m: Mined = { nonce, txid: tx.txid, index: tx.index, status: ok ? 'success' : 'abort_by_response', blockChainMs: at, fee: tx.fee };
      s.mined.set(nonce, m);
      s.terminal.push(m);
    }
  };
  const sign = (lib: 'v6' | 'v7', opts: any) => {
    const rec: Sign = { lib, wallMs: Date.now(), chainMs: chainNow(), opts, deadline: deadlineOf(opts.functionArgs) };
    s.signs.push(rec);
    return { __sign: rec };
  };
  const broadcast = (txArg: any) => {
    settle();
    const rec: Sign = (txArg && txArg.transaction ? txArg.transaction : txArg).__sign;
    const nonce = Number(rec.opts.nonce);
    if (s.mined.has(nonce)) {
      s.rejected.push({ nonce, reason: 'BadNonce', wallMs: Date.now() });
      return { error: 'transaction rejected', reason: 'BadNonce' };
    }
    const now = chainNow();
    for (const t of s.txs) if (t.nonce === nonce && t.replacedChainMs === Infinity) t.replacedChainMs = now;
    const tx: Tx = {
      index: s.txs.length, txid: (s.txs.length + 1).toString(16).padStart(64, '0'), nonce,
      fee: BigInt(rec.opts.fee), deadline: rec.deadline, sign: rec, broadcastChainMs: now, replacedChainMs: Infinity,
    };
    s.txs.push(tx);
    return { txid: tx.txid };
  };
  const status = (txid: string) => {
    s.lookups++;
    settle();
    const failing = s.lookupFails(Date.now());
    let out: any;
    if (!failing) {
      const tx = s.txs.find((t) => t.txid === txid);
      const m = tx ? s.mined.get(tx.nonce) : undefined;
      if (tx && m && chainNow() >= m.blockChainMs + s.indexerLagMs) {
        out = m.txid === txid
          ? { tx_status: m.status, tx_result: { repr: m.status === 'success' ? '(ok true)' : '(err u5009)' } }
          : { tx_status: 'dropped_replace_by_fee' };
      } else if (tx && tx.replacedChainMs !== Infinity) out = { tx_status: 'dropped_replace_by_fee' };
      else out = { tx_status: 'pending' };
    }
    vi.setSystemTime(Date.now() + s.lookupStepMs);
    if (failing) {
      s.failedLookups++;
      throw new Error('HTTP 503 from status endpoint (simulated outage)');
    }
    return out;
  };
  const reset = () => {
    Object.assign(s, {
      skewMs: 0, lookupStepMs: 300, indexerLagMs: 0, includeAfterMs: () => null, lookupFails: () => false,
      signs: [], txs: [], mined: new Map(), terminal: [], rejected: [], lookups: 0, failedLookups: 0,
    });
  };
  // Let chain time run on after submitWithConfirmation returned, to see what the
  // mempool eventually does with whatever was still live.
  const runOn = (ms: number) => { vi.setSystemTime(Date.now() + ms); settle(); };
  return { s, sign, broadcast, status, reset, runOn, chainNow, deadlineOf };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<any>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: any) => sim.sign('v6', opts),
    broadcastTransaction: async (tx: any) => sim.broadcast(tx),
  };
});
vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<any>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: any) => sim.sign('v7', opts),
    broadcastTransaction: async (arg: any) => sim.broadcast(arg),
  };
});
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<any>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const m = /\/extended\/v1\/tx\/0x([0-9a-f]{64})$/.exec(url);
      if (m) return sim.status(m[1]);
      throw new Error(`network fenced in tests: ${url}`);
    },
    fetchJsonAllowMissing: async (url: string) => {
      throw new Error(`network fenced in tests: ${url}`);
    },
    getBinTotalSupply: async () => BigInt(1_000_000_000),
  };
});
vi.mock('../src/bitflow', async () => {
  const actual = await vi.importActual<any>('../src/bitflow');
  return {
    ...actual,
    fetchQuotesPool: async () => sim.s.fx.quotes,
    fetchPoolBins: async () => sim.s.fx.bins,
    fetchUserBins: async () => sim.s.fx.userBins,
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 42;
const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);
// prepare -> first sign is not instant in the bot (preflight reads nonce, fee and
// balances in between). 3 s makes "deadline = sign time + TTL" distinguishable
// from "deadline = prepare time + TTL" on the original broadcast too.
const PREPARE_TO_SIGN_MS = 3_000;
const LARGE_BINS = 40;
const saved = { ...CONFIG };

type Kind = 'add-liquidity' | 'swap' | 'withdraw-small' | 'withdraw-large';
const KINDS: Kind[] = ['add-liquidity', 'swap', 'withdraw-small', 'withdraw-large'];

const fixtures = () => {
  const bins = [];
  for (let id = 440; id <= 560; id++) {
    bins.push({ bin_id: id, reserve_x: '1000000', reserve_y: '1000000000', price: String(1000 * 1e8), liquidity: '1000000000' });
  }
  const userBins = [];
  for (let i = 0; i < LARGE_BINS; i++) userBins.push({ bin_id: 480 + i, userShares: '250000000' });
  return {
    quotes: {
      pool_id: POOL, pool_token: POOL, token_x: CONFIG.BASE_TOKEN_CONTRACT, token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
      bin_step: 10, active_bin: 500, pool_status: true, active: true, quotable: true,
      x_protocol_fee: 4, x_provider_fee: 6, x_variable_fee: 0, y_protocol_fee: 4, y_provider_fee: 6, y_variable_fee: 0,
    },
    bins: { success: true, pool_id: POOL, bins },
    userBins,
  };
};

const prepare = async (kind: Kind): Promise<{ call: any; send: (call: any, ctx: any) => Promise<string> }> => {
  switch (kind) {
    case 'add-liquidity':
      return {
        call: (await prepareAddLiquidity({ poolId: POOL, signer: SIGNER, xAmount: BigInt(50_000), yAmount: BigInt(50_000_000) })).call,
        send: broadcastLiquidity,
      };
    case 'swap':
      return { call: (await prepareSwap({ poolId: POOL, signer: SIGNER, sell: 'base', amountIn: BigInt(10_000) })).call, send: signAndBroadcast };
    case 'withdraw-small':
      return {
        call: (await prepareWithdrawLiquidity({ poolId: POOL, signer: SIGNER, binIds: [500], percentage: 25 })).call,
        send: broadcastLiquidity,
      };
    case 'withdraw-large':
      return { call: (await prepareWithdrawLiquidity({ poolId: POOL, signer: SIGNER, percentage: 100 })).call, send: broadcastLiquidity };
  }
};

// Expected deadline for a signature made at wall time `ms` (what the fix claims).
const stamp = (ms: number) => Math.floor(ms / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const run = async (kind: Kind, baseFee = BigInt(50_000)) => {
  const { call, send } = await prepare(kind);
  const preparedAt = Date.now();
  vi.setSystemTime(preparedAt + PREPARE_TO_SIGN_MS);
  const capBefore = CONFIG.MAX_TX_FEE_USTX;
  // wallet.ts sleeps TX_POLL_INTERVAL_MS between poll rounds with setTimeout.
  // While the loop runs, a sleep moves the simulated clock by its full length
  // and yields at once, so the default 5 s poll cadence is kept without waiting.
  const realSetTimeout = globalThis.setTimeout;
  (globalThis as any).setTimeout = (fn: () => void, ms?: number) => {
    vi.setSystemTime(Date.now() + (ms ?? 0));
    return realSetTimeout(fn, 0);
  };
  let res;
  try {
    res = await submitWithConfirmation((fee) => send(call, { address: SIGNER, nonce: NONCE, fee }), baseFee, `sim ${kind}`);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  const returnedAt = { wallMs: Date.now(), txs: sim.s.txs.length, signs: sim.s.signs.length };
  return { res, call, preparedAt, capBefore, returnedAt, baseFee };
};

// The PR's contract for every signature, checked on all of them (original,
// each bump, and any bump that was signed but refused at broadcast).
const expectEverySignatureSound = (r: Awaited<ReturnType<typeof run>>) => {
  const { call, capBefore, baseFee } = r;
  const signs = sim.s.signs;
  expect(signs.length).toBeGreaterThan(0);
  const strip = (args: any[]) => args.slice(0, args.length - 1);
  const ladder: bigint[] = [];
  let fee = baseFee > BigInt(capBefore) ? BigInt(capBefore) : baseFee;
  for (let i = 0; i < signs.length; i++) {
    ladder.push(fee);
    const next = BigInt(Math.ceil(Number(fee) * CONFIG.TX_FEE_BUMP_MULTIPLIER));
    fee = next > BigInt(capBefore) ? BigInt(capBefore) : next;
  }
  signs.forEach((sg, i) => {
    // 1. deadline = this signature's sign time + configured TTL
    expect(sg.deadline, `signature #${i} deadline`).toBe(stamp(sg.wallMs));
    // 2. nonce never changes (replace-by-fee needs the same nonce)
    expect(Number(sg.opts.nonce), `signature #${i} nonce`).toBe(NONCE);
    // 3. amounts, min-out / min-dlp / min-x / min-y, bin tolerance, traits: every
    //    argument except the deadline is byte-for-byte the prepared call
    expect(strip(sg.opts.functionArgs), `signature #${i} args`).toEqual(strip(call.functionArgs));
    expect(sg.opts.functionArgs.length).toBe(call.functionArgs.length);
    // 4. post-conditions and their mode never change
    expect(sg.opts.postConditions, `signature #${i} post-conditions`).toEqual(call.postConditions);
    expect(sg.opts.postConditionMode).toEqual(call.postConditionMode);
    expect(sg.opts.functionName).toBe(call.functionName);
    // 5. fee follows the ladder and never exceeds the cap; the cap never moves
    expect(BigInt(sg.opts.fee), `signature #${i} fee`).toBe(ladder[i]);
    expect(BigInt(sg.opts.fee) <= BigInt(capBefore)).toBe(true);
  });
  expect(CONFIG.MAX_TX_FEE_USTX).toBe(capBefore);
  // fees strictly increase across replacements (otherwise the node refuses RBF)
  for (let i = 1; i < signs.length; i++) expect(BigInt(signs[i].opts.fee) > BigInt(signs[i - 1].opts.fee)).toBe(true);
};

// Exactly one terminal outcome per nonce on chain, and the reported result is
// that outcome (no success reported for a tx that reverted, no second success).
const expectSingleTruthfulOutcome = (r: Awaited<ReturnType<typeof run>>) => {
  expect(sim.s.terminal).toHaveLength(1);
  const t = sim.s.terminal[0];
  expect(r.res.txId).toBe(`0x${t.txid}`);
  expect(r.res.status).toBe(t.status);
  expect(r.res.ok).toBe(t.status === 'success');
  // nothing was broadcast after the loop returned
  expect(sim.s.txs.length).toBe(r.returnedAt.txs);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  sim.reset();
  sim.s.fx = fixtures();
  Object.assign(CONFIG, {
    SIGNER_KEY: 'never-used-signing-is-mocked',
    SIGNER_ADDRESS: SIGNER,
    BFF_API_VERSION: 'v2',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 5_000, // default; sleeps advance the simulated clock (see run())
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe.each(KINDS)('%s: original submit + all three fee bumps', (kind) => {
  it('every signature gets deadline = sign time + TTL; nonce, amounts, slippage, post-conditions and fee cap never change', async () => {
    const r = await run(kind);
    expect(r.res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(sim.s.signs.map((x) => Number(x.opts.fee))).toEqual([50_000, 75_000, 112_500, 150_000]);
    expect(sim.s.signs).toHaveLength(4);
    // the original is stamped at its own sign time, not at prepare time
    expect(sim.s.signs[0].deadline).toBe(stamp(r.preparedAt + PREPARE_TO_SIGN_MS));
    // each bump goes out only after the previous deadline window closed
    for (let i = 1; i < 4; i++) expect(Math.floor(sim.s.signs[i].wallMs / 1000)).toBeGreaterThanOrEqual(sim.s.signs[i - 1].deadline as number);
    expectEverySignatureSound(r);
    expect(sim.s.terminal).toHaveLength(0);
  });

  it('third bump mined 60 s after its broadcast confirms (pre-fix: err u5009 with the 0.15 STX fee paid)', async () => {
    sim.s.includeAfterMs = (tx) => (tx.index === 3 ? 60_000 : null);
    const r = await run(kind);
    expect(r.res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expectEverySignatureSound(r);
    expectSingleTruthfulOutcome(r);
    expect(sim.s.terminal[0].index).toBe(3);
  });

  it('first bump confirms while the second bump is in flight: one outcome, refused bump not double-counted', async () => {
    // bump 1 is included 112 s after broadcast; the indexer shows it 10 s later,
    // after the loop already signed bump 2, whose broadcast is refused (nonce used).
    sim.s.indexerLagMs = 10_000;
    sim.s.includeAfterMs = (tx) => (tx.index === 1 ? 112_000 : null);
    const r = await run(kind);
    expect(r.res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expect(sim.s.rejected).toHaveLength(1);
    expect(sim.s.signs).toHaveLength(3); // original, bump 1, refused bump 2
    expect(sim.s.txs).toHaveLength(2);
    expectEverySignatureSound(r);
    expectSingleTruthfulOutcome(r);
    expect(sim.s.terminal[0].index).toBe(1);
  });
});

describe('original confirms while a bump is in flight', () => {
  it.each(KINDS)('%s: original included at 119 s, indexed 3 s later; bump 1 refused; reported once as the original', async (kind) => {
    sim.s.indexerLagMs = 3_000;
    sim.s.includeAfterMs = (tx) => (tx.index === 0 ? 119_000 : null);
    const r = await run(kind);
    expect(r.res).toMatchObject({ ok: true, status: 'success', bumps: 1, fee: BigInt(75_000) });
    expect(r.res.txId).toBe(`0x${sim.s.txs[0].txid}`);
    expect(sim.s.rejected).toHaveLength(1);
    expectEverySignatureSound(r);
    expectSingleTruthfulOutcome(r);
  });

  it('FINDING: if the indexer lags more than the 2 x TX_POLL_INTERVAL_MS re-check (10 s), a confirmed original is reported rbf_resubmit_failed', async () => {
    sim.s.indexerLagMs = 15_000;
    sim.s.includeAfterMs = (tx) => (tx.index === 0 ? 119_000 : null);
    const r = await run('swap');
    expect(sim.s.terminal).toEqual([expect.objectContaining({ index: 0, status: 'success' })]);
    expect(r.res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed', bumps: 1 });
    expectEverySignatureSound(r);
  });
});

describe('status lookup failure', () => {
  it.each(KINDS)('%s: status endpoint down for 55 s while bump 2 mines; loop recovers with one truthful outcome', async (kind) => {
    const start = T0 + PREPARE_TO_SIGN_MS;
    sim.s.lookupFails = (w) => w >= start + 245_000 && w < start + 300_000;
    sim.s.includeAfterMs = (tx) => (tx.index === 2 ? 30_000 : null);
    const r = await run(kind);
    expect(sim.s.failedLookups).toBeGreaterThan(0);
    expect(r.res).toMatchObject({ ok: true, status: 'success', bumps: 2, fee: BigInt(112_500) });
    expectEverySignatureSound(r);
    expectSingleTruthfulOutcome(r);
  });

  it('FINDING: a lasting status outage turns a confirmed original into rbf_resubmit_failed and spends a bump signature', async () => {
    // Original confirms 30 s in, but every lookup fails. getTransaction() maps
    // the error to null == "pending", so the loop bumps, the node refuses the
    // bump (nonce used), the re-check also fails, and the caller is told the
    // swap failed although it executed. Unchanged by PR #14.
    sim.s.lookupFails = () => true;
    sim.s.includeAfterMs = (tx) => (tx.index === 0 ? 30_000 : null);
    const r = await run('swap');
    expect(sim.s.terminal).toEqual([expect.objectContaining({ index: 0, status: 'success' })]);
    expect(r.res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed', bumps: 1 });
    expect(sim.s.rejected).toHaveLength(1);
    expectEverySignatureSound(r);
  });
});

describe('clock skew between wall time and chain time', () => {
  it.each([
    ['chain 30 s ahead of wall', 30_000],
    ['chain 30 s behind wall', -30_000],
  ])('%s: deadlines follow the wall clock and the third bump still confirms', async (_label, skew) => {
    for (const kind of KINDS) {
      sim.reset();
      sim.s.fx = fixtures();
      vi.setSystemTime(T0);
      sim.s.skewMs = skew;
      sim.s.includeAfterMs = (tx) => (tx.index === 3 ? 60_000 : null);
      const r = await run(kind);
      expect(r.res, kind).toMatchObject({ ok: true, status: 'success', bumps: 3 });
      expectEverySignatureSound(r);
      expectSingleTruthfulOutcome(r);
      // window measured on the chain clock = TTL - skew
      for (const sg of sim.s.signs) {
        expect((sg.deadline as number) - Math.floor(sg.chainMs / 1000)).toBe(CONFIG.TX_DEADLINE_SECONDS - Math.round(skew / 1000));
      }
    }
  });

  it('FINDING: with the chain clock 100 s ahead, a fresh signature has only ~20 s of chain time and a 30 s inclusion reverts u5009', async () => {
    sim.s.skewMs = 100_000;
    sim.s.includeAfterMs = (tx) => (tx.index === 3 ? 30_000 : null);
    const r = await run('withdraw-large');
    expect(r.res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 3 });
    expectEverySignatureSound(r);
    expectSingleTruthfulOutcome(r);
  });
});

describe('fee cap exhaustion', () => {
  it.each(KINDS)('%s: cap 0.1 STX stops at 0.05 -> 0.075 -> 0.1 with timeout_max_fee, never above the cap', async (kind) => {
    CONFIG.MAX_TX_FEE_USTX = 100_000;
    const r = await run(kind);
    expect(r.res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 2, fee: BigInt(100_000) });
    expect(sim.s.signs.map((x) => Number(x.opts.fee))).toEqual([50_000, 75_000, 100_000]);
    expectEverySignatureSound(r);
    expect(sim.s.terminal).toHaveLength(0);
  });

  it.each(KINDS)('%s: base fee above the cap is clamped to the cap and never bumped', async (kind) => {
    const r = await run(kind, BigInt(400_000));
    expect(r.res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(150_000) });
    expect(sim.s.signs).toHaveLength(1);
    expectEverySignatureSound(r);
  });
});

describe('large withdrawal: does the failure recur after the fix, and why', () => {
  it('FINDING: any signature included more than TTL after its own sign time still reverts u5009 (TTL == confirmation timeout)', async () => {
    // No version is included within 120 s of its own signing (each is replaced
    // at exactly 120 s); the last one lands 125 s after signing, after the loop
    // already returned "timeout". The chain records err u5009 and the 0.15 STX fee.
    sim.s.includeAfterMs = () => 125_000;
    const r = await run('withdraw-large');
    expect(r.res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(sim.s.terminal).toHaveLength(0);
    sim.runOn(60_000);
    expect(sim.s.terminal).toEqual([expect.objectContaining({ index: 3, status: 'abort_by_response', fee: BigInt(150_000) })]);
    expectEverySignatureSound(r);
  });

  it('FINDING (new with the fix): last bump mined at 115 s and indexed at 125 s is reported "timeout" but succeeds on chain', async () => {
    // Pre-fix this tx could only revert, so "timeout" was always a failure.
    // Post-fix it can still execute after the caller was told it failed.
    sim.s.indexerLagMs = 10_000;
    sim.s.includeAfterMs = (tx) => (tx.index === 3 ? 115_000 : null);
    const r = await run('withdraw-large');
    expect(r.res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(sim.s.terminal).toEqual([expect.objectContaining({ index: 3, status: 'success' })]);
    expectEverySignatureSound(r);
  });
});
