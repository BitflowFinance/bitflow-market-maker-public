# test: cover the fee-bump deadline fix across add, swap and withdrawals

Independent test coverage for #14, submitted for the bounty
"Independently verify the kit's fee-bump deadline fix (PR #14) with a simulated clock".

Dry run only: signing, broadcast and tx-status lookups are mocked. No network, no
funded wallet, no live fees.

## What this adds

`test/txDeadlineCoverage.test.ts` — 12 tests driving the real builders and the real
`submitWithConfirmation` loop. The fake clock advances on every status poll, so the
confirmation window actually expires and replace-by-fee actually fires. Assertions
are made against what each call carried at the moment it was signed.

`docs/tx-deadline-coverage.md` — one-page findings.

`docs/evidence/` — the raw run on both commits.

## Red before, green after

The test file deliberately never imports the fix's private helpers
(`txDeadline`, `withFreshDeadline`, `deadlineArgIndex`), so the same file runs
unchanged on the pre-fix commit and fails there.

| Commit | Result |
|---|---|
| `ea8e689` (before the fix) | 7 failed, 5 passed — `docs/evidence/red-ea8e689.txt` |
| `49d5276` (PR #14 merged) | 12 passed — `docs/evidence/green-49d5276.txt` |

`npm test` (241 tests), `npm run typecheck` and `npm run build` all pass on this branch.

## Coverage against the brief

- add-liquidity, original plus three fee bumps
- swap, original plus three fee bumps
- small withdrawal (one position), original plus three fee bumps
- large withdrawal (five positions), original plus three fee bumps
- original confirms while a bump is in flight
- tx-status lookup failure
- wall clock versus chain clock skew
- fee cap exhaustion
- one terminal outcome per submit, no duplicate

Every broadcast is checked for `deadline == sign time + TX_DEADLINE_SECONDS`, in the
future on chain, with nonce, amounts, slippage, post-conditions and the fee cap
unchanged.

## Does it still recur on a larger withdrawal?

**Yes, and here is why.**

The fix guarantees each broadcast gets a full window. It does not give the last
broadcast any margin. `TX_DEADLINE_SECONDS` (120) equals `TX_CONFIRMATION_TIMEOUT_MS`
(120 000 ms), and the loop waits out exactly one confirmation window after the final
bump before giving up:

```
final bump signed at T        deadline = T + 120s
loop keeps polling until      T + 120s
then bumps are exhausted      -> returns 'timeout', tx still pending
```

The last transaction in a series expires at the very moment the code stops watching
it. A withdrawal slow enough to be included after that still mines as
`ERR_DEADLINE_PASSED` (u5009) while paying the top fee — the original symptom, reached
by a different route: not a stale deadline, but a window with no headroom.

Two cheap ways to close it:

1. Stamp the deadline with headroom over the confirmation window
   (`sign time + TX_DEADLINE_SECONDS + TX_CONFIRMATION_TIMEOUT_MS`). The plan's
   `min-out` / `min-dlp` / active-bin tolerance still bound the price, so a longer
   deadline does not widen what the trade may execute at.
2. Treat "the deadline I just signed has expired" as the stop condition instead of
   counting bumps, so the loop never ends holding a dead transaction.

## Also worth knowing

- **Status lookup failure is handled safely.** A 5xx reads as "still pending", the
  loop keeps bumping, and every replacement still carries a live deadline.
- **Clock skew still defeats the fix.** The deadline is stamped from the wall clock
  while the chain judges it against block time; a node more than one TTL ahead makes
  even a fresh deadline already expired. Covered as characterisation, not as a
  regression guard, because neither commit can fix it.
- **Cap exhaustion stops cleanly** at `MAX_TX_FEE_USTX` with `timeout_max_fee`, and
  the last broadcast is still live.
