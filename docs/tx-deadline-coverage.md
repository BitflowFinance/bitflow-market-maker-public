# Fee-bump deadline coverage: findings

Testing the router deadline fix in PR #14 (`49d5276`) on top of `ea8e689`.

- Test file: `test/txDeadlineCoverage.test.ts` (12 tests)
- Red on `ea8e689`: 7 failed, 5 passed — `docs/evidence/red-ea8e689.txt`
- Green on `49d5276` / `a447820`: 12 passed — `docs/evidence/green-49d5276.txt`
- `npm test` (241 tests), `npm run typecheck`, `npm run build` all pass.

Everything is dry run: signing, broadcast and tx-status lookups are mocked. Nothing
touches the network or a funded key. The tests never import the fix's private
helpers, so the same file runs unchanged on both commits — that is what makes the
red/green comparison meaningful rather than a restatement of the fix.

## What the tests drive

The real builders and the real `submitWithConfirmation` loop; only
`makeContractCall`, `broadcastTransaction` and `fetchJson` are stubbed. The fake
clock advances on each status poll, so the confirmation window expires and
replace-by-fee actually fires. Every assertion is on what the call carried at the
moment it was signed.

| Case | Covered |
|---|---|
| add-liquidity, original + 3 bumps | yes |
| swap, original + 3 bumps | yes |
| small withdrawal (1 position), original + 3 bumps | yes |
| large withdrawal (5 positions), original + 3 bumps | yes |
| original confirms while a bump is in flight | yes |
| status lookup failure | yes |
| wall clock vs chain clock skew | yes |
| fee cap exhaustion | yes |
| one terminal outcome per submit, no duplicate | yes |

## Finding 1: the fix holds where it applies

On `ea8e689` every replacement re-signed the deadline stamped at prepare time, so
bumps 2–4 carried a deadline that had already passed: 7 of 12 tests fail. On the
fix, every broadcast — add, swap, small and large withdraw — carries
`deadline = sign time + TX_DEADLINE_SECONDS`, in the future on chain, with nonce,
amounts, slippage, post-conditions and the fee cap unchanged across bumps. The
deadline stays the trailing argument even with five positions packed into a
withdraw.

## Finding 2: yes, a large withdrawal can still hit the same symptom

The fix guarantees each broadcast gets a *full* window. It does not give the last
broadcast any *margin*. `TX_DEADLINE_SECONDS` (120) equals
`TX_CONFIRMATION_TIMEOUT_MS` (120 000 ms), and the loop waits out exactly one
confirmation window after the final bump before giving up:

```
final bump signed at T        deadline = T + 120s
loop keeps polling until      T + 120s
then bumps are exhausted      -> returns 'timeout', tx still pending
```

So the last transaction in a series expires at the very moment the code stops
watching it. A withdrawal large enough to be included more slowly than 120 s
after the final bump still mines as `ERR_DEADLINE_PASSED` (u5009) while paying the
top fee (0.15 STX) — the original report's symptom, reached through a different
route: not a stale deadline, but a window with no headroom. `test/txDeadlineCoverage.test.ts`
pins this as `the final bump has no margin left when its confirmation window ends`.

Two ways to close it, both cheap:

1. Give the deadline headroom over the confirmation window —
   `deadline = sign time + TX_DEADLINE_SECONDS + TX_CONFIRMATION_TIMEOUT_MS`. The
   plan's `min-out` / `min-dlp` / active-bin tolerance still bound the price, so a
   longer deadline does not widen what the trade may execute at.
2. Treat "the deadline I just signed has expired" as the stop condition instead of
   counting bumps, so the loop never ends holding a dead transaction.

## Finding 3: clock skew still defeats it

The deadline is stamped from the wall clock; the chain judges it against block
time. A node whose clock runs more than one TTL ahead makes even a freshly
stamped deadline already expired, and the fix cannot see that. Covered as
characterisation, not as a regression guard (it passes on both commits, because
neither can fix it). A safety margin of a few blocks, or reading the node's block
height/time before signing, would.

## Finding 4: the surrounding failure paths behave

- **Status lookup failure.** A 5xx from the tx endpoint is swallowed by
  `getTransaction` and reads as "still pending", so the loop keeps bumping. Every
  replacement still carries a live deadline — an API outage does not leave an
  expired transaction in flight.
- **Cap exhaustion.** Going 0.10 → 0.15 clamps at `MAX_TX_FEE_USTX` and returns
  `timeout_max_fee` rather than signing a fee the cap forbids; the last broadcast
  is still live.
- **Original confirms during a bump.** When the resubmit is rejected because the
  original was mined, the re-check reports the original as the single success
  outcome: one result, no duplicate terminal state, no lost confirmation.
