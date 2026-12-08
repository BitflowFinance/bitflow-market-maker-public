# Independent Verification of PR #14 (`49d5276`): Fee-Bump Deadline Re-Stamping

- **Pinned commits tested:** pre-fix `ea8e689` vs. `main` at `a447820` (includes PR #14 merge `49d5276`)
- **Test suite:** [`test/feeBumpDeadlineAudit.test.ts`](../test/feeBumpDeadlineAudit.test.ts) — 14 deterministic simulated-clock tests, zero network, zero live signing/broadcasts
- **Verification commands:** `npx vitest run test/feeBumpDeadlineAudit.test.ts`, `npm test`, `npm run typecheck`, `npm run build`

---

## 1. Verdict on PR #14

PR #14 (`49d5276`) **works as intended for deadline re-stamping across every router path** (`prepareAddLiquidity`, `prepareShapedAddLiquidity`, `prepareSwap`, small 1-bin and large 15-bin `prepareWithdrawLiquidity`). On `main` (`a447820`), `broadcastLiquidity` (v7) and `signAndBroadcast` (v6) invoke `withFreshDeadline()` on every signature attempt (original + 3 RBF bumps), setting `deadline = Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS` without mutating `call.functionArgs`, while keeping `nonce`, contract/function, amounts, slippage floors (`minDlp`, `minReceived`, `minX`/`minY`, `totalMinX`/`totalMinY`, `activeBinTolerance`), `postConditions`, and `postConditionMode` byte-for-byte invariant and enforcing a monotonic fee schedule capped at `MAX_TX_FEE_USTX`.

On pre-fix `ea8e689`, running the **exact same unmodified test file** produces **8 failures** across all 4 operation paths (`expected 1795089720 to be 1795089842`, and bump-3 large withdrawal mining as `abort_by_response` / `u5009` instead of `success`). On `a447820`, all **14/14 tests pass**.

---

## 2. Why Larger Withdrawals Can Still Recur as `ERR_DEADLINE_PASSED (u5009)` After PR #14

At the deadline-stamping layer, a 15-bin withdrawal and a 1-bin withdrawal behave **identically** (`buildWithdrawLiquidityCall` sets `deadlineArgIndex = 5`, re-stamped identically by `broadcastLiquidity`). However, **larger withdrawals can still hit `ERR_DEADLINE_PASSED (u5009)` in live operation after PR #14** due to three compounding mechanisms proven by our simulated-clock tests:

1. **Zero safety margin between `TX_DEADLINE_SECONDS` (`120s`) and `TX_CONFIRMATION_TIMEOUT_MS` (`120,000ms`), combined with poll/RPC overshoot (`src/wallet.ts:229–237`, `src/config.ts:215,263`):**
   - `pollOutcome` loops `while (Date.now() < deadlineMs)` and sleeps `TX_POLL_INTERVAL_MS` (`5s`) *after* each poll pass (plus per-candidate `fetchJson` RTT). When attempt `k` stays pending, bump `k+1` is not broadcast until `T_sign_k + 120s + (1..6s+)` — **after** attempt `k`'s deadline (`T_sign_k + 120s`) has already expired.
   - Multi-bin `withdraw-liquidity-same-multi` transactions carry `N` bin tuples and `3 + N*(2*buffer+1)` post-conditions (e.g., 18 PCs for 15 bins), consuming far higher Clarity execution cost than a 1-bin call while `estimateFee()` bids the flat `tx_simple_fee_averages.contract_call` median (`src/wallet.ts:169–174`). Because Stacks miners prioritize by **fee-per-cost**, large withdrawals are disproportionately likely to remain pending into the `[120s, 125s+]` poll-overshoot gap (or after bump 3 exhausts) and mine expired as `abort_by_response (err u5009)` — **even with zero clock skew** (proven in test #10).
2. **Wall-clock vs. chain-time (`stacks-block-time`) skew (`src/wallet.ts:319–320`):**
   - `txDeadline()` uses host `Date.now()` with no chain-time anchor. Any positive chain-ahead skew `Δ > 0` shrinks effective on-chain headroom to `120 - Δ` seconds while the RBF timer still waits `120s`, opening a `[120 - Δ, 120]` dead zone on every attempt where a slow large withdrawal mines as `u5009` before bump 1 even fires (proven in test #9 with `Δ = +30s`).
3. **Unresolved outer-bin truncation in `prepareWithdrawLiquidity` (`src/liquidity.ts:918–941`) — bonus finding:**
   - Unlike `prepareAddLiquidity` (`resolveBinShares`, L536) and `deployedPositionValue` (`ub.liquidity ?? pb?.liquidity`, L662), `prepareWithdrawLiquidity` reads only `toBig(pb.liquidity)` from the ladder. Under BFF v2, low-liquidity outer bins return `pb.liquidity: null`, which `toBig` turns into `0n`, causing `calcWithdrawAmounts` to silently drop those bins from a large multi-bin withdrawal (proven in test #13).

---

## 3. Additional Residual Gaps Found in `submitWithConfirmation`

- **Over-reported fee/bumps on confirmation-in-the-gap (`src/wallet.ts:294–296`):** When `tx0` confirms while bump 1's broadcast fails (`BadNonce`), `submitWithConfirmation` recovers `tx0` cleanly with **zero duplicate terminal outcomes**, but returns the un-broadcast bumped `fee` and `bumps: bump + 1` instead of `tx0`'s actual fee and bump index — skewing `feesPaidUstx` metrics (proven in test #6).
- **Status-lookup outage indistinguishable from mempool congestion (`src/wallet.ts:206–216,229–237`):** `getTransaction` collapses HTTP/network errors into `null`, so a transient Hiro API outage spanning `120s` triggers unnecessary RBF fee escalations up to `MAX_TX_FEE_USTX` (proven in test #8).
- **Recommended minimal follow-ups:** (1) Default `TX_DEADLINE_SECONDS` to at least `TX_CONFIRMATION_TIMEOUT_MS / 1000 + 60` (e.g., `180s`–`240s`) or stamp `max(wallSec, lastChainBlockTimeSec) + TX_DEADLINE_SECONDS`; (2) track `feeByTxId` in `submitWithConfirmation` so `recheck` reports the winning tx's real fee; (3) fall back to `ub.liquidity` / `resolveBinShares` in `prepareWithdrawLiquidity`.

---

## 4. Red-Before (`ea8e689`) vs. Green-After (`a447820`) Summary

| Case | `ea8e689` (pre-fix) | `a447820` (`main` / PR #14) |
| --- | --- | --- |
| Add-liquidity (single + shaped) original + 3 bumps | **FAIL** (`1795089720 != 1795089842`) | **PASS** |
| Swap (v6 `signAndBroadcast`) original + 3 bumps | **FAIL** (`1795089720 != 1795089842`) | **PASS** |
| Small withdrawal (1 bin) original + 3 bumps | **FAIL** (`1795089720 != 1795089842`) | **PASS** |
| Large withdrawal (15 bins) original + 3 bumps | **FAIL** (`1795089720 != 1795089842`) | **PASS** |
| Large withdrawal bump 3 mines inside refreshed TTL | **FAIL** (`abort_by_response` / `u5009`) | **PASS** (`success`, 1 terminal outcome) |
| Original confirms during bump broadcast / after bump | PASS (0 dup outcomes) | **PASS** (0 dup outcomes; fee-reporting gap pinned) |
| Status lookup failure (transient recovery + persistent timeout) | **FAIL** (bumps carry stale deadline) | **PASS** (0 dup outcomes, fresh deadlines) |
| Clock skew (chain ahead `+30s` / behind `-45s`) & poll overshoot | **FAIL** (negative-skew bump 1 stale) | **PASS** (reproduces residual `+30s` & overshoot `u5009`) |
| Fee cap exhaustion (`base >= cap` & mid-loop clamp) | **FAIL** (mid-loop bump 1 stale) | **PASS** (`timeout_max_fee`, cap never exceeded) |
| BFF v2 null-liquidity outer bins & no-deadline passthrough | PASS | **PASS** (pins residual outer-bin skip) |
