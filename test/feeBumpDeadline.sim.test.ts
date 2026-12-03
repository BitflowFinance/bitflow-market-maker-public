// Independent verification of PR #14 (re-stamp the router deadline on every
// sign) against a simulated Stacks chain.
//
// What is real: the tick primitives (withdrawLiquidity, swap), the prepare*
// builders, broadcastLiquidity / signAndBroadcast and the whole
// submitWithConfirmation replace-by-fee loop.
// What is simulated: signing (makeContractCall), broadcast, tx-status lookups,
// BFF pool reads and the clock. Nothing here touches the network or a key:
// global fetch is replaced by a spy that throws and every test asserts it was
// never called.
//
// This file only uses exports that exist both before the fix (ea8e689) and
// after it, so the same file runs on both commits. The deadline argument is
// located as the trailing `(optional uint)` of each router call, which is where
// it lives in both versions.
//
// Simulated chain rules (see SimChain below):
// - Wall time is the faked Date. Chain time (stacks-block-time) is wall time
//   plus a configurable skew, in whole seconds.
// - One poll round of pollOutcome advances wall time by POLL_STEP_MS (the
//   default TX_POLL_INTERVAL_MS of 5s), then lets the miner policy act.
// - A mined call whose chain time is past its deadline aborts with (err u5009),
//   like the routers' ERR_DEADLINE_PASSED, and still pays its fee.
// - One tx per nonce can ever be mined. A later broadcast at a used nonce is
//   rejected (BadNonce); a same-nonce broadcast must pay strictly more than the
//   pending one (ConflictingNonceInMempool otherwise) and marks it
//   dropped_replace_by_fee.
// - A miner may still include a replaced tx it saw first (the "original
//   confirms while a bump is in flight" race).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, prepareAddLiquidity, prepareWithdrawLiquidity } from '../src/liquidity';
import { swap as swapPrimitive, withdrawLiquidity as withdrawPrimitive } from '../src/primitives';
import { submitWithConfirmation } from '../src/wallet';

// ---------------------------------------------------------------- simulation

type Status = 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';

interface Signed {
  simId: number;
  lib: 'v6' | 'v7';
  signMs: number;
  nonce: number;
  fee: bigint;
  functionName: string;
  args: unknown[];
  argHex: string[];
  pcHex: string[];
  pcMode: unknown;
  bytes: number;
}

interface Attempt extends Signed {
  txid: string;
  broadcastMs: number;
  status: Status;
  deadline: number | null;
  minedChainTime?: number;
  minedWallMs?: number;
  result?: string;
}

type MinerPolicy = (chain: SimChain) => Attempt | null;

const SIG_OVERHEAD_BYTES = 180; // header + single-sig spending condition, roughly

const hex = (b: Uint8Array | string): string => (typeof b === 'string' ? b : Buffer.from(b).toString('hex'));
const cvHex = (lib: 'v6' | 'v7', cv: unknown): string =>
  lib === 'v7' ? hex(v7.serializeCV(cv as v7.ClarityValue)) : hex(v6.serializeCV(cv as v6.ClarityValue));
const pcHexOf = (lib: 'v6' | 'v7', pc: unknown): string =>
  lib === 'v7'
    ? hex(v7.serializePostConditionWire(v7.postConditionToWire(pc as v7.PostCondition)))
    : hex(v6.serializePostCondition(pc as v6.PostCondition));

// Reads the uint inside a serialized `(some u<n>)`: 0a 01 + 16-byte big-endian.
const deadlineFromHex = (h: string): number | null => (h.startsWith('0a01') ? Number(BigInt(`0x${h.slice(4)}`)) : null);

class SimChain {
  wallStartMs: number;
  skewMs = 0; // chain time minus wall time
  pollStepMs = 5_000;
  signs: Signed[] = [];
  attempts: Attempt[] = [];
  minedByNonce = new Map<number, Attempt>();
  policy: MinerPolicy = () => null;
  lookupDown: (wallMs: number) => boolean = () => false;
  lookups = 0;
  failedLookups = 0;
  private nextSimId = 1;

  constructor(startMs: number) {
    this.wallStartMs = startMs;
  }

  now(): number {
    return Date.now();
  }
  elapsed(): number {
    return Date.now() - this.wallStartMs;
  }
  chainTimeSec(): number {
    return Math.floor((Date.now() + this.skewMs) / 1000);
  }

  sign(lib: 'v6' | 'v7', opts: Record<string, unknown>): { simId: number } {
    const args = opts.functionArgs as unknown[];
    const pcs = (opts.postConditions as unknown[]) ?? [];
    const argHex = args.map((a) => cvHex(lib, a));
    const pcHex = pcs.map((p) => pcHexOf(lib, p));
    const bytes =
      SIG_OVERHEAD_BYTES +
      String(opts.contractName).length +
      String(opts.functionName).length +
      argHex.reduce((n, h) => n + h.length / 2, 0) +
      pcHex.reduce((n, h) => n + h.length / 2, 0);
    const s: Signed = {
      simId: this.nextSimId++,
      lib,
      signMs: Date.now(),
      nonce: Number(opts.nonce),
      fee: BigInt(opts.fee as bigint),
      functionName: String(opts.functionName),
      args,
      argHex,
      pcHex,
      pcMode: opts.postConditionMode,
      bytes,
    };
    this.signs.push(s);
    return { simId: s.simId };
  }

  broadcast(token: { simId: number }): { txid: string } | { error: string; reason: string } {
    const s = this.signs.find((x) => x.simId === token.simId);
    if (!s) throw new Error('broadcast of a tx the simulator never signed');
    if (this.minedByNonce.has(s.nonce)) return { error: 'transaction rejected', reason: 'BadNonce' };
    const pending = this.attempts.find((a) => a.nonce === s.nonce && a.status === 'pending');
    if (pending && pending.fee >= s.fee) return { error: 'transaction rejected', reason: 'ConflictingNonceInMempool' };
    if (pending) pending.status = 'dropped_replace_by_fee';
    const txid = s.simId.toString(16).padStart(64, '0');
    this.attempts.push({
      ...s,
      txid,
      broadcastMs: Date.now(),
      status: 'pending',
      deadline: deadlineFromHex(s.argHex[s.argHex.length - 1]),
    });
    return { txid };
  }

  mine(a: Attempt): void {
    if (this.minedByNonce.has(a.nonce)) throw new Error('simulator bug: nonce mined twice');
    const t = this.chainTimeSec();
    a.minedChainTime = t;
    a.minedWallMs = Date.now();
    if (a.deadline !== null && t > a.deadline) {
      a.status = 'abort_by_response';
      a.result = '(err u5009)';
    } else {
      a.status = 'success';
      a.result = '(ok true)';
    }
    this.minedByNonce.set(a.nonce, a);
    for (const o of this.attempts) if (o !== a && o.nonce === a.nonce && o.status === 'pending') o.status = 'dropped_replace_by_fee';
  }

  tick(): void {
    vi.setSystemTime(Date.now() + this.pollStepMs);
    const pick = this.policy(this);
    if (pick && !this.minedByNonce.has(pick.nonce)) this.mine(pick);
  }

  // Keeps the chain running after submitWithConfirmation returned, to compare
  // what it reported with what the chain eventually did.
  runFor(ms: number): void {
    const end = Date.now() + ms;
    while (Date.now() < end) this.tick();
  }

  status(txid: string): { tx_status: string; tx_result?: { repr: string } } {
    // pollOutcome checks the original first in every round, so a lookup of the
    // first broadcast marks one poll round.
    if (this.attempts[0] && txid === this.attempts[0].txid) this.tick();
    this.lookups++;
    if (this.lookupDown(this.elapsed())) {
      this.failedLookups++;
      throw new Error('503 Service Unavailable (simulated status outage)');
    }
    const a = this.attempts.find((x) => x.txid === txid);
    if (!a) return { tx_status: '' };
    return { tx_status: a.status, ...(a.result ? { tx_result: { repr: a.result } } : {}) };
  }

  terminal(): Attempt[] {
    return this.attempts.filter((a) => a.status === 'success' || a.status === 'abort_by_response');
  }
  byIndex(i: number): Attempt | undefined {
    return this.attempts[i];
  }
}

// Miner policies ------------------------------------------------------------

// Mine broadcast attempt #i (0 = original) `delayMs` after it was broadcast,
// even if it has been replaced since (the miner saw it first).
const mineAttemptAfter =
  (i: number, delayMs: number): MinerPolicy =>
  (c) => {
    const a = c.byIndex(i);
    return a && Date.now() >= a.broadcastMs + delayMs ? a : null;
  };

// Mine attempt #i once wall time reaches its sign time + offsetMs.
const mineAttemptAtSignPlus =
  (i: number, offsetMs: number): MinerPolicy =>
  (c) => {
    const a = c.byIndex(i);
    return a && Date.now() >= a.signMs + offsetMs ? a : null;
  };

const mineOriginalAtElapsed =
  (elapsedMs: number): MinerPolicy =>
  (c) =>
    c.elapsed() >= elapsedMs ? c.byIndex(0) ?? null : null;

// Fee-rate market: the latest pending tx is included once fee / bytes reaches
// the going rate (uSTX per byte). rate(wallElapsedMs) lets the market clear.
const feeRateMiner =
  (rate: (elapsedMs: number) => number): MinerPolicy =>
  (c) => {
    const pending = c.attempts.filter((a) => a.status === 'pending');
    const top = pending[pending.length - 1];
    if (!top) return null;
    return Number(top.fee) / top.bytes >= rate(c.elapsed()) ? top : null;
  };

// ------------------------------------------------------------------ mocks

const H = vi.hoisted(() => ({
  chain: null as unknown as InstanceType<any>,
  fixture: { userBins: [] as unknown[], poolBins: [] as unknown[], quotes: {} as unknown },
}));

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Record<string, unknown>) => H.chain.sign('v7', opts),
    broadcastTransaction: async (o: { transaction: { simId: number } }) => H.chain.broadcast(o.transaction),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Record<string, unknown>) => H.chain.sign('v6', opts),
    broadcastTransaction: async (tx: { simId: number }) => H.chain.broadcast(tx),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const tx = /\/extended\/v1\/tx\/0x([0-9a-f]{64})$/.exec(url);
      if (tx) return H.chain.status(tx[1]);
      if (/\/extended\/v1\/address\/[^/]+\/balances$/.test(url)) {
        return {
          stx: { balance: '100000000' },
          fungible_tokens: {
            [`${CONFIG.BASE_TOKEN_CONTRACT}::${CONFIG.BASE_ASSET_NAME}`]: { balance: '100000000' },
            [`${CONFIG.QUOTE_TOKEN_CONTRACT}::${CONFIG.QUOTE_ASSET_NAME}`]: { balance: '100000000000' },
          },
        };
      }
      throw new Error(`unexpected node request in simulation: ${url}`);
    },
  };
});

vi.mock('../src/bitflow', async () => {
  const actual = await vi.importActual<typeof import('../src/bitflow')>('../src/bitflow');
  return {
    ...actual,
    fetchQuotesPool: async () => H.fixture.quotes,
    fetchPoolBins: async () => ({ success: true, pool_id: POOL_ID, bins: H.fixture.poolBins }),
    fetchUserBins: async () => H.fixture.userBins,
  };
});

// --------------------------------------------------------------- fixtures

const POOL_ID = 'dlmm_1';
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);
const NONCE = 42;
const BASE_FEE = BigInt(50_000);
const CAP = BigInt(150_000);
const LADDER = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)];
const ACTIVE = 500;
const saved = { ...CONFIG };
const fetchSpy = vi.fn(async () => {
  throw new Error('network disabled in this test');
});

const setPool = (withdrawBins: number) => {
  H.fixture.quotes = {
    pool_id: POOL_ID,
    token_x: CONFIG.BASE_TOKEN_CONTRACT,
    token_y: CONFIG.QUOTE_TOKEN_CONTRACT,
    bin_step: 10,
    active_bin: ACTIVE,
    pool_status: true,
    x_protocol_fee: 0,
    x_provider_fee: 10,
    x_variable_fee: 0,
    y_protocol_fee: 0,
    y_provider_fee: 10,
    y_variable_fee: 0,
    pool_token: POOL,
    core_address: 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD',
  };
  const bins = [];
  for (let id = ACTIVE - 80; id <= ACTIVE + 80; id++) {
    bins.push({
      bin_id: id,
      price: String(Math.round(9_000_000_000_000 * Math.pow(1.001, id - ACTIVE))),
      reserve_x: id >= ACTIVE ? '50000000' : '0',
      reserve_y: id <= ACTIVE ? '4500000000' : '0',
      liquidity: '9000000000000',
    });
  }
  H.fixture.poolBins = bins;
  // The bot's own position: `withdrawBins` bins centred on the active bin.
  const start = ACTIVE - Math.floor(withdrawBins / 2);
  H.fixture.userBins = Array.from({ length: withdrawBins }, (_, i) => ({
    bin_id: start + i,
    userShares: String(123_456_789 + i * 1_000),
  }));
};

const ctx = () => ({ address: SIGNER, nonce: NONCE, fee: BASE_FEE });

interface Outcome {
  ok: boolean;
  status: string;
  txId: string;
  fee?: bigint;
  bumps: number;
  signsAtReturn: number;
}

type Op = 'add' | 'swap' | 'withdraw-small' | 'withdraw-large';
const LARGE_BINS = 60;

// Drives one operation the way the bot does. Withdrawals and swaps go through
// the tick primitives (prepare -> broadcastV7/broadcast -> submitWithConfirmation);
// the add uses the single-bin prepareAddLiquidity + broadcastLiquidity, which is
// the same broadcastV7 path the add primitives use.
const run = async (op: Op): Promise<Outcome> => {
  const chain = H.chain as SimChain;
  if (op === 'add') {
    const prepared = await prepareAddLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      binId: ACTIVE,
      xAmount: BigInt(100_000),
      yAmount: BigInt(9_000_000),
    });
    const res = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared.call, { ...ctx(), fee }),
      BASE_FEE,
      'sim add',
    );
    return { ...res, signsAtReturn: chain.signs.length };
  }
  if (op === 'swap') {
    const r = await swapPrimitive(POOL_ID, 'base', BigInt(100_000), ctx());
    return { ok: r.ok, status: r.note, txId: r.txId, fee: r.feeUstx, bumps: chain.signs.length - 1, signsAtReturn: chain.signs.length };
  }
  const bins = (H.fixture.userBins as { bin_id: number }[]).map((b) => b.bin_id);
  const r = await withdrawPrimitive(POOL_ID, bins, ctx());
  return { ok: r.ok, status: r.note, txId: r.txId, fee: r.feeUstx, bumps: chain.signs.length - 1, signsAtReturn: chain.signs.length };
};

// What the call looked like at prepare time, for the "nothing but the deadline
// changes" check. Built independently of the code under test.
// The first signature happens at prepare time (the clock does not move in
// between), so its non-deadline args are the prepared ones; the per-op field
// checks in expectPreparedFields pin those against the fixture.
const preparedArgsHex = async (): Promise<string[]> => (H.chain as SimChain).signs[0].argHex;

const newChain = (opts: { skewMs?: number; withdrawBins?: number } = {}): SimChain => {
  const c = new SimChain(T0);
  c.skewMs = opts.skewMs ?? 0;
  H.chain = c;
  setPool(opts.withdrawBins ?? 1);
  return c;
};

const opBins = (op: Op): number => (op === 'withdraw-large' ? LARGE_BINS : 1);

// ------------------------------------------------------------- assertions

// Pins the named economic fields of the prepared call (amount, slippage
// bounds) so "unchanged across bumps" is checked against known values, not
// just against the first signature.
const expectPreparedFields = (s: Signed, op: Op) => {
  const lib = s.lib === 'v7' ? v7 : v6;
  const json = (i: number) => (lib.cvToJSON as (cv: unknown) => any)(s.args[i]);
  if (op === 'swap') {
    expect(s.functionName).toBe('swap-x-for-y-simple-range-multi');
    expect(json(3).value).toBe('100000'); // amount-in
    expect(BigInt(json(4).value)).toBeGreaterThan(BigInt(0)); // min-received (slippage bound)
    expect(s.pcHex).toHaveLength(2);
  } else if (op === 'add') {
    const pos = json(0).value[0].value;
    expect(pos['x-amount'].value).toBe('100000');
    expect(pos['y-amount'].value).toBe('9000000');
    expect(BigInt(pos['min-dlp'].value)).toBeGreaterThan(BigInt(0));
    expect(json(4).value.value['max-deviation'].value).toBe(String(CONFIG.ACTIVE_BIN_MAX_DEVIATION));
  } else {
    const bins = (H.fixture.userBins as { bin_id: number; userShares: string }[]);
    const list = json(0).value as any[];
    expect(list).toHaveLength(bins.length);
    list.forEach((t, i) => expect(t.value.amount.value).toBe(bins[i].userShares));
    expect(BigInt(json(3).value) + BigInt(json(4).value)).toBeGreaterThan(BigInt(0)); // total min-x / min-y
    expect(s.pcHex.length).toBe(bins.length + 3); // DLP burn + 2 inflows + one maybe-sent NFT pc per bin
  }
};

// Every signature: deadline = floor(sign time) + configured TTL, nonce fixed,
// every other argument byte-identical to the prepared call (amounts, min-out /
// min-x / min-y / min-dlp, bin tolerance, pool and token traits), post-conditions
// and their mode byte-identical, fee never above the cap and following the
// 1.5x ladder.
const expectSignatureInvariants = async (c: SimChain, op: Op, expectedFees: bigint[] = LADDER.slice(0, c.signs.length)) => {
  const ttl = CONFIG.TX_DEADLINE_SECONDS;
  const base = await preparedArgsHex();
  expectPreparedFields(c.signs[0], op);
  const first = c.signs[0];
  const report = c.signs.map((s, i) => ({
    attempt: i,
    signedAtS: (s.signMs - T0) / 1000,
    deadlineMinusSignS: (deadlineFromHex(s.argHex[s.argHex.length - 1]) ?? NaN) - Math.floor(s.signMs / 1000),
  }));
  for (const [i, s] of c.signs.entries()) {
    const last = s.argHex.length - 1;
    const stamped = deadlineFromHex(s.argHex[last]);
    expect(stamped, `attempt ${i} (${op}) deadline vs sign time; per-attempt: ${JSON.stringify(report)}`).toBe(
      Math.floor(s.signMs / 1000) + ttl,
    );
    expect(s.nonce, `attempt ${i} nonce`).toBe(NONCE);
    expect(s.argHex.slice(0, last), `attempt ${i} non-deadline args`).toEqual(base.slice(0, last));
    expect(s.pcHex, `attempt ${i} post-conditions`).toEqual(first.pcHex);
    expect(s.pcMode, `attempt ${i} post-condition mode`).toEqual(first.pcMode);
    expect(s.functionName).toBe(first.functionName);
    expect(s.fee <= BigInt(CONFIG.MAX_TX_FEE_USTX), `attempt ${i} fee ${s.fee} above cap`).toBe(true);
  }
  expect(c.signs.map((s) => s.fee)).toEqual(expectedFees);
};

// At most one tx per nonce reaches a terminal state, the reported outcome is
// that tx when one was seen, and nothing is signed or broadcast after return.
const expectSingleTerminal = (c: SimChain, res: Outcome) => {
  const terminal = c.terminal();
  expect(terminal.length).toBeLessThanOrEqual(1);
  if (res.status === 'success' || res.status.startsWith('abort')) {
    expect(terminal).toHaveLength(1);
    expect(res.txId).toBe(`0x${terminal[0].txid}`);
    expect(res.status).toBe(terminal[0].status);
  }
  expect(c.signs.length).toBe(res.signsAtReturn);
  c.runFor(10 * 60_000);
  expect(c.signs.length, 'signed after submitWithConfirmation returned').toBe(res.signsAtReturn);
  expect(c.terminal().length).toBeLessThanOrEqual(1);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  vi.stubGlobal('fetch', fetchSpy);
  fetchSpy.mockClear();
  Object.assign(CONFIG, {
    SIGNER_KEY: 'simulated-signing-no-key',
    SIGNER_ADDRESS: SIGNER,
    POOL_ID,
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: Number(CAP),
    ENABLE_SWAP: true,
    ENABLE_ADD_LIQUIDITY: true,
    ENABLE_WITHDRAW_LIQUIDITY: true,
    LIQUIDITY_POST_CONDITION_MODE: 'deny',
    SWAP_POST_CONDITION_MODE: 'deny',
  });
});

afterEach(() => {
  expect(fetchSpy, 'a test reached the real network').not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

// ------------------------------------------------------------------ tests

const OPS: Op[] = ['add', 'swap', 'withdraw-small', 'withdraw-large'];

describe('original + all three fee bumps, per operation', () => {
  it.each(OPS)('%s: stuck tx is re-signed 3 times, each with a fresh deadline and nothing else changed', async (op) => {
    const c = newChain({ withdrawBins: opBins(op) });
    const res = await run(op);
    expect(res).toMatchObject({ ok: false, status: 'timeout' });
    expect(c.signs).toHaveLength(4);
    expect(c.attempts.map((a) => a.status)).toEqual([
      'dropped_replace_by_fee',
      'dropped_replace_by_fee',
      'dropped_replace_by_fee',
      'pending',
    ]);
    // Each replacement goes out after the previous deadline has passed, which
    // is exactly the situation PR #14 targets.
    for (let i = 1; i < 4; i++) {
      expect(Math.floor(c.signs[i].signMs / 1000)).toBeGreaterThanOrEqual(Math.floor(c.signs[i - 1].signMs / 1000) + 120);
    }
    await expectSignatureInvariants(c, op);
    expectSingleTerminal(c, res);
  });

  it.each(OPS)('%s: the final 0.15 STX bump mined 30s after broadcast succeeds (u5009 before the fix)', async (op) => {
    const c = newChain({ withdrawBins: opBins(op) });
    c.policy = mineAttemptAfter(3, 30_000);
    const res = await run(op);
    expect(res, `chain: ${JSON.stringify(c.terminal().map((a) => [a.status, a.result, a.deadline, a.minedChainTime]))}`).toMatchObject({
      ok: true,
      status: 'success',
    });
    expect(res.txId).toBe(`0x${c.attempts[3].txid}`);
    expect(res.fee).toBe(CAP);
    await expectSignatureInvariants(c, op);
    expectSingleTerminal(c, res);
  });

  it('configured TTL is honoured (TX_DEADLINE_SECONDS=300 and 45)', async () => {
    for (const ttl of [300, 45]) {
      CONFIG.TX_DEADLINE_SECONDS = ttl;
      vi.setSystemTime(T0);
      const c = newChain();
      const res = await run('withdraw-small');
      expect(res.status).toBe('timeout');
      expect(c.signs).toHaveLength(4);
      await expectSignatureInvariants(c, 'withdraw-small');
      expectSingleTerminal(c, res);
    }
  });
});

describe('original confirming while a bump is in flight', () => {
  it('TTL == confirmation timeout (defaults): the original lands 5s after bump 1 and is past its own deadline -> one u5009 outcome, bump never reported', async () => {
    const c = newChain();
    c.policy = mineAttemptAfter(0, 125_000);
    const res = await run('withdraw-small');
    // Residual gap the fix does not close: the replacement is only signed once
    // the original's window is already over, so if a miner still picks the
    // original it can only abort. Reported once, as the original's abort.
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', txId: `0x${c.attempts[0].txid}` });
    expect(c.attempts[0].result).toBe('(err u5009)');
    expect(c.attempts[1].status).toBe('dropped_replace_by_fee');
    expect(c.signs).toHaveLength(2);
    await expectSignatureInvariants(c, 'withdraw-small');
    expectSingleTerminal(c, res);
  });

  it('TTL 300 > confirmation timeout: the same race now confirms the original once', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 300;
    const c = newChain();
    c.policy = mineAttemptAfter(0, 125_000);
    const res = await run('withdraw-small');
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${c.attempts[0].txid}` });
    expect(c.signs).toHaveLength(2);
    await expectSignatureInvariants(c, 'withdraw-small');
    expectSingleTerminal(c, res);
  });

  it('original confirms in the gap before bump 2 is accepted: broadcast rejected (BadNonce), recheck reports bump 1 once', async () => {
    const c = newChain();
    // Bump 1 mines between the last poll and the bump-2 broadcast. The status
    // API is down for that last stretch so the loop cannot see it until the
    // post-rejection recheck.
    c.policy = mineAttemptAtSignPlus(1, 115_000);
    c.lookupDown = (t) => t > 230_000 && t <= 240_000;
    const res = await run('swap');
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${c.attempts[1].txid}` });
    expect(c.signs).toHaveLength(3); // bump 2 was signed, then rejected at broadcast
    expect(c.attempts).toHaveLength(2);
    await expectSignatureInvariants(c, 'swap');
    expectSingleTerminal(c, res);
  });
});

describe('status lookup failure', () => {
  it('transient outage while bump 1 is mined: reported success once lookups recover (u5009 before the fix)', async () => {
    const c = newChain({ withdrawBins: LARGE_BINS });
    c.lookupDown = (t) => t > 125_000 && t <= 200_000;
    c.policy = mineAttemptAfter(1, 20_000);
    const res = await run('withdraw-large');
    expect(c.failedLookups).toBeGreaterThan(0);
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${c.attempts[1].txid}` });
    expect(c.signs).toHaveLength(2);
    await expectSignatureInvariants(c, 'withdraw-large');
    expectSingleTerminal(c, res);
  });

  it('outage that hides a confirmed original: loop keeps bumping, resubmit is rejected and the run is reported rbf_resubmit_failed although the chain says success', async () => {
    const c = newChain();
    c.policy = mineOriginalAtElapsed(30_000);
    c.lookupDown = (t) => t > 20_000;
    const res = await run('withdraw-small');
    expect(c.terminal().map((a) => [a.txid, a.status])).toEqual([[c.attempts[0].txid, 'success']]);
    // Residual: a lookup error reads as "pending" in getTransaction, so the
    // wrapper cannot tell an outage from a slow tx and misreports the outcome.
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed' });
    expect(c.signs).toHaveLength(2); // bump 1 signed, rejected with BadNonce
    expect(c.attempts).toHaveLength(1);
    await expectSignatureInvariants(c, 'withdraw-small');
    expectSingleTerminal(c, res);
  });
});

describe('clock skew between wall time (deadline source) and chain time (router check)', () => {
  // Effective window of every attempt = TTL - skew, where skew = chain - wall.
  it.each([
    ['chain 30s ahead of wall', 30],
    ['no skew', 0],
    ['chain 30s behind wall', -30],
  ])('%s: bump 1 confirms at the last good second and aborts one second later', async (_label, skewS) => {
    const outcomes: string[] = [];
    for (const extra of [0, 1]) {
      vi.setSystemTime(T0);
      const c = newChain({ skewMs: skewS * 1000 });
      c.pollStepMs = 1_000;
      const windowMs = (CONFIG.TX_DEADLINE_SECONDS - skewS + extra) * 1000;
      c.policy = (cc) => {
        const a = cc.byIndex(1);
        // Mine at the first tick where chain time reaches deadline + extra.
        return a && cc.chainTimeSec() >= (a.deadline ?? 0) + extra ? a : null;
      };
      const res = await run('add');
      outcomes.push(res.status);
      const a1 = c.attempts[1];
      expect(Math.floor(a1.minedWallMs! / 1000) - Math.floor(a1.signMs / 1000)).toBeLessThanOrEqual(windowMs / 1000 + 1);
      await expectSignatureInvariants(c, 'add');
      expectSingleTerminal(c, res);
    }
    expect(outcomes).toEqual(['success', 'abort_by_response']);
  });

  it('chain clock ahead of the bot by more than the TTL: every attempt is dead on arrival even with the fix', async () => {
    const c = newChain({ skewMs: 125_000 });
    c.policy = mineAttemptAfter(1, 5_000);
    const res = await run('withdraw-small');
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', txId: `0x${c.attempts[1].txid}` });
    expect(c.attempts[1].result).toBe('(err u5009)');
    await expectSignatureInvariants(c, 'withdraw-small');
    expectSingleTerminal(c, res);
  });
});

describe('fee cap exhaustion', () => {
  it('base 0.1 STX, cap 0.15: one bump to the cap, then timeout_max_fee; fee never exceeds the cap', async () => {
    const c = newChain();
    const res = await submitWithConfirmationFor('withdraw-small', BigInt(100_000));
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: CAP });
    await expectSignatureInvariants(c, 'withdraw-small', [BigInt(100_000), CAP]);
    expectSingleTerminal(c, res);
  });

  it('base fee above the cap is clamped and never re-signed', async () => {
    const c = newChain();
    const res = await submitWithConfirmationFor('add', BigInt(400_000));
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: CAP });
    expect(c.signs.map((s) => s.fee)).toEqual([CAP]);
    expectSingleTerminal(c, res);
    // Same nonce, a fresh run where the cap is reached on the last rung.
    vi.setSystemTime(T0);
    const c2 = newChain();
    CONFIG.MAX_TX_FEE_USTX = 120_000;
    const res2 = await submitWithConfirmationFor('add', BASE_FEE);
    // The cap is hit on bump 3 (112.5k -> 120k). The loop stops on the bump
    // budget first, so this cap hit is reported as plain 'timeout'.
    expect(res2).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(120_000) });
    await expectSignatureInvariants(c2, 'add', [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(120_000)]);
    expectSingleTerminal(c2, res2);
  });

  it.each([
    ['timeout_max_fee', BigInt(100_000)],
    ['timeout (bump budget spent)', BASE_FEE],
  ])('after %s the last tx is still in the mempool but already past its deadline: if it is mined later it can only abort u5009', async (_label, baseFee) => {
    const c = newChain();
    const res = await submitWithConfirmationFor('withdraw-small', baseFee);
    expect(res.status).toMatch(/^timeout/);
    const last = c.attempts[c.attempts.length - 1];
    expect(last.status).toBe('pending');
    // The wrapper only gives up after a full confirmation window, which equals
    // the TTL, so on return the tx it leaves behind is at its deadline second:
    // any block after that rejects it.
    expect(c.chainTimeSec()).toBeGreaterThanOrEqual(last.deadline as number);
    c.policy = () => last;
    c.runFor(5_000);
    expect(last).toMatchObject({ status: 'abort_by_response', result: '(err u5009)' });
    expect(last.fee).toBe(CAP);
    await expectSignatureInvariants(c, 'withdraw-small', baseFee === BASE_FEE ? LADDER : [BigInt(100_000), CAP]);
    // Exactly one terminal tx for the nonce, and still nothing new signed.
    expect(c.terminal()).toEqual([last]);
    expect(c.signs.length).toBe(res.signsAtReturn);
  });
});

describe('the larger-withdrawal report', () => {
  it('deadline stamping is size-independent, but a 60-bin withdrawal on the same flat fee ladder is priced out and lands after its last deadline (u5009 at 0.15 STX)', async () => {
    // Measure both withdrawals as the bot builds them.
    const sizes: Record<string, number> = {};
    for (const bins of [1, LARGE_BINS]) {
      vi.setSystemTime(T0);
      const c = newChain({ withdrawBins: bins });
      await run(bins === 1 ? 'withdraw-small' : 'withdraw-large');
      sizes[bins] = c.signs[0].bytes;
    }
    // A market where the small withdrawal needs one bump: the going rate sits
    // 20% above what 0.05 STX buys for the 1-bin call, and the mempool clears
    // ten minutes in.
    const rate = (Number(BASE_FEE) / sizes[1]) * 1.2;
    const market = (t: number) => (t < 600_000 ? rate : 0);

    const outcomes: Record<string, { reported: string; chain: string; fee: string; uStxPerByteAtCap: number }> = {};
    for (const bins of [1, LARGE_BINS]) {
      vi.setSystemTime(T0);
      const op: Op = bins === 1 ? 'withdraw-small' : 'withdraw-large';
      const c = newChain({ withdrawBins: bins });
      c.policy = feeRateMiner(market);
      const res = await run(op);
      await expectSignatureInvariants(c, op);
      expectSingleTerminal(c, res); // keeps the chain running 10 more minutes
      const mined = c.terminal()[0];
      outcomes[bins] = {
        reported: res.status,
        chain: mined ? `${mined.status} ${mined.result} attempt=${c.attempts.indexOf(mined)}` : 'never mined',
        fee: mined ? String(mined.fee) : '-',
        uStxPerByteAtCap: Math.round((Number(CAP) / c.signs[0].bytes) * 10) / 10,
      };
    }
    // Printed into the saved test output for SUMMARY.md.
    console.log(
      `[large-withdrawal] bytes 1-bin=${sizes[1]} ${LARGE_BINS}-bin=${sizes[LARGE_BINS]} market=${rate.toFixed(1)} uSTX/B ` +
        JSON.stringify(outcomes),
    );
    expect(sizes[LARGE_BINS]).toBeGreaterThan(sizes[1] * 2.5);
    expect(outcomes[1]).toMatchObject({ reported: 'success', chain: 'success (ok true) attempt=1', fee: '75000' });
    expect(outcomes[LARGE_BINS]).toMatchObject({ reported: 'timeout', chain: 'abort_by_response (err u5009) attempt=3', fee: '150000' });
  });
});

// Calls submitWithConfirmation directly with a chosen base fee (the primitives
// always pass the preflight fee).
async function submitWithConfirmationFor(op: Op, baseFee: bigint): Promise<Outcome> {
  const chain = H.chain as SimChain;
  if (op === 'add') {
    const prepared = await prepareAddLiquidity({
      poolId: POOL_ID,
      signer: SIGNER,
      binId: ACTIVE,
      xAmount: BigInt(100_000),
      yAmount: BigInt(9_000_000),
    });
    const res = await submitWithConfirmation((fee) => broadcastLiquidity(prepared.call, { ...ctx(), fee }), baseFee, 'sim add');
    return { ...res, signsAtReturn: chain.signs.length };
  }
  const prepared = await prepareWithdrawLiquidity({ poolId: POOL_ID, signer: SIGNER, percentage: 100 });
  const res = await submitWithConfirmation((fee) => broadcastLiquidity(prepared.call, { ...ctx(), fee }), baseFee, 'sim withdraw');
  return { ...res, signsAtReturn: chain.signs.length };
}
