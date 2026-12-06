import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// The router deadline a freshly prepared call would carry. Computed inline
// (not imported from wallet.ts) so this suite also runs against the pre-fix
// code, where wallet.ts does not export txDeadline: the red run must fail on
// the stale-deadline behaviour itself, not on a missing export.
const txDeadline = (nowMs = Date.now()): number =>
  Math.floor(nowMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

// ---------------------------------------------------------------------------
// A simulated chain for the replace-by-fee deadline problem (PR #14).
//
// Signing and broadcasting are stubbed, but everything between the real call
// builders and makeContractCall is the real code path (builders ->
// signAndBroadcast / broadcastLiquidity -> submitWithConfirmation), and the
// tx-status seam (fetchJson, used by getTransaction) is answered by a small
// chain model:
//
//   - every status poll advances the chain clock by POLL_STEP_SEC;
//   - a broadcast carries the router deadline that was actually signed;
//   - a tx's fate is sealed at broadcast: if its fee clears the chain's fee
//     floor (a stuck low-fee tx is exactly why bumps exist) it mines
//     MINE_DELAY_SEC later -- as success when that moment is still inside
//     its signed deadline, or as abort_by_response (ERR_DEADLINE_PASSED)
//     when the deadline had already passed by then, which is the incident
//     PR #14 fixed. A below-floor tx never mines; once chain time passes
//     its deadline the mempool drops it (dropped_replace_by_fee);
//   - broadcasting a replacement drops the older same-nonce txs.
//
// On the pre-fix code (ea8e689) every resubmit re-signs the prepare-time
// deadline, so the bumps land after that deadline has passed and the chain
// model aborts them: the success scenarios below fail there and pass on the
// fixed code. Each scenario also asserts there is exactly one terminal
// outcome: submitWithConfirmation returns once, and at most one broadcast
// ever reaches success.
// ---------------------------------------------------------------------------

const POLL_STEP_SEC = 20;

const MINE_DELAY_SEC = 10;

interface SimTx {
  txid: string;
  deadlineSec: number;
  fee: bigint;
  nonce: number;
  // Fate sealed at broadcast: 'success' | 'abort_by_response' lands at
  // outcomeAtSec; 'never' means the fee never clears the floor.
  outcome: 'success' | 'abort_by_response' | 'never';
  outcomeAtSec: number;
  status: 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';
}

const chain = {
  skewSec: 0,
  feeFloor: BigInt(112_500),
  lookupFailures: 0,
  failBroadcasts: new Set<number>(),
  txs: new Map<string, SimTx>(),
  broadcastCount: 0,
};

const signs: { atMs: number; args: unknown[]; fee: bigint; nonce: number }[] = [];

const chainNowSec = (): number => Math.floor(Date.now() / 1000) + chain.skewSec;

const digNumber = (x: unknown): number => {
  if (typeof x === 'bigint') return Number(x);
  if (typeof x === 'number') return x;
  if (x && typeof x === 'object' && 'value' in x) return digNumber((x as { value: unknown }).value);
  return NaN;
};

// The router deadline is the trailing (optional uint) argument of every call
// these builders produce, with or without the fix.
const deadlineOf = (args: unknown[]): number => digNumber(args[args.length - 1]);

const registerBroadcast = (signIndex: number): { txid: string } => {
  chain.broadcastCount += 1;
  if (chain.failBroadcasts.has(chain.broadcastCount)) {
    throw new Error('ConflictingNonceInMempool: nonce already used by a confirmed tx');
  }
  const sign = signs[signIndex];
  const txid = chain.broadcastCount.toString(16).padStart(64, '0');
  // Settle older same-nonce txs first: one whose mining moment has already
  // passed has mined (it cannot be replaced any more); the rest are dropped
  // by the replacement. A settled success consumes the nonce, so this
  // broadcast then fails exactly like a real conflicting-nonce resubmit.
  for (const tx of chain.txs.values()) {
    if (tx.nonce !== sign.nonce || tx.status !== 'pending') continue;
    if (tx.outcome !== 'never' && chainNowSec() >= tx.outcomeAtSec) tx.status = tx.outcome;
    else tx.status = 'dropped_replace_by_fee';
  }
  if ([...chain.txs.values()].some((tx) => tx.nonce === sign.nonce && tx.status === 'success')) {
    throw new Error('ConflictingNonceInMempool: nonce already used by a confirmed tx');
  }
  const deadlineSec = deadlineOf(sign.args);
  const mineAtSec = chainNowSec() + MINE_DELAY_SEC;
  const outcome =
    sign.fee < chain.feeFloor ? 'never' : mineAtSec <= deadlineSec ? 'success' : 'abort_by_response';
  chain.txs.set(txid, {
    txid,
    deadlineSec,
    fee: sign.fee,
    nonce: sign.nonce,
    outcome,
    outcomeAtSec: mineAtSec,
    status: 'pending',
  });
  return { txid };
};

const recordSign = (opts: { functionArgs: unknown[]; fee?: bigint | number; nonce?: bigint | number }) => {
  signs.push({
    atMs: Date.now(),
    args: opts.functionArgs,
    fee: BigInt(opts.fee ?? 0),
    nonce: Number(opts.nonce ?? 0),
  });
  return { __signIndex: signs.length - 1 };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee?: bigint; nonce?: bigint }) => recordSign(opts),
    broadcastTransaction: async (arg: { transaction: { __signIndex: number } }) =>
      registerBroadcast(arg.transaction.__signIndex),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee?: bigint; nonce?: bigint }) => recordSign(opts),
    broadcastTransaction: async (tx: { __signIndex: number }) => registerBroadcast(tx.__signIndex),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      if (chain.lookupFailures > 0) {
        chain.lookupFailures -= 1;
        vi.setSystemTime(Date.now() + POLL_STEP_SEC * 1000);
        throw new Error('503 status lookup unavailable');
      }
      const txid = url.split('/tx/').pop()?.replace(/^0x/, '') ?? '';
      const tx = chain.txs.get(txid);
      if (!tx) {
        vi.setSystemTime(Date.now() + POLL_STEP_SEC * 1000);
        return { tx_status: 'pending' };
      }
      // Polling a still-pending tx is where the waiting happens; a tx whose
      // fate is already visible answers instantly.
      vi.setSystemTime(Date.now() + (tx.status === 'pending' ? POLL_STEP_SEC : 5) * 1000);
      if (tx.status === 'pending') {
        if (tx.outcome !== 'never' && chainNowSec() >= tx.outcomeAtSec) tx.status = tx.outcome;
        else if (tx.outcome === 'never' && chainNowSec() > tx.deadlineSec) {
          tx.status = 'dropped_replace_by_fee';
        }
      }
      return { tx_status: tx.status };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineAt = (signTimeMs: number): number => Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: txDeadline() },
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
      deadline: txDeadline(),
    },
    SIGNER,
  );

const withdrawCall = (bins: { binId: number; amount: bigint; minX: bigint; minY: bigint }[]) =>
  buildWithdrawLiquidityCall(pool(), bins, SIGNER, { deadline: txDeadline() });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  chain.skewSec = 0;
  chain.feeFloor = BigInt(112_500);
  chain.lookupFailures = 0;
  chain.failBroadcasts = new Set();
  chain.txs = new Map();
  chain.broadcastCount = 0;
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

// Invariants every broadcast of one submission must satisfy, on any path.
const expectBroadcastInvariants = (preparedArgs: unknown[]) => {
  expect(signs.length).toBeGreaterThan(0);
  for (const s of signs) {
    // Each broadcast's deadline is its own sign time + TTL, and still in the
    // future when signed.
    expect(deadlineOf(s.args)).toBe(deadlineAt(s.atMs));
    expect(deadlineOf(s.args)).toBeGreaterThan(Math.floor(s.atMs / 1000));
    // Nonce never changes across replacements.
    expect(s.nonce).toBe(signs[0].nonce);
    // Nothing but the deadline slot and the fee may change: amounts,
    // min-outs / min-dlp, bin tolerance and every other argument are
    // byte-identical to the prepared call.
    expect(s.args.slice(0, -1)).toEqual(preparedArgs.slice(0, -1));
  }
  // Fees strictly increase and never exceed the cap.
  for (let i = 1; i < signs.length; i++) expect(signs[i].fee).toBeGreaterThan(signs[i - 1].fee);
  for (const s of signs) expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
};

const expectSingleTerminalOutcome = () => {
  const successes = [...chain.txs.values()].filter((t) => t.status === 'success');
  expect(successes.length).toBeLessThanOrEqual(1);
};

describe('fee bumps under a simulated chain clock', () => {
  it('add liquidity: stuck original is replaced twice, the live-deadline bump mines', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'sim add',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2, fee: BigInt(112_500) });
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500)]);
    expectBroadcastInvariants(call.functionArgs);
    expectSingleTerminalOutcome();
  });

  it('swap: the signAndBroadcast path re-stamps too', async () => {
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 9, fee }),
      BigInt(50_000),
      'sim swap',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expectBroadcastInvariants(call.functionArgs);
    expectSingleTerminalOutcome();
  });

  it('small withdrawal: one bin through the full submit path', async () => {
    const call = withdrawCall([{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }]);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 11, fee }),
      BigInt(50_000),
      'sim withdraw small',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expectBroadcastInvariants(call.functionArgs);
    expectSingleTerminalOutcome();
  });

  it('large withdrawal: many bins do not resurrect the deadline problem', async () => {
    const bins = Array.from({ length: 20 }, (_, i) => ({
      binId: 490 + i,
      amount: BigInt(1_000_000),
      minX: BigInt(900_000),
      minY: BigInt(900_000),
    }));
    const call = withdrawCall(bins);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 13, fee }),
      BigInt(50_000),
      'sim withdraw large',
    );
    // The fix re-stamps at sign time, independent of how many bins the call
    // carries, so a large withdrawal behaves exactly like a small one.
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expectBroadcastInvariants(call.functionArgs);
    expectSingleTerminalOutcome();
  });

  it('chain clock ahead of the local clock: bumps still land inside their own window', async () => {
    chain.skewSec = 90; // the chain is 90 s ahead of this process's clock
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 15, fee }),
      BigInt(50_000),
      'sim skew',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expectBroadcastInvariants(call.functionArgs);
    expectSingleTerminalOutcome();
  });

  it('status lookups fail partway through polling, then recover, and the bump that follows still lands', async () => {
    chain.lookupFailures = 3; // the first 3 status reads throw (getTransaction -> null)
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 17, fee }),
      BigInt(50_000),
      'sim lookup failure',
    );
    // Lookup failures are treated as "still pending", never as a terminal
    // failure, and each one still costs polling time -- so by the time
    // lookups recover, the stuck original has timed out and the submission
    // is into its bumps. The bump that finally clears the fee floor must
    // carry its own fresh deadline: on the pre-fix code it re-signs the
    // prepare-time deadline instead and aborts on-chain.
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2, fee: BigInt(112_500) });
    expectBroadcastInvariants(call.functionArgs);
    expectSingleTerminalOutcome();
    expect([...chain.txs.values()].filter((t) => t.status === 'success')).toHaveLength(1);
  });

  it('the original confirms while a bump is being prepared: resubmit failure still reports success', async () => {
    chain.feeFloor = BigInt(50_000);
    chain.lookupFailures = 6; // the original mines during window 1 but no lookup sees it;
    // when the bump is broadcast, the chain model settles the original and the
    // resubmit fails on the used nonce, like a real conflicting-nonce error.
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 19, fee }),
      BigInt(50_000),
      'sim confirm during bump',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${[...chain.txs.keys()][0]}`);
    // The bump was still signed before its broadcast failed on the used
    // nonce, so it counts for the deadline invariant: pre-fix it carries
    // the prepare-time deadline, not its own sign time + TTL.
    expectBroadcastInvariants(call.functionArgs);
    expectSingleTerminalOutcome();
  });

  it('fee-cap exhaustion: fees stop at the cap and the outcome is a single timeout', async () => {
    chain.feeFloor = BigInt(200_000); // above MAX_TX_FEE_USTX: nothing can ever mine
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 21, fee }),
      BigInt(50_000),
      'sim cap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(signs.map((s) => s.fee)).toEqual([
      BigInt(50_000),
      BigInt(75_000),
      BigInt(112_500),
      BigInt(150_000),
    ]);
    expectBroadcastInvariants(call.functionArgs);
    expect([...chain.txs.values()].filter((t) => t.status === 'success')).toHaveLength(0);
  });
});
