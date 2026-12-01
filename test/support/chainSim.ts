/**
 * A simulated Stacks chain for the replace-by-fee (RBF) loop.
 *
 * The kit's `submitWithConfirmation` is the unit under test: it signs and
 * broadcasts a transaction, polls the node for its status, and when the tx is
 * still pending after `TX_CONFIRMATION_TIMEOUT_MS` it re-signs the *same* call at
 * the same nonce with a higher fee, up to `TX_MAX_FEE_BUMPS` times.
 *
 * Everything outside the kit is simulated here:
 *
 *  - **Two clocks.** The wall clock (`Date.now()`, faked by vitest) is what the
 *    kit reads when it stamps a deadline. The chain clock is what the router
 *    compares that deadline against (`stacks-block-time`); it is the wall clock
 *    plus `skewMs`, and it only moves when blocks are produced.
 *  - **Mempool and blocks.** A block is produced every `blockEveryMs` of wall
 *    time. A pending tx can be included only once `mineAfterWallMs` has passed
 *    and only if its fee covers the current network fee rate
 *    (`networkFeeRate` µSTX per byte × the tx's serialized size). The highest
 *    paying eligible tx wins the nonce; when a higher-fee replacement is mined
 *    the older ones are superseded (the node answers 404 for them, like
 *    `dropped_replace_by_fee`).
 *  - **Deadline enforcement.** A tx mined after its deadline is mined anyway
 *    (the fee is paid) and aborts with `abort_by_response`, the way the routers
 *    reject `ERR_DEADLINE_PASSED` (u5009). That is exactly the failure PR #14
 *    fixes, so the simulator must be able to produce it.
 *  - **Status lookups.** `lookupFailure` can make the node answer 5xx/404 for a
 *    window of polls, which the kit's `getTransaction` swallows as "unknown".
 *
 * No key material, no network, no broadcast: `makeContractCall` and
 * `broadcastTransaction` are stubbed by the test file and hand their arguments
 * (function args, post-conditions, nonce, fee) to this class.
 */
import { vi } from 'vitest';

export type TxStatus = 'pending' | 'success' | 'abort_by_response' | 'abort_by_post_condition';

export interface SignedCall {
  module: 'v6' | 'v7';
  /** 1-based order in which this call was signed (original = 1). */
  index: number;
  /** Wall clock at the moment of signing (`Date.now()`). */
  wallMs: number;
  /** Chain clock at the moment of signing, in seconds (may differ by `skewMs`). */
  chainSec: number;
  fee: bigint;
  nonce: string;
  contract: string;
  functionName: string;
  functionArgs: unknown[];
  postConditions: unknown[];
  postConditionMode: string;
  /** The `(optional uint)` deadline carried by this signature, if the call has one. */
  deadlineSec?: number;
  /** Number of positions packed into the call (withdraw/add); 0 for swaps. */
  positions: number;
  /** Serialized tx size in bytes (measured; see withdrawTxSize.test.ts). */
  sizeBytes: number;
  txid: string;
  status: TxStatus;
  /** True once a replacement with a higher fee took this tx's nonce. */
  superseded: boolean;
  minedAtWallMs?: number;
  minedChainSec?: number;
  broadcastError?: string;
}

export interface ChainSimOptions {
  start: number;
  /** Configured deadline TTL, in seconds. */
  ttlSeconds: number;
  /** chain clock − wall clock, in milliseconds. */
  skewMs?: number;
  blockEveryMs?: number;
  /** Wall time advanced per poll pass (the test keeps TX_POLL_INTERVAL_MS at 1ms). */
  pollStepMs?: number;
  /** Network fee rate the mempool demands, in µSTX per byte. 0 admits anything. */
  networkFeeRate?: number;
  /** No tx may be mined before this many ms after `start` (congested mempool). */
  mineAfterMs?: number;
  /** A tx becomes minable this long after it was signed (propagation + pick-up). */
  inclusionDelayMs?: number;
  /** Answer status lookups with an error for some polls. */
  lookupFailure?: (info: { pass: number; elapsedMs: number }) => boolean;
  /** Read the deadline out of the call's Clarity arguments (v6/v7 differ). */
  deadlineOf: (args: unknown[]) => number | undefined;
  /** Serialized size of the call, measured locally. */
  sizeOf: (call: { functionName: string; positions: number; functionArgs: unknown[] }) => number;
  /** Let a scenario make a broadcast fail before it reaches the mempool. */
  onBroadcast?: (tx: SignedCall) => 'ok' | 'conflicting-nonce' | 'rejected';
}

const listLength = (cv: unknown): number => {
  const v = cv as { type?: unknown; value?: unknown };
  if (!v || typeof v !== 'object') return 0;
  // v6 lists are type 11, v7 lists are type 'list'.
  if (v.type === 11 || v.type === 'list') {
    return Array.isArray(v.value) ? v.value.length : 0;
  }
  return 0;
};

// Bare hex: the kit adds the 0x prefix itself when it reads `result.txid`.
const txidFor = (counter: number): string => counter.toString(16).padStart(64, '0');

export class ChainSim {
  readonly start: number;
  readonly ttlSeconds: number;
  readonly skewMs: number;
  readonly blockEveryMs: number;
  readonly pollStepMs: number;
  readonly networkFeeRate: number;
  readonly mineAfterMs: number;
  readonly inclusionDelayMs: number;

  wallMs: number;
  blocks = 0;
  passes = 0;
  /** Every call the kit has signed, in order. */
  readonly signs: SignedCall[] = [];
  /** Every tx that reached the chain, in order of signing. */
  private readonly txs = new Map<string, SignedCall>();
  private readonly pending = new Map<string, SignedCall[]>();
  private pendingSign: Partial<Record<'v6' | 'v7', SignedCall>> = {};
  private passStart: string | null = null;
  private passSeen = new Set<string>();
  private txCounter = 0;
  private nextBlockAt: number;

  constructor(private readonly opts: ChainSimOptions) {
    this.start = opts.start;
    this.ttlSeconds = opts.ttlSeconds;
    this.skewMs = opts.skewMs ?? 0;
    this.blockEveryMs = opts.blockEveryMs ?? 15_000;
    this.pollStepMs = opts.pollStepMs ?? 5_000;
    this.networkFeeRate = opts.networkFeeRate ?? 0;
    this.mineAfterMs = opts.mineAfterMs ?? 0;
    this.inclusionDelayMs = opts.inclusionDelayMs ?? 0;
    this.wallMs = opts.start;
    this.nextBlockAt = opts.start + this.blockEveryMs;
    vi.setSystemTime(this.wallMs);
  }

  chainSecAt(ms: number = this.wallMs): number {
    return Math.floor((ms + this.skewMs) / 1000);
  }

  /** Every tx that the chain accepted (i.e. that was mined). */
  mined(): SignedCall[] {
    return this.signs.filter((s) => s.status !== 'pending' && !s.superseded);
  }

  byTxId(txid: string): SignedCall | undefined {
    const id = txid.startsWith('0x') ? txid.slice(2) : txid;
    return this.txs.get(id) ?? this.signs.find((s) => s.txid === id);
  }

  // ---- signing / broadcasting ------------------------------------------------

  sign(
    module: 'v6' | 'v7',
    opts: {
      contract?: string;
      contractAddress?: string;
      contractName?: string;
      functionName?: string;
      functionArgs?: unknown[];
      postConditions?: unknown[];
      postConditionMode?: unknown;
      nonce?: number | bigint;
      fee?: bigint;
    },
  ): void {
    const functionArgs = opts.functionArgs ?? [];
    const contract =
      opts.contract ?? (opts.contractAddress && opts.contractName ? `${opts.contractAddress}.${opts.contractName}` : '');
    const positions = contract.includes('liquidity-router') ? listLength(functionArgs[0]) : 0;
    const tx: SignedCall = {
      module,
      index: this.signs.length + 1,
      wallMs: this.wallMs,
      chainSec: this.chainSecAt(this.wallMs),
      fee: BigInt(opts.fee ?? 0),
      nonce: String(opts.nonce ?? 0),
      contract,
      functionName: opts.functionName ?? '',
      functionArgs,
      postConditions: opts.postConditions ?? [],
      postConditionMode: String(opts.postConditionMode ?? ''),
      deadlineSec: this.opts.deadlineOf(functionArgs),
      positions,
      sizeBytes: this.opts.sizeOf({
        functionName: opts.functionName ?? '',
        positions,
        functionArgs,
      }),
      txid: '',
      status: 'pending',
      superseded: false,
    };
    this.signs.push(tx);
    this.pendingSign[module] = tx;
  }

  /** Registers the tx that the stubbed `broadcastTransaction` was just handed. */
  broadcast(module: 'v6' | 'v7'): { txid: string } | { error: string; reason: string } {
    const tx = this.pendingSign[module];
    if (!tx) throw new Error('broadcast without a preceding sign');
    delete this.pendingSign[module];

    const verdict = this.opts.onBroadcast?.(tx) ?? 'ok';
    if (verdict === 'conflicting-nonce') {
      tx.broadcastError = 'ConflictingNonceInMempool';
      // The incumbent mined while we were building the replacement.
      this.mineNow(tx.nonce);
      return { error: 'ConflictingNonceInMempool', reason: 'nonce already used' };
    }
    if (verdict === 'rejected') {
      tx.broadcastError = 'rejected';
      return { error: 'Rejected', reason: 'rejected by the sim' };
    }

    tx.txid = txidFor(++this.txCounter);
    this.txs.set(tx.txid, tx);
    const same = this.pending.get(tx.nonce) ?? [];
    same.push(tx);
    this.pending.set(tx.nonce, same);
    return { txid: tx.txid };
  }

  // ---- node API --------------------------------------------------------------

  /** Answers a `fetchJson` URL: tx status, balances, pool quotes, bins, positions. */
  fetch(url: string): unknown {
    if (url.includes('/extended/v1/tx/0x')) return this.status(url);
    if (url.includes('/balances')) return this.balances();
    if (url.includes('/quotes/v1/pools/')) return quotes();
    if (url.includes('/quotes/v1/bins/')) return bins();
    if (url.includes('/positions/')) return userBins();
    throw new Error(`chainSim: unrouted url ${url}`);
  }

  fetchAllowMissing(url: string): unknown | null {
    try {
      return this.fetch(url);
    } catch {
      return null;
    }
  }

  private status(url: string): { tx_status: string } {
    const txid = url.split('/tx/0x')[1].split(/[?#]/)[0];
    this.noteStatusQuery(txid);

    if (this.opts.lookupFailure?.({ pass: this.passes, elapsedMs: this.wallMs - this.start })) {
      throw new Error(`503 Service Unavailable (${url})`);
    }
    const tx = this.txs.get(txid);
    if (!tx) throw new Error(`404 Not Found (${url})`);
    if (tx.superseded) throw new Error(`404 Not Found (${url})`);
    if (tx.status === 'pending') return { tx_status: 'pending' };
    return { tx_status: tx.status };
  }

  /** One status query per tx per poll pass; the first query of a new pass moves the clocks. */
  private noteStatusQuery(txid: string): void {
    if (this.passStart === txid && this.passSeen.size > 0) {
      this.passes += 1;
      this.passSeen.clear();
      this.advance(this.pollStepMs);
    }
    if (this.passStart === null) this.passStart = txid;
    this.passSeen.add(txid);
  }

  private advance(ms: number): void {
    this.wallMs += ms;
    vi.setSystemTime(this.wallMs);
    while (this.wallMs >= this.nextBlockAt) {
      this.nextBlockAt += this.blockEveryMs;
      this.blocks += 1;
      this.mineBlock();
    }
  }

  private mineBlock(): void {
    if (this.wallMs - this.start < this.mineAfterMs) return;
    for (const nonce of Array.from(this.pending.keys())) {
      const candidates = (this.pending.get(nonce) ?? []).filter((t) => t.status === 'pending' && !t.superseded);
      if (candidates.length === 0) continue;
      const eligible = candidates.filter(
        (t) =>
          Number(t.fee) >= this.networkFeeRate * t.sizeBytes &&
          this.wallMs - t.wallMs >= this.inclusionDelayMs,
      );
      if (eligible.length === 0) continue;
      // Highest fee wins the nonce; ties go to the earliest signature.
      const winner = eligible.reduce((a, b) => (b.fee > a.fee ? b : a));
      this.settle(winner);
    }
  }

  /** Mines the incumbent at `nonce` right now (the "confirmed while bumping" race). */
  private mineNow(nonce: string): void {
    const candidates = (this.pending.get(nonce) ?? []).filter((t) => t.status === 'pending' && !t.superseded);
    if (candidates.length === 0) return;
    const winner = candidates.reduce((a, b) => (b.fee > a.fee ? b : a));
    this.settle(winner);
  }

  private settle(tx: SignedCall): void {
    const minedChainSec = this.chainSecAt(this.wallMs);
    tx.minedAtWallMs = this.wallMs;
    tx.minedChainSec = minedChainSec;
    // The routers reject a call whose `(optional uint)` deadline is behind
    // stacks-block-time: ERR_DEADLINE_PASSED (u5009) shows as an abort.
    tx.status =
      tx.deadlineSec !== undefined && tx.deadlineSec < minedChainSec ? 'abort_by_response' : 'success';
    for (const other of this.pending.get(tx.nonce) ?? []) {
      if (other !== tx && other.status === 'pending') other.superseded = true;
    }
    this.pending.delete(tx.nonce);
  }

  // ---- fixture payloads ------------------------------------------------------

  private balances(): unknown {
    const tokens: Record<string, { balance: string; total_sent: string; total_received: string }> = {};
    for (const [id, balance] of Object.entries(FIXTURE.balances)) {
      tokens[id] = { balance: String(balance), total_sent: '0', total_received: String(balance) };
    }
    return { stx: { balance: String(FIXTURE.stx) }, fungible_tokens: tokens };
  }
}

// ---- BFF fixtures ------------------------------------------------------------

export const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
export const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const SBTC = 'SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token';
const USDCX = 'SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx';
/** Unsigned bin id of the pool's active bin. */
export const ACTIVE_BIN = 500;
/** Bins our wallet owns; 21 bins is a full curve (half-width 10) around the active bin. */
export const OWNED_BINS = Array.from({ length: 21 }, (_, i) => ACTIVE_BIN - 10 + i);
/** Stored price of one bin step (1e8 scaling), ~90k USDCx per sBTC. */
const BIN_PRICE = '9000000000000';

const FIXTURE = {
  stx: 100_000_000,
  balances: {
    [`${SBTC}::sbtc-token`]: 1_000_000,
    [`${USDCX}::usdcx-token`]: 1_000_000_000,
  } as Record<string, number>,
};

const quotes = (): unknown => ({
  pool_id: POOL,
  token_x: SBTC,
  token_y: USDCX,
  bin_step: 10,
  active_bin: ACTIVE_BIN,
  pool_status: true,
  x_protocol_fee: 25,
  x_provider_fee: 25,
  x_variable_fee: 0,
  y_protocol_fee: 25,
  y_provider_fee: 25,
  y_variable_fee: 0,
  pool_token: POOL,
  core_address: 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD',
});

// A ladder wide enough for the swap estimate to walk: bins 480..520.
const bins = (): unknown => ({
  success: true,
  pool_id: POOL,
  bins: Array.from({ length: 41 }, (_, i) => {
    const binId = ACTIVE_BIN - 20 + i;
    return {
      bin_id: binId,
      reserve_x: String(5_000_000 + i * 1000),
      reserve_y: String(45_000_000_000),
      price: BIN_PRICE,
      liquidity: String(100_000_000 + i),
    };
  }),
});

const userBins = (): unknown => ({
  bins: OWNED_BINS.map((binId) => ({
    bin_id: binId,
    userShares: '50000000',
    userLiquidity: '50000000',
    liquidity: '100000000',
    reserve_x: '5000000',
    reserve_y: '45000000000',
  })),
});
