# PR #14 Fee-Bump Deadline Verification

- **Pinned commit tested (fix):** `a447820` (`main` after PR #14 `49d5276`)
- **Pre-fix baseline tested:** `ea8e689` (`#13`, prior to PR #14)
- **Test suite:** `test/feeBumpDeadline.test.ts` (simulated chain clock, mocked signing & broadcast, zero network/keys/mainnet broadcasts)
- **Verification commands:** `npx vitest run test/feeBumpDeadline.test.ts`, `npm run typecheck`, `npm run build`

## Core Answer: Does the Stale-Deadline Bug Recur on a Larger Withdrawal?

**No — the prepare-time stale-deadline bug does not recur on a larger withdrawal in code after PR #14**, because `prepareWithdrawLiquidity` (`src/liquidity.ts:953`) calls `buildWithdrawLiquidityCall`, which records `deadlineArgIndex` (`src/liquidity.ts:426`), and `broadcastLiquidity` (`src/liquidity.ts:448`) calls `withFreshDeadline` on every original and replace-by-fee signature (`50,000 -> 75,000 -> 112,500 -> 150,000 uSTX`). Across both 1-bin (`small`) and 27-bin (`large`) withdrawals, `nonce`, per-bin `amount`/`minX`/`minY`, LP `postConditions`, `postConditionMode`, and fee ceiling remain invariant while each signature receives `deadline = floor(signTimeMs / 1000) + TX_DEADLINE_SECONDS`.

**Why larger withdrawals can still hit deadline / timeout failures in production after PR #14:**

1. **`txDeadline()` anchors to local `Date.now()`, not `stacks-block-time` (`src/wallet.ts:319-320`):** If host wall clock lags chain `stacks-block-time` by `>= TX_DEADLINE_SECONDS` (`120s`), every re-stamped broadcast STILL enters the mempool already expired (`deadline < stacks-block-time`) and reverts `ERR_DEADLINE_PASSED` (`u5009`) on-chain.
2. **Stale original `tx_0` stays polled in `txIds` with zero timeout margin (`src/wallet.ts:225-239, 260-285`):** Default `TX_DEADLINE_SECONDS` (`120`) equals `TX_CONFIRMATION_TIMEOUT_MS / 1000` (`120`), so `tx_0`'s deadline expires at the exact moment bump #1 is broadcast. `pollOutcome` keeps polling all `[tx_0, tx_1, ...]` ids; if a miner includes `tx_0` after `T0 + 120s`, `tx_0` aborts on-chain (`ERR_DEADLINE_PASSED`) and `pollOutcome` returns `ok: false` immediately even though bump `tx_1` carried a fresh deadline. (Excluding superseded txIds from terminal abort—or setting `TX_DEADLINE_SECONDS > TX_CONFIRMATION_TIMEOUT_MS / 1000`—would prevent this.)
3. **Larger multi-bin payload vs flat `MAX_TX_FEE_USTX` cap + frozen slippage (`src/liquidity.ts:387-429`, `248-250`):** A 27-bin full-curve withdrawal packs ~27 bin tuples + ~30 NFT post-conditions (several times larger byte payload than a 1-bin exit) yet competes under the identical flat `50,000 -> 150,000 uSTX` schedule (lower `uSTX/byte` priority -> more likely to exhaust bumps / cap as `timeout` or `timeout_max_fee`), while `minX`/`minY` slippage bounds remain frozen from `prepareWithdrawLiquidity` across the full ~8-minute RBF window.

## Red-Before (`ea8e689`) vs Green-After (`a447820`) Test Results

| Case (`test/feeBumpDeadline.test.ts`) | `ea8e689` (pre-PR #14) | `a447820` (post-PR #14) |
| --- | --- | --- |
| `add-liquidity`: original + 3 bumps, invariants held | **FAIL** (`1796558520n != 1796558642n`) | **PASS** |
| `swap`: original + 3 bumps, invariants held | **FAIL** (`1796558520n != 1796558642n`) | **PASS** |
| Small 1-bin withdrawal: original + 3 bumps, invariants held | **FAIL** (`1796558520n != 1796558642n`) | **PASS** |
| Large 27-bin withdrawal: original + 3 bumps, invariants held | **FAIL** (`1796558520n != 1796558642n`) | **PASS** |
| Large withdrawal confirms on bump #2 vs chain clock | **FAIL** (`ERR_DEADLINE_PASSED` on stale deadline) | **PASS** |
| Original confirms in flight (single terminal outcome) | PASS | **PASS** |
| Transient status lookup failure recovery | PASS | **PASS** |
| Residual gap: host clock lag >= TTL vs `stacks-block-time` | PASS (documents abort) | **PASS** |
| Residual gap: late mining of stale `tx_0` aborts active call | PASS (documents abort) | **PASS** |
| `MAX_TX_FEE_USTX` cap exhaustion (`timeout_max_fee`, `bumps=3` & `0`) | PASS | **PASS** |

### Raw Output — Baseline `ea8e689` (`5 failed | 6 passed`)
```text
 × re-stamps add-liquidity across original + 3 bumps while keeping nonce/amounts/slippage/PCs/fee cap fixed 16ms
   → expected 1796558520n to be 1796558642n
 × re-stamps swap across original + 3 bumps while keeping nonce/amounts/slippage/PCs/fee cap fixed 11ms
   → expected 1796558520n to be 1796558642n
 × re-stamps a small 1-bin withdrawal across original + 3 bumps without mutating minX/minY/LP PCs 7ms
   → expected 1796558520n to be 1796558642n
 × re-stamps a large 27-bin withdrawal across original + 3 bumps (re-stamp bug does not recur on large withdrawals) 10ms
   → expected 1796558520n to be 1796558642n
 × succeeds when a bumped large withdrawal mines against simulated chain clock without ERR_DEADLINE_PASSED 12ms
   → expected false to be true
 Test Files  1 failed (1) | Tests  5 failed | 6 passed (11)
```

### Raw Output — Pinned Fix `a447820` (`11 passed`)
```text
 ✓ re-stamps add-liquidity across original + 3 bumps while keeping nonce/amounts/slippage/PCs/fee cap fixed 12ms
 ✓ re-stamps swap across original + 3 bumps while keeping nonce/amounts/slippage/PCs/fee cap fixed 8ms
 ✓ re-stamps a small 1-bin withdrawal across original + 3 bumps without mutating minX/minY/LP PCs 7ms
 ✓ re-stamps a large 27-bin withdrawal across original + 3 bumps (re-stamp bug does not recur on large withdrawals) 9ms
 ✓ succeeds when a bumped large withdrawal mines against simulated chain clock without ERR_DEADLINE_PASSED 14ms
 ✓ original confirming while a bump is in flight resolves once with zero duplicate terminal outcomes 5ms
 ✓ recovers cleanly from transient status lookup failures (getTransaction throwing / returning null) 3ms
 ✓ documents residual failure mode: severe host clock lag behind stacks-block-time still causes expired deadlines 2ms
 ✓ documents residual failure mode: late mining of stale original tx_0 aborts even after bump tx_1 re-stamps 4ms
 ✓ stops cleanly at MAX_TX_FEE_USTX cap exhaustion with status=timeout_max_fee and zero cap overrun 8ms
 ✓ halts immediately with bumps=0 when baseFee already equals MAX_TX_FEE_USTX 3ms
 Test Files  1 passed (1) | Tests  11 passed (11)
```
