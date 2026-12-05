# Independent Verification of PR #14 (Fee-Bump Deadline Fix)

- **Commits verified:** `ea8e689` (pre-PR #14), `49d5276` (PR #14 merge), `a447820` (`main` HEAD)
- **Verification suite:** [`test/feeBumpDeadline.verify.test.ts`](../test/feeBumpDeadline.verify.test.ts) (21 simulated-clock / simulated-chain tests covering builders and all end-to-end `primitives.*` router paths; `globalThis.fetch` stubbed to guarantee zero live network calls and zero live signing)
- **Red / Green proof:** **21/21 FAIL** on `ea8e689` (all genuine deadline/`u5009` assertion failures, no missing-export crashes) → **21/21 PASS** on `49d5276` and `a447820`; full repo check passes (`npm test`: 251/251, `npm run typecheck`, `npm run build`).

---

## 1. Verdict on PR #14

PR #14 (`49d5276`) **correctly fixes the stale-deadline bug across all four call classes** driven through `submitWithConfirmation`:

- **Add-liquidity** (single-bin and 5-bin shaped, `stacks-tx-v7` via `broadcastLiquidity`, `src/liquidity.ts:438-464`)
- **Swap** (`swap-x-for-y-simple-range-multi` and `swap-y-for-x-simple-range-multi`, `@stacks/transactions` v6 via `signAndBroadcast`, `src/wallet.ts:339-366`)
- **Small withdrawal** (2 bins, `stacks-tx-v7`)
- **Large withdrawal** (37 bins / `1e12` shares per bin, `stacks-tx-v7`)

On every broadcast (original + 3 RBF bumps at `0.05 → 0.075 → 0.1125 → 0.15 STX`), `withFreshDeadline` (`src/wallet.ts:331-337`) replaces only the trailing `(optional uint)` deadline argument with `Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS`. Verified byte-for-byte via `cvToHex` and wire post-condition serialization: `nonce`, amounts, bin tuples, slippage bounds (`min-dlp`, `max-*-liquidity-fee`, `activeBinTolerance`, `minReceived`, `maxSteps`, `min-x-amount`, `min-y-amount`, `totalMinX`, `totalMinY`), `postConditions`, `postConditionMode`, and `MAX_TX_FEE_USTX` remain invariant, and the caller's `call.functionArgs` array is never mutated in place.

---

## 2. Why `ERR_DEADLINE_PASSED` (`u5009`) Can Still Recur on Large Withdrawals

The recurrence on large withdrawals is **not** a bug in PR #14's re-stamping logic — large withdrawals use the exact same `deadlineArgIndex` path (`src/liquidity.ts:426,448`). It recurs because **flat fee-rate starvation** collides with a **zero-slack confirmation/deadline window**:

1. **Flat per-tx fee estimation starves multi-bin withdrawals.**
   `estimateFee()` (`src/wallet.ts:163-204`) reads flat per-tx `contract_call` averages (`.env.sbtc.example:34-37` and `.env.stx.example:40-43` set `FEE_MEMPOOL_PERCENTILE=p25`, `MIN=50,000`, `MAX=150,000 uSTX`) and never scales by serialized byte length or Clarity execution cost. Meanwhile, `buildWithdrawLiquidityCall` (`src/liquidity.ts:377-430`) emits all owned bins in a single monolithic transaction, adding **328 bytes per bin** (`178 B` 5-field Clarity tuple + `150 B` NFT maybe-sent post-condition):

   | Withdrawn Bins (Profile) | Args + PCs (`v7` wire bytes) | PCs | Rate @ `0.05 STX` | Rate @ `0.15 STX` Cap |
   | --- | ---: | ---: | ---: | ---: |
   | 1 bin (minimal) | `752 B` | 4 | `66.5 uSTX/B` | `199.5 uSTX/B` |
   | 2 bins (small) | `1,080 B` | 5 | `46.3 uSTX/B` | `138.9 uSTX/B` |
   | 11 bins (`CURVE_HALF_WIDTH_BINS=5`) | `4,032 B` (`5.4×`) | 14 | `12.4 uSTX/B` | `37.2 uSTX/B` |
   | 31 bins (`CURVE_MAX_HALF_WIDTH_BINS=15`) | `10,592 B` (`14.1×`) | 34 | `4.7 uSTX/B` | `14.2 uSTX/B` |
   | 37 bins (`.env.stx.example` max `±18`) | **`12,560 B` (`16.7×`)** | **40** | **`4.0 uSTX/B`** | **`11.9 uSTX/B`** |

   Even at bump #3's `0.15 STX` cap, a 37-bin withdrawal pays **`5.6×` less fee-per-byte** than an unbumped 1-bin withdrawal at `0.05 STX`, while also consuming far more Clarity read/write/runtime budget. Under normal congestion it queues past 120s across every bump.

2. **Zero slack (`TX_DEADLINE_SECONDS === TX_CONFIRMATION_TIMEOUT_MS === 120s`) + poll overshoot.**
   Defaults set both windows to 120s (`src/config.ts:215,263`). A tx signed at $t$ expires at $t + 120\text{s}$ — the exact moment `pollOutcome` (`src/wallet.ts:229,267`) gives up. Because `pollOutcome` queries all candidate `txIds` sequentially (`src/wallet.ts:230-235`, including already-superseded `dropped_replace_by_fee` txs) and `fetchJson` has no `AbortController` timeout (`src/stacks.ts:132-151`) with 3 exponential retries (`1s + 2s + 4s = 7s` per failed lookup, `src/stacks.ts:15-27`), the loop overshoots 120s. Once bump #3 (or an unrevoked earlier bump still in a miner's block template) is mined after $t + 120\text{s}$, the router aborts with `ERR_DEADLINE_PASSED (u5009)` while charging the bumped fee.

---

## 3. What PR #14 Still Misses (Code-Verified Residual Gaps)

| Gap | Code Location | Observed Behavior |
| --- | --- | --- |
| **Wall-clock vs. `stacks-block-time` skew** | `src/wallet.ts:319-320` | `txDeadline()` reads only local `Date.now()`. If chain time leads host wall clock by `s > 0`, effective TTL shrinks to `120 - s`; if `s >= 120s`, every freshly stamped bump is already expired at broadcast (`u5009`). |
| **Status lookup outage masks confirmed tx** | `src/wallet.ts:206-216, 286-298` | `getTransaction` swallows all errors to `null`. An outage spanning the confirmation window and the `2 * TX_POLL_INTERVAL_MS` (`10s`) `BadNonce` re-check reports a confirmed `tx0` as `{ ok: false, status: 'rbf_resubmit_failed' }`. |
| **Fee & bump misattribution on earlier-tx confirm** | `src/wallet.ts:269, 279, 295` | `fee` is overwritten with `bumped` before `submit(fee)` runs. If `tx0` (`0.05 STX`) confirms mid-bump or via `BadNonce` re-check, `SubmitResult` returns the bumped fee (`0.075 STX`) and `bumps: 1`, skewing `feesPaidUstx` metrics (`src/primitives.ts:52`, `src/mm.ts:220`). |
| **Redundant polling & no post-timeout recheck** | `src/wallet.ts:225-239, 271-278` | `pollOutcome` continues querying `dropped_replace_by_fee` txIds on every round (4× calls on bump #3) and exits immediately on `timeout` / `timeout_max_fee` without a final status check. |
| **Preflight only checks base fee** | `src/wallet.ts:389-393` | Verifies `balances.stx >= baseFee` rather than `MAX_TX_FEE_USTX`, allowing bump #1 to fail with insufficient STX. |
| **Null `liquidity` bins skipped on withdraw** *(adjacent)* | `src/liquidity.ts:918-941` | Unlike `prepareAddLiquidity` (`resolveBinShares`), `prepareWithdrawLiquidity` reads `toBig(pb.liquidity)` directly; bins with `null` ladder liquidity compute `0n` and are silently dropped. |

---

## 4. Recommended Follow-Ups

1. **Decouple deadline from confirmation timeout:** Give `TX_DEADLINE_SECONDS` positive slack over `TX_CONFIRMATION_TIMEOUT_MS` (e.g. `240s`–`300s` vs. `120s` timeout) and anchor deadlines to `Math.max(Math.floor(Date.now() / 1000), lastKnownChainBlockTimeSec) + TX_DEADLINE_SECONDS`.
2. **Scale fees or chunk large withdrawals:** Scale `estimateFee()` (and raise/scale the withdraw fee ceiling) by serialized tx byte length / bin count, or batch withdrawals to `<= 10–12` bins per call.
3. **Fix per-tx fee tracking & poll hygiene in `src/wallet.ts`:** Map `txId -> fee` so `SubmitResult.fee` reflects the tx that actually confirmed; stop re-polling txIds once `dropped_replace_by_fee` is seen; add an `AbortController` timeout to `fetchJson` (`src/stacks.ts:132-151`); distinguish RPC errors from `pending` in `getTransaction`.

---

## 5. Verification Coverage & Reproducibility

```bash
# Against main (a447820) or PR #14 merge (49d5276): 21/21 PASS
npx vitest run test/feeBumpDeadline.verify.test.ts --reporter=verbose

# Full repo checks on main (a447820): 251/251 PASS
npm test && npm run typecheck && npm run build

# Red-before proof on ea8e689 (exact same test file, unmodified, fully offline): 21/21 FAIL
git worktree add --detach /tmp/check-ea8e689 ea8e689
ln -s "$PWD/node_modules" /tmp/check-ea8e689/node_modules
cp test/feeBumpDeadline.verify.test.ts /tmp/check-ea8e689/test/
(cd /tmp/check-ea8e689 && ./node_modules/.bin/vitest run test/feeBumpDeadline.verify.test.ts --reporter=verbose)
git worktree remove --force /tmp/check-ea8e689
```
