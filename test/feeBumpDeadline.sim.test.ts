import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
  WithdrawPosition,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation, SubmitResult } from '../src/wallet';

// Independent check of the fee-bump deadline fix (PR #14) on a simulated chain.
//
// Nothing here touches the network or a real key. Signing and broadcasting are
// mocked; the simulated chain owns the clock, a mempool and block production.
// Only the public builders and the two signers are used, so the same file runs
// against the old code (ea8e689) and against the fix (49d5276 and later).
// It computes the expected deadline itself (sign time + TX_DEADLINE_SECONDS)
// instead of importing the new txDeadline helper.

const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const POLL_STEP_MS = 10_000;
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const saved = { ...CONFIG };

interface SignedTx {
  id: string;
  signedAtMs: number;
  nonce: number;
  fee: bigint;
  functionName: string;
  args: unknown[];
  postConditions: unknown;
  postConditionMode: unknown;
  deadline: number | null;
}

interface Scenario {
  // Block times in ms after T0. At each block the chain includes the highest-fee
  // unresolved tx that was already broadcast and pays at least minFee.
  blocks: number[];
  minFee: bigint;
  // Chain time minus wall time, to model clock skew.
  skewMs?: number;
  // Wall-time window in which GET /tx/{id} fails (returns null to the caller).
  lookupFailsFromMs?: number;
  lookupFailsToMs?: number;
}

// cv shapes differ between @stacks/transactions (v6) and stacks-tx-v7.
const deadlineOf = (cv: unknown): number | null => {
  const some = cv as { type: unknown; value?: { value: bigint } };
  if (!some || !some.value || typeof some.value !== 'object') return null;
  return Number(some.value.value);
};

const sim = {
  scenario: { blocks: [], minFee: BigInt(0) } as Scenario,
  txs: [] as SignedTx[],
  terminal: new Map<number, { txId: string; status: string; atMs: number }>(),
  processedBlocks: new Set<number>(),
  failedLookups: 0,
  reset(s: Scenario) {
    sim.scenario = s;
    sim.txs = [];
    sim.terminal = new Map();
    sim.processedBlocks = new Set();
    sim.failedLookups = 0;
  },
  // Lazily applies every block that has happened by `nowMs`.
  advanceChain(nowMs: number) {
    for (const b of sim.scenario.blocks) {
      const blockMs = T0 + b;
      if (blockMs > nowMs || sim.processedBlocks.has(b)) continue;
      sim.processedBlocks.add(b);
      const chainNowS = Math.floor((blockMs + (sim.scenario.skewMs ?? 0)) / 1000);
      const eligible = sim.txs
        .filter((t) => t.signedAtMs <= blockMs && !sim.terminal.has(t.nonce) && t.fee >= sim.scenario.minFee)
        .sort((a, b2) => Number(b2.fee - a.fee));
      const pick = eligible[0];
      if (!pick) continue;
      // The routers abort with ERR_DEADLINE_PASSED (err u5009) once the block time
      // passes the deadline, and the sender still pays the fee.
      const expired = pick.deadline !== null && pick.deadline <= chainNowS;
      sim.terminal.set(pick.nonce, { txId: pick.id, status: expired ? 'abort_by_response' : 'success', atMs: blockMs });
    }
  },
  statusOf(txId: string, nowMs: number): string {
    sim.advanceChain(nowMs);
    const tx = sim.txs.find((t) => t.id === txId);
    if (!tx) return 'not_found';
    const t = sim.terminal.get(tx.nonce);
    if (!t) return 'pending';
    return t.txId === txId ? t.status : 'dropped_replace_by_fee';
  },
};

const makeTx = (opts: {
  functionName: string;
  functionArgs: unknown[];
  nonce: number | bigint;
  fee: number | bigint;
  postConditions: unknown;
  postConditionMode: unknown;
}) => ({ __opts: opts });

const record = (tx: { __opts: ReturnType<typeof makeTx>['__opts'] }) => {
  const o = tx.__opts;
  const nonce = Number(o.nonce);
  const now = Date.now();
  sim.advanceChain(now);
  // A nonce that already confirmed cannot take a replacement.
  if (sim.terminal.has(nonce)) return { error: 'transaction rejected', reason: 'ConflictingNonceInMempool' };
  const id = (sim.txs.length + 1).toString(16).padStart(64, '0');
  sim.txs.push({
    id,
    signedAtMs: now,
    nonce,
    fee: BigInt(o.fee),
    functionName: o.functionName,
    args: o.functionArgs,
    postConditions: o.postConditions,
    postConditionMode: o.postConditionMode,
    deadline: deadlineOf(o.functionArgs[o.functionArgs.length - 1]),
  });
  return { txid: id };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (o: Parameters<typeof makeTx>[0]) => makeTx(o),
    broadcastTransaction: async (a: { transaction: ReturnType<typeof makeTx> }) => record(a.transaction),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (o: Parameters<typeof makeTx>[0]) => makeTx(o),
    broadcastTransaction: async (tx: ReturnType<typeof makeTx>) => record(tx),
  };
});

// One poll round (a pass over every tx id) moves the wall clock one step. The
// clock only advances on the lookup of the newest tx so a growing id list does
// not speed time up.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const id = url.split('/tx/0x')[1];
      const newest = sim.txs[sim.txs.length - 1];
      const now = Date.now();
      const { lookupFailsFromMs: from, lookupFailsToMs: to } = sim.scenario;
      const failing = from !== undefined && to !== undefined && now >= T0 + from && now < T0 + to;
      if (newest && id === newest.id) vi.setSystemTime(now + POLL_STEP_MS);
      if (failing) {
        sim.failedLookups++;
        throw new Error('503 status lookup unavailable');
      }
      return { tx_status: sim.statusOf(id, now) };
    },
  };
});

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = () => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const withdrawPositions = (n: number): WithdrawPosition[] =>
  Array.from({ length: n }, (_, i) => ({
    binId: 500 + i,
    amount: BigInt(10_000 + i),
    minX: BigInt(1),
    minY: BigInt(1),
  }));

interface Kind {
  name: string;
  signer: 'v7' | 'v6';
  build: () => {
    contract: string;
    functionName: string;
    functionArgs: unknown[];
    postConditions: unknown;
    postConditionMode: unknown;
  };
}

const kinds: Kind[] = [
  {
    name: 'add-liquidity (13 bins)',
    signer: 'v7',
    build: () =>
      buildAddLiquidityCall(
        pool(),
        Array.from({ length: 13 }, (_, i) => ({
          binId: 500 + i,
          offset: i - 6,
          xAmount: BigInt(1000),
          yAmount: BigInt(1000),
          minDlp: BigInt(1),
          maxXFee: BigInt(0),
          maxYFee: BigInt(0),
        })),
        SIGNER,
        { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
      ) as never,
  },
  {
    name: 'swap',
    signer: 'v6',
    build: () =>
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
      ) as never,
  },
  {
    name: 'small withdrawal (1 bin)',
    signer: 'v7',
    build: () => buildWithdrawLiquidityCall(pool(), withdrawPositions(1), SIGNER, { deadline: preparedDeadline() }) as never,
  },
  {
    name: 'large withdrawal (27 bins)',
    signer: 'v7',
    build: () => buildWithdrawLiquidityCall(pool(), withdrawPositions(27), SIGNER, { deadline: preparedDeadline() }) as never,
  },
];

const NONCE = 7;
const run = async (k: Kind, baseFee = 50_000): Promise<SubmitResult> => {
  const call = k.build();
  const submit =
    k.signer === 'v7'
      ? (fee: bigint) => broadcastLiquidity(call as never, { address: SIGNER, nonce: NONCE, fee })
      : (fee: bigint) => signAndBroadcast(call as never, { address: SIGNER, nonce: NONCE, fee });
  const res = await submitWithConfirmation(submit, BigInt(baseFee), k.name);
  // Keep the prepared call around so tests can compare arguments.
  (res as SubmitResult & { call?: unknown }).call = call;
  return res;
};

const expectedDeadline = (signedAtMs: number) => Math.floor(signedAtMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

// Invariants that must hold for every signature, whatever the outcome.
const expectStableInvariants = (call: Kind['build'] extends () => infer C ? C : never) => {
  const last = call.functionArgs.length - 1;
  for (const tx of sim.txs) {
    expect(tx.nonce).toBe(NONCE);
    expect(tx.functionName).toBe(call.functionName);
    expect(tx.args.slice(0, last)).toEqual(call.functionArgs.slice(0, last)); // amounts, min-out, slippage, tolerance
    expect(tx.postConditions).toEqual(call.postConditions);
    expect(tx.postConditionMode).toEqual(call.postConditionMode);
    expect(tx.fee <= BigInt(CONFIG.MAX_TX_FEE_USTX)).toBe(true);
  }
  // Fees only go up.
  for (let i = 1; i < sim.txs.length; i++) expect(sim.txs[i].fee > sim.txs[i - 1].fee).toBe(true);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    // .env.example ships MAX_TX_FEE_USTX=150000 (3x the 50000 base).
    MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

describe.each(kinds)('$name', (k) => {
  it('signs every broadcast with sign time + TTL and changes nothing else', async () => {
    // Nothing is mined, so the original and all three bumps go out.
    sim.reset({ blocks: [], minFee: BigInt(0) });
    const res = await run(k);
    const call = (res as unknown as { call: ReturnType<Kind['build']> }).call;

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    expect(sim.txs.map((t) => t.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    for (const tx of sim.txs) expect(tx.deadline).toBe(expectedDeadline(tx.signedAtMs));
    // The first bump goes out after the prepared deadline has already passed.
    expect(sim.txs[1].signedAtMs / 1000).toBeGreaterThanOrEqual(Math.floor(T0 / 1000) + 120);
    expectStableInvariants(call);
  });

  it('a bump mined after the prepared deadline succeeds instead of aborting with err u5009', async () => {
    // The mempool clears at +130s; the highest-fee tx then is the first bump.
    sim.reset({ blocks: [130_000], minFee: BigInt(0) });
    const res = await run(k);
    const call = (res as unknown as { call: ReturnType<Kind['build']> }).call;

    expect(sim.txs).toHaveLength(2);
    expect(sim.terminal.get(NONCE)).toMatchObject({ txId: sim.txs[1].id, status: 'success' });
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${sim.txs[1].id}`, bumps: 1 });
    expectStableInvariants(call);
  });

  it('a fee the mempool only accepts at the last bump still confirms', async () => {
    // Needs 120000 uSTX, so only the 150000 bump (signed at about +360s) can mine.
    sim.reset({ blocks: [380_000], minFee: BigInt(120_000) });
    const res = await run(k);
    const call = (res as unknown as { call: ReturnType<Kind['build']> }).call;

    expect(sim.txs).toHaveLength(4);
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${sim.txs[3].id}`, bumps: 3, fee: BigInt(150_000) });
    expect(sim.terminal.size).toBe(1); // exactly one terminal outcome for the nonce
    expectStableInvariants(call);
  });

  it('cap exhaustion stops at the cap, never signs above it and reports timeout_max_fee', async () => {
    Object.assign(CONFIG, { TX_FEE_BUMP_MULTIPLIER: 2, TX_MAX_FEE_BUMPS: 5 });
    sim.reset({ blocks: [], minFee: BigInt(0) });
    const res = await run(k);
    const call = (res as unknown as { call: ReturnType<Kind['build']> }).call;

    expect(sim.txs.map((t) => t.fee)).toEqual([BigInt(50_000), BigInt(100_000), BigInt(150_000)]);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', fee: BigInt(150_000) });
    for (const tx of sim.txs) expect(tx.deadline).toBe(expectedDeadline(tx.signedAtMs));
    expectStableInvariants(call);
  });

  it('the original confirming while a bump is in flight reports one success when lookups recover for the re-check', async () => {
    // The original is mined at +95s. Lookups fail from +90s to +115s, so the
    // loop never sees it and bumps at +120s; the bump is refused (nonce used) and
    // the re-check finds the confirmed original.
    sim.reset({ blocks: [95_000], minFee: BigInt(0), lookupFailsFromMs: 90_000, lookupFailsToMs: 115_000 });
    const res = await run(k);

    expect(sim.failedLookups).toBeGreaterThan(0);
    expect(sim.txs).toHaveLength(1); // the bump never got a txid
    expect(sim.terminal.get(NONCE)).toMatchObject({ txId: sim.txs[0].id, status: 'success' });
    expect(res).toMatchObject({ ok: true, status: 'success', txId: `0x${sim.txs[0].id}` });
    expect(sim.terminal.size).toBe(1);
  });

  it('known gap: if lookups are still down when the bump is refused, a confirmed original is reported as rbf_resubmit_failed', async () => {
    // Same as above but the outage lasts past +120s. The re-check only polls for
    // two poll intervals, so the success on chain is reported as a failure.
    sim.reset({ blocks: [95_000], minFee: BigInt(0), lookupFailsFromMs: 90_000, lookupFailsToMs: 130_000 });
    const res = await run(k);

    expect(sim.terminal.get(NONCE)).toMatchObject({ txId: sim.txs[0].id, status: 'success' });
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed' });
  });

  it('a status lookup outage is treated as pending: bumps continue and the first success is reported', async () => {
    // Lookups fail for the first 150s; the first bump (signed ~+120s) mines at +160s.
    sim.reset({ blocks: [160_000], minFee: BigInt(0), lookupFailsFromMs: 0, lookupFailsToMs: 150_000 });
    const res = await run(k);

    expect(sim.failedLookups).toBeGreaterThan(0);
    expect(sim.terminal.get(NONCE)).toMatchObject({ txId: sim.txs[1].id, status: 'success' });
    expect(res).toMatchObject({ ok: true, txId: `0x${sim.txs[1].id}` });
  });

  it('known gap: the deadline uses the local wall clock, so a chain clock ahead by more than the TTL still aborts', async () => {
    // Block at +30s, chain time 150s ahead of the machine. The fix stamps
    // wall time + 120s, which the chain already considers expired.
    sim.reset({ blocks: [30_000], minFee: BigInt(0), skewMs: 150_000 });
    const res = await run(k);

    expect(sim.terminal.get(NONCE)).toMatchObject({ status: 'abort_by_response' });
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response' });
  });

  it('a chain clock behind the machine does not shorten the window', async () => {
    sim.reset({ blocks: [130_000], minFee: BigInt(0), skewMs: -60_000 });
    const res = await run(k);

    expect(res).toMatchObject({ ok: true, status: 'success' });
  });
});

describe('sanity of the simulation', () => {
  it('understands the cv shapes of both libraries', () => {
    expect(deadlineOf(v7.someCV(v7.uintCV(123)))).toBe(123);
    expect(deadlineOf(v6.someCV(v6.uintCV(123)))).toBe(123);
    expect(deadlineOf(v7.noneCV())).toBeNull();
  });
});
