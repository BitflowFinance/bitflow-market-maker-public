# Independent verification of PR #14 — fee-bump deadline re-stamp

aibtc bounty `mx54l5bq0831646b86` · verified commit: **49d5276** (PR #14 merge; suite also green on main a447820) · red commit: **ea8e689**

## What the tests pin down (all green on the fix — 11 tests, suite 241/241)

`submitWithConfirmation` drives the original broadcast plus all three replace-by-fee bumps with a simulated chain clock and fully mocked signing/broadcast (no network, no wallet):

- **add-liquidity, swap, small withdrawal, large withdrawal (8 bins, full position)**: every one of the 4 signatures carries `deadline = floor(sign time / 1000) + TX_DEADLINE_SECONDS`; nonce, all non-deadline function args, slippage bounds, post-conditions and post-condition mode are byte-identical across bumps.
- **Fee ladder**: 50k → 75k → 112.5k → 168.75k **capped to 150k** before broadcast; `bumps = 3`, `status = timeout`.
- **Cap exhaustion before any bump**: base fee at `MAX_TX_FEE_USTX` → `timeout_max_fee`, `bumps = 0`, exactly one signature.
- **Original confirms while a bump is in flight**: resubmit fails on the used nonce, the re-check path reports the original's `success` once and stops the ladder (no duplicate terminal outcomes).

## Red on ea8e689, green on the fix

| test | ea8e689 | 49d5276 |
|---|---|---|
| add / swap / small-withdraw / large-withdraw: fresh deadline per sign | **FAIL** (all four broadcasts re-sign the stale prepare-time stamp — `12345` in the test) | pass |
| drift-abort model (bump mines into frozen bounds) | **FAIL** | pass |
| cap exhaustion, skew, outage, race, dup-terminal, small-drift-success (fix-independent behavior) | pass | pass |

Reproduce: `git worktree` both commits, copy `test/feeBumpVerification.test.ts`, `npx vitest run test/feeBumpVerification.test.ts`. Full outputs attached (RED_OUTPUT.txt / GREEN_OUTPUT.txt).

## What the fix still misses (findings)

1. **Fresh deadline ≠ fresh bounds — the large-withdrawal recurrence.** After the fix a bump is *minable*, so it lands at a later block against **prepare-time** `minX/minY`, post-conditions and the full-position `willSendEq(totalAmount)` DLP burn. Modeled chain semantics (fail-closed post-conditions): drift beyond the 100 bps cushion aborts the mined tx (`abort_by_post_condition`) **while the bumped fee is still paid** — the original symptom, re-armed. The paired tests show the same pending episode succeeding for a small withdrawal (drift inside cushion) and aborting for a large one. Why size matters: full-position withdrawals pin the *entire* position with an Equal post-condition and span more bins, so any concurrent share change or per-bin shortfall breaks a frozen bound; small partial withdrawals keep drift inside the cushion.
2. **Wall/chain clock skew > TTL re-arms the original failure.** `txDeadline()` stamps from the wall clock. With chain time 5 minutes ahead, every freshly stamped deadline is already expired in chain time and the ladder burns the full 150k uSTX on transactions that can never mine. Suggested hardening: derive the deadline floor from the last observed chain block time, not wall time alone.
3. **Status-lookup outages read as "pending".** `getTransaction` swallows fetch failures into `null`; `pollOutcome` then cannot distinguish "confirmed" from "gone" and climbs the whole ladder on an unconfirmed (or already-confirmed) tx. The nonce-conflict re-check rescues the confirmed case, but only accidentally. Suggested: track consecutive lookup failures and surface a distinct status instead of silently bumping.

## Files

- `test/feeBumpVerification.test.ts` — the 11-test verification suite (self-contained, no network, no signing key).
- `RED_OUTPUT.txt` / `GREEN_OUTPUT.txt` — vitest runs on `ea8e689` and `49d5276`.
