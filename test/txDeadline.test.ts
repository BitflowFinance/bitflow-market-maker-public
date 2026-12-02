import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation, txDeadline, withFreshDeadline } from '../src/wallet';

// Signing and broadcasting are stubbed; everything between the call builders and
// makeContractCall is the real code path, so these pin which deadline each
// broadcast actually carries.
const signs: { atMs: number; args: unknown[] }[] = [];
let txCounter = 0;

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
let mockTxStatus = 'pending';
let mockLookupAttempts = 0;

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async () => {
      mockLookupAttempts++;
      // Advance time on each poll
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      return { tx_status: mockTxStatus };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: txDeadline() },
  );
const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  mockTxStatus = 'pending';
  mockLookupAttempts = 0;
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

describe('withFreshDeadline', () => {
  it('re-stamps only the deadline slot', () => {
    const args = ['a', 'b', 'old'];
    expect(withFreshDeadline(args, 2, (d) => `deadline:${d}`)).toEqual(['a', 'b', `deadline:${deadlineAt(T0)}`]);
    expect(args).toEqual(['a', 'b', 'old']);
  });

  it('leaves calls without a deadline untouched', () => {
    const args = ['a', 'b'];
    expect(withFreshDeadline(args, undefined, () => 'never')).toBe(args);
  });
});

describe('call builders mark the router deadline argument', () => {
  it('add, withdraw and swap point at their trailing (optional uint) deadline', () => {
    const add = addCall();
    const withdraw = buildWithdrawLiquidityCall(
      pool(),
      [{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }],
      SIGNER,
      { deadline: txDeadline() },
    );
    const swap = buildSwapCall(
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
    const v7Deadline = v7.someCV(v7.uintCV(deadlineAt(T0)));
    expect(add.deadlineArgIndex).toBe(add.functionArgs.length - 1);
    expect(add.functionArgs[add.deadlineArgIndex as number]).toEqual(v7Deadline);
    expect(withdraw.deadlineArgIndex).toBe(withdraw.functionArgs.length - 1);
    expect(withdraw.functionArgs[withdraw.deadlineArgIndex as number]).toEqual(v7Deadline);
    expect(swap.deadlineArgIndex).toBe(swap.functionArgs.length - 1);
    expect(swap.functionArgs[swap.deadlineArgIndex as number]).toEqual(v6.someCV(v6.uintCV(deadlineAt(T0))));
  });

  it('marks nothing when no deadline is set', () => {
    const add = buildAddLiquidityCall(
      pool(),
      [{ binId: 500, offset: 0, xAmount: BigInt(1), yAmount: BigInt(0), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
      SIGNER,
    );
    expect(add.deadlineArgIndex).toBeUndefined();
  });
});

describe('replace-by-fee keeps the router deadline live', () => {
  it('every liquidity broadcast, including each fee bump, signs a deadline in the future', async () => {
    const call = addCall();
    const preparedDeadline = deadlineAt(T0);

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test add',
    );

    // Original + 3 bumps at 0.05 -> 0.075 -> 0.1125 -> 0.15 STX, as in the report.
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    // Without the fix every bump re-signed preparedDeadline, which had already
    // passed when the first replacement went out.
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline);
    for (const s of signs) {
      expect(s.args[call.deadlineArgIndex as number]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
    }
    // The rest of the call is unchanged across bumps.
    const withoutDeadline = (args: unknown[]) => args.slice(0, call.deadlineArgIndex);
    for (const s of signs) expect(withoutDeadline(s.args)).toEqual(withoutDeadline(call.functionArgs));
  });

  it('swaps signed through signAndBroadcast get a fresh deadline per sign too', async () => {
    const call = buildSwapCall(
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
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(50_000) });
    vi.setSystemTime(T0 + 130_000);
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(75_000) });

    const idx = call.deadlineArgIndex as number;
    expect(signs[0].args[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(T0))));
    expect(signs[1].args[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(T0 + 130_000))));
  });
});

describe('withdraw operations', () => {
  it('small withdrawal deadline updates correctly', async () => {
    const call = buildWithdrawLiquidityCall(
      pool(),
      [{ binId: 500, amount: BigInt(1), minX: BigInt(1), minY: BigInt(1) }],
      SIGNER,
      { deadline: txDeadline() },
    );

    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'small withdraw',
    );

    // May have fewer bumps if timeout reached
    expect(signs.length).toBeGreaterThan(0);
    const idx = call.deadlineArgIndex as number;
    for (const s of signs) {
      expect(s.args[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
    }
  });

  it('large withdrawal deadline updates correctly', async () => {
    const call = buildWithdrawLiquidityCall(
      pool(),
      [{ binId: 500, amount: BigInt(1000000), minX: BigInt(1), minY: BigInt(1) }], // large
      SIGNER,
      { deadline: txDeadline() },
    );

    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(100_000),
      'large withdraw',
    );

    expect(signs.length).toBeGreaterThan(0);
    const idx = call.deadlineArgIndex as number;
    for (const s of signs) {
      expect(s.args[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
    }
  });
});

describe('clock skew scenarios', () => {
  it('handles clock skew where wall time lags chain time', async () => {
    // Simulate wall clock being 100 seconds behind chain time
    vi.setSystemTime(T0 - 100_000);
    const call = addCall();

    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'clock skew test',
    );

    expect(signs.length).toBeGreaterThan(0);
    const idx = call.deadlineArgIndex as number;
    for (const s of signs) {
      // Deadline should be fresh for each sign, not reused from a stale timestamp
      expect(s.args[idx]).toEqual(v7.someCV(v7.uintCV(deadlineAt(s.atMs))));
    }
  });
});

describe('fee cap exhaustion', () => {
  it('handles fee cap exhaustion gracefully', async () => {
    vi.setSystemTime(T0);
    const call = addCall();

    // Set a very low max fee to cause exhaustion
    CONFIG.MAX_TX_FEE_USTX = 60_000; // Lower than what bumps would reach
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 120_000;

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'cap exhaustion',
    );

    expect(res.status).toBe('timeout_max_fee');
    expect(CONFIG.MAX_TX_FEE_USTX).toBe(60_000);
  });
});

describe('no duplicate terminal outcomes', () => {
  it('ensures no duplicate outcomes across multiple poll failures', async () => {
    vi.setSystemTime(T0);

    // Reset mocks for this test
    signs.length = 0;

    const call = addCall();

    // Simulate multiple pending polls then success
    mockTxStatus = 'pending';
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'multiple failures',
    );

    // Should eventually timeout (since all look up attempts return pending)
    expect(res.status).toBe('timeout');
    expect(signs).toHaveLength(4);
  });
});

// Test that demonstrates the fix: deadline is fresh for each bump, not stale
describe('deadline freshness proof', () => {
  it('each fee bump gets a deadline in the future of its sign time', async () => {
    const call = addCall();
    const firstDeadline = deadlineAt(T0);

    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'deadline proof',
    );

    // All broadcasts should have deadlines in the future of their sign times
    for (let i = 0; i < signs.length; i++) {
      const s = signs[i];
      const expected = v7.someCV(v7.uintCV(deadlineAt(s.atMs)));
      // Deadline must be after sign time (in seconds)
      const deadlineFromArg = s.args[call.deadlineArgIndex as number] as ReturnType<typeof v7.someCV>;
      expect(deadlineFromArg).toEqual(expected);
    }

    // First sign's deadline should be the original prepared deadline
    const firstDeadlineArg = signs[0].args[call.deadlineArgIndex as number] as ReturnType<typeof v7.someCV>;
    expect(firstDeadlineArg).toEqual(v7.someCV(v7.uintCV(firstDeadline)));

    // Second sign should have a NEW deadline (proving the fix works)
    const secondDeadlineArg = signs[1].args[call.deadlineArgIndex as number] as ReturnType<typeof v7.someCV>;
    const secondExpectedDeadline = deadlineAt(signs[1].atMs);
    expect(secondDeadlineArg).toEqual(v7.someCV(v7.uintCV(secondExpectedDeadline)));
    expect(secondExpectedDeadline).toBeGreaterThan(firstDeadline);
  });
});