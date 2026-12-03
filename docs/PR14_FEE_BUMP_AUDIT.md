# Independent Audit of PR #14 (`49d5276`): Fee-Bump Deadline Re-Stamping & Large-Withdrawal Recurrence

**Tested commits:** `ea8e689` (pre-fix) vs. `a447820` (`main`, containing PR #14 merge `49d5276`)  
**Suite:** `test/feeBumpDeadlineAudit.test.ts` (10 deterministic simulated-clock tests, 0 network calls, 0 live signing)

## 1. What PR #14 Fixed (Verified Red on `ea8e689`, Green on `a447820`)

Before `49d5276`, `prepareAddLiquidity*`, `prepareWithdrawLiquidity`, and `prepareSwap` stamped `(some u<deadline>)` once at prepare time (`T0 + 120s`), while `submitWithConfirmation` waited `TX_CONFIRMATION_TIMEOUT_MS` (`120s`) before signing bump 1. Every RBF replacement (`0.075`, `0.1125`, `0.15 STX`) therefore went out at `t >= T0 + 122s` carrying an already-expired `T0 + 120s` deadline and could only fail on-chain with `ERR_DEADLINE_PASSED (err u5009)`.

Driving the real `submitWithConfirmation` loop across **add-liquidity (`v7`)**, **swap (`v6`)**, **small (2-bin) withdrawal**, and **large (31-bin) withdrawal**, plus four edge-case suites, confirms that on `a447820`:
- Every signature (initial + bumps 1–3) carries `deadline = Math.floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS`.
- `nonce`, token amounts, slippage bounds (`min-dlp`, `min-received`, per-bin & total `min-x`/`min-y`), `active-bin-tolerance`, `postConditions`, `postConditionMode`, and the `MAX_TX_FEE_USTX` ceiling (`150,000 uSTX`) remain byte-identical across all four broadcasts.
- In-flight original confirmations (both during `pollOutcome` and via `BadNonce` `recheck` on resubmit), transient Hiro status 5xx errors, clock-skew bounds, and early `timeout_max_fee` cap exhaustion each settle to **exactly one terminal `SubmitResult`**.
- Running the exact same `test/feeBumpDeadlineAudit.test.ts` unmodified against `ea8e689` fails **10 / 10 tests** (`expected 1796320920n to be 1796321042n`) and passes **10 / 10 tests** on `a447820`.

## 2. Does the Problem Still Recur on Larger Withdrawals After PR #14 — and Why?

**Yes — not because `withFreshDeadline` fails to update `functionArgs` (all 4 broadcasts on a 31-bin withdrawal get fresh deadlines), but because of three concrete size, mempool, and BFF-tail interactions:**

1. **Flat Whole-Tx Fee Cap vs. Multi-Bin Byte Bloat (`11.8x–13.9x` Fee-Rate Dilution) + Un-Evicted Bump 3 Mining Past `T_bump3 + 120s`:**
   `estimateFee()` (`src/wallet.ts:163-204`) reads whole-transaction `tx_simple_fee_averages.contract_call` and clamps to `[50_000, 150_000] uSTX` **regardless of serialized byte length**. In `buildWithdrawLiquidityCall` (`src/liquidity.ts:387-416`), each bin adds both a position tuple (repeating `pool-trait`) and a `NonFungiblePostCondition`. Measuring real `stacks-tx-v7` serialized payloads:

   | Withdrawal Size | Post-Conditions | Serialized Bytes | Rate @ `0.05 STX` | Rate @ `0.15 STX` Cap |
   |---|---:|---:|---:|---:|
   | 1 bin | 4 | **908 B** | `55.1 uSTX/B` | **`165.2 uSTX/B`** |
   | 13 bins (`sbtc` default) | 16 | **4,820 B** | `10.4 uSTX/B` | **`31.1 uSTX/B`** |
   | 27 bins (`stx` default) | 30 | **9,384 B** | `5.3 uSTX/B` | **`16.0 uSTX/B`** |
   | 31 bins (wide curve) | 34 | **10,688 B** | `4.7 uSTX/B` | **`14.0 uSTX/B`** |
   | 37 bins (`stx` max width) | 40 | **12,644 B** | `4.0 uSTX/B` | **`11.9 uSTX/B`** |

   Stacks miners order the mempool by **`uSTX/byte`**. During congestion where `30–50 uSTX/B` clears within 1–2 bumps, a 1-bin withdrawal confirms easily at `120–165 uSTX/B`, whereas a 27–37 bin withdrawal is stuck at `11.9–16.0 uSTX/B` even at `MAX_TX_FEE_USTX`. At `t ≈ 480s`, `submitWithConfirmation` returns `status: 'timeout'`, **leaving bump 3 (`0.15 STX`, `deadline = T_bump3 + 120s ≈ T0 + 480s`) live and un-cancelled in the mempool**. When congestion later clears (`stacks-block-time > T0 + 480s`), miners include bump 3 and `dlmm-liquidity-router-v-1-2` aborts with the exact same **`ERR_DEADLINE_PASSED (err u5009)`** while charging `0.15 STX`.

2. **Frozen Prepare-Time `min-x`/`min-y` & `Deny` Inflow Post-Conditions Across an 8-Minute Window:**
   `withFreshDeadline` refreshes only `deadline`; per-bin `min-x-amount`/`min-y-amount` (`50 bps` tolerance) and pool inflow post-conditions stay pinned to `T0` reserves. Across an ~8-minute multi-bump window, modest active-bin movement shifts X/Y bin composition across a wide curve and aborts late replacements with `ERR_MINIMUM_X/Y_AMOUNT (u5002/u5003)` or `abort_by_post_condition`.

3. **Silent Tail-Bin Drop in `prepareWithdrawLiquidity` When BFF v2 Returns `liquidity: null` (`src/liquidity.ts:918-941`):**
   `AGENTS.md` notes BFF v2 returns `liquidity: null` in low-liquidity tail bins. `prepareAddLiquidity*` calls `resolveBinShares` (`get-total-supply` fallback), and `deployedPositionValue` falls back to `ub.liquidity`, but `prepareWithdrawLiquidity` maps `toBig(pb.liquidity)` -> `0n`, causing `calcWithdrawAmounts` to return `0n` and silently omit tail bins from large withdrawals.

## 3. Residual Gaps PR #14 Still Misses

- **No byte-scaled fee floor/ceiling** (e.g. scaling `baseFee` / `MAX_TX_FEE_USTX` by `tx.serializeBytes().byteLength`) for multi-bin liquidity calls.
- **No post-timeout reconciliation or cancellation** for the final un-evicted `0.15 STX` RBF tx still sitting in the mempool when `submitWithConfirmation` returns `timeout` / `timeout_max_fee`.
- **Host wall-clock vs. `stacks-block-time` skew:** `txDeadline()` uses local `Date.now()`; if host NTP lags chain block time by `> TX_DEADLINE_SECONDS` (or `> remaining margin`), every re-stamped bump still aborts with `u5009`.
- **Early `timeout_max_fee` exit:** When `estimateFee()` starts near `MAX_TX_FEE_USTX` (e.g. `120,000 uSTX`), bump 1 hits `150,000` and bump 2 exits immediately (`bumped <= fee`), cutting the retry window from 8 minutes to 4 minutes.
