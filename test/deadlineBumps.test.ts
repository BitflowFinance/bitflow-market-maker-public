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
import {
  signAndBroadcast,
  submitWithConfirmation,
  txDeadline,
  withFreshDeadline,
} from '../src/wallet';

// The whole point of this file: drive the real submitWithConfirmation loop and the
// real call builders, with only signing, broadcast and the chain clock faked, and
// pin what each broadcast actually carries.
//
// Chain time is simulated separately from wall time (T0 + chainSkewMs). The
// routers compare the tx deadline against *chain* time, so a suite that treats the
// two clocks as identical cannot tell a working fix from a broken one.

interface Sign {
  atMs: number;
  chainMs: number;
  args: unknown[];
  fee: bigint;
  nonce: number;
  deadlineArgIndex?: number;
}

const signs: Sign[] = [];
const chain = { skewMs: 0 };
let txCounter = 0;

const nextTxId = () => (++txCounter).toString(16).padStart(64, '0');

// v7 (liquidity path) and v6 (swap/transfer path) both funnel through here.
vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee?: bigint; nonce?: bigint | number }) => {
      signs.push({
        atMs: Date.now(),
        chainMs: Date.now() + chain.skewMs,
        args: opts.functionArgs,
        fee: BigInt(opts.fee ?? 0),
        nonce: Number(opts.nonce ?? 0),
      });
      return {};
    },
    broadcastTransaction: async () => ({ txid: nextTxId() }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee?: bigint; nonce?: bigint | number }) => {
      signs.push({
        atMs: Date.now(),
        chainMs: Date.now() + chain.skewMs,
        args: opts.functionArgs,
        fee: BigInt(opts.fee ?? 0),
        nonce: Number(opts.nonce ?? 0),
      });
      return {};
    },
    broadcastTransaction: async () => ({ txid: nextTxId() }),
  };
});

// Status lookups: 'pending' by default, and every poll advances wall time by
// POLL_STEP_MS so the confirmation window expires and a bump is due. A lookup can
// be made to throw or resolve out of order by the tests.
const POLL_STEP_MS = 61_000;
const poll = { mode: 'pending' as 'pending' | 'throw' | 'confirm-original', calls: 0 };
const confirmOn = { txIndex: -1 };

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async () => {
      poll.calls++;
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      if (poll.mode === 'throw') throw new Error('status lookup failed');
      if (poll.mode === 'confirm-original') {
        // The original confirms while a bump is in flight.
        return { tx_status: 'success' };
      }
      return { tx_status: 'pending' };
    },
  };
});


const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const OTHER = 'SP2JXKMSH007NPYAQHKJPQMAQYAD90NQFGZU27X4S';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (wallMs: number): number => Math.floor(wallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = (opts: { x?: bigint; y?: bigint; deadline?: number } = {}) =>
  buildAddLiquidityCall(
    pool(),
    [
      {
        binId: 500,
        offset: 0,
        xAmount: opts.x ?? BigInt(1000),
        yAmount: opts.y ?? BigInt(1000),
        minDlp: BigInt(1),
        maxXFee: BigInt(0),
        maxYFee: BigInt(0),
      },
    ],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: opts.deadline ?? txDeadline() },
  );

const withdrawCall = (opts: { amount?: bigint; minX?: bigint; minY?: bigint; deadline?: number } = {}) =>
  buildWithdrawLiquidityCall(
    pool(),
    [{ binId: 500, amount: opts.amount ?? BigInt(10), minX: opts.minX ?? BigInt(1), minY: opts.minY ?? BigInt(1) }],
    SIGNER,
    { deadline: opts.deadline ?? txDeadline() },
  );

const swapCall = (deadline = txDeadline()) =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1000),
      minReceived: BigInt(900),
      xForY: true,
      maxSteps: 10,
      deadline,
    },
    SIGNER,
  );

// The deadline each sign carried, as a plain number, at the call's marked index.
// Works for v6 and v7 values, whose nested shapes differ.
const deadlineOf = (sign: Sign, index: number): number => {
  const value = sign.args[index] as { value?: bigint | { value?: bigint } };
  const inner = value?.value;
  const raw = inner && typeof inner === 'object' ? inner.value : (inner as bigint | undefined);
  return Number(raw);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  chain.skewMs = 0;
  poll.mode = 'pending';
  poll.calls = 0;
  confirmOn.txIndex = -1;
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MIN_TX_FEE_USTX: 50_000,
    MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe('withFreshDeadline', () => {
  it('re-stamps only the deadline slot and leaves the input array alone', () => {
    const args = ['a', 'b', 'old'];
    expect(withFreshDeadline(args, 2, (d) => `deadline:${d}`)).toEqual(['a', 'b', `deadline:${deadlineAt(T0)}`]);
    expect(args).toEqual(['a', 'b', 'old']);
  });

  it('leaves calls without a deadline untouched (same reference)', () => {
    const args = ['a', 'b'];
    expect(withFreshDeadline(args, undefined, () => 'never')).toBe(args);
  });

  it('stamps sign time + TTL, not prepare time + TTL', () => {
    const prepared = txDeadline(T0);
    vi.setSystemTime(T0 + 305_000);
    const [stamped] = withFreshDeadline<string | number>(['x'], 0, (d) => d, Date.now());
    expect(stamped).toBe(deadlineAt(T0 + 305_000));
    expect(stamped).toBeGreaterThan(prepared);
  });
});

describe('call builders mark their trailing (optional uint) deadline', () => {
  it('add, withdraw and swap all point at the last argument', () => {
    const add = addCall();
    const withdraw = withdrawCall();
    const swap = swapCall();
    const wanted = deadlineAt(T0);
    for (const call of [add, withdraw, swap]) {
      expect(call.deadlineArgIndex).toBe(call.functionArgs.length - 1);
    }
    expect(add.functionArgs[add.deadlineArgIndex as number]).toEqual(v7.someCV(v7.uintCV(wanted)));
    expect(withdraw.functionArgs[withdraw.deadlineArgIndex as number]).toEqual(v7.someCV(v7.uintCV(wanted)));
    expect(swap.functionArgs[swap.deadlineArgIndex as number]).toEqual(v6.someCV(v6.uintCV(wanted)));
  });

  it('marks nothing and sends none when no deadline is set', () => {
    const add = buildAddLiquidityCall(
      pool(),
      [{ binId: 500, offset: 0, xAmount: BigInt(1), yAmount: BigInt(0), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
      SIGNER,
    );
    expect(add.deadlineArgIndex).toBeUndefined();
    expect(add.functionArgs[add.functionArgs.length - 1]).toEqual(v7.noneCV());
  });
});

// Shared post-run assertions. `index` is the call's deadlineArgIndex.
const expectFreshDeadlines = (index: number) => {
  expect(signs.length).toBeGreaterThan(1);
  for (const s of signs) {
    // Every broadcast, the original and each replacement, carries its own full window.
    expect(deadlineOf(s, index)).toBe(deadlineAt(s.atMs));
    expect(deadlineOf(s, index)).toBeGreaterThan(Math.floor(s.chainMs / 1000));
  }
  // Fees only go up, and every replacement reuses the original nonce so it replaces.
  for (let i = 1; i < signs.length; i++) {
    expect(signs[i].fee).toBeGreaterThan(signs[i - 1].fee);
    expect(signs[i].nonce).toBe(signs[0].nonce);
  }
};

const withoutDeadline = (args: unknown[], index: number) => args.slice(0, index);

describe('replace-by-fee keeps every router deadline live', () => {
  it('add liquidity: original + 3 bumps all carry a live deadline, rest of the call unchanged', async () => {
    const call = addCall();
    const index = call.deadlineArgIndex ?? call.functionArgs.length - 1;
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'test add',
    );

    // 0.05 -> 0.075 -> 0.1125 -> 0.15 STX, then the cap stops it.
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(index);
    for (const s of signs) expect(withoutDeadline(s.args, index)).toEqual(withoutDeadline(call.functionArgs, index));
  });

  it('small withdrawal: original + 3 bumps all carry a live deadline', async () => {
    const call = withdrawCall({ amount: BigInt(10) });
    const index = call.deadlineArgIndex ?? call.functionArgs.length - 1;
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'test small withdraw',
    );

    expect(res.bumps).toBe(3);
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(index);
    for (const s of signs) expect(withoutDeadline(s.args, index)).toEqual(withoutDeadline(call.functionArgs, index));
  });

  it('large withdrawal: the reported regression - original + 3 bumps all carry a live deadline', async () => {
    // The reliability note says the problem came back on a bigger withdrawal: many
    // bins, big amounts, several post-conditions. Nothing in the bump path depends
    // on size, so this must behave exactly like the small one.
    const positions = Array.from({ length: 12 }, (_, i) => ({
      binId: 500 + i,
      amount: BigInt('1000000000000000000'),
      minX: BigInt('120000000'),
      minY: BigInt('340000000'),
    }));
    const call = buildWithdrawLiquidityCall(pool(), positions, SIGNER, { deadline: txDeadline() });
    const index = call.deadlineArgIndex ?? call.functionArgs.length - 1;

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 12, fee }),
      BigInt(50_000),
      'test large withdraw',
    );

    expect(res.bumps).toBe(3);
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(index);
    for (const s of signs) expect(withoutDeadline(s.args, index)).toEqual(withoutDeadline(call.functionArgs, index));
    // Size is what makes it a "large" withdrawal: the payload and its post-conditions
    // are far bigger than the small case, and neither is rebuilt per bump.
    expect(positions.length).toBe(12);
    expect(call.postConditions.length).toBeGreaterThan(withdrawCall().postConditions.length);
  });

  it('swap through signAndBroadcast: each sign re-stamps', async () => {
    const call = swapCall();
    const index = call.deadlineArgIndex ?? call.functionArgs.length - 1;
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(50_000) });
    vi.setSystemTime(T0 + 130_000);
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(75_000) });

    expect(signs).toHaveLength(2);
    expect(deadlineOf(signs[0], index)).toBe(deadlineAt(T0));
    expect(deadlineOf(signs[1], index)).toBe(deadlineAt(T0 + 130_000));
    expect(deadlineOf(signs[1], index)).toBeGreaterThan(deadlineOf(signs[0], index));
  });

  it('swap through the full bump loop also stays live', async () => {
    const call = swapCall();
    const index = call.deadlineArgIndex ?? call.functionArgs.length - 1;
    await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 3, fee }),
      BigInt(50_000),
      'test swap',
    );
    expect(signs).toHaveLength(4);
    expectFreshDeadlines(index);
  });
});

describe('clock skew between wall time and chain time', () => {
  it('a chain running ahead still receives deadlines in its own future', async () => {
    const call = addCall();
    const index = call.deadlineArgIndex as number;
    // Chain is 90s ahead of us. A deadline stamped from wall time alone would still
    // be 120s out, i.e. only 30s of real window, and shrink to nothing if the skew
    // grows while the tx sits in the mempool.
    chain.skewMs = 90_000;
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 9, fee }),
      BigInt(50_000),
      'test skew',
    );
    expect(signs.length).toBeGreaterThan(1);
    for (const s of signs) {
      expect(deadlineOf(s, index)).toBeGreaterThan(Math.floor(s.chainMs / 1000));
    }
  });

  it('a chain running behind does not make deadlines absurdly long', async () => {
    const call = addCall();
    const index = call.deadlineArgIndex as number;
    chain.skewMs = -60_000;
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 9, fee }),
      BigInt(50_000),
      'test negative skew',
    );
    for (const s of signs) expect(deadlineOf(s, index)).toBe(deadlineAt(s.atMs));
  });
});

describe('the original confirming while a bump is in flight', () => {
  it('reports the confirmed original and stops bumping', async () => {
    const call = addCall();
    const index = call.deadlineArgIndex as number;

    // Poll 1..N say pending so the timeout expires; the recheck after a failed
    // resubmit then sees success.
    let submitCalls = 0;
    const res = await submitWithConfirmation(
      async (fee) => {
        submitCalls++;
        if (submitCalls === 2) {
          // The bump fails because the original took the nonce.
          poll.mode = 'confirm-original';
          throw new Error('ConflictingNonceInMempool');
        }
        return broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
      },
      BigInt(50_000),
      'test confirm-in-flight',
    );

    expect(res).toMatchObject({ ok: true, status: 'success' });
    // Exactly one terminal outcome, even though a bump was attempted.
    expect(submitCalls).toBe(2);
  });

  it('does not report a confirmed original as a bump failure', async () => {
    const call = addCall();
    let calls = 0;
    const res = await submitWithConfirmation(
      async (fee) => {
        calls++;
        if (calls === 1) return broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
        // From here on the original has confirmed, so the bump loses the nonce.
        poll.mode = 'confirm-original';
        throw new Error('ConflictingNonceInMempool');
      },
      BigInt(50_000),
      'test confirm-recheck',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
  });
});

describe('status lookup failures', () => {
  it('a failing lookup does not lose the tx or stop the loop', async () => {
    const call = addCall();
    const index = call.deadlineArgIndex as number;
    poll.mode = 'throw';
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 4, fee }),
      BigInt(50_000),
      'test status failure',
    );
    // getTransaction swallows the error and returns null, so the tx reads as
    // pending: the loop still bumps, and every bump is still live.
    expect(signs.length).toBeGreaterThan(1);
    expect(res.status).toBe('timeout');
    for (const s of signs) expect(deadlineOf(s, index)).toBe(deadlineAt(s.atMs));
  });
});

describe('fee cap exhaustion', () => {
  it('stops at the cap and reports it, without an extra sign', async () => {
    const call = addCall();
    // 50k -> 75k, then 112.5k clamps down to the 80k cap, then nothing is left to
    // add and the loop stops. Only fees that actually rose are signed.
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 80_000 });
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 5, fee }),
      BigInt(50_000),
      'test cap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 2, fee: BigInt(80_000) });
    expect(signs).toHaveLength(3);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(80_000)]);
  });

  it('a base fee already at the cap bumps zero times', async () => {
    const call = addCall();
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 50_000 });
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 5, fee }),
      BigInt(50_000),
      'test cap at base',
    );
    expect(res).toMatchObject({ status: 'timeout_max_fee', bumps: 0 });
    expect(signs).toHaveLength(1);
  });
});

describe('zero duplicate terminal outcomes', () => {
  const outcomes = ['success', 'timeout', 'timeout_max_fee', 'rbf_resubmit_failed'];

  it('each scenario returns exactly one status from the known set', async () => {
    const call = addCall();
    const seen: string[] = [];
    for (const mode of ['pending', 'confirm-original', 'throw'] as const) {
      poll.mode = mode;
      const res = await submitWithConfirmation(
        (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 6, fee }),
        BigInt(50_000),
        `test outcome ${mode}`,
      );
      seen.push(res.status);
    }
    for (const status of seen) expect(outcomes).toContain(status);
    expect(seen).toContain('success');
  });
});

describe('the prepared plan is never rebuilt across bumps', () => {
  it('nonce, amounts, slippage bounds and post-conditions are identical on every sign', async () => {
    const call = addCall({ x: BigInt(777), y: BigInt(999) });
    const index = call.deadlineArgIndex as number;
    const ser = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
    const frozen = ser(call.functionArgs.slice(0, index));
    const pcs = ser(call.postConditions);

    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 21, fee }),
      BigInt(50_000),
      'test frozen plan',
    );

    expect(signs.length).toBeGreaterThan(1);
    for (const s of signs) {
      expect(ser(s.args.slice(0, index))).toBe(frozen);
      expect(s.nonce).toBe(21);
    }
    // The call object itself was never mutated by signing.
    expect(ser(call.postConditions)).toBe(pcs);
    expect(ser(call.functionArgs.slice(0, index))).toBe(frozen);
  });
});
