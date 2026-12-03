# Fee-bump deadline fix (PR #14): independent verification

Bounty: AIBTC `mx54l5bq0831646b867f` — 150,000 sats.
Tested commit: `main` at `a447820` (includes PR #14 merge `49d5276`).
File: `test/feeBumpDeadline.audit.test.ts` (13 tests, no network, no signing,
no real broadcast — signing, broadcast and tx-status are stubbed; the
`submitWithConfirmation` loop itself is the real code). The status stub moves
a simulated clock 61s per poll, so the 120s confirmation timeout and the 120s
deadline window expire together, as in production.

## Verdict: the fix works, on every path tested

Every signature — the original plus all three replace-by-fee bumps — carries
`deadline = sign time + TX_DEADLINE_SECONDS` (120s), for add-liquidity, swap,
a small withdrawal (1 bin) and a large withdrawal (40 bins). Across bumps the
nonce never changes, amounts and slippage bounds never change, post-conditions
never change, and the fee ladder is exactly 0.05 → 0.075 → 0.1125 → 0.15 STX
(capped at `MAX_TX_FEE_USTX`).

## Does the problem recur on a larger withdrawal after the fix? No — not here

The 40-bin withdrawal goes through the same `broadcastLiquidity` path as the
1-bin one, and all 40 positions are present and identical in every one of the
4 signatures, each with a fresh deadline. The re-stamp is per-sign and
independent of position count and amounts, so there is no size-dependent
branch for the deadline to go stale on. If a post-fix large withdrawal was
seen failing in the reliability notes, the mechanism is not the deadline
stamping. The two live candidates this audit could pin down are:

- **Fee-cap exhaustion.** A big transaction needs a bigger fee, and the loop
  stops as soon as the next bump would not raise the fee: starting at the cap
  reports `timeout_max_fee` with zero bumps broadcast; reaching the cap
  mid-sequence (0.10 → 0.15 STX) stops the same way instead of broadcasting
  a bump that could never pay more. Both cases are covered by tests and
  behave as designed — but a large withdrawal that needs more than the cap
  will still never confirm, deadline or no deadline.
- **Chain-time skew** (below).

## What the fix still misses: chain-time skew

PR #14 stamps wall-clock time (`Date.now()`); the router enforces Stacks
block time, and nothing in the kit measures the gap between the two. The
tests quantify it: at +60s chain-ahead skew the fresh window shrinks from
120s to exactly 60s (still live); at +150s skew — past the TTL — even a
freshly stamped deadline is already expired the moment it is signed, so the
bump would mine as `ERR_DEADLINE_PASSED` exactly like the pre-fix bug. This
is the one residual gap, pinned by a passing documentation test
(`documents: clock skew +150s …`). A follow-up worth considering: stamp from
chain time (e.g. the Stacks node `/v2/info` burn-block time, or the latest
block) instead of wall time, or subtract a safety margin from the TTL.

## The rest of the loop holds up

- **Original confirms while a bump is in flight:** resolves on the original
  (`ok: true`, `bumps: 1`), no further bump broadcast.
- **Two txs reporting success in one poll:** exactly one terminal outcome is
  surfaced — the earliest broadcast.
- **Status-lookup failures:** transient (throw for four polls, then success)
  and permanent (always throw) both keep the loop alive, keep re-stamping,
  and never duplicate an outcome; permanent failure ends in a clean
  `timeout` after 3 bumps.
- **Abort:** an aborting original resolves immediately as a single terminal
  outcome, with no bump broadcast.

## Red / green proof

Same test file, two commits (the file uses only APIs present in both):

| Commit | Result |
| --- | --- |
| `ea8e689` (before the fix) | **9 failed / 4 passed** — the 9 failures are exactly the deadline-freshness assertions (add, swap, both withdrawals, confirm-in-flight, both lookup-failure cases, +60s skew, cap-mid-sequence). The 4 passes are the tests that do not depend on fresh deadlines. |
| `a447820` (fix included) | **13 passed / 0 failed** |

Full suite on `a447820`: 19 files, 243 tests, all pass; `npm run typecheck`
and `npm run build` clean. Per-test red/green output:
`docs/fee-bump-deadline-audit-outputs.md`.
