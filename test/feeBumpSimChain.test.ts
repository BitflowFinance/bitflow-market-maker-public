import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of the PR #14 fee-bump deadline fix against a
// simulated chain, written for bounty mx54l5bq0831646b867f.
//
// Unlike test/txDeadline.test.ts (which stubs the status feed to "pending"
// forever and inspects signed arguments), this suite puts a small chain
// behind the broadcast/status mocks:
//   - its own chain clock (stacks-block-time), which can run ahead of the
//     signer's wall clock by a configurable skew;
//   - a mempool keyed by nonce with replace-by-fee replacement;
//   - a miner that applies the router's rules at inclusion time: a call
//     whose signed deadline is behind chain time aborts (err u5009), and a
//     withdrawal whose prepare-time min-outs no longer fit the pool's
//     (drifting) reserves aborts on slippage instead.
// Every scenario asserts the invariants the bounty lists: each signature
// carries deadline = sign time + TTL; nonce, amounts, slippage bounds,
// post-conditions and the fee cap never change across bumps; and each nonce
// reaches exactly one terminal outcome.
//
// The suite only uses builder/submit APIs that exist both before and after
// the fix, so the same file runs red on ea8e689 (pre-fix) and green on
// 49d5276 / main.

interface SimTx {
  txid: string;
  nonce: number;
  fee: bigint;
  functionName: string;
  argsHex: string[];
  postConditionsHex: string;
  deadline?: number;
  minOutX?: bigint;
  minOutY?: bigint;
  signWallSec: number;
  status: string; // pending | success | abort_by_response | dropped_replace_by_fee
  abortReason?: 'deadline' | 'min_out';
  pollsSeen: number;
}

const chain = {
  skewSec: 0,
  blocks: 0,
  counter: 0,
  txs: new Map<string, SimTx>(),
  signs: [] as SimTx[], // every makeContractCall, broadcast or not
  pendingSign: null as Omit<SimTx, 'txid' | 'status' | 'pollsSeen'> | null,
  mineAtBlock: Number.POSITIVE_INFINITY,
  driftBpsPerBlock: 0,
  withdrawCapacityX: null as bigint | null, // what the pool can pay out at block 0
  withdrawCapacityY: null as bigint | null,
  failNextStatusPolls: 0,
  resubmitConfirmsOriginal: false,
  terminalByNonce: new Map<number, number>(),
};

const resetChain = () => {
  chain.skewSec = 0;
  chain.blocks = 0;
  chain.counter = 0;
  chain.txs.clear();
  chain.signs = [];
  chain.pendingSign = null;
  chain.mineAtBlock = Number.POSITIVE_INFINITY;
  chain.driftBpsPerBlock = 0;
  chain.withdrawCapacityX = null;
  chain.withdrawCapacityY = null;
  chain.failNextStatusPolls = 0;
  chain.resubmitConfirmsOriginal = false;
  chain.terminalByNonce.clear();
};

// The deadline slot is the trailing (optional uint) argument; walk the
// Clarity value without depending on either lib's exact CV object shape.
const extractUint = (cv: unknown): number | undefined => {
  if (!cv || typeof cv !== 'object') return undefined;
  const o = cv as { value?: unknown };
  if (typeof o.value === 'bigint') return Number(o.value);
  if (typeof o.value === 'number') return o.value;
  if (o.value && typeof o.value === 'object') return extractUint(o.value);
  return undefined;
};

// Stable fingerprint for values without a shared serializer across the two
// stacks libs (post-conditions): JSON with bigint/byte-array handling.
const fingerprint = (v: unknown): string =>
  JSON.stringify(v, (_k, val) => {
    if (typeof val === 'bigint') return `bigint:${val.toString()}`;
    if (val instanceof Uint8Array) return `bytes:${Buffer.from(val).toString('hex')}`;
    return val;
  });

const recordSign = (
  serialize: (cv: never) => Uint8Array,
  opts: { functionName: string; functionArgs: unknown[]; postConditions?: unknown[]; nonce: unknown; fee: unknown },
) => {
  const args = opts.functionArgs as never[];
  const rec: Omit<SimTx, 'txid' | 'status' | 'pollsSeen'> = {
    nonce: Number(opts.nonce as bigint | number),
    fee: BigInt(opts.fee as bigint | number),
    functionName: opts.functionName,
    argsHex: args.map((a) => Buffer.from(serialize(a)).toString('hex')),
    postConditionsHex: (opts.postConditions ?? []).map((p) => fingerprint(p)).join(','),
    deadline: extractUint(args[args.length - 1]),
    signWallSec: Math.floor(Date.now() / 1000),
  };
  if (opts.functionName === 'withdraw-liquidity-same-multi') {
    rec.minOutX = (args[3] as { value: bigint }).value;
    rec.minOutY = (args[4] as { value: bigint }).value;
  }
  chain.signs.push(rec as SimTx);
  chain.pendingSign = rec;
};

const markTerminal = (tx: SimTx, status: string, reason?: 'deadline' | 'min_out') => {
  tx.status = status;
  tx.abortReason = reason;
  chain.terminalByNonce.set(tx.nonce, (chain.terminalByNonce.get(tx.nonce) ?? 0) + 1);
  for (const other of chain.txs.values()) {
    if (other !== tx && other.nonce === tx.nonce && other.status === 'pending') {
      other.status = 'dropped_replace_by_fee';
    }
  }
};

const mine = (tx: SimTx) => {
  const chainTimeSec = Math.floor(Date.now() / 1000) + chain.skewSec;
  if (tx.deadline !== undefined && chainTimeSec > tx.deadline) {
    markTerminal(tx, 'abort_by_response', 'deadline');
    return;
  }
  if (tx.functionName === 'withdraw-liquidity-same-multi' && chain.withdrawCapacityX !== null) {
    const erosion = BigInt(Math.max(0, 10_000 - chain.driftBpsPerBlock * chain.blocks));
    const capX = (chain.withdrawCapacityX * erosion) / BigInt(10_000);
    const capY = ((chain.withdrawCapacityY ?? BigInt(0)) * erosion) / BigInt(10_000);
    if ((tx.minOutX ?? BigInt(0)) > capX || (tx.minOutY ?? BigInt(0)) > capY) {
      markTerminal(tx, 'abort_by_response', 'min_out');
      return;
    }
  }
  markTerminal(tx, 'success');
};

const broadcastMock = async () => {
  const rec = chain.pendingSign;
  if (!rec) throw new Error('broadcast without a sign');
  chain.pendingSign = null;
  const prior = [...chain.txs.values()].find((t) => t.nonce === rec.nonce && t.status === 'pending');
  if (chain.resubmitConfirmsOriginal && prior) {
    // The original confirmed in the gap: its nonce is spent, so the resubmit
    // is rejected by the mempool.
    markTerminal(prior, 'success');
    throw new Error('ConflictingNonceInMempool');
  }
  if (prior) prior.status = 'dropped_replace_by_fee';
  const txid = (++chain.counter).toString(16).padStart(64, '0');
  chain.txs.set(txid, { ...rec, txid, status: 'pending', pollsSeen: 0 });
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: never) => {
      recordSign((cv) => actual.serializeCV(cv), opts);
      return {};
    },
    broadcastTransaction: async () => broadcastMock(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: never) => {
      recordSign((cv) => actual.serializeCV(cv), opts);
      return {};
    },
    broadcastTransaction: async () => broadcastMock(),
  };
});

// Each status poll is one block: wall time steps 61s (as in production the
// 120s confirmation window spans about two polls) and chain time follows.
const POLL_STEP_MS = 15_000;
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      chain.blocks++;
      if (chain.failNextStatusPolls > 0) {
        chain.failNextStatusPolls--;
        chain.blocks--;
        vi.setSystemTime(Date.now() - POLL_STEP_MS + 5_000);
        throw new Error('simulated status lookup failure');
      }
      const txid = url.split('/tx/')[1]?.replace(/^0x/, '');
      const tx = txid ? chain.txs.get(txid) : undefined;
      if (!tx) return {};
      if (tx.status === 'pending' && chain.blocks >= chain.mineAtBlock) mine(tx);
      return { tx_status: tx.status };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const TTL = 120;
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = () => Math.floor(Date.now() / 1000) + TTL;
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
const withdrawCall = (bins: number, minPerBin: bigint) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 500 + i,
      amount: BigInt(1000),
      minX: minPerBin,
      minY: minPerBin,
    })),
    SIGNER,
    { deadline: preparedDeadline() },
  );

// Invariants every bump of one submission must keep: same nonce, same
// arguments except the deadline slot, same post-conditions, fee ladder
// inside the cap, and a deadline of exactly sign time + TTL on each sign.
const expectBumpInvariants = (expectedFees: bigint[]) => {
  expect(chain.signs.map((s) => s.fee)).toEqual(expectedFees);
  const [first, ...rest] = chain.signs;
  for (const s of chain.signs) {
    expect(s.nonce).toBe(first.nonce);
    expect(s.deadline).toBe(s.signWallSec + TTL);
    expect(s.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
  }
  for (const s of rest) {
    expect(s.argsHex.slice(0, -1)).toEqual(first.argsHex.slice(0, -1));
    expect(s.postConditionsHex).toBe(first.postConditionsHex);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  resetChain();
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

describe('fee-bump deadline verification on a simulated chain', () => {
  it('add-liquidity: original plus all three bumps, each with a live deadline', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'sim add',
    );
    // Nothing ever mines: the loop must walk the whole ladder and stop.
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(chain.signs).toHaveLength(4);
    expectBumpInvariants([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    // The first bump signs right as the prepare-time deadline dies; that is
    // exactly the broadcast the old code sent out already expired.
    const prepDeadline = Math.floor(T0 / 1000) + TTL;
    expect(chain.signs[1].signWallSec).toBeGreaterThanOrEqual(prepDeadline);
  });

  it('swap: bumped replacement is the one that mines, exactly one terminal outcome', async () => {
    chain.mineAtBlock = 12;
    const call = swapCall();
    const res = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'sim swap',
    );
    expect(res.ok).toBe(true);
    expect(res.bumps).toBe(1);
    expect(chain.signs).toHaveLength(2);
    expectBumpInvariants([BigInt(50_000), BigInt(75_000)]);
    expect(chain.terminalByNonce.get(7)).toBe(1);
    const [original, bump] = [...chain.txs.values()];
    expect(original.status).toBe('dropped_replace_by_fee');
    expect(bump.status).toBe('success');
    expect(res.txId).toBe(`0x${bump.txid}`);
  });

  it('small withdrawal: mines in the first window on its original deadline', async () => {
    chain.mineAtBlock = 1;
    const call = withdrawCall(1, BigInt(980));
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 3, fee }),
      BigInt(50_000),
      'sim withdraw small',
    );
    expect(res.ok).toBe(true);
    expect(res.bumps).toBe(0);
    expect(chain.signs).toHaveLength(1);
    expectBumpInvariants([BigInt(50_000)]);
    expect(chain.terminalByNonce.get(3)).toBe(1);
  });

  it('large withdrawal: deadlines stay live, but it still aborts - on stale min-outs, not u5009', async () => {
    // 25 bins, min-outs quoted at prepare time with 2% headroom over what the
    // pool can pay. The big call only gets mined after the third bump (it
    // waits for the top fee), and by then the pool has drifted 0.1%/block
    // for 30 blocks (3%) past the quote, so the router refuses it on its
    // minimums.
    chain.mineAtBlock = 30;
    chain.driftBpsPerBlock = 10;
    chain.withdrawCapacityX = BigInt(25_000);
    chain.withdrawCapacityY = BigInt(25_000);
    const call = withdrawCall(25, BigInt(980)); // total min-out 24_500 per side
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 9, fee }),
      BigInt(50_000),
      'sim withdraw large',
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(chain.signs).toHaveLength(4);
    // The fix did its part: every broadcast carried a live deadline...
    expectBumpInvariants([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    // ...and the chain's refusal is recorded as a min-out failure, not the
    // deadline error u5009 the pre-fix code produced here.
    const mined = [...chain.txs.values()].find((t) => t.status === 'abort_by_response');
    expect(mined?.abortReason).toBe('min_out');
    expect(chain.terminalByNonce.get(9)).toBe(1);
  });

  it('control: the same drift does not hurt a small withdrawal that mines promptly', async () => {
    chain.mineAtBlock = 2;
    chain.driftBpsPerBlock = 10;
    chain.withdrawCapacityX = BigInt(1_000);
    chain.withdrawCapacityY = BigInt(1_000);
    const call = withdrawCall(1, BigInt(980));
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 4, fee }),
      BigInt(50_000),
      'sim withdraw small drift',
    );
    expect(res.ok).toBe(true);
    expect(chain.terminalByNonce.get(4)).toBe(1);
  });

  it('original confirming while a bump is in flight resolves to the original, once', async () => {
    chain.resubmitConfirmsOriginal = true;
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'sim race',
    );
    expect(res.ok).toBe(true);
    expect(res.bumps).toBe(1);
    const [original] = [...chain.txs.values()];
    expect(res.txId).toBe(`0x${original.txid}`);
    expect(original.status).toBe('success');
    expect(chain.terminalByNonce.get(7)).toBe(1);
  });

  it('status lookup failures are survived and do not duplicate the outcome', async () => {
    chain.failNextStatusPolls = 3;
    chain.mineAtBlock = 2;
    const call = withdrawCall(1, BigInt(980));
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 5, fee }),
      BigInt(50_000),
      'sim lookup failure',
    );
    expect(res.ok).toBe(true);
    expect(chain.signs).toHaveLength(1);
    expect(chain.terminalByNonce.get(5)).toBe(1);
  });

  it('clock skew beyond the TTL defeats even a fresh deadline (what the fix misses)', async () => {
    chain.skewSec = TTL + 80; // chain time runs 200s ahead of the signer
    chain.mineAtBlock = 1;
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'sim skew',
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    const [tx] = [...chain.txs.values()];
    expect(tx.abortReason).toBe('deadline');
    // The stamp itself was correct - it is the wall clock that is wrong.
    expect(tx.deadline).toBe(tx.signWallSec + TTL);
  });

  it('control: modest clock skew inside the TTL still confirms', async () => {
    chain.skewSec = 30;
    chain.mineAtBlock = 1;
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(50_000),
      'sim skew ok',
    );
    expect(res.ok).toBe(true);
    expect(chain.terminalByNonce.get(7)).toBe(1);
  });

  it('fee cap exhaustion stops the ladder without ever exceeding the cap', async () => {
    const call = addCall();
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
      BigInt(150_000), // already at MAX_TX_FEE_USTX
      'sim cap',
    );
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0 });
    expect(chain.signs).toHaveLength(1);
    expect(chain.signs[0].fee).toBe(BigInt(150_000));
  });
});
