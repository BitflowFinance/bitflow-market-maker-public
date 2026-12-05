// Independent verification of the PR #14 fee-bump deadline fix, written for
// AIBTC bounty mx54l5bq0831646b867f ("Independently verify the kit's fee-bump
// deadline fix (PR #14) with a simulated clock").
//
// Tested commits: green on 49d5276 (PR #14) and later; red on ea8e689 (the
// pre-fix parent). This file only uses APIs that exist in both, so the same
// file runs against either checkout: `git checkout <commit>`, copy this file
// into test/, `npx vitest run test/feeBumpDeadlineVerify.test.ts`.
//
// Model: signing and broadcast are mocked (no network, no real keys), and the
// tx-status endpoint is a simulated chain clock. Every status poll advances
// the wall clock by `chain.stepMs`; the chain clock is the wall clock plus
// `chain.skewMs`, so tests can run the chain behind or ahead of wall time.
// Per-test scripts decide what the status endpoint answers per tx; the
// default is "pending" forever, which drives submitWithConfirmation through
// its full replace-by-fee ladder.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

interface Sign {
  atMs: number;
  functionName: string;
  args: unknown[];
  fee: bigint;
  nonce: string;
  postConditions: unknown;
}

const signs: Sign[] = [];
let txCounter = 0;
let lastDeadline: number | null = null;

// Simulated chain state, reset per test.
const chain = {
  stepMs: 30_000,
  skewMs: 0,
  polls: new Map<string, number>(),
  broadcasts: [] as string[],
  deadlines: new Map<string, number | null>(),
  failBroadcastAt: 0, // 1-based broadcast attempt that throws; 0 = never
  script: null as null | ((txId: string, poll: number) => { status?: string; fail?: boolean } | undefined),
};

const recordSign = (opts: {
  functionName: string;
  functionArgs: unknown[];
  fee: bigint;
  nonce: bigint | number;
  postConditions: unknown;
}): Record<string, never> => {
  signs.push({
    atMs: Date.now(),
    functionName: opts.functionName,
    args: opts.functionArgs,
    fee: opts.fee,
    nonce: String(opts.nonce),
    postConditions: opts.postConditions,
  });
  lastDeadline = deadlineOf(opts.functionArgs);
  return {};
};

const recordBroadcast = (): { txid: string } => {
  const attempt = chain.broadcasts.length + 1;
  if (chain.failBroadcastAt === attempt) {
    throw new Error('simulated broadcast failure (nonce already used)');
  }
  const txid = (++txCounter).toString(16).padStart(64, '0');
  chain.broadcasts.push(txid);
  chain.deadlines.set(txid, lastDeadline);
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return { ...actual, makeContractCall: async (opts: never) => recordSign(opts), broadcastTransaction: async () => recordBroadcast() };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return { ...actual, makeContractCall: async (opts: never) => recordSign(opts), broadcastTransaction: async () => recordBroadcast() };
});

// The simulated chain clock: each status lookup moves time forward one step,
// then answers from the test's script (default: still pending).
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + chain.stepMs);
      const txId = url.split('/tx/')[1]?.replace(/^0x/, '') ?? '';
      const poll = (chain.polls.get(txId) ?? 0) + 1;
      chain.polls.set(txId, poll);
      const scripted = chain.script?.(txId, poll);
      if (scripted?.fail) throw new Error('simulated status lookup failure');
      return { tx_status: scripted?.status ?? 'pending' };
    },
  };
});

// Reads the (optional uint) deadline out of a Clarity value without importing
// any post-fix helper, so this file also loads on the pre-fix checkout.
const deadlineOf = (args: unknown[]): number | null => {
  const dig = (cv: unknown): number | null => {
    if (cv === null || typeof cv !== 'object') return null;
    const value = (cv as { value?: unknown }).value;
    if (typeof value === 'bigint') return Number(value);
    if (value && typeof value === 'object') return dig(value);
    return null;
  };
  return dig(args[args.length - 1]);
};

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = (): number => Math.floor(T0 / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const atSign = (signMs: number): number => Math.floor(signMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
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

const smallWithdraw = () => withdrawCall([{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }]);

const largeWithdraw = () =>
  withdrawCall(
    Array.from({ length: 60 }, (_, i) => ({
      binId: 440 + i,
      amount: BigInt('1000000000000'),
      minX: BigInt('900000000000'),
      minY: BigInt('900000000000'),
    })),
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  lastDeadline = null;
  chain.stepMs = 30_000;
  chain.skewMs = 0;
  chain.polls.clear();
  chain.broadcasts = [];
  chain.deadlines.clear();
  chain.failBroadcastAt = 0;
  chain.script = null;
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

// The invariants every full replace-by-fee ladder must satisfy after PR #14.
const expectLadder = (res: { ok: boolean; status: string; bumps: number; fee: bigint }, fees: bigint[]) => {
  expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: fees[fees.length - 1] });
  expect(signs).toHaveLength(fees.length);
  expect(signs.map((s) => s.fee)).toEqual(fees);
  // Every broadcast is signed with deadline = its own sign time + TTL. On the
  // pre-fix code every bump re-signs the prepare-time deadline instead, which
  // had already passed when the first bump went out (see the check below).
  for (const s of signs) expect(deadlineOf(s.args)).toBe(atSign(s.atMs));
  // The first bump only goes out once the confirmation window has run out,
  // which is exactly when the prepare-time deadline expires.
  expect(signs[1].atMs / 1000).toBeGreaterThanOrEqual(preparedDeadline());
  // Invariants across bumps: same nonce, same everything except the fee and
  // the deadline slot (amounts, slippage bounds, post-conditions untouched).
  for (const s of signs) {
    expect(s.nonce).toBe(signs[0].nonce);
    expect(s.functionName).toBe(signs[0].functionName);
    expect(s.postConditions).toEqual(signs[0].postConditions);
    expect(s.args.slice(0, -1)).toEqual(signs[0].args.slice(0, -1));
  }
};

describe('fee-bump ladder: every re-send signs a fresh deadline', () => {
  it('add-liquidity (v7 broadcast path)', async () => {
    const call = addCall();
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'verify add');
    expectLadder(res, [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
  });

  it('swap (v6 sign-and-broadcast path)', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation((fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'verify swap');
    expectLadder(res, [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
  });

  it('small withdrawal (one bin)', async () => {
    const call = smallWithdraw();
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'verify small withdraw');
    expectLadder(res, [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
  });

  it('large withdrawal (sixty bins) takes the same path and also re-stamps', async () => {
    const call = largeWithdraw();
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'verify large withdraw');
    expectLadder(res, [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    // The positions list (arg 0) is identical on every bump: size changes the
    // list's length, never the deadline mechanics.
    const positions = (s: Sign): unknown[] => (s.args[0] as { value?: unknown[] }).value as unknown[];
    expect(positions(signs[0])).toHaveLength(60);
    for (const s of signs) expect(s.args[0]).toEqual(signs[0].args[0]);
  });

  it('uses the configured TTL, not a hardcoded one', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 300;
    const call = swapCall();
    const res = await submitWithConfirmation((fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'verify ttl');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) expect(deadlineOf(s.args)).toBe(atSign(s.atMs));
  });
});

describe('confirmation races and lookup failures', () => {
  it('the original confirming while a bump is in flight resolves once, to the original', async () => {
    chain.script = (txId) =>
      txId === chain.broadcasts[0] && chain.broadcasts.length >= 2 ? { status: 'success' } : undefined;
    const call = swapCall();
    const res = await submitWithConfirmation((fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'verify race');
    // Exactly one terminal outcome, and it names the original tx even though a
    // replacement was already broadcast.
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${chain.broadcasts[0]}`);
    expect(signs).toHaveLength(2);
  });

  it('a failed resubmit re-checks prior txs instead of reporting failure', async () => {
    chain.failBroadcastAt = 2;
    chain.script = (txId) => (txId === chain.broadcasts[0] && signs.length >= 2 ? { status: 'success' } : undefined);
    const call = swapCall();
    const res = await submitWithConfirmation((fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'verify resubmit failure');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${chain.broadcasts[0]}`);
    expect(signs).toHaveLength(2);
  });

  it('status lookup failures are treated as still-pending, never as an outcome', async () => {
    let failuresLeft = 3;
    chain.script = () => {
      if (failuresLeft > 0) {
        failuresLeft--;
        return { fail: true };
      }
      return { status: 'success' };
    };
    const call = swapCall();
    const res = await submitWithConfirmation((fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'verify lookup failure');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(chain.polls.get(chain.broadcasts[0])).toBe(4);
  });
});

describe('clock skew between wall time and chain time', () => {
  const chainAt = (signMs: number): number => Math.floor((signMs + chain.skewMs) / 1000);

  it('chain 300s behind wall: every bump still re-stamps from its own sign time', async () => {
    chain.skewMs = -300_000;
    const call = addCall();
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'verify skew behind');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(deadlineOf(s.args)).toBe(atSign(s.atMs));
      // On chain time the window is TTL + 300s for every broadcast alike.
      expect((deadlineOf(s.args) as number) - chainAt(s.atMs)).toBe(CONFIG.TX_DEADLINE_SECONDS + 300);
    }
  });

  it('chain 60s ahead of wall: bumps restore the full TTL instead of inheriting a dead deadline', async () => {
    chain.skewMs = 60_000;
    const call = addCall();
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'verify skew ahead');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(deadlineOf(s.args)).toBe(atSign(s.atMs));
      expect((deadlineOf(s.args) as number) - chainAt(s.atMs)).toBe(CONFIG.TX_DEADLINE_SECONDS - 60);
    }
    // By the last bump the prepare-time deadline is long past on chain time;
    // only the re-stamped one is still live. This is the exact pre-fix failure.
    const last = signs[signs.length - 1];
    expect(preparedDeadline()).toBeLessThanOrEqual(chainAt(last.atMs));
    expect(deadlineOf(last.args) as number).toBeGreaterThan(chainAt(last.atMs));
  });
});

describe('fee cap exhaustion', () => {
  it('stops at the cap with timeout_max_fee and never signs above it', async () => {
    CONFIG.MAX_TX_FEE_USTX = 100_000;
    const call = swapCall();
    const res = await submitWithConfirmation((fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }), BigInt(90_000), 'verify cap');
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(100_000) });
    expect(signs.map((s) => s.fee)).toEqual([BigInt(90_000), BigInt(100_000)]);
    for (const s of signs) expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
    // The one bump that did go out still carried a fresh deadline.
    for (const s of signs) expect(deadlineOf(s.args)).toBe(atSign(s.atMs));
  });
});

describe('calls without a deadline', () => {
  it('pass through sign-and-broadcast byte-identical at any sign time', async () => {
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(1000),
        minReceived: BigInt(900),
        xForY: true,
        maxSteps: 10,
      },
      SIGNER,
    );
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(50_000) });
    vi.setSystemTime(T0 + 130_000);
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(75_000) });
    expect(signs).toHaveLength(2);
    expect(deadlineOf(signs[1].args)).toBeNull();
    expect(signs[1].args).toEqual(signs[0].args);
  });
});
