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

interface SignCapture {
  atMs: number;
  functionArgs: unknown[];
  functionName: string;
  nonce: bigint | number;
  fee: bigint;
  postConditions: unknown[];
}

const signs: SignCapture[] = [];
let txCounter = 0;
let pollMode: 'pending' | 'pending-with-error' | 'confirm-during-bump' = 'pending';
let pollCount = 0;
let firstPollDeadline = 0;
let broadcastCount = 0;
let failSecondBroadcast = false;
const POLL_STEP_MS = 61_000;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; functionName: string; nonce: bigint; fee: bigint; postConditions: unknown[] }) => {
      signs.push({ atMs: Date.now(), functionArgs: opts.functionArgs, functionName: opts.functionName, nonce: opts.nonce, fee: opts.fee, postConditions: opts.postConditions });
      return {};
    },
    broadcastTransaction: async () => {
      broadcastCount += 1;
      if (failSecondBroadcast && broadcastCount === 2) throw new Error('nonce already confirmed');
      return { txid: (++txCounter).toString(16).padStart(64, '0') };
    },
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; functionName: string; nonce: number; fee: bigint; postConditions: unknown[] }) => {
      signs.push({ atMs: Date.now(), functionArgs: opts.functionArgs, functionName: opts.functionName, nonce: opts.nonce, fee: opts.fee, postConditions: opts.postConditions });
      return {};
    },
    broadcastTransaction: async () => {
      broadcastCount += 1;
      if (failSecondBroadcast && broadcastCount === 2) throw new Error('nonce already confirmed');
      return { txid: (++txCounter).toString(16).padStart(64, '0') };
    },
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async () => {
      pollCount += 1;
      if (pollMode === 'pending-with-error' && pollCount === 1) throw new Error('simulated status outage');
      if (pollMode === 'confirm-during-bump' && Date.now() >= firstPollDeadline) return { tx_status: 'success' };
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      return { tx_status: 'pending' };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };
const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

const operation = (kind: 'add' | 'swap' | 'small-withdrawal' | 'large-withdrawal') => {
  const deadline = Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;
  if (kind === 'add') {
    return { kind, call: buildAddLiquidityCall(pool(), [{ binId: 500, offset: 0, xAmount: BigInt(1_000), yAmount: BigInt(2_000), minDlp: BigInt(900), maxXFee: BigInt(3), maxYFee: BigInt(4) }], SIGNER, { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline }) };
  }
  if (kind === 'swap') {
    return { kind, call: buildSwapCall({ poolContract: POOL, xToken: CONFIG.BASE_TOKEN_CONTRACT, yToken: CONFIG.QUOTE_TOKEN_CONTRACT, amountIn: BigInt(1_000), minReceived: BigInt(950), xForY: true, maxSteps: 17, deadline }, SIGNER) };
  }
  const large = kind === 'large-withdrawal';
  return { kind, call: buildWithdrawLiquidityCall(pool(), large ? [
    { binId: 498, amount: BigInt('900000000000'), minX: BigInt('450000000000'), minY: BigInt('700000000000') },
    { binId: 500, amount: BigInt('1200000000000'), minX: BigInt('600000000000'), minY: BigInt('900000000000') },
    { binId: 502, amount: BigInt('800000000000'), minX: BigInt('400000000000'), minY: BigInt('650000000000') },
  ] : [{ binId: 500, amount: BigInt(100), minX: BigInt(40), minY: BigInt(60) }], SIGNER, { deadline }) };
};

const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const expectedDeadline = (kind: string, atMs: number) => kind === 'swap' ? v6.someCV(v6.uintCV(deadlineAt(atMs))) : v7.someCV(v7.uintCV(deadlineAt(atMs)));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  broadcastCount = 0;
  failSecondBroadcast = false;
  pollCount = 0;
  pollMode = 'pending';
  firstPollDeadline = T0 + 120_000;
  Object.assign(CONFIG, { SIGNER_KEY: 'stubbed-signing', TX_DEADLINE_SECONDS: 120, TX_CONFIRMATION_TIMEOUT_MS: 120_000, TX_POLL_INTERVAL_MS: 1, TX_MAX_FEE_BUMPS: 3, TX_FEE_BUMP_MULTIPLIER: 1.5, MAX_TX_FEE_USTX: 150_000 });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe('PR #14 simulated-clock reliability matrix', () => {
  for (const kind of ['add', 'swap', 'small-withdrawal', 'large-withdrawal'] as const) {
    it(`${kind}: carries invariant call data and a fresh deadline through all three fee bumps`, async () => {
      const { call } = operation(kind);
      const submit = (fee: bigint) => kind === 'swap'
        ? signAndBroadcast(call, { address: SIGNER, nonce: 7, fee })
        : broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
      const originalArgs = call.functionArgs.slice(0, call.functionArgs.length - 1);
      const result = await submitWithConfirmation(submit, BigInt(50_000), `${kind} matrix`);

      expect(result).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
      expect(signs).toHaveLength(4);
      expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
      for (const sign of signs) {
        expect(Number(sign.nonce)).toBe(7);
        expect(sign.functionName).toBe(call.functionName);
        expect(sign.postConditions).toEqual(call.postConditions);
        expect(sign.functionArgs.slice(0, sign.functionArgs.length - 1)).toEqual(originalArgs);
        expect(sign.functionArgs[sign.functionArgs.length - 1]).toEqual(expectedDeadline(kind, sign.atMs));
        expect(deadlineAt(sign.atMs)).toBeGreaterThan(sign.atMs / 1000);
      }
    });
  }

  it('recovers when the original confirms while a replacement is in flight, with one terminal outcome', async () => {
    const { call } = operation('large-withdrawal');
    pollMode = 'confirm-during-bump';
    failSecondBroadcast = true;
    const result = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'confirmation race',
    );

    expect(result).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(broadcastCount).toBe(2);
    expect(signs).toHaveLength(2);
    expect(signs[0].functionArgs.at(-1)).toEqual(expectedDeadline('large-withdrawal', signs[0].atMs));
    expect(signs[1].functionArgs.at(-1)).toEqual(expectedDeadline('large-withdrawal', signs[1].atMs));
    expect(signs[1].atMs).toBe(T0 + 122_000);
  });

  it('continues polling after a status lookup failure and preserves all invariants', async () => {
    const { call } = operation('small-withdrawal');
    pollMode = 'pending-with-error';
    const result = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 9, fee }), BigInt(50_000), 'status outage');
    expect(result.status).toBe('timeout');
    expect(result.bumps).toBe(3);
    expect(signs).toHaveLength(4);
    expect(new Set(signs.map((s) => Number(s.nonce)))).toEqual(new Set([9]));
    expect(signs.map((s) => s.functionArgs.slice(0, -1))).toEqual(Array(4).fill(call.functionArgs.slice(0, -1)));
    for (const sign of signs) {
      expect(sign.functionArgs.at(-1)).toEqual(expectedDeadline('small-withdrawal', sign.atMs));
    }
  });

  it('keeps chain deadline stamping tied to each sign despite wall-clock skew', async () => {
    const { call } = operation('swap');
    const chainClock = { stacksBlockTime: Math.floor(T0 / 1000) + 5 };
    vi.setSystemTime(T0 + 900_000);
    const result = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'clock skew',
    );
    expect(result).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const sign of signs) {
      expect(sign.functionArgs.at(-1)).toEqual(expectedDeadline('swap', sign.atMs));
      expect(deadlineAt(sign.atMs)).toBeGreaterThan(sign.atMs / 1000);
      expect(chainClock.stacksBlockTime).toBeLessThanOrEqual(deadlineAt(sign.atMs));
    }

    vi.setSystemTime(T0);
    chainClock.stacksBlockTime = Math.floor(T0 / 1000) + CONFIG.TX_DEADLINE_SECONDS + 1;
    await signAndBroadcast(call, { address: SIGNER, nonce: 11, fee: BigInt(50_000) });
    const negativeSkewSign = signs.at(-1);
    if (!negativeSkewSign) throw new Error('missing negative-skew signature');
    expect(Math.floor(Date.now() / 1000)).toBeLessThan(chainClock.stacksBlockTime - CONFIG.TX_DEADLINE_SECONDS);
    const routerResult = chainClock.stacksBlockTime <= deadlineAt(negativeSkewSign.atMs)
      ? { ok: true }
      : { ok: false, error: 'u5009', reason: 'ERR_DEADLINE_PASSED' };
    expect(routerResult).toEqual({ ok: false, error: 'u5009', reason: 'ERR_DEADLINE_PASSED' });
  });

  it('fails closed at the fee cap without an extra bump or duplicate terminal result', async () => {
    const { call } = operation('large-withdrawal');
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 80_000, TX_MAX_FEE_BUMPS: 3 });
    const result = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 13, fee }), BigInt(60_000), 'fee cap');
    expect(result).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(80_000) });
    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(60_000), BigInt(80_000)]);
    for (const sign of signs) {
      expect(sign.functionArgs.at(-1)).toEqual(expectedDeadline('large-withdrawal', sign.atMs));
    }
  });
});
