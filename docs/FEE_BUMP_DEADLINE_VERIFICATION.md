# Fee-bump deadline fix: independent verification

Tested commit: `a447820` (main, includes the PR #14 merge `49d5276`). Old code: `ea8e689`.
Test file: `test/feeBumpDeadline.test.ts` (20 tests, no network, no key, no signing, no broadcast).

## How it works

Only the clock, the two stacks libraries' `makeContractCall` / `broadcastTransaction`, and the node's
tx-status endpoint are faked. The call builders, the prepare-time deadline, `submitWithConfirmation`,
replace-by-fee, `withFreshDeadline`, `signAndBroadcast` and `broadcastLiquidity` are the real code.
The simulated chain keeps one nonce, treats the latest accepted tx as live (earlier ones become
`dropped_replace_by_fee`), mines one block at a chosen wall time, and aborts a live tx with
`abort_by_response` (the u5009 case) when chain time is past its deadline. Chain time can be skewed from
wall time.

## Results

| Case | Old (`ea8e689`) | Fix (`a447820`) |
| --- | --- | --- |
| add, swap, small withdraw (1 bin), large withdraw (40 bins): original + 3 bumps, every signature has deadline = its own sign time + TTL; nonce, amounts, slippage, post-conditions unchanged; fee never above cap | red | green |
| same four: stuck for 2.5 windows then mined, bump succeeds instead of aborting | red | green |
| fee cap exhaustion (`timeout_max_fee`) after one bump, fresh deadline on it (add, large withdraw) | red | green |
| original confirms while a bump is in flight: one success, bump refused by node, one terminal outcome | green | green |
| status lookup outage that ends before the first bump | green | green |
| clock skew (chain ahead / behind wall time) | green | green |

Green on both means the case holds either way; it is covered to catch regressions.
Old-code run: 10 failed, 10 passed. Fix run: 20 passed. `npm test` (250), `npm run typecheck`, `npm run build` pass.

## Does it recur on a larger withdrawal, and why

The fix itself holds for withdrawals of any size: all signatures carry a fresh deadline. The recurrence
that is still possible comes from what the fix does not cover:

1. **The last bump can still expire in the mempool.** Each signature gets sign time + 120 s, but the
   loop stops after 3 bumps (about 8 minutes). A large withdrawal costs more execution units, so
   it may be mined late. If its block arrives after the last signature's deadline, the live
   tx is mined as `ERR_DEADLINE_PASSED` and pays the highest fee (0.15 STX). Nothing re-signs after the
   budget is spent, and the result is reported as `timeout`, not as a failure. Test: "the last bump can
   still sit in the mempool past its own deadline".
2. **Deadlines use wall time, the router checks chain time.** With chain time 90 s ahead, the 120 s
   window is 30 s, and even the first tx aborts. Test: "clock skew ... chain time running ahead".
3. **A status outage that outlasts the first window reports a mined tx as failed.** If the tx is mined,
   the bump is refused (nonce used), and the single re-check lookup also fails, the result is
   `rbf_resubmit_failed` with `ok:false` although the tx succeeded. Cash-out then aborts a run that
   actually progressed. Test: "a status lookup outage that outlasts the first window".

Possible follow-ups (not in this PR): re-check prior txs several times before returning
`rbf_resubmit_failed`; let the final bump use a longer deadline window; read chain time from the node
instead of using wall time.
