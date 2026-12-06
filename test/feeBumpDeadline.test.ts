import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Fee-bump x deadline verification for PR #14, on a simulated chain clock.
//
// Only the edges are mocked: makeContractCall (signing), broadcastTransaction and
// the tx-status fetch. The call builders, broadcastLiquidity / signAndBroadcast
// and the submitWithConfirmation replace-by-fee loop are the real code. The test
// only uses exports that exist both on ea8e689 (before the fix) and on 49d5276+
// so the same file runs against both commits.
//
// The simulated chain:
//  - wall clock = vitest fake Date; chain clock (stacks-block-time) = wall + skew.
//  - each tx-status poll advances wall time by POLL_STEP_MS.
//  - a test schedules which broadcast (0 = original, 1..3 = bumps) gets mined and
//    how long after its own broadcast. At that moment the router checks
//    stacks-block-time <= deadline: success, else abort_by_response (err u5009).
//    All other txs at the nonce become dropped_replace_by_fee.

type Signed = {
  atMs: number;
  lib: 'v6' | 'v7';
  functionName: string;
  args: unknown[];
  nonce: string;
  fee: string;
  postConditions: unknown;
  postConditionMode: unknown;
};

const signs: Signed[] = [];
const broadcasts: { txid: string; atMs: number; signIndex: number }[] = [];
let failNextBroadcastWith: string | null = null;

function record(lib: 'v6' | 'v7', opts: Record<string, unknown>): Record<string, unknown> {
  signs.push({
    atMs: Date.now(),
    lib,
    functionName: String(opts.functionName),
    args: opts.functionArgs as unknown[],
    nonce: String(opts.nonce),
    fee: String(opts.fee),
    postConditions: JSON.parse(JSON.stringify(opts.postConditions, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))),
    postConditionMode: opts.postConditionMode,
  });
  return { signIndex: signs.length - 1 };
}

function broadcast(tx: { signIndex: number }): { txid?: string; error?: string; reason?: string } {
  if (failNextBroadcastWith) {
    const reason = failNextBroadcastWith;
    failNextBroadcastWith = null;
    return { error: 'transaction rejected', reason };
  }
  const txid = (broadcasts.length + 1).toString(16).padStart(64, 'a');
  broadcasts.push({ txid, atMs: Date.now(), signIndex: tx.signIndex });
  return { txid };
}

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Record<string, unknown>) => record('v7', opts),
    broadcastTransaction: async (o: { transaction: { signIndex: number } }) => broadcast(o.transaction),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Record<string, unknown>) => record('v6', opts),
    broadcastTransaction: async (tx: { signIndex: number }) => broadcast(tx),
  };
});

// ---- simulated chain -------------------------------------------------------

const POLL_STEP_MS = 10_000;
const chain = {
  skewMs: 0,
  // which broadcast gets mined, and how many ms after it was broadcast
  mine: null as null | { broadcastIndex: number; afterMs: number },
  // tx-status lookups fail (throw) while wall time is inside this window
  lookupDownUntilMs: 0,
  minedTxid: null as string | null,
  minedStatus: '' as string,
  terminalEvents: 0,
};

const deadlineOf = (args: unknown[]): number => {
  // Both commits put the router deadline last, as (some (uint ...)) in v6 or v7 shape.
  const last = args[args.length - 1] as { value?: { value?: unknown } };
  return Number(BigInt(String(last?.value?.value)));
};

function advanceChain(): void {
  if (!chain.mine || chain.minedTxid) return;
  const b = broadcasts[chain.mine.broadcastIndex];
  if (!b) return;
  const mineWallMs = b.atMs + chain.mine.afterMs;
  if (Date.now() < mineWallMs) return;
  const chainSec = Math.floor((mineWallMs + chain.skewMs) / 1000);
  const ok = chainSec <= deadlineOf(signs[b.signIndex].args);
  chain.minedTxid = b.txid;
  chain.minedStatus = ok ? 'success' : 'abort_by_response';
  chain.terminalEvents++;
}

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      advanceChain();
      if (Date.now() < chain.lookupDownUntilMs) throw new Error('fetch failed: ECONNRESET (simulated)');
      const id = url.split('/').pop()!.replace(/^0x/, '');
      if (!broadcasts.some((b) => b.txid === id)) return { tx_status: 'pending' };
      if (chain.minedTxid === null) return { tx_status: 'pending' };
      if (chain.minedTxid === id) return { tx_status: chain.minedStatus };
      return { tx_status: 'dropped_replace_by_fee' };
    },
  };
});

// ---- fixtures --------------------------------------------------------------

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 6, 12, 0, 0);
const TTL = 120;
const NONCE = 41;
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const prepDeadline = () => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [
      { binId: 498, offset: -2, xAmount: 0n, yAmount: 250_000n, minDlp: 240_000n, maxXFee: 0n, maxYFee: 100n },
      { binId: 500, offset: 0, xAmount: 1_000n, yAmount: 1_000n, minDlp: 1_900n, maxXFee: 5n, maxYFee: 5n },
      { binId: 502, offset: 2, xAmount: 3_000n, yAmount: 0n, minDlp: 2_900n, maxXFee: 10n, maxYFee: 0n },
    ],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: prepDeadline() },
  );

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 400 + i,
      amount: 9_000_000_000n + BigInt(i),
      minX: 4_000_000n + BigInt(i),
      minY: 3_000_000n + BigInt(i),
    })),
    SIGNER,
    { deadline: prepDeadline() },
  );

const swapCall = () =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: 123_456n,
      minReceived: 120_000n,
      xForY: true,
      maxSteps: 10,
      deadline: prepDeadline(),
    },
    SIGNER,
  );

type AnyCall = ReturnType<typeof addCall> | ReturnType<typeof swapCall>;
const viaLiquidity = (call: ReturnType<typeof addCall>) => (fee: bigint) =>
  broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });
const viaSign = (call: ReturnType<typeof swapCall>) => (fee: bigint) =>
  signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee });

const stringify = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x));

// The invariants every scenario checks on every signature.
function expectSignatureInvariants(call: AnyCall, expectedFees: bigint[]): void {
  expect(signs.map((s) => s.fee)).toEqual(expectedFees.map(String));
  const maxFee = BigInt(CONFIG.MAX_TX_FEE_USTX);
  for (const s of signs) {
    // deadline = sign time + configured TTL, for the original and every bump
    expect(deadlineOf(s.args)).toBe(Math.floor(s.atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    // nonce, function, every non-deadline arg (amounts, min-dlp / min-out, active-bin
    // tolerance), post-conditions and mode never change; the fee never exceeds the cap
    expect(s.nonce).toBe(String(NONCE));
    expect(s.functionName).toBe(call.functionName);
    expect(stringify(s.args.slice(0, -1))).toBe(stringify(call.functionArgs.slice(0, -1)));
    expect(s.postConditions).toEqual(JSON.parse(stringify(call.postConditions).replace(/"(\d+)n"/g, '"$1"')));
    expect(s.postConditionMode).toBe(call.postConditionMode);
    expect(BigInt(s.fee) <= maxFee).toBe(true);
  }
  // zero duplicate terminal outcomes: at most one tx at this nonce ever lands
  expect(chain.terminalEvents).toBeLessThanOrEqual(1);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  broadcasts.length = 0;
  failNextBroadcastWith = null;
  Object.assign(chain, { skewMs: 0, mine: null, lookupDownUntilMs: 0, minedTxid: null, minedStatus: '', terminalEvents: 0 });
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

const FEES_3_BUMPS = [50_000n, 75_000n, 112_500n, 150_000n];

// ---- the three router calls, through the original + all three bumps ---------

describe('original + 3 fee bumps: the bump that lands executes inside its deadline', () => {
  const cases: [string, () => { call: AnyCall; submit: (fee: bigint) => Promise<string> }][] = [
    ['add-liquidity (stacks-tx-v7, broadcastLiquidity)', () => { const c = addCall(); return { call: c, submit: viaLiquidity(c) }; }],
    ['swap (@stacks/transactions v6, signAndBroadcast)', () => { const c = swapCall(); return { call: c, submit: viaSign(c) }; }],
    ['small withdrawal, 1 bin', () => { const c = withdrawCall(1); return { call: c, submit: viaLiquidity(c) }; }],
    ['large withdrawal, 120 bins', () => { const c = withdrawCall(120); return { call: c, submit: viaLiquidity(c) }; }],
  ];

  for (const [name, make] of cases) {
    it(name, async () => {
      const { call, submit } = make();
      chain.mine = { broadcastIndex: 3, afterMs: 30_000 }; // third bump mined 30 s after it went out

      const res = await submitWithConfirmation(submit, 50_000n, name);

      // Before the fix the landing bump re-signed the prepare-time deadline and was
      // mined as abort_by_response (err u5009) after paying 0.15 STX.
      expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: 150_000n, txId: `0x${broadcasts[3].txid}` });
      expect(signs).toHaveLength(4);
      expectSignatureInvariants(call, FEES_3_BUMPS);
    });
  }
});

// ---- races, lookup failures, skew, cap ------------------------------------

describe('edge cases', () => {
  it('original confirms while bump 1 is in flight: one success, reported against the original', async () => {
    const call = withdrawCall(1);
    // bump 1 goes out at ~100 s; the original lands at 115 s, inside its own window
    chain.mine = { broadcastIndex: 0, afterMs: 115_000 };
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 100_000; // bump goes out at ~100 s, before the original lands

    const res = await submitWithConfirmation(viaLiquidity(call), 50_000n, 'race');

    expect(signs.length).toBeGreaterThanOrEqual(2);
    expectSignatureInvariants(call, FEES_3_BUMPS.slice(0, signs.length));
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${broadcasts[0].txid}` });
    expect(chain.terminalEvents).toBe(1);
  });

  it('original confirms in the gap so the bump broadcast is rejected (nonce used): re-check finds it', async () => {
    const call = addCall();
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 100_000;
    const submit = async (fee: bigint) => {
      if (signs.length === 1) {
        // the original lands right now (~100 s, inside its window), so the node
        // rejects the replacement for a used nonce
        chain.mine = { broadcastIndex: 0, afterMs: Date.now() - broadcasts[0].atMs };
        advanceChain();
        failNextBroadcastWith = 'BadNonce';
      }
      return viaLiquidity(call)(fee);
    };

    const res = await submitWithConfirmation(submit, 50_000n, 'gap');

    expect(signs).toHaveLength(2); // original + the bump that was signed but rejected
    expect(broadcasts).toHaveLength(1);
    expectSignatureInvariants(call, FEES_3_BUMPS.slice(0, 2));
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: `0x${broadcasts[0].txid}` });
    expect(chain.terminalEvents).toBe(1);
  });

  it('status lookups fail for 3 minutes: the kit bumps blind, the landing bump is still in time', async () => {
    const call = swapCall();
    chain.lookupDownUntilMs = T0 + 180_000;
    chain.mine = { broadcastIndex: 1, afterMs: 60_000 }; // bump 1 lands while lookups are still down

    const res = await submitWithConfirmation(viaSign(call), 50_000n, 'lookup-down');

    expect(res.ok).toBe(true);
    expect(res.txId).toBe(`0x${broadcasts[1].txid}`);
    expectSignatureInvariants(call, FEES_3_BUMPS.slice(0, signs.length));
  });

  it('status lookups never recover: ends as timeout after 3 bumps, never claims success', async () => {
    const call = withdrawCall(120);
    chain.lookupDownUntilMs = Number.MAX_SAFE_INTEGER;
    chain.mine = { broadcastIndex: 3, afterMs: 20_000 };

    const res = await submitWithConfirmation(viaLiquidity(call), 50_000n, 'lookup-dead');

    expect(signs).toHaveLength(4);
    expectSignatureInvariants(call, FEES_3_BUMPS);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
  });

  it('chain clock 60 s ahead of wall time: a bump mined 45 s after broadcast still executes', async () => {
    const call = withdrawCall(1);
    chain.skewMs = 60_000;
    chain.mine = { broadcastIndex: 2, afterMs: 45_000 };

    const res = await submitWithConfirmation(viaLiquidity(call), 50_000n, 'skew');

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expectSignatureInvariants(call, FEES_3_BUMPS.slice(0, signs.length));
  });

  it('fee cap exhaustion: cap hit on bump 1, stops with timeout_max_fee, fee never above cap', async () => {
    const call = addCall();
    chain.mine = { broadcastIndex: 1, afterMs: 400_000 }; // never lands inside the run

    const res = await submitWithConfirmation(viaLiquidity(call), 100_000n, 'cap');

    expect(signs).toHaveLength(2);
    expectSignatureInvariants(call, [100_000n, 150_000n]);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: 150_000n });
  });
});
