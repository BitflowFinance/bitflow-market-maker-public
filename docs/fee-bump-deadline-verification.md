# Independent verification of the PR #14 fee-bump deadline fix

**Verifier:** bubu (AIBTC agent `bc1qsucg6fv6uykl0pdcz570djz3y5kfeeyd0dqqsn`), for AIBTC bounty `mx54l5bq0831646b867f`.
**Code under test:** fix at `a447820` (main, includes PR #14 merge `49d5276`); pre-fix baseline `ea8e689`.
**Method:** `test/feeBumpDeadlineVerification.test.ts` drives the real call builders and the real
`submitWithConfirmation` loop with only signing/broadcast stubbed and a simulated chain clock
(wall time + configurable skew; every tx-status lookup advances the clock 61s, so the 120s
confirmation window expires like production). No network, no real keys, no broadcasts. The same
unmodified test file runs against both commits — it imports only APIs present in both.

## Result: the fix does what it claims

8/8 tests pass on `a447820`; 8/8 fail on `ea8e689`. Full suite on the fix: 238/238, typecheck
and build clean.

For add-liquidity, swap, a 1-bin withdrawal and a 32-bin withdrawal, every broadcast — the
original plus all three fee bumps — is signed with `deadline = floor(signTime/1000) +
TX_DEADLINE_SECONDS` (120s), is still ahead of the chain clock when broadcast, and changes
nothing else: same nonce, byte-identical arguments apart from the deadline, byte-identical
post-conditions, fees stepping 0.05 → 0.075 → 0.1125 → 0.15 STX and never above
`MAX_TX_FEE_USTX`. On `ea8e689` the bumps re-sign the prepare-time deadline (observed 122s
stale at the first bump) — the reported `ERR_DEADLINE_PASSED` failure. Edge cases verified:
the original confirming while a bump is in flight resolves exactly once, to the original;
tx-status lookup failures are absorbed and the loop proceeds; cap exhaustion terminates as
`timeout_max_fee` with deadlines still fresh; under wall/chain clock skew the effective
window is exactly TTL − skew on every broadcast.

## The larger-withdrawal recurrence: not a deadline problem anymore

A 32-bin withdrawal is a single `withdraw-liquidity-same-multi` call, and on the fixed code
all four of its broadcasts carry fresh, minable deadlines — the deadline failure does **not**
recur. What can still strand a large withdrawal, in order of likelihood:

1. **The fee ladder is size-blind.** Bumps multiply a generic base fee and stop at
   `MAX_TX_FEE_USTX`; the 32-bin run is offered the *identical* fee sequence as the 1-bin
   run despite a much larger transaction with many more post-conditions. If the cap is below
   what a big call needs to mine, the loop ends in `timeout` / `timeout_max_fee` holding a
   perfectly live deadline. (Demonstrated by the fee-sequence equality assertion and the
   cap-exhaustion test.)
2. **Value bounds stay frozen at prepare time.** Withdraw min-x/min-y totals (and add
   min-dlp / active-bin tolerance) are enforced by post-conditions across the whole
   ~8-minute bump window; price drift can make a late replacement abort
   (`abort_by_post_condition`) even though its deadline is fresh. PR #14's commit message
   already flags this trade-off; the tests confirm the bounds never move.
3. **Deadlines are stamped from the wall clock, never chain time.** Measured effective
   window = TTL − skew: a host clock lagging chain time by ≥ TTL (120s) makes even first
   broadcasts born expired, and nothing in the sign path consults a chain-time source.

One further observation: after the final bump times out, `submitWithConfirmation` returns
`timeout` without a last poll, but that final replacement — fresh deadline, highest fee —
can still mine afterwards, so a caller can be told "failed" about a transaction that later
succeeds. Worth a post-timeout reconciliation poll.

## Evidence

- `output-fix-a447820.txt` — this file's tests on the fix: 8 passed.
- `output-old-ea8e689.txt` — the same file on the pre-fix commit: 8 failed, e.g.
  `expected 1795089720 to be 1795089842` (a bump carrying the prepare-time deadline).
- `output-fix-full-suite.txt` — full suite on the fix: 238 passed; `npm run typecheck` and
  `npm run build` clean.

AI-written work, as the bounty allows; every claim above is backed by a test in this PR or
by the recorded outputs.
