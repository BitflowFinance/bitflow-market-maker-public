// A small simulated Stacks chain for the fee-bump tests in test/feeBump.test.ts.
//
// The kit's signing and broadcast are mocked to land here, and its tx-status
// lookups are answered from here, so submitWithConfirmation runs unchanged
// against a chain whose clock, miner and status API the test controls:
//
// - Wall time is the (fake) Date.now(). Chain time is wall time + skewMs, and a
//   block's `stacks-block-time` is the chain time it was mined at.
// - A mined call fails with ERR_DEADLINE_PASSED when its block time is past the
//   `(optional uint)` deadline it was signed with, as the Bitflow routers do:
//   (asserts! (<= stacks-block-time deadline) ERR_DEADLINE_PASSED), which is
//   (err u5009) in dlmm-liquidity-router-v-1-2 and (err u2012) in
//   dlmm-swap-router-v-1-2.
// - One nonce: a new broadcast replaces the pending one (replace-by-fee), and once
//   a tx of that nonce is mined every later broadcast is rejected (BadNonce).
// - Mining is scripted per test with rules; status lookups can be delayed
//   (indexer lag) or made to fail.

export interface SignedTx {
  index: number; // signing order: 0 = original, 1..3 = fee bumps
  lib: 'v6' | 'v7';
  atMs: number; // wall clock at signing
  contract: string;
  functionName: string;
  functionArgs: unknown[];
  postConditions: unknown[];
  postConditionMode: unknown;
  nonce: bigint;
  fee: bigint;
  bytes: number; // wire size of the transaction, measured with the real library (see SIZING_PUBLIC_KEY)
  txid?: string; // set once a broadcast is accepted
  broadcastAtMs?: number;
}

export interface TxRecord {
  tx: SignedTx;
  status: string; // pending | success | abort_by_response | dropped_replace_by_fee
  result?: string;
  blockTimeS?: number;
  visibleAtMs: number;
}

export interface MineEvent {
  tx: SignedTx;
  atMs: number; // wall time the block is produced
  visibleAtMs?: number; // when the status API starts reporting it (default: atMs)
  force?: boolean; // mine even if a replacement was broadcast (miner already had it)
}

export type MineRule = (chain: SimChain) => MineEvent | undefined;

// The compressed secp256k1 generator point, used only as the public key of an
// unsigned copy of each call so the real library can serialize it and give its
// wire size. A single-sig spending condition reserves the 65-byte signature, so
// the unsigned size equals the signed size. No private key is involved.
export const SIZING_PUBLIC_KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

export const deadlineError = (contract: string): string =>
  contract.includes('swap-router') ? '(err u2012)' : '(err u5009)';

// Reads the trailing `(optional uint)` deadline of a router call, for both
// @stacks/transactions v6 (numeric ClarityType) and v7 (string types).
export const deadlineOf = (args: unknown[]): number | undefined => {
  const last = args[args.length - 1] as { type?: unknown; value?: { value?: unknown } } | undefined;
  if (!last || last.type === 'none' || last.type === 9 /* v6 OptionalNone */) return undefined;
  return Number(last.value?.value);
};

export class SimChain {
  skewMs = 0;
  rules: MineRule[] = [];
  signatures: SignedTx[] = [];
  txs = new Map<string, TxRecord>();
  mined: TxRecord | undefined;
  head: string | undefined;
  lookups = 0;
  failedLookups = 0;
  rejectedBroadcasts: { index: number; atMs: number; reason: string }[] = [];
  unexpectedCalls: string[] = [];
  lookupFails: (nowMs: number) => boolean = () => false;
  rejectBroadcast: (tx: SignedTx) => string | undefined = () => undefined;

  reset(): void {
    this.skewMs = 0;
    this.rules = [];
    this.signatures = [];
    this.txs.clear();
    this.mined = undefined;
    this.head = undefined;
    this.lookups = 0;
    this.failedLookups = 0;
    this.rejectedBroadcasts = [];
    this.unexpectedCalls = [];
    this.lookupFails = () => false;
    this.rejectBroadcast = () => undefined;
  }

  chainTimeS(wallMs: number): number {
    return Math.floor((wallMs + this.skewMs) / 1000);
  }

  sign(lib: 'v6' | 'v7', opts: Record<string, unknown>, bytes: number): SignedTx {
    const tx: SignedTx = {
      index: this.signatures.length,
      lib,
      atMs: Date.now(),
      contract: `${opts.contractAddress}.${opts.contractName}`,
      functionName: String(opts.functionName),
      functionArgs: opts.functionArgs as unknown[],
      postConditions: (opts.postConditions as unknown[]) ?? [],
      postConditionMode: opts.postConditionMode,
      nonce: BigInt(opts.nonce as number | bigint),
      fee: BigInt(opts.fee as number | bigint),
      bytes,
    };
    this.signatures.push(tx);
    return tx;
  }

  broadcast(tx: SignedTx): { txid: string } | { error: string; reason: string } {
    const now = Date.now();
    this.process(now);
    const reason = this.mined ? 'BadNonce' : this.rejectBroadcast(tx);
    if (reason) {
      this.rejectedBroadcasts.push({ index: tx.index, atMs: now, reason });
      return { error: 'transaction rejected', reason };
    }
    const txid = (tx.index + 1).toString(16).padStart(64, 'a');
    tx.txid = `0x${txid}`;
    tx.broadcastAtMs = now;
    if (this.head) this.txs.get(this.head)!.status = 'dropped_replace_by_fee';
    this.txs.set(tx.txid, { tx, status: 'pending', visibleAtMs: now });
    this.head = tx.txid;
    return { txid };
  }

  // Applies every scripted mining event due by `nowMs`, earliest first.
  process(nowMs: number): void {
    while (!this.mined) {
      const due = this.rules
        .map((rule) => rule(this))
        .filter((ev): ev is MineEvent => {
          if (!ev || !ev.tx.txid || ev.atMs > nowMs) return false;
          if ((ev.tx.broadcastAtMs ?? Infinity) > ev.atMs) return false;
          return ev.force || this.head === ev.tx.txid || this.replacedAfter(ev.tx, ev.atMs);
        })
        .sort((a, b) => a.atMs - b.atMs);
      if (due.length === 0) return;
      this.mine(due[0]);
    }
  }

  // A tx is still minable at `atMs` if its replacement was broadcast later.
  private replacedAfter(tx: SignedTx, atMs: number): boolean {
    const next = this.signatures.find((s) => s.index > tx.index && s.txid);
    return next !== undefined && (next.broadcastAtMs ?? Infinity) > atMs;
  }

  private mine(ev: MineEvent): void {
    const rec = this.txs.get(ev.tx.txid!)!;
    const blockTimeS = this.chainTimeS(ev.atMs);
    const deadline = deadlineOf(ev.tx.functionArgs);
    const expired = deadline !== undefined && blockTimeS > deadline;
    rec.status = expired ? 'abort_by_response' : 'success';
    rec.result = expired ? deadlineError(ev.tx.contract) : '(ok true)';
    rec.blockTimeS = blockTimeS;
    rec.visibleAtMs = ev.visibleAtMs ?? ev.atMs;
    for (const other of this.txs.values()) {
      if (other !== rec) other.status = 'dropped_replace_by_fee';
    }
    this.mined = rec;
  }

  // The Hiro /extended/v1/tx/{id} lookup the kit polls.
  lookup(txId: string): { tx_status: string } {
    const now = Date.now();
    this.lookups += 1;
    this.process(now);
    if (this.lookupFails(now)) {
      this.failedLookups += 1;
      throw new Error('HTTP 503 Service Unavailable');
    }
    const rec = this.txs.get(txId);
    if (!rec) throw new Error('HTTP 404 Not Found');
    if (rec === this.mined && now < rec.visibleAtMs) return { tx_status: 'pending' };
    return { tx_status: rec.status };
  }

  // Lets any remaining scripted event happen, e.g. a tx mined after the kit
  // stopped watching it.
  settle(untilMs: number): void {
    this.process(untilMs);
  }
}

export const chain = new SimChain();

// --- mining rules -----------------------------------------------------------

// Mine signature `index` `afterMs` after it was signed.
export const mineSignature =
  (index: number, afterMs: number, opts: { visibleAfterMs?: number; force?: boolean } = {}): MineRule =>
  (c) => {
    const tx = c.signatures[index];
    if (!tx) return undefined;
    const atMs = tx.atMs + afterMs;
    return { tx, atMs, visibleAtMs: atMs + (opts.visibleAfterMs ?? 0), force: opts.force };
  };

// A fee-rate miner: it includes the pending tx once its fee per byte of wire
// size reaches `ustxPerByte`, `delayMs` after the tx was broadcast. Stacks
// miners rank by fee per unit of estimated cost, so a larger call needs a
// larger fee to be picked up at the same market rate.
export const mineAtFeeRate =
  (ustxPerByte: number, delayMs: number): MineRule =>
  (c) => {
    const tx = c.signatures.find((s) => s.txid && Number(s.fee) / s.bytes >= ustxPerByte);
    return tx ? { tx, atMs: tx.broadcastAtMs! + delayMs } : undefined;
  };

// The fee market clears at `atMs`: whatever is pending then gets mined.
export const mineHeadAt =
  (atMs: () => number | undefined): MineRule =>
  (c) => {
    const t = atMs();
    const tx = c.head ? c.txs.get(c.head)!.tx : undefined;
    return tx && t !== undefined ? { tx, atMs: t } : undefined;
  };
