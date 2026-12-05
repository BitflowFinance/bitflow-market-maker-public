import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Independent verification of the fee-bump deadline fix (PR #14).
// No network, no signing, no broadcast: makeContractCall / broadcastTransaction
// are mocked, and tx status comes from a small simulated chain with its own clock.
// Only the public behaviour is used (no symbol added by the fix is imported), so
// the same file runs unchanged on ea8e689 (before) and 49d5276 / a447820 (after).

interface Sig {
  idx: number;
  atMs: number;
  nonce: number;
  fee: bigint;
  args: any[];
  postConditions: unknown;
  postConditionMode: unknown;
  functionName: string;
  txid?: string;
}
const sigs: Sig[] = [];
const txToSig = new Map<string, Sig>();
let txCounter = 0;
let broadcastBehaviour: 'ok' | 'reject_after_first' = 'ok';

const record = (opts: any) => {
  const s: Sig = {
    idx: sigs.length,
    atMs: Date.now(),
    nonce: Number(opts.nonce),
    fee: BigInt(opts.fee),
    args: opts.functionArgs,
    postConditions: opts.postConditions,
    postConditionMode: opts.postConditionMode,
    functionName: opts.functionName,
  };
  sigs.push(s);
  return { __sig: s.idx };
};
const doBroadcast = (tx: any) => {
  const s = sigs[tx.__sig];
  if (broadcastBehaviour === 'reject_after_first' && txToSig.size >= 1) {
    return { error: 'broadcast rejected', reason: 'ConflictingNonceInMempool' };
  }
  const txid = (++txCounter).toString(16).padStart(64, '0');
  s.txid = '0x' + txid;
  txToSig.set(txid, s);
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: any) => record(opts),
    broadcastTransaction: async (a: any) => doBroadcast(a.transaction),
  };
});
vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: any) => record(opts),
    broadcastTransaction: async (tx: any) => doBroadcast(tx),
  };
});

// ---- simulated chain -------------------------------------------------------
const POLL_STEP_MS = 10_000; // every status lookup moves the clock 10 s
const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
interface Chain {
  includeAtMs: number; // chain time (relative to T0) the winning tx is mined
  visibleAtMs: number; // wall time (relative to T0) the API starts reporting it
  winner: 'latest' | 'first';
  skewMs: number; // chain clock minus wall clock
  failLookupsUntilMs: number; // wall time (relative to T0): lookups throw
}
let chain: Chain;
let lookups = 0;
let winnerTxid: string | undefined;
let minedChainMs = 0;

const deadlineOf = (s: Sig): number => {
  const a = s.args[s.args.length - 1];
  return Number(a.value.value);
};

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      lookups++;
      vi.setSystemTime(Date.now() + POLL_STEP_MS);
      const rel = Date.now() - T0;
      if (rel < chain.failLookupsUntilMs) throw new Error('status lookup failed');
      const txid = url.split('/tx/0x')[1];
      if (rel < chain.visibleAtMs || rel + chain.skewMs < chain.includeAtMs) return { tx_status: 'pending' };
      if (!winnerTxid) {
        const all = [...txToSig.keys()];
        winnerTxid = chain.winner === 'first' ? all[0] : all[all.length - 1];
        minedChainMs = T0 + chain.includeAtMs;
      }
      if (txid !== winnerTxid) {
        return { tx_status: 'dropped_replace_by_fee' };
      }
      const s = txToSig.get(txid)!;
      // The router aborts with ERR_DEADLINE_PASSED when the deadline is not in the future at mining time.
      return { tx_status: deadlineOf(s) * 1000 > minedChainMs ? 'success' : 'abort_by_response' };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const saved = { ...CONFIG };
const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const prepDeadline = () => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const ttlDeadline = (signMs: number) => Math.floor(signMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const bins = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ binId: 500 + i, amount: BigInt(10 + i), minX: BigInt(1), minY: BigInt(1) }));

type Kind = 'add' | 'swap' | 'withdraw-small' | 'withdraw-large';
const KINDS: Kind[] = ['add', 'swap', 'withdraw-small', 'withdraw-large'];

const makeCall = (kind: Kind): { submit: (fee: bigint) => Promise<string>; baseFee: bigint } => {
  const ctx = (fee: bigint) => ({ address: SIGNER, nonce: 7, fee });
  if (kind === 'swap') {
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(1000),
        minReceived: BigInt(900),
        xForY: true,
        maxSteps: 10,
        deadline: prepDeadline(),
      } as any,
      SIGNER,
    );
    return { submit: (fee) => signAndBroadcast(call, ctx(fee)), baseFee: BigInt(50_000) };
  }
  if (kind === 'add') {
    const call = buildAddLiquidityCall(
      pool(),
      [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(1000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
      SIGNER,
      { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: prepDeadline() },
    );
    return { submit: (fee) => broadcastLiquidity(call, ctx(fee)), baseFee: BigInt(50_000) };
  }
  const call = buildWithdrawLiquidityCall(pool(), bins(kind === 'withdraw-small' ? 1 : 40), SIGNER, {
    deadline: prepDeadline(),
  });
  return { submit: (fee) => broadcastLiquidity(call, ctx(fee)), baseFee: BigInt(50_000) };
};

const defaults = (): Chain => ({
  includeAtMs: 150_000,
  visibleAtMs: 0,
  winner: 'latest',
  skewMs: 0,
  failLookupsUntilMs: 0,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  sigs.length = 0;
  txToSig.clear();
  txCounter = 0;
  lookups = 0;
  winnerTxid = undefined;
  broadcastBehaviour = 'ok';
  chain = defaults();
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
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

const noTerminalDuplicates = async (res: { txId: string }) => {
  const before = lookups;
  await new Promise((r) => setTimeout(r, 5));
  expect(lookups).toBe(before); // nothing keeps polling after the single result
  const ids = sigs.map((s) => s.txid).filter(Boolean);
  expect(new Set(ids).size).toBe(ids.length); // every broadcast is a distinct tx
  expect(ids).toContain(res.txId);
};

describe.each(KINDS)('%s call through submitWithConfirmation', (kind) => {
  it('stuck for 150 s, then mined: the bumped tx must still be valid and the run succeeds', async () => {
    const { submit, baseFee } = makeCall(kind);
    const res = await submitWithConfirmation(submit, baseFee, `t-${kind}`);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    await noTerminalDuplicates(res);
  });

  it('every signature carries deadline = sign time + TTL; nonce, post-conditions, mode and other args never change', async () => {
    chain.includeAtMs = 10 * 60_000; // never confirms inside 4 windows
    const { submit, baseFee } = makeCall(kind);
    const res = await submitWithConfirmation(submit, baseFee, `t-${kind}`);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(sigs).toHaveLength(4);
    expect(sigs.map((s) => s.fee)).toEqual([50_000n, 75_000n, 112_500n, 150_000n]);
    for (const s of sigs) {
      expect(deadlineOf(s)).toBe(ttlDeadline(s.atMs));
      expect(s.nonce).toBe(7);
      expect(s.postConditions).toEqual(sigs[0].postConditions);
      expect(s.postConditionMode).toEqual(sigs[0].postConditionMode);
      expect(s.functionName).toBe(sigs[0].functionName);
      expect(s.args.slice(0, -1)).toEqual(sigs[0].args.slice(0, -1));
    }
    await noTerminalDuplicates(res);
  });

  it('the original confirms while a bump is in flight: one success, the bump is ignored as superseded', async () => {
    chain.winner = 'first';
    chain.includeAtMs = 118_000; // mined just before its 120 s deadline
    chain.visibleAtMs = 125_000; // the API reports it only after the bump went out
    const { submit, baseFee } = makeCall(kind);
    const res = await submitWithConfirmation(submit, baseFee, `t-${kind}`);
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.txId).toBe(sigs[0].txid);
    await noTerminalDuplicates(res);
  });

  it('the bump is rejected because the original just used the nonce: the original success is reported, not a failure', async () => {
    broadcastBehaviour = 'reject_after_first';
    chain.winner = 'first';
    chain.includeAtMs = 118_000;
    chain.visibleAtMs = 125_000;
    const { submit, baseFee } = makeCall(kind);
    const res = await submitWithConfirmation(submit, baseFee, `t-${kind}`);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(sigs[0].txid);
    await noTerminalDuplicates(res);
  });

  it('status lookups fail for the first 150 s: no crash, bumps continue, bumped tx still valid when mined', async () => {
    chain.failLookupsUntilMs = 150_000;
    chain.includeAtMs = 200_000;
    const { submit, baseFee } = makeCall(kind);
    const res = await submitWithConfirmation(submit, baseFee, `t-${kind}`);
    expect(res.bumps).toBeGreaterThanOrEqual(1);
    expect(res).toMatchObject({ ok: true, status: 'success' });
    await noTerminalDuplicates(res);
  });

  it('status lookups fail the whole time: ends with timeout after the cap, never a false success', async () => {
    chain.failLookupsUntilMs = 60 * 60_000;
    const { submit, baseFee } = makeCall(kind);
    const res = await submitWithConfirmation(submit, baseFee, `t-${kind}`);
    expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(sigs).toHaveLength(4);
    await noTerminalDuplicates(res);
  });

  it('fee cap exhausted: fee never exceeds the cap, deadlines stay fresh, a single terminal outcome', async () => {
    CONFIG.MAX_TX_FEE_USTX = 80_000;
    chain.includeAtMs = 10 * 60_000;
    const { submit, baseFee } = makeCall(kind);
    const res = await submitWithConfirmation(submit, baseFee, `t-${kind}`);
    expect(res.ok).toBe(false);
    expect(res.status).toBe('timeout_max_fee');
    expect(sigs.map((s) => s.fee)).toEqual([50_000n, 75_000n, 80_000n]);
    for (const s of sigs) expect(deadlineOf(s)).toBe(ttlDeadline(s.atMs));
    await noTerminalDuplicates(res);
  });

  it('clock skew: wall clock behind chain by 60 s still leaves the bumped tx 60 s of validity', async () => {
    chain.skewMs = 60_000;
    chain.includeAtMs = 150_000; // chain time of mining = wall 90 s; visible to the API only after the first bump
    chain.visibleAtMs = 130_000; // wall time
    chain.winner = 'latest';
    const { submit, baseFee } = makeCall(kind);
    const res = await submitWithConfirmation(submit, baseFee, `t-${kind}`);
    expect(res.ok).toBe(true);
    await noTerminalDuplicates(res);
  });

  it('clock skew larger than the TTL (chain 150 s ahead of wall): every attempt expires; this is a limit the fix does not remove', async () => {
    chain.skewMs = 150_000;
    chain.includeAtMs = 150_000 + 5_000;
    const { submit, baseFee } = makeCall(kind);
    const res = await submitWithConfirmation(submit, baseFee, `t-${kind}`);
    // The documented limit: deadline is stamped from the local wall clock, so a
    // chain clock more than TTL ahead of it makes every signature stale on arrival.
    expect(res.ok).toBe(false);
    await noTerminalDuplicates(res);
  });
});
