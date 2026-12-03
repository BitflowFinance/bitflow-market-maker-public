# Independent verification of the fee-bump deadline fix (PR #14)

Tested commit: `main` at a447820 (contains the PR #14 merge 49d5276). Red run: ea8e689 (the parent of the fix, before it).
Tests: `test/feeBumpDeadline.test.ts` (36 tests, no network, no signing, no keys; `makeContractCall` and `broadcastTransaction` are stubbed for both `@stacks/transactions` v6 and `stacks-tx-v7`).

## Method

The real code path runs end to end: call builders -> `broadcastLiquidity` (v7) / `signAndBroadcast` (v6) -> `submitWithConfirmation` -> `pollOutcome`. Below it sits a small chain simulation: a wall clock (fake `Date`), a separate chain clock (wall + skew), a mempool with replace-by-fee semantics per nonce (`BadNonce` / `ConflictingNonceInMempool` rejections), and a miner that includes a tx once its fee reaches a congestion floor. The router rule is modelled as the contract does it: a tx mined when chain time is past the deadline it was **signed with** ends `abort_by_response` (err u5009) and still pays its fee; otherwise `success`.
The file imports only exports present on both ea8e689 and 49d5276, so the identical file runs against both.

Four call shapes are driven through the original submit plus all three bumps (50k -> 75k -> 112.5k -> 150k uSTX): add-liquidity, swap, small withdrawal (1 bin) and large withdrawal (40 bins).

## Results

| Area | Result on 49d5276+ | On ea8e689 |
| --- | --- | --- |
| deadline == sign time + TTL on every signature (mined after 0, 1, 2, 3 bumps, 4 call shapes) | pass | the 12 cases with >= 1 bump fail: bumps carry the stale prepare-time deadline, mined as u5009 |
| nonce, non-deadline args (amounts, slippage min-out/min-dlp, bin lists), post-conditions + mode identical across signatures; fee strictly rising and never above the cap | pass | pass (unchanged by the fix, as intended) |
| original confirms while a bump is in flight: one terminal outcome, reported as the original's success, rejected bump never enters the mempool | pass | pass |
| status lookup failures treated as pending; later bump still carries a fresh deadline | pass | fail (stale deadline) |
| cap exhaustion: `timeout` after 3 bumps, `timeout_max_fee` when the cap leaves no room, base fee above cap clamped | pass | `timeout_max_fee` case fails (stale deadline on the capped bump) |
| clock skew: chain clock behind wall clock, or ahead by less than TTL - mining delay | pass | skew-behind case fails (stale deadline) |
| zero duplicate terminal outcomes in every scenario (asserted via the simulated chain: at most one tx per nonce reaches a terminal state) | pass | pass |

## What the fix still misses

1. **Confirmation timeout equals the deadline window.** `TX_CONFIRMATION_TIMEOUT_MS` (120 s) and `TX_DEADLINE_SECONDS` (120 s) are both 120 s by default, so when the first bump is signed the original's deadline has already passed. If the original is included in that gap it aborts with u5009 (fee paid), `pollOutcome` sees `abort_by_response` and the run ends as a failure without any bump. Re-stamping cannot rescue it, because the aborted tx owns the nonce. Test: `KNOWN GAP: confirmation timeout equals the deadline window`. Suggested change: make the deadline window longer than the confirmation timeout (for example TTL >= timeout + one poll interval + skew margin) or log a warning at startup when it is not.
2. **No skew margin.** The deadline is stamped from the host's wall clock while the router compares against stacks-block-time. A host clock that is behind chain time by >= TTL makes even a freshly stamped deadline already expired at signing time; every attempt aborts and bumps only burn fees. Test: `KNOWN GAP: a deadline stamped from the wall clock has no skew margin`. Chain time behind the host clock is harmless (it only widens the window).
3. **Plan bounds are not refreshed, only the deadline.** The deadline previously acted as a staleness guard: it stopped a plan from executing long after it was priced. Now a bump signed up to about 6 minutes after prepare (3 bumps x 120 s) is valid for another full window, while `minX/minY`, `min-dlp`, the active-bin tolerance and the swap `minReceived` are still those from prepare time. The tests confirm they are unchanged across bumps (as the bounty requires), so the bounds are the only protection. For withdrawals, `minX/minY` are computed from the bin snapshot at prepare time with `LIQUIDITY_SLIPPAGE_BPS` of room; a large multi-bin withdrawal moves its own bins more, so the same wait is more likely to end in a min-amount revert rather than a deadline revert. Deciding whether to re-quote on a bump is a design question for the maintainers; the tests only pin that the current behaviour does not change the bounds.

## Does the problem recur on a larger withdrawal?

In the deadline path, no: size does not enter the deadline logic. In the tests the large (40-bin) withdrawal behaves identically to the small one for every deadline assertion, on both the old and the fixed code. I could not reproduce a deadline failure specific to large withdrawals with mocks, and I cannot see the maintainers' reliability notes. The two mechanisms above that can make a larger withdrawal look like a recurrence are (1) it stays pending longer (heavier execution cost for the same fee-rate-based estimate), which makes it more likely to land in the gap in item 1, and (2) the stale min-amount bounds in item 3. I mark both as hypotheses to check against the notes, not as something the tests prove.

## Reproduce

```bash
git checkout a447820            # or 49d5276
npx vitest run test/feeBumpDeadline.test.ts      # 36 pass
git checkout ea8e689 -- src     # red run: 19 of 36 fail
npx vitest run test/feeBumpDeadline.test.ts
npm test && npm run typecheck && npm run build   # all pass on a447820 with the new test (266 tests)
```
