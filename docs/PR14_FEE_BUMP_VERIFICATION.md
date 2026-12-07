# PR #14 fee-bump deadline fix: independent verification

**Tested:** `a447820` (main, includes the fix `49d5276`) and `49d5276` itself: green. Pre-fix `ea8e689`: red.
**Tests:** `test/feeBumpDeadline.sim.test.ts` (35 tests) plus `test/feeBumpTxSize.test.ts` (1 measurement). No `src/` changes, no network (every non-status URL throws), no key, no signing, no broadcast.

## Method
Each test runs the real `prepareAddLiquidity` / `prepareSwap` / `prepareWithdrawLiquidity` (1 bin at 25%, and 40 bins at 100%), then the real `submitWithConfirmation`, then the real `broadcastLiquidity` (v7) or `signAndBroadcast` (v6). The only things stubbed are `makeContractCall`/`broadcastTransaction` (they record the call), the Hiro tx-status read, and the BFF fixtures. A simulated chain has its own clock (wall + skew). It applies replace-by-fee at the same nonce, mines a tx when the scenario says a block includes it, and reverts it with `err u5009` when `stacks-block-time` > the signed deadline. Indexer lag is modelled. Poll cadence is the default 5 s: the loop's sleeps move the simulated clock. One byte-identical test file runs on all three commits (sha256 in `evidence/test-files.sha256`).

Every test checks **every signature**: the original, each bump, and any bump that was signed but refused at broadcast. For each one it checks:
- deadline = its own sign time + `TX_DEADLINE_SECONDS`
- the nonce is constant
- all arguments except the deadline match the prepared call exactly (amounts, min-out / min-dlp / min-x / min-y, bin tolerance, traits)
- post-conditions and their mode are identical
- the fee follows 0.05 → 0.075 → 0.1125 → 0.15 STX and is never above `MAX_TX_FEE_USTX`, which never changes

Outcome tests also check exactly one terminal outcome per nonce, that the reported txid and status are the chain's, and that nothing is broadcast after the loop returns.

| Case (× add, swap, small withdraw, large withdraw unless noted) | ea8e689 | fix |
|---|---|---|
| Original + 3 bumps, all invariants | red: deadline = prepare time | green |
| 3rd bump mined 60 s after broadcast | red: `abort_by_response` (u5009, 0.15 STX paid) | green: success |
| Bump 1 confirms while bump 2 is in flight (bump 2 refused, BadNonce) | red: u5009 | green: one outcome |
| Original confirms at 119 s while bump 1 is in flight | red: bump 1 stamped with a stale deadline | green |
| Status endpoint down 55 s while bump 2 mines | red: u5009 | green |
| Clock skew: chain ±30 s vs wall (window = TTL − skew) | red | green |
| Cap exhaustion (cap 0.1 STX → `timeout_max_fee`; base fee above cap → clamped, 0 bumps) | red | green |

Result on the fix: 36/36 pass. Full suite 266/266, `npm run typecheck` and `npm run build` pass. On ea8e689: 35/35 deadline tests fail on assertions, not crashes. The size measurement is unaffected by the fix and passes on both.

## Does it recur on a larger withdrawal? Yes, and here is why
The fix itself is correct and doesn't depend on size: every signature, including the 40-bin withdrawal, gets a fresh `sign + 120 s`. The same `u5009` still shows up for two reasons:
1. **TTL equals the confirmation timeout (both 120 s).** Every tx expires at the moment the loop gives up on it. Any version a block includes more than 120 s after its own signing reverts `u5009` and still pays its fee. Test: all versions included at 125 s, so the loop returns `timeout` and the chain then records the 0.15 STX bump as `u5009`.
2. **The fee ladder ignores tx size.** `estimateFee` returns a flat fee. A 40-bin withdrawal is 13,743 B against 951 B for one bin (14.5×). The whole ladder only reaches 3.375×. Even fully bumped, the large withdrawal bids 10.9 µSTX/B, against 52.6 µSTX/B for an un-bumped 1-bin tx. The mempool ranks by fee rate, so large withdrawals wait longest, cross the 120 s window, and fall into case 1.

## What the fix still misses (pinned by "FINDING" tests, green on the fix)
- **New with the fix: `timeout` can now mean "succeeded".** If the last bump is mined at 115 s and indexed at 125 s, the loop reports `timeout`, but the withdrawal executed. Before the fix that tx could only revert. Callers that treat `timeout` as "nothing happened" can now act on stale state.
- **The re-check after a refused bump is too short.** It is `2 × TX_POLL_INTERVAL_MS` (10 s). If the indexer lags more than that, a confirmed original is reported `rbf_resubmit_failed`.
- **Status lookup failures look like "pending".** In a sustained outage, a confirmed original causes a bump signature, a BadNonce refusal and `rbf_resubmit_failed`.
- **Deadlines come from the wall clock, not chain time.** With the chain 100 s ahead, a fresh signature has about 20 s of chain time, and a 30 s inclusion reverts `u5009`.

## Suggested follow-ups
- Make the TTL longer than the confirmation timeout. Or, before reporting `timeout`, keep polling every broadcast tx until the last deadline plus indexer slack has passed.
- Base the fee on size (fee rate × serialized length).
- Re-check until the newest deadline passes, not for a fixed 10 s.
- Keep lookup errors apart from "pending".
- Stamp deadlines from the tip's `stacks-block-time`.

Reproduce: `npx vitest run test/feeBumpDeadline.sim.test.ts test/feeBumpTxSize.test.ts --reporter=verbose`. To get the red result, copy both files onto a checkout of `ea8e689`.
