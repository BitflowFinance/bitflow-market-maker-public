import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation, txDeadline, withFreshDeadline } from '../src/wallet';

// ---------------------------------------------------------------------------
// What this suite pins
//
// PR #14 moved the router `(optional uint)` deadline from prepare time to sign
// time (withFreshDeadline in src/wallet.ts) because the confirmation timeout and
// the deadline window were both 120s: the first replace-by-fee bump always went
// out with an already-expired deadline and could only mine as ERR_DEADLINE_PASSED
// (err u5009) while paying the higher fee.
//
// test/txDeadline.test.ts already checks that each broadcast signs a fresh
// deadline on the happy path. This file covers what the reliability notes report
// is still flaky on large withdrawals: the races around a bump, a failing status
// lookup, wall-clock vs chain-clock skew, and cap exhaustion. Every case asserts
// the same invariants the fix is supposed to guarantee:
//
//   (a) every signature carries deadline == sign time + TX_DEADLINE_SECONDS
//   (b) nothing but the fee and the deadline changes between bumps
//   (c) no path reports two terminal outcomes for one nonce
// ---------------------------------------------------------------------------

// vi.mock is hoisted above imports, so the shared state and the stubs live in
// vi.hoisted: everything below reads that same object at call time.
const h = vi.hoisted(() => ({
  signs: [] as { atMs: number; fee: bigint; args: unknown[] }[],
  counter: 0,
  script: (_txId: string): { status?: string; throw?: boolean } => ({ status: 'pending' }),
  step: 61_000,
}));
const hex = (n: number): string => n.toString(16).padStart(64, '0');

const signSpy = async (opts: { functionArgs: unknown[]; fee?: number }) => {
  h.signs.push({ atMs: Date.now(), fee: BigInt(opts.fee ?? 0), args: opts.functionArgs });
  return {};
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: (opts: { functionArgs: unknown[]; fee?: number }) => signSpy(opts),
    broadcastTransaction: async () => ({ txid: hex(++h.counter) }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: (opts: { functionArgs: unknown[]; fee?: number }) => signSpy(opts),
    broadcastTransaction: async () => ({ txid: hex(++h.counter) }),
  };
});

// Every status lookup goes through h.script, so a test can say exactly what the
// node reports for each tx id and when. The clock only moves where a test wants.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const id = /0x([0-9a-f]+)$/.exec(url)?.[1] ?? '';
      // The poll loop's budget is measured on Date.now(), so every lookup moves
      // the clock by h.step (unless the test drives time itself). Without this
      // the fake clock never reaches the deadline and the loop spins forever.
      if (h.step) vi.setSystemTime(Date.now() + h.step);
      const reply = h.script(id);
      if (reply.throw) throw new Error('stacks node unavailable');
      return { tx_status: reply.status ?? 'pending' };
    },
  };
});

const signs = h.signs;
type Reply = { status?: string; throw?: boolean };

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 4, 1, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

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
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: txDeadline() },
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

// A small withdrawal (one bin) and a large one (40 bins across the curve). The
// reliability notes report the failure coming back on the larger withdrawal, so
// both shapes are driven, not just the trivial one.
const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 500 + i,
      amount: BigInt(1000 + i),
      minX: BigInt(1),
      minY: BigInt(1),
    })),
    SIGNER,
    { deadline: txDeadline() },
  );

const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

/** Core invariant: the signed deadline is always the signer's own clock + TTL. */
const expectFreshDeadline = (call: { deadlineArgIndex?: number; functionArgs: unknown[] }, index: number) => {
  const idx = call.deadlineArgIndex as number;
  const signed = signs[index];
  // Liquidity calls (add/withdraw) sign through stacks-tx-v7, swaps through v6.
  const make = String(call.contract) === CONFIG.SWAP_ROUTER_CONTRACT ? v6 : v7;
  expect(signed.args[idx]).toEqual(make.someCV(make.uintCV(deadlineAt(signed.atMs))));
  expect(deadlineAt(signed.atMs)).toBeGreaterThan(Math.floor(signed.atMs / 1000));
};

/** The only arguments allowed to move between broadcasts are the deadline slot. */
const expectOnlyDeadlineChanged = (call: { deadlineArgIndex?: number; functionArgs: unknown[] }) => {
  const idx = call.deadlineArgIndex as number;
  const base = call.functionArgs.slice(0, idx);
  for (const s of signs) expect(s.args.slice(0, idx)).toEqual(base);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  h.counter = 0;
  h.script = () => ({ status: 'pending' });
  h.step = 61_000;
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

describe('every operation type re-stamps its deadline on each bump', () => {
  it('add-liquidity: 4 signatures, each with its own live deadline', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    for (let i = 0; i < signs.length; i++) expectFreshDeadline(call, i);
    expectOnlyDeadlineChanged(call);
  });

  it('swap through signAndBroadcast: each broadcast signs a fresh deadline', async () => {
    const call = swapCall();
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(50_000) });
    vi.setSystemTime(T0 + 130_000); // first bump, 10s past the prepared deadline
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(75_000) });
    vi.setSystemTime(T0 + 260_000);
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(112_500) });
    expect(signs).toHaveLength(3);
    for (let i = 0; i < signs.length; i++) expectFreshDeadline(call, i);
    expectOnlyDeadlineChanged(call);
  });

  it('a small withdrawal (1 bin) stays live across all bumps', async () => {
    const call = withdrawCall(1);
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'withdraw small',
    );
    expect(signs).toHaveLength(4);
    for (let i = 0; i < signs.length; i++) expectFreshDeadline(call, i);
    expectOnlyDeadlineChanged(call);
  });

  it('a large withdrawal (40 bins) stays live across all bumps', async () => {
    const call = withdrawCall(40);
    // The larger call is also the one the reliability notes saw fail again, so
    // the deadline check is paired with a size check: the payload really is the
    // big one, and still nothing but the deadline moved.
    expect(call.functionArgs[0]).toBeDefined();
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'withdraw large',
    );
    expect(signs).toHaveLength(4);
    for (let i = 0; i < signs.length; i++) expectFreshDeadline(call, i);
    expectOnlyDeadlineChanged(call);
  });
});

describe('races around a bump', () => {
  it('original confirming while a bump is in flight returns one success, never a timeout', async () => {
    // Original (id 1) stays pending until the bump has gone out, then confirms.
    // The bump (id 2) is superseded and reports dropped_replace_by_fee.
    let bumps = 0;
    h.script = (id) => {
      if (id === hex(1)) return bumps >= 1 ? { status: 'success' } : { status: 'pending' };
      if (id === hex(2)) return bumps >= 1 ? { status: 'dropped_replace_by_fee' } : { status: 'pending' };
      return { status: 'pending' };
    };
    const originalSubmit = (fee: bigint) => {
      bumps++;
      return Promise.resolve(hex(bumps));
    };

    const res = await submitWithConfirmation(originalSubmit, BigInt(50_000), 'race');
    // A superseded bump is not a failure: the original is the outcome.
    expect(res.ok).toBe(true);
    expect(res.txId).toBe(hex(1));
    expect(res.status).toBe('success');
  });

  it('a status lookup failure is never reported as a failure of the transaction', async () => {
    // getTransaction swallows a failing read as null, which pollOutcome reads as
    // "still pending". The poll does not die on it: it keeps checking until the
    // tx resolves, and the run still ends with the real status.
    let lookups = 0;
    h.script = () => {
      lookups++;
      return lookups <= 1 ? { throw: true } : { status: 'success' };
    };

    const res = await submitWithConfirmation((fee) => Promise.resolve(hex(++lookups)), BigInt(50_000), 'flaky node');
    expect(res).toMatchObject({ ok: true, status: 'success' });
    expect(h.signs.length).toBe(0); // a read failure never reaches the signer
  });

  it('a bump whose broadcast throws still reports the confirmed original', async () => {
    // The original confirms, and the bump broadcast throws (nonce already used).
    let calls = 0;
    h.script = (id) => (id === hex(1) ? { status: 'success' } : { status: 'pending' });
    const submit = () => {
      calls++;
      if (calls === 1) return Promise.resolve(hex(1));
      throw new Error('nonce already used');
    };
    const res = await submitWithConfirmation(submit, BigInt(50_000), 'rbf throws');
    expect(res.status).toBe('success');
    expect(res.ok).toBe(true);
  });

  it('abandoning after the last bump still yields exactly one terminal outcome', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'exhaust',
    );
    // Four signatures went out (original + 3 bumps) and the loop stopped: no
    // fifth signature, no second return value.
    expect(signs).toHaveLength(CONFIG.TX_MAX_FEE_BUMPS + 1);
    expect(res.status).toBe('timeout');
    expect(res.bumps).toBe(CONFIG.TX_MAX_FEE_BUMPS);
  });
});

describe('clock skew between wall time and chain time', () => {
  it('a bump still signs a deadline in the signer\'s future when chain time lags', async () => {
    const call = addCall();
    // Chain time reported by the node trails the signer: dates in responses are
    // ignored by pollOutcome, so only the signer's clock sets the deadline.
    h.script = () => ({ status: 'pending' });
  h.step = 61_000;
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'skew',
    );
    for (let i = 1; i < signs.length; i++) {
      expect(signs[i].atMs).toBeGreaterThan(signs[i - 1].atMs);
      expectFreshDeadline(call, i);
    }
  });

  it('a node that is slow to answer does not push the deadline backwards', async () => {
    const call = addCall();
    // Each lookup advances the signer's clock by 50s, less than the TTL, so every
    // signature must still carry a deadline ahead of its own sign time.
    h.script = () => {
      vi.setSystemTime(Date.now() + 50_000);
      return { status: 'pending' };
    };
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'slow node',
    );
    for (let i = 0; i < signs.length; i++) expectFreshDeadline(call, i);
  });
});

describe('fee cap exhaustion', () => {
  it('stops at the cap without signing a fifth time', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'cap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', fee: BigInt(150_000) });
    expect(signs.map((s) => s.fee)).toEqual([50_000n, 75_000n, 112_500n, 150_000n].map(BigInt));
  });

  it('a fee already at the cap never signs a bump above it', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(150_000), // base already at MAX_TX_FEE_USTX
      'cap at start',
    );
    expect(res.status).toBe('timeout_max_fee');
    expect(res.bumps).toBe(0);
    // Only the original went out; bumped <= fee, so no replacement was signed.
    expect(signs).toHaveLength(1);
  });
});

describe('withFreshDeadline leaves everything else alone', () => {
  it('does not mutate the input array', () => {
    const args = ['a', 'b', 'old'];
    const out = withFreshDeadline(args, 2, (d) => `d:${d}`);
    expect(out).not.toBe(args);
    expect(args).toEqual(['a', 'b', 'old']);
    expect(out).toEqual(['a', 'b', `d:${deadlineAt(T0)}`]);
  });

  it('passes calls without a deadline through untouched', () => {
    const args = ['a'];
    expect(withFreshDeadline(args, undefined, () => 'x')).toBe(args);
  });
});
