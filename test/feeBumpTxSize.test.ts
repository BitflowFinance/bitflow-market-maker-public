// Measurement for the PR #14 verification (see docs/PR14_FEE_BUMP_VERIFICATION.md):
// how large a 40-bin withdrawal is next to a 1-bin one, against the fee ladder.
// Builds UNSIGNED transactions offline with a throwaway public key: no signing,
// no network, no broadcast. Independent of the deadline fix (same on every commit).
import { describe, expect, it } from 'vitest';
import { makeRandomPrivKey, makeUnsignedContractCall, privateKeyToPublic } from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const LARGE_BINS = 40;

const withdraw = (n: number) =>
  buildWithdrawLiquidityCall(
    poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT),
    Array.from({ length: n }, (_, i) => ({ binId: 480 + i, amount: BigInt(250_000_000), minX: BigInt(24_000), minY: BigInt(24_000_000) })),
    SIGNER,
    { deadline: Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS },
  );

const bytes = async (call: ReturnType<typeof withdraw>): Promise<number> => {
  const [contractAddress, contractName] = call.contract.split('.');
  const tx = await makeUnsignedContractCall({
    contractAddress, contractName, functionName: call.functionName, functionArgs: call.functionArgs,
    publicKey: privateKeyToPublic(makeRandomPrivKey()) as string, network: 'mainnet', nonce: BigInt(42), fee: BigInt(50_000),
    postConditions: call.postConditions, postConditionMode: call.postConditionMode,
  });
  const ser: unknown = tx.serialize();
  return typeof ser === 'string' ? ser.length / 2 : (ser as Uint8Array).length;
};

describe('large withdrawal: fee ladder vs transaction size', () => {
  it('FINDING: the fee ladder is size-blind, so a 40-bin withdrawal bids a fraction of the fee rate of a 1-bin one', async () => {
    const small = await bytes(withdraw(1));
    const large = await bytes(withdraw(LARGE_BINS));
    const ladderTop = Math.pow(CONFIG.TX_FEE_BUMP_MULTIPLIER, CONFIG.TX_MAX_FEE_BUMPS); // 3.375x
    // eslint-disable-next-line no-console
    console.log(`[size] withdraw 1 bin=${small} B, ${LARGE_BINS} bins=${large} B, ratio=${(large / small).toFixed(1)}x, ` +
      `ladder top=${ladderTop}x; fee rate at 0.05 STX: ${(50_000 / small).toFixed(1)} vs ${(50_000 / large).toFixed(1)} uSTX/B; ` +
      `large after 3 bumps: ${(150_000 / large).toFixed(1)} uSTX/B`);
    expect(large / small).toBeGreaterThan(ladderTop);
    // even fully bumped, the large withdrawal bids a lower fee rate than an un-bumped 1-bin one
    expect(150_000 / large).toBeLessThan(50_000 / small);
  });
});
