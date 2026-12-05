# PR #14 Fee-Bump Deadline Verification — Summary & Remaining Gaps

- **Pinned commits tested:**
  - **Pre-fix baseline:** `ea8e689` (`fix: name the BFF host and cause on fetch failures; refresh audited deps (#13)`)
  - **Post-PR #14 target:** `a447820` (`main`, containing PR #14 `49d5276`)
- **Test suite:** `test/feeBumpDeadlineVerification.test.ts` (12 tests, fully offline: deterministic simulated chain clock + mocked signing/broadcast + on-chain router check `(<= stacks-block-time deadline-time)` for `ERR_DEADLINE_PASSED` `u5009` / `u2012`)
- **Result:** **12/12 FAIL (RED)** on `ea8e689` -> **12/12 PASS (GREEN)** on `a447820` (`npm test`: 19 files / 242 tests pass; `npm run typecheck` & `npm run build` pass).

---

## 1. Verdict on Large Withdrawals: Does the Re-Stamping Bug Recur, and Why Do Reliability Notes Still See It?

**No — the re-stamping bug itself does NOT recur on large withdrawals.** Both single-bin (`1 bin`, 4 post-conditions) and large multi-bin withdrawals (`27 bins` matching `.env.stx.example`'s `CURVE_HALF_WIDTH_BINS=13`, 30 post-conditions, and `prepareWithdrawLiquidity` 20-bin 100% exits) follow the exact same `buildWithdrawLiquidityCall` -> `deadlineArgIndex: 5` -> `broadcastLiquidity` -> `withFreshDeadline` path. Every signature (original + all 3 bumps) receives `deadline = floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS`, while `nonce`, per-bin `amount`, `min-x-amount` / `min-y-amount`, totals, `postConditions`, `postConditionMode`, and `fee <= MAX_TX_FEE_USTX` stay strictly invariant (Tests 3, 4, 5).

**Yes — `ERR_DEADLINE_PASSED (err u5009)` CAN still recur in production specifically on large withdrawals after PR #14, for three interacting architectural reasons:**

1. **Zero headroom boundary race (`TX_DEADLINE_SECONDS === TX_CONFIRMATION_TIMEOUT_MS / 1000 === 120s`):**
   `pollOutcome` (`src/wallet.ts:267`) waits the full `120_000 ms` before signing bump `k+1`. By the instant bump `k+1` is broadcast, tx `k` is already at or past its `120s` deadline. If a miner already packaged slow-propagating tx `k` and includes it at `t_k + 121s..123s`, tx `k` executes on-chain and aborts with `ERR_DEADLINE_PASSED (u5009)` (proved in **Test 11**).
2. **Flat micro-STX fee estimation & low cap punish large multi-bin withdrawals:**
   `estimateFee()` (`src/wallet.ts:163-204`) reads flat `tx_simple_fee_averages.contract_call` micro-STX (capped at `MAX_TX_FEE_USTX=150_000` in `.env.stx.example` / `.env.sbtc.example`) without scaling by serialized tx byte size or Clarity execution cost. A 27-bin `withdraw-liquidity-same-multi` carries 27 tuples + 30 post-conditions and ~27x the `fold` execution cost of a 1-bin call, giving it a much lower effective fee-rate per cost unit. It therefore routinely exhausts all bumps or hits `timeout_max_fee` (`0.15 STX` cap), after which `submitWithConfirmation` stops replacing the tx — leaving the cap-pinned tx sitting in the mempool with an **already-expired deadline**. When a miner finally picks it up later, `dlmm-liquidity-router-v-1-2` runs the entire 27-bin `fold` *before* checking `(asserts! (<= stacks-block-time deadline-time) ERR_DEADLINE_PASSED)`, burning the full `0.15 STX` fee on `u5009` (proved in **Test 10**).
3. **Wall-clock vs `stacks-block-time` skew (`src/wallet.ts:319-320`):**
   `txDeadline()` uses local `Date.now()` with no chain-time anchor. Any positive skew (`stacks-block-time > wallTime`) shrinks the effective TTL to `120s - skew` while `TX_CONFIRMATION_TIMEOUT_MS` still waits `120s`, widening the dead-in-mempool window on every attempt; when `skew >= TX_DEADLINE_SECONDS`, every re-stamped bump is born expired on-chain (proved in **Tests 9a & 9b**).

---

## 2. What PR #14 Still Misses (Concrete Code Findings)

| # | Location | Gap / Bug | Recommended Fix |
|---|---|---|---|
| **1** | `src/config.ts:215,263` & `src/wallet.ts:267` | `TX_DEADLINE_SECONDS` (`120`) equals `TX_CONFIRMATION_TIMEOUT_MS / 1000` (`120`), creating a boundary race where tx `k` expires on-chain right as bump `k+1` is signed (Test 11). | Enforce `TX_DEADLINE_SECONDS >= Math.ceil(TX_CONFIRMATION_TIMEOUT_MS / 1000) + 60` (e.g., default `240s` TTL for `120s` poll timeout), or bump before the prior deadline expires. |
| **2** | `src/wallet.ts:319-320` | `txDeadline()` relies solely on local `Date.now()` and ignores `stacks-block-time` skew (Test 9b). | Anchor deadlines to `Math.max(Date.now() / 1000, lastObservedChainBlockTime)` (or add a configurable skew margin). |
| **3** | `src/wallet.ts:269,279,295` | **Stale `SubmitResult.fee` & `bumps` on original-confirms-in-flight races:** `fee = bumped` is mutated before `await submit(fee)` (line 279). If the original tx confirms while bump 1 is in flight (line 269) or during a `BadNonce` resubmit error (line 295), `submitWithConfirmation` returns the higher bumped `fee` (and `bumps: bump + 1` in catch) instead of the winning tx's actual fee (Tests 6 & 7). | Track `Map<txId, { fee: bigint; bump: number }>` per broadcast and look up the resolved `outcome.txId` / `recheck.txId` when building `SubmitResult`. |
| **4** | `src/wallet.ts:163-204,276` | `estimateFee()` does not scale fees with tx payload/bin count, and after `timeout` / `timeout_max_fee` the expired tx stays live in the mempool to later abort `u5009` (Test 10). | Scale base fee / cap by bin count (or query `/v2/fees/transaction` with tx payload/cost) for multi-bin withdrawals, and optionally emit a warning/cancel-tx hint when exiting on `timeout_max_fee`. |
| **5** | `src/liquidity.ts:918-941` | Unlike `prepareAddLiquidity` (`:536`) and `prepareShapedAddLiquidity` (`:843`), `prepareWithdrawLiquidity` reads `toBig(pb.liquidity)` directly without falling back to `ub.liquidity` or calling `resolveBinShares()`. When Quote v2 returns `liquidity: null` on outer dust bins, `calcWithdrawAmounts` returns `0n` and silently drops those bins from a large exit. | Fall back to `ub.liquidity` / `resolveBinShares(quotes.pool_token, ...)` in `prepareWithdrawLiquidity`, matching the add paths. |

---

## 3. Coverage Matrix (12/12 Red on `ea8e689` -> 12/12 Green on `a447820`)

| Test | Scenario Covered | `ea8e689` | `a447820` |
|---|---|---|---|
| 1 | `add-liquidity` original + 3 bumps (custom TTL 150s, all invariants) | FAIL (`abort_by_response` / stale deadline) | PASS |
| 2 | `swap` original + 3 bumps via v6 `signAndBroadcast` | FAIL (`abort_by_response` / stale deadline) | PASS |
| 3 | Small withdrawal (1 bin, 4 PCs) original + 3 bumps | FAIL (`abort_by_response` / stale deadline) | PASS |
| 4 | Large withdrawal (27 bins, 30 PCs) original + 3 bumps | FAIL (`abort_by_response` / stale deadline) | PASS |
| 5 | `prepareWithdrawLiquidity` e2e (20 bins, 100% exit) + 3 bumps | FAIL (`abort_by_response` / stale deadline) | PASS |
| 6 | Original confirms while bump #1 is in flight (via poll), 0 dup outcomes | FAIL (bump #1 stale deadline) | PASS |
| 7 | Original confirms while bump #1 rejects with `BadNonce` (recheck), 0 dup outcomes | FAIL (bump #1 stale deadline) | PASS |
| 8 | Status lookup failures (Hiro 503 on polls 1–3) + recovery, 0 dup outcomes | FAIL (`abort_by_response` / stale deadline) | PASS |
| 9a | Clock skew moderate (`stacks-block-time = wall + 30s`) | FAIL (`abort_by_response` `u5009`) | PASS |
| 9b | Clock skew severe (`stacks-block-time = wall + 130s > TTL=120s`) | FAIL (bump #1 stayed at `t0+120`) | PASS |
| 10 | Fee cap exhaustion (`80k -> 120k -> 150k -> timeout_max_fee`) on 27-bin withdraw | FAIL (bumps stayed at `t0+120`) | PASS |
| 11 | Boundary race (`TTL == timeout == 120s`) proving post-PR #14 `u5009` on slow large withdraw | FAIL (bump #1 stayed at `t0+120`) | PASS |
