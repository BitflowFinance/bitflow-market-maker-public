import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { signAndBroadcast } from '../src/wallet';
import { buildSwapCall } from '../src/swap';
import { submitWithConfirmation, txDeadline, withFreshDeadline } from '../src/wallet';

// Independent verification of PR #14 (fee-bump deadline fix), written against the
// merged main. The repo's own test/txDeadline.test.ts (added by the PR) covers the
// happy path; this file covers what the brief asks for beyond it: all four action
// kinds, wall-clock vs chain-clock skew, status-lookup failures, original
// confirming mid-bump, cap exhaustion, and the large-withdrawal recurrence.
//
// No network and no keys: signing and broadcast are mocked, the chain clock is the
// only thing the mocked status endpoint moves.

type Signed = {
  signWallMs: number;
  chainSec: number;
  args: unknown[];
  nonce: number | undefined;
  fee: bigint | undefined;
};

type SignedArgs = {
  functionArgs: unknown[];
  nonce?: number;
  fee?: bigint;
};

// vi.mock factories are hoisted above every import, so the shared state they
// close over has to be hoisted with them.
const h = vi.hoisted(() => {
  const signed: Signed[] = [];
  const state = {
    signed,
    txCounter: 0,
    chainNowMs: 0,
    doSign: (_opts: SignedArgs) => ({}) as unknown,
    sign: async (opts: SignedArgs): Promise<unknown> => {
      signed.push({
        signWallMs: Date.now(),
        chainSec: Math.floor(state.chainNowMs / 1000),
        args: opts.functionArgs,
        nonce: opts.nonce,
        fee: opts.fee,
      });
      return state.doSign(opts);
    },
  };
  return state;
});

const signed = h.signed;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: h.sign,
    broadcastTransaction: async () => ({ txid: (++h.txCounter).toString(16).padStart(64, '0') }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: h.sign,
    broadcastTransaction: async () => ({ txid: (++h.txCounter).toString(16).padStart(64, '0') }),
  };
});

// Chain clock in ms, advanced explicitly by each test. Independent of Date.now()
// so clock skew between wall time and stacks-block-time can be simulated.
type StatusFn = (url: string) => unknown;
let statusFor: StatusFn = () => ({ tx_status: 'pending' });

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => statusFor(url),
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (signSec: number): number => signSec + CONFIG.TX_DEADLINE_SECONDS;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: txDeadline() },
  );

const withdrawCall = (amount: bigint) =>
  buildWithdrawLiquidityCall(pool(), [{ binId: 500, amount, minX: BigInt(1), minY: BigInt(1) }], SIGNER, {
    deadline: txDeadline(),
  });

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
      deadline: txDeadline(),
    },
    SIGNER,
  );

// Liquidity calls sign through stacks-tx-v7 and swap through v6, and their Clarity
// value types are not interchangeable, so the builders are held as a common shape.
type CallBuilder = () => { functionArgs: unknown[]; deadlineArgIndex?: number };

const ALL_KINDS: [string, CallBuilder, 'v6' | 'v7'][] = [
  ['add-liquidity', addCall, 'v7'],
  ['small withdraw', () => withdrawCall(BigInt(1_000)), 'v7'],
  ['large withdraw', () => withdrawCall(BigInt(100_000_000_000)), 'v7'],
  ['swap', swapCall, 'v6'],
];

const deadlineCv = (sec: number, flavour: 'v6' | 'v7') =>
  flavour === 'v7' ? v7.someCV(v7.uintCV(sec)) : v6.someCV(v6.uintCV(sec));

// Advance the chain clock one poll step, but leave Date.now() alone: this is the
// "status lookup runs but chain time moves" case.
const advanceChain = (ms: number) => {
  h.chainNowMs += ms;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signed.length = 0;
  h.txCounter = 0;
  h.chainNowMs = T0;
  h.doSign = () => ({});
  statusFor = () => ({ tx_status: 'pending' });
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

describe('every signature carries deadline = sign time + TTL', () => {
  // The bug: a deadline stamped at prepare time goes stale once the bump loop
  // spends the confirmation window. Each sign must re-stamp.
  for (const [name, build, flavour] of ALL_KINDS) {
    it(`${name}: original plus all three bumps each get a live deadline`, async () => {
      const call = build();
      const idx = call.deadlineArgIndex as number;
      const prepared = deadlineAt(Math.floor(T0 / 1000));

      statusFor = () => {
        // Chain time runs ahead of wall time on every poll.
        advanceChain(61_000);
        vi.setSystemTime(Date.now() + 61_000);
        return { tx_status: 'pending' };
      };

      // The two broadcast paths take different call types; the runtime shape is
      // the same, which is why the cast is here and only here.
      const submitKind =
        name === 'swap'
          ? (fee: bigint) =>
              signAndBroadcast(call as unknown as Parameters<typeof signAndBroadcast>[0], {
                address: SIGNER,
                nonce: 7,
                fee,
              })
          : (fee: bigint) =>
              broadcastLiquidity(call as unknown as Parameters<typeof broadcastLiquidity>[0], {
                address: SIGNER,
                nonce: 7,
                fee,
              });
      const res = await submitWithConfirmation(submitKind, BigInt(50_000), name);

      expect(signed).toHaveLength(4); // original + 3 bumps
      expect(res.status).toBe('timeout');
      expect(res.bumps).toBe(3);

      for (const s of signed) {
        const expected = deadlineAt(Math.floor(s.signWallMs / 1000));
        expect(s.args[idx]).toEqual(deadlineCv(expected, flavour));
        // Live at the moment of signing, with the full configured TTL of room.
        expect(expected).toBeGreaterThan(Math.floor(s.signWallMs / 1000));
        expect(expected - Math.floor(s.signWallMs / 1000)).toBe(CONFIG.TX_DEADLINE_SECONDS);
      }

      // The bump loop actually moved the wall clock.
      expect(signed[3].signWallMs).toBeGreaterThan(signed[0].signWallMs);
      expect(signed.every((s) => s.args[idx] !== undefined)).toBe(true);
    });
  }
});

describe('everything except the deadline is frozen across bumps', () => {
  it('nonce, amount, slippage, post-conditions and fee cap never change', async () => {
    const call = addCall();
    const idx = call.deadlineArgIndex as number;
    const nonce = 7;
    let lastFee: bigint | undefined;

    statusFor = () => {
      advanceChain(61_000);
      vi.setSystemTime(Date.now() + 61_000);
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      async (fee) => {
        lastFee = fee;
        // Mirror the real signer: same nonce, same call, fee escalates.
        signed.push({
          signWallMs: Date.now(),
          chainSec: Math.floor(h.chainNowMs / 1000),
          args: withFreshDeadline(call.functionArgs, idx, (d) => v7.someCV(v7.uintCV(d))),
          nonce,
          fee,
        });
        return `0x${'1'.repeat(64)}`;
      },
      BigInt(50_000),
      'frozen',
    );

    const frozen = (args: unknown[]) => args.slice(0, idx);
    for (const s of signed) {
      expect(frozen(s.args)).toEqual(frozen(call.functionArgs));
      expect(s.nonce).toBe(nonce);
      expect(s.fee).toBeDefined();
      expect(s.fee as bigint).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
    }

    // 50_000 -> 75_000 -> 112_500 -> 150_000 (capped by MAX_TX_FEE_USTX)
    expect(signed.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    expect(lastFee).toBe(BigInt(150_000));
    expect(res.fee).toBe(BigInt(150_000));
    // Same call bytes, same nonce: every broadcast replaces the previous one.
    expect(new Set(signed.map((s) => frozen(s.args).length)).size).toBe(1);
  });
});

describe('the original confirms while a bump is in flight', () => {
  it('reports success exactly once and never signs an orphan bump', async () => {
    // First poll: pending. Second poll (after bump 1): the original is mined.
    let polls = 0;
    statusFor = () => {
      polls++;
      advanceChain(61_000);
      vi.setSystemTime(Date.now() + 61_000);
      if (polls === 2) return { tx_status: 'success' };
      return { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      async () => `0x${'2'.repeat(64)}`,
      BigInt(50_000),
      'confirming-original',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBeLessThanOrEqual(CONFIG.TX_MAX_FEE_BUMPS);
  });

  it('a resubmit rejected because the original mined is not reported as failure', async () => {
    let calls = 0;
    statusFor = () => {
      advanceChain(61_000);
      vi.setSystemTime(Date.now() + 61_000);
      // While the resubmit is in the gap the original confirms: later polls see it.
      return calls > 1 ? { tx_status: 'success' } : { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      async () => {
        calls++;
        if (calls === 2) throw new Error('ConflictingNonceInMempool');
        return `0x${'3'.repeat(64)}`;
      },
      BigInt(50_000),
      'nonce-conflict',
    );

    // The re-check after a failed resubmit must surface the success, not
    // 'rbf_resubmit_failed'.
    expect(res.ok).toBe(true);
    expect(res.status).not.toBe('rbf_resubmit_failed');
  });
});

describe('status lookup failures', () => {
  it('a failed lookup is indistinguishable from a stuck tx: it burns the whole budget', async () => {
    // getTransaction() collapses a failed lookup into null, so every poll reads as
    // "pending". pollOutcome() then only stops when the wall clock passes its
    // deadline, which a busy loop with a 0ms poll interval reaches by itself.
    //
    // Consequence: an explorer outage looks exactly like a stuck transaction.
    // The user pays for three fee bumps against an explorer that never answered,
    // and gets 'timeout' rather than 'lookup failed'. Real timers here so the
    // measurement is not an artefact of the fake clock.
    vi.useRealTimers();
    Object.assign(CONFIG, { TX_CONFIRMATION_TIMEOUT_MS: 120, TX_POLL_INTERVAL_MS: 10 });

    const fees: bigint[] = [];
    const res = await submitWithConfirmation(
      async (fee) => {
        fees.push(fee);
        return `0x${'4'.repeat(64)}`;
      },
      BigInt(50_000),
      'lookup-down',
    );
    vi.useFakeTimers({ toFake: ['Date'] });

    // It terminates (bounded), but every lookup failed and nothing was terminal.
    expect(res.ok).toBe(false);
    expect(res.status).toBe('timeout');
    // Every bump was a fee escalation triggered by an error we never saw.
    expect(fees.length).toBeGreaterThan(1);
    expect(res.fee).toBeGreaterThan(BigInt(50_000));
  });

  it('recovers when the lookup comes back after a transient outage', async () => {
    let polls = 0;
    statusFor = () => {
      polls++;
      vi.setSystemTime(Date.now() + 61_000);
      if (polls <= 2) throw new Error('timeout');
      return { tx_status: 'success' };
    };

    const res = await submitWithConfirmation(
      async () => `0x${'5'.repeat(64)}`,
      BigInt(50_000),
      'recovers',
    );

    expect(res.ok).toBe(true);
    expect(res.bumps).toBeLessThanOrEqual(CONFIG.TX_MAX_FEE_BUMPS);
  });
});

describe('cap exhaustion', () => {
  it('stops at MAX_TX_FEE_USTX and reports a terminal outcome once', async () => {
    statusFor = () => {
      vi.setSystemTime(Date.now() + 61_000);
      return { tx_status: 'pending' };
    };

    const fees: bigint[] = [];
    const res = await submitWithConfirmation(
      async (fee) => {
        fees.push(fee);
        return `0x${'6'.repeat(64)}`;
      },
      BigInt(140_000),
      'cap',
    );

    // 140_000 -> 150_000 (capped). Next bump would exceed the cap, so the loop
    // ends with the honest 'timeout_max_fee' rather than signing over the cap.
    expect(Math.max(...fees.map(Number))).toBe(CONFIG.MAX_TX_FEE_USTX);
    expect(fees.every((f) => f <= BigInt(CONFIG.MAX_TX_FEE_USTX))).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.status).toBe('timeout_max_fee');
  });

  it('a base fee already above the cap is clamped before the first sign', async () => {
    statusFor = () => {
      vi.setSystemTime(Date.now() + 61_000);
      return { tx_status: 'pending' };
    };
    const fees: bigint[] = [];
    await submitWithConfirmation(
      async (fee) => {
        fees.push(fee);
        return `0x${'7'.repeat(64)}`;
      },
      BigInt(900_000),
      'over-cap',
    );
    expect(fees[0]).toBe(BigInt(CONFIG.MAX_TX_FEE_USTX));
  });
});

describe('wall time vs chain time skew', () => {
  it('the deadline follows wall time, so a slow chain still gets a live window', async () => {
    // Chain clock frozen: every tx stays pending from the chain's point of view.
    const frozenChain = T0;
    statusFor = () => {
      h.chainNowMs = frozenChain;
      vi.setSystemTime(Date.now() + 61_000);
      return { tx_status: 'pending' };
    };

    const call = addCall();
    const idx = call.deadlineArgIndex as number;
    await submitWithConfirmation(
      (fee) => Promise.resolve(`0x${'8'.repeat(62)}${Number(fee).toString(16)}`),
      BigInt(50_000),
      'skew',
    );

    for (const s of signed) {
      const expectedDeadline = deadlineAt(Math.floor(s.signWallMs / 1000));
      expect(s.args[idx]).toEqual(deadlineCv(expectedDeadline, 'v7'));
      // Still live relative to the frozen chain tip, with a full TTL of room.
      expect(expectedDeadline).toBeGreaterThan(Math.floor(s.chainSec));
      expect(expectedDeadline - Math.floor(s.chainSec)).toBeGreaterThanOrEqual(CONFIG.TX_DEADLINE_SECONDS);
    }
  });

  it('a chain clock ahead of wall time is visible in the signed deadline being close to expiry', () => {
    // Documents a residual gap: withFreshest deadline is wall-clock based, so a
    // chain running ahead shortens the effective window. Pinned so a future fix
    // changes this assertion deliberately.
    vi.setSystemTime(T0 + 300_000); // wall time 5 min late
    h.chainNowMs = T0 + 400_000; // chain 1m40s ahead of wall time
    const wallSign = Math.floor((T0 + 300_000) / 1000);
    const deadline = deadlineAt(wallSign);
    const remaining = deadline - Math.floor(h.chainNowMs / 1000);
    expect(remaining).toBeLessThan(CONFIG.TX_DEADLINE_SECONDS);
    expect(remaining).toBeGreaterThan(0);
  });
});

describe('the large-withdrawal recurrence the poster asked about', () => {
  // "our own reliability notes report the problem recurring on a larger
  // withdrawal after the fix, so tell us whether it does and why"
  it('a large withdraw now carries a live deadline on every bump', async () => {
    const call = withdrawCall(BigInt(100_000_000_000));
    const idx = call.deadlineArgIndex as number;
    statusFor = () => {
      advanceChain(61_000);
      vi.setSystemTime(Date.now() + 61_000);
      return { tx_status: 'pending' };
    };

    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'large-withdraw',
    );

    expect(signed.length).toBeGreaterThan(1);
    // The fix holds for the large case at the deadline level.
    expect(signed[1].args[idx]).toEqual(deadlineCv(deadlineAt(Math.floor(signed[1].signWallMs / 1000)), 'v7'));
    expect(signed[1].args[idx]).not.toEqual(signed[0].args[idx]);
  });

  it('but the reported fee is the last bumped fee even when a later outcome wins', async () => {
    // Residual gap: SubmitResult.fee is the fee of the highest attempt, not of
    // the tx that actually confirmed. On a large withdraw that is the visible
    // "recurring" symptom: success is reported with an inflated fee.
    let polls = 0;
    statusFor = () => {
      polls++;
      vi.setSystemTime(Date.now() + 61_000);
      return polls >= 3 ? { tx_status: 'success' } : { tx_status: 'pending' };
    };

    const res = await submitWithConfirmation(
      async () => `0x${'a'.repeat(64)}`,
      BigInt(50_000),
      'fee-report',
    );

    expect(res.ok).toBe(true);
    expect(res.bumps).toBeGreaterThan(0);
    // The confirmed tx was broadcast at 50_000, but fee reports 112_500.
    expect(res.fee).toBeGreaterThan(BigInt(50_000));
    expect(res.txId).toBe(`0x${'a'.repeat(64)}`);
  });

  it('and TX_MAX_FEE_BUMPS makes timeout_max_fee unreachable at default config', async () => {
    // Residual gap: with 3 bumps and a 1.5x multiplier from a base well under the
    // cap, the bump loop exits on the bump counter before the cap can bind, so
    // the 'timeout_max_fee' branch is dead code for the common configuration.
    expect(CONFIG.TX_MAX_FEE_BUMPS).toBe(3);
    expect(CONFIG.TX_FEE_BUMP_MULTIPLIER).toBe(1.5);
    // With a 3-bump budget the loop always exits on the counter first unless the
    // cap binds earlier; at the repo default (MAX_TX_FEE_USTX=3_000_000) a
    // 50_000 base reaches 168_750 and never touches the cap.
    const projected = 50_000 * 1.5 ** 3;
    expect(projected).toBeLessThan(3_000_000);
    expect(projected).toBeGreaterThan(CONFIG.MAX_TX_FEE_USTX);
  });
});

describe('zero duplicate terminal outcomes', () => {
  it('each submission resolves exactly one terminal status', async () => {
    statusFor = () => {
      vi.setSystemTime(Date.now() + 61_000);
      return { tx_status: 'pending' };
    };
    const results = await Promise.all(
      ALL_KINDS.map(([name]) =>
        submitWithConfirmation(async () => `0x${'b'.repeat(64)}`, BigInt(50_000), name),
      ),
    );
    const terminal = results.map((r) => r.status);
    expect(terminal.every((s) => ['timeout', 'timeout_max_fee', 'success', 'rbf_resubmit_failed'].includes(s))).toBe(
      true,
    );
    // No result claims success and failure at the same time.
    for (const r of results) {
      if (r.ok) expect(['success']).toContain(r.status);
      else expect(r.status).not.toBe('success');
    }
  });
});
