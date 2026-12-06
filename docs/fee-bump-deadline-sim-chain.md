# PR #14 fee-bump deadline fix: simulated-chain verification

This file is part of PR #124, which also contains the earlier 10-test suite in `test/feeBumpDeadline.test.ts`. The 24 tests below were first opened as a second PR (#126) from the same fork; they have been moved here so reviewers only have one PR to look at.

Tested at **49d5276** (PR #14 merge) and **a447820** (current main). Pre-fix baseline: **ea8e689**. Test: `test/feeBumpSimChain.test.ts` (sha256 in `test-evidence/fee-bump-sim-chain/test-file-sha256.txt`). Reproduce everything with `test-evidence/fee-bump-sim-chain/run.sh`.

## Method

The tests drive the real call builders and the real `submitWithConfirmation`, `signAndBroadcast` and `broadcastLiquidity`. They only use APIs that exist at both commits (no `txDeadline`, `withFreshDeadline` or `deadlineArgIndex`). `makeContractCall`, `broadcastTransaction` (v6 and v7) and the tx-status lookup are replaced by an in-memory chain, so there is no key and no network:

- **Wall clock:** a fake `Date`. Each status lookup moves it on by 5 s. The call is prepared 15 s before the first sign, as in a real tick.
- **Chain clock:** wall time plus a configurable skew. The router check is `stacks-block-time < deadline`. A tx mined after its deadline becomes `abort_by_response` (u5009) and still pays its fee.
- **Mempool:** one slot per nonce. A replace-by-fee broadcast evicts the lower fee. A miner takes a tx once fee/byte reaches a threshold, or after a "slow lane" wait. Broadcasting at a used nonce gets `BadNonce`. Races are forced through hooks.
- **Tx size:** estimated from the serialized args plus post-conditions. Withdrawals come to 756 B for 1 bin, 2,492 B for 8, 8,444 B for 32 and 16,380 B for 64. A 13-bin add is 3,960 B and a swap is 504 B.

Every signature is checked: the deadline must equal sign time + `TX_DEADLINE_SECONDS`, and the whole ladder is compared at once. Nonce, function, every non-deadline arg (amounts, min-out, min-dlp, min-x/min-y, bin ids, active-bin tolerance), post-conditions and their mode must stay unchanged. The fee must stay at or below `MAX_TX_FEE_USTX` and rise strictly with each bump. Every scenario also requires **at most one terminal outcome per nonce**, and a resolved result must name that exact tx and status.

## Coverage (24 tests)

| Case | add | swap x→y | swap y→x | withdraw 1 bin | withdraw 64 bins |
| --- | --- | --- | --- | --- | --- |
| Original + 3 bumps, never mined (fees 0.05/0.075/0.1125/0.15) | ✓ | ✓ | ✓ | ✓ | ✓ |
| 3rd bump clears the fee rate and is mined as success | ✓ | ✓ | ✓ | ✓ | ✓ |
| Status lookups fail for 150 s, bump mined during the outage | ✓ | ✓ | ✓ | ✓ | ✓ |

Also covered:

- The original confirms while a bump is in flight: (a) with TTL 120, (b) with TTL 600, and (c) in the gap before bump 2, where the resubmit gets `BadNonce` and the recheck finds the original.
- Clock skew: the chain runs 60 s behind, 30 s ahead, or 150 s ahead (more than the TTL).
- Cap exhaustion: base fee 0.1 STX goes to the 0.15 cap and ends in `timeout_max_fee`; a base fee above the cap is clamped.
- Large versus small withdrawal under the same fee ladder.

## Red / green

| Commit | Result |
| --- | --- |
| ea8e689 (before) | **24/24 fail** (`red-ea8e689.txt`) |
| 49d5276 (fix) | **24/24 pass** |
| a447820 (main) | **24/24 pass**. The full suite is 254/254, and `typecheck` and `build` are clean |

On ea8e689 every signature reuses the prepare-time deadline, for example `[…520, …520, …520, …520]` where `[…535, …655, …775, …895]` was expected. Wherever a bump gets mined, the old code ends in `abort_by_response` (u5009) instead of `success`.

## Findings

1. **The fix works as specified.** Every signature, including the first (signed 15 s after prepare), carries sign time + TTL. Nothing else in the call changes, and no fee exceeds the cap. All 5 call shapes go through the two patched broadcast functions.
2. **Large withdrawals still fail with u5009. This is a fee problem, not a stamping problem.** The fee is one absolute number regardless of size, and it is capped, while miners rank by fee rate. At the 0.15 STX cap a 64-bin withdrawal pays 9.2 µSTX/B and a 32-bin one pays 17.8, where a 1-bin withdrawal pays 66 µSTX/B at the *base* fee. Each replacement also restarts the tx's wait in the mempool. In the test, the same chain conditions confirm the 1-bin withdrawal on bump 1. The 64-bin one runs through all 3 bumps, `submitWithConfirmation` returns `timeout` with the cap bump still pending, and that bump has a 120 s deadline but needs 180 s to get in, so it lands later as **u5009 and pays 0.15 STX**. Suggested fixes:
   - (a) Make the fee and the cap scale with size (fee = rate × estimated bytes).
   - (b) Split withdrawals into chunks of about 8 bins.
   - (c) Use a TTL longer than the time a capped tx can sit in the mempool.
3. **TTL equals the confirmation timeout (both 120 s), so the original cannot win any more.** By the time bump 1 is signed, the original's deadline has already passed. If a miner that had already picked the original mines it, the result is u5009, which uses up the nonce and kills the fresh bump (test "default TTL"). With TTL 600 the same race succeeds. A TTL of at least `TX_CONFIRMATION_TIMEOUT_MS × 2` would avoid this.
4. **Deadlines come from the local wall clock but are checked against chain time.** If the chain is ahead by more than the TTL, every bump, freshly stamped or not, is mined as u5009 (the 150 s skew test). Small skews (−60 s, +30 s) are absorbed. A suggested fix is to stamp from the tip's `block_time`, or at least to warn when wall time and tip time differ by more than about TTL/2.
5. **The reported fee is wrong when an earlier tx wins.** In the race and `BadNonce` recheck paths, `SubmitResult.fee` is the last *attempted* fee: 0.075 or 0.1125 STX, even though the mined original paid 0.05. `feeUstx`, and so the gas metrics, overstate the cost. The result should carry the fee of the tx that was actually mined.
6. **A `timeout` result leaves the last bump in the mempool,** and it can still land later, as u5009 in finding 2. The next tick holds on `mempoolPending`, but the tick that timed out has already logged the action as failed, and the gas paid later is never attributed to it.

There are no duplicate terminal outcomes in any scenario. Status-lookup failures are read as "pending" and never fabricate a result.
