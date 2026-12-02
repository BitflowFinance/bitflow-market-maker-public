import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of the PR #14 fee-bump deadline fix, written against
// a simulated chain rather than the kit's own txDeadline tests.
//
// The model: signing and broadcasting are stubbed, everything else is the real
// code (builders, signAndBroadcast / broadcastLiquidity, submitWithConfirmation).
// The stub chain keeps its own clock, because the router judges the deadline
// against stacks-block-time, not against the bot's wall clock. Every status
// lookup advances the wall clock by WALL_STEP_MS and the chain clock by
// CHAIN_STEP_SEC, then the chain produces a block: among the pending txs at a
// nonce it includes the highest-fee one, but only if the fee covers the tx's
// execution cost at the chain's going rate (fee per cost unit). A big call
// therefore needs a proportionally bigger fee to be picked up, which is what
// congestion means for a 40-bin withdrawal versus a 1-bin one. A tx included
// after its deadline aborts with abort_by_response (the on-chain shape of
// ERR_DEADLINE_PASSED, err u5009) and still pays its fee; the other txs at the
// nonce are dropped and never produce an outcome.

type TxStatus = 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';

interface SignRecord {
  wallMs: number;
  nonce: number;
  fee: bigint;
  deadlineSec: number | null;
  costUnits: number;
  argsHex: string;
  postConditionsJson: string;
}

interface ChainTx {
  nonce: number;
  fee: bigint;
  deadlineSec: number | null;
  costUnits: number;
  status: TxStatus;
}

const signs: SignRecord[] = [];
let txCounter = 0;

class SimChain {
  chainNowSec = 0;
  skewSec = 0;
  chainStepSec = 10;
  wallStepMs = 30_000;
  ratePerCost = 0;
  releaseAfterBroadcasts = 0;
  holdMining = false;
  failLookups = false;
  onBeforeBroadcast: (() => void) | null = null;
  broadcasts = 0;
  txs = new Map<string, ChainTx>();
  broadcastOrder: string[] = [];
  terminalOutcomes: { txid: string; status: TxStatus; fee: bigint }[] = [];

  reset(t0Sec: number): void {
    this.chainNowSec = t0Sec + this.skewSec;
    this.txs.clear();
    this.broadcastOrder = [];
    this.terminalOutcomes = [];
    this.broadcasts = 0;
  }

  register(txid: string, tx: ChainTx): void {
    this.txs.set(txid, tx);
    this.broadcastOrder.push(txid);
    this.broadcasts += 1;
  }

  hasTerminalNonce(nonce: number): boolean {
    for (const tx of this.txs.values()) {
      if (tx.nonce === nonce && (tx.status === 'success' || tx.status === 'abort_by_response')) return true;
    }
    return false;
  }

  mine(): void {
    if (this.holdMining) return;
    if (this.releaseAfterBroadcasts > 0 && this.broadcasts < this.releaseAfterBroadcasts) return;
    const byNonce = new Map<number, [string, ChainTx][]>();
    for (const [txid, tx] of this.txs) {
      if (tx.status !== 'pending') continue;
      const group = byNonce.get(tx.nonce) ?? [];
      group.push([txid, tx]);
      byNonce.set(tx.nonce, group);
    }
    for (const group of byNonce.values()) {
      const [txid, best] = group.reduce((a, b) => (b[1].fee > a[1].fee ? b : a));
      if (best.fee < BigInt(best.costUnits) * BigInt(this.ratePerCost)) continue;
      best.status =
        best.deadlineSec !== null && this.chainNowSec > best.deadlineSec ? 'abort_by_response' : 'success';
      this.terminalOutcomes.push({ txid, status: best.status, fee: best.fee });
      for (const [otherId, other] of group) {
        if (otherId !== txid) other.status = 'dropped_replace_by_fee';
      }
    }
  }

  // One status lookup: time passes on both clocks, a block is produced, and
  // only then does the lookup answer (or fail, when failLookups is set).
  lookup(txid: string): TxStatus {
    vi.setSystemTime(Date.now() + this.wallStepMs);
    this.chainNowSec += this.chainStepSec;
    this.mine();
    if (this.failLookups) throw new Error('simulated status lookup failure');
    return this.txs.get(txid)?.status ?? 'pending';
  }

  // Congestion drains and the chain keeps producing blocks; whatever is still
  // pending at the nonce gets included at the next block, late or not.
  drainAndMine(): void {
    this.ratePerCost = 0;
    this.releaseAfterBroadcasts = 0;
    this.holdMining = false;
    this.chainNowSec += 600;
    this.mine();
  }

  statusOf(txid: string): TxStatus {
    return this.txs.get(txid)?.status ?? 'pending';
  }
}

const chain = new SimChain();

const toBytes = (x: unknown): Buffer =>
  typeof x === 'string' ? Buffer.from(x, 'hex') : Buffer.from(x as Uint8Array);

// The deadline slot serializes as Clarity optional-of-uint: 0x09 for none,
// 0x0a 0x01 followed by the 16-byte big-endian uint for some. The wire format
// is the same for the v6 and v7 value shapes, so one reader serves both.
const extractDeadline = (lib: typeof v6 | typeof v7, arg: unknown): number | null => {
  const bytes = toBytes(lib.serializeCV(arg as never));
  if (bytes[0] === 0x09) return null;
  if (bytes[0] === 0x0a && bytes[1] === 0x01) return Number(bytes.readBigUInt64BE(10));
  return null;
};

// Execution cost proxy: a list argument (the positions of an add or a
// withdraw) costs one unit per entry; anything else costs one unit.
const extractCost = (lib: typeof v6 | typeof v7, firstArg: unknown): number => {
  const bytes = toBytes(lib.serializeCV(firstArg as never));
  return bytes[0] === 0x0b ? bytes.readUInt32BE(1) : 1;
};

const snapshot = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === 'bigint') return `bigint:${v.toString()}`;
    if (v instanceof Uint8Array) return `bytes:${Buffer.from(v).toString('hex')}`;
    return v;
  });

const recordSign = (lib: typeof v6 | typeof v7, opts: {
  functionArgs: unknown[];
  nonce: unknown;
  fee: unknown;
  postConditions?: unknown;
}): { __sim: SignRecord } => {
  const args = opts.functionArgs;
  const rec: SignRecord = {
    wallMs: Date.now(),
    nonce: Number(opts.nonce),
    fee: BigInt(opts.fee as bigint),
    deadlineSec: extractDeadline(lib, args[args.length - 1]),
    costUnits: extractCost(lib, args[0]),
    // Everything except the trailing deadline slot: amounts, min-outs and
    // slippage bounds live here and must not move between bumps.
    argsHex: args.slice(0, -1).map((a) => toBytes(lib.serializeCV(a as never)).toString('hex')).join('|'),
    postConditionsJson: snapshot(opts.postConditions ?? []),
  };
  signs.push(rec);
  return { __sim: rec };
};

const simBroadcast = (simTx: { __sim: SignRecord }): { txid: string } => {
  chain.onBeforeBroadcast?.();
  const rec = simTx.__sim;
  if (chain.hasTerminalNonce(rec.nonce)) {
    throw new Error(`nonce ${rec.nonce} already used by a mined transaction`);
  }
  const txid = (++txCounter).toString(16).padStart(64, '0');
  chain.register(txid, {
    nonce: rec.nonce,
    fee: rec.fee,
    deadlineSec: rec.deadlineSec,
    costUnits: rec.costUnits,
    status: 'pending',
  });
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: never) => recordSign(actual, opts),
    broadcastTransaction: async ({ transaction }: { transaction: { __sim: SignRecord } }) => simBroadcast(transaction),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: never) => recordSign(actual, opts),
    broadcastTransaction: async (tx: { __sim: SignRecord }) => simBroadcast(tx),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const m = /\/tx\/0x([0-9a-f]+)/.exec(url);
      return { tx_status: chain.lookup(m ? m[1] : '') };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 7;
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const BASE_FEE = BigInt(50_000);
const FEE_LADDER = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)];
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = (): number => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const signDeadline = (s: SignRecord): number => Math.floor(s.wallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = (bins: number) =>
  buildAddLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 500 + i,
      offset: i,
      xAmount: BigInt(1000),
      yAmount: BigInt(1000),
      minDlp: BigInt(1),
      maxXFee: BigInt(0),
      maxYFee: BigInt(0),
    })),
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
  );

const withdrawCall = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 500 + i,
      amount: BigInt(10),
      minX: BigInt(1),
      minY: BigInt(1),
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

// The assertions every original-plus-three-bumps run has to satisfy on the
// fixed code. On the pre-fix code the deadline assertions fail: every bump
// re-signs the deadline stamped once at prepare time.
const expectFullLadder = (prepared: number): void => {
  expect(signs).toHaveLength(4);
  expect(signs.map((s) => s.fee)).toEqual(FEE_LADDER);
  for (const s of signs) {
    expect(s.nonce).toBe(NONCE);
    expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
    expect(s.deadlineSec).toBe(signDeadline(s));
    expect(s.argsHex).toBe(signs[0].argsHex);
    expect(s.postConditionsJson).toBe(signs[0].postConditionsJson);
  }
  // The scenario is the reported one: the first bump is only signed once the
  // prepare-time deadline has run out, so a re-signed copy of it is born dead.
  expect(Math.floor(signs[1].wallMs / 1000)).toBeGreaterThanOrEqual(prepared);
  expect(signs[1].deadlineSec).toBeGreaterThan(prepared);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
  });
  chain.skewSec = 0;
  chain.chainStepSec = 10;
  chain.wallStepMs = 30_000;
  chain.ratePerCost = 0;
  chain.releaseAfterBroadcasts = 0;
  chain.holdMining = false;
  chain.failLookups = false;
  chain.onBeforeBroadcast = null;
  chain.reset(Math.floor(T0 / 1000));
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe('original submit plus all three fee bumps, per operation', () => {
  // Nothing is included until all four broadcasts exist, so every operation
  // is driven through the whole ladder; the fourth then mines in its window.
  const driveAllBumps = (): void => {
    chain.releaseAfterBroadcasts = 4;
  };

  it('add-liquidity: every bump carries its own fresh deadline and the last one lands', async () => {
    const prepared = preparedDeadline();
    driveAllBumps();
    const call = addCall(3);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'verify add',
    );
    expectFullLadder(prepared);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expect(res.txId).toBe(`0x${chain.broadcastOrder[3]}`);
    expect(chain.terminalOutcomes).toEqual([
      { txid: chain.broadcastOrder[3], status: 'success', fee: BigInt(150_000) },
    ]);
  });

  it('swap: every bump carries its own fresh deadline and the last one lands', async () => {
    const prepared = preparedDeadline();
    driveAllBumps();
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'verify swap',
    );
    expectFullLadder(prepared);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expect(res.txId).toBe(`0x${chain.broadcastOrder[3]}`);
    expect(chain.terminalOutcomes).toHaveLength(1);
    expect(chain.terminalOutcomes[0].status).toBe('success');
  });

  it('small withdrawal: every bump carries its own fresh deadline and the last one lands', async () => {
    const prepared = preparedDeadline();
    driveAllBumps();
    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'verify small withdraw',
    );
    expectFullLadder(prepared);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expect(chain.terminalOutcomes).toHaveLength(1);
    expect(chain.terminalOutcomes[0].status).toBe('success');
  });
});

describe('the large withdrawal question', () => {
  // Congestion priced the way the mempool prices it: inclusion needs the fee
  // to cover execution cost at 4,000 uSTX per cost unit. A 1-bin withdrawal
  // needs 4,000 and clears at the base fee; a 40-bin withdrawal needs 160,000,
  // which is above the 150,000 fee cap, so no rung of the ladder is ever
  // enough while the congestion lasts.
  const CONGESTED_RATE = 4_000;

  it('control: a small withdrawal still lands at the base fee under the same congestion', async () => {
    chain.ratePerCost = CONGESTED_RATE;
    const call = withdrawCall(1);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'verify small withdraw congested',
    );
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(signs[0].deadlineSec).toBe(signDeadline(signs[0]));
  });

  it('a large withdrawal still dies on the deadline after the fix, for a different reason', async () => {
    chain.ratePerCost = CONGESTED_RATE;
    const prepared = preparedDeadline();
    const call = withdrawCall(40);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'verify large withdraw congested',
    );
    // The fix itself works: the ladder is complete and every signature,
    // including the last bump, carries a deadline stamped at its own sign
    // time. Nothing here re-signs the prepare-time deadline.
    expectFullLadder(prepared);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(chain.terminalOutcomes).toHaveLength(0);
    // The loop has given up, but the tx is still in the mempool. When the
    // congestion drains it is finally included, long after the last bump's
    // own 120-second window closed, and the router aborts it on the deadline
    // while keeping the top fee. So the reported symptom does recur on a
    // large withdrawal: not because a bump re-used a stale deadline, but
    // because a costly call priced by a flat, cost-blind fee ladder can
    // outwait every window the loop is allowed to give it.
    chain.drainAndMine();
    const survivor = chain.broadcastOrder[3];
    expect(chain.statusOf(survivor)).toBe('abort_by_response');
    expect(chain.terminalOutcomes).toEqual([{ txid: survivor, status: 'abort_by_response', fee: BigInt(150_000) }]);
  });
});

describe('edge cases', () => {
  it('the original confirming while a bump is in flight resolves to the original, once', async () => {
    chain.holdMining = true;
    // The block that lands the original arrives in the gap between the last
    // poll of the first window and the bump's broadcast.
    chain.onBeforeBroadcast = () => {
      if (chain.broadcasts === 1) {
        chain.holdMining = false;
        chain.mine();
      }
    };
    const call = addCall(2);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'verify confirm-in-gap',
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(`0x${chain.broadcastOrder[0]}`);
    expect(res.bumps).toBe(1);
    // The bump was signed (with a fresh deadline) but its broadcast was
    // rejected because the nonce was already mined; exactly one terminal
    // outcome exists on the chain.
    expect(signs).toHaveLength(2);
    expect(signs[1].deadlineSec).toBe(signDeadline(signs[1]));
    expect(chain.terminalOutcomes).toEqual([
      { txid: chain.broadcastOrder[0], status: 'success', fee: BASE_FEE },
    ]);
  });

  it('status lookup failures never duplicate an outcome, but can misreport a confirmed original', async () => {
    chain.failLookups = true;
    const call = addCall(2);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'verify lookup failure',
    );
    // On the chain the original was included in the first block and
    // succeeded; there is exactly one terminal outcome and it is that
    // success. The kit cannot see it: every lookup fails, the bump's
    // broadcast is rejected on the used nonce, the short re-check also
    // fails, and the run is reported as rbf_resubmit_failed. A false
    // failure, never a duplicate.
    expect(chain.terminalOutcomes).toEqual([
      { txid: chain.broadcastOrder[0], status: 'success', fee: BASE_FEE },
    ]);
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed', bumps: 1 });
    expect(signs).toHaveLength(2);
    expect(signs[1].deadlineSec).toBe(signDeadline(signs[1]));
  });

  it('clock skew: with chain time ahead of wall time by more than the TTL, every signature is born expired', async () => {
    chain.skewSec = 180;
    chain.reset(Math.floor(T0 / 1000));
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'verify skew',
    );
    // The deadline is stamped from the local wall clock and nothing in the
    // kit ever reads chain time, so under this skew the very first inclusion
    // already aborts on the deadline. The abort is terminal, so the loop
    // stops; a later direct sign shows a bump would have been born just as
    // expired, because its deadline also comes from the wall clock.
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(signs[0].deadlineSec).toBe(signDeadline(signs[0]));
    expect(signs[0].deadlineSec as number).toBeLessThan(chain.chainNowSec);
    vi.setSystemTime(T0 + 300_000);
    // Five minutes of real time pass before the hypothetical bump, so the
    // chain tip's timestamp moves with the wall clock and keeps the skew.
    chain.chainNowSec = Math.floor((T0 + 300_000) / 1000) + chain.skewSec;
    // A later signature at the same nonce is rejected by the node (the abort
    // consumed the nonce), but it was still produced, and its deadline shows
    // a bump signed then would have been born just as expired.
    await expect(
      signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee: BigInt(75_000) }),
    ).rejects.toThrow(/already used/);
    expect(signs).toHaveLength(2);
    expect(signs[1].deadlineSec).toBe(signDeadline(signs[1]));
    expect(signs[1].deadlineSec as number).toBeLessThan(chain.chainNowSec);
    expect(chain.terminalOutcomes).toHaveLength(1);
  });

  it('fee cap exhaustion: the ladder stops at the cap and no signature ever exceeds it', async () => {
    chain.ratePerCost = 1_000_000; // nothing is ever included in these runs
    const call = addCall(1);

    const atCap = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BigInt(CONFIG.MAX_TX_FEE_USTX),
      'verify cap at base',
    );
    expect(atCap).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(signs[0].fee).toBe(BigInt(CONFIG.MAX_TX_FEE_USTX));

    signs.length = 0;
    chain.reset(Math.floor(T0 / 1000));
    vi.setSystemTime(T0);
    const nearCap = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BigInt(100_000),
      'verify cap mid ladder',
    );
    expect(nearCap).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1 });
    expect(signs.map((s) => s.fee)).toEqual([BigInt(100_000), BigInt(150_000)]);
    for (const s of signs) expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
    expect(signs[1].deadlineSec).toBe(signDeadline(signs[1]));
    expect(chain.terminalOutcomes).toHaveLength(0);
  });
});
