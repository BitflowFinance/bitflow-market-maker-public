// Independent verification of the PR #14 fee-bump deadline fix, written for the
// AIBTC bounty "Independently verify the kit's fee-bump deadline fix (PR #14)
// with a simulated clock".
//
// Method: the REAL call builders (add-liquidity, swap, withdraw) and the REAL
// submitWithConfirmation loop run end to end. Only signing/broadcast and the
// tx-status lookup are stubbed, and the status stub is a small simulated chain
// that enforces the router's actual rule: a candidate whose (optional uint)
// deadline is <= stacks-block-time at mining time is mined as an abort
// (ERR_DEADLINE_PASSED, u5009) and still pays its fee; the highest-fee
// candidate for the nonce wins; superseded candidates are dropped.
//
// The simulated chain clock is wall time + a configurable skew, and every
// status poll advances time by 61s, so a confirmation window (120s) expires
// after two polls and submitWithConfirmation replaces the tx by fee.
//
// This file intentionally uses only APIs that exist on both the pre-fix commit
// (ea8e689) and the fixed code, so the SAME suite runs on both: the
// verification tests fail on ea8e689 and pass on the fix. The clock-skew
// characterization test at the end documents a residual gap of the fix itself.
//
// Commits pinned for the bounty run:
//   pre-fix: ea8e689 (parent of the PR #14 merge)
//   fix:     49d5276 (PR #14 merge) and later main a447820

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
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
// Simulated chain + sign recorder
// ---------------------------------------------------------------------------

interface Candidate {
  txid: string;
  nonce: string;
  fee: bigint;
  deadlineSec: number | null; // parsed from the trailing (optional uint) arg
  broadcastWallMs: number;
  status: string; // 'pending' until the group resolves
}

interface SignRecord {
  atWallMs: number;
  fee: bigint;
  nonce: string;
  lib: 'v6' | 'v7'; // which stacks lib signed (arg serialization differs in shape)
  argsHex: string[]; // serializeCV hex per function arg (canonical bytes, lib-independent)
  postConditionsJson: string;
}

type StacksLib = typeof v6 | typeof v7;

const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const POLL_STEP_MS = 61_000;

let signs: SignRecord[] = [];
let candidates: Candidate[] = [];
let pendingSign: Omit<Candidate, 'txid' | 'status'> | null = null;
let txCounter = 0;
let broadcastAttempts = 0;

// Chain behaviour knobs, set per test.
let skewMs = 0; // chain time = wall time + skewMs
let mineAfterChainSec = Number.POSITIVE_INFINITY; // mine the nonce group this many chain-seconds after its first broadcast
let winnerMode: 'highestFee' | 'first' = 'highestFee';
let lookupFailuresRemaining = 0;
let throwOnBroadcastAttempt = -1; // 1-based broadcast attempt that throws
let confirmFirstOnRecheck = false; // after a thrown resubmit, the first candidate reads 'success'
let terminalOutcomes: { txid: string; status: string }[] = [];

const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const fromHex = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, 'hex'));

const chainNowSec = (): number => Math.floor((Date.now() + skewMs) / 1000);

const deadlineOf = (args: unknown[], lib: StacksLib): number | null => {
  const last = args[args.length - 1] as v6.ClarityValue;
  const text = lib.cvToString(last); // "(some u123)" or "none"
  const m = text.match(/u(\d+)/);
  return m ? Number(m[1]) : null;
};

const recordSign = (
  opts: {
    functionArgs: unknown[];
    nonce: unknown;
    fee: unknown;
    postConditions?: unknown;
    postConditionMode?: unknown;
  },
  lib: StacksLib,
  libTag: 'v6' | 'v7',
) => {
  const args = opts.functionArgs as v6.ClarityValue[];
  // Canonical hex per arg: v6 serializeCV returns bytes, v7 returns a hex string.
  const argHex = (a: v6.ClarityValue): string => {
    const out = lib.serializeCV(a) as unknown;
    return typeof out === 'string' ? out : toHex(out as Uint8Array);
  };
  signs.push({
    atWallMs: Date.now(),
    fee: BigInt(opts.fee as bigint),
    nonce: String(opts.nonce),
    lib: libTag,
    argsHex: args.map(argHex),
    postConditionsJson: JSON.stringify(
      { pcs: opts.postConditions ?? null, mode: opts.postConditionMode ?? null },
      (_k, v) => (typeof v === 'bigint' ? `bigint:${v.toString()}` : v),
    ),
  });
  pendingSign = {
    nonce: String(opts.nonce),
    fee: BigInt(opts.fee as bigint),
    deadlineSec: deadlineOf(opts.functionArgs, lib),
    broadcastWallMs: Date.now(),
  };
  return {};
};

const doBroadcast = async (): Promise<{ txid: string }> => {
  broadcastAttempts += 1;
  if (broadcastAttempts === throwOnBroadcastAttempt) {
    pendingSign = null;
    throw new Error('simulated broadcast failure: nonce already confirmed');
  }
  if (!pendingSign) throw new Error('broadcast without a preceding sign');
  const txid = (++txCounter).toString(16).padStart(64, '0');
  candidates.push({ ...pendingSign, txid, status: 'pending' });
  pendingSign = null;
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: never) => recordSign(opts, actual, 'v7'),
    broadcastTransaction: async () => doBroadcast(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: never) => recordSign(opts, actual, 'v6'),
    broadcastTransaction: async () => doBroadcast(),
  };
});

// The simulated chain: answers tx-status lookups, advancing time 61s per call.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      if (lookupFailuresRemaining > 0) {
        lookupFailuresRemaining -= 1;
        throw new Error('simulated status lookup failure');
      }
      const m = String(url).match(/\/tx\/0x([0-9a-f]+)/i);
      if (!m) return {};
      const txid = m[1].padStart(64, '0');
      const cand = candidates.find((c) => c.txid === txid);
      if (!cand) return { tx_status: 'pending' };

      if (confirmFirstOnRecheck && broadcastAttempts >= 2 && candidates.length >= 1) {
        const first = candidates[0];
        if (first.status === 'pending') {
          first.status = 'success';
          terminalOutcomes.push({ txid: first.txid, status: 'success' });
        }
        return { tx_status: cand.txid === first.txid ? 'success' : 'dropped_replace_by_fee' };
      }

      // Resolve the whole nonce group once its block time arrives. The block
      // is produced at firstBroadcast + mineAfterChainSec (chain time); the
      // status may only become visible on a later poll (indexer lag), so the
      // winner's deadline is judged against the BLOCK time, and only
      // candidates broadcast by then are eligible.
      const group = candidates.filter((c) => c.nonce === cand.nonce);
      const firstBroadcastChainSec = Math.floor((group[0].broadcastWallMs + skewMs) / 1000);
      const mineTimeSec = firstBroadcastChainSec + mineAfterChainSec;
      if (group.some((c) => c.status === 'pending') && chainNowSec() >= mineTimeSec) {
        const pending = group.filter((c) => c.status === 'pending');
        const eligible = pending.filter(
          (c) => Math.floor((c.broadcastWallMs + skewMs) / 1000) <= mineTimeSec,
        );
        if (eligible.length > 0) {
          const winner =
            winnerMode === 'first'
              ? eligible[0]
              : eligible.reduce((a, b) => (b.fee > a.fee ? b : a));
          // Router rule: deadline must be strictly in the future at block time.
          winner.status =
            winner.deadlineSec !== null && winner.deadlineSec > mineTimeSec
              ? 'success'
              : 'abort_by_response';
          terminalOutcomes.push({ txid: winner.txid, status: winner.status });
          for (const c of pending) {
            if (c !== winner) c.status = 'dropped_replace_by_fee';
          }
        }
      }
      return { tx_status: cand.status };
    },
  };
});

// ---------------------------------------------------------------------------
// Flows under test
// ---------------------------------------------------------------------------

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const BASE_FEE = BigInt(50_000);
const EXPECTED_FEES = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)];

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = (): number => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;

interface Flow {
  name: string;
  build: () => { functionArgs: unknown[] };
  submit: (call: { functionArgs: unknown[] }) => (fee: bigint) => Promise<string>;
}

const flows: Flow[] = [
  {
    name: 'add-liquidity',
    build: () =>
      buildAddLiquidityCall(
        pool(),
        [
          {
            binId: 500,
            offset: 0,
            xAmount: BigInt(1000),
            yAmount: BigInt(2000),
            minDlp: BigInt(1),
            maxXFee: BigInt(0),
            maxYFee: BigInt(0),
          },
        ],
        SIGNER,
        {
          activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
          deadline: preparedDeadline(),
        },
      ),
    submit: (call) => (fee) =>
      broadcastLiquidity(call as never, { address: SIGNER, nonce: 7, fee }),
  },
  {
    name: 'swap',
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
      ),
    submit: (call) => (fee) =>
      signAndBroadcast(call as never, { address: SIGNER, nonce: 7, fee }),
  },
  {
    name: 'withdraw-small',
    build: () =>
      buildWithdrawLiquidityCall(
        pool(),
        [{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }],
        SIGNER,
        { deadline: preparedDeadline() },
      ),
    submit: (call) => (fee) =>
      broadcastLiquidity(call as never, { address: SIGNER, nonce: 7, fee }),
  },
  {
    name: 'withdraw-large',
    build: () =>
      buildWithdrawLiquidityCall(
        pool(),
        Array.from({ length: 12 }, (_, i) => ({
          binId: 500 + i,
          amount: BigInt(5_000_000),
          minX: BigInt(4_900_000),
          minY: BigInt(4_900_000),
        })),
        SIGNER,
        { deadline: preparedDeadline() },
      ),
    submit: (call) => (fee) =>
      broadcastLiquidity(call as never, { address: SIGNER, nonce: 7, fee }),
  },
];

const deadlineOfSign = (s: SignRecord): number => {
  const lib = s.lib === 'v7' ? v7 : v6;
  const lastHex = s.argsHex[s.argsHex.length - 1];
  const text = lib.cvToString(
    s.lib === 'v7'
      ? v7.deserializeCV(lastHex)
      : v6.deserializeCV(fromHex(lastHex)),
  );
  const m = text.match(/u(\d+)/);
  if (!m) throw new Error(`no deadline in signed args: ${text}`);
  return Number(m[1]);
};

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const savedConfig = { ...CONFIG };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs = [];
  candidates = [];
  pendingSign = null;
  txCounter = 0;
  broadcastAttempts = 0;
  skewMs = 0;
  mineAfterChainSec = Number.POSITIVE_INFINITY;
  winnerMode = 'highestFee';
  lookupFailuresRemaining = 0;
  throwOnBroadcastAttempt = -1;
  confirmFirstOnRecheck = false;
  terminalOutcomes = [];
  Object.assign(CONFIG, {
    // Dummy key: signing itself is stubbed at makeContractCall, so this is
    // never used to sign anything; the sign paths only check it is set.
    SIGNER_KEY: '11'.repeat(32),
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 10,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    TX_MAX_FEE_BUMPS: 3,
    MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  Object.assign(CONFIG, savedConfig);
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// 1. Full bump chain per flow: deadline freshness + invariants
// ---------------------------------------------------------------------------

describe('original submit + all three fee bumps through submitWithConfirmation', () => {
  for (const flow of flows) {
    it(`${flow.name}: every signature carries deadline = its own sign time + TTL; nonce, amounts, slippage, post-conditions and the fee cap never change`, async () => {
      const call = flow.build();
      const lib = flow.name === 'swap' ? v6 : v7;
      const preparedArgsHex = (call.functionArgs as v6.ClarityValue[]).map((a) => {
        const out = lib.serializeCV(a) as unknown;
        return typeof out === 'string' ? out : toHex(out as Uint8Array);
      });

      const res = await submitWithConfirmation(flow.submit(call), BASE_FEE, `verify ${flow.name}`);

      // Nothing ever mines in this scenario: the loop must end after exactly
      // the original + 3 bumps with a single 'timeout' result.
      expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
      expect(signs).toHaveLength(4);
      expect(signs.map((s) => s.fee)).toEqual(EXPECTED_FEES);
      expect(terminalOutcomes).toHaveLength(0);

      for (const s of signs) {
        // The core fix property: deadline is stamped at SIGN time, not
        // prepare time, so it is always a full TTL in the future.
        expect(deadlineOfSign(s)).toBe(Math.floor(s.atWallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
        expect(deadlineOfSign(s)).toBeGreaterThan(Math.floor((s.atWallMs + skewMs) / 1000));
        // Same nonce on every replacement.
        expect(s.nonce).toBe('7');
        // Every argument except the trailing deadline is byte-identical to
        // the prepared call (amounts, slippage bounds, tolerance unchanged).
        expect(s.argsHex.slice(0, -1)).toEqual(preparedArgsHex.slice(0, -1));
        // Post-conditions never change across bumps.
        expect(s.postConditionsJson).toBe(signs[0].postConditionsJson);
      }
      // Deadlines strictly increase with the bumps.
      const ds = signs.map(deadlineOfSign);
      expect(ds[1]).toBeGreaterThan(ds[0]);
      expect(ds[2]).toBeGreaterThan(ds[1]);
      expect(ds[3]).toBeGreaterThan(ds[2]);
    });
  }
});

// ---------------------------------------------------------------------------
// 2. End-to-end: the chain mines 150 chain-seconds after the first broadcast.
//    The original's prepare-time deadline (T0+120) has passed by then; only a
//    re-stamped bump can succeed. This is the reported bug, reproduced.
// ---------------------------------------------------------------------------

describe('end-to-end mining through a bump (the reported failure mode)', () => {
  for (const flow of flows) {
    it(`${flow.name}: a bump with a fresh deadline is the tx that mines successfully`, async () => {
      mineAfterChainSec = 150;
      const call = flow.build();
      const res = await submitWithConfirmation(flow.submit(call), BASE_FEE, `mine ${flow.name}`);

      expect(res.ok).toBe(true);
      expect(res.status).toBe('success');
      expect(res.bumps).toBe(1);
      // Exactly one terminal outcome across all candidates for the nonce.
      expect(terminalOutcomes).toHaveLength(1);
      expect(terminalOutcomes[0].status).toBe('success');
      expect(res.txId.replace(/^0x/, '')).toBe(terminalOutcomes[0].txid);
      // The winner is the first bump, not the original.
      expect(candidates.length).toBe(2);
      expect(terminalOutcomes[0].txid).toBe(candidates[1].txid);
    });
  }
});

// ---------------------------------------------------------------------------
// 3. Original confirms while a bump is in flight
// ---------------------------------------------------------------------------

describe('original confirming while a bump is in flight', () => {
  it('resolves with the original tx and exactly one terminal outcome', async () => {
    mineAfterChainSec = 100; // < original deadline (120s): original can still mine
    winnerMode = 'first'; // the original was already in the block when the bump fired
    const flow = flows[1]; // swap
    const call = flow.build();
    const res = await submitWithConfirmation(flow.submit(call), BASE_FEE, 'orig wins');

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId.replace(/^0x/, '')).toBe(candidates[0].txid);
    expect(terminalOutcomes).toHaveLength(1);
    expect(terminalOutcomes[0]).toMatchObject({ txid: candidates[0].txid, status: 'success' });
  });

  it('a resubmit that throws because the original confirmed in the gap is re-checked, not reported as failure', async () => {
    throwOnBroadcastAttempt = 2; // the bump's broadcast fails: nonce already used
    confirmFirstOnRecheck = true; // ...because the original confirmed meanwhile
    const flow = flows[0]; // add-liquidity
    const call = flow.build();
    const res = await submitWithConfirmation(flow.submit(call), BASE_FEE, 'rbf recheck');

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId.replace(/^0x/, '')).toBe(candidates[0].txid);
    expect(terminalOutcomes).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 4. Status lookup failure
// ---------------------------------------------------------------------------

describe('status lookup failure', () => {
  it('lookup errors are treated as "still pending", never crash the loop, and the original can still resolve after a bump', async () => {
    lookupFailuresRemaining = 3; // first three status lookups throw
    mineAfterChainSec = 100;
    winnerMode = 'first';
    const flow = flows[2]; // withdraw-small
    const call = flow.build();
    const res = await submitWithConfirmation(flow.submit(call), BASE_FEE, 'lookup fail');

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(terminalOutcomes).toHaveLength(1);
    expect(signs.length).toBeLessThanOrEqual(4);
  });
});

// ---------------------------------------------------------------------------
// 5. Fee cap exhaustion
// ---------------------------------------------------------------------------

describe('cap exhaustion', () => {
  it('starting at the fee cap ends as timeout_max_fee with no second broadcast', async () => {
    const flow = flows[1]; // swap
    const call = flow.build();
    const res = await submitWithConfirmation(flow.submit(call), BigInt(150_000), 'at cap');

    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(terminalOutcomes).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 6. Clock skew between wall time and chain time
// ---------------------------------------------------------------------------

describe('clock skew between wall time and chain time', () => {
  it('30s of skew shrinks the window but a re-stamped bump still mines (large withdrawal)', async () => {
    skewMs = 30_000;
    mineAfterChainSec = 150;
    const flow = flows[3]; // withdraw-large
    const call = flow.build();
    const res = await submitWithConfirmation(flow.submit(call), BASE_FEE, 'skew 30');

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(terminalOutcomes).toHaveLength(1);
    // Each deadline was stamped from wall time, so on chain it is worth
    // TTL - skew = 90s, not the configured 120s.
    for (const s of signs) {
      expect(deadlineOfSign(s)).toBe(Math.floor(s.atWallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
    }
  });

  it('CHARACTERIZATION of a residual gap: with the wall clock >= TTL behind chain time, freshly stamped deadlines are still expired on-chain', async () => {
    skewMs = 130_000; // chain time runs 130s ahead of this host's wall clock
    mineAfterChainSec = 150;
    const flow = flows[3]; // withdraw-large
    const call = flow.build();
    const res = await submitWithConfirmation(flow.submit(call), BASE_FEE, 'skew 130');

    // The fix re-stamps from Date.now() (wall time) and never consults chain
    // time, so every broadcast — original and all bumps — is already past its
    // deadline from the chain's point of view, and the mined winner aborts
    // with the same ERR_DEADLINE_PASSED class of failure PR #14 set out to
    // remove. This is a property of the clock source, not of the withdrawal
    // size: the identical suite shows the same large withdrawal succeeding
    // via a bump at zero and 30s skew.
    expect(res.ok).toBe(false);
    expect(res.status).toMatch(/^abort/);
    expect(terminalOutcomes).toHaveLength(1);
    expect(terminalOutcomes[0].status).toMatch(/^abort/);
    for (const s of signs) {
      // Re-stamping DID happen (deadline tracks each sign time)...
      expect(deadlineOfSign(s)).toBe(Math.floor(s.atWallMs / 1000) + CONFIG.TX_DEADLINE_SECONDS);
      // ...but on chain every stamp was already expired at broadcast.
      expect(deadlineOfSign(s)).toBeLessThanOrEqual(Math.floor((s.atWallMs + skewMs) / 1000));
    }
  });
});
