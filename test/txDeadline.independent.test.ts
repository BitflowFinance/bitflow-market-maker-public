import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of PR #14. Signing and broadcasting are stubbed;
// the real builders, submitWithConfirmation, signAndBroadcast and
// broadcastLiquidity run. Every mock keeps the entire functionArgs array so the
// assertions can prove the deadline slot moved while every other byte stayed put.

const h = vi.hoisted(() => ({
  signs: [] as { version: 'v6' | 'v7'; atMs: number; opts: any }[],
  statuses: [] as string[],
  txCounter: 0,
}));

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: any) => {
      h.signs.push({ version: 'v7', atMs: Date.now(), opts });
      return {};
    },
    broadcastTransaction: async () => ({
      txid: (++h.txCounter).toString(16).padStart(64, '0'),
    }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: any) => {
      h.signs.push({ version: 'v6', atMs: Date.now(), opts });
      return {};
    },
    broadcastTransaction: async () => ({
      txid: (++h.txCounter).toString(16).padStart(64, '0'),
    }),
  };
});

const POLL_STEP_MS = 61_000;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async () => {
      const status = h.statuses.shift() ?? 'pending';
      if (status === 'throw') throw new Error('status lookup failed');
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      return { tx_status: status };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };
const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (ms: number): number => Math.floor(ms / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = (ttlDeadline = deadlineAt(T0)) =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: ttlDeadline },
  );

const withdrawCall = (positions: { binId: number; amount: bigint }[]) =>
  buildWithdrawLiquidityCall(
    pool(),
    positions.map((p) => ({ ...p, minX: BigInt(1), minY: BigInt(1) })),
    SIGNER,
    { deadline: deadlineAt(T0) },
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
      deadline: deadlineAt(T0),
    },
    SIGNER,
  );

const assertFreshDeadlines = (idx: number) => {
  for (const s of h.signs) {
    const version = s.version;
    const expected = deadlineAt(s.atMs);
    const actual = s.opts.functionArgs[idx];
    expect(actual).toEqual(version === 'v7' ? v7.someCV(v7.uintCV(expected)) : v6.someCV(v6.uintCV(expected)));
  }
};

const assertEverythingElseStable = (idx: number, originalArgs: unknown[]) => {
  const without = (args: unknown[]) => args.slice(0, idx);
  const withoutAfter = (args: unknown[]) => args.slice(idx + 1);
  for (const s of h.signs) {
    expect(without(s.opts.functionArgs)).toEqual(without(originalArgs));
    expect(withoutAfter(s.opts.functionArgs)).toEqual(withoutAfter(originalArgs));
    expect(s.opts.nonce).toBe(s.version === 'v7' ? 7n : 7);
    expect(s.opts.postConditions).toEqual(h.signs[0].opts.postConditions);
    expect(s.opts.postConditionMode).toBe(h.signs[0].opts.postConditionMode);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  h.signs = [];
  h.statuses = [];
  h.txCounter = 0;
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

describe('PR #14 independent verification', () => {
  it('add-liquidity: all four signatures get a fresh deadline and unchanged call data', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'add',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(h.signs).toHaveLength(4);
    const idx = call.functionArgs.length - 1;
    assertFreshDeadlines(idx);
    assertEverythingElseStable(idx, call.functionArgs);
    expect(h.signs.map((s) => s.opts.fee)).toEqual([50_000n, 75_000n, 112_500n, 150_000n]);
  });

  it('swap: all four signatures get a fresh deadline and unchanged call data', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'swap',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(h.signs).toHaveLength(4);
    const idx = call.functionArgs.length - 1;
    assertFreshDeadlines(idx);
    assertEverythingElseStable(idx, call.functionArgs);
  });

  it('small withdrawal: all four signatures get a fresh deadline', async () => {
    const call = withdrawCall([{ binId: 500, amount: BigInt(10) }]);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'withdraw-small',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(h.signs).toHaveLength(4);
    const idx = call.functionArgs.length - 1;
    assertFreshDeadlines(idx);
    assertEverythingElseStable(idx, call.functionArgs);
  });

  it('large withdrawal: a 20-bin batch gets all four fresh deadlines', async () => {
    const positions = Array.from({ length: 20 }, (_, i) => ({ binId: 500 + i, amount: BigInt(1_000_000) }));
    const call = withdrawCall(positions);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(60_000),
      'withdraw-large',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(h.signs).toHaveLength(4);
    expect(h.signs.map((s) => s.opts.fee)).toEqual([60_000n, 90_000n, 135_000n, 150_000n]);
    const idx = call.functionArgs.length - 1;
    assertFreshDeadlines(idx);
    assertEverythingElseStable(idx, call.functionArgs);
  });

  it('large withdrawal under a tight fee cap: deadline is fresh, but the cap stops the bumps', async () => {
    CONFIG.MAX_TX_FEE_USTX = 100_000;
    const positions = Array.from({ length: 20 }, (_, i) => ({ binId: 500 + i, amount: BigInt(1_000_000) }));
    const call = withdrawCall(positions);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(60_000),
      'withdraw-large-cap',
    );

    // This is the only large-withdrawal-specific recurrence we can reproduce:
    // the deadline is fresh on every signature, but a 60k base fee hits the
    // 100k cap after two bumps. The call stops for fee-cap exhaustion, not for
    // an expired deadline.
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 2, fee: BigInt(100_000) });
    expect(h.signs).toHaveLength(3);
    const idx = call.functionArgs.length - 1;
    assertFreshDeadlines(idx);
    assertEverythingElseStable(idx, call.functionArgs);
  });

  it('original confirms while a bump is in flight: one terminal success, no duplicate', async () => {
    const tx1 = 'a'.repeat(64);
    h.statuses = ['pending', 'pending', 'success'];
    let calls = 0;
    const submit = async () => {
      calls += 1;
      if (calls === 1) return tx1;
      throw new Error('nonce already used');
    };

    const res = await submitWithConfirmation(submit, BigInt(50_000), 'confirm-during-bump');
    expect(calls).toBe(2);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: tx1 });
  });

  it('status lookup failure: a thrown lookup is retried without a second terminal outcome', async () => {
    const tx1 = 'b'.repeat(64);
    const tx2 = 'c'.repeat(64);
    h.statuses = ['throw', 'pending', 'pending', 'success'];
    let calls = 0;
    const submit = async () => {
      calls += 1;
      return calls === 1 ? tx1 : tx2;
    };

    const res = await submitWithConfirmation(submit, BigInt(50_000), 'lookup-failure');
    expect(calls).toBe(2);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect([tx1, tx2]).toContain(res.txId);
  });

  it('status lookup failure with a real signer: the retry/bump still gets a fresh deadline', async () => {
    const call = swapCall();
    h.statuses = ['throw', 'pending', 'pending', 'pending', 'success'];

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'lookup-failure-deadline',
    );

    expect(res).toMatchObject({ ok: true, status: 'success' });
    expect(h.signs.length).toBeGreaterThanOrEqual(2);
    assertFreshDeadlines(call.functionArgs.length - 1);
  });

  it('clock skew: the deadline is wall-clock + TTL, so a chain clock ahead by 90s leaves only 30s', async () => {
    const signAt = T0 + 60_000;
    vi.setSystemTime(signAt);
    const call = swapCall();
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(50_000) });

    const idx = call.functionArgs.length - 1;
    const deadline = deadlineAt(signAt);
    const chainTimeSeconds = Math.floor((signAt + 90_000) / 1000);
    expect(deadline - chainTimeSeconds).toBe(CONFIG.TX_DEADLINE_SECONDS - 90);
    expect(h.signs[0].opts.functionArgs[idx]).toEqual(v6.someCV(v6.uintCV(deadline)));
  });

  it('cap exhaustion: stops at the fee cap and does not keep re-signing', async () => {
    CONFIG.MAX_TX_FEE_USTX = 100_000;
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'cap',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 2, fee: BigInt(100_000) });
    expect(h.signs).toHaveLength(3);
    expect(h.signs.map((s) => s.opts.fee)).toEqual([50_000n, 75_000n, 100_000n]);
    assertFreshDeadlines(call.functionArgs.length - 1);
  });
});
