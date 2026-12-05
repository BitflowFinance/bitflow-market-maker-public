// A simulated Stacks chain for the PR #14 fee-bump deadline tests.
//
// Nothing here touches the network, a key or a real node. The kit's real call
// builders, its real wallet/liquidity signing path and its real
// submitWithConfirmation loop run against a chain whose clock, mempool and
// miner are ours. Only the router's deadline rule is modelled on-chain: a call
// is rejected (ERR_DEADLINE_PASSED, surfaced by the node as
// "abort_by_response") when stacks-block-time is past the deadline the call
// was signed with.
//
// The chain keeps its own clock: chainTime = wallTime + skew. The kit stamps
// deadlines from the wall clock (wallet.ts txDeadline), so the skew is exactly
// the amount of window the kit silently loses.

import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';

// Overhead of a signed Stacks tx envelope (version, anchor mode, nonce, fee,
// memo, signature). Payload bytes = args + post-conditions + this.
export const TX_ENVELOPE_BYTES = 180;

// v6 ClarityValues/PostConditions carry numeric type tags, v7 carries string
// tags. That is enough to tell the two serialization paths apart.
const isV6 = (x: { type: unknown }): boolean => typeof x.type === 'number';

export const cvBytes = (cv: { type: unknown }): number =>
  isV6(cv) ? v6.serializeCV(cv as never).length : v7.serializeCVBytes(cv as never).length;

export const pcBytes = (pc: { type: unknown }): number =>
  isV6(pc)
    ? v6.serializePostCondition(pc as never).length
    : v7.postConditionToHex(pc as never).length / 2;

const UINT_TYPES = new Set<unknown>([1, 'uint']);
const SOME_TYPES = new Set<unknown>([10, 'some']);

// Index of the router's `(optional uint)` deadline inside functionArgs, or -1.
export const deadlineSlot = (args: { type: unknown; value?: { type: unknown } }[]): number => {
  for (let i = args.length - 1; i >= 0; i--) {
    const a = args[i] as { type: unknown; value?: { type: unknown } };
    if (SOME_TYPES.has(a.type) && a.value && UINT_TYPES.has(a.value.type)) return i;
  }
  return -1;
};

// The uint inside the `(optional uint)` deadline, or null.
export const deadlineValue = (
  args: { type: unknown; value?: { type: unknown; value: unknown } }[],
): number | null => {
  const slot = deadlineSlot(args);
  if (slot < 0) return null;
  const inner = args[slot].value as { type: unknown; value: unknown };
  return inner ? Number(inner.value) : null;
};

export type SimStatus = 'success' | 'abort_by_response' | 'dropped_replace_by_fee';

export interface SimSignature {
  index: number;
  txId: string;
  nonce: number;
  fee: bigint;
  functionArgs: { type: unknown; value?: { type: unknown; value: unknown } }[];
  postConditions: { type: unknown }[];
  postConditionMode: unknown;
  signedAtMs: number;
  signedAtChainSec: number;
  sizeBytes: number;
  deadlineSec: number | null;
}

export interface SimOptions {
  // chainTime - wallTime. Positive: the chain runs ahead of the host clock.
  skewMs?: number;
  // Miner cadence. Stacks produces a block roughly every 10 seconds.
  blockIntervalMs?: number;
  // Wall time the kit "waits" between two tx-status lookups.
  pollStepMs?: number;
  // How many transactions a block can take.
  maxPerBlock?: number;
  // Admission rule of the miner: a tx the miner will not take stays pending.
  admit?: (sig: SimSignature) => boolean;
}

export class SimulatedChain {
  readonly signatures: SimSignature[] = [];
  readonly status = new Map<string, SimStatus>();
  readonly minedAtChainSec = new Map<string, number>();
  readonly lookups: { txId: string; atMs: number; chainSec: number }[] = [];
  readonly minedNonces = new Set<number>();
  pending: SimSignature[] = [];
  readonly skewMs: number;
  readonly blockIntervalMs: number;
  readonly pollStepMs: number;
  readonly maxPerBlock: number;
  admit?: (sig: SimSignature) => boolean;
  // Called on every tx-status lookup, before the status is answered.
  onLookup?: (ctx: { txId: string; index: number; chain: SimulatedChain }) => void;
  private forced = new Map<string, SimStatus>();
  private nextBlockMs: number;
  private txCounter = 0;
  private lookupIndex = 0;

  constructor(opts: SimOptions = {}) {
    this.skewMs = opts.skewMs ?? 0;
    this.blockIntervalMs = opts.blockIntervalMs ?? 10_000;
    this.pollStepMs = opts.pollStepMs ?? 120_000;
    this.maxPerBlock = opts.maxPerBlock ?? 1;
    this.admit = opts.admit;
    this.nextBlockMs = Date.now() + this.blockIntervalMs;
  }

  get wallMs(): number {
    return Date.now();
  }

  chainMs(wallMs: number): number {
    return wallMs + this.skewMs;
  }

  chainSec(wallMs: number): number {
    return Math.floor(this.chainMs(wallMs) / 1000);
  }

  // Fee rate in micro-STX per byte. Stacks orders the mempool by fee rate, so
  // this is what decides which transaction a block takes.
  static feeRate(sig: SimSignature): number {
    return Number(sig.fee) / Math.max(1, sig.sizeBytes);
  }

  nextTxId(): string {
    this.txCounter += 1;
    return `0x${this.txCounter.toString(16).padStart(64, '0')}`;
  }

  // Called by the mocked makeContractCall: the kit asked us to sign.
  recordSignature(opts: {
    nonce: number;
    fee: bigint;
    functionArgs: { type: unknown; value?: { type: unknown; value: unknown } }[];
    postConditions: { type: unknown }[];
    postConditionMode: unknown;
  }): SimSignature {
    const argsBytes = opts.functionArgs.reduce((sum, a) => sum + cvBytes(a), 0);
    const pcsBytes = opts.postConditions.reduce((sum, pc) => sum + pcBytes(pc), 0);
    const sig: SimSignature = {
      index: this.signatures.length,
      txId: this.nextTxId(),
      nonce: opts.nonce,
      fee: opts.fee,
      functionArgs: opts.functionArgs,
      postConditions: opts.postConditions,
      postConditionMode: opts.postConditionMode,
      signedAtMs: Date.now(),
      signedAtChainSec: this.chainSec(Date.now()),
      sizeBytes: argsBytes + pcsBytes + TX_ENVELOPE_BYTES,
      deadlineSec: deadlineValue(opts.functionArgs),
    };
    this.signatures.push(sig);
    return sig;
  }

  // Called by the mocked broadcastTransaction: the signed tx reaches the node.
  broadcast(sig: SimSignature): void {
    if (this.minedNonces.has(sig.nonce)) {
      // The nonce is spent, so the node rejects the replacement.
      throw new Error(`broadcast failed: nonce ${sig.nonce} already used`);
    }
    // Replace-by-fee: a pending tx with the same nonce is dropped.
    for (const p of this.pending.filter((p) => p.nonce === sig.nonce)) {
      this.status.set(p.txId, 'dropped_replace_by_fee');
    }
    this.pending = this.pending.filter((p) => p.nonce !== sig.nonce);
    this.pending.push(sig);
  }

  // Force a terminal outcome for a tx (used to script "the original confirms
  // while a bump is in flight" and friends).
  force(txId: string, status: SimStatus): void {
    this.forced.set(txId, status);
  }

  // Move the chain to `wallMs`, mining every block that elapsed.
  advanceTo(wallMs: number): void {
    while (this.nextBlockMs <= wallMs) {
      this.mineBlock(this.nextBlockMs);
      this.nextBlockMs += this.blockIntervalMs;
    }
  }

  private mineBlock(blockWallMs: number): void {
    const chainSec = this.chainSec(blockWallMs);
    const ordered = [...this.pending].sort(
      (a, b) => SimulatedChain.feeRate(b) - SimulatedChain.feeRate(a),
    );
    let taken = 0;
    for (const sig of ordered) {
      if (taken >= this.maxPerBlock) break;
      if (this.admit && !this.admit(sig)) continue;
      this.include(sig, chainSec);
      taken += 1;
    }
  }

  private include(sig: SimSignature, chainSec: number): void {
    const expired = sig.deadlineSec !== null && chainSec > sig.deadlineSec;
    this.status.set(sig.txId, expired ? 'abort_by_response' : 'success');
    this.minedAtChainSec.set(sig.txId, chainSec);
    this.minedNonces.add(sig.nonce);
    this.pending = this.pending.filter((p) => p !== sig);
    // A mined tx spends the nonce: nothing else can land on it.
    for (const p of this.pending.filter((p) => p.nonce === sig.nonce)) {
      this.status.set(p.txId, 'dropped_replace_by_fee');
    }
    this.pending = this.pending.filter((p) => p.nonce !== sig.nonce);
  }

  // What the tx-status endpoint answers for a txid.
  statusOf(txId: string): SimStatus | 'pending' {
    this.lookupIndex += 1;
    this.onLookup?.({ txId, index: this.lookupIndex, chain: this });
    const forced = this.forced.get(txId);
    if (forced) {
      const sig = this.signatures.find((s) => s.txId === txId);
      this.status.set(txId, forced);
      if (sig) {
        this.minedAtChainSec.set(txId, this.chainSec(Date.now()));
        this.minedNonces.add(sig.nonce);
      }
      this.pending = this.pending.filter((p) => p.txId !== txId);
      for (const p of this.pending.filter((p) => sig && p.nonce === sig.nonce)) {
        this.status.set(p.txId, 'dropped_replace_by_fee');
      }
      if (sig) this.pending = this.pending.filter((p) => p.nonce !== sig.nonce);
      return forced;
    }
    return this.status.get(txId) ?? 'pending';
  }
}