import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import {
  LiquidityCall,
  broadcastLiquidity,
  buildAddLiquidityCall,
  buildWithdrawLiquidityCall,
  poolRef,
} from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { ContractCall, signAndBroadcast, submitWithConfirmation } from '../src/wallet';
import {
  SimSignature,
  SimulatedChain,
  TX_ENVELOPE_BYTES,
  cvBytes,
  deadlineSlot,
  deadlineValue,
  pcBytes,
} from './helpers/simulatedChain';

// ---------------------------------------------------------------------------
// A simulated chain, mocked signing and mocked broadcast.
//
// makeContractCall (v6 and v7) and broadcastTransaction are the only things
// replaced: the kit builds the calls, computes the deadlines, runs the RBF
// ladder and reads the tx status itself. The chain behind the mocks keeps its
// own clock (chainTime = wallTime + skew), a mempool and a miner that orders
// by fee rate, and it applies the router's deadline rule when a transaction
// lands. No network, no key, no broadcast.
// ---------------------------------------------------------------------------

let chain: SimulatedChain;
// How many of the next tx-status lookups fail (the node is unreachable).
let statusLookupFailures = 0;

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Record<string, unknown>) => {
      const sig = chain.recordSignature({
        nonce: Number(opts.nonce),
        fee: BigInt(opts.fee),
        functionArgs: opts.functionArgs as never,
        postConditions: (opts.postConditions ?? []) as never,
        postConditionMode: opts.postConditionMode,
      });
      return { __sim: sig };
    },
    broadcastTransaction: async (opts: { transaction: { __sim: SimSignature } }) => {
      chain.broadcast(opts.transaction.__sim);
      return { txid: opts.transaction.__sim.txId.replace(/^0x/, '') };
    },
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>(
    '@stacks/transactions',
  );
  return {
    ...actual,
    makeContractCall: async (opts: Record<string, unknown>) => {
      const sig = chain.recordSignature({
        nonce: Number(opts.nonce),
        fee: BigInt(opts.fee),
        functionArgs: opts.functionArgs as never,
        postConditions: (opts.postConditions ?? []) as never,
        postConditionMode: opts.postConditionMode,
      });
      return { __sim: sig };
    },
    broadcastTransaction: async (tx: { __sim: SimSignature }) => {
      chain.broadcast(tx.__sim);
      return { txid: tx.__sim.txId.replace(/^0x/, '') };
    },
  };
});

// The tx-status endpoint. It moves the wall clock forward by one poll step,
// lets the chain mine the blocks that elapsed, and then answers with the
// status of the tx. It never touches the network.
vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const match = /0x([0-9a-fA-F]{64})/.exec(url);
      const txId = match ? `0x${match[1]}` : '';
      const next = Date.now() + chain.pollStepMs;
      vi.setSystemTime(next);
      chain.advanceTo(next);
      const status = chain.statusOf(txId);
      chain.lookups.push({ txId, atMs: Date.now(), chainSec: chain.chainSec(Date.now()) });
      if (statusLookupFailures > 0) {
        statusLookupFailures -= 1;
        throw new Error('tx status unavailable');
      }
      return { tx_status: status };
    },
  };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 7;
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);

const TTL = 120;
const BASE_FEE = BigInt(50_000); // 0.05 STX, the fee used in the kit's own report
const LADDER = [BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(168_750)];

const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const prepareDeadline = (): number =>
  Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const addCall = (): LiquidityCall =>
  buildAddLiquidityCall(
    pool(),
    [
      {
        binId: 500,
        offset: 0,
        xAmount: BigInt(1_000_000),
        yAmount: BigInt(2_000_000),
        minDlp: BigInt(1_000),
        maxXFee: BigInt(10),
        maxYFee: BigInt(20),
      },
    ],
    SIGNER,
    {
      activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
      deadline: prepareDeadline(),
    },
  );

const swapCall = (): ContractCall =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1_000_000),
      minReceived: BigInt(900_000),
      xForY: true,
      maxSteps: 10,
      deadline: prepareDeadline(),
    },
    SIGNER,
  );

// A withdrawal of `bins` bins: one bin is a small withdrawal, forty bins is a
// large one (a full curve position, the shape the bot actually deploys).
const withdrawCall = (bins: number): LiquidityCall =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 481 + i,
      amount: BigInt(1_000_000),
      minX: BigInt(900_000),
      minY: BigInt(900_000),
    })),
    SIGNER,
    { deadline: prepareDeadline() },
  );

const submitLiquidity = (call: LiquidityCall) => (fee: bigint) =>
  broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });

const submitSwap = (call: ContractCall) => (fee: bigint) =>
  signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee });

const callBytes = (call: { functionArgs: unknown[]; postConditions: unknown[] }): number =>
  call.functionArgs.reduce((sum, a) => sum + cvBytes(a as never), 0) +
  call.postConditions.reduce((sum, pc) => sum + pcBytes(pc as never), 0) +
  TX_ENVELOPE_BYTES;

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

// The core claim of PR #14: every signature carries a deadline that is the
// signature time plus the configured TTL. On the pre-fix code the deadline
// was frozen at prepare time, so every replacement carried an expired one.
const expectFreshDeadlines = (ttl: number): void => {
  expect(chain.signatures.length).toBeGreaterThan(0);
  for (const sig of chain.signatures) {
    expect(sig.deadlineSec).toBe(Math.floor(sig.signedAtMs / 1000) + ttl);
  }
};

// The deadline must still be in the future on the chain's clock when the
// transaction is signed, or the router rejects it (ERR_DEADLINE_PASSED).
const expectLiveAtSigning = (): void => {
  for (const sig of chain.signatures) {
    expect(sig.deadlineSec as number).toBeGreaterThan(chain.chainSec(sig.signedAtMs));
  }
};

// Nonce, amounts, slippage bounds and post-conditions must be identical
// across the original and every replacement. Only the deadline slot moves.
const expectStableExceptDeadline = (): void => {
  const first = chain.signatures[0];
  const slot = deadlineSlot(first.functionArgs);
  expect(slot).toBeGreaterThanOrEqual(0);
  for (const sig of chain.signatures) {
    expect(sig.nonce).toBe(first.nonce);
    expect(sig.postConditions).toEqual(first.postConditions);
    expect(sig.postConditionMode).toEqual(first.postConditionMode);
    expect(deadlineSlot(sig.functionArgs)).toBe(slot);
    const strip = (args: unknown[]) => args.map((a, i) => (i === slot ? null : a));
    expect(strip(sig.functionArgs)).toEqual(strip(first.functionArgs));
  }
};

// The fee never goes above the cap and follows the configured ladder.
const expectFeeLadder = (expected: bigint[]): void => {
  expect(chain.signatures.map((s) => s.fee)).toEqual(expected);
  for (const sig of chain.signatures) {
    expect(Number(sig.fee)).toBeLessThanOrEqual(CONFIG.MAX_TX_FEE_USTX);
  }
};

// One nonce can only ever produce one terminal outcome, and the kit reports
// exactly one result per run.
const expectSingleTerminalOutcome = (): void => {
  const terminal = [...chain.status.entries()].filter(
    ([, s]) => s === 'success' || s === 'abort_by_response',
  );
  const nonces = terminal.map(
    ([txId]) => chain.signatures.find((s) => s.txId === txId)?.nonce,
  );
  expect(new Set(nonces).size).toBe(nonces.length);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  statusLookupFailures = 0;
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: TTL,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 3_000_000,
  });
  // Nothing is mined unless a test says so: every attempt stays pending so
  // the whole ladder runs.
  chain = new SimulatedChain({ admit: () => false });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

// ---------------------------------------------------------------------------
// The four router calls the kit makes
// ---------------------------------------------------------------------------

describe('PR #14: the fee-bump ladder re-stamps the router deadline', () => {
  it('add-liquidity: the original and all three bumps sign a live deadline', async () => {
    const res = await submitWithConfirmation(
      submitLiquidity(addCall()),
      BASE_FEE,
      'test add',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(chain.signatures).toHaveLength(4);
    expectFreshDeadlines(TTL);
    expectLiveAtSigning();
    expectStableExceptDeadline();
    expectFeeLadder(LADDER);
    expectSingleTerminalOutcome();
  });

  it('swap: the original and all three bumps sign a live deadline', async () => {
    const res = await submitWithConfirmation(submitSwap(swapCall()), BASE_FEE, 'test swap');

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(chain.signatures).toHaveLength(4);
    expectFreshDeadlines(TTL);
    expectLiveAtSigning();
    expectStableExceptDeadline();
    expectFeeLadder(LADDER);
    expectSingleTerminalOutcome();
  });

  it('a small withdrawal signs a live deadline on every attempt', async () => {
    const res = await submitWithConfirmation(
      submitLiquidity(withdrawCall(1)),
      BASE_FEE,
      'test small withdraw',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(chain.signatures).toHaveLength(4);
    expectFreshDeadlines(TTL);
    expectLiveAtSigning();
    expectStableExceptDeadline();
    expectFeeLadder(LADDER);
    expectSingleTerminalOutcome();
  });

  it('a large withdrawal signs a live deadline on every attempt', async () => {
    const res = await submitWithConfirmation(
      submitLiquidity(withdrawCall(40)),
      BASE_FEE,
      'test large withdraw',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(chain.signatures).toHaveLength(4);
    expectFreshDeadlines(TTL);
    expectLiveAtSigning();
    expectStableExceptDeadline();
    expectFeeLadder(LADDER);
    expectSingleTerminalOutcome();
  });

  it('the deadline is the only thing that changes between the original and the bumps', async () => {
    // One pass over the four router calls: the economic content of the call
    // (amounts, slippage bounds, post-conditions, nonce) is identical on every
    // signature; only the trailing (optional uint) deadline moves.
    const calls: { call: LiquidityCall | ContractCall; swap: boolean }[] = [
      { call: addCall(), swap: false },
      { call: swapCall(), swap: true },
      { call: withdrawCall(1), swap: false },
      { call: withdrawCall(40), swap: false },
    ];
    for (const { call, swap } of calls) {
      chain = new SimulatedChain({ admit: () => false });
      const submit = swap
        ? submitSwap(call as ContractCall)
        : submitLiquidity(call as LiquidityCall);
      await submitWithConfirmation(submit, BASE_FEE, 'test invariants');

      expect(chain.signatures).toHaveLength(4);
      expectFreshDeadlines(TTL);
      expectStableExceptDeadline();
      // The deadline slot is the last argument in all four builders.
      const slot = deadlineSlot(chain.signatures[0].functionArgs);
      expect(slot).toBe(chain.signatures[0].functionArgs.length - 1);
      // No deadline is older than the one prepared at call time.
      const prepared = deadlineValue(call.functionArgs) as number;
      for (const sig of chain.signatures) {
        expect(sig.deadlineSec as number).toBeGreaterThanOrEqual(prepared);
      }
    }
    expectSingleTerminalOutcome();
  });
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe('PR #14: fee-bump edge cases', () => {
  it('the original confirming while a bump is in flight yields one terminal outcome', async () => {
    // Lookup 1 sees the original pending (window 1); lookup 2 (window 2, with
    // the first bump already in flight) sees it mined.
    chain.onLookup = ({ txId, index }) => {
      if (index === 2) chain.force(txId, 'success');
    };

    const res = await submitWithConfirmation(
      submitLiquidity(addCall()),
      BASE_FEE,
      'test race',
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.bumps).toBe(1);
    // The result points at the transaction that actually landed...
    expect(res.txId).toBe(chain.signatures[0].txId);
    // ...while the replacement that was in flight never landed: the mined
    // transaction spent the nonce, so it was dropped from the mempool.
    expect(chain.status.get(chain.signatures[1].txId)).not.toBe('success');
    expect(chain.status.get(chain.signatures[1].txId)).not.toBe('abort_by_response');
    expectFreshDeadlines(TTL);
    expectStableExceptDeadline();
    expectSingleTerminalOutcome();

    // The reported fee is the last fee SIGNED, not the fee PAID: the mined
    // transaction paid 0.05 STX, the kit reports 0.075 STX.
    const mined = chain.signatures.find((s) => s.txId === res.txId);
    expect(mined?.fee).toBe(BASE_FEE);
    expect(res.fee).toBe(LADDER[1]);
  });

  it('a failing tx-status lookup is read as "still pending"', async () => {
    // The first lookup fails; the node answers again after that.
    statusLookupFailures = 1;

    const res = await submitWithConfirmation(
      submitSwap(swapCall()),
      BASE_FEE,
      'test lookup fail',
    );

    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(chain.signatures).toHaveLength(4);
    expectFreshDeadlines(TTL);
    expectStableExceptDeadline();
    expectSingleTerminalOutcome();
  });

  it('a status outage over the whole window reports a mined tx as a failure', async () => {
    // The transaction is mined on chain, but the status endpoint is down for
    // the entire confirmation window, so the kit never sees it.
    chain = new SimulatedChain({ admit: () => true });
    statusLookupFailures = 1000;

    const res = await submitWithConfirmation(
      submitLiquidity(addCall()),
      BASE_FEE,
      'test outage',
    );

    // The chain mined it...
    expect(chain.status.get(chain.signatures[0].txId)).toBe('success');
    // ...but the kit reports a failure and gives up after one attempt.
    expect(res.ok).toBe(false);
    expect(res.status).toBe('rbf_resubmit_failed');
    expect(res.bumps).toBe(1);
    // The replacement could not even be broadcast: the nonce was already spent.
    expect(chain.signatures).toHaveLength(2);
    expectFreshDeadlines(TTL);
    expectSingleTerminalOutcome();
  });

  it('a chain clock ahead of the wall clock by more than the TTL kills every signature', async () => {
    // The router judges the deadline against stacks-block-time, the kit stamps
    // it from the wall clock. 180s of skew with a 120s TTL leaves a window of
    // -60s: the deadline is already expired when the transaction is signed.
    chain = new SimulatedChain({ skewMs: 180_000, admit: (sig) => sig.index === 3 });

    const res = await submitWithConfirmation(
      submitLiquidity(addCall()),
      BASE_FEE,
      'test skew',
    );

    // The arithmetic of the fix is right...
    expect(chain.signatures).toHaveLength(4);
    expectFreshDeadlines(TTL);
    // ...and still every transaction is born expired: the deadline is already
    // in the past on the chain's clock when it is signed.
    for (const sig of chain.signatures) {
      expect(sig.deadlineSec as number).toBeLessThan(chain.chainSec(sig.signedAtMs));
    }
    expect(res.ok).toBe(false);
    expect(res.status).toBe('abort_by_response');
    expect(res.bumps).toBe(3);
    expect(chain.status.get(chain.signatures[3].txId)).toBe('abort_by_response');
    expectSingleTerminalOutcome();
  });

  it('a chain clock behind the wall clock only widens the window', async () => {
    chain = new SimulatedChain({ skewMs: -60_000, admit: () => false });

    const res = await submitWithConfirmation(
      submitLiquidity(addCall()),
      BASE_FEE,
      'test skew back',
    );

    expect(res.status).toBe('timeout');
    expect(chain.signatures).toHaveLength(4);
    expectFreshDeadlines(TTL);
    // The chain clock is behind the host clock, so every deadline is even
    // further in the future for the router.
    expectLiveAtSigning();
    expectSingleTerminalOutcome();
  });

  it('fee-cap exhaustion never signs above the cap and stops the ladder', async () => {
    // The base fee already sits at the cap: no replacement can ever be more
    // expensive, so the kit must not try to bump.
    Object.assign(CONFIG, { MAX_TX_FEE_USTX: 150_000 });
    chain = new SimulatedChain({ admit: () => false });
    const capped = await submitWithConfirmation(
      submitLiquidity(addCall()),
      BigInt(150_000),
      'test cap at start',
    );
    expect(capped.status).toBe('timeout_max_fee');
    expect(capped.bumps).toBe(0);
    expect(chain.signatures).toHaveLength(1);

    // The ladder reaches the cap exactly on the third bump and is clamped.
    chain = new SimulatedChain({ admit: () => false });
    const res = await submitWithConfirmation(
      submitLiquidity(addCall()),
      BASE_FEE,
      'test cap reached',
    );
    expect(chain.signatures).toHaveLength(4);
    expectFeeLadder([BigInt(50_000), BigInt(75_000), BigInt(112_500), BigInt(150_000)]);
    for (const sig of chain.signatures) {
      expect(Number(sig.fee)).toBeLessThanOrEqual(150_000);
    }
    expect(res.status).toBe('timeout');
    expectFreshDeadlines(TTL);
    expectStableExceptDeadline();
    expectSingleTerminalOutcome();
  });

  it('the last attempt expires exactly when the kit stops watching it', async () => {
    const res = await submitWithConfirmation(
      submitLiquidity(withdrawCall(40)),
      BASE_FEE,
      'test slack',
    );

    expect(res.bumps).toBe(3);
    const last = chain.signatures[chain.signatures.length - 1];
    // The kit gives up TX_CONFIRMATION_TIMEOUT_MS after the last signature...
    const giveUpWallSec = Math.floor(
      (last.signedAtMs + CONFIG.TX_CONFIRMATION_TIMEOUT_MS) / 1000,
    );
    // ...and the deadline of that last attempt expires at the very same
    // instant: there is no margin at all between giving up and the router
    // rejecting the transaction.
    expect(last.deadlineSec).toBe(giveUpWallSec);
    expect(last.deadlineSec).toBe(
      Math.floor(last.signedAtMs / 1000) + CONFIG.TX_DEADLINE_SECONDS,
    );
    expectFreshDeadlines(TTL);
    expectSingleTerminalOutcome();
  });
});

// ---------------------------------------------------------------------------
// The large withdrawal: does the problem come back after the fix?
// ---------------------------------------------------------------------------

describe('PR #14: why a large withdrawal still fails', () => {
  // A "standard" contract call in this market. The kit's fee estimator reads
  // the mempool's contract-call fee averages, i.e. the fee an ordinary call
  // pays; that fee is the rate every other transaction competes with.
  const standardBytes = (): number => callBytes(withdrawCall(1));
  const marketRate = (): number => Number(BASE_FEE) / standardBytes();

  it('a large withdrawal never wins a block, and a size-proportional fee fixes it', async () => {
    const large = withdrawCall(40);
    const largeBytes = callBytes(large);
    const rate = marketRate();

    // (a) The kit's own ladder: the transaction stays pending all the way.
    chain = new SimulatedChain({ admit: (sig) => SimulatedChain.feeRate(sig) >= rate });
    const res = await submitWithConfirmation(submitLiquidity(large), BASE_FEE, 'test large');

    expect(res.ok).toBe(false);
    expect(res.status).toBe('timeout');
    expect(chain.signatures).toHaveLength(4);
    expectFreshDeadlines(TTL);
    expectStableExceptDeadline();
    // The deadline is not the problem: every signature carried a live one.
    expectLiveAtSigning();

    // The fee is the problem. To reach the market rate a transaction needs a
    // fee proportional to its size; the ladder multiplies by 1.5 three times
    // and stops.
    const needed = BigInt(Math.ceil(rate * largeBytes));
    const topOfLadder = chain.signatures[chain.signatures.length - 1].fee;
    expect(topOfLadder).toBe(LADDER[3]);
    expect(needed).toBeGreaterThan(topOfLadder);
    expect(Number(topOfLadder) / Number(needed)).toBeLessThan(0.5);
    // The payload of a large withdrawal is an order of magnitude bigger than
    // a small one: one NFT post-condition and one tuple per bin.
    const smallBytes = callBytes(withdrawCall(1));
    expect(largeBytes).toBeGreaterThan(smallBytes * 10);
    expectSingleTerminalOutcome();

    // (b) Control: the same call, unchanged, with a fee that covers its size
    // lands on the first attempt.
    chain = new SimulatedChain({ admit: (sig) => SimulatedChain.feeRate(sig) >= rate });
    const paid = await submitWithConfirmation(
      submitLiquidity(large),
      needed,
      'test large paid',
    );
    expect(paid.ok).toBe(true);
    expect(paid.status).toBe('success');
    expect(paid.bumps).toBe(0);
    expect(chain.signatures).toHaveLength(1);
    expectFreshDeadlines(TTL);
    expectSingleTerminalOutcome();

    // (c) Control: a small withdrawal at the same base fee lands at once.
    chain = new SimulatedChain({ admit: (sig) => SimulatedChain.feeRate(sig) >= rate });
    const small = await submitWithConfirmation(
      submitLiquidity(withdrawCall(1)),
      BASE_FEE,
      'test small paid',
    );
    expect(small.ok).toBe(true);
    expect(small.bumps).toBe(0);
    expect(chain.signatures).toHaveLength(1);
    expectFreshDeadlines(TTL);
    expectSingleTerminalOutcome();
  });
});