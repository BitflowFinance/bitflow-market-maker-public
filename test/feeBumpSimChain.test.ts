import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { SubmitResult, signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of PR #14 (fee-bump deadline re-stamp) on a simulated
// chain. Only public APIs that exist both before (ea8e689) and after (49d5276)
// the fix are used: the call builders, signAndBroadcast / broadcastLiquidity and
// submitWithConfirmation. Signing, broadcasting and tx-status lookups are
// replaced by an in-memory chain with its own clock; no key, no network.
//
// Simulated chain:
// - Wall clock = faked Date. Every tx-status lookup advances it by LOOKUP_STEP_MS.
// - Chain clock (stacks-block-time) = wall clock + chain.skewMs.
// - Mempool keyed by nonce. A pending tx is mined when its fee rate (uSTX/byte)
//   reaches chain.minFeeRate, or once it has waited chain.slowLaneMs (a
//   low-fee-rate tx still gets in eventually). The router check is
//   `stacks-block-time < deadline`; past it the tx is mined as
//   abort_by_response (ERR_DEADLINE_PASSED, u5009) and still pays its fee.
// - A higher-fee broadcast at the same nonce evicts the pending one
//   (dropped_replace_by_fee); tests can still force a race in which a miner
//   that already picked the replaced tx mines it. Mining one tx at a nonce
//   drops the others; broadcasting at a used nonce is rejected (BadNonce).

type Status = 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';
interface SimTx {
  txid: string;
  nonce: number;
  fee: bigint;
  size: number;
  deadline: number | null;
  signedAtMs: number;
  status: Status;
  minedAtChainS?: number;
}
interface Sign {
  atMs: number;
  nonce: number;
  fee: bigint;
  functionName: string;
  args: unknown[];
  postConditions: unknown;
  postConditionMode: unknown;
  size: number;
}

const LOOKUP_STEP_MS = 5_000;
const chain = {
  skewMs: 0,
  minFeeRate: Number.POSITIVE_INFINITY,
  slowLaneMs: Number.POSITIVE_INFINITY,
  failLookups: new Set<number>(),
  lookups: 0,
  // Optional hook run on every lookup, after the clock moved and before mining.
  script: undefined as undefined | ((lookup: number) => void),
  // Optional hook run when a signature is made (index of that signature).
  onSign: undefined as undefined | ((index: number) => void),
  txs: [] as SimTx[],
};
const signs: Sign[] = [];

const chainNowS = (): number => Math.floor((Date.now() + chain.skewMs) / 1000);
const argBytes = (a: unknown): number => {
  const t = (a as { type: unknown }).type;
  return typeof t === 'string' ? v7.serializeCV(a as v7.ClarityValue).length / 2 : v6.serializeCV(a as v6.ClarityValue).length;
};
// Wire size estimate: fixed envelope (auth, fee, nonce, signature, contract
// principal + function name) + serialized args + ~70 bytes per post-condition.
const txSize = (args: unknown[], pcs: unknown[]): number => 180 + args.reduce<number>((s, a) => s + argBytes(a), 0) + 70 * pcs.length;
const deadlineOf = (args: unknown[]): number | null => {
  const last = args[args.length - 1] as { type: unknown; value?: { value: unknown } };
  if (last.type === 'some' || last.type === v6.ClarityType.OptionalSome) return Number(last.value?.value);
  return null;
};

const mine = (tx: SimTx): void => {
  tx.minedAtChainS = chainNowS();
  tx.status = tx.deadline !== null && chainNowS() >= tx.deadline ? 'abort_by_response' : 'success';
  for (const other of chain.txs) if (other !== tx && other.nonce === tx.nonce && other.status === 'pending') other.status = 'dropped_replace_by_fee';
};
const runMiner = (): void => {
  const nonces = [...new Set(chain.txs.filter((t) => t.status === 'pending').map((t) => t.nonce))];
  for (const nonce of nonces) {
    const eligible = chain.txs
      .filter((t) => t.nonce === nonce && t.status === 'pending')
      .filter((t) => Number(t.fee) / t.size >= chain.minFeeRate || Date.now() - t.signedAtMs >= chain.slowLaneMs)
      .sort((a, b) => Number(b.fee - a.fee));
    if (eligible.length) mine(eligible[0]);
  }
};
// Lets the chain keep running after submitWithConfirmation has returned.
const advanceChain = (ms: number): void => {
  for (let t = 0; t < ms; t += LOOKUP_STEP_MS) {
    vi.setSystemTime(Date.now() + LOOKUP_STEP_MS);
    runMiner();
  }
};

const record = (opts: { functionName: string; functionArgs: unknown[]; nonce: unknown; fee: unknown; postConditions?: unknown[]; postConditionMode?: unknown }): Sign => {
  const s: Sign = {
    atMs: Date.now(),
    nonce: Number(opts.nonce),
    fee: BigInt(String(opts.fee)),
    functionName: opts.functionName,
    args: opts.functionArgs,
    postConditions: opts.postConditions,
    postConditionMode: opts.postConditionMode,
    size: txSize(opts.functionArgs, opts.postConditions || []),
  };
  signs.push(s);
  chain.onSign?.(signs.length - 1);
  return s;
};
const broadcastSim = (s: Sign): { txid: string } | { error: string; reason: string } => {
  if (chain.txs.some((t) => t.nonce === s.nonce && (t.status === 'success' || t.status === 'abort_by_response'))) {
    return { error: 'transaction rejected', reason: 'BadNonce' };
  }
  const txid = (chain.txs.length + 1).toString(16).padStart(64, '0');
  // Replace-by-fee: the node evicts the lower-fee tx at this nonce.
  for (const t of chain.txs) if (t.nonce === s.nonce && t.status === 'pending' && t.fee < s.fee) t.status = 'dropped_replace_by_fee';
  chain.txs.push({ txid, nonce: s.nonce, fee: s.fee, size: s.size, deadline: deadlineOf(s.args), signedAtMs: s.atMs, status: 'pending' });
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: never) => record(opts),
    broadcastTransaction: async (opts: { transaction: Sign }) => broadcastSim(opts.transaction),
  };
});
vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: never) => record(opts),
    broadcastTransaction: async (tx: Sign) => broadcastSim(tx),
  };
});
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      chain.lookups += 1;
      vi.setSystemTime(Date.now() + LOOKUP_STEP_MS);
      chain.script?.(chain.lookups);
      runMiner();
      if (chain.failLookups.has(chain.lookups)) throw new Error('simulated status lookup failure (HTTP 503)');
      const id = url.split('/').pop() as string;
      const tx = chain.txs.find((t) => `0x${t.txid}` === id);
      return { tx_status: tx ? tx.status : 'pending' };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 6, 12, 0, 0);
const NONCE = 41;
const BASE_FEE = BigInt(50_000);
const CAP = BigInt(150_000);
const saved = { ...CONFIG };

// What the caller stamps at prepare time (identical before and after the fix).
const prepareDeadline = (): number => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const expectedDeadline = (signMs: number): number => Math.floor(signMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

interface Op {
  name: string;
  submit: (fee: bigint) => Promise<string>;
}
const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const withdrawOp = (name: string, bins: number): Op => {
  const call = buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({ binId: 480 + i, amount: BigInt(1_000_000 + i), minX: BigInt(990 + i), minY: BigInt(1980 + i) })),
    SIGNER,
    { deadline: prepareDeadline() },
  );
  return { name, submit: (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }) };
};
const OPS: Record<string, () => Op> = {
  'add-liquidity (13-bin curve)': () => {
    const call = buildAddLiquidityCall(
      pool(),
      Array.from({ length: 13 }, (_, i) => ({
        binId: 494 + i,
        offset: i - 6,
        xAmount: BigInt(i >= 6 ? 20_000 : 0),
        yAmount: BigInt(i <= 6 ? 9_000_000 : 0),
        minDlp: BigInt(100 + i),
        maxXFee: BigInt(30),
        maxYFee: BigInt(30),
      })),
      SIGNER,
      { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: prepareDeadline() },
    );
    return { name: 'add', submit: (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }) };
  },
  'swap x-for-y': () => swapOp(true),
  'swap y-for-x': () => swapOp(false),
  'small withdrawal (1 bin)': () => withdrawOp('withdraw-small', 1),
  'large withdrawal (64 bins)': () => withdrawOp('withdraw-large', 64),
};
function swapOp(xForY: boolean): Op {
  const call = buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(xForY ? 25_000 : 11_000_000),
      minReceived: BigInt(xForY ? 10_900_000 : 24_000),
      xForY,
      maxSteps: 8,
      deadline: prepareDeadline(),
    },
    SIGNER,
  );
  return { name: xForY ? 'swap-xy' : 'swap-yx', submit: (fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }) };
}

// Prepare at T0, then the plan's earlier steps / preflight take 15 s before the
// first sign, as they do in a live tick.
const prepare = (key: string): Op => {
  const op = OPS[key]();
  vi.setSystemTime(Date.now() + 15_000);
  return op;
};
const run = (op: Op, baseFee = BASE_FEE): Promise<SubmitResult> => submitWithConfirmation(op.submit, baseFee, `sim ${op.name}`);

const serialized = (a: unknown): string => {
  const t = (a as { type: unknown }).type;
  return typeof t === 'string' ? v7.serializeCV(a as v7.ClarityValue) : Buffer.from(v6.serializeCV(a as v6.ClarityValue)).toString('hex');
};
const pcKey = (pcs: unknown): string => JSON.stringify(pcs, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));

// Every signature: deadline = sign time + TTL, strictly in the future on the
// wall clock; nonce, every non-deadline arg (amounts, min-out / min-dlp /
// min-x / min-y, bin ids, tolerance), post-conditions and their mode unchanged;
// fee never above the cap and strictly rising across bumps.
const expectSignInvariants = (): void => {
  expect(signs.length).toBeGreaterThan(0);
  const first = signs[0];
  // All signatures at once, so a failure shows the whole ladder of deadlines.
  expect(signs.map((s) => deadlineOf(s.args)), 'deadline of each signature (original, bump 1, ...)').toEqual(
    signs.map((s) => expectedDeadline(s.atMs)),
  );
  signs.forEach((s, i) => {
    expect(deadlineOf(s.args) as number, `sign #${i} deadline in the future`).toBeGreaterThan(s.atMs / 1000);
    expect(s.nonce).toBe(NONCE);
    expect(s.functionName).toBe(first.functionName);
    expect(s.args.slice(0, -1).map(serialized)).toEqual(first.args.slice(0, -1).map(serialized));
    expect(pcKey(s.postConditions)).toBe(pcKey(first.postConditions));
    expect(s.postConditionMode).toBe(first.postConditionMode);
    expect(s.fee <= CAP).toBe(true);
    if (i > 0) expect(s.fee > signs[i - 1].fee).toBe(true);
  });
};
// At most one terminal outcome per nonce on chain, and a resolved result names
// exactly that tx and status.
const expectSingleTerminal = (res?: SubmitResult): SimTx | undefined => {
  const terminal = chain.txs.filter((t) => t.status === 'success' || t.status === 'abort_by_response');
  expect(terminal.length).toBeLessThanOrEqual(1);
  if (res && terminal.length === 1 && (res.status === 'success' || res.status.startsWith('abort'))) {
    expect(res.txId).toBe(`0x${terminal[0].txid}`);
    expect(res.status).toBe(terminal[0].status);
  }
  return terminal[0];
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  Object.assign(chain, {
    skewMs: 0,
    minFeeRate: Number.POSITIVE_INFINITY,
    slowLaneMs: Number.POSITIVE_INFINITY,
    failLookups: new Set<number>(),
    lookups: 0,
    script: undefined,
    onSign: undefined,
    txs: [],
  });
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: Number(CAP),
  });
});
afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe.each(Object.keys(OPS))('%s: original + 3 fee bumps on a simulated chain', (key) => {
  it('never mined: 4 signatures, each with deadline = sign time + TTL; fees 0.05 -> 0.075 -> 0.1125 -> 0.15 STX', async () => {
    const op = prepare(key);
    const res = await run(op);
    expect(signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: CAP });
    expectSignInvariants();
    // Each re-sign comes after the previous deadline already passed: the
    // window that PR #14 exists to fix.
    for (let i = 1; i < signs.length; i++) expect(Math.floor(signs[i].atMs / 1000)).toBeGreaterThanOrEqual(deadlineOf(signs[i - 1].args) as number);
    expect(expectSingleTerminal(res)).toBeUndefined();
  });

  it('a bump that clears the fee rate is mined as success, not u5009', async () => {
    const op = prepare(key);
    // Rate that the 3rd bump (0.15 STX) reaches for this op but the original does not.
    const rate = (fee: bigint): number => Number(fee) / signs[0].size;
    chain.script = () => {
      if (signs.length === 1 && chain.minFeeRate === Number.POSITIVE_INFINITY) chain.minFeeRate = (rate(BigInt(112_500)) + rate(CAP)) / 2;
    };
    const res = await run(op);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: CAP });
    expectSignInvariants();
    const mined = expectSingleTerminal(res) as SimTx;
    expect(mined.fee).toBe(CAP);
    expect(mined.minedAtChainS as number).toBeLessThan(mined.deadline as number);
  });

  it('status lookup failures read as pending: no fabricated outcome, still fresh deadlines, real outcome found later', async () => {
    const op = prepare(key);
    // Lookups 1-30 fail (the first two confirmation windows and part of the
    // third); the 2nd bump clears the fee rate and is mined during the outage.
    for (let i = 1; i <= 30; i++) chain.failLookups.add(i);
    chain.script = () => {
      if (signs.length === 3 && chain.minFeeRate === Number.POSITIVE_INFINITY) chain.minFeeRate = Number(BigInt(112_500)) / signs[0].size;
    };
    const res = await run(op);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expectSignInvariants();
    expectSingleTerminal(res);
  });
});

describe('original confirming while a bump is in flight', () => {
  it('default TTL (120 s = confirmation timeout): the original can only land as u5009 once a bump exists; one terminal outcome, reported as such', async () => {
    const op = prepare('small withdrawal (1 bin)');
    let minedOriginal = false;
    chain.script = () => {
      if (!minedOriginal && signs.length === 2) {
        minedOriginal = true;
        mine(chain.txs[0]);
      }
    };
    const res = await run(op);
    expectSignInvariants();
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', txId: `0x${chain.txs[0].txid}`, bumps: 1 });
    expect(chain.txs[1].status).toBe('dropped_replace_by_fee');
    expect(expectSingleTerminal(res)?.txid).toBe(chain.txs[0].txid);
  });

  it('TTL 600 s: the original confirms as success after bump 1 was broadcast; the result names the original, once', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 600;
    const op = prepare('add-liquidity (13-bin curve)');
    let done = false;
    chain.script = () => {
      if (!done && signs.length === 2) {
        done = true;
        mine(chain.txs[0]);
      }
    };
    const res = await run(op);
    expectSignInvariants();
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${chain.txs[0].txid}`, bumps: 1 });
    expect(expectSingleTerminal(res)?.txid).toBe(chain.txs[0].txid);
  });

  it('original confirms in the gap before bump 2 is broadcast: resubmit is rejected (BadNonce) and the recheck reports the original', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 600;
    const op = prepare('swap x-for-y');
    // Mined between the 2nd window running out and bump 2 reaching the node.
    chain.onSign = (i) => {
      if (i === 2) mine(chain.txs[0]);
    };
    const res = await run(op);
    expectSignInvariants();
    expect(signs).toHaveLength(3);
    expect(chain.txs).toHaveLength(2);
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${chain.txs[0].txid}`, bumps: 2 });
    expectSingleTerminal(res);
  });
});

describe('clock skew between wall time (signing) and chain time (router check)', () => {
  it.each([
    ['chain 60 s behind wall', -60_000, true],
    ['chain 30 s ahead of wall', 30_000, true],
    ['chain 150 s ahead of wall (> TTL)', 150_000, false],
  ])('%s', async (_label, skewMs, succeeds) => {
    chain.skewMs = skewMs;
    const op = prepare('small withdrawal (1 bin)');
    chain.script = () => {
      if (signs.length === 2 && chain.minFeeRate === Number.POSITIVE_INFINITY) chain.minFeeRate = Number(BigInt(75_000)) / signs[0].size;
    };
    const res = await run(op);
    expect(res.ok).toBe(succeeds);
    // The fix stamps from the local wall clock by design.
    expectSignInvariants();
    const mined = expectSingleTerminal(res) as SimTx;
    expect(mined.fee).toBe(BigInt(75_000));
    // Finding: with the chain ahead by more than the TTL, even a freshly
    // stamped bump is already expired when it is mined.
    if (!succeeds) expect(res.status).toBe('abort_by_response');
  });
});

describe('fee cap exhaustion', () => {
  it('base fee 0.1 STX: one bump to the cap, then timeout_max_fee; no signature above the cap, no further broadcast', async () => {
    const op = prepare('large withdrawal (64 bins)');
    const res = await run(op, BigInt(100_000));
    expect(signs.map((s) => s.fee)).toEqual([BigInt(100_000), CAP]);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: CAP });
    expectSignInvariants();
    expect(expectSingleTerminal(res)).toBeUndefined();
  });

  it('base fee above the cap is clamped; the only signature still carries a fresh deadline', async () => {
    const op = prepare('swap y-for-x');
    const res = await run(op, BigInt(400_000));
    expect(signs.map((s) => s.fee)).toEqual([CAP]);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: CAP });
    expectSignInvariants();
  });
});

describe('large withdrawal: why u5009 still recurs after the fix', () => {
  // The fee is size-blind (one absolute uSTX number for any call) and capped,
  // while miners order by fee rate. A 64-bin withdrawal is ~20x the bytes of a
  // 1-bin one, so the same fee buys ~1/20 of the rate.
  it('the same fee ladder confirms a 1-bin withdrawal but leaves a 64-bin one in the mempool until its fresh deadline passes', async () => {
    const small = prepare('small withdrawal (1 bin)');
    let smallSize = 0;
    chain.script = () => {
      if (chain.minFeeRate === Number.POSITIVE_INFINITY && signs.length) {
        smallSize = signs[0].size;
        chain.minFeeRate = Number(BigInt(75_000)) / smallSize;
      }
    };
    chain.slowLaneMs = 180_000;
    const smallRes = await run(small);
    expect(smallRes).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expectSignInvariants();
    const rateNeeded = chain.minFeeRate;

    // Same chain conditions, 64 bins, next nonce slot in a fresh mempool.
    signs.length = 0;
    chain.txs = [];
    chain.script = undefined;
    const large = prepare('large withdrawal (64 bins)');
    const largeRes = await run(large);
    expectSignInvariants();
    expect(signs[0].size).toBeGreaterThan(15 * smallSize);
    expect(Number(CAP) / signs[0].size).toBeLessThan(rateNeeded);
    // Loop gives up with the max-fee bump still pending...
    expect(largeRes).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: CAP });
    // ...it has 120 s of deadline but needs 180 s to get in at that rate, so it
    // lands later as ERR_DEADLINE_PASSED and pays the 0.15 STX cap.
    advanceChain(240_000);
    const landed = expectSingleTerminal() as SimTx;
    expect(landed.status).toBe('abort_by_response');
    expect(landed.fee).toBe(CAP);
    expect(landed.minedAtChainS as number).toBeGreaterThanOrEqual(landed.deadline as number);
  });
});
