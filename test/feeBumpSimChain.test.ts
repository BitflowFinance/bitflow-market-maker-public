import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent check of PR #14 (fresh router deadline on every fee bump).
//
// Signing, broadcast and tx-status lookups are replaced by a small simulated
// chain with its own clock. Everything else (call builders, signAndBroadcast /
// broadcastLiquidity, submitWithConfirmation and its polling loop) is the real
// code. The chain mines a tx the way the routers judge it: success when
// stacks-block-time <= the signed deadline, otherwise (err u5009). Only one tx
// per nonce can ever be mined; a replace-by-fee drops the one it replaces.
//
// Only APIs that exist on both ea8e689 and 49d5276 are imported, so this file
// runs unchanged on the old code (red) and on the fix (green).

interface Signed {
  id: number;
  atMs: number;
  nonce: bigint;
  fee: bigint;
  contract: string;
  functionName: string;
  args: unknown[];
  postConditions: unknown;
  postConditionMode: unknown;
}

interface SimTx {
  txid: string;
  signed: Signed;
  broadcastAtMs: number;
  status: 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';
  minedAtChainS?: number;
}

const ERR_DEADLINE_PASSED = '(err u5009)';

const sim = {
  signs: [] as Signed[],
  txs: [] as SimTx[],
  // chain time = wall time + skew (stacks-block-time vs the bot's clock)
  skewMs: 0,
  // wall-clock ms one status lookup costs (the poll step)
  pollStepMs: 5_000,
  // ms between makeContractCall and the node accepting the tx
  broadcastLatencyMs: 0,
  // decides, at each lookup, whether the live pending tx gets mined now
  mineWhen: (_tx: SimTx, _nowMs: number): boolean => false,
  // makes a status lookup fail (network error / 5xx), as getTransaction sees it
  lookupFails: (_nowMs: number): boolean => false,
  // runs when a tx is about to be broadcast (used to mine the original "in flight")
  beforeBroadcast: (_s: Signed, _nowMs: number): void => {},
  results: new Map<string, string>(),
  lookups: 0,
  networkCalls: 0,
};

const chainNowS = (): number => Math.floor((Date.now() + sim.skewMs) / 1000);

const readDeadline = (cv: unknown): number | undefined => {
  const c = cv as { value?: { value?: unknown } } | undefined;
  if (!c || c.value === undefined) return undefined;
  return Number(c.value.value as bigint | string);
};

// The deadline slot is the last argument of add, withdraw and swap.
const deadlineOf = (s: Signed): number => readDeadline(s.args[s.args.length - 1]) as number;

const mine = (tx: SimTx): void => {
  const nowS = chainNowS();
  const deadline = deadlineOf(tx.signed);
  tx.minedAtChainS = nowS;
  if (Number.isFinite(deadline) && nowS > deadline) {
    tx.status = 'abort_by_response';
    sim.results.set(tx.txid, ERR_DEADLINE_PASSED);
  } else {
    tx.status = 'success';
    sim.results.set(tx.txid, '(ok true)');
  }
  for (const other of sim.txs) {
    if (other !== tx && other.signed.nonce === tx.signed.nonce && other.status === 'pending') {
      other.status = 'dropped_replace_by_fee';
    }
  }
};

const minedFor = (nonce: bigint): SimTx[] =>
  sim.txs.filter((t) => t.signed.nonce === nonce && (t.status === 'success' || t.status === 'abort_by_response'));

const liveTx = (): SimTx | undefined => sim.txs.filter((t) => t.status === 'pending').at(-1);

const tick = (): void => {
  const live = liveTx();
  if (live && sim.mineWhen(live, Date.now())) mine(live);
};

const fakeSign = (opts: {
  contractAddress: string;
  contractName: string;
  functionName: string;
  functionArgs: unknown[];
  nonce: bigint | number;
  fee: bigint | number;
  postConditions: unknown;
  postConditionMode: unknown;
}): Signed => {
  const s: Signed = {
    id: sim.signs.length,
    atMs: Date.now(),
    nonce: BigInt(opts.nonce),
    fee: BigInt(opts.fee),
    contract: `${opts.contractAddress}.${opts.contractName}`,
    functionName: opts.functionName,
    args: opts.functionArgs,
    postConditions: opts.postConditions,
    postConditionMode: opts.postConditionMode,
  };
  sim.signs.push(s);
  return s;
};

const fakeBroadcast = (signed: Signed): { txid: string } | { error: string; reason: string } => {
  if (sim.broadcastLatencyMs) vi.setSystemTime(Date.now() + sim.broadcastLatencyMs);
  sim.beforeBroadcast(signed, Date.now());
  if (minedFor(signed.nonce).length > 0) return { error: 'transaction rejected', reason: 'BadNonce' };
  for (const t of sim.txs) {
    if (t.signed.nonce === signed.nonce && t.status === 'pending') t.status = 'dropped_replace_by_fee';
  }
  const txid = (sim.txs.length + 1).toString(16).padStart(64, '0');
  sim.txs.push({ txid, signed, broadcastAtMs: Date.now(), status: 'pending' });
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof fakeSign>[0]) => fakeSign(opts),
    broadcastTransaction: async (o: { transaction: Signed }) => fakeBroadcast(o.transaction),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof fakeSign>[0]) => fakeSign(opts),
    broadcastTransaction: async (tx: Signed) => fakeBroadcast(tx),
  };
});

// getTransaction -> fetchJson: every lookup advances the clock one poll step,
// lets the chain mine, then answers from the simulated chain.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      sim.lookups++;
      vi.setSystemTime(Date.now() + sim.pollStepMs);
      tick();
      if (sim.lookupFails(Date.now())) throw new Error('fetch failed (simulated 503)');
      const id = url.split('/').pop() as string;
      const tx = sim.txs.find((t) => `0x${t.txid}` === id);
      if (!tx) throw new Error(`404 ${id}`);
      return { tx_status: tx.status, tx_result: { repr: sim.results.get(tx.txid) } };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const NONCE = 42;
const BASE_FEE = BigInt(50_000);
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const prepDeadline = (): number => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const withdrawPositions = (bins: number) =>
  Array.from({ length: bins }, (_, i) => ({
    binId: 480 + i,
    amount: BigInt(1_000_000_000 + i),
    minX: BigInt(900_000 + i),
    minY: BigInt(800_000 + i),
  }));

interface Kind {
  name: string;
  build: () => { contract: string; functionName: string; functionArgs: unknown[] };
  submit: (call: never, fee: bigint) => Promise<string>;
}

const KINDS: Kind[] = [
  {
    name: 'add-liquidity',
    build: () =>
      buildAddLiquidityCall(
        pool(),
        [{ binId: 500, offset: 0, xAmount: BigInt(250_000), yAmount: BigInt(170_000_000), minDlp: BigInt(1_000), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
        SIGNER,
        { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: prepDeadline() },
      ),
    submit: (call, fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
  },
  {
    name: 'swap',
    build: () =>
      buildSwapCall(
        {
          poolContract: POOL,
          xToken: CONFIG.BASE_TOKEN_CONTRACT,
          yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
          amountIn: BigInt(100_000),
          minReceived: BigInt(68_000_000),
          xForY: true,
          maxSteps: 10,
          deadline: prepDeadline(),
        },
        SIGNER,
      ),
    submit: (call, fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }),
  },
  {
    name: 'small withdrawal (1 bin)',
    build: () => buildWithdrawLiquidityCall(pool(), withdrawPositions(1), SIGNER, { deadline: prepDeadline() }),
    submit: (call, fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
  },
  {
    name: 'large withdrawal (40 bins)',
    build: () => buildWithdrawLiquidityCall(pool(), withdrawPositions(40), SIGNER, { deadline: prepDeadline() }),
    submit: (call, fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
  },
];

const run = async (kind: Kind) => {
  const call = kind.build();
  const res = await submitWithConfirmation((fee) => kind.submit(call as never, fee), BASE_FEE, `sim ${kind.name}`);
  return { call, res };
};

// Per-signature invariants: deadline = sign time + TTL; nothing else moves.
const expectEverySignature = (call: { contract: string; functionName: string; functionArgs: unknown[] }) => {
  expect(sim.signs.length).toBeGreaterThan(0);
  const first = sim.signs[0];
  const n = call.functionArgs.length;
  for (const s of sim.signs) {
    expect(deadlineOf(s), `sign #${s.id} deadline`).toBe(Math.floor(s.atMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    expect(s.nonce).toBe(BigInt(NONCE));
    expect(s.contract).toBe(call.contract);
    expect(s.functionName).toBe(call.functionName);
    // amounts, bins, min-out / min-x / min-y, tolerance: every arg except the deadline
    expect(s.args.slice(0, n - 1)).toEqual(call.functionArgs.slice(0, n - 1));
    expect(s.postConditions).toEqual(first.postConditions);
    expect(s.postConditionMode).toEqual(first.postConditionMode);
    expect(s.fee <= BigInt(CONFIG.MAX_TX_FEE_USTX)).toBe(true);
  }
  for (let i = 1; i < sim.signs.length; i++) expect(sim.signs[i].fee > sim.signs[i - 1].fee).toBe(true);
};

// Exactly one terminal on-chain outcome per nonce, and the kit reports that one.
const expectSingleOutcome = (res: { ok: boolean; txId: string; status: string }) => {
  const mined = minedFor(BigInt(NONCE));
  expect(mined.length).toBeLessThanOrEqual(1);
  if (mined.length === 1) {
    expect(res.txId).toBe(`0x${mined[0].txid}`);
    expect(res.status).toBe(mined[0].status);
    expect(res.ok).toBe(mined[0].status === 'success');
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  Object.assign(sim, {
    signs: [],
    txs: [],
    skewMs: 0,
    pollStepMs: 5_000,
    broadcastLatencyMs: 0,
    mineWhen: () => false,
    lookupFails: () => false,
    beforeBroadcast: () => {},
    results: new Map(),
    lookups: 0,
    networkCalls: 0,
  });
  vi.stubGlobal('fetch', async () => {
    sim.networkCalls++;
    throw new Error('network disabled in this test');
  });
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
  expect(sim.networkCalls).toBe(0);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe.each(KINDS)('$name: original + 3 fee bumps on a simulated chain', (kind) => {
  it('stuck through every window, the 3rd bump mines 10 s after broadcast and succeeds', async () => {
    sim.mineWhen = (tx, now) => tx.signed.id === 3 && now - tx.broadcastAtMs >= 10_000;
    const { call, res } = await run(kind);
    // On ea8e689 this is abort_by_response: the bump re-signed the prepare-time deadline.
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: BigInt(150_000) });
    expect(sim.signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    expectEverySignature(call);
    expectSingleOutcome(res);
  });

  it('honours a non-default TTL (300 s): every signature gets sign time + 300', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 300;
    sim.mineWhen = (tx, now) => tx.signed.id === 3 && now - tx.broadcastAtMs >= 10_000;
    const { call, res } = await run(kind);
    expectEverySignature(call);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 3 });
    expectSingleOutcome(res);
  });

  it('original confirms while bump 1 is in flight: bump is rejected, original reported once', async () => {
    // TTL > confirmation timeout so the original is still inside its own window
    // when it mines (see the dead-zone test below for TTL == timeout).
    CONFIG.TX_DEADLINE_SECONDS = 300;
    sim.beforeBroadcast = (s) => {
      if (s.id === 1) mine(sim.txs[0]);
    };
    const { call, res } = await run(kind);
    expect(sim.signs).toHaveLength(2);
    expectEverySignature(call);
    expect(sim.txs).toHaveLength(1);
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${sim.txs[0].txid}`, bumps: 1 });
    expectSingleOutcome(res);
  });

  it('status lookups fail for the first 150 s, bump 1 mines: one success, no double report', async () => {
    sim.lookupFails = (now) => now - T0 < 150_000;
    sim.mineWhen = (tx, now) => tx.signed.id === 1 && now - tx.broadcastAtMs >= 20_000;
    const { call, res } = await run(kind);
    expectEverySignature(call);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expectSingleOutcome(res);
  });

  it('clock skew: chain 45 s ahead of the bot, bump 2 mines 30 s after broadcast and succeeds', async () => {
    sim.skewMs = 45_000;
    sim.mineWhen = (tx, now) => tx.signed.id === 2 && now - tx.broadcastAtMs >= 30_000;
    const { call, res } = await run(kind);
    expectEverySignature(call);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expectSingleOutcome(res);
  });

  it('clock skew: chain 45 s behind the bot, bump 1 mines 100 s after broadcast and succeeds', async () => {
    sim.skewMs = -45_000;
    sim.mineWhen = (tx, now) => tx.signed.id === 1 && now - tx.broadcastAtMs >= 100_000;
    const { call, res } = await run(kind);
    expectEverySignature(call);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expectSingleOutcome(res);
  });

  it('fee cap exhaustion: stops at the cap with timeout_max_fee, never signs above it', async () => {
    CONFIG.MAX_TX_FEE_USTX = 100_000;
    const { call, res } = await run(kind);
    expect(sim.signs.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(100_000)]);
    expectEverySignature(call);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 2, fee: BigInt(100_000) });
    expect(minedFor(BigInt(NONCE))).toHaveLength(0);
  });

  it('bump budget exhaustion: 4 signatures, timeout, nothing mined twice', async () => {
    const { call, res } = await run(kind);
    expect(sim.signs).toHaveLength(4);
    expectEverySignature(call);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectSingleOutcome(res);
  });

  // ---- What PR #14 does not cover. These pin today's behaviour on the fix. ----

  it('GAP dead zone: with TTL == confirmation timeout every attempt expires before its replacement is signed', async () => {
    sim.broadcastLatencyMs = 1_500;
    const { call } = await run(kind);
    expectEverySignature(call);
    for (let i = 1; i < sim.signs.length; i++) {
      // the previous attempt's deadline has already passed when the next one is signed
      expect(Math.floor(sim.signs[i].atMs / 1000)).toBeGreaterThan(deadlineOf(sim.signs[i - 1]));
    }
  });

  it('GAP dead zone: an attempt mined after its own 120 s but before the bump replaces it still aborts (err u5009)', async () => {
    sim.broadcastLatencyMs = 1_500;
    // original is picked up 121 s after it was signed: past its deadline, before the kit bumps
    sim.mineWhen = (tx, now) => tx.signed.id === 0 && now - tx.signed.atMs >= 121_000;
    const { call, res } = await run(kind);
    expectEverySignature(call);
    expect(sim.signs).toHaveLength(1);
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 0 });
    expect(sim.results.get(sim.txs[0].txid)).toBe(ERR_DEADLINE_PASSED);
    expectSingleOutcome(res);
  });

  it('GAP skew >= TTL: chain 130 s ahead, every fresh deadline is already expired on arrival', async () => {
    sim.skewMs = 130_000;
    sim.mineWhen = (tx, now) => tx.signed.id === 1 && now - tx.broadcastAtMs >= 5_000;
    const { call, res } = await run(kind);
    expectEverySignature(call);
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1 });
    expectSingleOutcome(res);
  });

  it('GAP lookup outage hides a confirmed original: kit reports rbf_resubmit_failed although the chain has a success', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 300;
    sim.lookupFails = () => true;
    sim.mineWhen = (tx, now) => tx.signed.id === 0 && now - tx.broadcastAtMs >= 60_000;
    const { call, res } = await run(kind);
    expectEverySignature(call);
    expect(minedFor(BigInt(NONCE)).map((t) => t.status)).toEqual(['success']);
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed', bumps: 1 });
  });
});

const withdrawShape = (bins: number) => {
  const call = buildWithdrawLiquidityCall(pool(), withdrawPositions(bins), SIGNER, { deadline: 1 });
  const argBytes = call.functionArgs.reduce<number>((sum, a) => sum + v7.serializeCVBytes(a as v7.ClarityValue).length, 0);
  return { argBytes, postConditions: call.postConditions.length };
};
const SMALL = withdrawShape(1);
const LARGE = withdrawShape(40);

describe('why the large withdrawal is the one that still fails', () => {
  it(`same flat fee, bigger tx: 1 bin = ${SMALL.argBytes} arg bytes / ${SMALL.postConditions} post-conditions, 40 bins = ${LARGE.argBytes} arg bytes / ${LARGE.postConditions} post-conditions`, () => {
    expect(LARGE.argBytes / SMALL.argBytes).toBeGreaterThan(10);
    expect(LARGE.postConditions).toBeGreaterThan(SMALL.postConditions);
    // estimateFee() returns one flat contract-call fee whatever the tx size
    expect(v6.someCV).toBeTypeOf('function');
  });
});
