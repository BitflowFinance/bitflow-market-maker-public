# Independent Verification: PR #14 Fee-Bump Deadline Fix

**Commits verified:** `ea8e689` (pre-PR #14 baseline) vs `a447820d9a484768650f65116fc4d59f0912b7a5` (`main`, containing PR #14 merge commit `49d5276`).  
**Test suite added:** `test/feeBumpDeadlineVerification.test.ts` (9 simulated-clock scenarios; offline mocked `@stacks/transactions`, `stacks-tx-v7`, and `src/stacks:fetchJson` — zero network calls, zero signing/broadcasts).

---

## 1. Red-Before / Green-After Results

| Scenario | Pre-PR #14 (`ea8e689`) | Post-PR #14 (`a447820`) | Verified Invariants |
| :--- | :---: | :---: | :--- |
| `add-liquidity` (orig + 3 bumps) | **RED** (bump 1–3 carry stale `T0+120s`) | **GREEN** (all 4 signs `signTime+120s`) | `nonce`, `x/y/min-dlp`, `activeBinTolerance`, `postConditions`, `fee <= MAX_TX_FEE_USTX` |
| `swap` (orig + 3 bumps) | **RED** | **GREEN** | `nonce`, `amountIn`, `minReceived`, `maxSteps`, `postConditions`, `fee cap` |
| Small withdrawal (1 bin) | **RED** | **GREEN** | `nonce`, bin `amount`, `min-x/min-y`, `totalMinX/Y`, `postConditions`, `fee cap` |
| Large withdrawal (21 bins via `prepareWithdrawLiquidity`) | **RED** | **GREEN** (simulated router accepts bump 3) | All 21 bin args, 24 post-conditions, `nonce`, slippage mins, `fee cap` |
| Original confirms while bump in flight (`poll` & `BadNonce`) | **RED** (in-flight bump used expired deadline) | **GREEN** (0 duplicate outcomes) | Bump signed fresh deadline; single terminal `ok: true` on original `txId` |
| Transient status lookup failures (5× HTTP error -> recovery) | **RED** | **GREEN** (0 duplicate outcomes) | `getTransaction` catches errors; bump 1 re-stamps & settles once |
| Wall-vs-chain clock skew (`+30s` moderate / `+130s` severe) | **RED** | **GREEN** (`+30s` passes; `+130s` exposes wall-clock gap) | Demonstrates exact `Date.now()` vs `stacks-block-time` failure threshold |
| Fee-cap exhaustion (`MAX_TX_FEE_USTX = 150,000`) | **RED** | **GREEN** (halted cleanly `timeout_max_fee`) | Final clamped bump carries fresh deadline; never exceeds cap; 0 duplicates |

- **Pre-fix (`ea8e689`):** `npx vitest run test/feeBumpDeadlineVerification.test.ts` → **9 failed / 9** (`1` test file failed).
- **Post-fix (`a447820`):** `npm test` → **239 passed / 239** (`19` files); `npm run typecheck` → pass; `npm run build` → pass.

---

## 2. Why Larger Withdrawals Can Still Fail After PR #14

**Code-path confirmation:** Both small (1-bin) and large (multi-bin) DLMM withdrawals flow through `buildWithdrawLiquidityCall` (`src/liquidity.ts:377–430`) and `broadcastLiquidity` (`src/liquidity.ts:438–464`), which applies `withFreshDeadline` identically regardless of bin count (including `cashout.ts:withdrawAll`). By contrast, `sbtcWithdraw.ts` and `usdcxWithdraw.ts` do not pass a router deadline argument.

However, four concrete reliability mechanisms explain why large withdrawals still experience deadline/timeout failures in live operation:

1. **Fee sizing is unscaled by transaction size / Clarity runtime cost (`src/wallet.ts:163–204`):** `estimateFee()` picks a global mempool percentile without multiplying by serialized byte length or Clarity execution cost. A 21-bin withdrawal carries 21 tuple entries and 24 post-conditions (21 NFT `maybe-sent` + DLP + 2 token inflows), yielding a lower fee-rate per byte/runtime unit than single-bin txs — making it stall first, exhaust `TX_MAX_FEE_BUMPS` / `MAX_TX_FEE_USTX`, and time out.
2. **Zero confirmation buffer (`TX_CONFIRMATION_TIMEOUT_MS == TX_DEADLINE_SECONDS == 120s`) + local wall-clock deadlines (`src/wallet.ts:319–320`):** `txDeadline()` uses local `Date.now() + 120s`, not chain `stacks-block-time`. Because Stacks block production is bursty and `stacks-block-time` can lead local wall time, a large withdrawal waiting near the 120s confirmation boundary or mined during a block burst still trips `ERR_DEADLINE_PASSED` (`u5009`) once skew + queue latency exceed 120s (pinned by Test 8B).
3. **Sequential `txIds` polling shrinks the remaining window (`src/wallet.ts:225–239`):** `pollOutcome` checks each candidate `txId` sequentially inside a shared `deadlineMs` loop. After 2–3 bumps (`3–4` candidate IDs), sequential Hiro API latency eats into the poll window, delaying confirmation detection and triggering late/unnecessary bumps near expiry.
4. **Frozen slippage bounds + masked lookup/accounting edge cases (`src/wallet.ts:206–216, 253–300`):** Across up to ~8 minutes of bumps, `min-x/min-y` remain pinned to `T0` while `getTransaction` swallows HTTP/RPC lookup errors into `null` (indistinguishable from `'pending'`) and `submitWithConfirmation` returns the last *bumped* `fee`/`bumps` even when an earlier tx won the nonce race or the bump itself threw `ConflictingNonceInMempool`.
