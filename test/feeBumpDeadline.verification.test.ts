import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  broadcastLiquidity,
  poolRef,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Everything below the call builders is the real code path: the real
// submitWithConfirmation loop, the real broadcastLiquidity/signAndBroadcast
// functions, and the real deadline argument in each call. Only the signer,
// broadcast and status lookup are stubbed, so a signature's arguments are
// exactly what would have gone on chain.

// vi.mock factories are hoisted, so their shared signer/state must be hoisted
// too. `signs` is the exact argument list each signature would have used.
const h = vi.hoisted(() => {
  const signs: Array<{
    atMs: number;
    args: unknown[];
    postConditions: unknown[];
    fee: bigint;
    nonce: number;
  }> = [];
  let seq = 0;
  const nextTxId = (): string => {
    seq += 1;
    return seq.toString(16).padStart(64, '0');
  };
  const capture = async (opts: {
    functionArgs: unknown[];
    postConditions?: unknown[];
    fee: bigint | number | string;
    nonce: bigint | number;
  }): Promise<Record<string, never>> => {
    signs.push({
      atMs: Date.now(),
      args: opts.functionArgs,
      postConditions: opts.postConditions ?? [],
      fee: BigInt(opts.fee),
      nonce: Number(opts.nonce),
    });
    return {};
  };
  const reset = (): void => {
    signs.length = 0;
    seq = 0;
  };
  return { signs, nextTxId, capture, reset };
});

const signs = h.signs;
let pollStepMs = 10_000;
let failPolls = 0;
let statusAt: (id: string, nowMs: number) => string = () => 'pending';

const idOf = (n: number): string => n.toString(16).padStart(64, '0');

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: h.capture,
    broadcastTransaction: async () => ({ txid: h.nextTxId() }),
  };
});

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: h.capture,
    broadcastTransaction: async () => ({ txid: h.nextTxId() }),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      if (!String(url).includes('/extended/v1/tx/0x')) {
        throw new Error(`unexpected fetch ${url}`);
      }
      // A simulated chain clock: every status lookup advances it, so the
      // confirmation windows and signing times are deterministic.
      vi.setSystemTime(Date.now() + pollStepMs);
      if (failPolls > 0) {
        failPolls -= 1;
        throw new Error('status lookup failed');
      }
      const id = String(url).split('/').pop()!.replace(/^0x/, '');
      return { tx_status: statusAt(id, Date.now()) };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const BASE_FEE = BigInt(50_000);
const MAX_FEE = BigInt(150_000);
const saved = { ...CONFIG };

const deadlineAt = (signTimeMs: number): number =>
  Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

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

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 500 + i,
      amount: BigInt(10 + i),
      minX: BigInt(1),
      minY: BigInt(1),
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

const submitLiquidity = (
  call: ReturnType<typeof buildAddLiquidityCall>,
  baseFee = BASE_FEE,
) =>
  submitWithConfirmation(
    (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
    baseFee,
    'fee-bump audit',
  );

const submitSwap = (call: ReturnType<typeof buildSwapCall>, baseFee = BASE_FEE) =>
  submitWithConfirmation(
    (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
    baseFee,
    'fee-bump audit',
  );

// The deadline is the trailing (optional uint) argument on every router call.
// Assert by position, not by a fix-only property, so the same file also runs
// on ea8e689.
const expectFreshDeadlines = (makeDeadline: (d: number) => unknown): void => {
  for (const s of signs) {
    expect(s.args[s.args.length - 1]).toEqual(makeDeadline(deadlineAt(s.atMs)));
  }
};

// Everything except the deadline (amounts, slippage bounds, active-bin
// tolerance, post-conditions, nonce) must be byte-identical across broadcasts.
const expectStableCall = (): void => {
  const first = signs[0];
  for (const s of signs.slice(1)) {
    expect(s.args.slice(0, -1)).toEqual(first.args.slice(0, -1));
    expect(s.postConditions).toEqual(first.postConditions);
    expect(s.nonce).toBe(first.nonce);
  }
  expect(signs.every((s) => s.fee <= MAX_FEE)).toBe(true);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  h.reset();
  pollStepMs = 10_000;
  failPolls = 0;
  statusAt = () => 'pending';
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: 40,
    TX_CONFIRMATION_TIMEOUT_MS: 40_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: Number(MAX_FEE),
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe('fee-bump deadline verification', () => {
  it('re-stamps add-liquidity on the original and all three bumps', async () => {
    const res = await submitLiquidity(addCall());

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: MAX_FEE });
    expect(signs).toHaveLength(4);
    expect(signs.map((s) => s.fee)).toEqual([
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    expectFreshDeadlines((d) => v7.someCV(v7.uintCV(d)));
    expectStableCall();
  });

  it('re-stamps swap on the original and all three bumps', async () => {
    const res = await submitSwap(swapCall());

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: MAX_FEE });
    expect(signs).toHaveLength(4);
    expectFreshDeadlines((d) => v6.someCV(v6.uintCV(d)));
    expectStableCall();
  });

  it('re-stamps a small (2-bin) withdrawal on every bump', async () => {
    const call = withdrawCall(2);
    const res = await submitLiquidity(call);

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: MAX_FEE });
    expect(call.postConditions).toHaveLength(5); // 1 DLP + 2 inflows + 2 NFTs
    expect(signs).toHaveLength(4);
    expectFreshDeadlines((d) => v7.someCV(v7.uintCV(d)));
    expectStableCall();
  });

  it('re-stamps a large (31-bin) withdrawal on every bump', async () => {
    const call = withdrawCall(31);
    const res = await submitLiquidity(call);

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: MAX_FEE });
    expect(call.postConditions).toHaveLength(34); // 1 DLP + 2 inflows + 31 NFTs
    expect(signs).toHaveLength(4);
    expectFreshDeadlines((d) => v7.someCV(v7.uintCV(d)));
    expectStableCall();

    // The fix does re-stamp the larger withdrawal. What it does not change is
    // the boundary: the last bump's deadline is exactly the moment the final
    // confirmation window gives up, so an inclusion after this return is
    // already expired. This is why the symptom can still be seen on a large
    // withdrawal, which is the one that reaches bump 3.
    const lastDeadlineMs = deadlineAt(signs[signs.length - 1].atMs) * 1000;
    const returnedAtMs = Date.now();
    expect(lastDeadlineMs).toBeLessThanOrEqual(returnedAtMs);
    expect(returnedAtMs - lastDeadlineMs).toBeLessThanOrEqual(1_000);
  });

  it('returns the original once when it confirms while a bump is in flight', async () => {
    statusAt = (id, nowMs) =>
      id === idOf(1) && nowMs >= T0 + 45_000 ? 'success' : 'pending';

    const res = await submitLiquidity(addCall());

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: `0x${idOf(1)}` });
    expect(signs).toHaveLength(2);
    expectFreshDeadlines((d) => v7.someCV(v7.uintCV(d)));
    expectStableCall();
  });

  it('retries a failed status lookup and still settles once', async () => {
    failPolls = 4; // all four polls of the first 40s window fail
    statusAt = (id) => (id === idOf(2) ? 'success' : 'pending');

    const res = await submitLiquidity(addCall());

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: `0x${idOf(2)}` });
    expect(signs).toHaveLength(2);
    expectFreshDeadlines((d) => v7.someCV(v7.uintCV(d)));
  });

  it('keeps the wall-clock deadline fresh under 30s of host clock skew', async () => {
    const skewMs = 30_000;
    const res = await submitLiquidity(addCall());

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectFreshDeadlines((d) => v7.someCV(v7.uintCV(d)));
    for (const s of signs) {
      // Re-stamping uses Date.now(), so skew eats directly into the on-chain
      // margin. 40s TTL - 30s skew leaves only 10s for each broadcast.
      const marginSeconds = Math.round(
        (deadlineAt(s.atMs) * 1000 - (s.atMs + skewMs)) / 1000,
      );
      expect(marginSeconds).toBe(10);
    }
  });

  it('stops at the fee cap after one bump instead of re-signing the same fee', async () => {
    const res = await submitLiquidity(addCall(), BigInt(120_000));

    expect(res).toMatchObject({
      ok: false,
      status: 'timeout_max_fee',
      bumps: 1,
      fee: MAX_FEE,
    });
    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(120_000), MAX_FEE]);
    expectFreshDeadlines((d) => v7.someCV(v7.uintCV(d)));
  });

  it('emits one terminal outcome even if the original and a bump both look successful', async () => {
    statusAt = (id, nowMs) =>
      nowMs >= T0 + 45_000 && (id === idOf(1) || id === idOf(2)) ? 'success' : 'pending';

    const res = await submitLiquidity(addCall());

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: `0x${idOf(1)}` });
    expect(signs).toHaveLength(2);
    expectFreshDeadlines((d) => v7.someCV(v7.uintCV(d)));
  });
});
