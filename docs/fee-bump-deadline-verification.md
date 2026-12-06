# Fee-bump deadline fix (PR #14) — independent verification findings

**Commits tested:** fix at `49d5276` (PR #14 merge), verified on `a447820` (current
main); pre-fix baseline `ea8e689` (parent of the fix). The only functional delta
between `ea8e689` and `a447820` in `src/` is the deadline re-stamping itself
(`git diff ea8e689..a447820 -- src/` touches only `wallet.ts`, `liquidity.ts`,
`swap.ts` for this change), which makes a clean red/green proof possible.

**Method:** `test/feeBumpDeadline.test.ts` (10 tests) drives the real call
builders and the real `submitWithConfirmation` loop with only signing/broadcast
stubbed and a simulated clock (fake `Date`; every tx-status lookup advances it
61s, expiring each 120s confirmation window and forcing replace-by-fee). The
file uses only APIs present at both commits — no `withFreshDeadline`,
`txDeadline`, or `deadlineArgIndex` — and reads the stamped deadline back from
the trailing `(optional uint)` argument of each captured `makeContractCall`.

**Red/green numbers (exact):**
- On `ea8e689`: **10/10 tests fail**, every failure the same assertion —
  stamped deadline `1795089720` (prepare time + 120s TTL) vs expected
  `1795089842` (bump sign time + TTL), i.e. each bump re-signed a deadline that
  had already passed 122s earlier. Fee ladder, nonce, args and post-conditions
  assertions all hold on the old code; only freshness fails.
- On `a447820`: **10/10 pass**; full suite **240/240** (230 pre-existing + 10
  new), `npm run typecheck` and `npm run build` clean. Full red/green test output is attached to the pull request description.

**What was verified:** add / swap / 1-bin withdraw / 32-bin withdraw through
original + 3 bumps (fee ladder 0.05 → 0.075 → 0.1125 → 0.15 STX capped, one
shared nonce, args and post-conditions identical except the deadline slot,
deadlines strictly increasing); original confirming while a bump is in flight
(single terminal outcome, original txid); resubmit throwing on a used nonce
(recheck finds the original success); status-lookup failures (`getTransaction`
null) not stalling the loop; fee-cap exhaustion (`timeout_max_fee`, fee never
above cap, last stamp still fresh); a call prepared 300s before first broadcast
still signing a fresh deadline.

## The large-withdrawal recurrence: does it reproduce, and why?

**Not as a stamping bug.** The 32-bin withdrawal test passes on the fix and
fails on `ea8e689` exactly like the 1-bin one: stamping is size-independent
(one trailing arg, re-stamped in `broadcastLiquidity` for every caller —
tick primitives, manual runners and cash-out all funnel through the two fixed
broadcast functions; there is no other router-call broadcast path in `src/`).
So a post-fix large withdrawal cannot be carrying a prepare-time deadline.

Three code-level mechanisms can still produce the same symptom
(`ERR_DEADLINE_PASSED`, err u5009) on a large withdrawal after the fix:

1. **Wall clock vs chain time.** The stamp is `Date.now()` + 120s
   (`txDeadline`), but the router compares against stacks block time. If block
   time runs ahead of the bot host's wall clock by more than the TTL, a
   just-stamped deadline is already in the chain's past. Pinned by the
   clock-skew test (chain +150s ⇒ stamp < chain now at sign time). The fix
   takes no chain-time input, so it cannot cover this.
2. **Fresh window ≠ inclusion.** Each broadcast gets its own 120s, but the
   plan still lives only ~8 minutes (4 broadcasts × 120s, defaults
   `TX_DEADLINE_SECONDS=120`, `TX_CONFIRMATION_TIMEOUT_MS=120000`,
   `TX_MAX_FEE_BUMPS=3`). If none of the four broadcasts is mined inside its
   window, the last one expires exactly as before — the fix removes the
   *guaranteed* expiry, not expiry under sustained congestion.
3. **Fee estimation is size-blind.** `estimateFee` prices a generic
   contract call from mempool percentiles (clamped to
   `[MIN_TX_FEE_USTX, MAX_TX_FEE_USTX]` = [0.01, 3] STX by default) and the
   bump ladder multiplies that by 1.5×; nothing scales with bin count.
   Withdrawals are never chunked (`prepareWithdrawLiquidity` puts every bin
   in one call, with a post-condition per bin), so a 32-bin withdrawal is a
   much larger tx competing at a 1-bin fee — the most likely reason the
   symptom correlates with withdrawal size. Over the ~8-minute plan life the
   prepare-time min-x/min-y bounds can also abort a large withdrawal for
   slippage reasons, a different failure that reliability notes may conflate.

**Minor reporting quirk (pre-existing, not part of the fix):** when the
original confirms after a bump was broadcast, `SubmitResult.fee` reports the
bump's fee (the loop's current `fee` variable), not the fee the confirmed
original actually paid — logs/metrics overstate the fee in that race.

**Bottom line:** PR #14 does what it claims on every path we could drive;
the residual large-withdrawal risk is clock basis + inclusion economics, not
stale stamping. If Bitflow wants the recurrence closed, the levers are a
chain-time-aware stamp (or larger TTL margin), size-aware fee estimation,
and/or chunking large withdrawals.
