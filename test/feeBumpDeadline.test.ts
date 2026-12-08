// AIBTC bounty mx54l5bq0831646b867f — verify the kit's fee-bump deadline.
//
// Drives the REAL submitWithConfirmation through one submit plus every fee bump,
// with signing/broadcast mocked and a simulated wall clock. The mock records the
// full arg list and sign time of each sign, so the assertions can check the
// deadline slot *independently* of any helper the fix introduced.
//
// Mocks and dry runs only: no network, no signing, no broadcasts, no funds.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as stxV7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { submitWithConfirmation } from '../src/wallet';

const signs: { atMs: number; args: unknown[] }[] = [];
let txCounter = 0;

// vi.mock factories are hoisted — build the mock inline, not via a hoisted helper.
vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[] }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});
vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[] }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

const POLL_STEP_MS = 61_000;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async () => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      return { tx_status: 'pending' };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

// The deadline the test expects, computed here — deliberately NOT imported from
// src/wallet, so this suite is independent of the fix's helpers.
const expectedDeadline = (signMs: number): number => Math.floor(signMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const nowDeadline = (): number => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;

// The deadline slot the builder advertises via deadlineArgIndex (not always last).
// Fallback to the trailing arg so the same suite also runs against the pre-fix
// builder (which appends the deadline but has no deadlineArgIndex field).
const dIdx = (call: { deadlineArgIndex?: number }, args: unknown[]): number =>
  call.deadlineArgIndex !== undefined ? call.deadlineArgIndex : args.length - 1;
const slot = (call: { deadlineArgIndex?: number }, args: unknown[]) =>
  args[dIdx(call, args)] as { type: unknown; value?: unknown } | undefined;

const addCall = (amount = BigInt(1000)) =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: amount, yAmount: amount, minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: nowDeadline() },
  );
const withdrawCall = (amount = BigInt(10)) =>
  buildWithdrawLiquidityCall(pool(), [{ binId: 500, amount, minX: BigInt(1), minY: BigInt(1) }], SIGNER, { deadline: nowDeadline() });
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
      deadline: nowDeadline(),
    },
    SIGNER,
  );

const runBumps = (call: { deadlineArgIndex?: number; functionArgs: unknown[] }, baseFee = BigInt(50_000)) =>
  submitWithConfirmation(
    (fee) => broadcastLiquidity(call as never, { address: SIGNER, nonce: 7, fee }),
    baseFee,
    'test',
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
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

// ---- the core invariant: EVERY sign (original + each bump) has a deadline in
// ---- the future relative to its own sign time, and the deadline slot moves.

describe('add-liquidity: deadline is fresh on the original and on every fee bump', () => {
  it('4 signs (submit + 3 bumps), each deadline = its own sign time + TTL', async () => {
    const call = addCall();
    const res = await runBumps(call);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      const a = slot(call, s.args);
      expect(a?.type).toBe('some');
      expect((a!.value as { value: bigint }).value).toBe(BigInt(expectedDeadline(s.atMs)));
      expect(expectedDeadline(s.atMs)).toBeGreaterThan(Math.floor(s.atMs / 1000)); // not stale
    }
  });

  it('only the deadline slot changes across bumps (payload otherwise byte-identical)', async () => {
    const call = addCall();
    await runBumps(call);
    const strip = (args: unknown[]) => args.filter((_, i) => i !== dIdx(call, args));
    for (const s of signs) expect(strip(s.args)).toEqual(strip(call.functionArgs));
  });
});

describe('swap: deadline survives every fee bump', () => {
  it('each swap sign has a future deadline', async () => {
    const call = swapCall();
    const res = await runBumps(call);
    expect(res.bumps).toBe(3);
    for (const s of signs) {
      const a = slot(call, s.args);
      expect(a?.type).toBe('some');
      expect((a!.value as { value: bigint }).value).toBe(BigInt(expectedDeadline(s.atMs)));
    }
  });

  it('swap amount, min-received and post-conditions are untouched across bumps', async () => {
    const call = swapCall();
    await runBumps(call);
    const strip = (args: unknown[]) => args.filter((_, i) => i !== dIdx(call, args));
    for (const s of signs) expect(strip(s.args)).toEqual(strip(call.functionArgs));
  });
});

describe('withdrawals: small and large behave identically', () => {
  for (const amount of [BigInt(1), BigInt(10), BigInt(500_000)]) {
    it(`withdraw ${amount}: every sign re-stamps a future deadline`, async () => {
      signs.length = 0;
      const call = withdrawCall(amount);
      const res = await runBumps(call);
      expect(res.bumps).toBe(3);
      expect(signs).toHaveLength(4);
      for (const s of signs) {
        const a = slot(call, s.args);
        expect(a?.type).toBe('some');
        expect((a!.value as { value: bigint }).value).toBe(BigInt(expectedDeadline(s.atMs)));
      }
      const strip = (args: unknown[]) => args.filter((_, i) => i !== dIdx(call, args));
      for (const s of signs) expect(strip(s.args)).toEqual(strip(call.functionArgs));
    });
  }
});

describe('terminal outcomes stay single and correct', () => {
  it('a success on the original tx during a bump returns the original txid, not a bump', async () => {
    const call = addCall();
    const stacks = await import('../src/stacks');
    let polls = 0;
    const spy = vi.spyOn(stacks, 'fetchJson').mockImplementation(async () => {
      polls += 1;
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      return { tx_status: polls >= 2 ? 'success' : 'pending' } as never;
    });
    const res = await runBumps(call);
    spy.mockRestore();
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe('0x' + (1).toString(16).padStart(64, '0'));
  });

  it('a status-lookup failure yields exactly one terminal outcome (timeout)', async () => {
    const call = addCall();
    const stacks = await import('../src/stacks');
    const spy = vi.spyOn(stacks, 'fetchJson').mockImplementation(async () => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      throw new Error('status lookup failed');
    });
    const res = await runBumps(call);
    spy.mockRestore();
    expect(res.ok).toBe(false);
    expect(res.status).toBe('timeout');
    expect(res.bumps).toBe(3);
  });

  it('stops at the fee cap with timeout_max_fee and sends no extra broadcast', async () => {
    const call = addCall();
    Object.assign(CONFIG, { TX_MAX_FEE_BUMPS: 99, MAX_TX_FEE_USTX: 60_000 });
    const res = await runBumps(call, BigInt(60_000));
    expect(res.ok).toBe(false);
    expect(res.status).toBe('timeout_max_fee');
    expect(res.bumps).toBe(0);
    expect(signs).toHaveLength(1);
  });
});

// ---- clock skew between wall time and chain time --------------------------
// The router compares the deadline against the *chain* clock (block time). PR #14
// re-stamps from `Date.now()`, which is the wall clock. When the chain runs ahead
// of the host (a lagging RPC node, a VM whose time drifted, a container without
// NTP), the fresh deadline is already in the chain's past on arrival. These two
// tests pin the arithmetic so the residual gap is visible instead of latent: the
// fix is green, and the margin it leaves is measured against the chain clock.
const CHAIN_SKEW_S = 300; // chain ahead of wall clock, longer than the 120 s TTL

describe('clock skew: wall time vs chain time', () => {
  it('stamps from wall time, so skew larger than the TTL leaves no valid window', async () => {
    const call = addCall();
    const res = await runBumps(call);
    expect(res.status).toBe('timeout');
    expect(signs).toHaveLength(4);

    for (const s of signs) {
      const stamped = Number((slot(call, s.args)!.value as { value: bigint }).value);
      // The fix always stamps sign-time + TTL, regardless of the chain clock.
      expect(stamped).toBe(expectedDeadline(s.atMs));

      // What the router sees: the same deadline compared against chain time.
      const wallSeconds = Math.floor(s.atMs / 1000);
      const chainSeconds = wallSeconds + CHAIN_SKEW_S;
      const marginOnChain = stamped - chainSeconds;
      expect(marginOnChain).toBe(CONFIG.TX_DEADLINE_SECONDS - CHAIN_SKEW_S);
      expect(marginOnChain).toBeLessThan(0); // documented gap, not a passing window
    }
  });

  it('skew exactly equal to the TTL is the boundary: zero margin on the last bump', async () => {
    const call = swapCall();
    Object.assign(CONFIG, { TX_DEADLINE_SECONDS: CHAIN_SKEW_S });
    await runBumps(call);
    expect(signs.length).toBe(4);
    for (const s of signs) {
      const stamped = Number((slot(call, s.args)!.value as { value: bigint }).value);
      const marginOnChain = stamped - (Math.floor(s.atMs / 1000) + CHAIN_SKEW_S);
      expect(marginOnChain).toBe(0); // accepted only if the router uses >=, never <
    }
  });
});

// ---- does the reported large-withdrawal recurrence survive the fix? --------
// The reliability note says a stuck transaction "recurred on a larger withdrawal"
// after the deadline fix. With the deadline re-stamped the symptom cannot come
// from a stale deadline — this test shows where it can still come from: fee
// headroom. A large withdrawal starts near the cap, so replace-by-fee can bump
// once and then stops at timeout_max_fee while the tx is still pending, which
// looks exactly like the original bug from the operator's side.
describe('fee headroom on a large withdrawal', () => {
  it('starting near the cap allows one bump and then stops at timeout_max_fee', async () => {
    const small = await runBumps(withdrawCall(BigInt(10)), BigInt(50_000));
    expect(small.status).toBe('timeout');
    expect(small.bumps).toBe(3);

    signs.length = 0;
    const large = await runBumps(withdrawCall(BigInt(500_000)), BigInt(100_000));
    expect(large.status).toBe('timeout_max_fee');
    expect(large.bumps).toBe(1);
    expect(signs).toHaveLength(2); // original + a single bump, then the cap stops it
    for (const s of signs) {
      expect(Number((slot(withdrawCall(BigInt(500_000)), s.args)!.value as { value: bigint }).value)).toBe(
        expectedDeadline(s.atMs),
      );
    }
  });
});
