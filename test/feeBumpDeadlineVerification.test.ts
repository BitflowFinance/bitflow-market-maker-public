import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of PR #14 (49d5276) against the pre-fix code (ea8e689).
//
// Only the network boundary is mocked. makeContractCall (v6 + v7) captures what
// each broadcast actually signs; broadcastTransaction registers the signed tx in
// a simulated mempool; the tx-status lookups behind submitWithConfirmation read
// a simulated chain whose clock can be skewed against the wall clock the kit
// stamps deadlines from. The simulated router follows the on-chain rule the fix
// is about: a tx mined once stacks-block-time passes the deadline in its signed
// args is mined as abort_by_response (ERR_DEADLINE_PASSED, u5009) and still
// consumes the nonce and the fee.
//
// Miner model per scenario: at `includeAtChainSec` the miner includes one
// mempool version ('oldest' = the original, 'newest' = the latest replacement);
// the outcome is decided by the chain time AT INCLUSION. `revealLagSec` models
// indexer lag: an included tx only becomes visible to status lookups later.

interface Sign {
  wallMs: number;
  args: unknown[];
  fee: bigint;
  nonce: unknown;
  postConditions: unknown;
}

interface MempoolTx {
  txid: string;
  signIndex: number;
  deadlineSec: number;
  includedAtSec: number | null;
  status: 'pending' | 'success' | 'abort_by_response';
}

const signs: Sign[] = [];
const mempool: MempoolTx[] = [];
let terminalOutcomes = 0;

const sim = {
  skewSec: 0,
  includeAtChainSec: Number.POSITIVE_INFINITY,
  pick: 'newest' as 'oldest' | 'newest',
  revealLagSec: 0,
  failLookups: 0,
  lookups: 0,
};

const chainNowSec = (): number => Math.floor(Date.now() / 1000) + sim.skewSec;

const readDeadline = (arg: unknown): number => {
  let v: unknown = arg;
  while (v !== null && typeof v === 'object' && 'value' in v && typeof (v as { value: unknown }).value === 'object') {
    v = (v as { value: unknown }).value;
  }
  const inner = (v as { value?: unknown })?.value ?? v;
  return Number(inner);
};

const registerBroadcast = (signIndex: number): string => {
  const txid = `tx${signIndex}`;
  mempool.push({
    txid,
    signIndex,
    deadlineSec: readDeadline(signs[signIndex].args[signs[signIndex].args.length - 1]),
    includedAtSec: null,
    status: 'pending',
  });
  return txid.padStart(64, '0');
};

const captureSign = (opts: { functionArgs: unknown[]; fee?: unknown; nonce?: unknown; postConditions?: unknown }): number => {
  signs.push({
    wallMs: Date.now(),
    args: opts.functionArgs,
    fee: BigInt(opts.fee as bigint),
    nonce: opts.nonce,
    postConditions: opts.postConditions,
  });
  return signs.length - 1;
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee?: unknown; nonce?: unknown; postConditions?: unknown }) => ({
      signIndex: captureSign(opts),
    }),
    broadcastTransaction: async ({ transaction }: { transaction: { signIndex: number } }) => ({
      txid: registerBroadcast(transaction.signIndex),
    }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee?: unknown; nonce?: unknown; postConditions?: unknown }) => ({
      signIndex: captureSign(opts),
    }),
    broadcastTransaction: async (tx: { signIndex: number }) => ({ txid: registerBroadcast(tx.signIndex) }),
  };
});

// Every status lookup advances the wall clock 61s, so a 120s confirmation
// window takes ~2 lookups — the same discrete stepping as test/txDeadline.
const POLL_STEP_MS = 61_000;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      sim.lookups += 1;
      if (sim.failLookups > 0) {
        sim.failLookups -= 1;
        throw new Error('simulated status lookup failure');
      }
      const raw = url.split('/tx/')[1] ?? '';
      const txid = raw.replace(/^0x/, '').replace(/^0+(?=tx)/, '');
      const tx = mempool.find((m) => m.txid === txid);
      if (!tx) return { tx_status: 'pending' };
      // Inclusion: once chain time reaches the miner's slot, include the picked
      // version if it is still pending. The deadline is judged at inclusion.
      if (tx.includedAtSec === null && chainNowSec() >= sim.includeAtChainSec) {
        const candidate =
          sim.pick === 'oldest'
            ? mempool.find((m) => m.status === 'pending')
            : [...mempool].reverse().find((m) => m.status === 'pending');
        if (candidate) {
          candidate.includedAtSec = sim.includeAtChainSec;
          candidate.status = sim.includeAtChainSec > candidate.deadlineSec ? 'abort_by_response' : 'success';
          terminalOutcomes += 1;
        }
      }
      if (tx.includedAtSec !== null && chainNowSec() >= tx.includedAtSec + sim.revealLagSec) {
        return { tx_status: tx.status };
      }
      return { tx_status: 'pending' };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const T0_SEC = Math.floor(T0 / 1000);
const TTL = 120;
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = (): number => T0_SEC + TTL;
const stampAt = (wallMs: number): number => Math.floor(wallMs / 1000) + TTL;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
  );

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 480 + i,
      amount: BigInt(10_000 + i),
      minX: BigInt(900 + i),
      minY: BigInt(800 + i),
    })),
    SIGNER,
    { deadline: preparedDeadline() },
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

const expectFreshStampsAndStableCall = (deadlineIndex: number): void => {
  for (const s of signs) {
    // Every signature — original and every bump — carries deadline = its own
    // sign time + TTL, never the deadline stamped at prepare time.
    expect(readDeadline(s.args[deadlineIndex])).toBe(stampAt(s.wallMs));
  }
  const first = signs[0];
  for (const s of signs) {
    expect(s.nonce).toEqual(first.nonce);
    expect(s.postConditions).toEqual(first.postConditions);
    // Amounts, slippage bounds and every other argument are byte-identical;
    // only the deadline slot may move.
    expect(s.args.slice(0, deadlineIndex)).toEqual(first.args.slice(0, deadlineIndex));
    expect(s.args.length).toBe(first.args.length);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  mempool.length = 0;
  terminalOutcomes = 0;
  Object.assign(sim, {
    skewSec: 0,
    includeAtChainSec: Number.POSITIVE_INFINITY,
    pick: 'newest',
    revealLagSec: 0,
    failLookups: 0,
    lookups: 0,
  });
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

describe('fee-bump deadline verification (PR #14)', () => {
  it('add-liquidity: original + all 3 bumps re-stamp the deadline; nonce, amounts, slippage, post-conditions and the fee cap never change', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify add',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs).toHaveLength(4);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    expectFreshStampsAndStableCall(call.functionArgs.length - 1);
    expect(terminalOutcomes).toBe(0);
  });

  it('swap: the original confirming while a bump is in flight resolves exactly once, to the original', async () => {
    const call = swapCall();
    // Mined at chain T0+100 (inside its deadline) but only visible to status
    // lookups from T0+150, after the first bump has already been broadcast.
    sim.includeAtChainSec = T0_SEC + 100;
    sim.pick = 'oldest';
    sim.revealLagSec = 50;

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify swap',
    );

    expect(signs).toHaveLength(2); // original + 1 bump in flight
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toContain('tx0'); // the original, not the bump
    expect(terminalOutcomes).toBe(1); // zero duplicate terminal outcomes
    expectFreshStampsAndStableCall(call.functionArgs.length - 1);
  });

  it('small withdrawal (1 bin): mined inside the first window, no bump needed', async () => {
    const call = withdrawCall(1);
    sim.includeAtChainSec = T0_SEC + 30;
    sim.pick = 'oldest';

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify small withdraw',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(terminalOutcomes).toBe(1);
    expectFreshStampsAndStableCall(call.functionArgs.length - 1);
  });

  it('large withdrawal (40 bins): the replacement is mined after the original deadline — the re-stamped deadline is what saves it', async () => {
    const call = withdrawCall(40);
    // The miner includes the newest mempool version at chain T0+150: past the
    // original's deadline (T0+120), inside the first bump's fresh window.
    sim.includeAtChainSec = T0_SEC + 150;
    sim.pick = 'newest';

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify large withdraw',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toContain('tx1'); // the bump, not the original
    expect(terminalOutcomes).toBe(1);
    expectFreshStampsAndStableCall(call.functionArgs.length - 1);
  });

  it('large withdrawal (40 bins): if the miner includes the STALE original after its deadline, the operation still aborts — the fix cannot recall a signed tx', async () => {
    const call = withdrawCall(40);
    sim.includeAtChainSec = T0_SEC + 150;
    sim.pick = 'oldest';

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify large withdraw stale',
    );

    // The bump itself was signed correctly with a fresh deadline...
    expect(signs).toHaveLength(2);
    expect(readDeadline(signs[1].args[call.functionArgs.length - 1])).toBe(stampAt(signs[1].wallMs));
    // ...but the original was mined at T0+150 against its T0+120 deadline, so
    // the nonce is consumed by an abort and the bump can never land.
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1 });
    expect(res.txId).toContain('tx0');
    expect(terminalOutcomes).toBe(1);
  });

  it('clock skew: with the signer wall clock 180s behind chain time, even freshly re-stamped deadlines are born expired on-chain', async () => {
    const call = addCall();
    sim.skewSec = 180; // chain time runs 180s ahead of the signer's wall clock
    sim.includeAtChainSec = T0_SEC + 180 + 150; // mined 150 wall-seconds in
    sim.pick = 'newest';

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify skew',
    );

    expect(signs).toHaveLength(2);
    // The stamp logic does exactly what PR #14 promises — deadline = wall sign
    // time + TTL on every signature...
    for (const s of signs) {
      expect(readDeadline(s.args[call.functionArgs.length - 1])).toBe(stampAt(s.wallMs));
    }
    // ...but every stamp is below chain time when mined, because the fix reads
    // the wall clock and never chain time. The problem recurs under skew.
    const mined = mempool.find((m) => m.includedAtSec !== null);
    expect(mined).toBeDefined();
    expect(mined!.deadlineSec).toBeLessThan(mined!.includedAtSec as number);
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response' });
    expect(terminalOutcomes).toBe(1);
  });

  it('status lookup failures are treated as pending, and the tx still resolves on the bump', async () => {
    const call = swapCall();
    sim.failLookups = 3; // lookups throw -> getTransaction returns null -> pending
    sim.includeAtChainSec = T0_SEC + 200;
    sim.pick = 'newest';

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'verify lookup failure',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(terminalOutcomes).toBe(1);
    expectFreshStampsAndStableCall(call.functionArgs.length - 1);
  });

  it('cap exhaustion: bumps stop at MAX_TX_FEE_USTX and report timeout_max_fee instead of exceeding the cap', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(140_000),
      'verify cap',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(150_000) });
    expect(signs.map((s) => s.fee)).toEqual([BigInt(140_000), BigInt(150_000)]);
    expectFreshStampsAndStableCall(call.functionArgs.length - 1);
  });
});
