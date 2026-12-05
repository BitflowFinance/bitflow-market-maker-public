# Independent verification of the PR #14 fee-bump deadline fix — one-page summary

**Scope.** `submitWithConfirmation` driven end-to-end (real call builders, real
bump loop) with only signing/broadcast and the tx-status fetch stubbed, under a
simulated clock. New suite: `test/feeBumpDeadlineVerification.test.ts` (14 tests).
Tested commit: `a447820` (main, includes PR #14 at `49d5276`). Pre-fix baseline:
`ea8e689`. All runs offline: no network, no real signing, no broadcasts.

## Verdict on the fix

The fix does what PR #14 claims. For **add-liquidity, swap, a small (1-bin)
withdrawal and a large (40-bin) withdrawal**, the original submission plus all
three fee bumps each sign `deadline = own sign time + TX_DEADLINE_SECONDS`, with
nonce, amounts, slippage bounds (min-out / min-dlp / min-x / min-y) and
post-conditions byte-identical across the ladder, and the fee ladder exactly
0.05 → 0.075 → 0.1125 → 0.15 STX (cap). On `ea8e689` the same tests fail on the
first bump: it re-signs the prepare-time deadline (assertion sample: signed
`1795089720`, expected `1795089842` = bump sign time + 120 s).

**Red/green:** the suite is 8 failed / 6 passed on `ea8e689` and 14/14 green on
the fix. Every failure on the old code is a deadline-freshness assertion; the 6
tests that pass on both pin loop semantics the fix did not change (see below),
so the red is attributable to the deadline bug, not to test harness drift. The
suite deliberately avoids importing fix-only helpers (`txDeadline`,
`withFreshDeadline`, `deadlineArgIndex`) so it runs unmodified on both commits.

## The large-withdrawal question

**The deadline problem does not recur on a large withdrawal.** A 40-bin
withdrawal shows byte-for-byte the same deadline behaviour as a 1-bin one: the
re-stamp happens in `broadcastLiquidity` at sign time, independent of call size,
and all 40 positions are present in every sign. If your reliability notes show
a large withdrawal failing after the fix, the deadline mechanism is not the
cause; two candidates these tests did surface:

1. **Absolute-fee ladder vs. tx size.** `estimateFee` is a mempool-percentile
   figure that never looks at the transaction's size, and the bump ladder/cap
   are absolute amounts. A 40-bin call is a much larger transaction competing
   at the same absolute fee, so it is the most likely call to sit pending,
   burn all 3 bumps, and end at the cap as `timeout` / `timeout_max_fee` —
   a fee-market failure that *looks* like the old deadline failure (tx never
   mines, fees spent) but is not `ERR_DEADLINE_PASSED`. Worth checking the
   failing tx's on-chain status: `abort_by_response` with err u5009 would
   indict the deadline; a tx that simply never mined indicts the fee.
2. **Wall-clock vs chain-clock skew (below).** A large tx waits longest for
   block space, so it has the most exposure to the skew window.

## What the fix still misses

**Deadlines are stamped from the local wall clock; the router enforces them
against chain block time, and nothing in the sign path reads chain time.**
Characterized in tests with a simulated chain clock (chain = wall + skew):

- skew +90 s (chain ahead): every broadcast still mines, but its real window
  shrinks to TTL − skew (30 s of the 120 s TTL).
- skew +150 s (chain ahead by more than the TTL): **every broadcast — original
  and all bumps — is already expired on chain at sign time**, even though the
  fix performs exactly as specified. This is the one post-fix route back to
  `ERR_DEADLINE_PASSED` found by this verification. Mitigations: stamp from a
  chain-time read, add a skew margin to `TX_DEADLINE_SECONDS`, or keep the
  host clock NTP-synced (operational, not code).
- skew −90 s (host ahead): harmless; deadlines only gain room.

## Loop semantics verified (unchanged by the fix, now pinned by tests)

- Original confirming while a bump is in flight: the resubmit's broadcast
  rejection triggers a re-check and the result resolves to the original's
  success — exactly one terminal outcome.
- Tx-status lookup failures are read as pending (never as failure); a tx whose
  lookups fail for a whole window still gets its bump and can then confirm.
- A superseded tx reporting `dropped_replace_by_fee` does not mask the bump
  that mined; when two txs read success, the first terminal polled wins and
  the outcome is reported once.
- Fee cap: a bump that cannot exceed the current fee is never signed
  (`timeout_max_fee`); starting at the cap signs no bump at all.

## Evidence

- `test-output-ea8e689-red.txt` — full suite output on `ea8e689`: 8 failed / 6 passed.
- `test-output-fixed-green.txt` — full suite output on `a447820`: 14/14 passed.
- Full repo checks on the fix commit with this suite added: `npm test`
  244/244, `npm run typecheck`, `npm run build` — all pass.
