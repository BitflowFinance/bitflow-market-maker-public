// Offline wire-size measurement for the fee-bump deadline verification.
//
// Builds real (unsigned, never broadcast) transactions with the kit's own
// builders and the same stacks libraries the broadcast paths use, then
// measures serialized sizes. The point: tx size grows linearly with bin
// count while estimateFee() prices every contract call from the same
// mempool percentiles with no size input -- so a 32-bin withdrawal competes
// for block space at a 1-bin fee.
//
// Run from the repo root:  npx tsx test-evidence/measure-wire-size.ts
// No network, no real keys: the sender key below is a throwaway constant
// used only so makeContractCall can assemble the tx object.
import { makeContractCall as makeV7, postConditionToWire, serializeCVBytes, serializePostConditionWireBytes, serializeTransactionBytes } from 'stacks-tx-v7';
import { AnchorMode, makeContractCall as makeV6, serializeCV, serializePostCondition } from '@stacks/transactions';
import { CONFIG } from '../src/config';
import { buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const DUMMY_KEY = '11'.repeat(32) + '01';
const DEADLINE = 1795089720;

const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
const parse = (id: string): [string, string] => {
  const i = id.lastIndexOf('.');
  return [id.slice(0, i), id.slice(i + 1)];
};

interface Row {
  label: string;
  argBytes: number;
  pcCount: number;
  pcBytes: number;
  txBytes: number;
}

const measureLiquidity = async (label: string, call: ReturnType<typeof buildWithdrawLiquidityCall>): Promise<Row> => {
  const [address, name] = parse(call.contract);
  const tx = await makeV7({
    contractAddress: address,
    contractName: name,
    functionName: call.functionName,
    functionArgs: call.functionArgs,
    senderKey: DUMMY_KEY,
    network: 'mainnet',
    nonce: BigInt(7),
    fee: BigInt(150_000),
    postConditions: call.postConditions,
    postConditionMode: call.postConditionMode,
  });
  return {
    label,
    argBytes: call.functionArgs.reduce((n, a) => n + serializeCVBytes(a).length, 0),
    pcCount: call.postConditions.length,
    pcBytes: call.postConditions.reduce((n, pc) => n + serializePostConditionWireBytes(postConditionToWire(pc as never)).length, 0),
    txBytes: serializeTransactionBytes(tx).length,
  };
};

const measureSwap = async (label: string, call: ReturnType<typeof buildSwapCall>): Promise<Row> => {
  const [address, name] = parse(call.contract);
  const tx = await makeV6({
    contractAddress: address,
    contractName: name,
    functionName: call.functionName,
    functionArgs: call.functionArgs,
    senderKey: DUMMY_KEY,
    network: 'mainnet',
    nonce: 7,
    fee: BigInt(150_000),
    anchorMode: AnchorMode.Any,
    postConditions: call.postConditions,
    postConditionMode: call.postConditionMode,
  });
  return {
    label,
    argBytes: call.functionArgs.reduce((n, a) => n + serializeCV(a).length, 0),
    pcCount: call.postConditions.length,
    pcBytes: call.postConditions.reduce((n, pc) => n + serializePostCondition(pc).length, 0),
    txBytes: tx.serialize().length,
  };
};

const withdraw = (bins: number) =>
  buildWithdrawLiquidityCall(
    pool,
    Array.from({ length: bins }, (_, i) => ({ binId: 500 + i, amount: BigInt(10 + i), minX: BigInt(1), minY: BigInt(1) })),
    SIGNER,
    { deadline: DEADLINE },
  );

const add = (positions: number) =>
  buildAddLiquidityCall(
    pool,
    Array.from({ length: positions }, (_, i) => ({
      binId: 500 + i,
      offset: i,
      xAmount: BigInt(1000),
      yAmount: BigInt(1000),
      minDlp: BigInt(1),
      maxXFee: BigInt(0),
      maxYFee: BigInt(0),
    })),
    SIGNER,
    { deadline: DEADLINE },
  );

const swap = (xForY: boolean) =>
  buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: BigInt(1000),
      minReceived: BigInt(900),
      xForY,
      maxSteps: 10,
      deadline: DEADLINE,
    },
    SIGNER,
  );

const main = async (): Promise<void> => {
  const rows: Row[] = [];
  for (const bins of [1, 8, 32, 64]) rows.push(await measureLiquidity(`withdraw ${bins} bin(s)`, withdraw(bins)));
  for (const n of [1, 11, 21]) rows.push(await measureLiquidity(`add ${n} position(s)`, add(n)));
  rows.push(await measureSwap('swap x-for-y', swap(true)));
  rows.push(await measureSwap('swap y-for-x', swap(false)));

  // Reference fee: DEFAULT_TX_FEE_USTX (60_000). estimateFee() prices every
  // contract call from mempool percentiles with no size input, so this fee is
  // the same for a 558-byte swap and an 11,119-byte 32-bin withdrawal.
  const REF_FEE = 60_000;
  console.log('| call | arg bytes | post-conditions | PC bytes | full tx bytes | fee (uSTX) | uSTX/byte |');
  console.log('|---|---:|---:|---:|---:|---:|---:|');
  for (const r of rows) {
    console.log(
      `| ${r.label} | ${r.argBytes} | ${r.pcCount} | ${r.pcBytes} | ${r.txBytes} | ${REF_FEE} | ${(REF_FEE / r.txBytes).toFixed(1)} |`,
    );
  }
  console.log('');
  console.log(JSON.stringify(rows, null, 2));
};

main().catch((err) => {
  console.error(`measure failed error="${(err as Error).message}"`);
  process.exit(1);
});
