// Fee-bump deadline verification on a simulated chain.
//
// What is real: the call builders (buildAddLiquidityCall, buildWithdrawLiquidityCall,
// buildSwapCall), submitWithConfirmation's poll / bump loop, signAndBroadcast and
// broadcastLiquidity, and the real stacks-transactions signing (so serialized sizes
// are real). What is simulated: the clock (vitest fake timers, no real waiting),
// the Stacks node (mempool, replace-by-fee, nonce rules, a fee market, blocks), and
// the broadcast itself. Nothing touches the network, a funded wallet or a real key.
//
// The simulated router follows the on-chain rule the fix targets: a call whose
// (optional uint) deadline is already behind the chain's block time is mined as
// abort_by_response (ERR_DEADLINE_PASSED, err u5009), paying its fee.
//
// This file does not import anything that was added by PR #14 (txDeadline,
// withFreshDeadline, deadlineArgIndex), so the identical file runs against
// ea8e689 (before the fix) and 49d5276 / main (after it).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation, SubmitResult } from '../src/wallet';

// ---------------------------------------------------------------- simulated node

interface SignedTx {
  id: string;
  nonce: number;
  fee: number;
  size: number; // real serialized size in bytes
  deadline: number | null; // decoded from the signed (optional uint) argument
  signedAtMs: number;
}

interface SignRecord {
  atMs: number;
  lib: 'v6' | 'v7';
  functionName: string;
  nonce: number;
  fee: number;
  senderKeyUsed: string;
  args: string[]; // hex of every function argument
  postConditions: string;
  postConditionMode: string;
  contract: string;
  deadline: number | null; // the (optional uint) deadline this signature carries
}

type TxStatus = 'pending' | 'success' | 'abort_by_response' | 'dropped_replace_by_fee';

class SimNode {
  static readonly BLOCK_MS = 10_000;
  nextNonce = 7; // next unconfirmed nonce for the account
  skewMs = 0; // chain time = wall time + skewMs
  blockTimeMs = SimNode.BLOCK_MS;
  txs = new Map<string, SignedTx>();
  status = new Map<string, TxStatus>();
  mempool = new Map<number, string>(); // nonce -> current txid (highest fee)
  minedAt = new Map<string, { chainSec: number; wallMs: number }>();
  terminals: { txid: string; status: TxStatus }[] = [];
  rejected: string[] = [];
  broadcasts: string[] = [];
  nextBlockAt = 0;
  // Fee the market asks for a tx of `size` bytes at wall time `tMs`.
  market: (tMs: number, size: number) => number = () => 1;
  // Status lookups fail while this returns true.
  lookupDown: (tMs: number) => boolean = () => false;
  // Runs just before the n-th broadcast (0-based) is processed.
  beforeBroadcast: (n: number) => void = () => {};

  chainSec(wallMs = Date.now()): number {
    return Math.floor((wallMs + this.skewMs) / 1000);
  }

  start(): void {
    this.nextBlockAt = Date.now() + this.blockTimeMs;
  }

  broadcast(tx: SignedTx): string {
    this.beforeBroadcast(this.broadcasts.length);
    this.broadcasts.push(tx.id);
    if (tx.nonce < this.nextNonce) {
      const reason = `BadNonce: nonce ${tx.nonce} already used`;
      this.rejected.push(reason);
      throw new Error(`broadcast failed: ${reason}`);
    }
    const current = this.mempool.get(tx.nonce);
    if (current) {
      const cur = this.txs.get(current) as SignedTx;
      if (tx.fee <= cur.fee) {
        const reason = 'ConflictingNonceInMempool: replacement fee not higher';
        this.rejected.push(reason);
        throw new Error(`broadcast failed: ${reason}`);
      }
      this.status.set(current, 'dropped_replace_by_fee');
    }
    this.txs.set(tx.id, tx);
    this.status.set(tx.id, 'pending');
    this.mempool.set(tx.nonce, tx.id);
    return tx.id;
  }

  // Mines `txid` now, at the current clock. Used for exact race timing.
  mine(txid: string, wallMs = Date.now()): void {
    const tx = this.txs.get(txid) as SignedTx;
    const chainSec = this.chainSec(wallMs);
    const expired = tx.deadline !== null && chainSec > tx.deadline;
    const st: TxStatus = expired ? 'abort_by_response' : 'success'; // err u5009 when expired
    this.status.set(txid, st);
    this.minedAt.set(txid, { chainSec, wallMs });
    this.terminals.push({ txid, status: st });
    this.mempool.delete(tx.nonce);
    this.nextNonce = tx.nonce + 1;
  }

  // Advances block production up to the current (virtual) wall time.
  tick(): void {
    while (this.nextBlockAt <= Date.now()) {
      const at = this.nextBlockAt;
      const id = this.mempool.get(this.nextNonce);
      if (id) {
        const tx = this.txs.get(id) as SignedTx;
        if (tx.fee >= this.market(at, tx.size)) this.mine(id, at);
      }
      this.nextBlockAt += this.blockTimeMs;
    }
  }

  lookup(txid: string): { tx_status: string } {
    if (this.lookupDown(Date.now())) throw new Error('status lookup failed (simulated outage)');
    const st = this.status.get(txid);
    if (!st) throw new Error('404 not found');
    return { tx_status: st };
  }
}

// ------------------------------------------------------------------- mocks

const node = new SimNode();
const signs: SignRecord[] = [];
const pendingTxByObject = new WeakMap<object, SignedTx>();
let txCounter = 0;

const hex = (s: unknown): string => (typeof s === 'string' ? s : Buffer.from(s as Uint8Array).toString('hex'));
const bigintSafe = (_: string, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v);

// The deadline slot is the trailing `(optional uint)`: serialized as 0x0a 0x01 <16 bytes>.
const deadlineOf = (lastArgHex: string): number | null => {
  const m = /^0a01([0-9a-f]{32})$/.exec(lastArgHex);
  return m ? Number(BigInt(`0x${m[1]}`)) : null;
};

type Opts = {
  contractAddress: string;
  contractName: string;
  functionName: string;
  functionArgs: unknown[];
  nonce: number | bigint;
  fee: number | bigint;
  senderKey: string;
  postConditions: unknown;
  postConditionMode: unknown;
};

const record = (lib: 'v6' | 'v7', serializeCv: (cv: never) => unknown, sizeOf: (tx: unknown) => number) =>
  (opts: Opts, tx: object): void => {
    const args = opts.functionArgs.map((a) => hex(serializeCv(a as never)));
    const nonce = Number(opts.nonce);
    const fee = Number(opts.fee);
    signs.push({
      atMs: Date.now(),
      lib,
      functionName: opts.functionName,
      nonce,
      fee,
      senderKeyUsed: opts.senderKey,
      args,
      postConditions: JSON.stringify(opts.postConditions, bigintSafe),
      postConditionMode: String(opts.postConditionMode),
      contract: `${opts.contractAddress}.${opts.contractName}`,
      deadline: deadlineOf(args[args.length - 1]),
    });
    pendingTxByObject.set(tx, {
      id: (++txCounter).toString(16).padStart(64, '0'),
      nonce,
      fee,
      size: sizeOf(tx),
      deadline: deadlineOf(args[args.length - 1]),
      signedAtMs: Date.now(),
    });
  };

const recordV7 = record('v7', (cv) => v7.serializeCV(cv), (tx) => hex(v7.serializeTransaction(tx as never)).length / 2);
const recordV6 = record('v6', (cv) => v6.serializeCV(cv), (tx) => (tx as { serialize(): Uint8Array }).serialize().length);

const broadcastSim = (tx: object) => {
  const info = pendingTxByObject.get(tx) as SignedTx;
  return { txid: node.broadcast(info) };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Opts) => {
      const tx = await actual.makeContractCall(opts as never);
      recordV7(opts, tx);
      return tx;
    },
    broadcastTransaction: async (a: { transaction: object }) => broadcastSim(a.transaction),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Opts) => {
      const tx = await actual.makeContractCall(opts as never);
      recordV6(opts, tx);
      return tx;
    },
    broadcastTransaction: async (tx: object) => broadcastSim(tx),
  };
});

// getTransaction() -> fetchJson(.../extended/v1/tx/0x<id>). Anything else is unexpected.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const m = /\/extended\/v1\/tx\/0x([0-9a-f]{64})$/.exec(url);
      if (!m) throw new Error(`unexpected network call in simulation: ${url}`);
      return node.lookup(m[1]);
    },
  };
});

// ------------------------------------------------------------------- fixtures

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
// Throwaway test key (scalar = 1 + compressed flag). Public, unfunded, never real.
const TEST_KEY = `${'0'.repeat(63)}101`;
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const NONCE = 7;
const TTL = 120;
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const prepareDeadline = () => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;

type Send = (fee: bigint) => Promise<string>;
interface Op {
  name: string;
  functionName: string;
  lib: 'v6' | 'v7';
  make: () => Send;
}

const withdrawBins = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    binId: 480 + i,
    amount: BigInt(1_000_000_000_000 + i),
    minX: BigInt(900_000_000_000),
    minY: BigInt(900_000_000_000),
  }));

const ops: Op[] = [
  {
    name: 'add-liquidity',
    functionName: 'add-relative-liquidity-same-multi',
    lib: 'v7',
    make: () => {
      const call = buildAddLiquidityCall(
        pool(),
        [{ binId: 500, offset: 0, xAmount: BigInt(1_000_000), yAmount: BigInt(1_000_000), minDlp: BigInt(1), maxXFee: BigInt(10), maxYFee: BigInt(10) }],
        SIGNER,
        { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: prepareDeadline() },
      );
      return (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });
    },
  },
  {
    name: 'swap',
    functionName: 'swap-x-for-y-simple-range-multi',
    lib: 'v6',
    make: () => {
      const call = buildSwapCall(
        { poolContract: POOL, xToken: CONFIG.BASE_TOKEN_CONTRACT, yToken: CONFIG.QUOTE_TOKEN_CONTRACT, amountIn: BigInt(1_000_000), minReceived: BigInt(900_000), xForY: true, maxSteps: 10, deadline: prepareDeadline() },
        SIGNER,
      );
      return (fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee });
    },
  },
  {
    name: 'small withdrawal (1 bin)',
    functionName: 'withdraw-liquidity-same-multi',
    lib: 'v7',
    make: () => {
      const call = buildWithdrawLiquidityCall(pool(), withdrawBins(1), SIGNER, { deadline: prepareDeadline() });
      return (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });
    },
  },
  {
    name: 'large withdrawal (27 bins)',
    functionName: 'withdraw-liquidity-same-multi',
    lib: 'v7',
    make: () => {
      const call = buildWithdrawLiquidityCall(pool(), withdrawBins(27), SIGNER, { deadline: prepareDeadline() });
      return (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });
    },
  },
];
const byName = (name: string): Op => ops.find((o) => o.name === name) as Op;

// Runs `p` to completion on the virtual clock, mining blocks as time passes.
const drive = async <T>(p: Promise<T>, maxVirtualMs = 3_600_000): Promise<T> => {
  let settled = false;
  let value: T | undefined;
  let error: unknown;
  p.then((v) => ((value = v), (settled = true)), (e) => ((error = e), (settled = true)));
  for (let t = 0; !settled && t < maxVirtualMs; t += 1000) {
    await vi.advanceTimersByTimeAsync(1000);
    node.tick();
  }
  if (!settled) throw new Error('simulation did not settle');
  if (error) throw error;
  return value as T;
};
// Keeps the chain running after the submit loop returned (an abandoned tx can still mine).
const idle = async (ms: number) => {
  for (let t = 0; t < ms; t += 1000) {
    await vi.advanceTimersByTimeAsync(1000);
    node.tick();
  }
};

const submit = (op: Op, baseFee = 50_000) => submitWithConfirmation(op.make(), BigInt(baseFee), op.name);
const signedAt = (s: SignRecord) => Math.floor(s.atMs / 1000);

// The invariants every signature of one logical operation must satisfy.
const expectLadderInvariants = (op: Op, fees: number[]) => {
  expect(signs).toHaveLength(fees.length);
  // Fee ladder, never above the cap.
  expect(signs.map((s) => s.fee)).toEqual(fees);
  for (const s of signs) expect(s.fee).toBeLessThanOrEqual(CONFIG.MAX_TX_FEE_USTX);
  // deadline = sign time + configured TTL, on every signature (this is the fix).
  for (const s of signs) expect(s.deadline, `${op.name} fee=${s.fee}`).toBe(signedAt(s) + CONFIG.TX_DEADLINE_SECONDS);
  // Everything except the deadline (amounts, slippage bounds, bins, tolerances), the
  // nonce, post-conditions and target never change.
  const first = signs[0];
  for (const s of signs) {
    expect(s.nonce).toBe(NONCE);
    expect(s.functionName).toBe(op.functionName);
    expect(s.lib).toBe(op.lib);
    expect(s.contract).toBe(first.contract);
    expect(s.args.slice(0, -1)).toEqual(first.args.slice(0, -1));
    expect(s.postConditions).toBe(first.postConditions);
    expect(s.postConditionMode).toBe(first.postConditionMode);
  }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  txCounter = 0;
  Object.assign(node, new SimNode());
  node.txs = new Map();
  node.status = new Map();
  node.mempool = new Map();
  node.minedAt = new Map();
  node.terminals = [];
  node.rejected = [];
  node.broadcasts = [];
  node.start();
  Object.assign(CONFIG, {
    SIGNER_KEY: TEST_KEY,
    STACKS_NODE_URL: '',
    TX_DEADLINE_SECONDS: TTL,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 5_000,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

// ------------------------------------------------------------------- tests

describe('sanity: the simulation is honest', () => {
  it('signs real transactions of very different sizes', async () => {
    node.market = () => 1; // clears at once
    for (const name of ['add-liquidity', 'swap', 'small withdrawal (1 bin)', 'large withdrawal (27 bins)']) {
      signs.length = 0;
      node.nextNonce = NONCE;
      await drive(submit(byName(name)));
    }
    const sizes = [...node.txs.values()].map((t) => t.size);
    expect(Math.min(...sizes)).toBeGreaterThan(200);
    // A 27-bin withdrawal is several times the size of a 1-bin one.
    const small = [...node.txs.values()][2].size;
    const large = [...node.txs.values()][3].size;
    expect(large).toBeGreaterThan(small * 4);
  });

  it('a call whose deadline has passed is mined as abort_by_response (u5009)', () => {
    const tx: SignedTx = { id: 'aa', nonce: NONCE, fee: 100, size: 10, deadline: Math.floor(T0 / 1000) + 10, signedAtMs: T0 };
    node.broadcast(tx);
    vi.setSystemTime(T0 + 60_000);
    node.mine('aa');
    expect(node.status.get('aa')).toBe('abort_by_response');
  });
});

describe.each(ops)('replace-by-fee through submitWithConfirmation: $name', (op) => {
  it('confirms normally on the first broadcast without any bump', async () => {
    node.market = () => 40_000; // 50k clears at the first block
    const res = await drive(submit(op));
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0, fee: BigInt(50_000) });
    expectLadderInvariants(op, [50_000]);
  });

  it('a fee market that clears on the third rung (0.1125 STX) needs two bumps, each with a live deadline', async () => {
    node.market = () => 100_000; // 50k and 75k are too low, 112.5k clears
    const res = await drive(submit(op));
    // Signed at +0s, +120s, +240s. Before the fix the bumps still carry the
    // prepare-time deadline (T0+120s), so the winning tx is mined as u5009.
    expectLadderInvariants(op, [50_000, 75_000, 112_500]);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2, fee: BigInt(112_500) });
    expect(node.terminals).toEqual([{ txid: res.txId.slice(2), status: 'success' }]);
  });

  it('exhausts the ladder at the cap (0.15 STX) with one clean timeout and no further broadcasts', async () => {
    node.market = () => 10_000_000; // never clears
    const res = await drive(submit(op));
    expectLadderInvariants(op, [50_000, 75_000, 112_500, 150_000]);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
    const broadcastsAtReturn = node.broadcasts.length;
    await idle(300_000);
    expect(node.broadcasts).toHaveLength(broadcastsAtReturn); // nothing runs after the loop returned
    expect(node.terminals).toHaveLength(0); // nothing mined, so no terminal outcome at all
  });
});

describe('fee cap', () => {
  it('stops with timeout_max_fee when the next bump would not be higher than the cap', async () => {
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 120_000 });
    node.market = () => 10_000_000;
    const res = await drive(submit(byName('swap'), 100_000));
    expect(signs.map((s) => s.fee)).toEqual([100_000, 120_000]);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(120_000) });
    for (const s of signs) expect(signs[0].args.slice(0, -1)).toEqual(s.args.slice(0, -1));
  });

  it('clamps a base fee above the cap before the first signature and never bumps above it', async () => {
    node.market = () => 10_000_000;
    const res = await drive(submit(byName('add-liquidity'), 400_000));
    expect(signs.map((s) => s.fee)).toEqual([150_000]);
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(150_000) });
  });
});

describe('the original confirming while a bump is in flight', () => {
  it.each(['add-liquidity', 'large withdrawal (27 bins)'])(
    '%s: the original mines in the gap, the bump is rejected (BadNonce), and the original is reported once as success',
    async (name) => {
      const op = byName(name);
      node.market = () => 10_000_000; // keeps everything pending until the race
      node.beforeBroadcast = (n) => {
        if (n === 1) node.mine(node.broadcasts[0]); // original confirms an instant before the replacement lands
      };
      const res = await drive(submit(op));
      expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
      expect(res.txId).toBe(`0x${node.broadcasts[0]}`);
      expect(node.rejected).toHaveLength(1);
      expect(node.rejected[0]).toMatch(/BadNonce/);
      expect(node.terminals).toEqual([{ txid: node.broadcasts[0], status: 'success' }]); // exactly one terminal outcome
      // Both signatures were still correct: bump #1 carries a deadline of its own sign time + TTL.
      expect(signs).toHaveLength(2);
      for (const s of signs) expect(s.deadline).toBe(signedAt(s) + TTL);
      await idle(120_000);
      expect(node.broadcasts).toHaveLength(2); // loop stopped
      expect(node.terminals).toHaveLength(1);
    },
  );

  it('a bump that lands first supersedes the original, and the original is never reported as a second outcome', async () => {
    const op = byName('swap');
    node.market = (t) => (t > T0 + 150_000 ? 60_000 : 10_000_000); // only the 75k bump (sent at +120s) can clear
    const res = await drive(submit(op));
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, fee: BigInt(75_000) });
    expect(node.status.get(node.broadcasts[0])).toBe('dropped_replace_by_fee'); // ignored by the poller
    expect(node.terminals).toEqual([{ txid: node.broadcasts[1], status: 'success' }]);
    expectLadderInvariants(op, [50_000, 75_000]);
  });
});

describe('status lookup failures', () => {
  it('transient lookup failures only delay the outcome; the bump still has a live deadline', async () => {
    node.market = () => 100_000;
    node.lookupDown = (t) => t >= T0 + 60_000 && t < T0 + 100_000; // outage inside the first window
    const op = byName('add-liquidity');
    const res = await drive(submit(op));
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expectLadderInvariants(op, [50_000, 75_000, 112_500]);
    expect(node.terminals).toHaveLength(1);
  });

  it('a lookup outage over the whole window does not stop the bump (a failed lookup reads as "still pending")', async () => {
    node.market = () => 10_000_000;
    node.lookupDown = (t) => t >= T0 + 5_000 && t < T0 + 125_000; // down for the whole first window, up again 5s after the bump
    node.beforeBroadcast = (n) => {
      if (n === 1) node.mine(node.broadcasts[0]); // the original confirmed while we could not see it
    };
    const res = await drive(submit(byName('swap')));
    // The loop could not see the confirmation, so it broadcast a replacement; the node rejected it as a
    // used nonce, and the recheck (two polls, after the outage ended) recovered the confirmed original.
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(`0x${node.broadcasts[0]}`);
    expect(node.rejected.some((r) => /BadNonce/.test(r))).toBe(true);
    expect(node.terminals).toHaveLength(1);
  });

  it('KNOWN GAP: if lookups are still down at the recheck, a confirmed original is reported as rbf_resubmit_failed', async () => {
    node.market = () => 10_000_000;
    node.lookupDown = (t) => t >= T0 + 5_000 && t < T0 + 600_000; // the whole run
    node.beforeBroadcast = (n) => {
      if (n === 1) node.mine(node.broadcasts[0]);
    };
    const res = await drive(submit(byName('swap')));
    expect(node.terminals).toHaveLength(1);
    expect(node.terminals[0].status).toBe('success'); // the chain says it worked...
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed' }); // ...the bot says it failed
  });
});

describe('clock skew between wall time and chain time', () => {
  it('a bot clock ahead of the chain gives each signature extra slack; deadlines are still sign time + TTL and the bump confirms', async () => {
    node.skewMs = -30_000; // chain is 30s behind the bot's clock
    node.market = (t) => (t < T0 + 100_000 ? 10_000_000 : 60_000);
    const op = byName('small withdrawal (1 bin)');
    const res = await drive(submit(op));
    expect(res).toMatchObject({ ok: true, bumps: 1 });
    expectLadderInvariants(op, [50_000, 75_000]);
  });

  it('a wall clock behind the chain by less than the TTL shrinks the real window but the bump still lands', async () => {
    node.skewMs = 60_000; // chain 60s ahead: each tx really has TTL-60 = 60s of chain time
    node.market = (t) => (t < T0 + 100_000 ? 10_000_000 : 60_000);
    const op = byName('add-liquidity');
    const res = await drive(submit(op));
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expectLadderInvariants(op, [50_000, 75_000]);
    const m = node.minedAt.get(node.broadcasts[1]) as { chainSec: number };
    expect(m.chainSec).toBeLessThanOrEqual(signedAt(signs[1]) + TTL + 60); // inside the stamped deadline, in chain terms
  });

  it('KNOWN GAP: a wall clock behind the chain by more than the TTL makes every signature expire on arrival, with or without the fix', async () => {
    node.skewMs = 150_000; // chain 150s ahead of the bot's clock; TTL is 120s
    node.market = () => 40_000; // fee is fine, the very first block mines it
    const op = byName('swap');
    const res = await drive(submit(op));
    // The deadline was stamped from Date.now(), but the router compares it with chain time.
    expect(node.terminals).toEqual([{ txid: node.broadcasts[0], status: 'abort_by_response' }]);
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 0 });
    // The fix re-stamps from the same wrong clock, so no bump could help even if it were sent.
    for (const s of signs) expect(s.deadline).toBe(signedAt(s) + TTL);
  });
});

describe('does the problem recur on a larger withdrawal?', () => {
  // Assumption, stated plainly: a miner prices a transaction by its fee relative to its size/cost,
  // so a tx that is 4x the size needs about 4x the absolute fee for the same priority. The default
  // estimator (estimateFee) reads one contract_call percentile and ignores the size of this tx.
  // RATE is picked so a 1-bin withdrawal clears on the 3rd rung and a 27-bin one never fits under 0.15 STX.
  let RATE = 0;
  beforeEach(async () => {
    node.market = () => 1;
    node.nextNonce = NONCE;
    await drive(submit(byName('small withdrawal (1 bin)')));
    const small = [...node.txs.values()][0].size;
    RATE = 100_000 / small; // exactly clears the 3rd rung for the small one
    signs.length = 0;
    node.txs = new Map();
    node.status = new Map();
    node.mempool = new Map();
    node.terminals = [];
    node.broadcasts = [];
    node.nextNonce = NONCE;
    txCounter = 100;
  });

  it('the small withdrawal confirms after two bumps', async () => {
    node.market = (_t, size) => Math.ceil(size * RATE);
    const op = byName('small withdrawal (1 bin)');
    const res = await drive(submit(op));
    expect(res).toMatchObject({ ok: true, status: 'success' });
    expect(res.bumps).toBeLessThanOrEqual(2);
    expectLadderInvariants(op, [50_000, 75_000, 112_500].slice(0, res.bumps + 1));
  });

  it('the large withdrawal runs the whole ladder (fixed deadlines are right on every bump) and still ends in timeout', async () => {
    node.market = (_t, size) => Math.ceil(size * RATE);
    const op = byName('large withdrawal (27 bins)');
    const res = await drive(submit(op));
    expectLadderInvariants(op, [50_000, 75_000, 112_500, 150_000]);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
  });

  it('KNOWN GAP: when the market eases later, the abandoned last bump is mined as u5009 and burns its fee', async () => {
    node.market = (t, size) => (t < T0 + 20 * 60_000 ? Math.ceil(size * RATE) : 20_000); // eases after 20 min
    const op = byName('large withdrawal (27 bins)');
    const res = await drive(submit(op));
    expect(res.status).toBe('timeout');
    const last = node.broadcasts[node.broadcasts.length - 1];
    expect(node.status.get(last)).toBe('pending'); // still in the mempool, still holding the nonce
    await idle(25 * 60_000);
    // Its deadline was stamped at its own sign time (+360s) and is ~19 minutes old by now.
    expect(node.terminals).toEqual([{ txid: last, status: 'abort_by_response' }]);
    expect(node.broadcasts).toHaveLength(4); // nothing re-signed it with a fresh deadline
  });
});
