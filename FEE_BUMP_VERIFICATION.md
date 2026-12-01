# Independent verification of the PR #14 fee-bump deadline fix

Tests: `test/feeBumpDeadlineVerification.test.ts` (this PR). Written for the
AIBTC bounty "Independently verify the kit's fee-bump deadline fix (PR #14)
with a simulated clock", posted by k9dreamer / Bitflow.

## Method

The real call builders and the real `submitWithConfirmation` loop run end to
end. Only signing/broadcast and the tx-status lookup are stubbed, and the
status stub is a small simulated chain that enforces the router's actual
rule: a candidate whose `(optional uint)` deadline is <= stacks-block-time at
block time is mined as an abort (ERR_DEADLINE_PASSED, u5009) and still pays
its fee; the highest-fee candidate for the nonce wins; superseded candidates
are dropped. The chain clock is wall time + a configurable skew, and every
status poll advances time 61s, so each 120s confirmation window expires after
two polls and the loop replaces the tx by fee. No network, no real signing,
no funds.

Pinned commits:

- Pre-fix: `ea8e689` (parent of the PR #14 merge)
- Fix: `49d5276` (PR #14 merge) and current `main` `a447820`

The same test file runs on both commits (it uses only APIs present in each).

## Results

| Commit | This suite | Full suite | typecheck | build |
|---|---|---|---|---|
| `ea8e689` (pre-fix) | **10 failed / 4 passed** | — | — | — |
| `49d5276` (PR #14) | **14 passed** | — | — | — |
| `a447820` (main) | **14 passed** | **244 passed** | pass | pass |

The 4 tests that also pass on `ea8e689` pin pre-existing loop behaviour that
must not regress (original confirming mid-bump, resubmit-failure recheck,
lookup-failure tolerance, `timeout_max_fee`). Every deadline test fails on
the old code and passes on the fix.

Covered, per flow (add-liquidity, swap, small withdrawal, large withdrawal):

- Original submit + all three fee bumps through `submitWithConfirmation`:
  every signature carries `deadline = its own sign time + TX_DEADLINE_SECONDS`
  (120s), strictly increasing across bumps; fees follow 0.05 -> 0.075 ->
  0.1125 -> 0.15 STX and stop at the cap; nonce, amounts, slippage bounds
  (min-out / min-dlp / min-x / min-y), active-bin tolerance and
  post-conditions are byte-identical across all four broadcasts.
- End-to-end mining 150 chain-seconds after the first broadcast: on the fix,
  the first bump (fresh deadline) is the tx that mines successfully, with
  exactly one terminal outcome for the nonce. On `ea8e689` the same scenario
  aborts — the reported bug, reproduced.
- Original confirming while a bump is in flight (both when the poll sees it
  and when the resubmit throws because the nonce is already used): resolves
  with the original tx, one terminal outcome, no duplicate.
- Status lookup failure: lookup errors read as "still pending", never crash
  the loop, and the original can still resolve afterwards.
- Cap exhaustion: after bump 3 the loop returns a single `timeout`; starting
  at the fee cap returns `timeout_max_fee` with no second broadcast.

## Does the problem recur on a larger withdrawal?

**Not because of the size.** The deadline is a single trailing argument,
re-stamped identically for a 1-bin and a 12-bin withdrawal; the large
withdrawal in this suite succeeds end-to-end through a bump at 0s and at 30s
clock skew. There is no size-dependent path around the fix — every router
call in the kit is signed by exactly two functions (`signAndBroadcast`,
`broadcastLiquidity`) and both re-stamp.

**What does reproduce the failure after the fix is clock skew.** The
re-stamp reads the local wall clock (`Date.now()`); chain time is never
consulted. The effective on-chain window is therefore `TTL - skew`. This
suite characterizes the boundary: at 30s skew the window shrinks to 90s and
bumps still mine; at 130s skew (wall clock >= TTL behind chain time) every
broadcast — original and all bumps — is already past its deadline from the
chain's point of view, and the mined winner aborts with the same
ERR_DEADLINE_PASSED class PR #14 set out to remove. If the recurrence in the
reliability notes was seen on a large withdrawal, a lagging host clock
during that run is the consistent explanation; a fix would stamp from chain
time (e.g. the node's block time) or add the observed skew to the TTL.

## Anything else the fix still misses

- Prepare-time bounds stay fixed across bumps by design (min-out / min-dlp /
  min-x / min-y, active-bin tolerance and expected bin). After ~8 minutes of
  bumping, a replacement can abort on those slippage guards instead of the
  deadline. That is the trade-off the PR documents, not the deadline bug —
  noted here only so the behaviour is on record.
- Calls that carry no router deadline (sBTC `initiate-withdrawal-request`,
  USDCx `burn`, cash-out `transfer`) pass through `withFreshDeadline`
  unchanged. Correct — those contracts take no deadline argument — and this
  suite's builders confirm only the three router calls carry one.
- A status-lookup outage is indistinguishable from "pending"
  (`getTransaction` swallows errors), so an outage burns a full confirmation
  window and fires a bump. Harmless for correctness (same nonce, fee-capped),
  but it means lookup health, not chain congestion, can be what spends the
  bump budget.

## Test output

Full raw logs were captured for all three commits (vitest, this file only).
Summary lines:

```
ea8e689  Tests  10 failed | 4 passed (14)   <- red: all deadline + mining + skew tests fail
49d5276  Tests  14 passed (14)              <- green on the PR #14 merge commit
a447820  Tests  14 passed (14)              <- green on current main; full suite 244 passed
```

Failing on `ea8e689` (expected): the four "every signature carries
deadline = its own sign time + TTL" tests, the four "a bump with a fresh
deadline is the tx that mines successfully" tests, and both clock-skew
tests. Passing on both (regression pins): original-confirming (x2),
status-lookup failure, fee-cap exhaustion.
