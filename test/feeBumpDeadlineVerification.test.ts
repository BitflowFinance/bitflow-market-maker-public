// Independent verification of the PR #14 fee-bump deadline fix, written for
// AIBTC bounty mx54l5bq0831646b867f. Unlike test/txDeadline.test.ts (the PR's
// own test), this suite puts a simulated chain under the real
// submitWithConfirmation loop: the chain keeps its OWN clock, prices inclusion
// by fee per execution cost, and mines a transaction as an abort once chain
// time passes the deadline it was signed with (the router's ERR_DEADLINE_PASSED,
// err u5009). Signing and broadcast are stubbed at the stacks libraries, so the
// builders, the sign paths and the confirmation loop under test are the real
// code. No network, no keys, no real broadcasts.
//
// Run against ea8e689 (pre-fix) the deadline assertions fail: every bump
// re-signs the prepare-time deadline. Run against the fix (49d5276 / a447820)
// they pass. Two cases are regression coverage of behavior the PR did not
// change (the confirmation race guard and the fee-cap exit were verified
// byte-identical between ea8e689 and main); they pass on both and are marked
// as such where they appear.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

interface SignRecord {
  atWallMs: number;
  fee: number;
  nonce: string;
  args: unknown[];
  argsSnapshot: string;
  postConditionsSnapshot: string;
}

interface ChainTx {
  txid: string;
  nonce: string;
  fee: number;
  deadlineSec: number | null;
  submittedChainMs: number;
  status: 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';
}

// A minimal chain: one account nonce in play, replace-by-fee semantics (only
// the highest-fee pending transaction for the nonce can mine; the rest are
// dropped once one lands), inclusion priced by fee per unit of execution
// cost, and an inclusion delay so a transaction is never mined in the same
// instant it is broadcast.
class SimChain {
  nowMs: number;
  requiredFeePerCost = Number.POSITIVE_INFINITY;
  cost = 1;
  inclusionDelayMs = 0;
  lookupFailures = 0;
  txs: ChainTx[] = [];
  private counter = 0;

  constructor(startMs: number) {
    this.nowMs = startMs;
  }

  register(fee: number, nonce: string, deadlineSec: number | null): string {
    this.counter += 1;
    const txid = this.counter.toString(16).padStart(64, '0');
    this.txs.push({ txid, nonce, fee, deadlineSec, submittedChainMs: this.nowMs, status: 'pending' });
    return txid;
  }

  advance(ms: number): void {
    this.nowMs += ms;
    this.mine();
  }

  private mine(): void {
    // Only transactions that have been pending at least inclusionDelayMs can
    // be mined (block production lag). Among those, the highest fee wins the
    // nonce; that is also how an original can still confirm after a bump was
    // broadcast, when the bump is not yet old enough to be mined.
    const eligible = this.txs.filter(
      (t) => t.status === 'pending' && this.nowMs - t.submittedChainMs >= this.inclusionDelayMs,
    );
    if (eligible.length === 0) return;
    const top = eligible.reduce((a, b) => (b.fee > a.fee ? b : a));
    if (top.fee < this.requiredFeePerCost * this.cost) return;
    const expired = top.deadlineSec !== null && Math.floor(this.nowMs / 1000) > top.deadlineSec;
    top.status = expired ? 'abort_by_response' : 'success';
    for (const t of this.txs) {
      if (t !== top && t.status === 'pending' && t.nonce === top.nonce) t.status = 'dropped_replace_by_fee';
    }
  }

  statusOf(txid: string): string {
    const tx = this.txs.find((t) => t.txid === txid);
    return tx ? tx.status : 'pending';
  }

  terminal(): ChainTx[] {
    return this.txs.filter((t) => t.status === 'success' || t.status === 'abort_by_response');
  }

  successes(): ChainTx[] {
    return this.txs.filter((t) => t.status === 'success');
  }
}

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const TTL = 120;

const signs: SignRecord[] = [];
let chain = new SimChain(T0);
let wallStepMs = 30_000;
let chainStepMs = 30_000;

const stable = (x: unknown): string =>
  JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? `bigint:${v.toString()}` : v));

const deadlineOf = (args: unknown[]): number | null => {
  const last = args[args.length - 1] as { value?: { value?: unknown } } | undefined;
  const inner = last?.value?.value;
  if (typeof inner === 'bigint') return Number(inner);
  if (typeof inner === 'number') return inner;
  return null;
};

const recordSign = (opts: { functionArgs: unknown[]; fee: unknown; nonce: unknown; postConditions?: unknown }): void => {
  signs.push({
    atWallMs: Date.now(),
    fee: Number(opts.fee),
    nonce: String(opts.nonce),
    args: opts.functionArgs,
    argsSnapshot: stable(opts.functionArgs),
    postConditionsSnapshot: stable(opts.postConditions ?? []),
  });
};

const recordBroadcast = (): { txid: string } => {
  const last = signs[signs.length - 1];
  const txid = chain.register(last.fee, last.nonce, deadlineOf(last.args));
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee: unknown; nonce: unknown; postConditions?: unknown }) => {
      recordSign(opts);
      return {};
    },
    broadcastTransaction: async () => recordBroadcast(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: { functionArgs: unknown[]; fee: unknown; nonce: unknown; postConditions?: unknown }) => {
      recordSign(opts);
      return {};
    },
    broadcastTransaction: async () => recordBroadcast(),
  };
});

// Every status poll moves both clocks and lets the chain mine. The two clocks
// advance independently so scenarios can skew them against each other.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      if (chain.lookupFailures > 0) {
        chain.lookupFailures -= 1;
        throw new Error('simulated status lookup failure');
      }
      vi.setSystemTime(Date.now() + wallStepMs);
      chain.advance(chainStepMs);
      const txid = url.split('/').pop() ?? '';
      return { tx_status: chain.statusOf(txid.replace(/^0x/, '')) };
    },
  };
});

const saved = { ...CONFIG };
const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const prepareDeadline = (): number => Math.floor(T0 / 1000) + TTL;
const wallDeadlineAt = (ms: number): number => Math.floor(ms / 1000) + TTL;

const addCall = () =>
  buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: prepareDeadline() },
  );

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_v, i) => ({ binId: 500 + i, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) })),
    SIGNER,
    { deadline: prepareDeadline() },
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
      deadline: prepareDeadline(),
    },
    SIGNER,
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  chain = new SimChain(T0);
  wallStepMs = 30_000;
  chainStepMs = 30_000;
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

// The deadline slot is the trailing argument in all three builders; every
// other argument and the post-conditions must be bit-identical across signs.
const expectFreshAndUnchanged = (preparedArgs: unknown[], preparedPostConditions: unknown): void => {
  expect(signs.length).toBe(4);
  expect(signs.map((s) => s.fee)).toEqual([50_000, 75_000, 112_500, 150_000]);
  const preparedSnapshot = stable(preparedArgs);
  const preparedPc = stable(preparedPostConditions);
  for (const s of signs) {
    expect(deadlineOf(s.args)).toBe(wallDeadlineAt(s.atWallMs));
    expect(s.nonce).toBe(signs[0].nonce);
    expect(s.postConditionsSnapshot).toBe(preparedPc);
    const argsNow = JSON.parse(s.argsSnapshot) as unknown[];
    const argsPrepared = JSON.parse(preparedSnapshot) as unknown[];
    expect(argsNow.slice(0, -1)).toEqual(argsPrepared.slice(0, -1));
    expect(argsNow.length).toBe(argsPrepared.length);
  }
};

describe('fee-bump deadline verification on a simulated chain', () => {
  it('add-liquidity: every bump signs deadline = sign time + TTL, nothing else changes', async () => {
    chainStepMs = 20_000; // chain lags the wall clock; nothing can be mined (no fee is ever enough)
    const call = addCall();
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'add');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectFreshAndUnchanged(call.functionArgs, call.postConditions);
    expect(chain.terminal()).toHaveLength(0);
  });

  it('swap: every bump signs deadline = sign time + TTL, nothing else changes', async () => {
    chainStepMs = 20_000;
    const call = swapCall();
    const res = await submitWithConfirmation((fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'swap');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectFreshAndUnchanged(call.functionArgs, call.postConditions);
    expect(chain.terminal()).toHaveLength(0);
  });

  it('small withdrawal (1 bin): every bump signs deadline = sign time + TTL, nothing else changes', async () => {
    chainStepMs = 20_000;
    const call = withdrawCall(1);
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'withdraw-small');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectFreshAndUnchanged(call.functionArgs, call.postConditions);
    expect(chain.terminal()).toHaveLength(0);
  });

  it('large withdrawal (40 bins): every bump signs deadline = sign time + TTL, nothing else changes', async () => {
    chainStepMs = 20_000;
    const call = withdrawCall(40);
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'withdraw-large');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectFreshAndUnchanged(call.functionArgs, call.postConditions);
    expect(chain.terminal()).toHaveLength(0);
  });

  it('a bump that finally pays enough is mined as a success, exactly once', async () => {
    chain.requiredFeePerCost = 100_000; // original and bump 1 are too cheap; bump 2 (112500) buys inclusion
    const call = addCall();
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'add-inclusion');
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(2);
    expect(res.txId).toBe(`0x${chain.successes()[0].txid}`);
    expect(chain.successes()).toHaveLength(1);
    expect(chain.terminal()).toHaveLength(1);
    const winner = chain.successes()[0];
    expect(winner.fee).toBe(112_500);
  });

  it('the original confirming while a bump is in flight is the single terminal outcome', async () => {
    // Regression coverage: submitWithConfirmation and its polling predate
    // PR #14 unchanged, so this passes on ea8e689 too. The chain runs at half
    // wall speed, so the original is still inside its own deadline window
    // when the delayed inclusion lands after bump 1 was already broadcast.
    chainStepMs = 15_000;
    chain.requiredFeePerCost = 40_000;
    chain.inclusionDelayMs = 90_000;
    const call = addCall();
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'add-race');
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    expect(res.txId).toBe(`0x${chain.txs[0].txid}`);
    expect(chain.terminal()).toHaveLength(1);
    expect(chain.successes()).toHaveLength(1);
  });

  it('status lookup failures are tolerated and the bump still lands', async () => {
    chain.lookupFailures = 5; // getTransaction swallows fetch errors and polling continues
    chain.requiredFeePerCost = 100_000;
    const call = swapCall();
    const res = await submitWithConfirmation((fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'swap-lookup');
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(2);
    expect(chain.terminal()).toHaveLength(1);
  });

  it('clock skew: deadlines are stamped from wall time, so a chain running ahead eats the window', async () => {
    // The fix re-stamps from Date.now() (wall), but the router compares
    // against chain block time. With the chain 1.5x ahead of the wall clock,
    // each fresh deadline is still exactly sign time + TTL in wall terms, yet
    // its remaining life in chain terms is already gone by the time inclusion
    // is possible, and the bump is mined as an abort. This pins the residual
    // gap with numbers instead of asserting it away.
    chainStepMs = 45_000;
    chain.requiredFeePerCost = 100_000;
    chain.inclusionDelayMs = 60_000;
    const call = addCall();
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'add-skew');
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(signs.length).toBeGreaterThanOrEqual(3);
    for (const s of signs) {
      expect(deadlineOf(s.args)).toBe(wallDeadlineAt(s.atWallMs));
    }
    const bumpSigns = signs.slice(1);
    for (const s of bumpSigns) {
      const chainNowAtSign = chain.txs[signs.indexOf(s)].submittedChainMs;
      const remainingChainSec = (deadlineOf(s.args) as number) - Math.floor(chainNowAtSign / 1000);
      expect(remainingChainSec).toBeLessThan(TTL);
    }
    expect(chain.successes()).toHaveLength(0);
    expect(chain.terminal()).toHaveLength(1);
    expect(chain.terminal()[0].status).toBe('abort_by_response');
  });

  it('fee cap already reached: one broadcast, timeout_max_fee, no duplicates', async () => {
    // Regression coverage: the cap exit lives in submitWithConfirmation,
    // which PR #14 did not change; this passes on ea8e689 too.
    const call = addCall();
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(150_000), 'add-cap');
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(chain.terminal()).toHaveLength(0);
  });

  it('large withdrawal under congestion: the fix keeps every attempt alive, the fee cap is what fails', async () => {
    // Inclusion is priced per execution cost: 64 bins at 20000 uSTX per bin
    // needs 1.28 STX, far above the 0.15 STX cap, so no attempt can be mined
    // while congestion lasts. The question the bounty asks: does the deadline
    // bug recur here? On the fixed code, no: every attempt arrives with a
    // live deadline and the plan stays executable for ~8 minutes; the failure
    // is economic (cap vs cost), not temporal.
    chainStepMs = 20_000;
    chain.cost = 64;
    chain.requiredFeePerCost = 20_000;
    const call = withdrawCall(64);
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }), BigInt(50_000), 'withdraw-congested');
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(signs).toHaveLength(4);
    for (const s of signs) {
      expect(deadlineOf(s.args)).toBe(wallDeadlineAt(s.atWallMs));
      const chainTx = chain.txs[signs.indexOf(s)];
      expect(deadlineOf(s.args) as number).toBeGreaterThan(Math.floor(chainTx.submittedChainMs / 1000));
    }
    const lastDeadline = deadlineOf(signs[3].args) as number;
    expect(lastDeadline - Math.floor(T0 / 1000)).toBeGreaterThanOrEqual(420);
    expect(chain.successes()).toHaveLength(0);
    // When congestion finally clears after the last deadline, the surviving
    // attempt can only be mined as an abort: the fee is paid, nothing moves.
    chain.requiredFeePerCost = 1_000;
    chain.advance((lastDeadline + 2) * 1000 - chain.nowMs); // push chain time past the last attempt's deadline
    expect(chain.terminal()).toHaveLength(1);
    expect(chain.terminal()[0].status).toBe('abort_by_response');
  });

  it('large withdrawal: if congestion clears mid-flight, a bump executes the withdrawal', async () => {
    chainStepMs = 20_000;
    chain.cost = 64;
    chain.requiredFeePerCost = 20_000; // 1.28 STX needed: unreachable
    const call = withdrawCall(64);
    const submit = async (fee: bigint): Promise<string> => {
      if (signs.length === 2) chain.requiredFeePerCost = 1_000; // congestion clears before bump 2 is signed
      return broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee });
    };
    const res = await submitWithConfirmation(submit, BigInt(50_000), 'withdraw-clearing');
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(2);
    expect(chain.successes()).toHaveLength(1);
    expect(chain.successes()[0].fee).toBe(112_500);
    expect(chain.terminal()).toHaveLength(1);
  });
});
