import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of the fee-bump deadline fix (PR #14): every
// broadcast — the original submit and each replace-by-fee bump — must carry a
// router deadline stamped at its own sign time, while nonce, amounts,
// slippage bounds, post-conditions and the fee cap never drift. Signing,
// broadcast and tx-status lookups are mocked; the chain clock is simulated by
// advancing fake Date on every status poll, so no network or wallet is used.

interface SignRecord {
  atMs: number;
  args: unknown[];
  nonce: unknown;
  fee: unknown;
  postConditions: unknown;
}
const signs: SignRecord[] = [];
let txCounter = 0;

// Scripted tx-status source: given the txid (hex, no 0x) and how many times
// that tx has been polled, return a tx_status or 'throw' for a lookup failure.
let statusScript: (txId: string, nthPoll: number) => string = () => 'pending';
const pollsPerTx = new Map<string, number>();

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; nonce: unknown; fee: unknown; postConditions: unknown }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs, nonce: opts.nonce, fee: opts.fee, postConditions: opts.postConditions });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; nonce: unknown; fee: unknown; postConditions: unknown }) => {
      signs.push({ atMs: Date.now(), args: opts.functionArgs, nonce: opts.nonce, fee: opts.fee, postConditions: opts.postConditions });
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
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      const txId = url.split('/tx/0x')[1] ?? '';
      const nth = (pollsPerTx.get(txId) ?? 0) + 1;
      pollsPerTx.set(txId, nth);
      const status = statusScript(txId, nth);
      if (status === 'throw') throw new Error('simulated status lookup failure');
      return { tx_status: status };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };
const txIdOf = (n: number): string => n.toString(16).padStart(64, '0');

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;
// Prepared the way production prepares it: sign-time + TTL, computed here so
// the same file also runs against the pre-fix code (which has no txDeadline).
const preparedDeadline = (): number => deadlineAt(Date.now());

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
  );

const withdrawCall = (amount: bigint) =>
  buildWithdrawLiquidityCall(pool(), [{ binId: 500, amount, minX: BigInt(1), minY: BigInt(1) }], SIGNER, { deadline: preparedDeadline() });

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

const expectFreshDeadlines = (deadlineArgIndex: number, version: 'v6' | 'v7'): void => {
  for (const s of signs) {
    const expected =
      version === 'v7' ? v7.someCV(v7.uintCV(deadlineAt(s.atMs))) : v6.someCV(v6.uintCV(deadlineAt(s.atMs)));
    expect(s.args[deadlineArgIndex]).toEqual(expected);
    expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
  }
};

const expectInvariants = (deadlineArgIndex: number): void => {
  const withoutDeadline = (args: unknown[]): unknown[] => args.filter((_, i) => i !== deadlineArgIndex);
  for (const s of signs) {
    expect(withoutDeadline(s.args)).toEqual(withoutDeadline(signs[0].args));
    expect(s.postConditions).toEqual(signs[0].postConditions);
  }
  expect(new Set(signs.map((s) => String(s.nonce))).size).toBe(1);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  pollsPerTx.clear();
  statusScript = () => 'pending';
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

describe('fee-bump deadline verification (PR #14)', () => {
  it('add-liquidity: original plus all three bumps sign fresh deadlines, nothing else drifts', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    expectFreshDeadlines(call.deadlineArgIndex as number, 'v7');
    expectInvariants(call.deadlineArgIndex as number);
  });

  it('swap: every bump through signAndBroadcast re-stamps the deadline', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(call.deadlineArgIndex as number, 'v6');
    expectInvariants(call.deadlineArgIndex as number);
  });

  it('small withdrawal: bumps keep a live deadline and identical bounds', async () => {
    const call = withdrawCall(BigInt(10));
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify withdraw small',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(call.deadlineArgIndex as number, 'v7');
    expectInvariants(call.deadlineArgIndex as number);
  });

  it('large withdrawal: the reported recurrence does not reproduce', async () => {
    const call = withdrawCall(BigInt(1_000_000_000));
    const preparedDeadline = deadlineAt(T0);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify withdraw large',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    // The first replacement is signed after the prepared deadline has passed,
    // yet still carries a live one.
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline);
    expectFreshDeadlines(call.deadlineArgIndex as number, 'v7');
    expectInvariants(call.deadlineArgIndex as number);
  });

  it('original confirming while a bump is in flight resolves once, as the original', async () => {
    statusScript = (txId, nth) => (txId === txIdOf(1) && nth >= 3 ? 'success' : 'pending');
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify original confirms',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${txIdOf(1)}`);
    expect(signs).toHaveLength(2);
    expectFreshDeadlines(call.deadlineArgIndex as number, 'v7');
  });

  it('status lookup failures neither crash nor duplicate the terminal outcome', async () => {
    statusScript = (txId, nth) => {
      if (txId === txIdOf(2)) return 'success';
      return nth <= 3 ? 'throw' : 'pending';
    };
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify lookup failure',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${txIdOf(2)}`);
    expect(signs).toHaveLength(2);
    expectFreshDeadlines(call.deadlineArgIndex as number, 'v7');
  });

  it('wall-clock skew: each sign stamps deadline from its own sign time', async () => {
    const call = swapCall();
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(50_000) });
    // Wall clock corrected backwards (chain time now ahead of wall time).
    vi.setSystemTime(T0 - 300_000);
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(75_000) });
    // Wall clock jumps forwards past the original deadline window.
    vi.setSystemTime(T0 + 600_000);
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(112_500) });
    const idx = call.deadlineArgIndex as number;
    expect(signs[0].args[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(T0))));
    expect(signs[1].args[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(T0 - 300_000))));
    expect(signs[2].args[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(T0 + 600_000))));
    expectInvariants(idx);
  });

  it('fee-cap exhaustion stops at the cap instead of broadcasting past it', async () => {
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 50_000 });
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify cap exhaustion',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(50_000) });
    expect(signs).toHaveLength(1);
    expectFreshDeadlines(call.deadlineArgIndex as number, 'v7');
  });

  it('two terminal txs in one poll round still yield exactly one outcome', async () => {
    statusScript = (txId, nth) => (nth >= 3 ? 'success' : 'pending');
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify single outcome',
    );
    expect(res.ok).toBe(true);
    expect(res.txId).toBe(`0x${txIdOf(1)}`);
    expect(signs).toHaveLength(2);
    expectFreshDeadlines(call.deadlineArgIndex as number, 'v7');
  });
});
