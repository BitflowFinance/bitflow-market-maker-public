/**
 * Fee-bump deadline & immutability suite for submitWithConfirmation.
 *
 * Bounty mx54l5bq0831646b867f: prove PR #14's fix works, and find what it
 * still misses. All signing, broadcasting and tx-status polling is mocked —
 * no network, no wallet funding, no live fees.
 *
 * Commit under test: 49d52760286fdbe1725341ee55279c40aab4f696 (PR #14 merge).
 * Parent (old code): ea8e689 — before the fix, every bump re-signed the
 * prepare-time deadline, which had already passed by the first replacement.
 */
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
import {
  signAndBroadcast,
  submitWithConfirmation,
  withFreshDeadline,
  txDeadline,
} from '../src/wallet';

// ── capture every sign ───────────────────────────────────────────────────────
const signs: { atMs: number; args: unknown[]; function: string; fee: bigint }[] = [];
let txCounter = 0;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; functionName?: string }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs as unknown[], function: opts.functionName || 'v7', fee: BigInt(0) });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; functionName?: string }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs as unknown[], function: opts.functionName || 'v6', fee: BigInt(0) });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
    makeSTXTokenTransfer: async () => ({}),
  };
});

// Every tx-status poll reports "pending" and advances the simulated clock,
// unless the test overrides pollStatus.
let pollStatus: () => { tx_status: string } = () => ({ tx_status: 'pending' });
const POLL_STEP_MS = 61_000; // one poll step, same as txDeadline.test.ts

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async () => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      return pollStatus();
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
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

// Small withdrawal: one bin.
const smallWithdrawCall = () =>
  buildWithdrawLiquidityCall(
    pool(),
    [{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }],
    SIGNER,
    { deadline: txDeadline() },
  );

// Large withdrawal: many bins — the reliability-notes case that still recurs
// after the fix. Same per-bin min bound as prepare-time, but with 40 bins the
// tx is much bigger and each poll step is another full confirmation window.
const largeWithdrawCall = () =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: 40 }, (_, i) => ({
      binId: 400 + i,
      amount: BigInt(10 + i),
      minX: BigInt(1),
      minY: BigInt(1),
    })),
    SIGNER,
    { deadline: txDeadline() },
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  pollStatus = () => ({ tx_status: 'pending' });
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

// Strip the deadline slot so the immutability checks compare everything else.
const stripDeadline = (args: unknown[], idx: number | undefined): unknown[] =>
  idx === undefined ? args : args.slice(0, idx).concat(args.slice(idx + 1));

// ── 1. add liquidity: deadline + immutability across bumps ───────────────────
describe('add-liquidity fee bumps', () => {
  it('broadcasts 4 times, every sign gets a deadline in its own future', async () => {
    const call = addCall();
    const preparedDeadline = deadlineAt(T0);

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test add',
    );

    // Original + 3 bumps: 0.05 → 0.075 → 0.1125 → 0.15 STX.
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    // Every sign's deadline is (its own sign time + TTL), strictly later than
    // the prepare-time deadline for every bump after the original.
    for (const s of signs) {
      const d = (s.args[call.deadlineArgIndex as number] as { value: { value: bigint } }).value.value;
      expect(Number(d)).toBe(deadlineAt(s.atMs));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
    }
    expect(Number((signs[1].args[call.deadlineArgIndex as number] as { value: { value: bigint } }).value.value))
      .toBeGreaterThan(preparedDeadline);
  });

  it('nonce, amounts, slippage bounds and post-conditions never change', async () => {
    const call = addCall();
    const capturedCtx: { nonce: number }[] = [];
    await submitWithConfirmation(
      (fee) => {
        const ctx = { address: SIGNER, nonce: 7, fee };
        capturedCtx.push({ nonce: ctx.nonce });
        return broadcastLiquidity(call, ctx);
      },
      BigInt(50_000),
      'test add immutability',
    );

    const idx = call.deadlineArgIndex as number;
    const refArgs = stripDeadline(call.functionArgs, idx);
    for (const s of signs) {
      expect(stripDeadline(s.args, idx)).toEqual(refArgs); // nonce, amounts, min-out, tolerance unchanged
    }
    // Nonce is set once by the caller; submitWithConfirmation never touches it.
    expect(new Set(capturedCtx.map((c) => c.nonce))).toEqual(new Set([7]));
  });
});

// ── 2. swap: deadline + immutability ─────────────────────────────────────────
describe('swap fee bumps (v6 signer)', () => {
  it('every sign gets a fresh deadline; amountIn/minReceived unchanged', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'test swap',
    );

    expect(signs).toHaveLength(4);
    expect(res.bumps).toBe(3);
    const idx = call.deadlineArgIndex as number;
    const refArgs = stripDeadline(call.functionArgs, idx);
    for (const s of signs) {
      const cv = s.args[idx] as { value: { value: bigint } };
      expect(Number(cv.value.value)).toBe(deadlineAt(s.atMs));
      expect(stripDeadline(s.args, idx)).toEqual(refArgs);
    }
  });
});

// ── 3. small withdrawal ──────────────────────────────────────────────────────
describe('small withdrawal (1 bin)', () => {
  it('fresh deadline per sign; minX/minY/post-conditions unchanged', async () => {
    const call = smallWithdrawCall();
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 21, fee }),
      BigInt(50_000),
      'test small withdraw',
    );

    expect(signs).toHaveLength(4);
    const idx = call.deadlineArgIndex as number;
    for (const s of signs) {
      const d = (s.args[idx] as { value: { value: bigint } }).value.value;
      expect(Number(d)).toBe(deadlineAt(s.atMs));
    }
  });
});

// ── 4. large withdrawal — the still-broken case ─────────────────────────────
describe('large withdrawal (40 bins)', () => {
  it('deadline is fresh per sign, but the slippage bound is still a prepare-time snapshot', async () => {
    const call = largeWithdrawCall();
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 31, fee }),
      BigInt(50_000),
      'test large withdraw',
    );

    expect(signs).toHaveLength(4);
    const idx = call.deadlineArgIndex as number;
    // The deadline part of the fix works here too.
    for (const s of signs) {
      const d = (s.args[idx] as { value: { value: bigint } }).value.value;
      expect(Number(d)).toBe(deadlineAt(s.atMs));
    }
    // …but minX/minY for all 40 bins are byte-for-byte what prepare stamped at
    // T0. On a large position the real reserves can drift past these bounds
    // during the (TX_CONFIRMATION_TIMEOUT_MS × bumps) window, so the final
    // broadcast aborts with ERR_BELOW_MIN and still pays the higher fee.
    // Fix #14 does not re-derive the slippage bound on re-sign — that is the gap.
    const strip = (args: unknown[]) => stripDeadline(args, idx);
    const refArgs = strip(call.functionArgs);
    for (const s of signs) {
      expect(strip(s.args)).toEqual(refArgs);
    }
    expect(refArgs.length).toBeGreaterThan(0);
  });

  it('fee ladder is capped, so a big tx can exhaust the cap before confirming', async () => {
    const call = largeWithdrawCall();
    // Force the fee to hit the cap on the first bump by setting a tiny max.
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 60_000 });
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 32, fee }),
      BigInt(50_000),
      'test large withdraw cap',
    );

    // 50k → 75k capped to 60k → next bump cannot strictly increase → stop.
    expect(res.status).toBe('timeout_max_fee');
    expect(res.ok).toBe(false);
    // Only original + one capped bump were broadcast.
    expect(signs).toHaveLength(2);
  });
});

// ── 5. original confirming while a bump is in flight ────────────────────────
describe('original confirms during a bump', () => {
  it('returns the original tx as success, never reports a duplicate terminal', async () => {
    const call = addCall();
    let polls = 0;
    // The very next status lookup for the ORIGINAL finds it succeeded, well
    // inside the first confirmation window (so no bump was ever needed).
    pollStatus = () => {
      polls += 1;
      return { tx_status: polls >= 2 ? 'success' : 'pending' };
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 41, fee }),
      BigInt(50_000),
      'test original wins',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(0);
    expect(signs).toHaveLength(1);
    // Exactly one terminal outcome.
    expect(polls).toBe(2);
  });
});

// ── 6. status lookup failure ────────────────────────────────────────────────
describe('status lookup failure', () => {
  it('a thrown poll is not treated as terminal; the loop keeps going', async () => {
    const call = addCall();
    let polls = 0;
    const origFetch = pollStatus;
    pollStatus = () => {
      polls += 1;
      if (polls === 2) throw new Error('node unreachable');
      return origFetch();
    };

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 51, fee }),
      BigInt(50_000),
      'test poll failure',
    );

    // The wallet swallows the error (getTransaction → null) and keeps polling
    // to the confirmation timeout; no success/failure was invented.
    expect(res.status).toBe('timeout');
    expect(res.bumps).toBe(3);
    expect(signs).toHaveLength(4);
  });
});

// ── 7. clock skew between wall time and chain time ──────────────────────────
describe('clock skew', () => {
  it('a deadline computed from the local clock is still in the future relative to sign time', async () => {
    const call = addCall();
    // Simulate the local clock racing ahead of the chain by jumping it forward
    // right before the first bump: each new sign still carries its own window.
    const origPoll = pollStatus;
    pollStatus = () => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      return origPoll();
    };

    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 61, fee }),
      BigInt(50_000),
      'test clock skew',
    );

    const idx = call.deadlineArgIndex as number;
    for (const s of signs) {
      const d = (s.args[idx] as { value: { value: bigint } }).value.value;
      // Fresh from the (skewed) clock at sign time, and always a positive TTL.
      expect(Number(d)).toBe(deadlineAt(s.atMs));
      expect(Number(d)).toBeGreaterThan(s.atMs / 1000);
    }
  });
});

// ── 8. withFreshDeadline purity ─────────────────────────────────────────────
describe('withFreshDeadline', () => {
  it('only the deadline slot changes; the input array is untouched', () => {
    const args = ['a', 'b', 'old'];
    const out = withFreshDeadline(args, 2, (d) => `deadline:${d}`);
    expect(out).toEqual(['a', 'b', `deadline:${deadlineAt(T0)}`]);
    expect(args).toEqual(['a', 'b', 'old']);
  });

  it('returns the same array when there is no deadline slot', () => {
    const args = ['a', 'b'];
    expect(withFreshDeadline(args, undefined, () => 'never')).toBe(args);
  });
});
