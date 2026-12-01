// Independent verification of PR #14, "fix: re-stamp the router deadline on every
// sign so fee bumps can succeed".
//
// Offline by construction: `makeContractCall` (both @stacks/transactions v6 and
// stacks-tx-v7) and `broadcastTransaction` are stubs that record exactly what was
// handed to the signer, and the Stacks node is a `fetchJson` stub that answers
// transaction status. Two clocks are simulated independently:
//
//   wall time   - what the kit reads through Date.now() when it stamps `deadline`
//   chain time  - what `stacks-block-time` reports, i.e. what the router compares
//                 the deadline against when the transaction is mined
//
// No network, no keys, no funds.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cvToHex as cvToHexV7 } from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import {
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

type TxStatus =
  | 'pending'
  | 'success'
  | 'abort_by_response'
  | 'abort_by_post_condition'
  | 'dropped_replace_by_fee'
  | 'throw';

interface Signature {
  atMs: number;
  chainMs: number;
  args: unknown[];
  fee: bigint;
  nonce: string;
  postConditions: unknown[];
  postConditionMode: unknown;
}

interface Decision {
  txId: string;
  status: TxStatus;
  wallMs: number;
  chainMs: number;
}

const signatures: Signature[] = [];
const broadcasts: { txId: string; fee: bigint }[] = [];
const decisions: Decision[] = [];

// Wall clock (Date.now) and chain clock (stacks-block-time), both in ms.
let wallMs = 0;
let chainMs = 0;
let txSeq = 0;

// What the simulated node answers for a status lookup. Set per test.
let nodeAnswer: (txId: string, wall: number, chain: number) => TxStatus = () => 'pending';
// How far both clocks move on each status poll.
let wallStepMs = 30_000;
let chainStepMs = 30_000;
// 1-based attempt numbers whose broadcast fails (e.g. the nonce was consumed by
// the original confirming first).
let failBroadcast: (attempt: number) => boolean = () => false;

const hex64 = (n: number): string => String(n).padStart(64, '0');
const txIdAt = (n: number): string => `0x${hex64(n)}`;
const attemptOf = (txId: string): number => Number(BigInt(txId));

const recordSignature = (opts: {
  functionArgs?: unknown[];
  fee?: bigint | number | string;
  nonce?: bigint | number | string;
  postConditions?: unknown[];
  postConditionMode?: unknown;
}): void => {
  signatures.push({
    atMs: Date.now(),
    chainMs,
    args: opts.functionArgs ?? [],
    fee: BigInt(opts.fee ?? 0),
    nonce: String(opts.nonce ?? ''),
    postConditions: opts.postConditions ?? [],
    postConditionMode: opts.postConditionMode,
  });
};

const recordBroadcast = (): { txid: string } => {
  const attempt = ++txSeq;
  if (failBroadcast(attempt)) throw new Error('broadcast failed: transaction nonce already used');
  const txId = txIdAt(attempt);
  broadcasts.push({ txId, fee: signatures[signatures.length - 1].fee });
  return { txid: hex64(attempt) };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: never) => {
      recordSignature(opts);
      return {};
    },
    broadcastTransaction: async () => recordBroadcast(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: never) => {
      recordSignature(opts);
      return {};
    },
    broadcastTransaction: async () => recordBroadcast(),
  };
});

// The node. Every poll advances both clocks and answers through `nodeAnswer`;
// a throw models a status lookup that fails (wallet.getTransaction turns it
// into "no status", i.e. still pending).
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      wallMs += wallStepMs;
      chainMs += chainStepMs;
      vi.setSystemTime(wallMs);
      const txId = String(url).split('/').pop() ?? '';
      const status = nodeAnswer(txId, wallMs, chainMs);
      decisions.push({ txId, status, wallMs, chainMs });
      if (status === 'throw') throw new Error('status lookup failed');
      return { tx_status: status };
    },
  };
});

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const savedConfig = { ...CONFIG };

type LiquidityCall = Parameters<typeof broadcastLiquidity>[0];
type PlainCall = Parameters<typeof signAndBroadcast>[0];
type RunResult = Awaited<ReturnType<typeof submitWithConfirmation>>;

const resetRun = (): void => {
  signatures.length = 0;
  broadcasts.length = 0;
  decisions.length = 0;
  txSeq = 0;
  wallMs = T0;
  chainMs = T0;
  vi.setSystemTime(T0);
  wallStepMs = 30_000;
  chainStepMs = 30_000;
  nodeAnswer = () => 'pending';
  failBroadcast = () => false;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
    MIN_TX_FEE_USTX: 10_000,
    NFT_PC_BIN_ID_BUFFER: 0,
  });
  resetRun();
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, savedConfig);
});

// ── helpers ──────────────────────────────────────────────────────────────────

// The router deadline is the trailing `(optional uint)` argument of every call
// this kit makes. v7 and v6 wrap Clarity values differently, but both nest the
// integer at `.value.value`.
const deadlineOf = (args: unknown[]): number => {
  const last = args[args.length - 1] as { value?: { value?: bigint | number } } | undefined;
  const value = last?.value?.value;
  if (value === undefined) throw new Error('last argument is not the (optional uint) deadline');
  return Number(value);
};

const freshAt = (wallAtMs: number): number => Math.floor(wallAtMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

// "deadline = sign time + configured TTL", for every signature this run made.
const expectEverySignatureFresh = (): void => {
  expect(signatures.length).toBeGreaterThan(0);
  const stale = signatures
    .map((s, i) => ({
      signature: i,
      signedAt: new Date(s.atMs).toISOString(),
      deadline: deadlineOf(s.args),
      expected: freshAt(s.atMs),
    }))
    .filter((s) => s.deadline !== s.expected);
  expect(stale, `every signature must carry deadline = its own sign time + ${CONFIG.TX_DEADLINE_SECONDS}s`).toEqual([]);
};

const plain = (value: unknown): string =>
  JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? `${v}n` : v));

const withoutDeadline = (args: unknown[]): string => plain(args.slice(0, -1));

const payloadBytes = (args: unknown[]): number =>
  args.reduce((total, arg) => total + (cvToHexV7(arg as never).length - 2) / 2, 0);

const terminalDecisions = (): Decision[] =>
  decisions.filter((d) => d.status === 'success' || d.status.startsWith('abort'));

const txIds = () => ({ original: txIdAt(1), replacement: (attempt: number) => txIdAt(attempt) });

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

const addCall = (deadline: number = freshAt(T0)): LiquidityCall =>
  buildAddLiquidityCall(
    pool(),
    [
      {
        binId: 500,
        offset: 0,
        xAmount: BigInt(500_000),
        yAmount: BigInt(500_000),
        minDlp: BigInt(1),
        maxXFee: BigInt(0),
        maxYFee: BigInt(0),
      },
    ],
    SIGNER,
    { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline },
  );

// One position per bin, all in one call: this is what prepareWithdrawLiquidity
// builds for a wallet holding `bins` bins (a bin list + one NFT post-condition
// per bin, signed with v7).
const withdrawCall = (bins: number, deadline: number = freshAt(T0)): LiquidityCall =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 460 + i,
      amount: BigInt(1_000_000) + BigInt(i),
      minX: BigInt(1_000) + BigInt(i),
      minY: BigInt(2_000) + BigInt(i),
    })),
    SIGNER,
    { deadline },
  );

const swapCall = (deadline: number = freshAt(T0)): PlainCall =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1_000_000),
      minReceived: BigInt(900_000),
      xForY: true,
      maxSteps: 10,
      deadline,
    },
    SIGNER,
  );

const runLiquidity = (call: LiquidityCall, baseFee = BigInt(50_000)): Promise<RunResult> =>
  submitWithConfirmation(
    (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: 7, fee }),
    baseFee,
    'deadline verification',
  );

const runSwap = (call: PlainCall, baseFee = BigInt(50_000)): Promise<RunResult> =>
  submitWithConfirmation(
    (fee) => signAndBroadcast(call, { address: SIGNER, nonce: 7, fee }),
    baseFee,
    'deadline verification',
  );

// Original + 3 bumps, 0.05 -> 0.075 -> 0.1125 -> 0.15 STX, nothing mined.
const expectFullLadderAtCap = (res: RunResult): void => {
  expect(signatures).toHaveLength(4);
  expect(broadcasts).toHaveLength(4);
  expect({ ok: res.ok, status: res.status, bumps: res.bumps, fee: res.fee }).toEqual({
    ok: false,
    status: 'timeout',
    bumps: 3,
    fee: BigInt(CONFIG.MAX_TX_FEE_USTX),
  });
  expect(signatures.map((s) => s.fee)).toEqual([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
  for (const s of signatures) expect(s.fee <= BigInt(CONFIG.MAX_TX_FEE_USTX)).toBe(true);
  // nonce, amounts/slippage and post-conditions are fixed for the whole ladder
  for (const s of signatures.slice(1)) {
    expect(s.nonce).toBe(signatures[0].nonce);
    expect(withoutDeadline(s.args)).toBe(withoutDeadline(signatures[0].args));
    expect(plain(s.postConditions)).toBe(plain(signatures[0].postConditions));
    expect(s.postConditionMode).toBe(signatures[0].postConditionMode);
  }
  expect(terminalDecisions()).toHaveLength(0);
};

// ── the three call types ─────────────────────────────────────────────────────

describe('every signature gets a live deadline: add-liquidity, swap, withdrawals', () => {
  it('add-liquidity: the original and all three bumps sign deadline = their own sign time + TTL', async () => {
    const call = addCall();
    const res = await runLiquidity(call);

    expectFullLadderAtCap(res);
    expectEverySignatureFresh();
    // Every signature is signed with a deadline still in the future...
    for (const s of signatures) expect(deadlineOf(s.args) * 1000).toBeGreaterThan(s.atMs);
    // ...while the deadline the call was prepared with had already passed when
    // the first replacement was signed. That is the defect PR #14 removes.
    // the prepared deadline runs out exactly when the first replacement is
    // signed (timeout === TTL), which is why every bump used to be stillborn
    expect(deadlineOf(call.functionArgs) * 1000).toBe(signatures[1].atMs);
    expect(deadlineOf(call.functionArgs)).toBe(freshAt(T0));
  });

  it('swap: the original and all three bumps sign deadline = their own sign time + TTL', async () => {
    const call = swapCall();
    const res = await runSwap(call);

    expectFullLadderAtCap(res);
    expectEverySignatureFresh();
    expect(deadlineOf(call.functionArgs) * 1000).toEqual(signatures[1].atMs);
  });

  it('small withdrawal (1 bin): the original and all three bumps sign deadline = their own sign time + TTL', async () => {
    const call = withdrawCall(1);
    const res = await runLiquidity(call);

    expectFullLadderAtCap(res);
    expectEverySignatureFresh();
    expect(call.postConditions).toHaveLength(4);
    expect(deadlineOf(call.functionArgs) * 1000).toEqual(signatures[1].atMs);
  });

  it('large withdrawal (40 bins): the original and all three bumps sign deadline = their own sign time + TTL', async () => {
    const call = withdrawCall(40);
    const res = await runLiquidity(call);

    expectFullLadderAtCap(res);
    expectEverySignatureFresh();
    expect(deadlineOf(call.functionArgs) * 1000).toEqual(signatures[1].atMs);
  });

  it('an already-expired prepared deadline is replaced at sign time', async () => {
    const expired = Math.floor(T0 / 1000) - 3600;
    const call = withdrawCall(2, expired);
    const res = await runLiquidity(call);

    expect(res.status).toBe('timeout');
    expectEverySignatureFresh();
    for (const s of signatures) expect(deadlineOf(s.args)).not.toBe(expired);
    // what the signed transaction carries is a deadline one hour plus one TTL
    // after the prepared one, so the call is minable again
    expect(deadlineOf(signatures[0].args) - expired).toBe(3600 + CONFIG.TX_DEADLINE_SECONDS);
  });

  it('the TTL comes from config (45 s and 600 s), not a hardcoded 120 s', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 45;
    await runLiquidity(addCall(1));
    expectEverySignatureFresh();
    for (const s of signatures) expect(deadlineOf(s.args) - Math.floor(s.atMs / 1000)).toBe(45);

    resetRun();
    CONFIG.TX_DEADLINE_SECONDS = 600;
    await runLiquidity(withdrawCall(1, 1));
    expectEverySignatureFresh();
    for (const s of signatures) expect(deadlineOf(s.args) - Math.floor(s.atMs / 1000)).toBe(600);
  });
});

// ── the large-withdrawal report: does the problem recur, and why? ────────────

describe('large withdrawal: what still fails, and why', () => {
  it('the withdrawal call grows one NFT post-condition per bin, and it all has to be paid for by every bump', async () => {
    await runLiquidity(withdrawCall(1));
    const small = { pcs: signatures[0].postConditions.length, bytes: payloadBytes(signatures[0].args) };

    resetRun();
    await runLiquidity(withdrawCall(40));
    const large = { pcs: signatures[0].postConditions.length, bytes: payloadBytes(signatures[0].args) };

    // 1 DLP burn + one inflow per token + one maybe-sent NFT PC per position
    expect(small.pcs).toBe(4);
    expect(large.pcs).toBe(43);
    expect(large.pcs - small.pcs).toBe(39);
    // the heavier call is what a larger withdrawal puts on chain, at a fee the
    // ladder only raises 1.5x at a time
    expect(large.bytes).toBeGreaterThan(small.bytes * 3);
    // and every bump re-signs the same weight, unchanged
    for (const s of signatures.slice(1)) {
      expect(plain(s.postConditions)).toBe(plain(signatures[0].postConditions));
      expect(withoutDeadline(s.args)).toBe(withoutDeadline(signatures[0].args));
    }
    expectEverySignatureFresh();
  });

  it('a 40-bin withdrawal mined 145 s after its own sign aborts: the pre-fix symptom returns even though the deadline was fresh', async () => {
    // Slightly shorter poll steps so one poll lands past the last attempt's
    // deadline while the loop is still polling, i.e. the node mines the last
    // replacement just after its own (fresh) deadline.
    wallStepMs = 29_000;
    chainStepMs = 29_000;
    nodeAnswer = (txId, _wall, chain) => {
      if (attemptOf(txId) !== 4) return 'pending';
      return chain / 1000 > deadlineOf(signatures[3].args) ? 'abort_by_response' : 'pending';
    };

    const call = withdrawCall(40);
    const res = await runLiquidity(call);

    expectEverySignatureFresh(); // every signature, including the last, was live when signed
    expect({ ok: res.ok, status: res.status, bumps: res.bumps, fee: res.fee }).toEqual({
      ok: false,
      status: 'abort_by_response',
      bumps: 3,
      fee: BigInt(CONFIG.MAX_TX_FEE_USTX),
    });
    const abort = decisions.find((d) => d.status === 'abort_by_response');
    expect(abort).toBeDefined();
    // included 145 s after signing: past the 120 s deadline, though only 25 s
    // past the wall-clock window the kit measures itself against
    expect((abort as Decision).chainMs / 1000).toBeGreaterThan(deadlineOf(signatures[3].args));
    expect((abort as Decision).wallMs - signatures[3].atMs).toBeGreaterThan(CONFIG.TX_DEADLINE_SECONDS * 1000);
    expect(terminalDecisions()).toHaveLength(1);
  });

  it('the replacement path is identical for a 1-bin and a 40-bin withdrawal: each confirms 60 s after its own sign', async () => {
    // The router rejects a call whose deadline the chain has already passed, so
    // the simulated node enforces the deadline each transaction actually carries.
    const replacementMinedAfter = (ms: number) => {
      return (txId: string, _wall: number, chain: number): TxStatus => {
        if (attemptOf(txId) !== 2 || signatures.length < 2) return 'pending';
        const sig = signatures[1];
        if (chain < sig.chainMs + ms) return 'pending';
        return deadlineOf(sig.args) * 1000 < chain ? 'abort_by_response' : 'success';
      };
    };

    for (const bins of [1, 40]) {
      resetRun();
      nodeAnswer = replacementMinedAfter(60_000);
      const call = withdrawCall(bins);
      const res = await runLiquidity(call);

      expect({ bins, ok: res.ok, status: res.status, bumps: res.bumps, txId: res.txId }).toEqual({
        bins,
        ok: true,
        status: 'success',
        bumps: 1,
        txId: txIds().replacement(2),
      });
      expectEverySignatureFresh();
      const mined = decisions.find((d) => d.status === 'success') as Decision;
      // inside the replacement's own 120 s window
      expect(mined.chainMs - signatures[1].chainMs).toBe(60_000);
      expect(mined.chainMs / 1000).toBeLessThan(deadlineOf(signatures[1].args));
      // while the deadline the call was prepared with was already past: on the
      // pre-fix code this confirmation is mined as ERR_DEADLINE_PASSED
      expect(deadlineOf(call.functionArgs) * 1000).toBeLessThan(mined.chainMs);
      expect(terminalDecisions()).toHaveLength(1);
    }
  });

  it('structural gap: the last replacement is polled exactly until its own deadline, then abandoned', async () => {
    const res = await runLiquidity(withdrawCall(40));

    expect(res.status).toBe('timeout');
    expect(res.fee).toBe(BigInt(CONFIG.MAX_TX_FEE_USTX));
    expectEverySignatureFresh();
    // TX_CONFIRMATION_TIMEOUT_MS === TX_DEADLINE_SECONDS * 1000, so each attempt
    // is watched for exactly its own window and no longer. The run gives up at
    // the instant the last replacement's deadline passes: anything that mines
    // after the run can only be ERR_DEADLINE_PASSED.
    expect(deadlineOf(signatures[3].args) * 1000).toBeLessThanOrEqual(wallMs);
    expect(wallMs - signatures[3].atMs).toBe(CONFIG.TX_CONFIRMATION_TIMEOUT_MS);
    expect(terminalDecisions()).toHaveLength(0);
  });
});

// ─- clock skew between wall time and chain time ──────────────────────────────

describe('clock skew between wall time and chain time', () => {
  it('chain time 45 s ahead: the replacement still confirms 60 s after its own sign; without the fix it is stillborn', async () => {
    chainMs = T0 + 45_000; // the host's clock is 45 s behind the chain
    nodeAnswer = (txId, _wall, chain) => {
      if (attemptOf(txId) !== 2 || signatures.length < 2) return 'pending';
      const sig = signatures[1];
      if (chain < sig.chainMs + 60_000) return 'pending';
      return deadlineOf(sig.args) * 1000 < chain ? 'abort_by_response' : 'success';
    };

    const call = withdrawCall(4);
    const res = await runLiquidity(call);

    expect({ ok: res.ok, status: res.status, bumps: res.bumps, txId: res.txId }).toEqual({
      ok: true,
      status: 'success',
      bumps: 1,
      txId: txIds().replacement(2),
    });
    expectEverySignatureFresh();
    // the 120 s TTL buys only TTL - skew = 75 s of chain time...
    expect(deadlineOf(signatures[1].args) - signatures[1].chainMs / 1000).toBe(75);
    // ...and the transaction is mined inside those 75 s
    const mined = decisions.find((d) => d.status === 'success') as Decision;
    expect((mined.chainMs - signatures[1].chainMs) / 1000).toBe(60);
    // on the old code the replacement re-signed the prepared deadline, which was
    // already 45 s in the past in chain time when it was signed
    expect(deadlineOf(call.functionArgs) * 1000).toBeLessThan(signatures[1].chainMs);
  });

  it('chain time 45 s ahead: a fresh deadline is still not 120 s on chain, so a late replacement aborts', async () => {
    chainMs = T0 + 45_000;
    wallStepMs = 25_000;
    chainStepMs = 25_000;
    nodeAnswer = (txId, _wall, chain) => {
      if (attemptOf(txId) !== 4 || signatures.length < 4) return 'pending';
      const sig = signatures[3];
      return chain >= sig.chainMs + 80_000 ? (deadlineOf(sig.args) * 1000 < chain ? 'abort_by_response' : 'success') : 'pending';
    };

    const res = await runLiquidity(withdrawCall(4));

    expect({ ok: res.ok, status: res.status, bumps: res.bumps }).toEqual({
      ok: false,
      status: 'abort_by_response',
      bumps: 3,
    });
    expectEverySignatureFresh();
    const abort = decisions.find((d) => d.status === 'abort_by_response') as Decision;
    // the fresh 120 s deadline is only 75 s of chain time under 45 s of skew...
    expect(deadlineOf(signatures[3].args) * 1000 - signatures[3].chainMs).toBe(75_000);
    // ...so a replacement mined 80-100 s after its own sign is already too late
    expect(abort.chainMs - signatures[3].chainMs).toBeGreaterThanOrEqual(80_000);
    expect(deadlineOf(signatures[3].args) * 1000).toBeLessThan(abort.chainMs);
  });

  it('chain time 60 s behind: the same 150 s confirmation succeeds, the window is TTL + lag', async () => {
    chainMs = T0 - 60_000;
    nodeAnswer = (txId, wall) => (attemptOf(txId) === 1 && wall - T0 >= 150_000 ? 'success' : 'pending');

    const res = await runLiquidity(withdrawCall(4));

    expect({ ok: res.ok, status: res.status, bumps: res.bumps }).toEqual({
      ok: true,
      status: 'success',
      bumps: 1,
    });
    expectEverySignatureFresh();
    const mined = decisions.find((d) => d.status === 'success') as Decision;
    expect(mined.wallMs - signatures[0].atMs).toBeGreaterThan(CONFIG.TX_DEADLINE_SECONDS * 1000);
    expect(mined.chainMs / 1000).toBeLessThan(deadlineOf(signatures[0].args));
    expect(terminalDecisions()).toHaveLength(1);
  });

  it('skew of at least one TTL: every replacement is signed already expired, so no bump can help', async () => {
    chainMs = T0 + 130_000; // host clock 130 s behind the chain, TTL is 120 s

    const res = await runLiquidity(withdrawCall(40));

    expectFullLadderAtCap(res); // nothing ever confirms; the ladder just pays more
    expectEverySignatureFresh();
    for (const s of signatures) {
      // signed with a fresh 120 s deadline, yet already 10 s past it in chain time
      expect(deadlineOf(s.args) * 1000).toBeLessThan(s.chainMs);
    }
  });
});

// ── edge cases ───────────────────────────────────────────────────────────────

describe('edge cases around the confirmation loop', () => {
  it('status lookup failure is not a failure: pending until the lookups recover, then the original confirms', async () => {
    nodeAnswer = (txId, wall) => {
      if (attemptOf(txId) !== 1) return 'pending';
      return wall - T0 < 150_000 ? 'throw' : 'success';
    };

    const res = await runLiquidity(withdrawCall(2));

    expect(decisions.some((d) => d.status === 'throw')).toBe(true);
    expect({ ok: res.ok, status: res.status, bumps: res.bumps, txId: res.txId }).toEqual({
      ok: true,
      status: 'success',
      bumps: 1,
      txId: txIds().original,
    });
    expectEverySignatureFresh();
    expect(terminalDecisions()).toHaveLength(1);
  });

  it('status lookup failure for the whole ladder: one timeout result and no extra attempts', async () => {
    nodeAnswer = () => 'throw';

    const res = await runLiquidity(withdrawCall(2));

    expectFullLadderAtCap(res);
    expectEverySignatureFresh();
    expect(decisions.every((d) => d.status === 'throw')).toBe(true);
    expect(signatures).toHaveLength(4); // a lookup failure never costs an extra attempt
  });

  it('the original confirms while a bump is in flight: the run reports the success, not rbf_resubmit_failed', async () => {
    failBroadcast = (attempt) => attempt === 2; // the replacement is rejected: nonce already used
    nodeAnswer = (txId, wall) => (attemptOf(txId) === 1 && wall - T0 > 120_000 ? 'success' : 'pending');

    const res = await runLiquidity(withdrawCall(4));

    expect({ ok: res.ok, status: res.status, bumps: res.bumps, txId: res.txId }).toEqual({
      ok: true,
      status: 'success',
      bumps: 1,
      txId: txIds().original,
    });
    expect(signatures).toHaveLength(2);
    expect(broadcasts).toHaveLength(1); // only the original reached the node
    expectEverySignatureFresh();
    expect(terminalDecisions()).toHaveLength(1);
    // the fee reported for the run is the bumped one even though that broadcast
    // never landed, so the accounting overstates what this run paid
    expect(res.fee).toBe(BigInt(75_000));
  });

  it('a dropped original never becomes a terminal outcome when its replacement confirms', async () => {
    nodeAnswer = (txId, wall) => {
      if (attemptOf(txId) === 1) return 'dropped_replace_by_fee';
      return wall - T0 > 120_000 ? 'success' : 'pending';
    };

    const res = await runLiquidity(withdrawCall(4));

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(txIds().replacement(2));
    expectEverySignatureFresh();
    expect(terminalDecisions()).toHaveLength(1);
  });

  it('cap exhaustion: the ladder stops at MAX_TX_FEE_USTX and signs nothing above it', async () => {
    const res = await runLiquidity(withdrawCall(4), BigInt(120_000));

    expect({ ok: res.ok, status: res.status, bumps: res.bumps, fee: res.fee }).toEqual({
      ok: false,
      status: 'timeout_max_fee',
      bumps: 1,
      fee: BigInt(CONFIG.MAX_TX_FEE_USTX),
    });
    expect(signatures.map((s) => s.fee)).toEqual([BigInt(120_000), BigInt(150_000)]);
    expect(broadcasts).toHaveLength(2);
    for (const s of signatures) expect(s.fee <= BigInt(CONFIG.MAX_TX_FEE_USTX)).toBe(true);
    expectEverySignatureFresh();
    expect(terminalDecisions()).toHaveLength(0);
  });
});
