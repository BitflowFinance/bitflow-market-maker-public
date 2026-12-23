import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { checkSignerSet, depositAddressOf, depositScriptOf, recipientHexOf, reclaimScriptOf, signerSetId } from '../src/sbtcDeposit';

// Deposits the signers swept and minted on mainnet in December 2026.
const fixtures = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'sbtc-v2-deposits.json'), 'utf8')) as {
  signerSets: Record<string, { keys: string[]; threshold: number }>;
  deposits: Array<{ signers: string; bitcoinTxid: string; recipient: string; maxFee: number; depositScript: string; reclaimScript: string; address: string }>;
};
const { current } = fixtures.signerSets;

describe('sBTC v2 deposits', () => {
  it.each(fixtures.deposits)('rebuilds mainnet deposit $bitcoinTxid', (deposit) => {
    const script = depositScriptOf(fixtures.signerSets[deposit.signers], deposit.recipient, deposit.maxFee);
    expect(script).toBe(deposit.depositScript);
    expect(depositAddressOf(script, deposit.reclaimScript)).toBe(deposit.address);
  });

  it('rebuilds the reclaim script of a standard deposit', () => {
    const { reclaimScript } = fixtures.deposits[0];
    expect(reclaimScriptOf(reclaimScript.slice(12, 76), 950)).toBe(reclaimScript);
  });

  it('serializes the recipient as Emily does', () => {
    expect(recipientHexOf('SP000000000000000000002Q6VF78.pox-5')).toBe(fixtures.deposits[2].recipient);
    expect(recipientHexOf('SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4')).toMatch(/^0514[0-9a-f]{40}$/);
  });

  it('refuses the registry marker and other malformed signer data', () => {
    const marker = 'ffbdb9b48380c011ebcd58f4c4b606dba58027c7a7540c00000000000000000000';
    expect(() => checkSignerSet({ keys: [marker], threshold: 1 })).toThrow();
    expect(() => checkSignerSet({ keys: [], threshold: 1 })).toThrow();
    expect(() => checkSignerSet({ ...current, threshold: 16 })).toThrow();
    expect(() => checkSignerSet({ ...current, threshold: NaN })).toThrow();
  });

  it('names a signer set by its members and threshold, not their order', () => {
    expect(signerSetId({ ...current, keys: [...current.keys].reverse() })).toBe(signerSetId(current));
    expect(signerSetId({ ...current, threshold: 10 })).not.toBe(signerSetId(current));
  });
});
