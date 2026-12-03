// Independent audit of the fee-bump deadline fix (PR #14) for AIBTC bounty
// mx54l5bq0831646b867f.
//
// What this pins down, by driving the REAL submitWithConfirmation loop with
// only signing, broadcast and tx-status stubbed:
//
//   1. Every signature — original plus all three replace-by-fee bumps —
//      carries deadline = sign time + TX_DEADLINE_SECONDS, for add-liquidity,
//      swap, a small withdrawal (1 bin) and a large withdrawal (40 bins).
//   2. Nonce, amounts, slippage bounds, post-conditions and the fee cap never
//      change across bumps; only the fee rises (0.05 -> 0.075 -> 0.1125 ->
//      0.15 STX, capped at MAX_TX_FEE_USTX).
//   3. The original confirming while a bump is in flight resolves on the
//      original, and two txs reporting success in one poll still surface
//      exactly one terminal outcome (the earliest broadcast).
//   4. Transient and permanent tx-status lookup failures never crash the
//      loop, never duplicate an outcome, and never stop the re-stamping.
//   5. Clock skew between wall time (what the kit stamps) and chain time
//      (what the router enforces): a +60s skew shrinks the live window to
//      60s; a +150s skew defeats even a freshly stamped deadline — the one
//      residual gap PR #14 does not close (see the last test + SUMMARY.md).
//   6. Fee-cap exhaustion reports `timeout_max_fee` with no further bump
//      broadcast, both when starting at the cap and when reaching it
//      mid-sequence.
//
// Red/green design: this file deliberately imports ONLY the APIs that exist
// in both ea8e689 (before the fix) and 49d5276 (the fix) —
// submitWithConfirmation, signAndBroadcast, broadcastLiquidity and the three
// call builders — and computes every expected deadline inline instead of
// using the fix's txDeadline()/withFreshDeadline() helpers. The same file
// therefore runs RED on ea8e689 (every bump re-signs the prepare-time
// deadline, already expired when the bump goes out) and GREEN on the fix.
// Run it on the old code with:
//   git worktree add /tmp/bitflow-old ea8e689
//   cp test/feeBumpDeadline.audit.test.ts /tmp/bitflow-old/test/
//   cd /tmp/bitflow-old && npm install && npx vitest run test/feeBumpDeadline.audit.test.ts
//
// Simulated chain clock: the status stub advances the fake clock by
// POLL_STEP_MS (61s) per status lookup, mirroring production where the
// 120s confirmation timeout and the 120s deadline window expire together.
// No network, no signing, no real broadcast anywhere in this file.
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

// ---------------------------------------------------------------------------
// Simulated chain: scriptable tx-status + clock.
// ---------------------------------------------------------------------------

// One recorded signature (one broadcast attempt).
interface Sign {
  atMs: number;
  args: unknown[];
  nonce: bigint | number;
  fee: bigint;
  postConditions: unknown;
  postConditionMode: unknown;
}

const signs: Sign[] = [];
let txCounter = 0;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionArgs: unknown[];
      nonce: bigint | number;
      fee: bigint;
      postConditions: unknown;
      postConditionMode: unknown;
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
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionArgs: unknown[];
      nonce: bigint | number;
      fee: bigint;
      postConditions: unknown;
      postConditionMode: unknown;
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
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

type StatusOutcome = 'pending' | 'success' | 'abort_by_response' | 'throw';

// Mutable simulation state, hoisted so the mocks below can close over it.
const sim = vi.hoisted(() => ({
  calls: 0,
  pollStepMs: 61_000,
  // (txOrdinal, callNo) => what the chain reports for that lookup.
  // txOrdinal 1 is the original broadcast, 2 the first bump, and so on.
  plan: (_ordinal: number, _callNo: number): StatusOutcome => 'pending',
}));

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + sim.pollStepMs);
      sim.calls += 1;
      const m = /\/tx\/0x([0-9a-f]+)/.exec(url);
      const ordinal = m ? parseInt(m[1], 16) : 0;
      const outcome = sim.plan(ordinal, sim.calls);
      if (outcome === 'throw') throw new Error('simulated status lookup failure');
      return { tx_status: outcome };
    },
  };
});

// ---------------------------------------------------------------------------
// Fixtures.
// ---------------------------------------------------------------------------

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const TTL_SECONDS = 120;
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
// The prepared deadline: fixed at plan time, as every caller does.
const preparedDeadline = (): number => Math.floor(T0 / 1000) + TTL_SECONDS;
// The deadline a signature at signMs must carry once the fix is in.
const deadlineAt = (signMs: number): number => Math.floor(signMs / 1000) + TTL_SECONDS;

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
    {
      activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
      deadline: preparedDeadline(),
    },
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
      deadline: preparedDeadline(),
    },
    SIGNER,
  );

const withdrawCall = (positions: { binId: number; amount: bigint; minX: bigint; minY: bigint }[]) =>
  buildWithdrawLiquidityCall(pool(), positions, SIGNER, { deadline: preparedDeadline() });

const smallWithdrawCall = () =>
  withdrawCall([{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }]);

const largeWithdrawCall = () =>
  withdrawCall(
    Array.from({ length: 40 }, (_, i) => ({
      binId: 480 + i,
      amount: BigInt(10_000_000),
      minX: BigInt(1_000_000),
      minY: BigInt(1_000_000),
    })),
  );

// The deadline is the trailing (optional uint) argument of every router call,
// on both the old and the fixed code.
const deadlineIndex = (args: unknown[]): number => args.length - 1;

const ctx = (fee: bigint) => ({ address: SIGNER, nonce: 7, fee });

// ---------------------------------------------------------------------------
// Shared assertions.
// ---------------------------------------------------------------------------

// Every sign carries deadline = its own sign time + TTL, and that deadline is
// still in the future when signed. `cv` is the Clarity-value library the path
// signs with (v6 for swaps, v7 for liquidity).
const assertFreshDeadlines = (
  recorded: Sign[],
  cv: { someCV: (v: unknown) => unknown; uintCV: (v: number) => unknown },
): void => {
  expect(recorded.length).toBeGreaterThan(0);
  for (const s of recorded) {
    const idx = deadlineIndex(s.args);
    expect(s.args[idx]).toEqual(cv.someCV(cv.uintCV(deadlineAt(s.atMs))));
    expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
  }
};

// Everything except the deadline slot — and the fee schedule — is identical
// across the original and every bump: same nonce, same amounts/slippage
// bounds, same post-conditions, same post-condition mode.
const assertCallUnchanged = (recorded: Sign[], expectedFees: bigint[]): void => {
  expect(recorded.map((s) => s.fee)).toEqual(expectedFees);
  for (const s of recorded) expect(BigInt(s.nonce)).toBe(BigInt(7));
  const first = recorded[0];
  const withoutDeadline = (args: unknown[]) => args.slice(0, deadlineIndex(args));
  for (const s of recorded) {
    expect(withoutDeadline(s.args)).toEqual(withoutDeadline(first.args));
    expect(s.postConditions).toEqual(first.postConditions);
    expect(s.postConditionMode).toBe(first.postConditionMode);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  sim.calls = 0;
  sim.pollStepMs = 61_000;
  sim.plan = () => 'pending';
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: TTL_SECONDS,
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

const FULL_FEE_LADDER = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)];

describe('audit: fee-bump deadline fix (PR #14)', () => {
  it('add-liquidity: original + 3 bumps each sign a deadline 120s after its own sign time', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test add',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    // Without the fix every bump re-signs the prepare-time deadline, which had
    // already passed when the first replacement went out.
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline());
    assertFreshDeadlines(signs, v7);
    assertCallUnchanged(signs, FULL_FEE_LADDER);
  });

  it('swap: original + 3 bumps through signAndBroadcast keep a live deadline', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, ctx(fee)),
      BigInt(50_000),
      'test swap',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline());
    assertFreshDeadlines(signs, v6);
    assertCallUnchanged(signs, FULL_FEE_LADDER);
  });

  it('withdraw small (1 bin): original + 3 bumps keep a live deadline', async () => {
    const call = smallWithdrawCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test withdraw small',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    assertFreshDeadlines(signs, v7);
    assertCallUnchanged(signs, FULL_FEE_LADDER);
  });

  it('withdraw large (40 bins): original + 3 bumps keep a live deadline', async () => {
    const call = largeWithdrawCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test withdraw large',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    assertFreshDeadlines(signs, v7);
    assertCallUnchanged(signs, FULL_FEE_LADDER);
    // The large call really went through: all 40 positions are in every sign.
    const listArg = (signs[0].args[0] as { value: unknown[] }).value;
    expect(listArg).toHaveLength(40);
    for (const s of signs) {
      expect((s.args[0] as { value: unknown[] }).value).toEqual(listArg);
    }
  });

  it('original confirming while a bump is in flight resolves on the original', async () => {
    // Round 1 (calls 1-2) times out -> bump 1 broadcasts. Round 2 opens by
    // polling the original first; it has now confirmed.
    sim.plan = (_ordinal, callNo) => (callNo >= 3 ? 'success' : 'pending');
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test add confirm-in-flight',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, fee: BigInt(75_000) });
    expect(res.txId).toBe('0x' + '1'.padStart(64, '0'));
    expect(signs).toHaveLength(2);
    assertFreshDeadlines(signs, v7);
  });

  it('two txs reporting success in one poll surface exactly one terminal outcome', async () => {
    // Both the original and the bump claim success; the loop polls in
    // broadcast order and returns the first terminal outcome it sees.
    sim.plan = (_ordinal, callNo) => (callNo >= 3 ? 'success' : 'pending');
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test add duplicate-success',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe('0x' + '1'.padStart(64, '0'));
    expect(signs).toHaveLength(2);
  });

  it('transient status-lookup failures do not break the loop or duplicate outcomes', async () => {
    // Lookups throw for the first four polls (two whole rounds), then the
    // original confirms. The loop keeps bumping and re-stamping throughout.
    sim.plan = (_ordinal, callNo) => (callNo <= 4 ? 'throw' : callNo >= 5 ? 'success' : 'pending');
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, ctx(fee)),
      BigInt(50_000),
      'test swap lookup-failure',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2, fee: BigInt(112_500) });
    expect(res.txId).toBe('0x' + '1'.padStart(64, '0'));
    expect(signs).toHaveLength(3);
    assertFreshDeadlines(signs, v6);
    assertCallUnchanged(signs, [BigInt(50_000), BigInt(75_000), BigInt(112_500)]);
  });

  it('permanent status-lookup failure still times out cleanly after 3 bumps', async () => {
    sim.plan = () => 'throw';
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test add lookup-always-fails',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    assertFreshDeadlines(signs, v7);
  });

  it('clock skew +60s: the fresh window shrinks to 60s but stays live', async () => {
    // Chain time runs 60s ahead of wall time. Every freshly stamped deadline
    // (wall + 120s) is still in the future per chain time, with exactly
    // TTL - skew = 60s of live window left.
    const SKEW_MS = 60_000;
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test add skew-60s',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      const chainNowSec = (s.atMs + SKEW_MS) / 1000;
      expect(deadlineAt(s.atMs)).toBeGreaterThan(chainNowSec);
      expect(deadlineAt(s.atMs) - chainNowSec).toBe(TTL_SECONDS - SKEW_MS / 1000);
      expect(s.args[deadlineIndex(s.args)]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
    }
  });

  it('documents: clock skew +150s defeats even a freshly stamped deadline', async () => {
    // Chain time runs 150s ahead of wall time — past the 120s TTL. The fix
    // stamps wall-clock time and the kit never measures chain time, so a
    // freshly stamped deadline is already expired per the router the moment
    // it is signed. This test pins that residual gap: it passes on the fixed
    // code precisely because the gap is still there (see SUMMARY.md).
    const SKEW_MS = 150_000;
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test add skew-150s',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      const chainNowSec = (s.atMs + SKEW_MS) / 1000;
      expect(deadlineAt(s.atMs)).toBeLessThan(chainNowSec);
    }
  });

  it('cap exhaustion at the first bump reports timeout_max_fee with no bump broadcast', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(150_000),
      'test add at-cap',
    );

    expect(res).toMatchObject({
      ok: false,
      status: 'timeout_max_fee',
      bumps: 0,
      fee: BigInt(150_000),
    });
    expect(signs).toHaveLength(1);
    assertFreshDeadlines(signs, v7);
  });

  it('fee reaching the cap mid-sequence stops with timeout_max_fee, not timeout', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, ctx(fee)),
      BigInt(100_000),
      'test swap cap-mid-sequence',
    );

    // 100_000 -> 150_000 (cap) -> next would be 225_000, capped back to
    // 150_000, so bumped <= fee and the loop stops instead of broadcasting
    // a bump that could never pay more.
    expect(res).toMatchObject({
      ok: false,
      status: 'timeout_max_fee',
      bumps: 1,
      fee: BigInt(150_000),
    });
    expect(signs).toHaveLength(2);
    assertFreshDeadlines(signs, v6);
    assertCallUnchanged(signs, [BigInt(100_000), BigInt(150_000)]);
  });

  it('an aborting original resolves immediately as a single terminal outcome', async () => {
    sim.plan = (ordinal) => (ordinal === 1 ? 'abort_by_response' : 'pending');
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test add abort',
    );

    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 0 });
    expect(res.txId).toBe('0x' + '1'.padStart(64, '0'));
    expect(signs).toHaveLength(1);
  });
});
