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

const START = Date.UTC(2026, 11, 1, 20, 0);
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 7;
const BASE_FEE = BigInt(50_000);
const FULL_FEE_SEQUENCE = [50_000, 75_000, 112_500, 150_000].map(BigInt);

type SignOptions = {
  contractAddress: string;
  contractName: string;
  functionName: string;
  functionArgs: unknown[];
  nonce: number | bigint;
  fee: bigint;
  postConditions: unknown[];
  postConditionMode: unknown;
};

const signs: { wallSeconds: number; chainSeconds: number; options: SignOptions }[] = [];
const broadcastIds: string[] = [];
const polledIds: string[] = [];
const terminalIds: string[] = [];
let chainSeconds: number;
let statusFor: (txId: string) => 'pending' | 'success';
let broadcastFailureAt: number | undefined;

function captureSign(options: SignOptions) {
  signs.push({ wallSeconds: Math.floor(Date.now() / 1000), chainSeconds, options });
  return {};
}

function broadcast() {
  if (signs.length === broadcastFailureAt) return { error: 'simulated confirmation race' };
  const txid = signs.length.toString(16).padStart(64, '0');
  broadcastIds.push('0x' + txid);
  return { txid };
}

vi.mock('@stacks/transactions', async (importOriginal) => ({
  ...(await importOriginal<typeof v6>()),
  makeContractCall: async (options: SignOptions) => captureSign(options),
  broadcastTransaction: async () => broadcast(),
}));

vi.mock('stacks-tx-v7', async (importOriginal) => ({
  ...(await importOriginal<typeof v7>()),
  makeContractCall: async (options: SignOptions) => captureSign(options),
  broadcastTransaction: async () => broadcast(),
}));

vi.mock('../src/stacks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/stacks')>()),
  fetchJson: async (url: string) => {
    const txId = new URL(url).pathname.split('/').at(-1) ?? '';
    if (!broadcastIds.includes(txId)) throw new Error('Unexpected mocked transaction status lookup');
    polledIds.push(txId);
    vi.setSystemTime(Date.now() + 61_000);
    chainSeconds += 61;
    const status = statusFor(txId);
    if (status === 'success') terminalIds.push(txId);
    return { tx_status: status };
  },
}));

const initialConfig = { ...CONFIG };
const fixturePool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const preparedDeadline = () => Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS;

const sampleAdd = () => buildAddLiquidityCall(
  fixturePool(),
  [{ binId: 500, offset: 0, xAmount: BigInt(1000), yAmount: BigInt(2000), minDlp: BigInt(10), maxXFee: BigInt(0), maxYFee: BigInt(0) }],
  SIGNER,
  { activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 }, deadline: preparedDeadline() },
);

const sampleSwap = () => buildSwapCall({
  poolContract: POOL,
  xToken: CONFIG.BASE_TOKEN_CONTRACT,
  yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
  amountIn: BigInt(1000),
  minReceived: BigInt(900),
  xForY: true,
  maxSteps: 10,
  deadline: preparedDeadline(),
}, SIGNER);

const sampleSmallWithdraw = () => buildWithdrawLiquidityCall(
  fixturePool(),
  [{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }],
  SIGNER,
  { deadline: preparedDeadline() },
);

const sampleLargeWithdraw = () => buildWithdrawLiquidityCall(
  fixturePool(),
  [499, 500, 501].map((binId) => ({
    binId,
    amount: BigInt('1000000000000'),
    minX: BigInt(10_000_000),
    minY: BigInt(20_000_000),
  })),
  SIGNER,
  { deadline: preparedDeadline() },
);

const runLiquidity = (call: ReturnType<typeof sampleAdd>) => submitWithConfirmation(
  (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
  BASE_FEE,
  'simulated liquidity',
);

function checkSignatures(fees: bigint[], deadlineValue: (deadline: number) => unknown) {
  expect(signs.map((sign) => sign.options.fee)).toEqual(fees);
  const original = signs[0].options;
  for (const { wallSeconds, chainSeconds: observedChainSeconds, options } of signs) {
    const expectedDeadline = wallSeconds + CONFIG.TX_DEADLINE_SECONDS;
    expect(options.functionArgs.at(-1)).toEqual(deadlineValue(expectedDeadline));
    expect(expectedDeadline).toBeGreaterThan(observedChainSeconds);
    expect(options.functionArgs.slice(0, -1)).toEqual(original.functionArgs.slice(0, -1));
    expect(options.postConditions).toEqual(original.postConditions);
    expect(options.postConditionMode).toEqual(original.postConditionMode);
    expect(options.contractAddress).toBe(original.contractAddress);
    expect(options.contractName).toBe(original.contractName);
    expect(options.functionName).toBe(original.functionName);
    expect(BigInt(options.nonce)).toBe(BigInt(NONCE));
    expect(options.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
  }
}

const liquidityDeadline = (deadline: number) => v7.someCV(v7.uintCV(deadline));
const swapDeadline = (deadline: number) => v6.someCV(v6.uintCV(deadline));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network request'); }));
  signs.length = 0;
  broadcastIds.length = 0;
  polledIds.length = 0;
  terminalIds.length = 0;
  chainSeconds = START / 1000;
  statusFor = () => 'pending';
  broadcastFailureAt = undefined;
  Object.assign(CONFIG, {
    SIGNER_KEY: 'mock-only-never-signed',
    TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  const unexpectedNetwork = vi.mocked(globalThis.fetch).mock.calls.length;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.assign(CONFIG, initialConfig);
  expect(unexpectedNetwork).toBe(0);
});

describe('router deadlines on simulated fee bumps', () => {
  it.each([
    ['add liquidity', sampleAdd],
    ['small withdrawal', sampleSmallWithdraw],
    ['large three-bin withdrawal', sampleLargeWithdraw],
  ] as const)('refreshes every deadline for %s across three fee bumps', async (_label, build) => {
    const call = build();
    const result = await runLiquidity(call);
    expect(result).toEqual({
      ok: false, txId: broadcastIds[3], status: 'timeout', fee: BigInt(150_000), bumps: 3,
    });
    expect(broadcastIds).toHaveLength(4);
    expect(terminalIds).toEqual([]);
    checkSignatures(FULL_FEE_SEQUENCE, liquidityDeadline);
    expect(call.functionArgs.at(-1)).toEqual(liquidityDeadline(START / 1000 + 120));
  });

  it('refreshes the swap deadline without changing amounts or post-conditions', async () => {
    const call = sampleSwap();
    const result = await submitWithConfirmation(
      (fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }),
      BASE_FEE,
      'simulated swap',
    );
    expect(result).toMatchObject({ status: 'timeout', bumps: 3, txId: broadcastIds[3] });
    expect(broadcastIds).toHaveLength(4);
    checkSignatures(FULL_FEE_SEQUENCE, swapDeadline);
    expect(call.functionArgs.at(-1)).toEqual(swapDeadline(START / 1000 + 120));
  });

  it('reports the original exactly once if it confirms during replacement broadcast', async () => {
    broadcastFailureAt = 2;
    statusFor = () => signs.length === broadcastFailureAt ? 'success' : 'pending';
    const result = await runLiquidity(sampleAdd());
    expect(result).toMatchObject({
      ok: true, status: 'success', txId: broadcastIds[0], bumps: 1,
    });
    expect(broadcastIds).toHaveLength(1);
    expect(terminalIds).toEqual([broadcastIds[0]]);
    checkSignatures([BASE_FEE, BigInt(75_000)], liquidityDeadline);
  });

  it('continues after a status lookup failure and confirms only the replacement', async () => {
    statusFor = (txId) => {
      if (polledIds.length === 1) throw new Error('simulated status lookup outage');
      return txId === broadcastIds[1] ? 'success' : 'pending';
    };
    const result = await runLiquidity(sampleAdd());
    expect(result).toMatchObject({
      ok: true, status: 'success', txId: broadcastIds[1], bumps: 1,
    });
    expect(terminalIds).toEqual([broadcastIds[1]]);
    checkSignatures([BASE_FEE, BigInt(75_000)], liquidityDeadline);
  });

  it('uses sign-time wall time while the simulated chain clock leads it', async () => {
    chainSeconds += 25;
    await runLiquidity(sampleAdd());
    expect(signs.map((sign) => sign.chainSeconds - sign.wallSeconds)).toEqual([25, 25, 25, 25]);
    checkSignatures(FULL_FEE_SEQUENCE, liquidityDeadline);
  });

  it('reports cap exhaustion once and never signs another replacement', async () => {
    CONFIG.MAX_TX_FEE_USTX = 100_000;
    const result = await runLiquidity(sampleAdd());
    expect(result).toEqual({
      ok: false, status: 'timeout_max_fee', txId: broadcastIds[2], fee: BigInt(100_000), bumps: 2,
    });
    expect(broadcastIds).toHaveLength(3);
    expect(terminalIds).toEqual([]);
    checkSignatures([50_000, 75_000, 100_000].map(BigInt), liquidityDeadline);
  });
});
