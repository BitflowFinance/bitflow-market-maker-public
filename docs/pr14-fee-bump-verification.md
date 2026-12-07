# PR #14 Simulated-Clock Fee-Bump Verification

## 1. Pinned Commits & Verification Results

| Target Commit | Description | `test/feeBumpSimulatedClock.test.ts` | Other Checks |
| --- | --- | --- | --- |
| `ea8e6895fa8d88f4e21ea78dc51cdebbc79e66ee` | Pre-PR #14 (`main` parent) | **13 failed / 13** (RED) | — |
| `49d52760286fdbe1725341ee55279c40aab4f696` | PR #14 merge commit | **13 passed / 13** (GREEN) | `typecheck` exit 0, `build` exit 0 |
| `a447820d9a484768650f65116fc4d59f0912b7a5` | `main` HEAD at test time | **13 passed / 13** (GREEN) | `typecheck` exit 0, `build` exit 0, 190/190 non-POSIX Vitest tests pass (`console.test.ts` excluded on Windows due to NTFS `0o666` vs POSIX `0o600` mode check) |

Raw logs are attached in [`docs/pr14-test-output/`](./pr14-test-output/):
- [`ea8e689-red.txt`](./pr14-test-output/ea8e689-red.txt)
- [`49d5276-green.txt`](./pr14-test-output/49d5276-green.txt)
- [`main-a447820-green.txt`](./pr14-test-output/main-a447820-green.txt)
- [`main-a447820-suite-nonposix.txt`](./pr14-test-output/main-a447820-suite-nonposix.txt)

## 2. What [`test/feeBumpSimulatedClock.test.ts`](../test/feeBumpSimulatedClock.test.ts) Covers

The suite runs completely offline (fake `Date` clock + mocked `makeContractCall`/`broadcastTransaction` for both `@stacks/transactions` v6 and `stacks-tx-v7` + URL-routed `fetchJson` serving BFF v2 quotes/bins/current-bins and Hiro tx status against an in-memory mempool and router deadline validator). Zero `src/` changes were needed, and the file runs unmodified on `ea8e689`, `49d5276`, and `a447820`:

- **Original + 3 fee bumps (`0.05 -> 0.075 -> 0.1125 -> 0.15` STX at `1.5x`):** `prepareAddLiquidity`, `prepareShapedAddLiquidity` (5-bin curve), `prepareSwap` (`x-for-y` with `TX_DEADLINE_SECONDS=90`), `buildSwapCall` (`y-for-x`), small 1-bin withdrawal (4 PCs), and large 60-bin withdrawal (63 PCs).
- **Per-signature invariants:** Every signature asserts `deadline === floor(signTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS`, fixed `nonce`, identical non-deadline arguments (amounts, bin tuples, `minDlp`/`minReceived`/`minX`/`minY`, `activeBinTolerance`), unchanged `postConditions` & `postConditionMode`, and `fee <= MAX_TX_FEE_USTX`.
- **Edge cases & zero duplicate terminal outcomes (`<= 1` mined tx per nonce):** Original confirming while bump 1 is in flight (both nonce-conflict `recheck` recovery and same-block superseded `dropped_replace_by_fee`), transient Hiro `503` status lookup outages (`getTransaction` returning `null`), positive (`+45s`) and negative (`-45s`) clock skew between wall clock and `stacks-block-time`, and cap exhaustion (`TX_MAX_FEE_BUMPS` -> `timeout` and `MAX_TX_FEE_USTX` -> `timeout_max_fee`).

## 3. Does the Stale-Deadline Problem Recur on Larger Withdrawals After PR #14?

**No — the stale-deadline signing bug itself does not recur**, because `buildWithdrawLiquidityCall` (`src/liquidity.ts:415-426`) always sets `deadlineArgIndex = functionArgs.length - 1` (`5`) regardless of how many bins sit in the `positions` list (`functionArgs[0]`), and `broadcastLiquidity` (`src/liquidity.ts:448`) calls `withFreshDeadline` on every signature. On the 60-bin test (`63` post-conditions), all 4 signatures receive fresh `signTime + TTL` deadlines.

**Why larger withdrawals still fail or hit `ERR_DEADLINE_PASSED` (`u5009`) in production after PR #14:**

1. **Flat `estimateFee()` ignores tx size and Clarity cost + zero timeout/TTL slack (`src/wallet.ts:163-204`, `src/config.ts:215,263`):** `estimateFee()` picks one flat `contract_call` micro-STX fee (capped at `FEE_OUTLIER_MULTIPLE * p25`) regardless of bin count. A 60-bin withdrawal packs 60 Clarity tuples and 63 post-conditions, drastically lowering its **fee-per-byte and fee-per-cost** compared to a 1-bin call. Under congestion, it sits pending across bumps longer and is far more likely to exhaust all 3 bumps: `submitWithConfirmation` returns `timeout` at `t_bump3 + 120s`, leaving bump 3 in the mempool at its expired `120s` deadline where inclusion on the next block aborts with `u5009`. In addition, poll intervals (`TX_POLL_INTERVAL_MS`), broadcast latency, and `fetchJson` retry backoff (`1s + 2s + 4s`) push bump signing past `t_prev + 120s`.
2. **Wall-clock deadline vs `stacks-block-time` skew (`src/wallet.ts:319-320`):** `txDeadline()` adds `TX_DEADLINE_SECONDS` to host `Date.now()` without reading chain tip time. Whenever `stacks-block-time` leads host wall time by `skew > 0`, effective TTL shrinks to `120 - skew` (or `<= 0` if `skew >= 120s`).

## 4. What Else PR #14 Still Misses

1. **Mismatched `fee` / `bumps` on in-flight original confirmation (`src/wallet.ts:279,295`):** `fee = bumped` is assigned *before* `try { txId = await submit(fee) }`. When the original confirms just as bump `k` fails with a nonce conflict and `recheck` resolves `txIds[0]`, `submitWithConfirmation` returns `ok: true, txId: origTxId` alongside the **unbroadcast bumped `fee`** and `bumps: bump + 1`.
2. **False-negative `rbf_resubmit_failed` during Hiro status lag (`src/wallet.ts:293-297`):** If the status API returns `null`/pending across the short `2 * TX_POLL_INTERVAL_MS` (`10s`) `recheck` after a nonce conflict, an already-confirmed original is reported as failed (`rbf_resubmit_failed`).
3. **Blind bumping during status-API outages (`src/wallet.ts:206-216,229-238`):** `getTransaction()` swallows all errors as `null`, so a sustained Hiro outage triggers unnecessary RBF bumps on an already-mined tx.
4. **Frozen slippage / post-conditions & `prepareWithdrawLiquidity` missing `resolveBinShares` (`src/liquidity.ts:918-925`):** `withFreshDeadline` leaves `minX`/`minY` and post-conditions pinned to `T0` across up to ~8 minutes of bumps. Separately, `prepareWithdrawLiquidity` reads `pb.liquidity` from the quotes ladder without `resolveBinShares` / `current-bins` fallback, silently skipping bins where v2 nulls `pb.liquidity`.
5. **No post-timeout mempool reconciliation:** After returning `timeout` or `timeout_max_fee`, the final bump remains live in the mempool with no follow-up settlement check.
