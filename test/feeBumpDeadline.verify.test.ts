import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of the PR #14 fee-bump deadline fix.
//
// A simulated chain clock (chainNow = wall clock + skew) and a scripted
// mempool drive the real submitWithConfirmation + real call builders through
// the original submit and all three fee bumps. Signing and broadcast are
// mocked; every broadcast is captured with its wall-clock sign time, nonce,
// fee, function args and post-conditions.
//
// Every test asserts the core fix invariant — each signature carries
// deadline = sign time + TX_DEADLINE_SECONDS — so every test is red on the
// pre-fix code (ea8e689), where bumps re-signed the prepare-time deadline,
// and green on the fix. Calls are built with an explicit prepare-time
// deadline (no post-fix helper imports) so this file compiles and runs
// against both trees.

interface SignCapture {
  atMs: number;
  nonce: string;
  fee: bigint;
  args: unknown[];
  postConditions: unknown;
  postConditionMode: unknown;
  functionName: string;
}

const signs: SignCapture[] = [];
let txCounter = 0;

// --- simulated chain -------------------------------------------------------
// chainNowSec() is the stacks-block-time the router would see. A broadcast
// tx is recorded with the deadline it actually carries; the scripted chain
// decides its status from fee, chain time and per-test hooks.
let skewMs = 0;
let mineFeeThreshold = BigInt(0); // chain mines a tx once its fee reaches this
let lookupFailuresRemaining = 0; // status lookups that throw before answering
let resubmitError: Error | null = null; // broadcast failure injected on bumps
let statusHook: ((txid: string, chainNowSec: number) => string | null) | null = null;

const chainNowSec = (): number => Math.floor((Date.now() + skewMs) / 1000);

interface ChainTx {
  txid: string;
  fee: bigint;
  deadlineSec: number | null;
  broadcastChainSec: number;
}
const chainTxs: ChainTx[] = [];

const deadlineOf = (args: unknown[]): number | null => {
  const last = args[args.length - 1] as { value?: { value?: bigint } } | undefined;
  const v = last?.value?.value;
  return typeof v === 'bigint' ? Number(v) : null;
};

const chainStatus = (txid: string): string => {
  const hooked = statusHook?.(txid, chainNowSec());
  if (hooked) return hooked;
  const tx = chainTxs.find((t) => t.txid === txid);
  if (!tx) return 'pending';
  if (tx.fee < mineFeeThreshold) return 'pending';
  // The router rejects once stacks-block-time passes the deadline (u5009).
  if (tx.deadlineSec !== null && chainNowSec() > tx.deadlineSec) return 'abort_by_response';
  return 'success';
};

const recordBroadcast = (opts: {
  functionName: string;
  functionArgs: unknown[];
  nonce: unknown;
  fee: bigint;
  postConditions: unknown;
  postConditionMode: unknown;
}): { txid: string } => {
  if (resubmitError && signs.length > 0) throw resubmitError;
  signs.push({
    atMs: Date.now(),
    nonce: String(opts.nonce),
    fee: opts.fee,
    args: opts.functionArgs,
    postConditions: opts.postConditions,
    postConditionMode: opts.postConditionMode,
    functionName: opts.functionName,
  });
  const txid = (++txCounter).toString(16).padStart(64, '0');
  chainTxs.push({
    txid,
    fee: opts.fee,
    deadlineSec: deadlineOf(opts.functionArgs),
    broadcastChainSec: chainNowSec(),
  });
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: never) => opts,
    broadcastTransaction: async (arg: never) => recordBroadcast(((arg as { transaction?: never }).transaction ?? arg) as never),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: never) => opts,
    broadcastTransaction: async (arg: never) => recordBroadcast(((arg as { transaction?: never }).transaction ?? arg) as never),
  };
});

// Each status poll advances the wall clock, so confirmation windows elapse
// deterministically. 61s per poll against a 120s window = ~2 polls/window.
const POLL_STEP_MS = 31_000;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      if (lookupFailuresRemaining > 0) {
        lookupFailuresRemaining--;
        throw new Error('simulated status lookup failure');
      }
      const txid = url.split('/tx/0x')[1] ?? '';
      return { tx_status: chainStatus(txid) };
    },
  };
});

// --- fixtures --------------------------------------------------------------
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);
const TTL = 120;
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = (): number => Math.floor(T0 / 1000) + TTL;
const expectedDeadline = (signMs: number): number => Math.floor(signMs / 1000) + TTL;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
  );

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 500 + i,
      amount: BigInt(10_000),
      minX: BigInt(900),
      minY: BigInt(900),
    })),
    SIGNER,
    { deadline: preparedDeadline() },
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

// The fix invariant, checked on every broadcast of every test: the deadline
// slot equals sign time + TTL, and everything else about the call — nonce,
// amounts/slippage embedded in args, post-conditions, mode — is identical
// across the original and all bumps. Fees follow the bump ladder and never
// exceed the cap.
const expectFixInvariants = (expectedFees: bigint[]): void => {
  expect(signs.map((s) => s.fee)).toEqual(expectedFees);
  const cap = BigInt(CONFIG.MAX_TX_FEE_USTX);
  for (const s of signs) {
    expect(s.fee <= cap).toBe(true);
    expect(deadlineOf(s.args)).toBe(expectedDeadline(s.atMs));
    expect(s.nonce).toBe(signs[0].nonce);
    expect(s.args.slice(0, -1)).toEqual(signs[0].args.slice(0, -1));
    expect(s.postConditions).toEqual(signs[0].postConditions);
    expect(s.postConditionMode).toBe(signs[0].postConditionMode);
    expect(s.functionName).toBe(signs[0].functionName);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  chainTxs.length = 0;
  txCounter = 0;
  skewMs = 0;
  mineFeeThreshold = BigInt(0);
  lookupFailuresRemaining = 0;
  resubmitError = null;
  statusHook = null;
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

describe('fee-bump deadline fix — independent verification', () => {
  it('add-liquidity: original + 3 bumps each sign deadline = sign time + TTL, call otherwise identical', async () => {
    mineFeeThreshold = BigInt(10_000_000); // chain never mines: full ladder
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expectFixInvariants([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    // The first bump already signs after the prepare-time deadline passed:
    // on the old code it carried that expired deadline.
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline());
    expect(deadlineOf(signs[1].args)).toBeGreaterThan(signs[1].atMs / 1000);
  });

  it('swap: original + 3 bumps through signAndBroadcast each sign a fresh deadline', async () => {
    mineFeeThreshold = BigInt(10_000_000);
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'verify swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectFixInvariants([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    for (const s of signs) {
      expect(s.args[s.args.length - 1]).toEqual(v6.someCV(v6.uintCV(expectedDeadline(s.atMs))));
    }
  });

  it('small withdrawal (1 bin): full ladder, fresh deadline per sign', async () => {
    mineFeeThreshold = BigInt(10_000_000);
    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 3, fee }),
      BigInt(50_000),
      'verify withdraw small',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectFixInvariants([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
  });

  it('large withdrawal (40 bins): deadlines stay fresh, recurrence is the fee cap, not the deadline', async () => {
    // A 40-bin withdraw is one large call (positions are never chunked).
    // Model the chain as mining it only at a size-proportional fee the
    // configured cap cannot reach: every bump is broadcast with a live
    // deadline, yet nothing mines — the post-fix recurrence mechanism.
    mineFeeThreshold = BigInt(400_000);
    const call = withdrawCall(40);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 3, fee }),
      BigInt(50_000),
      'verify withdraw large',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expectFixInvariants([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    // Deadline was never the binding constraint: at every broadcast the
    // chain clock was still inside the signed window.
    for (const tx of chainTxs) {
      expect(tx.deadlineSec).not.toBeNull();
      expect(tx.broadcastChainSec).toBeLessThan(tx.deadlineSec as number);
    }
  });

  it('large withdrawal with headroom: raising the cap lets bump 2 mine on its fresh deadline', async () => {
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 500_000 });
    mineFeeThreshold = BigInt(100_000); // bump 2 (112_500) is the first fee that mines
    const call = withdrawCall(40);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 3, fee }),
      BigInt(50_000),
      'verify withdraw large headroom',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(2);
    expect(signs).toHaveLength(3);
    expectFixInvariants([BigInt(50_000), BigInt(75_000), BigInt(112_500)]);
    expect(res.txId).toBe(`0x${chainTxs[2].txid}`);
  });

  it('original confirms while a bump is in flight: one terminal outcome, the original wins', async () => {
    // Original stays pending through window 1; once bump 1 is broadcast the
    // original mines (same nonce: only one can land). pollOutcome must
    // resolve on the original and submitWithConfirmation must return once.
    statusHook = (txid) => {
      if (chainTxs.length < 2) return 'pending';
      return txid === chainTxs[0].txid ? 'success' : 'pending';
    };
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify original wins',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(`0x${chainTxs[0].txid}`);
    expect(res.bumps).toBe(1);
    expect(signs).toHaveLength(2); // no further bumps after the terminal outcome
    expectFixInvariants([BigInt(50_000), BigInt(75_000)]);
  });

  it('status lookup failures: transient failures spanning a bump still resolve on the bump', async () => {
    // First 3 lookups throw (getTransaction -> null -> keep polling), the
    // original never mines, bump 1 does. Lookup failure must not be read
    // as a terminal outcome.
    lookupFailuresRemaining = 3;
    mineFeeThreshold = BigInt(75_000);
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'verify lookup failure',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    expect(signs).toHaveLength(2);
    expectFixInvariants([BigInt(50_000), BigInt(75_000)]);
  });

  it('finding: lookup failure inside the post-resubmit recheck reports a confirmed original as failed', async () => {
    // Bump 1's broadcast throws (nonce already used: the original mined in
    // the gap). The recheck window is only 2 poll intervals; if status
    // lookups fail through that window, a confirmed original is reported
    // as rbf_resubmit_failed. Characterizes current behaviour: the caller
    // sees ok=false for a tx that actually landed — a duplicate-execution
    // hazard if the caller retries at a fresh nonce.
    statusHook = () => (resubmitError ? 'success' : 'pending');
    const call = addCall();
    const submit = async (fee: bigint): Promise<string> => {
      const out = await broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
      // Arm the failure for the bump: broadcast throws, and lookups fail
      // for the whole recheck window.
      resubmitError = new Error('nonce already used');
      lookupFailuresRemaining = 50;
      return out;
    };
    const res = await submitWithConfirmation(submit, BigInt(50_000), 'verify recheck lookup');
    expect(signs).toHaveLength(1); // bump never broadcast
    expect(deadlineOf(signs[0].args)).toBe(expectedDeadline(signs[0].atMs));
    // Current behaviour (the finding): confirmed original, reported failed.
    expect(res.ok).toBe(false);
    expect(res.status).toBe('rbf_resubmit_failed');
  });

  it('clock skew: chain time ahead of wall time eats the TTL; skew beyond TTL is born expired', async () => {
    // Deadline is stamped from wall clock; the router compares against
    // stacks-block-time. With skew = 60s the effective window is 60s and
    // the tx still mines; with skew = 150s > TTL every broadcast is born
    // expired even though the wall-clock invariant holds.
    skewMs = 60_000;
    mineFeeThreshold = BigInt(0);
    const callA = addCall();
    const okRes = await submitWithConfirmation(
      (fee) => broadcastLiquidity(callA, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify skew 60',
    );
    expect(okRes.ok).toBe(true);
    expect(deadlineOf(signs[0].args)).toBe(expectedDeadline(signs[0].atMs));
    expect(chainTxs[0].deadlineSec as number).toBeGreaterThan(chainTxs[0].broadcastChainSec);

    signs.length = 0;
    chainTxs.length = 0;
    skewMs = 150_000;
    const callB = addCall();
    const badRes = await submitWithConfirmation(
      (fee) => broadcastLiquidity(callB, { address: SIGNER, nonce: 8, fee }),
      BigInt(50_000),
      'verify skew 150',
    );
    expect(badRes.ok).toBe(false);
    expect(badRes.status).toBe('abort_by_response');
    // Wall-clock invariant still holds — the fix cannot see chain time.
    expect(deadlineOf(signs[0].args)).toBe(expectedDeadline(signs[0].atMs));
    expect(chainTxs[0].broadcastChainSec).toBeGreaterThan(chainTxs[0].deadlineSec as number);
  });

  it('cap exhaustion: bumps stop at the cap with timeout_max_fee and the fee never exceeds it', async () => {
    mineFeeThreshold = BigInt(10_000_000);
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(140_000), // next bump would be 210_000 -> clamped to the 150_000 cap
      'verify cap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(150_000) });
    expect(signs).toHaveLength(2);
    expectFixInvariants([BigInt(140_000), BigInt(150_000)]);
  });

  it('abort on a bump is terminal: no further bumps, exactly one outcome', async () => {
    // Original pending; bump 1 aborts on-chain (e.g. slippage guard). The
    // abort resolves the whole submission: bumps 2-3 must not fire.
    statusHook = (txid) => {
      if (chainTxs.length < 2) return 'pending';
      return txid === chainTxs[1].txid ? 'abort_by_response' : 'pending';
    };
    const call = withdrawCall(2);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 3, fee }),
      BigInt(50_000),
      'verify abort terminal',
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(res.txId).toBe(`0x${chainTxs[1].txid}`);
    expect(res.bumps).toBe(1);
    expect(signs).toHaveLength(2);
    expectFixInvariants([BigInt(50_000), BigInt(75_000)]);
  });
});
