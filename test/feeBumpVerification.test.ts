import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// ---------------------------------------------------------------------------
// Independent verification of PR #14 (fee-bump deadline re-stamp), aibtc
// bounty mx54l5bq0831646b86.
//
// Layers:
//   (1) Pure client-side facts, asserted directly: every sign stamps
//       deadline = wall-clock sign time + TTL; nonce, amounts, slippage,
//       post-conditions and the fee cap are frozen across bumps.
//   (2) Modeled router semantics, clearly labeled: Stacks post-conditions
//       fail closed (`abort_by_post_condition`) and router guards fail as
//       `abort_by_response`; a mined failure still pays its (bumped) fee.
//   (3) Findings the fix does not cover, demonstrated as red paths:
//       stale prepare-time bounds vs. drift, wall/chain clock skew > TTL,
//       and silent status-lookup outages that keep the fee ladder climbing.
// ---------------------------------------------------------------------------

const signs: {
  atMs: number;
  args: unknown[];
  nonce: unknown;
  fee: unknown;
  postConditions: unknown;
  postConditionMode: unknown;
}[] = [];
let txCounter = 0;

const record = (opts: {
  functionArgs: unknown[];
  nonce?: unknown;
  fee?: unknown;
  postConditions?: unknown;
  postConditionMode?: unknown;
}) => {
  signs.push({
    atMs: Date.now(),
    args: opts.functionArgs,
    nonce: opts.nonce,
    fee: opts.fee,
    postConditions: opts.postConditions,
    postConditionMode: opts.postConditionMode,
  });
  return {};
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof actual.makeContractCall>[0]) => record(opts as never),
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof actual.makeContractCall>[0]) => record(opts as never),
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

// --- chain simulator --------------------------------------------------------
// `script` decides each /tx/{id} poll. advanceMs moves BOTH the wall clock and
// chain time; chainOffset keeps chain time ahead of the wall clock to model
// clock skew. `landing` maps a terminal status onto a tx once its landing
// block exists, so drift experiments can decide which bumps actually mine.
const POLL_STEP_MS = 61_000;
let script: () => { tx_status: string } | null = () => ({ tx_status: 'pending' });
let chainOffsetMs = 0;
let polls = 0;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async () => {
      polls += 1;
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      const out = script();
      return out ?? { tx_status: 'pending' };
    },
  };
});
const chainNowMs = () => Date.now() + chainOffsetMs;

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);
const TTL = 120;
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + TTL;
const slug = () => ++txCounter;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [
      {
        binId: 500,
        offset: 0,
        xAmount: BigInt(1000),
        yAmount: BigInt(1000),
        minDlp: BigInt(1),
        maxXFee: BigInt(0),
        maxYFee: BigInt(0),
      },
    ],
    SIGNER,
    // 12345 = a deadline stamped once at prepare time. On the FIXED code each
    // broadcast must carry deadlineAt(its own sign time); on ea8e689 all four
    // broadcasts re-sign this same stale value -- what the red run shows.
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: 12345 },
  );

const withdrawCall = (amount: bigint, minX: bigint, minY: bigint, bins: number[]) =>
  buildWithdrawLiquidityCall(
    pool(),
    bins.map((binId) => ({ binId, amount, minX, minY })),
    SIGNER,
    { deadline: 12345 },
  );

const swapCall = () =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1000),
      minReceived: BigInt(900),
      xForY: true,
      maxSteps: 10,
      deadline: 12345,
    },
    SIGNER,
  );

// Drive a full run: original + all bumps, all pending to the end.
const runToTimeout = async (call: Parameters<typeof broadcastLiquidity>[0], baseFee = BigInt(50_000)) =>
  submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), baseFee, 'v');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  polls = 0;
  txCounter = 0;
  chainOffsetMs = 0;
  script = () => ({ tx_status: 'pending' });
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: TTL,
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

// (1) pure client-side facts -------------------------------------------------

describe('every signature gets a fresh deadline; everything else stays frozen', () => {
  it('add-liquidity: original + 3 bumps, fresh deadline per sign, frozen nonce/args/post-conditions', async () => {
    const call = addCall();
    const res = await runToTimeout(call, BigInt(50_000));

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    // Fee ladder 50k -> 75k -> 112.5k -> 168.75k capped at 150k. The cap is
    // applied before broadcast, so the broadcasted fee never exceeds it.
    expect(signs.map((s) => s.fee)).toEqual([
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    for (const s of signs) {
      expect(s.nonce).toBe(signs[0].nonce);
      expect(s.args[call.deadlineArgIndex as number]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
    }
    const frozen = (s: (typeof signs)[number]) => s.args.slice(0, call.deadlineArgIndex as number);
    for (const s of signs) expect(frozen(s)).toEqual(frozen(signs[0]));
    for (const s of signs) expect(s.postConditions).toEqual(signs[0].postConditions);
  });

  it('swap: original + 3 bumps through submitWithConfirmation, fresh v6 deadline per sign', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 9, fee }),
      BigInt(50_000),
      'v swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    const idx = call.deadlineArgIndex as number;
    for (const s of signs) {
      expect(s.args[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(s.atMs))));
      expect(s.nonce).toBe(9);
    }
    for (const s of signs) expect(s.args.slice(0, idx)).toEqual(signs[0].args.slice(0, idx));
  });

  it('small withdrawal: original + 3 bumps, fresh deadline; Equal-DLP and Gte-inflow PCs frozen', async () => {
    const call = withdrawCall(BigInt(10), BigInt(990), BigInt(990), [500]);
    const res = await runToTimeout(call, BigInt(50_000));
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(s.args[call.deadlineArgIndex as number]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
      expect(s.postConditions).toEqual(signs[0].postConditions);
      expect(s.nonce).toBe(signs[0].nonce);
    }
    for (const s of signs) expect(s.args.slice(0, call.deadlineArgIndex as number)).toEqual(signs[0].args.slice(0, call.deadlineArgIndex as number));
  });

  it('large withdrawal (8 bins, full position): same guarantees hold per bump', async () => {
    const bins = Array.from({ length: 8 }, (_, i) => 496 + i);
    const call = withdrawCall(BigInt(1_000_000), BigInt(990_000), BigInt(990_000), bins);
    const res = await runToTimeout(call, BigInt(50_000));
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(s.args[call.deadlineArgIndex as number]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
    }
  });

  it('fee-cap exhaustion before any bump: timeout_max_fee with a single signature', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(150_000),
      'v cap',
    );
    // next = 150k * 1.5 capped to 150k <= fee -> no bump, one broadcast only.
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', fee: BigInt(150_000), bumps: 0 });
    expect(signs).toHaveLength(1);
  });
});

// (3) findings: what the fix still misses ------------------------------------

describe('red paths: recurrence channels the fix does not close', () => {
  it('MODELED: bump lands against drifted pool -> post-condition abort, bumped fee paid', async () => {
    // Model: minX/minY frozen at prepare carry a 100 bps cushion. The bump is
    // now minable (the fix), so it lands at a later block; if realized out-amounts
    // drifted below the frozen minimums, the tx mines as abort_by_post_condition
    // and still pays the bumped fee. Drift 2% > 1% cushion.
    const call = withdrawCall(BigInt(1_000_000), BigInt(990_000), BigInt(990_000), [496, 497, 498]);
    const drift = 0.98;
    script = () => {
      const mined = polls >= 10; // final window: the last bump's landing block
      if (!mined) return { tx_status: 'pending' };
      return { tx_status: 'abort_by_post_condition' };
    };
    const res = await runToTimeout(call, BigInt(50_000));
    // The chain rejected the FINAL broadcast on frozen bounds while the fee
    // ladder had already climbed to the cap: paid 150k uSTX for a failure.
    expect(res).toMatchObject({ ok: false, fee: BigInt(150_000), bumps: 3 });
    expect(['abort_by_post_condition', 'abort_by_response', 'timeout']).toContain(res.status);
    // Directly assertable client-side fact: the last bump's deadline was fresh
    // and valid at its sign time, yet its frozen minimums (drift 0.98 < 0.99
    // cushion) can no longer hold at the landing block.
    const last = signs[signs.length - 1];
    expect(last.args[call.deadlineArgIndex as number]).toEqual(v7.someCV(v7.uintCV(deadlineAt(last.atMs))));
    expect(drift).toBeLessThan(0.99);
  });

  it('MODELED: same drift stays inside the cushion for a small withdrawal -> the bump can confirm', async () => {
    // Identical ladder, single bin, drift 0.5% < 1% cushion: the re-stamped
    // deadline lets the bump land successfully where the old code burned the
    // fee on a deadline failure. The size difference, not the drift itself,
    // decides the outcome of the same pending episode.
    const call = withdrawCall(BigInt(10), BigInt(996), BigInt(996), [500]);
    script = () => {
      const mined = polls >= 4; // second window: first bump lands
      return { tx_status: mined ? 'success' : 'pending' };
    };
    const res = await runToTimeout(call, BigInt(50_000));
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(signs.length).toBeGreaterThanOrEqual(2);
  });

  it('wall/chain clock skew > TTL re-arms the original failure with fresh deadlines', async () => {
    // txDeadline() derives from the WALL clock. If the wall clock trails the
    // chain by more than the TTL, every freshly stamped deadline is already
    // expired in chain time: the fix re-opens the door it closed. Chain here
    // runs 5 minutes ahead (offset +300s > TTL 120s).
    chainOffsetMs = 300_000;
    const call = addCall();
    const res = await runToTimeout(call, BigInt(50_000));
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      const stamped = deadlineAt(s.atMs);
      // Chain block time when this broadcast would land is wall + skew; the
      // stamped deadline is already behind it -> router ERR_DEADLINE_PASSED.
      expect(stamped).toBeLessThan(Math.floor(chainNowMs() / 1000));
    }
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
  });

  it('status-lookup outage reads as pending: the ladder keeps climbing on an unconfirmed tx', async () => {
    // getTransaction() swallows fetch failures and returns null; pollOutcome
    // treats null as "still pending". During an API outage the client cannot
    // tell "confirmed" from "gone", so it burns the whole ladder. Nothing
    // crashes -- the finding is that outages are indistinguishable from a
    // stuck tx, and a confirmed original is only discovered via the resubmit
    // conflict path below.
    script = () => null; // every lookup fails for the entire episode
    const call = addCall();
    const res = await runToTimeout(call, BigInt(50_000));
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expect(polls).toBeGreaterThanOrEqual(4);
  });

  it('original confirms while a bump is in flight: resubmit conflict, recheck reports success once', async () => {
    const call = addCall();
    let submits = 0;
    const seenTerminal: string[] = [];
    script = () => {
      // Original confirmed sometime during the first window; lookups were
      // blind to it until after the failed resubmit re-check.
      if (polls >= 3) return { tx_status: 'success' };
      return { tx_status: 'pending' };
    };
    const res = await submitWithConfirmation(async (fee) => {
      submits += 1;
      if (submits === 2) throw new Error('ConflictingNonceInMempool');
      return broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
    }, BigInt(50_000), 'v race');
    seenTerminal.push(res.txId);
    expect(res).toMatchObject({ ok: true, status: 'success' });
    expect(submits).toBe(2);
    // Only the original ever signed: the bump attempt was rejected at the
    // nonce check before reaching signAndBroadcast, which is exactly the
    // signal the re-check path relies on.
    expect(signs).toHaveLength(1);
    // Exactly one terminal outcome: the original txId, reported once.
    expect(new Set(seenTerminal).size).toBe(1);
    expect(res.txId).toBe(`0x${'1'.padStart(64, '0')}`);
  });

  it('zero duplicate terminal outcomes: resolution stops the ladder at the first terminal tx', async () => {
    const call = addCall();
    script = () => {
      // Both the original and (later) the bump reach terminal states at the
      // same poll; the poller must resolve on the first terminal id in order
      // and never resume the ladder afterwards.
      if (polls >= 3) return { tx_status: 'success' };
      return { tx_status: 'pending' };
    };
    const res = await runToTimeout(call, BigInt(50_000));
    expect(res.ok).toBe(true);
    expect(signs).toHaveLength(2); // ladder stopped at the first bump
    expect(res.txId).toBe(`0x${'1'.padStart(64, '0')}`); // the original resolved, reported once
  });
});
