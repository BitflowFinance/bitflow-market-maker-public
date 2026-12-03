# PR #14 Fee-Bump Deadline Verification Summary

**Pinned commits verified (local simulated clock, zero live signing or broadcasts):**
- **Pre-fix (`ea8e689`):** `npx vitest run test/feeBumpDeadlineVerification.test.ts` — **9 failed, 4 passed (13 total)** (`exit 1`). Every fee-bumped broadcast re-signed the original `T0 + 120s` deadline, failing `assertSignatureInvariants` and aborting on-chain with `ERR_DEADLINE_PASSED` (`u5009`) once `chainTimeSec > T0 + 120s` (only the 4 single-broadcast baseline/residual-gap tests pass because no bump is signed).
- **PR #14 (`49d5276`) & `main` (`a447820`):** `npx vitest run test/feeBumpDeadlineVerification.test.ts` — **13 passed (13 total)** (`exit 0`); `npm run typecheck` and `npm run build` pass.

## Coverage Verified (`test/feeBumpDeadlineVerification.test.ts`)
1. **Original + 3 RBF fee bumps (`0.05 -> 0.075 -> 0.1125 -> 0.15 STX`)** across:
   - `add-relative-liquidity-same-multi` (`broadcastLiquidity`),
   - `swap-x-for-y-simple-range-multi` (`signAndBroadcast`),
   - Small withdrawal (`1` bin, `withdraw-liquidity-same-multi`),
   - Large withdrawal (`27` bins matching `stx-usdcx-curve` `halfWidth=13`, plus `37` bins for cap exhaustion).
2. **Invariants across every signature:** `deadline === Math.floor(signWallMs / 1000) + TX_DEADLINE_SECONDS`, `nonce` unchanged, non-deadline `functionArgs` (amounts, slippage floors, step limits) unchanged, `postConditions` and `postConditionMode` unchanged, and `fee <= MAX_TX_FEE_USTX`.
3. **Concurrency, failure & boundary cases (zero duplicate terminal outcomes):**
   - Original or bump 1 confirming while the next bump is in flight (`ConflictingNonceInMempool` / `BadNonce` triggers `pollOutcome` recheck -> resolves `ok: true, status: 'success'`; bump 1 confirms under PR #14's refreshed deadline whereas `ea8e689` aborts with `ERR_DEADLINE_PASSED` `u5009`).
   - Transient status lookup errors (`503` -> `getTransaction` returns `null`) across polls before recovery.
   - Moderate forward chain clock skew (`+60s < 120s` TTL) succeeds across all 3 bumps.
   - Fee cap exhaustion (`100k -> 150k` stops with `timeout_max_fee` at `bumps: 1`; `150k` base stops at `bumps: 0`; 3 bumps stop with `timeout`).

## Does the deadline problem recur on a larger withdrawal after PR #14?
**At the signing layer (`withFreshDeadline` + `broadcastLiquidity`), no:** `buildWithdrawLiquidityCall` sets `deadlineArgIndex = functionArgs.length - 1` regardless of bin count (`1`, `27`, or `37` bins), and `broadcastLiquidity` re-stamps `deadline = signTime + TX_DEADLINE_SECONDS` on every bump.

**Why larger withdrawals still fail or hit `ERR_DEADLINE_PASSED` in production (what PR #14 still misses):**
1. **Unscaled flat fee vs multi-bin tx size/cost:** A 27-bin withdrawal serializes 27 Clarity tuples and ~30 post-conditions (~4–6x larger bytes and higher Clarity runtime cost than a 1-bin add/swap), yet `estimateFee()` uses flat per-tx `tx_simple_fee_averages.contract_call` and `.env.stx.example` caps `MAX_TX_FEE_USTX=150000`. Lower fee-per-byte causes slower confirmation and frequent `timeout` / `timeout_max_fee`.
2. **Sign-to-poll latency gap (`test` pinned):** `withFreshDeadline` stamps `deadline` *before* `makeContractCall` and `broadcastTransaction` (up to `STACKS_CALL_TIMEOUT_MS = 30s`), while `submitWithConfirmation` starts `TX_CONFIRMATION_TIMEOUT_MS` (120s) *after* `submit()` returns. If broadcast takes `Δt` seconds, the prior tx's deadline expires `Δt` seconds before the next bump fires—so a slow tx mined in `[120s, 120s + Δt]` aborts with `ERR_DEADLINE_PASSED (u5009)`.
3. **Wall-clock vs `stacks-block-time` skew (`test` pinned):** `txDeadline()` uses local `Date.now()` with no chain-time anchor; if `stacks-block-time` is ahead of local wall time by `>= TX_DEADLINE_SECONDS`, even freshly stamped signatures arrive expired on-chain.
4. **Short RBF-failure recheck window:** In `src/wallet.ts:293`, the `catch` block polls for only `TX_POLL_INTERVAL_MS * 2` (`10s` default) while `getTransaction` retries 404/network errors up to `1s + 2s + 4s = 7s` per `txId`, which can return `rbf_resubmit_failed` before the confirmed original is indexed.
5. **Null ladder liquidity on outer bins (separate withdrawal sizing note):** `prepareWithdrawLiquidity` (`src/liquidity.ts:921`) reads `toBig(pb.liquidity)` without `resolveBinShares`, so outer bins with `null` ladder liquidity evaluate to `0n` and are skipped.
