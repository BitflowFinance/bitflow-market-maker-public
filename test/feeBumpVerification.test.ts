// Independent verification of the PR #14 fee-bump deadline fix.
//
// These tests drive the real submitWithConfirmation loop with only signing,
// broadcast and chain reads stubbed, and assert what each broadcast actually
// carries. They import only APIs that exist on both the old code (ea8e689)
// and the fixed code, so the same file runs red on the old code and green on
// the fix. Expected deadlines are computed locally from sign time plus the
// configured TTL; nothing here trusts the code under test to report its own
// deadline.
//
// Cases covered (bounty spec): add-liquidity, swap, small withdrawal, large
// withdrawal (builder level and the real prepareWithdrawLiquidity path),
// original confirming while a bump is in flight, status lookup failure,
// clock skew between wall time and chain time, fee-cap exhaustion, and zero
// duplicate terminal outcomes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
  prepareWithdrawLiquidity,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// One record per signed broadcast, from either signing library.
const signs: {
  lib: 'v6' | 'v7';
  atMs: number;
  functionName: string;
  args: unknown[];
  nonce: number;
  fee: bigint;
  postConditions: unknown[];
  postConditionMode: unknown;
}[] = [];
let txCounter = 0;
let statusCalls = 0;
// Decides what the next chain status lookup returns. Tests replace this to
// script pending / success / lookup-failure sequences. Default: always pending.
let statusPlan: (callIndex: number, txid: string) => 'pending' | 'success' | 'throw' = () =>
  'pending';

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionName: string;
      functionArgs: unknown[];
      nonce: number;
      fee: bigint;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => {
      signs.push({
        lib: 'v7',
        atMs: Date.now(),
        functionName: opts.functionName,
        args: opts.functionArgs,
        nonce: opts.nonce,
        fee: opts.fee,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>(
    '@stacks/transactions',
  );
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionName: string;
      functionArgs: unknown[];
      nonce: number;
      fee: bigint;
      postConditions: unknown[];
      postConditionMode: unknown;
    }) => {
      signs.push({
        lib: 'v6',
        atMs: Date.now(),
        functionName: opts.functionName,
        args: opts.functionArgs,
        nonce: opts.nonce,
        fee: opts.fee,
        postConditions: opts.postConditions,
        postConditionMode: opts.postConditionMode,
      });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

// Every status lookup moves the simulated chain clock forward, so the
// confirmation window runs out and submitWithConfirmation replaces the tx.
const POLL_STEP_MS = 61_000;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      statusCalls += 1;
      const match = url.match(/0x([0-9a-f]{64})$/);
      const txid = match ? match[1] : url;
      const verdict = statusPlan(statusCalls, txid);
      if (verdict === 'throw') throw new Error('status lookup failed');
      return { tx_status: verdict };
    },
  };
});

// Canned BFF reads for the real prepareWithdrawLiquidity path: five bins, a
// large 100 percent withdrawal.
vi.mock('../src/bitflow', async () => {
  const actual = await vi.importActual<typeof import('../src/bitflow')>('../src/bitflow');
  return {
    ...actual,
    fetchQuotesPool: async () => ({
      pool_id: POOL,
      token_x: CONFIG.BASE_TOKEN_CONTRACT,
      token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
      bin_step: 10,
      active_bin: 500,
      pool_status: 'active',
      x_protocol_fee: 0,
      x_provider_fee: 0,
      x_variable_fee: 0,
      y_protocol_fee: 0,
      y_provider_fee: 0,
      y_variable_fee: 0,
      pool_token: POOL,
      core_address: 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD',
    }),
    fetchUserBins: async () =>
      [498, 499, 500, 501, 502].map((bin_id) => ({ bin_id, userShares: '1000000' })),
    fetchPoolBins: async () => ({
      bins: [498, 499, 500, 501, 502].map((bin_id) => ({
        bin_id,
        liquidity: '2000000',
        reserve_x: '5000000000',
        reserve_y: '3000000000',
        price: '1',
      })),
    }),
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

// The deadline a signature stamped at signMs must carry: sign time + TTL.
const deadlineAt = (signMs: number): number =>
  Math.floor(signMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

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
    {
      activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
      deadline: deadlineAt(T0),
    },
  );

const smallWithdrawCall = () =>
  buildWithdrawLiquidityCall(
    pool(),
    [{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }],
    SIGNER,
    { deadline: deadlineAt(T0) },
  );

// A large withdrawal: five bins, one billion micro-units per side per bin.
const largeWithdrawCall = () =>
  buildWithdrawLiquidityCall(
    pool(),
    [498, 499, 500, 501, 502].map((binId) => ({
      binId,
      amount: BigInt('1000000000'),
      minX: BigInt('2475000000'),
      minY: BigInt('1485000000'),
    })),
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

// The deadline slot is the trailing (optional uint) argument in all three
// builders. Asserting against the constructed value pins the exact number.
const expectDeadline = (
  args: unknown[],
  idx: number,
  atMs: number,
  lib: 'v6' | 'v7',
): void => {
  const want =
    lib === 'v7' ? v7.someCV(v7.uintCV(deadlineAt(atMs))) : v6.someCV(v6.uintCV(deadlineAt(atMs)));
  expect(args[idx]).toEqual(want);
  expect(deadlineAt(atMs)).toBeGreaterThan(atMs / 1000);
};

// Every recorded sign of one call: fresh deadline, same nonce, same fee
// ladder, and identical arguments, post-conditions and mode apart from the
// deadline slot itself.
const expectRbfRun = (
  callArgs: unknown[],
  callPcs: unknown[],
  deadlineIdx: number,
  lib: 'v6' | 'v7',
  label: string,
): void => {
  const mine = signs.filter((s) => s.lib === lib);
  expect(mine).toHaveLength(4);
  expect(mine.map((s) => s.fee)).toEqual([
    BigInt(50_000),
    BigInt(75_000),
    BigInt(112_500),
    BigInt(150_000),
  ]);
  for (const s of mine) {
    // v7 signs with a BigInt nonce, v6 with a number; both must stay fixed.
    expect(s.nonce).toBe(lib === 'v7' ? BigInt(7) : 7);
    expectDeadline(s.args, deadlineIdx, s.atMs, lib);
    expect(s.args.slice(0, deadlineIdx)).toEqual(callArgs.slice(0, deadlineIdx));
    expect(s.postConditions).toEqual(callPcs);
  }
  void label;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  statusCalls = 0;
  statusPlan = () => 'pending';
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

describe('fee-bump deadline, add-liquidity', () => {
  it('original plus three bumps each sign deadline = sign time + TTL, nothing else moves', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectRbfRun(call.functionArgs, call.postConditions, call.functionArgs.length - 1, 'v7', 'add');
  });
});

describe('fee-bump deadline, swap', () => {
  it('swaps through signAndBroadcast get a fresh deadline per sign too', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectRbfRun(call.functionArgs, call.postConditions, call.functionArgs.length - 1, 'v6', 'swap');
  });
});

describe('fee-bump deadline, withdrawals', () => {
  it('a small withdrawal keeps a fresh deadline on every bump', async () => {
    const call = smallWithdrawCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test small withdraw',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectRbfRun(call.functionArgs, call.postConditions, call.functionArgs.length - 1, 'v7', 'small');
  });

  it('a large withdrawal keeps a fresh deadline on every bump', async () => {
    const call = largeWithdrawCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test large withdraw',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectRbfRun(call.functionArgs, call.postConditions, call.functionArgs.length - 1, 'v7', 'large');
    // The deadline is re-stamped, but the prepare-time min-out bounds are
    // not: a large withdrawal still executes against the minX/minY fixed at
    // prepare time, so a price move during the bump window can abort it on
    // min-out even though the deadline is fresh. Pin that fact here.
    const idx = call.functionArgs.length - 1;
    for (const s of signs.filter((x) => x.lib === 'v7')) {
      expect(s.args[3]).toEqual(call.functionArgs[3]);
      expect(s.args[4]).toEqual(call.functionArgs[4]);
      void idx;
    }
  });

  it('a large withdrawal through the real prepare path carries a live deadline', async () => {
    const prepared = await prepareWithdrawLiquidity({
      poolId: POOL,
      signer: SIGNER,
      percentage: 100,
    });
    const call = prepared.call;
    expect(call.functionArgs.length).toBe(6);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test prepared large withdraw',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectRbfRun(call.functionArgs, call.postConditions, call.functionArgs.length - 1, 'v7', 'prepared');
  });
});

describe('builders record the deadline slot', () => {
  it('add, withdraw and swap point at their trailing (optional uint) deadline', () => {
    const add = addCall();
    const withdraw = smallWithdrawCall();
    const swap = swapCall();
    expect(add.deadlineArgIndex).toBe(add.functionArgs.length - 1);
    expect(withdraw.deadlineArgIndex).toBe(withdraw.functionArgs.length - 1);
    expect(swap.deadlineArgIndex).toBe(swap.functionArgs.length - 1);
  });

  it('marks nothing when no deadline is set', () => {
    const add = buildAddLiquidityCall(
      pool(),
      [
        {
          binId: 500,
          offset: 0,
          xAmount: BigInt(1),
          yAmount: BigInt(0),
          minDlp: BigInt(1),
          maxXFee: BigInt(0),
          maxYFee: BigInt(0),
        },
      ],
      SIGNER,
    );
    expect(add.deadlineArgIndex).toBeUndefined();
  });
});

describe('one terminal outcome only', () => {
  it('the original confirming while a bump is in flight wins once, with no third broadcast', async () => {
    // Polls 1-2 stay pending (first window runs out), bump 1 goes out, then
    // the first poll of the second window sees the original confirmed.
    statusPlan = (callIndex) => (callIndex >= 3 ? 'success' : 'pending');
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test original wins',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    expect(res.txId).toBe('0x0000000000000000000000000000000000000000000000000000000000000001');
    expect(signs.filter((s) => s.lib === 'v7')).toHaveLength(2);
  });

  it('a bump confirming resolves once, on the bump txid', async () => {
    // Polls 1-2 pending, bump 1 goes out, then the bump itself confirms.
    statusPlan = (callIndex) => (callIndex >= 4 ? 'success' : 'pending');
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test bump wins',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    expect(res.txId).toBe('0x0000000000000000000000000000000000000000000000000000000000000002');
    expect(signs.filter((s) => s.lib === 'v7')).toHaveLength(2);
  });

  it('a status lookup failure is absorbed and the run still resolves once', async () => {
    // First lookup throws (getTransaction swallows it as "no status yet"),
    // second stays pending, then the original confirms in the bump window.
    statusPlan = (callIndex) => {
      if (callIndex === 1) return 'throw';
      return callIndex >= 3 ? 'success' : 'pending';
    };
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test lookup failure',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    expect(signs.filter((s) => s.lib === 'v7')).toHaveLength(2);
  });
});

describe('fee-cap exhaustion', () => {
  it('stops at the cap with timeout_max_fee and never signs above it', async () => {
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 60_000 });
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test cap',
    );
    // 50_000 -> 60_000 (capped from 75_000); next bump would stay at the cap.
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(60_000) });
    const mine = signs.filter((s) => s.lib === 'v7');
    expect(mine).toHaveLength(2);
    expect(mine.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(60_000)]);
    for (const s of mine) {
      expect(s.fee).toBeLessThanOrEqual(BigInt(60_000));
      expectDeadline(s.args, call.functionArgs.length - 1, s.atMs, 'v7');
    }
  });
});

describe('calls without a deadline', () => {
  it('pass through unchanged on every bump', async () => {
    const call = buildAddLiquidityCall(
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
    );
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test no deadline',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    const mine = signs.filter((s) => s.lib === 'v7');
    expect(mine).toHaveLength(4);
    for (const s of mine) {
      expect(s.args).toEqual(call.functionArgs);
      expect(s.args[s.args.length - 1]).toEqual(v7.noneCV());
    }
  });
});

// Reads the number out of a someCV(uintCV(n)) Clarity value, in either
// library's shape (v7: { type: 'some', value: { value: bigint } },
// v6: { type: 10, value: { value: bigint } }).
const readDeadline = (arg: unknown): number => {
  const some = arg as { value?: { value?: unknown } };
  const raw = some.value?.value;
  if (typeof raw === 'bigint') return Number(raw);
  if (typeof raw === 'number') return raw;
  throw new Error('cannot read deadline from Clarity value');
};

describe('clock skew between wall time and chain time', () => {
  it('a 30s chain lead still leaves every fresh deadline in the future', async () => {
    const call = swapCall();
    await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test skew 30s',
    );
    const mine = signs.filter((s) => s.lib === 'v6');
    expect(mine).toHaveLength(4);
    const idx = call.functionArgs.length - 1;
    for (const s of mine) {
      // The deadline actually signed, not the one we hope for.
      expectDeadline(s.args, idx, s.atMs, 'v6');
      const chainNowS = s.atMs / 1000 + 30;
      expect(readDeadline(s.args[idx])).toBeGreaterThan(chainNowS);
    }
  });

  it('a 180s chain lead already expires a freshly stamped deadline (known gap)', async () => {
    // The fix stamps wall-clock time; it never reads chain time. When the
    // chain runs more than one TTL ahead of the wall clock, even a deadline
    // stamped at sign time is already past in chain time, so the tx would
    // still be rejected with ERR_DEADLINE_PASSED. This test pins that gap
    // as a documented limitation, not a regression.
    const call = swapCall();
    await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test skew 180s',
    );
    const mine = signs.filter((s) => s.lib === 'v6');
    expect(mine).toHaveLength(4);
    const idx = call.functionArgs.length - 1;
    for (const s of mine) {
      expectDeadline(s.args, idx, s.atMs, 'v6');
      const chainNowS = s.atMs / 1000 + 180;
      expect(readDeadline(s.args[idx])).toBeLessThanOrEqual(chainNowS);
    }
  });
});
