import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

const ROUTER = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD';
const POOL = ROUTER + '.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const START = Date.UTC(2026, 11, 1);
const PREPARE_LEAD = 5_000;
const TTL = 120;
const NONCE = 7;
const FEES = [50_000n, 75_000n, 112_500n, 150_000n];

interface SigningOptions {
  contractAddress: string;
  contractName: string;
  functionName: string;
  functionArgs: unknown[];
  nonce: number | bigint;
  fee: bigint;
  postConditions: unknown[];
  postConditionMode: unknown;
}

interface SignedCall extends SigningOptions {
  at: number;
  deadline: number;
}

interface Inclusion {
  attempt: number;
  waitAfterSign: number;
  chainAheadBySeconds?: number;
  indexerLag?: number;
}

interface Receipt {
  id: string;
  status: 'success' | 'abort_by_response';
  chainTime: number;
  visibleAt: number;
}

const txid = (attempt: number) => attempt.toString(16).padStart(64, '0');

// Wall time drives the real retry loop. Inclusion time and indexer visibility
// are independent inputs, so a delayed status does not delay the router clock.
class ChainReplay {
  readonly signed: SignedCall[] = [];
  readonly accepted: SignedCall[] = [];
  readonly statusReads: string[] = [];
  receipt: Receipt | undefined;
  failedReads = 0;

  constructor(
    readonly inclusion?: Inclusion,
    private failReads = 0,
  ) {}

  sign({
    contractAddress, contractName, functionName, functionArgs, nonce, fee, postConditions, postConditionMode,
  }: SigningOptions): SignedCall {
    // Both SDKs put the deadline uint inside the final optional argument.
    const arg = functionArgs[functionArgs.length - 1] as { value: { value: bigint | string } };
    const signed = {
      contractAddress, contractName, functionName, nonce, fee, postConditionMode,
      functionArgs: structuredClone(functionArgs),
      postConditions: structuredClone(postConditions),
      at: Date.now(),
      deadline: Number(arg.value.value),
    };
    this.signed.push(signed);
    return signed;
  }

  broadcast(transaction: SignedCall) {
    this.mineIfDue();
    if (this.receipt) return { error: 'ConflictingNonceInMempool', reason: 'nonce already included' };
    this.accepted.push(transaction);
    return { txid: txid(this.accepted.length) };
  }

  read(url: string) {
    const match = new URL(url).pathname.match(/^\/extended\/v1\/tx\/0x([0-9a-f]{64})$/);
    if (!match) throw new Error('Unexpected status URL: ' + url);
    const id = match[1];
    this.statusReads.push(id);
    this.mineIfDue();
    if (this.failReads > 0) {
      this.failReads -= 1;
      this.failedReads += 1;
      throw new Error('simulated indexer outage');
    }
    if (this.receipt?.id === id && Date.now() >= this.receipt.visibleAt) {
      return { tx_status: this.receipt.status };
    }
    return { tx_status: id === txid(this.accepted.length) ? 'pending' : 'dropped_replace_by_fee' };
  }

  private mineIfDue() {
    if (!this.inclusion || this.receipt) return;
    const { attempt, waitAfterSign, chainAheadBySeconds = 0, indexerLag = 0 } = this.inclusion;
    const signed = this.accepted[attempt - 1];
    if (!signed || this.accepted.length !== attempt || Date.now() < signed.at + waitAfterSign) return;
    const wallInclusion = signed.at + waitAfterSign;
    const chainTime = Math.floor(wallInclusion / 1000) + chainAheadBySeconds;
    this.receipt = {
      id: txid(attempt),
      status: chainTime <= signed.deadline ? 'success' : 'abort_by_response',
      chainTime,
      visibleAt: wallInclusion + indexerLag,
    };
  }
}

let replay: ChainReplay;

vi.mock('@stacks/transactions', async (importOriginal) => ({
  ...await importOriginal<typeof v6>(),
  makeContractCall: async (options: SigningOptions) => replay.sign(options),
  broadcastTransaction: async (transaction: SignedCall) => replay.broadcast(transaction),
}));

vi.mock('stacks-tx-v7', async (importOriginal) => ({
  ...await importOriginal<typeof v7>(),
  makeContractCall: async (options: SigningOptions) => replay.sign(options),
  broadcastTransaction: async ({ transaction }: { transaction: SignedCall }) => replay.broadcast(transaction),
}));

vi.mock('../src/stacks', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/stacks')>(),
  fetchJson: async (url: string) => replay.read(url),
}));

const saved = { ...CONFIG };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected network request'); }));
  Object.assign(CONFIG, {
    SIGNER_KEY: 'offline-test-double',
    STACKS_NODE_URL: 'https://offline.invalid',
    STACKS_NETWORK_VERSION: 'testnet',
    SWAP_POST_CONDITION_MODE: 'deny',
    LIQUIDITY_POST_CONDITION_MODE: 'deny',
    NFT_PC_BIN_ID_BUFFER: 0,
    TX_DEADLINE_SECONDS: TTL,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1_000,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.assign(CONFIG, saved);
});

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = () => Math.floor(Date.now() / 1000) + TTL;

const add = () => {
  const call = buildAddLiquidityCall(
    pool(),
    [{ binId: 500, offset: 0, xAmount: 5_000n, yAmount: 10_000n, minDlp: 800n, maxXFee: 100n, maxYFee: 200n }],
    SIGNER,
    { activeBinTolerance: { expectedSignedBinId: 0, maxDeviation: 2 }, deadline: preparedDeadline() },
  );
  return (fee: bigint) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });
};

const swap = (xForY: boolean) => () => {
  const call = buildSwapCall({
    poolContract: POOL,
    xToken: CONFIG.BASE_TOKEN_CONTRACT,
    yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
    amountIn: 500_000n,
    minReceived: 470_000n,
    xForY,
    maxSteps: 10,
    deadline: preparedDeadline(),
  }, SIGNER);
  return (fee: bigint) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee });
};

const withdrawal = (bins: number, amount: bigint) => () => {
  const positions = Array.from({ length: bins }, (_, i) => ({
    binId: 490 + i,
    amount,
    minX: 40n + BigInt(i),
    minY: 30n,
  }));
  const call = buildWithdrawLiquidityCall(pool(), positions, SIGNER, { deadline: preparedDeadline() });
  return (fee: bigint) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee });
};

const small = withdrawal(1, 100n);
const large = withdrawal(32, 1_000_000n);

const run = async (prepare: typeof add, prepareLead = PREPARE_LEAD) => {
  const submit = prepare();
  await vi.advanceTimersByTimeAsync(prepareLead);
  const result = submitWithConfirmation(submit, FEES[0], 'offline router status replay');
  const [, settled] = await Promise.all([vi.runAllTimersAsync(), result]);
  expect(vi.getTimerCount()).toBe(0);
  return settled;
};

const expectSigned = (fees: bigint[]) => {
  expect(replay.signed.map((sign) => sign.fee)).toEqual(fees);
  const original = replay.signed[0];
  for (const signed of replay.signed) {
    expect(signed.deadline, 'deadline at wall sign time ' + signed.at).toBe(Math.floor(signed.at / 1000) + TTL);
    expect(Number(signed.nonce)).toBe(NONCE);
    expect(signed.functionArgs.slice(0, -1)).toEqual(original.functionArgs.slice(0, -1));
    expect(signed.postConditions).toEqual(original.postConditions);
    expect(signed.postConditionMode).toEqual(original.postConditionMode);
    expect(signed.contractAddress).toEqual(original.contractAddress);
    expect(signed.contractName).toEqual(original.contractName);
    expect(signed.functionName).toEqual(original.functionName);
  }
  expect(original.postConditions.length).toBeGreaterThan(0);
};

describe('router deadlines on an independently timed chain replay', () => {
  it.each([
    ['add liquidity', add],
    ['swap X to Y', swap(true)],
    ['swap Y to X', swap(false)],
    ['one-bin withdrawal', small],
    ['32-bin withdrawal', large],
  ] as const)('%s settles on the last capped attempt', async (_, prepare) => {
    replay = new ChainReplay({ attempt: 4, waitAfterSign: 12_000 });
    const result = await run(prepare);
    expectSigned(FEES);
    expect(result).toEqual({ ok: true, status: 'success', txId: '0x' + txid(4), fee: FEES[3], bumps: 3 });
    expect(replay.accepted).toHaveLength(4);
    expect(replay.receipt?.id).toBe(txid(4));
  });

  it('refreshes a replacement even if the original deadline was correct', async () => {
    replay = new ChainReplay({ attempt: 4, waitAfterSign: 12_000 });
    const result = await run(large, 0);
    expect(replay.signed[0].deadline).toBe(Math.floor(START / 1000) + TTL);
    expectSigned(FEES);
    expect(result).toMatchObject({ ok: true, txId: '0x' + txid(4), bumps: 3 });
  });

  it('recovers when a late original confirmation is indexed after the replacement sign', async () => {
    replay = new ChainReplay({ attempt: 1, waitAfterSign: 120_000, indexerLag: 1_000 });
    const result = await run(small);
    expectSigned(FEES.slice(0, 2));
    expect(replay.accepted).toHaveLength(1);
    expect(replay.statusReads.filter((id) => id === txid(2))).toHaveLength(0);
    expect(result).toMatchObject({ ok: true, txId: '0x' + txid(1), status: 'success', bumps: 1 });
  });

  it('recovers from failed status reads without creating another terminal transaction', async () => {
    replay = new ChainReplay({ attempt: 4, waitAfterSign: 8_000, indexerLag: 5_000 }, 125);
    const result = await run(swap(true));
    expectSigned(FEES);
    expect(replay.failedReads).toBe(125);
    expect(result).toMatchObject({ ok: true, txId: '0x' + txid(4), status: 'success', bumps: 3 });
  });

  it('stops early at the fee cap without signing a same-fee replacement', async () => {
    replay = new ChainReplay();
    CONFIG.MAX_TX_FEE_USTX = 80_000;
    const result = await run(add);
    expectSigned([50_000n, 75_000n, 80_000n]);
    expect(result).toEqual({ ok: false, txId: '0x' + txid(3), status: 'timeout_max_fee', fee: 80_000n, bumps: 2 });
    expect(replay.receipt).toBeUndefined();
  });

  it.each([
    ['same large call, inclusion at the cutoff', 13_000, 107, 'success'],
    ['same large call, one second more chain skew', 13_000, 108, 'abort_by_response'],
    ['same large call, one second more inclusion delay', 14_000, 107, 'abort_by_response'],
  ] as const)('%s', async (_, waitAfterSign, chainAheadBySeconds, status) => {
    replay = new ChainReplay({ attempt: 4, waitAfterSign, chainAheadBySeconds });
    const result = await run(large);
    expectSigned(FEES);
    expect(result).toMatchObject({ status, ok: status === 'success', txId: '0x' + txid(4), bumps: 3 });
    expect(replay.receipt?.chainTime).toBe(replay.signed[3].deadline + (status === 'success' ? 0 : 1));
  });
});
