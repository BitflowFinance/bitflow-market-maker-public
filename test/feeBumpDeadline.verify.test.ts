// Independent verification of the PR #14 fee-bump deadline fix, written for the
// AIBTC bounty "Independently verify the kit's fee-bump deadline fix (PR #14)
// with a simulated clock". This suite is deliberately separate from
// test/txDeadline.test.ts (which shipped with PR #14): it drives the real
// submitWithConfirmation loop plus the real call builders and both broadcast
// paths (v7 liquidity, v6 swap) with only signing, broadcast and the tx-status
// endpoint stubbed, and it adds the cases PR #14's own test does not cover:
//
//   - swap and small/large withdrawals, not only add-liquidity
//   - the original tx confirming while a bump is in flight
//   - a resubmit that fails because the original confirmed in the gap
//   - tx-status lookup failures (node errors treated as "still pending")
//   - wall-clock vs chain-clock skew (the router compares the deadline to
//     stacks block time; the kit stamps wall time)
//   - fee-cap exhaustion (timeout_max_fee, zero further bumps)
//   - per-sign invariants: nonce, amounts, slippage bounds and post-conditions
//     are byte-identical across the original and every bump; only the fee and
//     the deadline may change
//
// Simulated chain: the mocked status endpoint advances the (fake) wall clock
// by POLL_STEP_MS per lookup, so each 120s confirmation window elapses after a
// few polls and submitWithConfirmation replaces the tx. The chain clock is the
// wall clock plus chain.skewSec; a broadcast is modelled as mined
// chain.mineDelaySec of chain time after it was signed, and the router accepts
// it iff its deadline is >= the chain time at mining.
//
// On the pre-fix code (ea8e689) every case that asserts a fresh deadline per
// signature fails: all broadcasts re-sign the prepare-time deadline, which has
// already passed when the first bump goes out. Run against ea8e689 to see red,
// against 49d5276 or later to see green. No network, no real signing keys, no
// broadcasts leave the process.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
// Simulated chain + captured signatures
// ---------------------------------------------------------------------------

interface SignRecord {
  atMs: number;
  functionName: string;
  args: unknown[];
  nonce: number;
  fee: bigint;
  postConditions: unknown[];
}

const signs: SignRecord[] = [];
const broadcasts: { txid: string; atMs: number }[] = [];

const chain = {
  // Wall-clock ms that pass per tx-status lookup (the poll loop's view of time).
  pollStepMs: 30_000,
  // Chain (stacks block) time = wall time + skewSec.
  skewSec: 0,
  // A broadcast is modelled as mined this much chain time after signing.
  mineDelaySec: 60,
  // Status script: given a txid, answer a tx_status or 'throw' for a node error.
  script: (_txid: string): string => 'pending',
  // 1-based broadcast attempts that fail (e.g. nonce already used on-chain).
  failBroadcasts: new Set<number>(),
  resubmitAttempted: false,
  lookups: 0,
};

const txidOf = (n: number): string => n.toString(16).padStart(64, '0');

const recordSign = (opts: {
  functionName: string;
  functionArgs: unknown[];
  nonce: unknown;
  fee: bigint;
  postConditions?: unknown[];
}): Record<string, never> => {
  signs.push({
    atMs: Date.now(),
    functionName: opts.functionName,
    args: opts.functionArgs,
    nonce: Number(opts.nonce),
    fee: opts.fee,
    postConditions: opts.postConditions ?? [],
  });
  return {};
};

const recordBroadcast = async (): Promise<{ txid: string }> => {
  const n = broadcasts.length + 1;
  if (chain.failBroadcasts.has(n)) {
    chain.resubmitAttempted = true;
    throw new Error('simulated broadcast failure: nonce already used');
  }
  const txid = txidOf(n);
  broadcasts.push({ txid, atMs: Date.now() });
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof recordSign>[0]) => recordSign(opts),
    broadcastTransaction: async () => recordBroadcast(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof recordSign>[0]) => recordSign(opts),
    broadcastTransaction: async () => recordBroadcast(),
  };
});

// The only network read on the confirmation path is the tx-status lookup.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      chain.lookups++;
      vi.setSystemTime(Date.now() + chain.pollStepMs);
      const txid = url.slice(-64);
      const status = chain.script(txid);
      if (status === 'throw') throw new Error('simulated node lookup failure');
      return { tx_status: status };
    },
  };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 7;
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const TTL = 120;
const BASE_FEE = BigInt(50_000);
const FEE_LADDER = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)];

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (ms: number): number => Math.floor(ms / 1000) + TTL;
// What prepare-time code stamped at T0; every pre-fix bump re-signs this value.
const preparedDeadline = (): number => deadlineAt(T0);

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [
      {
        binId: 500,
        offset: 0,
        xAmount: BigInt(1_000_000),
        yAmount: BigInt(2_000_000),
        minDlp: BigInt(999),
        maxXFee: BigInt(10),
        maxYFee: BigInt(10),
      },
    ],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
  );

const swapCall = () =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1_000_000),
      minReceived: BigInt(900_000),
      xForY: true,
      maxSteps: 10,
      deadline: preparedDeadline(),
    },
    SIGNER,
  );

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 480 + i,
      amount: BigInt(5_000_000_000),
      minX: BigInt(4_000_000),
      minY: BigInt(8_000_000),
    })),
    SIGNER,
    { deadline: preparedDeadline() },
  );

// The deadline is the trailing (optional uint) argument on every router call.
const deadlineIndex = (s: SignRecord): number => s.args.length - 1;
const deadlineOf = (s: SignRecord): number => {
  const arg = s.args[deadlineIndex(s)] as { value?: { value?: bigint | number } };
  return Number(arg?.value?.value);
};

// Invariants every bump must satisfy, whatever the scenario: a fresh deadline
// stamped at its own sign time, and nothing but the fee and the deadline
// changed relative to the original signature.
const expectBumpInvariants = (expectedFees: bigint[]): void => {
  expect(signs.length).toBe(expectedFees.length);
  const first = signs[0];
  signs.forEach((s, i) => {
    expect(s.fee).toBe(expectedFees[i]);
    expect(s.nonce).toBe(NONCE);
    expect(deadlineOf(s)).toBe(deadlineAt(s.atMs));
    expect(deadlineOf(s)).toBeGreaterThan(Math.floor(s.atMs / 1000));
    expect(s.args.slice(0, deadlineIndex(s))).toEqual(first.args.slice(0, deadlineIndex(first)));
    expect(s.postConditions).toEqual(first.postConditions);
  });
};

// Would the router accept this broadcast? It is mined mineDelaySec of chain
// time after signing; ERR_DEADLINE_PASSED (u5009) once block time passes the
// deadline.
const routerAccepts = (s: SignRecord): boolean =>
  deadlineOf(s) >= Math.floor(s.atMs / 1000) + chain.skewSec + chain.mineDelaySec;

const driveLiquidity = (call: ReturnType<typeof addCall>) =>
  submitWithConfirmation(
    (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
    BASE_FEE,
    'verify liquidity',
  );

const driveSwap = (call: ReturnType<typeof swapCall>) =>
  submitWithConfirmation(
    (fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }),
    BASE_FEE,
    'verify swap',
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  broadcasts.length = 0;
  chain.pollStepMs = 30_000;
  chain.skewSec = 0;
  chain.mineDelaySec = 60;
  chain.script = () => 'pending';
  chain.failBroadcasts = new Set();
  chain.resubmitAttempted = false;
  chain.lookups = 0;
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

// ---------------------------------------------------------------------------
// The four router paths through the full bump ladder
// ---------------------------------------------------------------------------

describe('every path re-stamps the deadline on every signature', () => {
  it('add-liquidity: original + 3 bumps each carry deadline = own sign time + TTL', async () => {
    const res = await driveLiquidity(addCall());
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectBumpInvariants(FEE_LADDER);
    // The first bump signs once the prepare-time deadline has passed; on the
    // pre-fix code it (and every later bump) re-signs that expired value.
    expect(signs[1].atMs / 1000).toBeGreaterThanOrEqual(preparedDeadline());
    expect(deadlineOf(signs[1])).toBeGreaterThan(preparedDeadline());
    for (const s of signs) expect(routerAccepts(s)).toBe(true);
  });

  it('swap: original + 3 bumps each carry deadline = own sign time + TTL', async () => {
    const res = await driveSwap(swapCall());
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectBumpInvariants(FEE_LADDER);
    expect(signs[1].atMs / 1000).toBeGreaterThanOrEqual(preparedDeadline());
    expect(deadlineOf(signs[1])).toBeGreaterThan(preparedDeadline());
    for (const s of signs) expect(routerAccepts(s)).toBe(true);
  });

  it('small withdrawal (1 bin): original + 3 bumps stay inside their own window', async () => {
    const res = await driveLiquidity(withdrawCall(1));
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectBumpInvariants(FEE_LADDER);
    for (const s of signs) expect(routerAccepts(s)).toBe(true);
  });

  it('large withdrawal (24 bins): identical deadline behaviour to the small one', async () => {
    const res = await driveLiquidity(withdrawCall(24));
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectBumpInvariants(FEE_LADDER);
    for (const s of signs) expect(routerAccepts(s)).toBe(true);
    // The positions list (all 24 bins, amounts and min-outs) is byte-identical
    // across the original and every bump; size changes nothing but the payload.
    const first = signs[0];
    for (const s of signs) {
      expect(s.args[0]).toEqual(first.args[0]);
      expect(s.postConditions).toEqual(first.postConditions);
    }
  });
});

// ---------------------------------------------------------------------------
// Confirmation races: exactly one terminal outcome, never a duplicate
// ---------------------------------------------------------------------------

describe('confirmation races resolve exactly once', () => {
  it('original confirms while a bump is in flight: the original wins, no more bumps', async () => {
    const firstTxid = txidOf(1);
    chain.script = (txid) => (txid === firstTxid && broadcasts.length >= 2 ? 'success' : 'pending');
    const res = await driveLiquidity(addCall());
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${firstTxid}`, bumps: 1 });
    // One terminal outcome and the loop stopped: exactly the original and the
    // one bump were ever broadcast.
    expect(signs).toHaveLength(2);
    expect(broadcasts).toHaveLength(2);
    expectBumpInvariants(FEE_LADDER.slice(0, 2));
  });

  it('resubmit fails because the original confirmed in the gap: re-check finds it', async () => {
    const firstTxid = txidOf(1);
    chain.failBroadcasts = new Set([2]);
    chain.script = (txid) =>
      txid === firstTxid && chain.resubmitAttempted ? 'success' : 'pending';
    const res = await driveLiquidity(addCall());
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${firstTxid}` });
    // The resubmit was signed (with its own fresh deadline) but its broadcast
    // failed, so only the original ever reached the network.
    expect(signs).toHaveLength(2);
    expect(broadcasts).toHaveLength(1);
    expectBumpInvariants(FEE_LADDER.slice(0, 2));
  });

  it('status lookup failures are treated as pending, then the bump confirms', async () => {
    let failuresLeft = 3;
    chain.script = (txid) => {
      if (failuresLeft > 0) {
        failuresLeft--;
        return 'throw';
      }
      return txid === txidOf(2) ? 'success' : 'pending';
    };
    const res = await driveSwap(swapCall());
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${txidOf(2)}`, bumps: 1 });
    expect(signs).toHaveLength(2);
    expectBumpInvariants(FEE_LADDER.slice(0, 2));
  });
});

// ---------------------------------------------------------------------------
// Clock skew: the kit stamps wall time, the router reads block time
// ---------------------------------------------------------------------------

describe('wall-clock vs chain-clock skew', () => {
  it('chain 30s ahead of wall: every bump is still inside its window', async () => {
    chain.skewSec = 30;
    const res = await driveLiquidity(withdrawCall(24));
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectBumpInvariants(FEE_LADDER);
    for (const s of signs) expect(routerAccepts(s)).toBe(true);
  });

  it('characterizes the residual risk: skew beyond the TTL defeats any wall-clock stamp', async () => {
    chain.skewSec = TTL + 30;
    const res = await driveLiquidity(addCall());
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    // The fix still stamps deadline = sign time + TTL correctly...
    expectBumpInvariants(FEE_LADDER);
    // ...but with block time more than a TTL ahead of the local wall clock,
    // even a freshly stamped deadline is already passed when the tx is mined.
    // PR #14 does not (and cannot, from wall time alone) cover this; it needs
    // the TTL to exceed the worst expected skew plus the mempool wait.
    for (const s of signs) expect(routerAccepts(s)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Fee-cap exhaustion: bumps stop at the cap instead of looping or overspending
// ---------------------------------------------------------------------------

describe('fee-cap exhaustion', () => {
  it('one bump reaches the cap; the next would exceed it, so the loop stops', async () => {
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 150_000 });
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(addCall(), { address: SIGNER, nonce: NONCE, fee }),
      BigInt(100_000),
      'verify cap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(150_000) });
    expect(signs).toHaveLength(2);
    expectBumpInvariants([BigInt(100_000), BigInt(150_000)]);
    for (const s of signs) expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
  });

  it('base fee already at the cap: no bump is attempted at all', async () => {
    const call = addCall();
    // 45s pass between prepare and the first broadcast (preflight, fee
    // estimation, queueing). The fix re-stamps even the first signature, so
    // its deadline is sign time + TTL, not the stale prepare-time value.
    vi.setSystemTime(T0 + 45_000);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BigInt(150_000),
      'verify cap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(150_000) });
    expect(signs).toHaveLength(1);
    expectBumpInvariants([BigInt(150_000)]);
  });
});
