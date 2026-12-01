// Independent verification of PR #14 (re-stamp the router deadline on every sign)
// with a simulated chain clock.
//
// What is simulated here, and what is real:
// - REAL: the kit's own code — call builders, signAndBroadcast, broadcastLiquidity
//   and the full submitWithConfirmation replace-by-fee loop. Only signing and
//   broadcasting are stubbed (no keys, no network), exactly as in txDeadline.test.ts.
// - SIMULATED: a chain with its own clock (chain time = wall time + skew). It
//   models the two checks the on-chain routers actually enforce, verified against
//   the deployed contracts (dlmm-liquidity-router-v-1-2 and
//   dlmm-swap-router-v-1-2, read from api.hiro.so):
//     * deadline:  stacks-block-time <= deadline, else ERR_DEADLINE_PASSED
//       (u5009 liquidity / u2012 swap). The deadline is an absolute timestamp,
//       so it is judged in CHAIN time, while the kit stamps it from WALL time.
//     * minimums:  per-bin min-x/min-y enforced by the DLMM core on every bin of
//       a withdraw (the call is atomic: one bin breaching kills the whole tx),
//       plus the router-level total minimums, and the swap's min-received
//       (u2003). All minimums are prepare-time values; the simulated chain
//       moves reserves between prepare and mine time by a configured drift.
// - NOT simulated: bin math, mempool fee dynamics, block production. Mining only
//   happens when a test schedules it, so "pending" is deterministic.
//
// The tests use only APIs present in BOTH the old code (ea8e689) and the fix
// (49d5276), and read the deadline from the trailing function argument instead
// of relying on `deadlineArgIndex`, so the same file runs red on the old code
// and green on the fix.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import {
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// ---------------------------------------------------------------------------
// Clarity-value decoding (v6 uses numeric type tags, v7 string tags)
// ---------------------------------------------------------------------------

const cvType = (cv: any): string | number | undefined => cv?.type;
const isSome = (cv: any): boolean => cvType(cv) === 'some' || cvType(cv) === 10;
const isNone = (cv: any): boolean => cvType(cv) === 'none' || cvType(cv) === 9;
const asUint = (cv: any): bigint | null => {
  if (!cv) return null;
  if (cvType(cv) === 'uint' || cvType(cv) === 1) return BigInt(cv.value);
  if (isSome(cv)) return asUint(cv.value);
  return null;
};
const asList = (cv: any): any[] | null =>
  cvType(cv) === 'list' || cvType(cv) === 11 ? (cv.value as any[]) : null;
const asTuple = (cv: any): Record<string, any> | null =>
  cvType(cv) === 'tuple' || cvType(cv) === 12 ? (cv.value as Record<string, any>) : null;

// The router deadline is always the trailing (optional uint) argument.
const readDeadline = (args: any[]): number | null => {
  const last = args[args.length - 1];
  if (isNone(last)) return null;
  const d = asUint(last);
  return d === null ? null : Number(d);
};

// ---------------------------------------------------------------------------
// Simulated chain
// ---------------------------------------------------------------------------

type ChainStatus =
  | 'pending'
  | 'success'
  | 'abort_by_response'
  | 'abort_by_post_condition'
  | 'dropped_replace_by_fee';

interface SimTx {
  id: string;
  nonce: number;
  fee: bigint;
  functionName: string;
  kind: 'add' | 'swap' | 'withdraw';
  deadlineSec: number | null;
  perBinMins: { minX: bigint; minY: bigint }[];
  totalMinX: bigint;
  totalMinY: bigint;
  minReceived: bigint | null;
  status: ChainStatus;
  abortReason: string | null;
  // Chain time (seconds) at which the tx was mined, for deadline assertions.
  minedAtChainSec: number | null;
}

interface SignRecord {
  atMs: number;
  functionName: string;
  args: any[];
  nonce: number | bigint;
  fee: bigint;
  postConditions: unknown[];
}

const POLL_STEP_MS = 61_000;
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);
const saved = { ...CONFIG };

class SimChain {
  skewMs: number;
  chainTimeMs: number;
  txs: SimTx[] = [];
  terminals: { txId: string; status: string; reason: string | null }[] = [];
  events: { atWallMs: number; fn: () => void; done: boolean }[] = [];
  withdrawDriftsBps: number[] = [];
  swapDriftBps = 0;
  lookupFailures = 0;
  beforeBroadcast: ((tx: SimTx) => void) | null = null;
  private nextTx = 0;

  constructor(skewMs: number) {
    this.skewMs = skewMs;
    this.chainTimeMs = T0 + skewMs;
  }

  chainNowSec(): number {
    return Math.floor(this.chainTimeMs / 1000);
  }

  // Called on every status lookup: both clocks move together, keeping the skew.
  advance(ms: number): void {
    this.chainTimeMs += ms;
    for (const e of this.events) {
      if (!e.done && Date.now() >= e.atWallMs) {
        e.done = true;
        e.fn();
      }
    }
  }

  scheduleAt(atWallMs: number, fn: () => void): void {
    this.events.push({ atWallMs, fn, done: false });
  }

  private buildTx(sign: SignRecord): SimTx {
    const args = sign.args;
    const fn = sign.functionName;
    const kind: SimTx['kind'] = fn.includes('withdraw')
      ? 'withdraw'
      : fn.includes('swap')
        ? 'swap'
        : 'add';
    let perBinMins: { minX: bigint; minY: bigint }[] = [];
    let totalMinX = BigInt(0);
    let totalMinY = BigInt(0);
    let minReceived: bigint | null = null;
    if (kind === 'withdraw') {
      const positions = asList(args[0]) ?? [];
      perBinMins = positions.map((p) => {
        const d = asTuple(p) ?? {};
        return {
          minX: asUint(d['min-x-amount']) ?? BigInt(0),
          minY: asUint(d['min-y-amount']) ?? BigInt(0),
        };
      });
      totalMinX = asUint(args[3]) ?? BigInt(0);
      totalMinY = asUint(args[4]) ?? BigInt(0);
    }
    if (kind === 'swap') minReceived = asUint(args[4]);
    return {
      id: `0x${(++this.nextTx).toString(16).padStart(64, '0')}`,
      nonce: Number(sign.nonce),
      fee: sign.fee,
      functionName: fn,
      kind,
      deadlineSec: readDeadline(args),
      perBinMins,
      totalMinX,
      totalMinY,
      minReceived,
      status: 'pending',
      abortReason: null,
      minedAtChainSec: null,
    };
  }

  // Models mempool RBF: a same-nonce broadcast supersedes pending txs, and a
  // broadcast for an already-mined nonce is rejected (the kit's resubmit path
  // depends on this throwing so it can re-check the original).
  submit(sign: SignRecord): string {
    const tx = this.buildTx(sign);
    // The hook models "the original confirms in the gap": it only applies to
    // a re-broadcast, never to the first broadcast of a nonce.
    if (this.beforeBroadcast && this.txs.length > 0) {
      const hook = this.beforeBroadcast;
      this.beforeBroadcast = null;
      hook(tx);
    }
    const mined = this.txs.find(
      (t) => t.nonce === tx.nonce && (t.status === 'success' || t.status.startsWith('abort')),
    );
    if (mined) throw new Error(`broadcast failed: nonce ${tx.nonce} already used by ${mined.id}`);
    for (const t of this.txs) {
      if (t.nonce === tx.nonce && t.status === 'pending') t.status = 'dropped_replace_by_fee';
    }
    this.txs.push(tx);
    return tx.id;
  }

  // Mines a tx applying the routers' real checks at the CURRENT chain time:
  // deadline first (stacks-block-time), then the prepare-time minimums against
  // reserves drifted by the configured basis points. Integer math throughout:
  // expected = min / (1 - slippage), realized = expected * (1 + drift).
  mine(txId: string): void {
    const tx = this.txs.find((t) => t.id === txId);
    if (!tx || tx.status !== 'pending') return;
    const nowSec = this.chainNowSec();
    let status: ChainStatus = 'success';
    let reason: string | null = null;
    if (tx.deadlineSec !== null && nowSec > tx.deadlineSec) {
      status = 'abort_by_response';
      reason = tx.kind === 'swap' ? 'ERR_DEADLINE_PASSED u2012' : 'ERR_DEADLINE_PASSED u5009';
    } else if (tx.kind === 'withdraw') {
      const slipBps = BigInt(CONFIG.LIQUIDITY_SLIPPAGE_BPS);
      const denom = BigInt(10000) - slipBps;
      const realized = (min: bigint, i: number): bigint =>
        ((min * BigInt(10000)) / denom) * BigInt(10000 + (this.withdrawDriftsBps[i] ?? 0)) / BigInt(10000);
      for (let i = 0; i < tx.perBinMins.length; i++) {
        if (realized(tx.perBinMins[i].minX, i) < tx.perBinMins[i].minX) {
          status = 'abort_by_response';
          reason = 'ERR_MINIMUM_X_AMOUNT u5002';
          break;
        }
        if (realized(tx.perBinMins[i].minY, i) < tx.perBinMins[i].minY) {
          status = 'abort_by_response';
          reason = 'ERR_MINIMUM_Y_AMOUNT u5003';
          break;
        }
      }
      if (status === 'success') {
        const totalX = tx.perBinMins.reduce((s, m, i) => s + realized(m.minX, i), BigInt(0));
        const totalY = tx.perBinMins.reduce((s, m, i) => s + realized(m.minY, i), BigInt(0));
        if (totalX < tx.totalMinX) {
          status = 'abort_by_response';
          reason = 'ERR_MINIMUM_X_AMOUNT u5002';
        } else if (totalY < tx.totalMinY) {
          status = 'abort_by_response';
          reason = 'ERR_MINIMUM_Y_AMOUNT u5003';
        }
      }
    } else if (tx.kind === 'swap' && tx.minReceived !== null) {
      const slipBps = BigInt(CONFIG.SWAP_SLIPPAGE_BPS);
      const expected = (tx.minReceived * BigInt(10000)) / (BigInt(10000) - slipBps);
      const realized = (expected * BigInt(10000 + this.swapDriftBps)) / BigInt(10000);
      if (realized < tx.minReceived) {
        status = 'abort_by_response';
        reason = 'ERR_MINIMUM_RECEIVED u2003';
      }
    }
    tx.status = status;
    tx.abortReason = reason;
    tx.minedAtChainSec = nowSec;
    this.terminals.push({ txId, status, reason });
  }

  statusOf(txId: string): string | null {
    return this.txs.find((t) => t.id === txId)?.status ?? null;
  }

  lastTx(): SimTx | undefined {
    return this.txs[this.txs.length - 1];
  }

  // Exactly one tx per nonce may reach a terminal state, and the kit must
  // report exactly that one outcome — never two.
  assertSingleTerminalOutcome(): void {
    expect(this.terminals).toHaveLength(1);
    const mined = this.txs.filter((t) => t.status === 'success' || t.status.startsWith('abort'));
    expect(mined).toHaveLength(1);
    expect(mined[0].id).toBe(this.terminals[0].txId);
  }
}

// ---------------------------------------------------------------------------
// Mocks: signing + broadcast stubbed, status lookups answered by the sim chain
// ---------------------------------------------------------------------------

const signs: SignRecord[] = [];
let chain: SimChain | null = null;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionName: string;
      functionArgs: unknown[];
      nonce: number | bigint;
      fee: bigint;
      postConditions: unknown[];
    }) => {
      signs.push({
        atMs: Date.now(),
        functionName: opts.functionName,
        args: opts.functionArgs as any[],
        nonce: opts.nonce,
        fee: opts.fee,
        postConditions: opts.postConditions,
      });
      return {};
    },
    broadcastTransaction: async () => ({ txid: chain!.submit(signs[signs.length - 1]).slice(2) }),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: {
      functionName: string;
      functionArgs: unknown[];
      nonce: number | bigint;
      fee: bigint;
      postConditions: unknown[];
    }) => {
      signs.push({
        atMs: Date.now(),
        functionName: opts.functionName,
        args: opts.functionArgs as any[],
        nonce: opts.nonce,
        fee: opts.fee,
        postConditions: opts.postConditions,
      });
      return {};
    },
    broadcastTransaction: async () => ({ txid: chain!.submit(signs[signs.length - 1]).slice(2) }),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      // Every status lookup moves both clocks forward, like txDeadline.test.ts.
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      chain!.advance(POLL_STEP_MS);
      if (chain!.lookupFailures > 0) {
        chain!.lookupFailures--;
        throw new Error('simulated Hiro 500');
      }
      const m = url.match(/\/tx\/(0x[0-9a-fA-F]+)/);
      const tx = m ? chain!.txs.find((t) => t.id === m[1]) : undefined;
      if (!tx) return null;
      return { tx_status: tx.status };
    },
  };
});

// ---------------------------------------------------------------------------
// Call builders (deadline stamped at prepare time, as the kit does)
// ---------------------------------------------------------------------------

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const deadlineNow = (): number => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;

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
      deadline: deadlineNow(),
    },
  );

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 500 + i,
      amount: BigInt(1000),
      minX: BigInt(990),
      minY: BigInt(990),
    })),
    SIGNER,
    { deadline: deadlineNow() },
  );

const swapCall = () =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1000),
      minReceived: BigInt(990),
      xForY: true,
      maxSteps: 10,
      deadline: deadlineNow(),
    },
    SIGNER,
  );

const ctx = (fee: bigint) => ({ address: SIGNER, nonce: 7, fee });

// ---------------------------------------------------------------------------
// Shared assertions
// ---------------------------------------------------------------------------

// Every signature carries deadline = its own sign time + configured TTL.
const expectFreshDeadlines = (count: number): void => {
  expect(signs).toHaveLength(count);
  for (const s of signs) {
    const d = readDeadline(s.args);
    expect(d).toBe(Math.floor(s.atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    expect(d).toBeGreaterThan(Math.floor(s.atMs / 1000));
  }
};

// Nothing but the deadline slot may change across re-signs: same nonce, same
// amounts/slippage (all args but the last), same post-conditions, and the fee
// progression 0.05 -> 0.075 -> 0.1125 -> 0.15 STX capped at MAX_TX_FEE_USTX.
const expectCallUnchanged = (preparedArgs: unknown[], preparedPcs: unknown[]): void => {
  for (const s of signs) {
    expect(s.args.slice(0, -1)).toEqual(preparedArgs.slice(0, -1));
    expect(s.postConditions).toEqual(preparedPcs);
    expect(BigInt(s.nonce)).toBe(BigInt(7));
    expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
  }
  expect(signs.map((s) => s.fee)).toEqual([
    BigInt(50_000),
    BigInt(75_000),
    BigInt(112_500),
    BigInt(150_000),
  ]);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  chain = new SimChain(0);
  signs.length = 0;
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
    LIQUIDITY_SLIPPAGE_BPS: 100,
    SWAP_SLIPPAGE_BPS: 100,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe('fee-bump deadline: original + 3 bumps through submitWithConfirmation', () => {
  it('add-liquidity: every bump re-stamps the deadline; the call is otherwise unchanged', async () => {
    const call = addCall();
    const preparedDeadline = readDeadline(call.functionArgs);

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test add',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(4);
    expectCallUnchanged(call.functionArgs, call.postConditions);
    // Without the fix every bump re-signed preparedDeadline, which had already
    // passed by the time the first replacement went out.
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline as number);
    expect(chain!.terminals).toHaveLength(0);
  });

  it('swap: every bump re-stamps the deadline; the call is otherwise unchanged', async () => {
    const call = swapCall();
    const preparedDeadline = readDeadline(call.functionArgs);

    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, ctx(fee)),
      BigInt(50_000),
      'test swap',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(4);
    expectCallUnchanged(call.functionArgs, call.postConditions);
    expect(signs[1].atMs / 1000).toBeGreaterThan(preparedDeadline as number);
    expect(chain!.terminals).toHaveLength(0);
  });

  it('small withdrawal (1 bin): every bump re-stamps the deadline', async () => {
    const call = withdrawCall(1);

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test withdraw small',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(4);
    expectCallUnchanged(call.functionArgs, call.postConditions);
    expect(chain!.terminals).toHaveLength(0);
  });

  it('large withdrawal (12 bins): every bump re-stamps the deadline', async () => {
    const call = withdrawCall(12);

    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test withdraw large',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expectFreshDeadlines(4);
    expectCallUnchanged(call.functionArgs, call.postConditions);
    expect(chain!.terminals).toHaveLength(0);
  });

  it('large withdrawal mined after the bumps: fails on stale per-bin minimums, not the deadline', async () => {
    // One bin's reserves fall 2% while the rest fall 0.5% (price crossed that
    // bin during the ~7-minute bump window); slippage is 1%, so that bin's
    // prepare-time minimum is no longer met. The call is atomic, so the whole
    // 12-bin withdrawal aborts even though its deadline is fresh.
    chain!.withdrawDriftsBps = [...Array(11).fill(-50), -200];
    chain!.scheduleAt(T0 + 430_000, () => chain!.mine(chain!.lastTx()!.id));

    const call = withdrawCall(12);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test withdraw large mined',
    );

    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 3 });
    expect(res.txId).toBe(chain!.lastTx()!.id);
    // The mined bump's deadline was still in the future in chain time — the
    // failure is the stale minimum (u5002), not the deadline (u5009). On the
    // old code the same run aborts u5009 because the deadline was never
    // re-stamped, so this test is red there.
    const mined = chain!.txs.find((t) => t.id === res.txId)!;
    expect(mined.deadlineSec).toBeGreaterThan(mined.minedAtChainSec as number);
    expect(mined.abortReason).toBe('ERR_MINIMUM_X_AMOUNT u5002');
    chain!.assertSingleTerminalOutcome();
  });

  it('small withdrawal mined after the bumps succeeds once the deadline is fixed', async () => {
    // Same window, same clock, but one bin drifting 0.5% stays inside its 1%
    // slippage: the fresh deadline is enough and the bumped tx confirms.
    chain!.withdrawDriftsBps = [-50];
    chain!.scheduleAt(T0 + 430_000, () => chain!.mine(chain!.lastTx()!.id));

    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test withdraw small mined',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3 });
    expect(res.txId).toBe(chain!.lastTx()!.id);
    chain!.assertSingleTerminalOutcome();
  });
});

describe('fee-bump races and failures', () => {
  it('original confirms while a bump is in flight: reported once, as the original', async () => {
    // Chain runs 10s behind wall time, so the original is still inside its
    // deadline when it mines in the gap between the timeout decision and the
    // resubmit. The resubmit is rejected (nonce used); the kit re-checks and
    // reports the original's success — exactly one terminal outcome.
    chain!.skewMs = -10_000;
    chain!.chainTimeMs = T0 - 10_000;
    chain!.beforeBroadcast = () => {
      chain!.mine(chain!.txs[0].id);
      throw new Error('broadcast failed: nonce already used (race)');
    };

    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test race confirm',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(chain!.txs[0].id);
    expect(signs).toHaveLength(2);
    // The bump was never broadcast, so it can never mine or be reported.
    expect(chain!.txs).toHaveLength(1);
    chain!.assertSingleTerminalOutcome();
  });

  it('original aborts in the gap while a bump is in flight: reported once, as the original', async () => {
    // No skew: by the time the resubmit goes out the original's own deadline
    // has passed in chain time, so it mines as ERR_DEADLINE_PASSED and the
    // kit reports that single outcome instead of a resubmit failure.
    chain!.beforeBroadcast = () => {
      chain!.mine(chain!.txs[0].id);
      throw new Error('broadcast failed: nonce already used (race)');
    };

    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test race abort',
    );

    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1 });
    expect(res.txId).toBe(chain!.txs[0].id);
    expect(chain!.txs[0].abortReason).toBe('ERR_DEADLINE_PASSED u5009');
    expect(chain!.txs).toHaveLength(1);
    chain!.assertSingleTerminalOutcome();
  });

  it('status lookup failures do not break the loop or duplicate outcomes', async () => {
    chain!.lookupFailures = 3; // first three Hiro lookups throw; getTransaction returns null

    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, ctx(fee)),
      BigInt(50_000),
      'test lookup failure',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectFreshDeadlines(4);
    expect(chain!.terminals).toHaveLength(0);
  });

  it('clock skew, chain ahead: even the first broadcast is already expired', async () => {
    // LIMITATION PROBE — passes on the old code too, by design: PR #14 stamps
    // deadlines from the wall clock, but the router judges them against
    // stacks-block-time. With the chain 180s ahead, a deadline of wall-now +
    // 120s is already 60s in the chain's past at sign time, so the first
    // broadcast mines as ERR_DEADLINE_PASSED and no bump can save it.
    chain!.skewMs = 180_000;
    chain!.chainTimeMs = T0 + 180_000;
    chain!.scheduleAt(T0 + 5_000, () => chain!.mine(chain!.txs[0].id));

    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test skew ahead',
    );

    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 0 });
    const mined = chain!.txs[0];
    expect(mined.abortReason).toBe('ERR_DEADLINE_PASSED u5009');
    expect(mined.deadlineSec).toBeLessThan(chain!.chainNowSec());
    chain!.assertSingleTerminalOutcome();
  });

  it('clock skew, chain behind: the bumped tx succeeds, but its window runs long', async () => {
    // Chain 180s behind wall time: the last bump (signed wall T0+427s,
    // deadline T0+547s) mines at wall T0+488s, which is only chain T0+308s —
    // inside its deadline, so it confirms. But the same lag means the tx
    // stayed valid far longer in chain time than the kit intended (the
    // prepare-time price bounds are now ~8 minutes stale). On the old code
    // the bumped tx still carries the T0+120s deadline and aborts.
    chain!.skewMs = -180_000;
    chain!.chainTimeMs = T0 - 180_000;
    chain!.scheduleAt(T0 + 430_000, () => chain!.mine(chain!.lastTx()!.id));

    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(50_000),
      'test skew behind',
    );

    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3 });
    const mined = chain!.txs.find((t) => t.id === res.txId)!;
    expect(mined.deadlineSec).toBeGreaterThan(mined.minedAtChainSec as number);
    chain!.assertSingleTerminalOutcome();
  });

  it('cap exhaustion: fees stop at MAX_TX_FEE_USTX and the run ends timeout_max_fee', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(100_000),
      'test cap',
    );

    // 100k -> 150k (cap), then 225k would exceed the cap, so the loop stops.
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(150_000) });
    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(100_000), BigInt(150_000)]);
    for (const s of signs) expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
    // The one bump that did go out still carries a fresh deadline (red on old).
    expect(readDeadline(signs[1].args)).toBe(
      Math.floor(signs[1].atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS,
    );
    expect(chain!.terminals).toHaveLength(0);
  });

  it('cap exhaustion: a base fee above the cap is clamped and never bumps', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, ctx(fee)),
      BigInt(200_000),
      'test cap clamped',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(150_000) });
    expect(signs).toHaveLength(1);
    expect(signs[0].fee).toBe(BigInt(150_000));
    expect(chain!.terminals).toHaveLength(0);
  });
});
