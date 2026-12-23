// sBTC v2 deposit addresses. The published `sbtc` package (0.3.2) only builds v1
// deposits, whose signers' key left the chain in December 2026, so this follows
// the v2 format of https://github.com/stacks-sbtc/sbtc/issues/2142 and its
// reference implementation (stx-labs/sbtc.js, MIT). Once `sbtc` 0.4.0 is on npm
// its `buildSbtcDepositAddressV2` can replace this file.
import { sha256 } from '@noble/hashes/sha2';
import { HDKey } from '@scure/bip32';
import { NETWORK, Script, ScriptNum, ScriptType, p2tr } from '@scure/btc-signer';
import { principalCV, serializeCV } from '@stacks/transactions';

/** The signers as sbtc-registry lists them: compressed identity keys, and how many must sign. */
export interface SignerSet {
  keys: string[];
  threshold: number;
}

/** Nobody holds this key's secret, so only the two scripts can spend: child /0/0 of the BIP-341 NUMS point. */
const UNSPENDABLE_KEY = '4a30b2e461b280c0b13a03799096ab1256589153fc4b9c8cead16dc0b6420697';
const CHAIN_CODE_DOMAIN = 'sbtc/signer/chain-code/v1';
const MAX_SIGNERS = 16;
/** Relative lock times are 16 bits when counted in blocks. */
const MAX_LOCK_BLOCKS = 65_535;

const bytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'));
const hexOf = (raw: Uint8Array): string => Buffer.from(raw).toString('hex');

/** Throws unless the registry's answer is a usable signer set, so a format change cannot become a bad address. */
export const checkSignerSet = (set: SignerSet): SignerSet => {
  const keys = [...new Set(set.keys.map((key) => key.toLowerCase()))].sort();
  if (!keys.length || keys.length > MAX_SIGNERS || keys.some((key) => !/^(02|03)[0-9a-f]{64}$/.test(key))) {
    throw new Error('the sBTC registry returned an unexpected signer list');
  }
  if (!Number.isInteger(set.threshold) || set.threshold < 1 || set.threshold > keys.length) {
    throw new Error('the sBTC registry returned an unexpected signature threshold');
  }
  return { keys, threshold: set.threshold };
};

/** Names a signer set, so an address made for an earlier one can be told apart. */
export const signerSetId = (set: SignerSet): string => {
  const { keys, threshold } = checkSignerSet(set);
  return `v2:${hexOf(sha256(`${threshold}:${keys.join(',')}`))}`;
};

/** A signer's Bitcoin key: the unhardened child /0/0 of its identity key, x-only. */
const signingKeyOf = (identityKey: string): string => {
  const publicKey = bytes(identityKey);
  const chainCode = sha256(Uint8Array.from([...Buffer.from(CHAIN_CODE_DOMAIN), ...publicKey]));
  const child = new HDKey({ publicKey, chainCode }).deriveChild(0).deriveChild(0).publicKey;
  if (!child) throw new Error('could not derive a signer key');
  return hexOf(child.slice(1));
};

/** The recipient as Emily takes it: the serialized Stacks principal, in hex. */
export const recipientHexOf = (stacksAddress: string): string => hexOf(serializeCV(principalCV(stacksAddress)));

const commitmentOf = (recipientHex: string, maxFeeSats: number): Uint8Array => {
  if (!Number.isSafeInteger(maxFeeSats) || maxFeeSats < 0) throw new Error('the max fee must be a whole number of sats');
  const fee = Buffer.alloc(8);
  fee.writeBigUInt64BE(BigInt(maxFeeSats));
  return sha256(sha256(Uint8Array.from([...fee, ...bytes(recipientHex)])));
};

export const depositScriptOf = (set: SignerSet, recipientHex: string, maxFeeSats: number): string => {
  const { keys, threshold } = checkSignerSet(set);
  const signing = [...new Set(keys.map(signingKeyOf))].sort();
  const script: ScriptType = ['SIZE', ScriptNum().encode(BigInt(32)), 'EQUALVERIFY', 'SHA256', commitmentOf(recipientHex, maxFeeSats), 'EQUALVERIFY'];
  signing.forEach((key, index) => script.push(bytes(key), index === 0 ? 'CHECKSIG' : 'CHECKSIGADD'));
  script.push(threshold, 'NUMEQUAL');
  return hexOf(Script.encode(script));
};

export const reclaimScriptOf = (reclaimKey: string, lockBlocks: number): string => {
  if (!/^[0-9a-f]{64}$/.test(reclaimKey)) throw new Error('the reclaim key must be a 32-byte x-only key');
  if (!Number.isInteger(lockBlocks) || lockBlocks <= 16 || lockBlocks > MAX_LOCK_BLOCKS) {
    throw new Error('the reclaim lock time is out of range');
  }
  return hexOf(Script.encode([ScriptNum().encode(BigInt(lockBlocks)), 'CHECKSEQUENCEVERIFY', 'DROP', bytes(reclaimKey), 'CHECKSIG']));
};

/** The mainnet address that either script can spend from. */
export const depositAddressOf = (depositScript: string, reclaimScript: string): string => {
  const { address } = p2tr(UNSPENDABLE_KEY, [{ script: bytes(depositScript) }, { script: bytes(reclaimScript) }], NETWORK, true);
  if (!address) throw new Error('could not build the deposit address');
  return address;
};
