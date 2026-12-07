# Fee-Bump Router Deadline Verification (`PR #14`)

In `src/wallet.ts`, `submitWithConfirmation()` (`src/wallet.ts:253-300`) replaces a transaction that stays pending past `TX_CONFIRMATION_TIMEOUT_MS` (`120,000 ms`) by re-invoking `submit(fee)` at the same nonce up to `TX_MAX_FEE_BUMPS` (`3`) times (`0.05 -> 0.075 -> 0.1125 -> 0.15 STX`, clamped at `MAX_TX_FEE_USTX`). Before `PR #14`, `prepareAddLiquidity()`, `prepareShapedAddLiquidity()`, `prepareWithdrawLiquidity()`, and `prepareSwap()` froze the router's trailing `(optional uint)` deadline at prepare time (`T0 + TX_DEADLINE_SECONDS`), so every replace-by-fee (RBF) signature after `120 s` carried an already-expired deadline (`ERR_DEADLINE_PASSED`: `(err u5009)` in `dlmm-liquidity-router-v-1-2`, `(err u2012)` in `dlmm-swap-router-v-1-2`). `PR #14` (`49d5276`) records `deadlineArgIndex` on each builder and re-stamps `Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS` via `withFreshDeadline()` inside `signAndBroadcast()` (`src/wallet.ts:350`, v6) and `broadcastLiquidity()` (`src/liquidity.ts:448`, v7).

---

## 1. Pinned Commits & Red/Green Verification

The byte-identical suite `test/feeBumpDeadlineVerification.test.ts` (`SHA-256: 76b1bf5f0bf1b63543608108aba8d74257200fbe21931355260a192a9f45fb25`, zero network calls, `globalThis.fetch` fenced, signing/broadcast mocked on both `@stacks/transactions` v6 and `stacks-tx-v7`) was executed unchanged across all three commits:

| Target | Commit SHA (40-char) | `feeBumpDeadlineVerification.test.ts` | `typecheck` / `build` | Result |
| --- | --- | --- | --- | --- |
| Pre-fix (`#13`) | `ea8e6895fa8d88f4e21ea78dc51cdebbc79e66ee` | **0 passed, 12 failed (12)** | exit `0` | **RED** — bumps 1–3 re-sign stale `T0 + TTL` deadline (`1795089720` at `T0 + 122s`) |
| Fix merge (`#14`) | `49d52760286fdbe1725341ee55279c40aab4f696` | **12 passed, 0 failed (12)** | exit `0` | **GREEN** — every sign stamps `floor(signTimeMs / 1000) + TTL` |
| `main` (`#18`) | `a447820d9a484768650f65116fc4d59f0912b7a5` | **12 passed, 0 failed (12)** | exit `0` | **GREEN** — all invariants hold on current `main` |

---

## 2. Simulated-Chain Test Matrix (`12` Cases)

Every test drives the real `prepare*` builder and `submitWithConfirmation()` loop against a simulated Stacks chain (`wallTimeMs`, independent `chainSkewMs` / `stacks-block-time`, nonce-indexed mempool with `dropped_replace_by_fee` and `ConflictingNonceInMempool`, and router deadline enforcement `stacks-block-time <= deadline`):

| # | Path / Scenario | Signatures & Fees | Verified Invariants |
| --- | --- | --- | --- |
| 1 | `prepareAddLiquidity` (single-bin v7) | `4` (`0.05 -> 0.075 -> 0.1125 -> 0.15 STX`) | Fresh `signTime + 120s`, immutable `nonce`, `x/y`, `min-dlp`, `max-x/y-fee`, `active-bin-tolerance`, PCs, bump #3 mines `success` |
| 2 | `prepareShapedAddLiquidity` (13-bin v7) | `4` (`50k -> 75k -> 112.5k -> 150k uSTX`) | Fresh `signTime + 120s`, all 13 curve tuples and 15 PCs (`2` FT + `13` NFT) byte-stable |
| 3 | `prepareSwap` (v6 `x-for-y` & `y-for-x`) | `4` per direction | Fresh v6 `someCV(uintCV(signTime + 120s))`, immutable `amountIn`, `minReceived`, `maxSteps`, 2 PCs, mines `success` (no `u2012`) |
| 4 | `prepareWithdrawLiquidity` (small, 1 bin) | `4` (`50k -> 75k -> 112.5k -> 150k uSTX`) | Fresh `signTime + 120s`, immutable `amount`, `min-x/y`, `totalMinX/Y`, 4 PCs (`1` DLP `willSendEq` + `2` inflows + `1` NFT) |
| 5 | `prepareWithdrawLiquidity` (large, 37 bins) | `4` (`50k -> 75k -> 112.5k -> 150k uSTX`) | Re-stamping holds across 37 bins / 40 PCs when mined within TTL; reproduces post-timeout `u5009` when `TTL == timeout` |
| 6 | Configured `TX_DEADLINE_SECONDS` (`45s`, `300s`) | `4` per TTL | Dynamic `CONFIG.TX_DEADLINE_SECONDS` honored per sign; `TTL = 300s > 120s` timeout closes post-poll `u5009` gap |
| 7 | Original confirms while bump #1 is in flight | `2` (`50k`, `75k uSTX`) | Single terminal `tx0` (`ok: true`, `bumps: 1`), `tx1` marked `dropped_replace_by_fee`, `tx1` carried live deadline, 0 post-return signs |
| 8 | Original confirms in resubmit gap (`ConflictingNonceInMempool`) | `2` (`50k`, `75k uSTX`) | `catch` recheck (`src/wallet.ts:286-296`) recovers confirmed `tx0` (`ok: true`, `bumps: 1`), zero duplicate outcomes |
| 9 | Transient status-lookup `503` failures | `3` (`50k -> 75k -> 112.5k uSTX`) | `getTransaction()` absorbs 5 failed polls as `null` and resolves cleanly once bump #2 confirms |
| 10 | Persistent status-lookup `502` outage | `4` (`50k -> 75k -> 112.5k -> 150k uSTX`) | Clean `status: "timeout"` after 3 bumps with fresh deadlines, zero unhandled rejections or duplicate outcomes |
| 11 | Wall-vs-chain clock skew (`+45s`, `-60s`, `+150s`) | `3` / `3` / `2` | `+45s` and `-60s` confirm on bump #2; `+150s > 120s TTL` deterministically aborts `u5009` once |
| 12 | Fee-cap exhaustion (`100k -> 150k`, `250k -> 150k`) | `2` / `1` | Clamps to `MAX_TX_FEE_USTX` (`150,000 uSTX`) and halts with `status: "timeout_max_fee"`, zero redundant broadcasts |

---

## 3. Does the Problem Recur on Larger Withdrawals After `PR #14`, and Why?

- **At the call-builder / signer layer: No.** `prepareWithdrawLiquidity()` (`src/liquidity.ts:904-966`) encodes all withdrawn bins into one `withdraw-liquidity-same-multi` contract call with one trailing deadline at `functionArgs[5]`. `withFreshDeadline()` re-stamps that slot identically for 1 bin or 37+ bins.
- **In live mempool execution: Yes — `ERR_DEADLINE_PASSED (u5009)` and withdrawal failures still recur on multi-bin withdrawals due to three interacting mechanisms:**
  1. **Size-blind flat fees + zero deadline slack (`TX_DEADLINE_SECONDS == TX_CONFIRMATION_TIMEOUT_MS / 1000 == 120s`):** Every withdrawn bin adds one `positions` tuple plus one `willMaybeSendAsset` NFT post-condition (`src/liquidity.ts:267-282, 395-409`), growing the serialized v7 transaction linearly as $\text{txBytes}(N) = 623 + 328N$:

     | Bins ($N$) | Post-Conditions | Serialized Size | Fee Rate @ `0.05 STX` | Fee Rate @ `0.15 STX` Cap |
     | --- | --- | --- | --- | --- |
     | `1` (single bin) | `4` | `951 B` | `52.58 uSTX/B` | `157.73 uSTX/B` |
     | `13` (sBTC `±6` curve) | `16` | `4,887 B` | `10.23 uSTX/B` | `30.69 uSTX/B` |
     | `27` (STX `±13` curve) | `30` | `9,479 B` | `5.27 uSTX/B` | `15.82 uSTX/B` |
     | `37` (STX `±18` max-vol) | `40` | `12,759 B` | `3.92 uSTX/B` | `11.76 uSTX/B` |
     | `60` (wide book) | `63` | `20,303 B` | `2.46 uSTX/B` | `7.39 uSTX/B` |

     Because Stacks miners order mempool candidates by fee rate (`uSTX/byte`) while `estimateFee()` and `submitWithConfirmation()` price flat `uSTX/tx`, a 27–37-bin withdrawal at the `0.15 STX` cap (`11.76–15.82 uSTX/B`) still pays **3.3x–4.5x less per byte** than an unbumped 1-bin withdrawal (`52.58 uSTX/B`). When bump #3 (`T0 + 360s`, stamped `deadline = T0 + 480s`) stays queued past its `120s` confirmation poll, `submitWithConfirmation()` returns `status: "timeout"` at `T0 + 480s` while bump #3 remains live in the mempool; any block mining it at `stacks-block-time >= T0 + 481s` aborts with `(err u5009)` at the `0.15 STX` fee.
  2. **Stale prepare-time per-bin slippage across an ~8-minute RBF horizon:** `dlmm-liquidity-router-v-1-2` checks `min-x-amount` (`u5002`) and `min-y-amount` (`u5003`) **per bin** inside `fold-withdraw-liquidity-same-multi`. Because `calcWithdrawAmounts()` fixes 1% (`LIQUIDITY_SLIPPAGE_BPS`) floors at `T0`, active-bin movement across any single owned bin during 6–8 minutes of fee bumps aborts the entire atomic multi-bin withdrawal even when the deadline is fresh.
  3. **BFF v2 null-liquidity tail-bin drop in `prepareWithdrawLiquidity()` (`src/liquidity.ts:918-939`):** Unlike `getPoolSnapshot()` (`src/bitflow.ts:451`) and `deployedPositionValue()` (`src/liquidity.ts:662`) — which read `ub.liquidity ?? pb?.liquidity` from `current-bins` because BFF v2 nulls `pb.liquidity` in low-liquidity tail bins — `prepareWithdrawLiquidity()` reads `toBig(pb.liquidity)` solely from the quote ladder without calling `resolveBinShares()`, silently evaluating outer tail bins to `liquidityToRemove = 0n` and omitting them from wide withdrawals.

---

## 4. Residual Gaps `PR #14` Still Misses

1. **Host wall-clock vs `stacks-block-time` skew (`src/wallet.ts:319-320`):** `txDeadline()` uses `Date.now()` without querying node tip `stacks-block-time`. Chain lead $S > 0$ cuts effective TTL to $\text{TTL} - S$; when $S > \text{TX\_DEADLINE\_SECONDS}$, every broadcast and bump is expired at sign time (`u5009` / `u2012`). Mid-poll NTP jumps also warp `pollOutcome()`'s `Date.now() < deadlineMs` budget (`src/wallet.ts:229`).
2. **Over-reported `SubmitResult.fee` (and `bumps`) when an earlier tx wins (`src/wallet.ts:269, 295`):** If original `tx0` (`50,000 uSTX`) confirms while bump #1 (`75,000 uSTX`) is in flight — or during `catch` recheck after bump #1 fails broadcast (`wallet.ts:295`, which also increments `bumps: bump + 1` for a rejected tx) — `submitWithConfirmation()` returns the latest attempted `fee` (`75,000 uSTX`) rather than `tx0`'s actual fee, over-counting `feesPaidUstx` in `src/mm.ts:220`.
3. **Confirmed tx misclassified as `rbf_resubmit_failed` during status outage (`src/wallet.ts:206-216, 286-298`):** `getTransaction()` collapses HTTP/RPC failures into `null`. If status reads fail while `tx0` mines on-chain, bump #1 rejects on `ConflictingNonceInMempool`, the 2-poll `recheck` still sees `null`, and the caller receives `{ ok: false, status: "rbf_resubmit_failed" }` for an already-settled transaction.
4. **Loop ordering masks `timeout_max_fee` on 3rd-bump cap hits & leaves unreconciled mempool state (`src/wallet.ts:271-278`):** `bump >= CONFIG.TX_MAX_FEE_BUMPS` runs before `bumped <= fee`, so hitting `MAX_TX_FEE_USTX` on bump #3 (`50k -> 75k -> 112.5k -> 150k`) reports `"timeout"` rather than `"timeout_max_fee"`, with no post-timeout reconciliation if bump #3 later mines.
5. **Falsy `deadline: 0` builder guard (`src/liquidity.ts:354,360,415,426`, `src/swap.ts:170,178`):** `opts.deadline ? someCV(...) : noneCV()` treats `0` as unset (`noneCV()`), silently disabling on-chain deadline checks instead of rejecting or encoding `u0`.

---

## 5. Reproduction & Verbatim Output Summary

```bash
# Green on main (a447820d9a484768650f65116fc4d59f0912b7a5) and PR #14 merge (49d52760286fdbe1725341ee55279c40aab4f696)
npx vitest run test/feeBumpDeadlineVerification.test.ts
npm run typecheck && npm run build

# Red on pre-fix commit (ea8e6895fa8d88f4e21ea78dc51cdebbc79e66ee) with identical test file
git worktree add --detach ../wt_ea8e689 ea8e6895fa8d88f4e21ea78dc51cdebbc79e66ee
cp test/feeBumpDeadlineVerification.test.ts ../wt_ea8e689/test/
npx --prefix ../wt_ea8e689 vitest run test/feeBumpDeadlineVerification.test.ts
```

```text
# Pre-fix ea8e6895fa8d88f4e21ea78dc51cdebbc79e66ee (RED)
 ❯ test/feeBumpDeadlineVerification.test.ts (12 tests | 12 failed) 765ms
   AssertionError: expected 1795089720 to be 1795089842 // Object.is equality
   AssertionError: expected 1795089645 to be 1795089767 // Object.is equality
 Test Files  1 failed (1)
      Tests  12 failed (12)

# Fix 49d52760286fdbe1725341ee55279c40aab4f696 & main a447820d9a484768650f65116fc4d59f0912b7a5 (GREEN)
 ✓ test/feeBumpDeadlineVerification.test.ts (12 tests) 1171ms
 Test Files  1 passed (1)
      Tests  12 passed (12)
```
