import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, poolRef } from '../src/liquidity';
import { submitWithConfirmation } from '../src/wallet';

/**
 * Red-before / green-after proof for PR #14.
 *
 * This file deliberately imports ONLY symbols that exist on both ea8e689 (before
 * the fix) and 49d5276 (after), and it reaches the deadline argument through the
 * runtime call shape rather than through the new typed field. That is what makes
 * it a behavioural proof instead of a compile-error proof: the SAME test body
 * runs on both trees and fails on the old one for the real reason.
 *
 * The scenario under test is the one in the reliability notes: a call is
 * prepared at T0 with a deadline of T0 + TTL; the tx stays pending, so the
 * confirmation window runs out and submitWithConfirmation replaces it at
 * T0 + TTL (the window equals the deadline TTL, which is exactly why this fails).
 * The replacement must still carry a deadline the router will accept.
 */

type Sign = { atMs: number; args: readonly unknown[] };
const signs: Sign[] = [];
let txCounter = 0;

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const deadlineSecondsOf = (value: unknown): number | undefined => {
  const v = value as { value?: { value?: unknown } } | undefined;
  const inner = v?.value?.value;
  if (typeof inner === 'bigint') return Number(inner);
  if (typeof inner === 'number') return inner;
  return undefined;
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (o: { functionArgs: readonly unknown[] }) => {
      signs.push({ atMs: Date.now(), args: [...o.functionArgs] });
      return {};
    },
    broadcastTransaction: async () => ({ txid: (++txCounter).toString(16).padStart(64, '0') }),
  };
});

// Every lookup says "still pending", and each one burns the whole poll interval,
// so the confirmation window expires and a replacement is signed.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async () => {
      vi.setSystemTime(Date.now() + 61_000);
      return { tx_status: 'pending' };
    },
  };
});

/** The deadline argument's position, discovered from the call at runtime. */
const deadlineIndex = (call: unknown): number => {
  const i = (call as { deadlineArgIndex?: number }).deadlineArgIndex;
  if (typeof i !== 'number') {
    // Pre-fix trees do not stamp an index: the deadline is whatever the builder
    // baked in at prepare time, and it is the trailing optional-uint argument.
    return -1; // resolved by the caller via "last argument" below
  }
  return i;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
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

describe('a fee bump re-stamps the router deadline instead of replaying a stale one', () => {
  it('every replacement signature carries a deadline that is still in the future when it is signed', async () => {
    const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
    // Built at T0: without the fix this is the ONLY deadline value this call will
    // ever carry, no matter how much later it is re-signed.
    const call = buildAddLiquidityCall(
      pool,
      [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
      SIGNER,
      { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: Math.floor(T0 / 1000) + CONFIG.TX_DEADLINE_SECONDS },
    );

    const idx = deadlineIndex(call);
    const argIndex = idx >= 0 ? idx : call.functionArgs.length - 1;

    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call as never, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'add-liquidity (red/green proof)',
    );

    // 1 original + 3 replacements, all at the same nonce
    expect(signs).toHaveLength(4);

    const stamped = signs.map((s) => {
      const d = deadlineSecondsOf(s.args[argIndex]);
      expect(d, 'the signed call carries a deadline argument').toBeTypeOf('number');
      return { atMs: s.atMs, deadline: d as number };
    });

    // THE ASSERTION THAT MATTERS: for every signature, including each of the
    // three replacements, the deadline the router will see is still ahead of the
    // moment that signature was made. On ea8e689 all four share the T0 value, so
    // this fails from the first bump onwards.
    for (const [i, s] of stamped.entries()) {
      expect(
        s.deadline,
        `signature ${i} signed at ${new Date(s.atMs).toISOString()} carries deadline ${s.deadline}, ` +
          `which the router would already treat as passed`,
      ).toBeGreaterThan(Math.floor(s.atMs / 1000));
    }

    // and each replacement moved the value forward rather than replaying it
    for (let i = 1; i < stamped.length; i += 1) {
      expect(stamped[i].deadline).toBeGreaterThan(stamped[i - 1].deadline);
    }
  });
});
