import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cvToHex, deserializeCV, responseOkCV, tupleCV, uintCV } from '@stacks/transactions';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, prepareAddLiquidity, prepareWithdrawLiquidity } from '../src/liquidity';
import { prepareSwap } from '../src/swap';
import { SubmitResult, signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Fee-bump verification on a simulated chain. Only things that exist on both
// ea8e689 (before PR #14) and 49d5276 (PR #14) are imported, so the same file runs
// against either commit. Everything from the prepare* builders through
// submitWithConfirmation and the real sign/broadcast wrappers is the shipped code.
// Stubbed: makeContractCall / broadcastTransaction (v6 and v7), the BFF fetchers,
// the tx-status lookup and the read-only endpoint. No network, no keys.
//
// The chain model:
// - wall clock = Date (faked); chain clock (stacks-block-time) = wall + skew.
// - every tx-status lookup advances the wall clock by POLL_STEP_MS.
// - a tx is mined when the scenario says so; at mining the router checks
//   stacks-block-time <= deadline (else err u5009) and, for withdrawals,
//   dlmm-core checks each bin's minimums against the chain's bin balances.
// - once a nonce is mined, other txs at that nonce are dropped_replace_by_fee and
//   new broadcasts at that nonce are rejected (BadNonce).

const POLL_STEP_MS = 61_000;
const T0 = Date.UTC(2026, 11, 3, 18, 0, 0);
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const NONCE = 41;
const ACTIVE = 312; // unsigned; signed -188

type Status = 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';
interface SimTx {
  txid: string;
  index: number;
  nonce: number;
  fee: bigint;
  signedAtMs: number;
  functionName: string;
  args: unknown[];
  postConditions: unknown;
  postConditionMode: unknown;
  status: Status;
  reason?: string;
}
interface Bin {
  x: bigint;
  y: bigint;
  shares: bigint;
}

const sim = {
  txs: [] as SimTx[],
  minedNonces: new Set<number>(),
  skewMs: 0,
  lookups: 0,
  // which signed tx (0 = original) gets mined, and how long after its broadcast
  mineIndex: null as number | null,
  mineDelayMs: 30_000,
  // mine the original (in a block mineDelayMs after it was signed, which the
  // status API has not reported yet) just before this tx index is broadcast
  mineOriginalBeforeBroadcastOf: null as number | null,
  // mine the original right after this tx index has been accepted
  mineOriginalAfterBroadcastOf: null as number | null,
  lookupFails: (_n: number) => false,
  chainBins: new Map<number, Bin>(),
  ladderBins: new Map<number, Bin>(),
  userBins: [] as number[],
};

const resetSim = () => {
  sim.txs = [];
  sim.minedNonces = new Set();
  sim.skewMs = 0;
  sim.lookups = 0;
  sim.mineIndex = null;
  sim.mineDelayMs = 30_000;
  sim.mineOriginalBeforeBroadcastOf = null;
  sim.mineOriginalAfterBroadcastOf = null;
  sim.lookupFails = () => false;
  sim.chainBins = new Map();
  sim.ladderBins = new Map();
  sim.userBins = [];
};

const chainSecAt = (wallMs: number) => Math.floor((wallMs + sim.skewMs) / 1000);

// Reads the trailing (optional uint) deadline from a v6 or v7 Clarity value.
const deadlineOf = (args: unknown[]): number | null => {
  const last = args[args.length - 1] as { type: unknown; value?: { value: bigint | string } };
  if (!last?.value || last.type === 'none' || last.type === 9) return null;
  return Number(last.value.value);
};

const coreWithdrawFailure = (args: unknown[]): string | null => {
  const list = args[0] as { value: { value: Record<string, { value: bigint | string }> }[] };
  for (const item of list.value) {
    const d = item.value;
    const unsigned = Number(d['bin-id'].value) + 500;
    const bin = sim.chainBins.get(unsigned);
    if (!bin) return `ERR_NO_BIN_SHARES bin ${unsigned - 500}`;
    const amount = BigInt(d.amount.value);
    const minX = BigInt(d['min-x-amount'].value);
    const minY = BigInt(d['min-y-amount'].value);
    const x = (amount * bin.x) / bin.shares;
    const y = (amount * bin.y) / bin.shares;
    if (minX + minY === BigInt(0) || x + y === BigInt(0)) return `ERR_INVALID_AMOUNT u1002 bin ${unsigned - 500}`;
    if (x < minX) return `ERR_MINIMUM_X_AMOUNT u1022 bin ${unsigned - 500}`;
    if (y < minY) return `ERR_MINIMUM_Y_AMOUNT u1023 bin ${unsigned - 500}`;
  }
  return null;
};

// atMs: wall time the block was produced. The status API may only report it
// at the next lookup, but the router's clock check uses the block's own time.
const mine = (tx: SimTx, atMs: number) => {
  if (sim.minedNonces.has(tx.nonce)) return;
  sim.minedNonces.add(tx.nonce);
  const deadline = deadlineOf(tx.args);
  let failure: string | null = null;
  if (tx.functionName === 'withdraw-liquidity-same-multi') failure = coreWithdrawFailure(tx.args);
  const blockTime = chainSecAt(atMs);
  if (!failure && deadline !== null && blockTime > deadline) {
    failure = `ERR_DEADLINE_PASSED u5009 (block-time ${blockTime} > deadline ${deadline})`;
  }
  tx.status = failure ? 'abort_by_response' : 'success';
  tx.reason = failure ?? undefined;
  for (const other of sim.txs) {
    if (other !== tx && other.nonce === tx.nonce && other.status === 'pending') other.status = 'dropped_replace_by_fee';
  }
};

const tick = () => {
  if (sim.mineIndex === null) return;
  const tx = sim.txs[sim.mineIndex];
  if (tx && tx.status === 'pending' && Date.now() >= tx.signedAtMs + sim.mineDelayMs) mine(tx, tx.signedAtMs + sim.mineDelayMs);
};

const record = (opts: {
  functionName: string;
  functionArgs: unknown[];
  nonce: number | bigint;
  fee: number | bigint;
  postConditions: unknown;
  postConditionMode: unknown;
}) => ({
  functionName: opts.functionName,
  args: opts.functionArgs,
  nonce: Number(opts.nonce),
  fee: BigInt(opts.fee),
  postConditions: opts.postConditions,
  postConditionMode: opts.postConditionMode,
  signedAtMs: Date.now(),
});

const broadcast = (signed: ReturnType<typeof record>) => {
  const index = sim.txs.length;
  if (sim.mineOriginalBeforeBroadcastOf === index && sim.txs[0]) mine(sim.txs[0], sim.txs[0].signedAtMs + sim.mineDelayMs);
  if (sim.minedNonces.has(signed.nonce)) return { error: 'transaction rejected', reason: 'BadNonce' };
  const txid = (index + 1).toString(16).padStart(64, '0');
  sim.txs.push({ ...signed, txid, index, status: 'pending' });
  if (sim.mineOriginalAfterBroadcastOf === index && sim.txs[0]) mine(sim.txs[0], sim.txs[0].signedAtMs + sim.mineDelayMs);
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof record>[0]) => record(opts),
    broadcastTransaction: async (o: { transaction: ReturnType<typeof record> }) => broadcast(o.transaction),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof record>[0]) => record(opts),
    broadcastTransaction: async (tx: ReturnType<typeof record>) => broadcast(tx),
  };
});

// getTransaction (src/wallet.ts) -> fetchJson. Each lookup is one poll step.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const n = sim.lookups++;
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      tick();
      if (sim.lookupFails(n)) throw new Error('GET /extended/v1/tx failed (502)');
      const id = url.split('/').pop() as string;
      const tx = sim.txs.find((t) => `0x${t.txid}` === id);
      return { tx_status: tx ? tx.status : 'pending' };
    },
  };
});

const toBff = (id: number, b: Bin) => ({
  bin_id: id,
  reserve_x: String(b.x),
  reserve_y: String(b.y),
  liquidity: String(b.shares),
  price: String(100_000_000),
});

vi.mock('../src/bitflow', async () => {
  const actual = await vi.importActual<typeof import('../src/bitflow')>('../src/bitflow');
  return {
    ...actual,
    fetchQuotesPool: async () => ({
      pool_id: 'dlmm_6',
      pool_token: POOL,
      core_address: '',
      token_x: CONFIG.BASE_TOKEN_CONTRACT,
      token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
      active_bin: ACTIVE,
      pool_status: true,
      x_protocol_fee: 4,
      x_provider_fee: 6,
      x_variable_fee: 0,
      y_protocol_fee: 4,
      y_provider_fee: 6,
      y_variable_fee: 0,
    }),
    fetchPoolBins: async () => ({
      success: true,
      pool_id: 'dlmm_6',
      bins: [...sim.ladderBins.entries()].map(([id, b]) => toBff(id, b)),
    }),
    fetchUserBins: async () => sim.userBins.map((id) => ({ bin_id: id, userShares: '1000000' })),
  };
});

// Read-only endpoint (get-bin-balances / get-total-supply), answered from the
// chain model the way Hiro answers it. Only reached by code that reads the chain.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = String(url);
  const fn = u.split('/').pop() as string;
  if (!u.includes('/v2/contracts/call-read/')) return realFetch(url as string, init);
  const id = Number((deserializeCV(JSON.parse(String(init?.body)).arguments[0]) as { value: bigint }).value);
  const bin = sim.chainBins.get(id);
  if (!bin) return new Response('no such bin', { status: 404 });
  const cv =
    fn === 'get-bin-balances'
      ? responseOkCV(tupleCV({ 'x-balance': uintCV(bin.x), 'y-balance': uintCV(bin.y), 'bin-shares': uintCV(bin.shares) }))
      : responseOkCV(uintCV(bin.shares));
  return new Response(JSON.stringify({ okay: true, result: cvToHex(cv) }), { status: 200 });
}) as typeof fetch;

// Balanced ladder around the active bin: Y below, X above, both in the active bin.
const seedBins = (ids: number[]) => {
  for (const id of new Set([...ids, ACTIVE])) {
    const b: Bin = {
      x: id >= ACTIVE ? BigInt(5_000_000) : BigInt(0),
      y: id <= ACTIVE ? BigInt(5_000_000) : BigInt(0),
      shares: BigInt(100_000_000),
    };
    sim.ladderBins.set(id, { ...b });
    sim.chainBins.set(id, { ...b });
  }
  sim.userBins = ids;
};

type Kind = 'add' | 'swap' | 'withdraw-small' | 'withdraw-large';
const LARGE = Array.from({ length: 80 }, (_, i) => 280 + i);

// Prepares the call the way the kit does, then hands back the submit closure
// the kit passes to submitWithConfirmation (primitives.ts broadcast/broadcastV7).
const prepare = async (kind: Kind): Promise<(fee: bigint) => Promise<string>> => {
  if (kind === 'swap') {
    seedBins([ACTIVE - 1, ACTIVE, ACTIVE + 1]);
    const { call } = await prepareSwap({ poolId: 'dlmm_6', signer: SIGNER, sell: 'base', amountIn: BigInt(10_000) });
    return (fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee });
  }
  if (kind === 'add') {
    seedBins([ACTIVE]);
    sim.userBins = [];
    const { call } = await prepareAddLiquidity({
      poolId: 'dlmm_6',
      signer: SIGNER,
      xAmount: BigInt(10_000),
      yAmount: BigInt(10_000),
    });
    return (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });
  }
  seedBins(kind === 'withdraw-small' ? [ACTIVE] : LARGE);
  const { call } = await prepareWithdrawLiquidity({ poolId: 'dlmm_6', signer: SIGNER, percentage: 100 });
  return (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });
};

const run = async (kind: Kind): Promise<SubmitResult> => {
  const submit = await prepare(kind);
  vi.setSystemTime(Date.now() + 2_000); // prepare -> first sign
  return submitWithConfirmation(submit, BigInt(50_000), `sim ${kind}`);
};

// Invariants every scenario must hold.
const expectEverySignHealthy = () => {
  expect(sim.txs.length).toBeGreaterThan(0);
  const first = sim.txs[0];
  for (const tx of sim.txs) {
    // deadline = sign time + configured TTL, on every signature
    expect(deadlineOf(tx.args)).toBe(Math.floor(tx.signedAtMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    // nonce, amounts, slippage bounds, post-conditions and mode never change
    expect(tx.nonce).toBe(NONCE);
    expect(tx.functionName).toBe(first.functionName);
    expect(tx.args.slice(0, -1)).toEqual(first.args.slice(0, -1));
    expect(tx.postConditions).toEqual(first.postConditions);
    expect(tx.postConditionMode).toEqual(first.postConditionMode);
    // the fee cap is never exceeded and fees only go up
    expect(tx.fee <= BigInt(CONFIG.MAX_TX_FEE_USTX)).toBe(true);
    if (tx.index > 0) expect(tx.fee > sim.txs[tx.index - 1].fee).toBe(true);
  }
};

// Exactly one terminal outcome, and it agrees with the chain.
const expectSingleTerminal = (res: SubmitResult) => {
  const mined = sim.txs.filter((t) => t.status === 'success' || t.status.startsWith('abort'));
  expect(mined.length).toBeLessThanOrEqual(1);
  if (res.status === 'success' || res.status.startsWith('abort')) {
    expect(mined).toHaveLength(1);
    expect(res.txId).toBe(`0x${mined[0].txid}`);
    expect(res.status).toBe(mined[0].status);
    expect(res.ok).toBe(mined[0].status === 'success');
  } else {
    expect(res.ok).toBe(false);
  }
};

const saved = { ...CONFIG };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  resetSim();
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    SIGNER_ADDRESS: SIGNER,
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
    LIQUIDITY_SLIPPAGE_BPS: 100,
    SWAP_SLIPPAGE_BPS: 100,
    STACKS_CALL_MAX_RETRIES: 0,
  });
});
afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

const KINDS: Kind[] = ['add', 'swap', 'withdraw-small', 'withdraw-large'];

describe.each(KINDS)('%s: original + 3 fee bumps on a simulated chain', (kind) => {
  it('stays pending through every bump, then the last bump is mined and succeeds', async () => {
    sim.mineIndex = 3;
    const res = await run(kind);
    expect(sim.txs.map((t) => t.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    expectEverySignHealthy();
    expect(sim.txs[3].reason).toBeUndefined();
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expectSingleTerminal(res);
  });

  it('a bump mined after the original deadline still succeeds (each bump has its own window)', async () => {
    sim.mineIndex = 1;
    const res = await run(kind);
    expect(Math.floor(sim.txs[1].signedAtMs / 1000)).toBeGreaterThan(deadlineOf(sim.txs[0].args) as number);
    expectEverySignHealthy();
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expectSingleTerminal(res);
  });

  it('nothing ever mines: times out after 3 bumps with one terminal outcome', async () => {
    const res = await run(kind);
    expect(sim.txs).toHaveLength(4);
    expectEverySignHealthy();
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectSingleTerminal(res);
  });
});

describe.each(KINDS)('%s: original confirms while a bump is in flight', (kind) => {
  it('bump broadcast is rejected (nonce used): reports the original, once', async () => {
    sim.mineOriginalBeforeBroadcastOf = 1;
    sim.mineDelayMs = 110_000;
    const res = await run(kind);
    expect(sim.txs).toHaveLength(1);
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${sim.txs[0].txid}`, bumps: 1 });
    expectEverySignHealthy();
    expectSingleTerminal(res);
  });

  it('bump is accepted, then the original wins the nonce: bump is dropped, original reported', async () => {
    sim.mineOriginalAfterBroadcastOf = 1;
    sim.mineDelayMs = 110_000;
    const res = await run(kind);
    expect(sim.txs[1].status).toBe('dropped_replace_by_fee');
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${sim.txs[0].txid}`, bumps: 1 });
    expectEverySignHealthy();
    expectSingleTerminal(res);
  });
});

describe.each(KINDS)('%s: tx status lookups fail', (kind) => {
  it('intermittent lookup failures are treated as pending, not as a failure', async () => {
    sim.lookupFails = (n) => n % 2 === 0;
    sim.mineIndex = 2;
    const res = await run(kind);
    expectEverySignHealthy();
    // A failed lookup can hide the mined bump for one window, so the kit may try
    // one more replacement; that broadcast is rejected (nonce used) and the
    // re-check reports bump 2. No false failure, one outcome.
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${sim.txs[2].txid}` });
    expectSingleTerminal(res);
  });

  it('lookups down for two whole windows, then back: the bump that mined is found', async () => {
    sim.lookupFails = (n) => n < 6;
    sim.mineIndex = 2;
    const res = await run(kind);
    expectEverySignHealthy();
    expect(res.ok).toBe(true);
    expectSingleTerminal(res);
  });
});

describe.each(KINDS)('%s: wall clock vs chain clock skew', (kind) => {
  it('chain time 90 s behind wall time: bumps still land inside their window', async () => {
    sim.skewMs = -90_000;
    sim.mineIndex = 3;
    const res = await run(kind);
    expectEverySignHealthy();
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3 });
    expectSingleTerminal(res);
  });

  it('chain time 60 s ahead of wall time, mined 30 s after sign: still inside the 120 s TTL', async () => {
    sim.skewMs = 60_000;
    sim.mineIndex = 2;
    const res = await run(kind);
    expectEverySignHealthy();
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expectSingleTerminal(res);
  });
});

describe.each(KINDS)('%s: fee cap exhaustion', (kind) => {
  it('stops at the cap with timeout_max_fee and never signs above it', async () => {
    CONFIG.MAX_TX_FEE_USTX = 60_000;
    const res = await run(kind);
    expect(sim.txs.map((t) => t.fee)).toEqual([BigInt(50_000), BigInt(60_000)]);
    expectEverySignHealthy();
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(60_000) });
    expectSingleTerminal(res);
  });

  it('the capped bump, mined late in its window, succeeds', async () => {
    CONFIG.MAX_TX_FEE_USTX = 60_000;
    sim.mineIndex = 1;
    sim.mineDelayMs = 100_000;
    const res = await run(kind);
    expectEverySignHealthy();
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, fee: BigInt(60_000) });
    expectSingleTerminal(res);
  });

  it('a base fee above the cap is clamped and no bump is attempted', async () => {
    CONFIG.MAX_TX_FEE_USTX = 40_000;
    const res = await run(kind);
    expect(sim.txs.map((t) => t.fee)).toEqual([BigInt(40_000)]);
    expectEverySignHealthy();
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0 });
    expectSingleTerminal(res);
  });
});

// Why the problem kept showing up on a larger withdrawal after PR #14: the
// deadline is fine (above), but each bin's min-x/min-y comes from the quote
// ladder. A large withdrawal spans the bins next to the active bin, where swaps
// keep changing the X/Y mix; if any one bin moved since the snapshot, dlmm-core
// rejects the whole call. Mirrors mainnet tx 0x9b5b6378... (77 bins, nonce 457).
describe('large withdrawal against a ladder that lags the chain', () => {
  it('one near-active bin moved: every bump still carries a fresh deadline and the withdrawal succeeds', async () => {
    seedBins(LARGE);
    // the active bin traded down to mostly Y on-chain; the ladder still shows the old mix
    sim.chainBins.set(ACTIVE, { x: BigInt(300_000), y: BigInt(9_700_000), shares: BigInt(100_000_000) });
    sim.mineIndex = 1;
    const { call } = await prepareWithdrawLiquidity({ poolId: 'dlmm_6', signer: SIGNER, percentage: 100 });
    vi.setSystemTime(Date.now() + 2_000);
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
      BigInt(50_000),
      'sim withdraw-large stale ladder',
    );
    expectEverySignHealthy();
    expect(sim.txs[1].reason).toBeUndefined();
    expect(res).toMatchObject({ ok: true, status: 'success' });
    expectSingleTerminal(res);
  });
});

// What the deadline fix still misses. These pin current behaviour (they pass on
// every commit) so a later change that closes the gap has to update them.
describe('documented limits (not fixed here)', () => {
  it('the deadline comes from the wall clock: a chain clock running ahead by more than TTL minus inclusion time still fails every broadcast', async () => {
    sim.skewMs = 100_000; // stacks-block-time 100 s ahead of this host
    sim.mineIndex = 0; // mined 30 s after sign: block-time = sign + 130 s > sign + 120 s
    const res = await run('withdraw-small');
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response' });
    expect(sim.txs[0].reason).toMatch(/u5009/);
    expectSingleTerminal(res);
  });

  it('per-bin minimums are fixed at prepare time: a bin that moves during the bump window fails the bump that lands', async () => {
    seedBins(LARGE);
    sim.mineIndex = 2;
    const { call } = await prepareWithdrawLiquidity({ poolId: 'dlmm_6', signer: SIGNER, percentage: 100 });
    vi.setSystemTime(Date.now() + 2_000);
    // ~4 minutes later, before bump 2 lands, a swap drains most of the X from the active bin
    const submit = (fee: bigint) => {
      if (sim.txs.length === 2) sim.chainBins.set(ACTIVE, { x: BigInt(200_000), y: BigInt(9_800_000), shares: BigInt(100_000_000) });
      return broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });
    };
    const res = await submitWithConfirmation(submit, BigInt(50_000), 'sim withdraw-large drift during bumps');
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 2 });
    expect(sim.txs[2].reason).toMatch(/ERR_MINIMUM_X_AMOUNT u1022 bin -188/);
    expectSingleTerminal(res);
  });
});
