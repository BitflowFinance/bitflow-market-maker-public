import { describe, expect, it } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import {
  ADD_ELEVEN_POSITION_BYTES,
  ADD_SINGLE_POSITION_BYTES,
  SWAP_BYTES,
  WITHDRAW_SINGLE_BIN_BYTES,
  WITHDRAW_TWENTY_ONE_BIN_BYTES,
  addBytes,
  withdrawBytes,
} from './support/txSizes';

// Local serialization only: an unsigned contract call built from the kit's own
// builders, never signed, never broadcast, no network. The numbers are the input
// to the fee-rate model in rbfDeadlineSim.test.ts, so they are pinned here.

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const PUBLIC_KEY = `03${'ab'.repeat(32)}`;
const DEADLINE = 1_700_000_100;

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

const withdrawCall = (binCount: number) =>
  buildWithdrawLiquidityCall(
    pool(),
    Array.from({ length: binCount }, (_, i) => ({
      binId: 500 + i,
      amount: BigInt(50_000_000 + i),
      minX: BigInt(2_475_000),
      minY: BigInt(22_275_000_000),
    })),
    SIGNER,
    { deadline: DEADLINE },
  );

const addCall = (positionCount: number) =>
  buildAddLiquidityCall(
    pool(),
    Array.from({ length: positionCount }, (_, i) => ({
      binId: 500 + i,
      offset: i,
      xAmount: BigInt(11_111),
      yAmount: BigInt(1_000_000_000),
      minDlp: BigInt(1_000),
      maxXFee: BigInt(0),
      maxYFee: BigInt(0),
    })),
    SIGNER,
    { activeBinTolerance: { maxDeviation: 1, expectedSignedBinId: 0 }, deadline: DEADLINE },
  );

const serializeV7 = async (call: {
  contract: string;
  functionName: string;
  functionArgs: unknown[];
  postConditions: unknown[];
  postConditionMode: string;
}): Promise<number> => {
  const [contractAddress, contractName] = call.contract.split('.');
  const tx = await v7.makeUnsignedContractCall({
    contractAddress,
    contractName,
    functionName: call.functionName,
    functionArgs: call.functionArgs as never,
    publicKey: PUBLIC_KEY,
    network: 'mainnet',
    nonce: BigInt(7),
    fee: BigInt(50_000),
    postConditions: call.postConditions as never,
    postConditionMode: call.postConditionMode as never,
  });
  return tx.serialize().length;
};

describe('serialized size of the kit calls', () => {
  it('a 100%-of-1-bin withdrawal is ~8x smaller than a 21-bin one', async () => {
    const single = await serializeV7(withdrawCall(1));
    const large = await serializeV7(withdrawCall(21));

    expect(single).toBe(WITHDRAW_SINGLE_BIN_BYTES);
    expect(large).toBe(WITHDRAW_TWENTY_ONE_BIN_BYTES);
    expect(withdrawBytes(1)).toBe(single);
    expect(withdrawBytes(21)).toBe(large);
    // One position tuple + one NFT post-condition per bin: the growth is linear
    // and large, so an absolute fee buys a proportionally tiny fee rate.
    expect(large / single).toBeGreaterThan(7);
  });

  it('a shaped add grows the same way', async () => {
    const single = await serializeV7(addCall(1));
    const eleven = await serializeV7(addCall(11));

    expect(single).toBe(ADD_SINGLE_POSITION_BYTES);
    expect(eleven).toBe(ADD_ELEVEN_POSITION_BYTES);
    expect(addBytes(1)).toBe(single);
    expect(addBytes(11)).toBe(eleven);
  });

  it('a swap stays small', async () => {
    const [contractAddress, contractName] = CONFIG.SWAP_ROUTER_CONTRACT.split('.');
    const call = buildSwapCall(
      {
        poolContract: POOL,
        xToken: CONFIG.BASE_TOKEN_CONTRACT,
        yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
        amountIn: BigInt(100_000),
        minReceived: BigInt(8_500_000),
        xForY: true,
        maxSteps: 10,
        deadline: DEADLINE,
      },
      SIGNER,
    );
    const tx = await v6.makeUnsignedContractCall({
      contractAddress,
      contractName,
      functionName: call.functionName,
      functionArgs: call.functionArgs,
      publicKey: PUBLIC_KEY,
      network: 'mainnet',
      nonce: 7,
      fee: 50_000,
      postConditions: call.postConditions,
      postConditionMode: v6.PostConditionMode.Deny,
    });
    expect(tx.serialize().length).toBe(SWAP_BYTES);
  });
});
