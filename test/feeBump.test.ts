import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, prepareAddLiquidity, prepareWithdrawLiquidity } from '../src/liquidity';
import { withdrawLiquidity } from '../src/primitives';
import { prepareSwap } from '../src/swap';
import { SubmitResult, signAndBroadcast, submitWithConfirmation } from '../src/wallet';
import { SignedTx, chain, deadlineError, deadlineOf, mineAtFeeRate, mineHeadAt, mineSignature } from './helpers/simChain';
import { logLines } from './helpers/simLogger';

// Fee-bump verification for PR #14 (fresh router deadline on every sign).
//
// Everything from the BFF snapshot to the signed transaction is the kit's real
// code (prepare*, build*Call, broadcastLiquidity / signAndBroadcast and the
// submitWithConfirmation loop). Only these are replaced:
//   - makeContractCall / broadcastTransaction (v6 and v7) -> test/helpers/simChain.ts
//   - fetchJson (tx-status lookups)                        -> test/helpers/simChain.ts
//   - the three BFF reads used by prepare*                  -> fixtures below
//   - Date and setTimeout                                   -> vitest fake timers
// No network and no keys: global fetch throws, and nothing is really signed.
//
// Each scenario checks, for every signature (original + bumps):
//   deadline == floor(sign time) + TX_DEADLINE_SECONDS, and that nonce, amounts,
//   slippage bounds, fee caps and post-conditions never change, the fee ladder
//   never passes MAX_TX_FEE_USTX, and the kit reports exactly one outcome that
//   matches the chain, then goes quiet.

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  const sim = await import('./helpers/simChain');
  return {
    ...actual,
    makeContractCall: async ({ senderKey: _key, ...opts }: Record<string, unknown>) => {
      const unsigned = await actual.makeUnsignedContractCall({ ...opts, publicKey: sim.SIZING_PUBLIC_KEY } as never);
      return sim.chain.sign('v7', opts, unsigned.serializeBytes().length);
    },
    broadcastTransaction: async (opts: { transaction: unknown }) =>
      sim.chain.broadcast(opts.transaction as SignedTx),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  const sim = await import('./helpers/simChain');
  return {
    ...actual,
    makeContractCall: async ({ senderKey: _key, ...opts }: Record<string, unknown>) => {
      const unsigned = await actual.makeUnsignedContractCall({ ...opts, publicKey: sim.SIZING_PUBLIC_KEY } as never);
      return sim.chain.sign('v6', opts, unsigned.serialize().length);
    },
    broadcastTransaction: async (tx: unknown) => sim.chain.broadcast(tx as SignedTx),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  const sim = await import('./helpers/simChain');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      const m = /\/extended\/v1\/tx\/(0x[0-9a-fA-F]{64})$/.exec(url);
      if (m) return sim.chain.lookup(m[1]);
      sim.chain.unexpectedCalls.push(url);
      throw new Error(`unexpected network call ${url}`);
    },
  };
});

vi.mock('../src/logger', async () => (await import('./helpers/simLogger')).loggerMock);

const POOL_ID = 'dlmm_1';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 7;
const ACTIVE = 500;
// 31 bins: the widest curve the kit deploys (2 x CURVE_MAX_HALF_WIDTH_BINS + 1).
const BIN_IDS = Array.from({ length: 31 }, (_, i) => ACTIVE - 15 + i);

vi.mock('../src/bitflow', async () => {
  const actual = await vi.importActual<typeof import('../src/bitflow')>('../src/bitflow');
  const { CONFIG: cfg } = await import('../src/config');
  const pool = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
  const ids = Array.from({ length: 31 }, (_, i) => 485 + i);
  // sBTC (8 dp) at ~95,000 USDCx (6 dp): 950 raw y per raw x, 10 bps bin step.
  const bins = ids.map((id) => ({
    bin_id: id,
    price: String(Math.round(950 * 1.001 ** (id - 500) * 1e8)),
    reserve_x: id > 500 ? '20000000' : id === 500 ? '10000000' : '0',
    reserve_y: id < 500 ? '19000000000' : id === 500 ? '9500000000' : '0',
    liquidity: '38000000000000',
  }));
  return {
    ...actual,
    fetchQuotesPool: async () => ({
      pool_id: 'dlmm_1',
      token_x: cfg.BASE_TOKEN_CONTRACT,
      token_y: cfg.QUOTE_TOKEN_CONTRACT,
      bin_step: 10,
      active_bin: 500,
      pool_status: true,
      active: true,
      quotable: true,
      x_protocol_fee: 4,
      x_provider_fee: 6,
      x_variable_fee: 0,
      y_protocol_fee: 4,
      y_provider_fee: 6,
      y_variable_fee: 0,
      pool_token: pool,
      core_address: 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-core-v-1-1',
    }),
    fetchPoolBins: async () => ({ success: true, pool_id: 'dlmm_1', bins }),
    // The signer holds half of every bin's shares.
    fetchUserBins: async () => ids.map((id) => ({ bin_id: id, userShares: '19000000000000' })),
  };
});

const T0 = Date.UTC(2026, 11, 1, 20, 0, 0, 250);
const PREFLIGHT_MS = 3_000; // prepare -> preflight (nonce, fee, balance reads) -> first sign
const POLL_MS = 5_000;
const WINDOW_MS = 120_000;
const TTL_S = 120;
const BASE_FEE = BigInt(50_000);
const CAP = 150_000;
// 0.05 -> 0.075 -> 0.1125 -> 0.15 STX, the ladder in the PR #14 report.
const LADDER = [50_000, 75_000, 112_500, 150_000].map(BigInt);

type Kind = 'add' | 'swap' | 'swap-quote' | 'withdraw-small' | 'withdraw-large';

// The four operations the bounty names; every edge case below runs on each.
const KINDS: [string, Kind][] = [
  ['add-liquidity', 'add'],
  ['swap', 'swap'],
  ['small withdrawal', 'withdraw-small'],
  ['large withdrawal', 'withdraw-large'],
];

interface Prepared {
  call: { contract: string; functionName: string; functionArgs: unknown[]; postConditions: unknown[]; postConditionMode: unknown };
  submit: (fee: bigint) => Promise<string>;
}

const ctx = (fee: bigint) => ({ address: SIGNER, nonce: NONCE, fee });

const prepare = async (kind: Kind): Promise<Prepared> => {
  if (kind === 'swap' || kind === 'swap-quote') {
    const p =
      kind === 'swap'
        ? await prepareSwap({ poolId: POOL_ID, signer: SIGNER, sell: 'base', amountIn: BigInt(100_000) })
        : await prepareSwap({ poolId: POOL_ID, signer: SIGNER, sell: 'quote', amountIn: BigInt(95_000_000) });
    return { call: p.call, submit: (fee) => signAndBroadcast(p.call, ctx(fee)) };
  }
  const p =
    kind === 'add'
      ? await prepareAddLiquidity({
          poolId: POOL_ID,
          signer: SIGNER,
          binId: ACTIVE,
          xAmount: BigInt(500_000),
          yAmount: BigInt(475_000_000),
        })
      : kind === 'withdraw-small'
        ? await prepareWithdrawLiquidity({ poolId: POOL_ID, signer: SIGNER, binIds: [503], percentage: 25 })
        : await prepareWithdrawLiquidity({ poolId: POOL_ID, signer: SIGNER, percentage: 100 });
  return { call: p.call, submit: (fee) => broadcastLiquidity(p.call, ctx(fee)) };
};

// Drives prepare -> preflight -> submitWithConfirmation on the simulated clock,
// then keeps the clock running for 15 more minutes to prove the loop is over:
// no signature, broadcast or status lookup happens after the outcome.
const drive = async (kind: Kind, baseFee = BASE_FEE): Promise<{ res: SubmitResult; call: Prepared['call'] }> => {
  const { call, submit } = await prepare(kind);
  vi.setSystemTime(Date.now() + PREFLIGHT_MS);
  let outcomes = 0;
  const pending = submitWithConfirmation(submit, baseFee, `test ${kind} nonce=${NONCE}`).then((r) => {
    outcomes += 1;
    return r;
  });
  await vi.runAllTimersAsync();
  const res = await pending;
  const seen = { sigs: chain.signatures.length, lookups: chain.lookups, rejected: chain.rejectedBroadcasts.length };
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(outcomes).toBe(1);
  expect({ sigs: chain.signatures.length, lookups: chain.lookups, rejected: chain.rejectedBroadcasts.length }).toEqual(seen);
  chain.settle(Date.now());
  return { res, call };
};

const lib = (s: SignedTx) => (s.lib === 'v6' ? v6.cvToValue : v7.cvToValue) as (cv: never, strict?: boolean) => unknown;

// The economic terms of each call, decoded by name.
const terms = (s: SignedTx): Record<string, unknown> => {
  const val = (i: number) => lib(s)(s.functionArgs[i] as never, true);
  if (s.functionName.startsWith('swap-')) {
    return { amountIn: val(3), minReceived: val(4), maxSteps: val(5) };
  }
  if (s.functionName === 'add-relative-liquidity-same-multi') {
    return { positions: val(0), activeBinTolerance: val(4) }; // amounts, min-dlp, max-x/y-liquidity-fee
  }
  return { positions: val(0), minXTotal: val(3), minYTotal: val(4) }; // amounts, min-x/min-y
};

// deadline - floor(sign time) for each signature [original, bump 1, bump 2, bump 3].
const stampMargins = (): number[] =>
  chain.signatures.map((s) => (deadlineOf(s.functionArgs) as number) - Math.floor(s.atMs / 1000));

const expectFreshDeadlines = (ttl = CONFIG.TX_DEADLINE_SECONDS): void => {
  expect
    .soft(stampMargins(), 'deadline minus sign time (s) per signature; the fix requires the configured TTL on every one')
    .toEqual(chain.signatures.map(() => ttl));
};

const expectTermsUnchanged = (call: Prepared['call'], expectedSigs: number): void => {
  expect(chain.signatures).toHaveLength(expectedSigs);
  const first = chain.signatures[0];
  for (const s of chain.signatures) {
    expect(s.nonce).toBe(BigInt(NONCE));
    expect(s.contract).toBe(call.contract);
    expect(s.functionName).toBe(call.functionName);
    expect(terms(s)).toEqual(terms(first));
    // Every argument but the trailing deadline is the prepared one.
    expect(s.functionArgs.slice(0, -1)).toEqual(call.functionArgs.slice(0, -1));
    expect(s.postConditions).toEqual(call.postConditions);
    expect(s.postConditionMode).toEqual(call.postConditionMode);
  }
  expect(CONFIG.MAX_TX_FEE_USTX).toBe(CAP);
  for (const s of chain.signatures) expect(s.fee <= BigInt(CAP)).toBe(true);
};

// One outcome, and it is what the chain did.
const expectSingleOutcome = (res: SubmitResult): void => {
  const settled = [...chain.txs.values()].filter((r) => r.status === 'success' || r.status.startsWith('abort'));
  expect(settled.length).toBeLessThanOrEqual(1);
  if (res.status === 'success' || res.status.startsWith('abort')) {
    expect(res.txId).toBe(chain.mined?.tx.txid);
    expect(res.status).toBe(chain.mined?.status);
  }
  expect(res.ok).toBe(res.status === 'success');
  expect(logLines().filter((l) => l.includes('replace-by-fee attempt'))).toHaveLength(res.bumps);
};

const saved = { ...CONFIG };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(T0);
  vi.stubGlobal('fetch', () => {
    throw new Error('network disabled in fee-bump tests');
  });
  chain.reset();
  logLines().length = 0;
  Object.assign(CONFIG, {
    SIGNER_KEY: 'not-a-key: signing is simulated',
    POOL_ID,
    TX_DEADLINE_SECONDS: TTL_S,
    TX_CONFIRMATION_TIMEOUT_MS: WINDOW_MS,
    TX_POLL_INTERVAL_MS: POLL_MS,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: CAP,
    ENABLE_WITHDRAW_LIQUIDITY: true,
    LIQUIDITY_POST_CONDITION_MODE: 'deny',
  });
});

afterEach(() => {
  expect(chain.unexpectedCalls).toEqual([]);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

// Serialized size of each call, measured from an unsigned copy built by the real
// library (see SIZING_PUBLIC_KEY in test/helpers/simChain.ts). Re-stamping the
// deadline never changes it: the deadline is a fixed-width uint.
const WIRE_BYTES: Record<Kind, number> = {
  add: 901,
  swap: 558,
  'swap-quote': 558,
  'withdraw-small': 848,
  'withdraw-large': 10_791,
};

describe('original + 3 fee bumps, last bump mined inside its own window', () => {
  // Nothing confirms for three windows; bump 3 is mined 30 s after it is signed.
  // On the fix its deadline is 90 s away and it succeeds. On ea8e689 every
  // signature reuses the prepare-time deadline, which passed before bump 1.
  it.each<[string, Kind]>([
    ['add-liquidity', 'add'],
    ['swap (sBTC -> USDCx, swap-x-for-y)', 'swap'],
    ['swap (USDCx -> sBTC, swap-y-for-x)', 'swap-quote'],
    ['small withdrawal (1 bin, 25%)', 'withdraw-small'],
    ['large withdrawal (31 bins, 100%)', 'withdraw-large'],
  ])('%s', async (_label, kind) => {
    chain.rules.push(mineSignature(3, 30_000));
    const { res, call } = await drive(kind);

    expectFreshDeadlines();
    expect.soft(chain.mined?.result, 'on-chain result of bump 3').toBe('(ok true)');
    expect.soft(res).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: LADDER[3] });
    expect(chain.signatures.map((s) => s.fee)).toEqual(LADDER);
    expect(chain.signatures.map((s) => s.bytes), 'wire size (B) per signature').toEqual(Array(4).fill(WIRE_BYTES[kind]));
    expect(chain.signatures.map((s) => s.atMs - chain.signatures[0].atMs)).toEqual([0, 1, 2, 3].map((k) => k * WINDOW_MS));
    expectTermsUnchanged(call, 4);
    expectSingleOutcome(res);
    if (kind === 'withdraw-large') expect((terms(chain.signatures[0]).positions as unknown[]).length).toBe(31);
  });

  it('uses the configured TTL, not a constant (TTL 300 s, 90 s confirmation window, swap)', async () => {
    Object.assign(CONFIG, { TX_DEADLINE_SECONDS: 300, TX_CONFIRMATION_TIMEOUT_MS: 90_000 });
    chain.rules.push(mineSignature(3, 30_000));
    const { res, call } = await drive('swap');

    expectFreshDeadlines(300);
    expect.soft(res).toMatchObject({ ok: true, status: 'success', bumps: 3 });
    expectTermsUnchanged(call, 4);
    expectSingleOutcome(res);
  });
});

describe('original confirms while a bump is in flight', () => {
  it.each(KINDS)('%s: original mined inside its window but indexed late: bump 1 is rejected (BadNonce) and the original is reported once', async (_label, kind) => {
    // Block at sign+118 s (deadline sign+120 s), visible to the status API 5 s later.
    chain.rules.push(mineSignature(0, 118_000, { visibleAfterMs: 5_000 }));
    const { res, call } = await drive(kind);

    expectFreshDeadlines();
    expect(chain.rejectedBroadcasts).toEqual([{ index: 1, atMs: chain.signatures[1].atMs, reason: 'BadNonce' }]);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: chain.signatures[0].txid });
    // GAP: res.fee is bump 1's fee, which was never accepted; the mined original paid the base fee.
    expect(chain.mined?.tx.fee).toBe(LADDER[0]);
    expect(res.fee).toBe(LADDER[1]);
    expectTermsUnchanged(call, 2);
    expectSingleOutcome(res);
  });

  it.each(KINDS)('%s: bump 1 accepted, then the original is mined anyway: one outcome, and it aborts because TTL == confirmation window', async (_label, kind) => {
    // A miner that already had the original includes it 5 s after bump 1 went
    // out. The kit only bumps once the original's whole window has passed, so
    // with TX_DEADLINE_SECONDS == TX_CONFIRMATION_TIMEOUT_MS that original is
    // already past its deadline: it can only abort. See test-evidence/FINDINGS.md (gap 1).
    chain.rules.push(mineSignature(0, WINDOW_MS + 5_000, { force: true }));
    const { res, call } = await drive(kind);

    expectFreshDeadlines();
    expect(chain.signatures[1].txid).toBeDefined();
    expect(chain.mined?.tx.index).toBe(0);
    expect(chain.mined?.result).toBe(deadlineError(call.contract));
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 1, txId: chain.signatures[0].txid });
    expectTermsUnchanged(call, 2);
    expectSingleOutcome(res);
  });
});

describe('status lookup failure', () => {
  it.each(KINDS)('%s: lookups fail for the whole first window; bump 1 is fresh and its confirmation is seen once lookups recover', async (_label, kind) => {
    chain.lookupFails = (now) => now < T0 + PREFLIGHT_MS + WINDOW_MS;
    chain.rules.push(mineSignature(1, 20_000));
    const { res, call } = await drive(kind);

    expectFreshDeadlines();
    expect(chain.failedLookups).toBe(WINDOW_MS / POLL_MS);
    expect.soft(res).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: chain.signatures[1].txid });
    expectTermsUnchanged(call, 2);
    expectSingleOutcome(res);
  });

  it.each(KINDS)('%s: GAP: original confirms while lookups are down; bump 1 is rejected and the kit reports rbf_resubmit_failed for a confirmed tx', async (_label, kind) => {
    // Characterises current behaviour (see test-evidence/FINDINGS.md, gap 3): one outcome is
    // reported, but it says "failed" while the chain says success.
    chain.lookupFails = (now) => now >= T0 + PREFLIGHT_MS + 100_000 && now < T0 + PREFLIGHT_MS + 200_000;
    chain.rules.push(mineSignature(0, 110_000));
    const { res, call } = await drive(kind);

    expectFreshDeadlines();
    expect(chain.mined?.tx.index).toBe(0);
    expect(chain.mined?.status).toBe('success');
    expect(chain.rejectedBroadcasts.map((r) => r.reason)).toEqual(['BadNonce']);
    expect(res).toMatchObject({ ok: false, status: 'rbf_resubmit_failed', bumps: 1 });
    expectTermsUnchanged(call, 2);
    expectSingleOutcome(res);
  });
});

describe('clock skew between wall time and chain time', () => {
  it.each(KINDS)('%s: chain clock 45 s ahead of the local clock: bump 3 mined 60 s after signing still lands', async (_label, kind) => {
    chain.skewMs = 45_000;
    chain.rules.push(mineSignature(3, 60_000));
    const { res, call } = await drive(kind);

    expectFreshDeadlines();
    expect.soft(chain.mined?.result).toBe('(ok true)');
    expect.soft(res).toMatchObject({ ok: true, status: 'success', bumps: 3 });
    expectTermsUnchanged(call, 4);
    expectSingleOutcome(res);
  });

  it.each(KINDS)('%s: chain clock 60 s behind the local clock: bump 2 mined 100 s after signing lands', async (_label, kind) => {
    chain.skewMs = -60_000;
    chain.rules.push(mineSignature(2, 100_000));
    const { res, call } = await drive(kind);

    expectFreshDeadlines();
    expect.soft(chain.mined?.result).toBe('(ok true)');
    expect.soft(res).toMatchObject({ ok: true, status: 'success', bumps: 2 });
    expectTermsUnchanged(call, 3);
    expectSingleOutcome(res);
  });

  it.each(KINDS)('%s: GAP: local clock slower than chain time by more than the TTL: every signature is born expired, even on the fix', async (_label, kind) => {
    // The deadline is stamped from the local wall clock only (see test-evidence/FINDINGS.md, gap 2).
    chain.skewMs = 150_000;
    chain.rules.push(mineSignature(3, 10_000));
    const { res, call } = await drive(kind);

    expectFreshDeadlines();
    for (const s of chain.signatures) {
      expect(deadlineOf(s.functionArgs)).toBeLessThan(chain.chainTimeS(s.atMs));
    }
    expect(chain.mined?.result).toBe(deadlineError(call.contract)); // the router's ERR_DEADLINE_PASSED
    expect(res).toMatchObject({ ok: false, status: 'abort_by_response', bumps: 3 });
    expectTermsUnchanged(call, 4);
    expectSingleOutcome(res);
  });
});

describe('fee cap exhaustion', () => {
  it.each(KINDS)('%s: cap reached on bump 3 and nothing confirms: one timeout, no fifth signature; the left-over tx expires as the kit stops watching', async (_label, kind) => {
    // The market clears 1 s after the kit gives up and the last bump is mined.
    chain.rules.push(mineHeadAt(() => (chain.signatures[3] ? chain.signatures[3].atMs + WINDOW_MS + 1_000 : undefined)));
    const { res, call } = await drive(kind);

    expectFreshDeadlines();
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(CAP) });
    expect(chain.signatures.map((s) => s.fee)).toEqual(LADDER);
    expectTermsUnchanged(call, 4);
    expectSingleOutcome(res);
    // Gap 1 in test-evidence/FINDINGS.md: the last bump's deadline is the moment the kit stops
    // polling it, so if it is mined later it is mined as u5009 at the capped fee.
    const last = chain.signatures[3];
    const windowEndS = (last.atMs + WINDOW_MS) / 1000;
    expect((deadlineOf(last.functionArgs) as number) - windowEndS).toBeLessThanOrEqual(0);
    expect(chain.mined?.tx.index).toBe(3);
    expect(chain.mined?.result).toBe(deadlineError(call.contract));
  });

  it.each(KINDS)('%s: cap reached early (base 0.1 STX, cap 0.15 STX): 0.1 -> 0.15, then timeout_max_fee without a third signature', async (_label, kind) => {
    const { res, call } = await drive(kind, BigInt(100_000));

    expectFreshDeadlines();
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(CAP) });
    expect(chain.signatures.map((s) => s.fee)).toEqual([BigInt(100_000), BigInt(CAP)]);
    expectTermsUnchanged(call, 2);
    expectSingleOutcome(res);
  });

  it.each(KINDS)('%s: base fee above the cap: clamped to the cap, signed once, timeout_max_fee', async (_label, kind) => {
    const { res, call } = await drive(kind, BigInt(400_000));

    expectFreshDeadlines();
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 0, fee: BigInt(CAP) });
    expectTermsUnchanged(call, 1);
    expectSingleOutcome(res);
  });
});

describe('small vs large withdrawal: does the failure recur on a larger withdrawal after the fix?', () => {
  // Every signature's wire size is measured with the real library (simChain:
  // SIZING_PUBLIC_KEY): 848 B for the 1-bin withdrawal, 10,791 B for the 31-bin
  // one (+331 B per bin: a position tuple and a maybe-sent NFT post-condition).
  // The kit's fee is flat (estimateFee never looks at the call), so the 31-bin
  // withdrawal at the 0.15 STX cap pays 13.9 uSTX/B, under a quarter of what the
  // 1-bin pays on its opening 0.05 STX (59.0 uSTX/B). Miners rank by fee per unit
  // of cost, and size is only part of that cost; bin count drives execution cost
  // too. Fee-rate miner: a market clearing at 50 uSTX/B, 20 s after broadcast.
  // It takes the 1-bin withdrawal at once and would need 0.54 STX for the 31-bin
  // one. The market clears 30 s after the kit stops watching, and the pending tx
  // is mined then.
  const MARKET_USTX_PER_BYTE = 50;
  const marketRules = () => [
    mineAtFeeRate(MARKET_USTX_PER_BYTE, 20_000),
    mineHeadAt(() => (chain.signatures[3] ? chain.signatures[3].atMs + WINDOW_MS + 30_000 : undefined)),
  ];
  const feePerByte = (s: SignedTx) => Number(s.fee) / s.bytes;

  it('small withdrawal (848 B): 59.0 uSTX/B on the original clears the market, no bumps', async () => {
    chain.rules.push(...marketRules());
    const { res, call } = await drive('withdraw-small');

    expectFreshDeadlines();
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expectTermsUnchanged(call, 1);
    expectSingleOutcome(res);
    expect(chain.signatures[0].bytes).toBe(848);
    expect(feePerByte(chain.signatures[0])).toBeCloseTo(58.96, 2);
  });

  it('large withdrawal (10,791 B), TTL 120 s: all 3 bumps are stamped correctly, yet the capped last bump (13.9 uSTX/B) is mined after its window as u5009', async () => {
    chain.rules.push(...marketRules());
    const { res, call } = await drive('withdraw-large');

    expectFreshDeadlines();
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(CAP) });
    expectTermsUnchanged(call, 4);
    expectSingleOutcome(res);
    expect(chain.signatures.map((s) => s.bytes)).toEqual([10_791, 10_791, 10_791, 10_791]);
    expect(feePerByte(chain.signatures[3])).toBeCloseTo(13.9, 1);
    expect(feePerByte(chain.signatures[3])).toBeLessThan(MARKET_USTX_PER_BYTE / 3);
    expect(chain.mined?.tx.index).toBe(3);
    expect(chain.mined?.tx.fee).toBe(BigInt(CAP));
    expect(chain.mined?.result).toBe('(err u5009)');
  });

  it('large withdrawal, TTL 600 s (> confirmation window): the same late inclusion succeeds', async () => {
    Object.assign(CONFIG, { TX_DEADLINE_SECONDS: 600 });
    chain.rules.push(...marketRules());
    const { res, call } = await drive('withdraw-large');

    expectFreshDeadlines(600);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expectTermsUnchanged(call, 4);
    expectSingleOutcome(res);
    expect(chain.mined?.tx.index).toBe(3);
    expect(chain.mined?.result).toBe('(ok true)');
  });

  // What mainnet shows instead (test-evidence/onchain-withdrawals.txt, read-only):
  // in 27 h of router calls no tx failed with u5009; 9 of 19 kit-shaped 41-81-bin
  // withdrawals failed with (err u5001), each mined 49-118 s before its deadline
  // at the base fee. Replaying dlmm-core at the parent block, 8 of the 9 hold a bin
  // near the active bin that no longer pays the prepare-time min-x/min-y. Here the
  // price moves 3 bins up after prepare: bins 500-503 now hold only Y, so a
  // position there pays x = 0 against its min-x > 0.
  const flipBins = () => {
    for (const signed of [0, 1, 2, 3]) {
      chain.binBalances.set(signed, { x: BigInt(0), y: BigInt(19_000_000_000), shares: BigInt(38_000_000_000_000) });
    }
  };

  it.each<[string, string, Kind]>([
    ['small withdrawal (bin 503 only) shows dlmm-core\'s own error', '(err u1022)', 'withdraw-small'],
    ['large withdrawal (31 bins): the router\'s fold masks bin 500\'s u1022 as', '(err u5001)', 'withdraw-large'],
  ])('price moves 3 bins after prepare: %s %s, although mined 100 s before a fresh deadline', async (_label, result, kind) => {
    flipBins();
    chain.rules.push(mineSignature(0, 20_000));
    const { res, call } = await drive(kind);

    expectFreshDeadlines();
    expect(res).toMatchObject({ ok: false, status: 'abort_by_post_condition', bumps: 0, fee: BASE_FEE });
    expectTermsUnchanged(call, 1);
    expectSingleOutcome(res);
    expect(chain.mined?.result).toBe(result);
    expect((deadlineOf(chain.mined!.tx.functionArgs) as number) - chain.mined!.blockTimeS!).toBe(100);
  });

  it('tick path (primitives.withdrawLiquidity, 31 bins): fresh deadline per bump and exactly one outcome line', async () => {
    chain.rules.push(mineSignature(3, 30_000));
    const result = await (async () => {
      const pending = withdrawLiquidity(POOL_ID, BIN_IDS, ctx(BASE_FEE));
      await vi.runAllTimersAsync();
      return pending;
    })();

    expectFreshDeadlines();
    expect.soft(result).toMatchObject({ ok: true, submitted: true, note: 'success', txId: chain.signatures[3].txid });
    expect(chain.signatures.map((s) => s.fee)).toEqual(LADDER);
    expect(logLines().filter((l) => l.startsWith('[primitive] withdraw_liquidity'))).toHaveLength(1);
  });
});
