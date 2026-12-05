import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of the PR #14 fee-bump deadline fix.
//
// Method: the real call builders + the real submitWithConfirmation loop, with
// only the outermost effects stubbed -- makeContractCall / broadcastTransaction
// record every sign instead of hitting a node, and the tx-status fetch is
// scripted per test. A simulated chain clock (wall time + a fixed skew) judges
// each signed deadline the way the router would: a tx can only mine while
// chain time < deadline.
//
// This file deliberately avoids importing fix-only helpers (txDeadline,
// withFreshDeadline, deadlineArgIndex): the deadline is always the trailing
// function argument, and the expected value is recomputed from the recorded
// sign time. The same file therefore runs against the pre-fix commit
// ea8e689, where it fails (see the verification notes), and against the fix,
// where it passes.

interface Sign {
  atMs: number;
  args: unknown[];
  fee: bigint;
  nonce: unknown;
}

const signs: Sign[] = [];
let txCounter = 0;
// txids whose broadcast should throw (e.g. the node rejects a resubmit whose
// nonce the confirmed original already used).
const broadcastThrows = new Set<string>();
const nextTxId = (): string => (++txCounter).toString(16).padStart(64, '0');

const recordSign = (opts: { functionArgs: unknown[]; fee?: unknown; nonce?: unknown }): Record<string, never> => {
  signs.push({
    atMs: Date.now(),
    args: opts.functionArgs,
    fee: BigInt(String(opts.fee ?? 0)),
    nonce: opts.nonce,
  });
  return {};
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee?: unknown; nonce?: unknown }) => recordSign(opts),
    broadcastTransaction: async () => {
      const txid = nextTxId();
      if (broadcastThrows.has(txid)) throw new Error('broadcast failed: nonce already used by confirmed tx');
      return { txid };
    },
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee?: unknown; nonce?: unknown }) => recordSign(opts),
    broadcastTransaction: async () => {
      const txid = nextTxId();
      if (broadcastThrows.has(txid)) throw new Error('broadcast failed: nonce already used by confirmed tx');
      return { txid };
    },
  };
});

// Scripted tx-status source. Every call advances the simulated wall clock by
// POLL_STEP_MS (so confirmation windows expire and bumps fire), then asks the
// per-test script what the chain reports for that txid. A script entry of
// 'lookup-failure' makes the fetch throw, which wallet.getTransaction turns
// into a null (pending) read -- exactly the live failure mode.
type Status = 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee' | 'lookup-failure';
let statusScript: (txId: string, callIndex: number) => Status = () => 'pending';
let fetchCalls = 0;
const POLL_STEP_MS = 61_000;

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      const txId = url.split('/').pop() ?? '';
      const status = statusScript(txId.replace(/^0x/, ''), fetchCalls++);
      if (status === 'lookup-failure') throw new Error('fetch failed: node unreachable');
      return { tx_status: status };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const TTL = 120; // CONFIG.TX_DEADLINE_SECONDS in these tests
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = (): number => Math.floor(Date.now() / 1000) + TTL;
const deadlineAt = (signMs: number): number => Math.floor(signMs / 1000) + TTL;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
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
      deadline: preparedDeadline(),
    },
    SIGNER,
  );

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 480 + i,
      amount: BigInt(10_000),
      minX: BigInt(900),
      minY: BigInt(900),
    })),
    SIGNER,
    { deadline: preparedDeadline() },
  );

// The deadline is the trailing (optional uint) argument in all three builders.
const signedDeadline = (sign: Sign, _version: 'v6' | 'v7'): number => {
  const cv = sign.args[sign.args.length - 1] as unknown as { value: { value: bigint } };
  return Number(cv.value.value);
};

const FEES = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)];

// Shared invariants for a full original + 3-bump ladder that never confirms:
// every sign re-stamps deadline = its own sign time + TTL, and nothing else
// about the call (nonce, amounts, slippage bounds, post-conditions) changes.
const expectFullLadder = (version: 'v6' | 'v7', prepared: number): void => {
  expect(signs).toHaveLength(4);
  expect(signs.map((s) => s.fee)).toEqual(FEES);
  expect(new Set(signs.map((s) => String(s.nonce))).size).toBe(1);
  for (const s of signs) {
    expect(signedDeadline(s, version)).toBe(deadlineAt(s.atMs));
    expect(signedDeadline(s, version)).toBeGreaterThan(Math.floor(s.atMs / 1000));
  }
  // The first bump signs after the prepared deadline has already passed --
  // the exact moment the pre-fix code started broadcasting dead txs.
  expect(signs[1].atMs / 1000).toBeGreaterThan(prepared);
  const stripDeadline = (args: unknown[]): unknown[] => args.slice(0, -1);
  for (const s of signs) expect(stripDeadline(s.args)).toEqual(stripDeadline(signs[0].args));
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  fetchCalls = 0;
  broadcastThrows.clear();
  statusScript = () => 'pending';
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

describe('fee-bump ladder: every call type re-stamps its deadline', () => {
  it('add-liquidity: original + 3 bumps, deadline = sign time + TTL on every sign', async () => {
    const call = addCall();
    const prepared = preparedDeadline();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify add',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFullLadder('v7', prepared);
  });

  it('swap: original + 3 bumps through signAndBroadcast, same invariants', async () => {
    const call = swapCall();
    const prepared = preparedDeadline();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'verify swap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFullLadder('v6', prepared);
  });

  it('small withdrawal (1 bin): original + 3 bumps, same invariants', async () => {
    const call = withdrawCall(1);
    const prepared = preparedDeadline();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify withdraw small',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFullLadder('v7', prepared);
  });

  it('large withdrawal (40 bins): deadline behaviour is identical to the small one', async () => {
    const call = withdrawCall(40);
    const prepared = preparedDeadline();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify withdraw large',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFullLadder('v7', prepared);
    // The call really is the large one: its position list carries all 40 bins
    // in every sign, so the ladder above drove a 40-position call, not a
    // relabelled small one.
    for (const s of signs) {
      const positions = s.args.find(
        (a) => Array.isArray((a as { value?: unknown }).value) && ((a as { value: unknown[] }).value.length === 40),
      );
      expect(positions).toBeDefined();
    }
  });
});

describe('edge cases around the bump loop', () => {
  it('original confirms while a bump is in flight: resubmit rejection resolves to the original, once', async () => {
    const call = addCall();
    let originalTx = '';
    // Pending until the bump has been signed; the original "confirms in the
    // gap" while the bump is in flight.
    statusScript = (txId) => (originalTx && txId === originalTx && signs.length >= 2 ? 'success' : 'pending');
    const res = await submitWithConfirmation(
      async (fee) => {
        const txId = await broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
        if (!originalTx) {
          originalTx = txId.replace(/^0x/, '');
          // The bump (second sign) is rejected by the node because the
          // original confirmed in the gap and consumed the nonce.
          broadcastThrows.add((txCounter + 1).toString(16).padStart(64, '0'));
        }
        return txId;
      },
      BigInt(50_000),
      'verify confirm-during-bump',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId.replace(/^0x/, '')).toBe(originalTx);
    expect(signs).toHaveLength(2); // original + the rejected bump attempt
  });

  it('status lookup failures are read as pending, not as failure, and the tx still resolves', async () => {
    const call = addCall();
    let originalTx = '';
    statusScript = (txId, callIndex) => {
      if (callIndex < 1) return 'lookup-failure';
      return originalTx && txId === originalTx ? 'success' : 'pending';
    };
    const res = await submitWithConfirmation(
      async (fee) => {
        const txId = await broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
        if (!originalTx) originalTx = txId.replace(/^0x/, '');
        return txId;
      },
      BigInt(50_000),
      'verify lookup failure',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(0);
    expect(signs).toHaveLength(1);
  });

  it('status lookup failures across a whole window still trigger a bump, which then confirms', async () => {
    const call = addCall();
    statusScript = (_txId, callIndex) => (callIndex < 2 ? 'lookup-failure' : 'success');
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify lookup failure bump',
    );
    expect(res.ok).toBe(true);
    expect(signs).toHaveLength(2);
    expect(signedDeadline(signs[1], 'v7')).toBe(deadlineAt(signs[1].atMs));
  });

  it('a superseded tx reporting dropped_replace_by_fee does not mask the bump that mined', async () => {
    const call = addCall();
    let firstTx = '';
    statusScript = (txId) => {
      if (firstTx && txId === firstTx) return 'dropped_replace_by_fee';
      return firstTx ? 'success' : 'pending';
    };
    const res = await submitWithConfirmation(
      async (fee) => {
        const txId = await broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
        if (!firstTx) firstTx = txId.replace(/^0x/, '');
        return txId;
      },
      BigInt(50_000),
      'verify dropped rbf',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId.replace(/^0x/, '')).not.toBe(firstTx);
  });

  it('when the original and a bump both reach success, the outcome is reported exactly once (the first terminal)', async () => {
    const call = addCall();
    let firstTx = '';
    let polls = 0;
    statusScript = () => {
      polls += 1;
      // Both txs read success from the second window on; the loop must stop
      // at the first terminal state it sees and never double-report.
      return polls > 2 ? 'success' : 'pending';
    };
    const res = await submitWithConfirmation(
      async (fee) => {
        const txId = await broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
        if (!firstTx) firstTx = txId.replace(/^0x/, '');
        return txId;
      },
      BigInt(50_000),
      'verify single terminal',
    );
    expect(res.ok).toBe(true);
    expect(res.txId.replace(/^0x/, '')).toBe(firstTx); // original is polled first
    expect(signs).toHaveLength(2);
  });
});

describe('fee cap behaviour', () => {
  it('bumps stop at the cap: a bump that cannot exceed the current fee is never signed', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(140_000),
      'verify cap',
    );
    // 140_000 -> ceil(1.5x) = 210_000, capped to 150_000 (signed once);
    // the next bump would also cap to 150_000, which is not > current fee,
    // so the loop stops instead of re-signing the same fee.
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(150_000) });
    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(140_000), BigInt(150_000)]);
    for (const s of signs) expect(signedDeadline(s, 'v7')).toBe(deadlineAt(s.atMs));
  });

  it('starting at the cap: no bump is signed at all', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(150_000),
      'verify cap start',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(150_000) });
    expect(signs).toHaveLength(1);
  });
});

describe('wall clock vs chain clock skew', () => {
  // The router enforces the deadline against chain (block) time, but the kit
  // stamps it from the local wall clock. Model the chain clock as wall+skew
  // and measure the mining window each broadcast actually gets on chain.
  const driveLadder = async (): Promise<void> => {
    const call = withdrawCall(3);
    await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify skew',
    );
    expect(signs).toHaveLength(4);
  };

  it('skew +90s (chain ahead): every deadline still mines, but the window shrinks to TTL - skew', async () => {
    await driveLadder();
    const skewSec = 90;
    for (const s of signs) {
      const chainNowAtSign = Math.floor(s.atMs / 1000) + skewSec;
      expect(signedDeadline(s, 'v7') - chainNowAtSign).toBe(TTL - skewSec);
    }
  });

  it('skew +150s (chain ahead by more than the TTL): every broadcast is already expired on chain', async () => {
    await driveLadder();
    const skewSec = 150;
    // The fix does exactly what it promises -- deadline = wall sign time +
    // TTL on every sign -- yet against a chain clock running 150s ahead,
    // each deadline is in the past before the tx can mine. Nothing in the
    // sign path reads chain time, so this residual gap is invisible to the
    // kit; it can only be closed by stamping from chain time or by keeping
    // the host clock synced. This is the one post-fix route back to
    // ERR_DEADLINE_PASSED that these tests found.
    for (const s of signs) {
      const chainNowAtSign = Math.floor(s.atMs / 1000) + skewSec;
      expect(signedDeadline(s, 'v7')).toBeLessThanOrEqual(chainNowAtSign);
    }
  });

  it('skew -90s (host ahead of chain): deadlines get more room, never less', async () => {
    await driveLadder();
    const skewSec = -90;
    for (const s of signs) {
      const chainNowAtSign = Math.floor(s.atMs / 1000) + skewSec;
      expect(signedDeadline(s, 'v7') - chainNowAtSign).toBe(TTL - skewSec);
    }
  });
});
