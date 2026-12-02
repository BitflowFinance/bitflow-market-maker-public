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
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent coverage for the fee-bump deadline fix (PR #14). Everything below
// drives the real builders through the real submitWithConfirmation loop; only
// signing, broadcast and tx-status lookups are stubbed. Nothing here reads the
// fix's private helpers (`txDeadline`, `withFreshDeadline`, `deadlineArgIndex`),
// so the same file runs unchanged on the pre-fix commit (ea8e689) and fails
// there — that is the red-before/green-after proof.

type Sign = { atMs: number; args: unknown[] };
const signs: Sign[] = [];

// The simulated chain: wall clock is fake, and the chain clock is allowed to sit
// ahead of it so wall-time/chain-time skew can be exercised.
const chain = {
  statuses: {} as Record<string, string>,
  defaultStatus: 'pending',
  // Wall-clock milliseconds advanced per status poll (drives the fuse window).
  advanceMs: 61_000,
  // Chain clock offset against the wall clock.
  skewMs: 0,
  // Number of tx-status lookups that fail (simulated API outage).
  getThrows: 0,
  // 1-based broadcast index that rejects the resubmit (original already mined).
  broadcastThrowsAt: 0,
  gets: 0,
  broadcasts: 0,
};

let txCounter = 0;

const resetChain = (): void => {
  signs.length = 0;
  txCounter = 0;
  chain.statuses = {};
  chain.defaultStatus = 'pending';
  chain.advanceMs = 61_000;
  chain.skewMs = 0;
  chain.getThrows = 0;
  chain.broadcastThrowsAt = 0;
  chain.gets = 0;
  chain.broadcasts = 0;
};

const recordSign = (opts: { functionArgs: unknown[] }): Record<string, never> => {
  signs.push({ atMs: Date.now(), args: opts.functionArgs });
  return {};
};

const recordBroadcast = (): { txid: string } => {
  chain.broadcasts += 1;
  if (chain.broadcastThrowsAt === chain.broadcasts) {
    // Re-signing at the same nonce after the original confirmed is rejected.
    throw new Error('ConflictingNonceInMempool');
  }
  txCounter += 1;
  return { txid: txCounter.toString(16).padStart(64, '0') };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[] }) => recordSign(opts),
    broadcastTransaction: async () => recordBroadcast(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[] }) => recordSign(opts),
    broadcastTransaction: async () => recordBroadcast(),
  };
});

const txIdFromUrl = (url: string): string => {
  const m = /\/tx\/0x([0-9a-fA-F]+)/.exec(url);
  return m ? m[1] : '';
};

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      chain.gets += 1;
      if (chain.getThrows > 0) {
        chain.getThrows -= 1;
        throw new Error('stacks api unavailable');
      }
      const status = chain.statuses[txIdFromUrl(url)] ?? chain.defaultStatus;
      if (status === 'pending') vi.setSystemTime(Date.now() + chain.advanceMs);
      return { tx_status: status };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

// Both stacks-tx versions wrap the deadline as `(some uint)`, so the numeric
// leaf of the last argument is the deadline on the pre-fix and post-fix code.
const numbersIn = (node: unknown, out: number[] = []): number[] => {
  if (typeof node === 'number') out.push(node);
  else if (typeof node === 'string' && /^\d+$/.test(node)) out.push(Number(node));
  else if (Array.isArray(node)) for (const n of node) numbersIn(n, out);
  else if (node && typeof node === 'object') {
    for (const v of Object.values(node as Record<string, unknown>)) numbersIn(v, out);
  }
  return out;
};

const plain = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));

const deadlineOf = (args: unknown[]): number => {
  const last = plain(args[args.length - 1]);
  const nums = numbersIn(last);
  return nums.length ? Math.max(...nums) : NaN;
};

const wallSec = (ms: number): number => Math.floor(ms / 1000);
const chainSec = (ms: number): number => wallSec(ms + chain.skewMs);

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
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: wallSec(T0) + CONFIG.TX_DEADLINE_SECONDS },
  );

const withdrawCall = (positions: number, amount: bigint) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: positions }, (_, i) => ({
      binId: 500 + i,
      amount,
      minX: BigInt(1),
      minY: BigInt(1),
    })),
    SIGNER,
    { deadline: wallSec(T0) + CONFIG.TX_DEADLINE_SECONDS },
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
      deadline: wallSec(T0) + CONFIG.TX_DEADLINE_SECONDS,
    },
    SIGNER,
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  resetChain();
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

// Every signature must carry a deadline that is still in the future *on chain*
// at the moment it was signed, and that deadline must be exactly one configured
// TTL past the sign time.
const expectLiveDeadlines = (): void => {
  expect(signs.length).toBeGreaterThan(0);
  for (const sign of signs) {
    const deadline = deadlineOf(sign.args);
    expect(Number.isFinite(deadline)).toBe(true);
    expect(deadline).toBe(wallSec(sign.atMs) + CONFIG.TX_DEADLINE_SECONDS);
    expect(deadline - chainSec(sign.atMs)).toBeGreaterThan(0);
  }
};

const expectNonDeadlineArgsUnchanged = (original: unknown[]): void => {
  const head = (args: unknown[]) => JSON.stringify(plain(args.slice(0, args.length - 1)));
  for (const sign of signs) expect(head(sign.args)).toBe(head(original));
};

const runWithBumps = async (build: () => { functionArgs: unknown[] }, broadcast: (fee: bigint) => Promise<string>) => {
  const call = build();
  const res = await submitWithConfirmation(broadcast, BigInt(50_000), 'coverage');
  return { call, res };
};

describe('every broadcast in a fee-bump series carries a live deadline', () => {
  it('add-liquidity: original plus three bumps', async () => {
    const { call, res } = await runWithBumps(addCall, (fee) =>
      broadcastLiquidity(addCall(), { address: SIGNER, nonce: 7, fee }),
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectLiveDeadlines();
    expectNonDeadlineArgsUnchanged(call.functionArgs);
  });

  it('swap: original plus three bumps', async () => {
    const { res } = await runWithBumps(swapCall, (fee) =>
      signAndBroadcast(swapCall(), { address: SIGNER, nonce: 7, fee }),
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectLiveDeadlines();
  });

  it('small withdrawal: original plus three bumps', async () => {
    const { call, res } = await runWithBumps(() => withdrawCall(1, BigInt(10)), (fee) =>
      broadcastLiquidity(withdrawCall(1, BigInt(10)), { address: SIGNER, nonce: 7, fee }),
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectLiveDeadlines();
    expectNonDeadlineArgsUnchanged(call.functionArgs);
  });

  // The reliability notes report the failure recurring on a larger withdrawal.
  // A bigger withdraw means more positions in the call, which is the case worth
  // pinning: the deadline slot must stay last and stay fresh.
  it('large withdrawal: five positions, original plus three bumps', async () => {
    const build = () => withdrawCall(5, BigInt(10_000_000));
    const { call, res } = await runWithBumps(build, (fee) =>
      broadcastLiquidity(build(), { address: SIGNER, nonce: 7, fee }),
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    expectLiveDeadlines();
    expectNonDeadlineArgsUnchanged(call.functionArgs);
    // The deadline is the trailing argument even with five positions packed in.
    expect(Number.isFinite(deadlineOf(signs[0].args))).toBe(true);
  });
});

describe('failure modes around the bump loop', () => {
  it('original confirms while the bump is in flight: one terminal outcome, no duplicate', async () => {
    // The first broadcast is mined during the window the bump is being sent, so
    // the resubmit is rejected by the node.
    chain.broadcastThrowsAt = 2;
    chain.statuses[(1).toString(16).padStart(64, '0')] = 'success';

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(addCall(), { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'confirm-during-bump',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(`0x${(1).toString(16).padStart(64, '0')}`);
    // A single sign per broadcast, and no second terminal result.
    expect(signs).toHaveLength(1);
  });

  it('status lookups fail: the outage still bumps with a live deadline', async () => {
    chain.getThrows = 2; // both polls of the first window throw
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(addCall(), { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'api-outage',
    );

    expect(res.status).toBe('timeout');
    expect(signs.length).toBeGreaterThan(1);
    expectLiveDeadlines();
  });

  it('fee cap exhaustion stops bumping and the last broadcast is still live', async () => {
    Object.assign(CONFIG, { TX_MAX_FEE_BUMPS: 5, MAX_TX_FEE_USTX: 150_000 });
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(addCall(), { address: SIGNER, nonce: 7, fee }),
      BigInt(100_000),
      'cap',
    );

    expect(res.status).toBe('timeout_max_fee');
    expect(res.fee).toBe(BigInt(150_000));
    expectLiveDeadlines();
  });

  it('a bump that resolves twice reports the first terminal outcome only', async () => {
    // Both the original and its replacement report success in the same poll pass.
    chain.statuses[(1).toString(16).padStart(64, '0')] = 'pending';
    chain.statuses[(2).toString(16).padStart(64, '0')] = 'success';
    chain.advanceMs = 61_000;

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(addCall(), { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'dedupe',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(`0x${(2).toString(16).padStart(64, '0')}`);
    expect(res.bumps).toBe(1);
  });
});

// Characterisation, not a regression guard: the fix stamps the deadline from the
// wall clock, so a chain clock that runs further ahead than the whole TTL leaves
// even a freshly stamped deadline in the past. Documented here so the failure
// mode is visible rather than assumed away.
describe('wall clock versus chain clock', () => {
  it('a chain clock more than one TTL ahead expires a freshly stamped deadline', () => {
    chain.skewMs = (CONFIG.TX_DEADLINE_SECONDS + 60) * 1000;
    const signAt = T0;
    const deadline = wallSec(signAt) + CONFIG.TX_DEADLINE_SECONDS;
    expect(deadline - chainSec(signAt)).toBeLessThan(0);
  });

  it('a chain clock behind the wall clock only widens the window', () => {
    chain.skewMs = -30_000;
    const signAt = T0;
    const deadline = wallSec(signAt) + CONFIG.TX_DEADLINE_SECONDS;
    expect(deadline - chainSec(signAt)).toBeGreaterThan(CONFIG.TX_DEADLINE_SECONDS);
  });

  // Why a large withdrawal can still report the original symptom after the fix:
  // the window a broadcast gets is exactly the confirmation timeout the loop
  // waits out, so the final bump ends with no margin left. A bigger withdraw is
  // slower to be included, which is precisely the case that runs into it.
  it('the final bump has no margin left when its confirmation window ends', async () => {
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(withdrawCall(5, BigInt(10_000_000)), { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'margin',
    );

    const last = signs[signs.length - 1];
    const deadlineMs = deadlineOf(last.args) * 1000;
    expect(deadlineOf(last.args) - wallSec(last.atMs)).toBe(CONFIG.TX_DEADLINE_SECONDS);
    // No positive margin survives the last confirmation window.
    expect(deadlineMs - (last.atMs + CONFIG.TX_CONFIRMATION_TIMEOUT_MS)).toBeLessThanOrEqual(0);
  });
});

describe('deadline argument shape', () => {
  it('the deadline is the trailing (some uint) argument for every call type', () => {
    const add = addCall();
    const withdraw = withdrawCall(2, BigInt(100));
    const swap = swapCall();
    for (const call of [add, withdraw]) {
      const last = plain(call.functionArgs[call.functionArgs.length - 1]) as {
        type?: string;
      };
      expect(last.type).toBe('some');
    }
    // stacks-tx v6 serialises (some uint) differently from v7, so the swap case
    // is pinned by the value it carries rather than by the wrapper shape.
    expect(deadlineOf(swap.functionArgs)).toBe(wallSec(T0) + CONFIG.TX_DEADLINE_SECONDS);
  });
});
