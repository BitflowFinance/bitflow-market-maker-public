import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import {
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation, txDeadline, withFreshDeadline } from '../src/wallet';

/**
 * Independent verification of PR #14 (merge 49d5276): "re-stamp the router
 * deadline on every sign so fee bumps can succeed".
 *
 * Everything here runs against a simulated chain clock with mocked signing and
 * broadcast: no network, no key material, no fee, no mainnet transaction.
 *
 * Two clocks are modelled separately, because the fix is about the distance
 * between them:
 *   - wall clock  -> `Date.now()`, what `txDeadline()` adds the TTL to
 *   - chain clock -> `stacks-block-time`, what the router compares the stamped
 *                    deadline against when it decides ERR_DEADLINE_PASSED
 *
 * The chain clock is wall clock plus a FIXED skew (zero unless a test sets one).
 */

type Sign = { atMs: number; chainMs: number; nonce: number | bigint; fee: bigint; args: readonly unknown[] };
const signs: Sign[] = [];
let txCounter = 0;

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 7;
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

/** chain_time = wall_time + skewMs. */
const clock = { skewMs: 0 };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

const deadlineSecondsOf = (value: unknown): number | undefined => {
  const v = value as { value?: { value?: unknown } } | undefined;
  const inner = v?.value?.value;
  if (typeof inner === 'bigint') return Number(inner);
  if (typeof inner === 'number') return inner;
  return undefined;
};

const record = (args: readonly unknown[], nonce: number | bigint, fee: bigint) => {
  signs.push({ atMs: Date.now(), chainMs: Date.now() + clock.skewMs, nonce, fee, args: [...args] });
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (o: { functionArgs: readonly unknown[]; nonce: number | bigint; fee: bigint }) => {
      record(o.functionArgs, o.nonce, o.fee);
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (o: { functionArgs: readonly unknown[]; nonce: number | bigint; fee: bigint }) => {
      record(o.functionArgs, o.nonce, o.fee);
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

/**
 * Status poller. Advances the WALL clock by `stepMs` per poll, then answers with
 * `status`. `throwOnPoll` injects lookup failures.
 */
const net = {
  stepMs: 61_000,
  status: 'pending' as string | ((pollNo: number) => string),
  throwOnPoll: null as null | ((pollNo: number) => boolean),
  polls: 0,
};

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async () => {
      net.polls += 1;
      // Time moves on whether the lookup answers or fails: a stuck clock would
      // spin the poll loop forever and hide a real hang behind a test timeout.
      vi.setSystemTime(Date.now() + net.stepMs);
      if (net.throwOnPoll?.(net.polls)) throw new Error('status lookup failed: ECONNRESET');
      return { tx_status: typeof net.status === 'function' ? net.status(net.polls) : net.status };
    },
  };
});

const idxOf = (call: { deadlineArgIndex?: number }): number => {
  if (call.deadlineArgIndex === undefined) throw new Error('builder marked no deadline argument');
  return call.deadlineArgIndex;
};

const deadlines = (idx: number): number[] =>
  signs.map((s, i) => {
    const d = deadlineSecondsOf(s.args[idx]);
    if (d === undefined) throw new Error(`signature ${i} carries no deadline at arg ${idx}`);
    return d;
  });

const withoutSlot = (args: readonly unknown[], idx: number) => args.filter((_, i) => i !== idx);

// ---- real production call builders ----
const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: txDeadline() },
  );
const smallWithdraw = () =>
  buildWithdrawLiquidityCall(
    pool(),
    [{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }],
    SIGNER,
    { deadline: txDeadline() },
  );
const largeWithdraw = () =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: 12 }, (_, i) => ({ binId: 500 + i, amount: BigInt(1_000_000), minX: BigInt(1), minY: BigInt(1) })),
    SIGNER,
    { deadline: txDeadline() },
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
      deadline: txDeadline(),
    },
    SIGNER,
  );

/** Real v7 liquidity broadcast path — what primitives.broadcastV7 calls. */
const v7 = (call: never, fee: bigint) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });
/** Real v6 sign path. */
const v6 = (call: never, fee: bigint) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  clock.skewMs = 0;
  net.stepMs = 61_000;
  net.status = 'pending';
  net.throwOnPoll = null;
  net.polls = 0;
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

describe('every signature, original and each bump, carries deadline = sign time + TTL', () => {
  it('small withdrawal: 4 signatures, 4 increasing deadlines, each its own full window', async () => {
    const call = smallWithdraw();
    const idx = idxOf(call);

    const res = await submitWithConfirmation((fee) => v7(call as never, fee), BigInt(50_000), 'withdraw small');

    expect(res.status).toBe('timeout');
    expect(res.bumps).toBe(3);
    expect(signs).toHaveLength(4);

    const ds = deadlines(idx);
    for (const [i, s] of signs.entries()) {
      expect(ds[i], `sign ${i}: deadline == sign time + TTL`).toBe(
        Math.floor(s.atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS,
      );
      expect(ds[i], `sign ${i}: deadline still live on chain`).toBeGreaterThan(Math.floor(s.chainMs / 1000));
    }
    for (let i = 1; i < ds.length; i += 1) {
      expect(ds[i], `bump ${i} re-stamped, not reused`).toBeGreaterThan(ds[i - 1]);
    }
  });

  it('add-liquidity, swap, and a small and a large withdrawal all keep their deadline live', async () => {
    const cases: Array<[string, () => { functionArgs: readonly unknown[]; deadlineArgIndex?: number }, 'v6' | 'v7']> = [
      ['add-liquidity', addCall, 'v7'],
      ['swap', swapCall, 'v6'],
      ['withdraw small', smallWithdraw, 'v7'],
      ['withdraw large', largeWithdraw, 'v7'],
    ];

    for (const [label, build, path] of cases) {
      signs.length = 0;
      net.polls = 0;
      vi.setSystemTime(T0);

      const call = build();
      const idx = idxOf(call);
      await submitWithConfirmation(
        (fee) => (path === 'v6' ? v6(call as never, fee) : v7(call as never, fee)),
        BigInt(50_000),
        label,
      );

      expect(signs.length, `${label}: original + 3 bumps`).toBe(4);
      const ds = deadlines(idx);
      for (const [i, s] of signs.entries()) {
        expect(ds[i], `${label} sign ${i}: sign time + TTL`).toBe(
          Math.floor(s.atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS,
        );
        expect(ds[i], `${label} sign ${i}: still live on chain`).toBeGreaterThan(Math.floor(s.chainMs / 1000));
      }
    }
  });
});

describe('nothing else about the call changes across a bump', () => {
  it('nonce is fixed and every non-deadline argument is identical on all 4 signatures', async () => {
    const call = addCall();
    const idx = idxOf(call);
    await submitWithConfirmation((fee) => v7(call as never, fee), BigInt(50_000), 'add');

    expect(signs).toHaveLength(4);
    // one nonce across all four: that is what makes a bump a replacement
    expect(new Set(signs.map((s) => String(s.nonce)))).toEqual(new Set([String(NONCE)]));
    for (const s of signs) {
      expect(withoutSlot(s.args, idx), 'call body unchanged by the bump').toEqual(withoutSlot(call.functionArgs, idx));
    }
    expect(new Set(deadlines(idx)).size).toBeGreaterThan(1);
  });

  it('swap amount-in / min-received / post-conditions survive re-signing at a later wall time', async () => {
    const call = swapCall();
    const idx = idxOf(call);
    await v6(call as never, BigInt(50_000));
    vi.setSystemTime(T0 + 130_000);
    await v6(call as never, BigInt(75_000));

    expect(signs).toHaveLength(2);
    expect(String(signs[0].nonce)).toBe(String(signs[1].nonce));
    expect(withoutSlot(signs[0].args, idx)).toEqual(withoutSlot(signs[1].args, idx));
    const ds = deadlines(idx);
    expect(ds[1]).toBeGreaterThan(ds[0]);
  });
});

describe('confirmation edge cases', () => {
  it('original confirming while a bump is in flight yields exactly one terminal outcome', async () => {
    // The original is pending until the bump is refused for a consumed nonce;
    // from that moment the original reads confirmed.
    const state = { originalConfirmed: false };
    net.status = () => (state.originalConfirmed ? 'success' : 'pending');

    const call = smallWithdraw();
    const idx = idxOf(call);

    const res = await submitWithConfirmation(
      async (fee) => {
        if (signs.length === 1) {
          state.originalConfirmed = true; // the original mined in the gap
          throw new Error('NonceConflict: nonce already used');
        }
        return v7(call as never, fee);
      },
      BigInt(50_000),
      'race: original confirms during bump',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    const ds = deadlines(idx);
    for (const [i, s] of signs.entries()) {
      expect(ds[i]).toBe(Math.floor(s.atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    }
  });

  it('a transient status lookup failure is retried inside the window, not treated as terminal', async () => {
    net.stepMs = 15_000; // 8 polls fit in the 120 s confirmation window
    net.throwOnPoll = (n) => n === 2;
    net.status = (n) => (n >= 5 ? 'success' : 'pending');
    const call = addCall();

    const res = await submitWithConfirmation((fee) => v7(call as never, fee), BigInt(50_000), 'transient blip');

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(0);
  });

  it('a PERSISTENT status lookup failure ends in ONE timeout outcome, never a false success', async () => {
    net.throwOnPoll = () => true;
    const call = addCall();

    // getTransaction() swallows the fetch error and returns null, so a broken
    // lookup is indistinguishable from "still pending". The run therefore ends in
    // a single timeout outcome: never a false success, and never a second
    // terminal result. Pinned because the failure mode is worth naming — the tx
    // may in fact have confirmed while every lookup failed.
    const res = await submitWithConfirmation((fee) => v7(call as never, fee), BigInt(50_000), 'permanent lookup failure');

    expect(res.ok).toBe(false);
    expect(res.status).toBe('timeout');
    // it kept replacing while blind, up to the bump budget and the fee cap
    expect(signs.length).toBe(4);
    expect(signs.every((s) => s.fee <= BigInt(CONFIG.MAX_TX_FEE_USTX))).toBe(true);
    const ds = deadlines(idxOf(call));
    for (const [i, s] of signs.entries()) {
      expect(ds[i], 'still re-stamped while blind').toBe(Math.floor(s.atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    }
  });

  it('cap exhaustion stops at the cap without a second terminal outcome', async () => {
    CONFIG.TX_MAX_FEE_BUMPS = 8;
    const call = addCall();
    const res = await submitWithConfirmation((fee) => v7(call as never, fee), BigInt(140_000), 'cap');

    expect(['timeout_max_fee', 'timeout']).toContain(res.status);
    expect(res.ok).toBe(false);
    expect(signs.every((s) => s.fee <= BigInt(CONFIG.MAX_TX_FEE_USTX))).toBe(true);
    const ds = deadlines(idxOf(call));
    for (const [i, s] of signs.entries()) {
      expect(ds[i]).toBe(Math.floor(s.atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    }
  });
});

describe('clock skew between wall time and chain time', () => {
  it('chain clock LAGGING wall time: every deadline is comfortably in the future', async () => {
    clock.skewMs = -90_000;
    const call = addCall();
    const idx = idxOf(call);
    const res = await submitWithConfirmation((fee) => v7(call as never, fee), BigInt(50_000), 'lagging chain');

    expect(res.status).toBe('timeout');
    const ds = deadlines(idx);
    for (const [i, s] of signs.entries()) {
      expect(ds[i] - Math.floor(s.chainMs / 1000), `sign ${i} margin on chain`).toBe(
        CONFIG.TX_DEADLINE_SECONDS + 90,
      );
    }
  });

  it('chain clock LEADING by less than the TTL: deadlines still land in the future', async () => {
    clock.skewMs = +60_000;
    const call = addCall();
    const idx = idxOf(call);
    await submitWithConfirmation((fee) => v7(call as never, fee), BigInt(50_000), 'slightly leading chain');
    const ds = deadlines(idx);
    for (const [i, s] of signs.entries()) {
      expect(ds[i] - Math.floor(s.chainMs / 1000)).toBe(CONFIG.TX_DEADLINE_SECONDS - 60);
      expect(ds[i]).toBeGreaterThan(Math.floor(s.chainMs / 1000));
    }
  });

  it('chain clock LEADING by more than the TTL: the fix cannot help, and that is pinned', async () => {
    clock.skewMs = +200_000;
    const call = addCall();
    const idx = idxOf(call);
    await submitWithConfirmation((fee) => v7(call as never, fee), BigInt(50_000), 'leading chain');

    const ds = deadlines(idx);
    for (const [i, s] of signs.entries()) {
      expect(ds[i]).toBe(Math.floor(s.atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
      expect(ds[i]).toBeLessThanOrEqual(Math.floor(s.chainMs / 1000));
    }
  });
});

describe('withFreshDeadline unit contract', () => {
  it('replaces only the deadline slot and does not mutate its input', () => {
    const args = ['a', 'b', 'old'];
    const out = withFreshDeadline(args as never, 2, ((d: number) => `deadline:${d}`) as never, T0);
    expect(out).toEqual(['a', 'b', `deadline:${Math.floor(T0 / 1000) + CONFIG.TX_DEADLINE_SECONDS}`]);
    expect(args).toEqual(['a', 'b', 'old']);
  });

  it('leaves a call with no deadline argument untouched', () => {
    const args = ['a', 'b'];
    expect(withFreshDeadline(args as never, undefined, (() => 'never') as never)).toBe(args);
  });

  it('honours whichever index it is given, so a wrong index cannot pass silently', () => {
    const made: number[] = [];
    const out = withFreshDeadline([1, 2, 3] as never, 1, ((d: number) => {
      made.push(d);
      return d;
    }) as never, T0);
    expect(made).toEqual([Math.floor(T0 / 1000) + CONFIG.TX_DEADLINE_SECONDS]);
    expect(out[1]).toBe(made[0]);
  });
});
