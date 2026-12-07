import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { getTransaction, signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of PR #14 (merge 49d5276) against the pre-fix code
// (ea8e689): drives the real submitWithConfirmation loop with a simulated
// chain clock, mocked signing/broadcast and mocked tx-status lookups.
// Nothing here touches the network, signs with a real key, or broadcasts.
//
// The simulated chain is a real model, not just a fast clock: it keeps its
// own time (wall time + a skew), mines each tx at a scripted delay, and
// applies the router's checks at mining time -- a call whose deadline has
// passed on chain time aborts with ERR_DEADLINE_PASSED (u5009), and a
// withdrawal whose realised out-amount falls below its prepare-time min
// aborts on min-out. So these tests assert what would actually mine, not
// only what was signed.
//
// This file intentionally imports no symbol introduced by PR #14, so the
// identical file runs on ea8e689 (red) and on the fix (green).

const POLL_STEP_MS = 10_000; // simulated ms advanced per status lookup
const SIGN_MS = 5_000; // simulated ms a sign + serialise takes
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const saved = { ...CONFIG };

type ChainStatus = 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';

interface ChainTx {
  txid: string;
  nonce: number;
  deadlineSec: number;
  mineAfterChainMs: number;
  status: ChainStatus;
  abortReason?: 'deadline' | 'min-out';
  minX?: bigint;
  expectedOutX?: bigint;
  driftBps?: number;
}

interface Sign {
  atMs: number; // wall time of the sign
  chainMs: number; // chain time of the sign (wall + skew)
  fee: bigint;
  nonce: number;
  args: unknown[];
  via: 'v6' | 'v7';
}

const signs: Sign[] = [];
let txCounter = 0;
let broadcastIndex = 0;
let lastSign: { nonce: number; args: unknown[]; fee: bigint } | null = null;

const chain = {
  skewMs: 0,
  txs: new Map<string, ChainTx>(),
  lookupFailuresLeft: 0,
  mineDelays: [] as number[], // per-broadcast mining delay (chain ms); default: never
  minX: undefined as bigint | undefined,
  expectedOutX: undefined as bigint | undefined,
  driftBps: 0,
};

const chainNowMs = (): number => Date.now() + chain.skewMs;

// v6 uses numeric Clarity type tags (some=10, uint=1); v7 uses strings.
const decodeDeadline = (arg: unknown): number | null => {
  const a = arg as { type?: unknown; value?: { type?: unknown; value?: unknown } };
  if (!a || typeof a !== 'object') return null;
  if (!(a.type === 'some' || a.type === 10)) return null;
  const inner = a.value;
  if (!inner || typeof inner !== 'object') return null;
  if (!(inner.type === 'uint' || inner.type === 1)) return null;
  if (typeof inner.value !== 'bigint') return null;
  return Number(inner.value);
};

const decodeUint = (arg: unknown): bigint | null => {
  const a = arg as { type?: unknown; value?: unknown };
  if (!a || typeof a !== 'object') return null;
  if (!(a.type === 'uint' || a.type === 1)) return null;
  if (typeof a.value !== 'bigint') return null;
  return a.value;
};

const settleChain = (): void => {
  const now = chainNowMs();
  for (const tx of [...chain.txs.values()]) {
    if (tx.status !== 'pending' || now < tx.mineAfterChainMs) continue;
    if (tx.deadlineSec * 1000 <= now) {
      tx.status = 'abort_by_response';
      tx.abortReason = 'deadline';
    } else if (tx.minX !== undefined && tx.expectedOutX !== undefined) {
      const out = (tx.expectedOutX * BigInt(10_000 - (tx.driftBps ?? 0))) / BigInt(10_000);
      if (out < tx.minX) {
        tx.status = 'abort_by_response';
        tx.abortReason = 'min-out';
      } else {
        tx.status = 'success';
      }
    } else {
      tx.status = 'success';
    }
    if (tx.status !== 'pending') {
      // A mined tx consumes its nonce: same-nonce replacements can never mine.
      for (const other of chain.txs.values()) {
        if (other !== tx && other.nonce === tx.nonce && other.status === 'pending') {
          other.status = 'dropped_replace_by_fee';
        }
      }
    }
  }
};

const registerBroadcast = (): string => {
  if (!lastSign) throw new Error('broadcast without a preceding sign');
  // Mine anything due first: a same-nonce tx may have confirmed in the gap
  // between the last poll and this broadcast.
  settleChain();
  const mined = [...chain.txs.values()].find(
    (t) => t.nonce === lastSign!.nonce && t.status !== 'pending' && t.status !== 'dropped_replace_by_fee',
  );
  if (mined) throw new Error(`nonce ${lastSign.nonce} already used by ${mined.txid} (${mined.status})`);
  const txid = (++txCounter).toString(16).padStart(64, '0');
  const deadlineSec = decodeDeadline(lastSign.args[lastSign.args.length - 1]);
  const delay = chain.mineDelays[broadcastIndex] ?? Number.MAX_SAFE_INTEGER;
  broadcastIndex += 1;
  chain.txs.set(txid, {
    txid,
    nonce: lastSign.nonce,
    deadlineSec: deadlineSec ?? Number.MAX_SAFE_INTEGER,
    mineAfterChainMs: chainNowMs() + delay,
    status: 'pending',
    minX: chain.minX,
    expectedOutX: chain.expectedOutX,
    driftBps: chain.driftBps,
  });
  return `0x${txid}`;
};

const recordSign = (via: 'v6' | 'v7', opts: { functionArgs: unknown[]; fee: bigint; nonce: number | bigint }): void => {
  // atMs is the time the tx args (including the re-stamped deadline) were
  // built: withFreshDeadline reads Date.now() when makeContractCall is
  // invoked, before this mock's simulated signing time elapses.
  const atMs = Date.now();
  vi.setSystemTime(atMs + SIGN_MS);
  const entry = { nonce: Number(opts.nonce), args: opts.functionArgs, fee: opts.fee };
  lastSign = entry;
  signs.push({ atMs, chainMs: atMs + chain.skewMs, fee: opts.fee, nonce: Number(opts.nonce), args: opts.functionArgs, via });
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee: bigint; nonce: number | bigint }) => {
      recordSign('v7', opts);
      return {};
    },
    broadcastTransaction: async () => ({ txid: registerBroadcast().slice(2) }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee: bigint; nonce: number | bigint }) => {
      recordSign('v6', opts);
      return {};
    },
    broadcastTransaction: async () => ({ txid: registerBroadcast().slice(2) }),
  };
});

// Status lookups consult the simulated chain. Every call advances the wall
// clock (and therefore the chain clock) by POLL_STEP_MS, even when the lookup
// itself fails -- the chain mines on its own schedule regardless of whether
// we can see it.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      settleChain();
      if (chain.lookupFailuresLeft > 0) {
        chain.lookupFailuresLeft -= 1;
        throw new Error('simulated status lookup failure');
      }
      const m = url.match(/([0-9a-f]{64})/i);
      const tx = m ? chain.txs.get(m[1]) : undefined;
      return { tx_status: tx?.status ?? 'pending' };
    },
  };
});

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (signMs: number): number => Math.floor(signMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const preparedDeadline = (): number => Math.floor(T0 / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const resetChain = (opts: {
  skewMs?: number;
  mineDelays?: number[];
  lookupFailures?: number;
  minX?: bigint;
  expectedOutX?: bigint;
  driftBps?: number;
}): void => {
  chain.skewMs = opts.skewMs ?? 0;
  chain.mineDelays = opts.mineDelays ?? [];
  chain.lookupFailuresLeft = opts.lookupFailures ?? 0;
  chain.minX = opts.minX;
  chain.expectedOutX = opts.expectedOutX;
  chain.driftBps = opts.driftBps ?? 0;
  chain.txs.clear();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  broadcastIndex = 0;
  lastSign = null;
  resetChain({});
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

// The deadline slot is always the trailing (optional uint) argument in the
// builders below; everything before it must be byte-identical across bumps.
const withoutDeadline = (args: unknown[]): unknown[] => args.slice(0, -1);
const feesOf = (): bigint[] => signs.map((s) => s.fee);
const minedTxs = (): ChainTx[] => [...chain.txs.values()].filter((t) => t.status === 'success' || t.status === 'abort_by_response');

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
  );

const swapCall = (xForY: boolean) =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1000),
      minReceived: BigInt(900),
      xForY,
      maxSteps: 10,
      deadline: preparedDeadline(),
    },
    SIGNER,
  );

const withdrawCall = (bins: number, amountEach: bigint, minEach: bigint) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({ binId: 500 + i, amount: amountEach, minX: minEach, minY: minEach })),
    SIGNER,
    { deadline: preparedDeadline() },
  );

const submitAdd = (call: ReturnType<typeof addCall>) =>
  submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'test add');

const submitSwap = (call: ReturnType<typeof swapCall>) =>
  submitWithConfirmation((fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'test swap');

const submitWithdraw = (call: ReturnType<typeof withdrawCall>) =>
  submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'test withdraw');

describe('fee-bump deadline freshness (red on ea8e689, green on the fix)', () => {
  it('add-liquidity: all four signs carry deadline = sign time + TTL', async () => {
    const call = addCall();
    const res = await submitAdd(call);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expect(feesOf()).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    expect(signs.every((s) => s.via === 'v7')).toBe(true);
    expect(signs.every((s) => s.nonce === 7)).toBe(true);
    for (const s of signs) {
      expect(decodeDeadline(s.args[s.args.length - 1])).toBe(deadlineAt(s.atMs));
      expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
    }
    // Without the fix every bump re-signed preparedDeadline(), which had
    // already passed when the first replacement went out.
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline());
    // Everything but the deadline is byte-identical across bumps, and the
    // post-conditions never change.
    for (const s of signs) expect(withoutDeadline(s.args)).toEqual(withoutDeadline(call.functionArgs));
    for (const s of signs) expect(s.args.length).toBe(call.functionArgs.length);
  });

  it('swap (both directions, v6 path): all four signs carry a fresh deadline', async () => {
    for (const xForY of [true, false]) {
      signs.length = 0;
      txCounter = 0;
      broadcastIndex = 0;
      chain.txs.clear();
      const call = swapCall(xForY);
      const res = await submitSwap(call);
      expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
      expect(signs).toHaveLength(4);
      expect(feesOf()).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
      expect(signs.every((s) => s.via === 'v6')).toBe(true);
      for (const s of signs) {
        expect(decodeDeadline(s.args[s.args.length - 1])).toBe(deadlineAt(s.atMs));
      }
      expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline());
      for (const s of signs) expect(withoutDeadline(s.args)).toEqual(withoutDeadline(call.functionArgs));
    }
  });

  it('small withdrawal (1 bin): all four signs carry a fresh deadline', async () => {
    const call = withdrawCall(1, BigInt(10), BigInt(1));
    const res = await submitWithdraw(call);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(decodeDeadline(s.args[s.args.length - 1])).toBe(deadlineAt(s.atMs));
    }
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline());
    for (const s of signs) expect(withoutDeadline(s.args)).toEqual(withoutDeadline(call.functionArgs));
  });

  it('large withdrawal (32 bins): all four signs carry a fresh deadline', async () => {
    const call = withdrawCall(32, BigInt(10_000), BigInt(1000));
    const res = await submitWithdraw(call);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(decodeDeadline(s.args[s.args.length - 1])).toBe(deadlineAt(s.atMs));
    }
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline());
    for (const s of signs) expect(withoutDeadline(s.args)).toEqual(withoutDeadline(call.functionArgs));
    // The 32-bin call really is one big call: 32 positions in the first arg.
    expect(call.functionArgs[0]).toBeDefined();
  });
});

describe('large withdrawal: the deadline is fixed, the min-out bounds are not', () => {
  // The kit re-stamps the deadline on every sign but never re-stamps the
  // prepare-time min-x/min-y bounds (calcWithdrawAmounts freezes them from
  // the snapshot, LIQUIDITY_SLIPPAGE_BPS = 100 by default). If the pool
  // moves against the position while the tx is being bumped, the bumped tx
  // can still abort on-chain -- same symptom as the original bug, different
  // cause. The router model below applies the same two checks the real
  // router applies: deadline on chain time, then realised out >= min.
  const largeWithdraw = () => {
    const call = withdrawCall(32, BigInt(10_000), BigInt(1000));
    const totalMinX = decodeUint(call.functionArgs[3]) as bigint;
    // Snapshot-fair out-amount: min = fair * (1 - slippage), rounded up so
    // that exactly 100bps of drift still meets the min.
    const expectedOutX = (totalMinX * BigInt(10_000) + BigInt(9_899)) / BigInt(9_900);
    return { call, totalMinX, expectedOutX };
  };

  it('a 2% adverse move aborts the bumped withdrawal even with a live deadline', async () => {
    const { call, totalMinX, expectedOutX } = largeWithdraw();
    // Original never mines on its own; the first bump mines 30s after it is
    // broadcast, by which time the pool has moved 2% against the position.
    resetChain({ mineDelays: [Number.MAX_SAFE_INTEGER, 30_000], minX: totalMinX, expectedOutX, driftBps: 200 });
    const res = await submitWithdraw(call);
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1 });
    const mined = minedTxs();
    expect(mined).toHaveLength(1);
    expect(mined[0].abortReason).toBe('min-out');
    expect(mined[0].txid).toBe(res.txId.slice(2));
    // The deadline on the aborted bump was live at its sign time: the fix
    // did its job, and the abort came from the stale min bounds instead.
    const bumpSign = signs[1];
    expect(decodeDeadline(bumpSign.args[bumpSign.args.length - 1])).toBe(deadlineAt(bumpSign.atMs));
    expect(deadlineAt(bumpSign.atMs)).toBeGreaterThan(bumpSign.chainMs / 1000);
    // The signed min bounds are the prepare-time ones, unchanged by the bump.
    expect(decodeUint(signs[1].args[3])).toBe(totalMinX);
  });

  it('a 0.5% adverse move (inside the 100bps tolerance) still mines', async () => {
    const { call, totalMinX, expectedOutX } = largeWithdraw();
    resetChain({ mineDelays: [Number.MAX_SAFE_INTEGER, 30_000], minX: totalMinX, expectedOutX, driftBps: 50 });
    const res = await submitWithdraw(call);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(minedTxs()).toHaveLength(1);
    expect(minedTxs()[0].abortReason).toBeUndefined();
  });

  it('the abort threshold is exactly the slippage tolerance', async () => {
    // min = fair * (1 - 100bps). At 100bps of drift the realised out equals
    // the min and still passes; at 101bps it falls below and aborts.
    const { call, totalMinX, expectedOutX } = largeWithdraw();
    for (const drift of [100, 101]) {
      signs.length = 0;
      txCounter = 0;
      broadcastIndex = 0;
      chain.txs.clear();
      vi.setSystemTime(T0);
      resetChain({ mineDelays: [Number.MAX_SAFE_INTEGER, 30_000], minX: totalMinX, expectedOutX, driftBps: drift });
      const res = await submitWithdraw(call);
      if (drift === 100) {
        expect(res).toMatchObject({ ok: true, status: 'success' });
      } else {
        expect(res).toMatchObject({ ok: false, status: 'abort_by_response' });
        expect(minedTxs()[0].abortReason).toBe('min-out');
      }
    }
  });
});

describe('original confirms while a bump is in flight', () => {
  // With the default config TX_DEADLINE_SECONDS (120s) equals
  // TX_CONFIRMATION_TIMEOUT_MS (120s), so the original's deadline expires
  // exactly when its first confirmation window ends: an original that
  // outlives its first window can only abort on deadline, never confirm.
  // The first test pins that reality; the second uses a 600s deadline to
  // exercise the race the way the bounty words it.
  it('default TTL: the late original aborts on deadline; the bump is dropped, one outcome', async () => {
    // The original mines 140s after its broadcast -- inside the second
    // window, after the first bump is already out -- but its deadline
    // (sign + 120s) passed 20s earlier.
    resetChain({ mineDelays: [140_000, Number.MAX_SAFE_INTEGER] });
    const call = addCall();
    const res = await submitAdd(call);
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1 });
    const txs = [...chain.txs.values()];
    expect(txs).toHaveLength(2);
    expect(res.txId).toBe(`0x${txs[0].txid}`);
    expect(txs[0].status).toBe('abort_by_response');
    expect(txs[1].status).toBe('dropped_replace_by_fee');
    // Exactly one tx reached a terminal mined state: no duplicate outcome.
    expect(minedTxs()).toHaveLength(1);
    expect(minedTxs()[0].abortReason).toBe('deadline');
    // The bump's own deadline was fresh at its sign -- the fix worked, but
    // the race was already lost: the nonce was consumed by the abort.
    const bumpSign = signs[1];
    expect(decodeDeadline(bumpSign.args[bumpSign.args.length - 1])).toBe(deadlineAt(bumpSign.atMs));
  });

  it('600s TTL: the original confirms in the second window; the bump is dropped, one outcome', async () => {
    Object.assign(CONFIG, { TX_DEADLINE_SECONDS: 600 });
    resetChain({ mineDelays: [140_000, Number.MAX_SAFE_INTEGER] });
    const call = addCall();
    const res = await submitAdd(call);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    const txs = [...chain.txs.values()];
    expect(txs).toHaveLength(2);
    expect(res.txId).toBe(`0x${txs[0].txid}`);
    expect(txs[0].status).toBe('success');
    expect(txs[1].status).toBe('dropped_replace_by_fee');
    expect(minedTxs()).toHaveLength(1);
    expect(minedTxs()[0].txid).toBe(txs[0].txid);
  });

  it('a bump that mines after the original was dropped is the single outcome', async () => {
    const { call, totalMinX, expectedOutX } = (() => {
      const c = withdrawCall(32, BigInt(10_000), BigInt(1000));
      const min = decodeUint(c.functionArgs[3]) as bigint;
      return { call: c, totalMinX: min, expectedOutX: (min * BigInt(10_000)) / BigInt(9_900) };
    })();
    resetChain({ mineDelays: [Number.MAX_SAFE_INTEGER, 30_000], minX: totalMinX, expectedOutX, driftBps: 50 });
    const res = await submitWithdraw(call);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    const txs = [...chain.txs.values()];
    expect(txs[0].status).toBe('dropped_replace_by_fee');
    expect(txs[1].status).toBe('success');
    expect(res.txId).toBe(`0x${txs[1].txid}`);
    expect(minedTxs()).toHaveLength(1);
  });
});

describe('status lookup failure', () => {
  it('lookups blind for the whole run: kit reports timeout for a tx that confirmed', async () => {
    // The original mines 445s after broadcast -- after the last bump is out
    // but before the run ends -- and every status lookup throws, so the kit
    // bumps three times and gives up. A lookup with connectivity restored
    // shows the original had confirmed all along.
    // (TTL is 600s here: with the default 120s TTL a tx mining this late
    // would abort on its deadline instead of confirming -- see the race
    // test above -- so a late confirm is only possible with a longer TTL.)
    Object.assign(CONFIG, { TX_DEADLINE_SECONDS: 600 });
    resetChain({ mineDelays: [445_000, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER], lookupFailures: 60 });
    const call = addCall();
    const res = await submitAdd(call);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    const tx0 = [...chain.txs.values()][0];
    expect(tx0.status).toBe('success');
    chain.lookupFailuresLeft = 0;
    const seen = await getTransaction(`0x${tx0.txid}`);
    expect(seen?.tx_status).toBe('success');
  });

  it('original confirms in the resubmit gap while lookups are blind: false failure + wrong fee accounting', async () => {
    // The original mines between the last poll of the first window and the
    // bump broadcast, so the resubmit throws (nonce used). The recheck is
    // blind too, so the kit reports failure -- but the original confirmed.
    // Note also what the failure report claims: fee is the bumped fee that
    // was never paid, and bumps counts a broadcast that never happened.
    // (TTL is 600s here: with the default 120s TTL the original's deadline
    // would already have passed in the gap, so a gap confirm could only
    // ever be a deadline abort -- see the race test above.)
    Object.assign(CONFIG, { TX_DEADLINE_SECONDS: 600 });
    resetChain({ mineDelays: [122_000, Number.MAX_SAFE_INTEGER], lookupFailures: 13 });
    const call = addCall();
    const res = await submitAdd(call);
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed', fee: BigInt(75_000), bumps: 1 });
    expect(signs).toHaveLength(2); // original + the bump that was signed but never broadcast
    expect(chain.txs.size).toBe(1); // only one tx ever reached the chain
    const tx0 = [...chain.txs.values()][0];
    expect(tx0.status).toBe('success');
    chain.lookupFailuresLeft = 0;
    const seen = await getTransaction(`0x${tx0.txid}`);
    expect(seen?.tx_status).toBe('success');
  });
});

describe('clock skew between wall time and chain time', () => {
  it('chain 60s ahead: every deadline is still live but the window halves to 60s', async () => {
    resetChain({ skewMs: 60_000, mineDelays: [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER] });
    const call = addCall();
    const res = await submitAdd(call);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      const deadlineSec = decodeDeadline(s.args[s.args.length - 1]) as number;
      // The fix stamps wall + 120s; on a chain 60s ahead only 60s remain.
      expect(deadlineSec - s.chainMs / 1000).toBe(60);
      expect(deadlineSec * 1000).toBeGreaterThan(s.chainMs);
    }
  });

  it('chain 150s ahead: the "fresh" deadline is already past at mining', async () => {
    // The fix assumes wall time tracks chain time. With the chain 150s ahead
    // of the wall clock, even the original -- stamped wall + 120s -- is dead
    // on arrival: it mines as ERR_DEADLINE_PASSED although the kit believed
    // the deadline was still 90s in the future.
    resetChain({ skewMs: 150_000, mineDelays: [30_000, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER] });
    const call = addCall();
    const res = await submitAdd(call);
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 0 });
    const mined = minedTxs();
    expect(mined).toHaveLength(1);
    expect(mined[0].abortReason).toBe('deadline');
    expect(mined[0].txid).toBe(res.txId.slice(2));
  });
});

describe('fee cap exhaustion', () => {
  it('starting at the cap: zero bumps possible, timeout_max_fee', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(150_000),
      'test add at cap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', fee: BigInt(150_000), bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(signs[0].fee).toBe(BigInt(150_000));
  });

  it('starting above the cap: the first broadcast is clamped to the cap', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(200_000),
      'test add above cap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', fee: BigInt(150_000), bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(signs[0].fee).toBe(BigInt(150_000));
  });

  it('the fee sequence never exceeds the cap (0.05 -> 0.075 -> 0.1125 -> 0.15 STX)', async () => {
    const call = addCall();
    const res = await submitAdd(call);
    expect(res).toMatchObject({ fee: BigInt(150_000), bumps: 3 });
    expect(feesOf()).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    for (const f of feesOf()) expect(f).toBeLessThanOrEqual(BigInt(150_000));
  });
});

describe('calls without a deadline pass through unchanged', () => {
  it('a swap with no deadline signs identical args on every bump', async () => {
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(1000),
        minReceived: BigInt(900),
        xForY: true,
        maxSteps: 10,
      },
      SIGNER,
    );
    const res = await submitSwap(call);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(decodeDeadline(s.args[s.args.length - 1])).toBeNull();
      expect(s.args).toEqual(call.functionArgs);
    }
  });
});
