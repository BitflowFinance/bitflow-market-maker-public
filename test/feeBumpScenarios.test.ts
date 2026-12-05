import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Scenario suite for the fee-bump deadline fix (PR #14). Runs against both
// ea8e689 (pre-fix, where the assertions must fail: bumps re-sign a frozen
// deadline) and the fixed tree (all green). Only APIs common to both commits
// are used: builders, submitWithConfirmation and signAndBroadcast.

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

// Each poll advances the fake clock one poll step. `statuses` (when set) hands
// out the next status per poll instead of always pending.
const POLL_STEP_MS = 61_000;
let statuses: string[] | null = null;
let failLookups = false;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async () => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      if (failLookups) throw new Error('node unreachable');
      if (statuses && statuses.length) return { tx_status: statuses.shift() };
      return { tx_status: 'pending' };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const smallWithdrawCall = () =>
  buildWithdrawLiquidityCall(
    pool(),
    [{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }],
    SIGNER,
    { deadline: deadlineAt(T0) },
  );

const largeWithdrawCall = () =>
  buildWithdrawLiquidityCall(
    pool(),
    [
      { binId: 500, amount: BigInt(400_000_000_000), minX: BigInt(39_000_000_000), minY: BigInt(39_000_000_000) },
      { binId: 501, amount: BigInt(600_000_000_000), minX: BigInt(58_000_000_000), minY: BigInt(58_000_000_000) },
    ],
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

// Runs a liquidity call through submitWithConfirmation with every poll pending,
// so the full original + TX_MAX_FEE_BUMPS replace-by-fee chain is exercised.
const runFullBumpChain = (call: ReturnType<typeof smallWithdrawCall>) =>
  submitWithConfirmation(
    (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
    BigInt(50_000),
    'scenario',
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  statuses = null;
  failLookups = false;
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

// Fresh-deadline assertions shared by every full-chain scenario: each sign
// carries deadline = its own sign time + TTL, and nothing but the deadline
// slot moved between broadcasts.
const expectFreshDeadlines = (call: { deadlineArgIndex?: number }, signedArgs: { atMs: number; args: unknown[] }[]) => {
  const idx = call.deadlineArgIndex;
  expect(idx).toBeDefined();
  for (const s of signedArgs) {
    const stamped = (s.args as unknown[])[idx as number];
    const expectCV = v7.someCV(v7.uintCV(deadlineAt(s.atMs)));
    expect(stamped).toEqual(expectCV);
  }
  const withoutDeadline = (args: unknown[]) => args.slice(0, idx);
  for (const s of signedArgs) expect(withoutDeadline(s.args)).toEqual(withoutDeadline(call.functionArgs as unknown[]));
};

describe('fee-bump scenarios (PR #14 verification)', () => {
  it('small withdrawal: every bump re-signs a live deadline, args frozen otherwise', async () => {
    const call = smallWithdrawCall();
    const res = await runFullBumpChain(call);
    expect(res.bumps).toBe(3);
    expect(signs).toHaveLength(4);
    expect(signs[1].atMs / 1000).toBeGreaterThan(deadlineAt(T0));
    expectFreshDeadlines(call, signs);
  });

  it('large withdrawal: same guarantee at full position size', async () => {
    const call = largeWithdrawCall();
    const res = await runFullBumpChain(call);
    expect(res.bumps).toBe(3);
    expect(signs).toHaveLength(4);
    expect(signs[1].atMs / 1000).toBeGreaterThan(deadlineAt(T0));
    expectFreshDeadlines(call, signs);
  });

  it('swap: submitWithConfirmation-style manual re-sign keeps the deadline live', async () => {
    const call = swapCall();
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(50_000) });
    vi.setSystemTime(T0 + 130_000);
    await signAndBroadcast(call, { address: SIGNER, nonce: 7, fee: BigInt(75_000) });
    const idx = call.deadlineArgIndex as number;
    expect(signs[0].args[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(T0))));
    expect(signs[1].args[idx]).toEqual(v6.someCV(v6.uintCV(deadlineAt(T0 + 130_000))));
    expect(signs[0].args.slice(0, idx)).toEqual(signs[1].args.slice(0, idx));
  });

  it('original confirming while a bump is in flight: resubmit failure re-checks and reports success once', async () => {
    const call = smallWithdrawCall();
    // First broadcast succeeds; the bump fails (nonce consumed by the
    // now-confirmed original); the re-check then sees the original as success.
    let submits = 0;
    statuses = ['pending', 'pending', 'success', 'success'];
    const res = await submitWithConfirmation(async () => {
      submits++;
      if (submits >= 2) throw new Error('nonce already used');
      return (++txCounter).toString(16).padStart(64, '0');
    }, BigInt(50_000), 'confirm-in-flight');
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).not.toBe('');
  });

  it('status lookup failures are survived, not terminal', async () => {
    const call = smallWithdrawCall();
    failLookups = true;
    const res = await runFullBumpChain(call);
    // Every poll threw, so the only terminal outcome is the timeout after the
    // bump budget is spent - exactly one terminal result, bumps=3.
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
  });

  it('clock skew: the stamped deadline tracks sign time, not the (stale) chain clock', async () => {
    const call = smallWithdrawCall();
    await runFullBumpChain(call);
    // Simulated chain time lags wall time by 5 minutes; deadlines are still
    // wall-clock sign time + TTL, i.e. always TTL into the future at signing.
    const chainLagMs = 300_000;
    for (const s of signs) {
      const chainNow = s.atMs - chainLagMs;
      const stamped = ((s.args as unknown[])[call.deadlineArgIndex as number] as { value: { value: bigint } });
      expect(Number(stamped.value.value)).toBe(deadlineAt(s.atMs));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(chainNow / 1000);
    }
  });

  it('fee cap exhaustion: no bump beyond MAX_TX_FEE_USTX, single broadcast', async () => {
    const call = smallWithdrawCall();
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 50_000 });
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'cap-exhausted',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', fee: BigInt(50_000), bumps: 0 });
    expect(signs).toHaveLength(1);
  });

  it('bumps never exceed the fee cap', async () => {
    const call = smallWithdrawCall();
    const res = await runFullBumpChain(call);
    expect(res.fee).toBe(BigInt(CONFIG.MAX_TX_FEE_USTX));
  });
});
