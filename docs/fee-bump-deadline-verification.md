# Independent verification of PR #14 (fee-bump deadline fix)

**Pins:** pre-fix `ea8e689` · fix merge `49d5276` (PR #14) · main `a447820`.
**Suite:** `test/feeBumpVerification.test.ts` (18 tests, zero src changes),
SHA256 `a2f8b7e83c9ca7cfeba849bc5bef3db4752b43b14b6348e7aba0e42614c717bd`.
**Result:** identical file — **10 fail on `ea8e689`, 18 pass on the fix**
(`npm test`: 248 pass; `typecheck` + `build` pass).

## Method

The suite drives the real `submitWithConfirmation` loop with a simulated
chain clock and mocked signing/broadcast/status lookups only. No network, no
keys, no broadcast. The simulated chain keeps its own time (wall time + a
skew), mines each tx at a scripted delay, and applies the router's checks at
mining time: a call whose deadline has passed on chain time aborts with
`ERR_DEADLINE_PASSED` (u5009); a withdrawal whose realised out-amount falls
below its prepare-time min aborts on min-out. So the tests assert what would
actually mine, not only what was signed.

## Verdict: the deadline fix is complete

All four call kinds — add-liquidity (v7), swap both directions (v6), small
(1-bin) and large (32-bin) withdrawals — sign all four broadcasts (original
+ 3 bumps, fees 0.05 → 0.075 → 0.1125 → 0.15 STX, never above the cap) with
deadline = sign time + TTL, while nonce, amounts, slippage, post-conditions
and the fee cap never change. Calls without a deadline pass through
unchanged. The 8 tests that pass on the old code too are the ones that do
not depend on the fix (cap, no-deadline passthrough, skew-abort, blind
lookups under a long TTL) — they pin behaviour the fix was never meant to
change.

## What the fix still misses

1. **Large withdrawals can still abort after a bump — via stale min-out
   bounds, not the deadline.** `calcWithdrawAmounts` freezes min-x/min-y
   from the prepare-time snapshot (`LIQUIDITY_SLIPPAGE_BPS` = 100), and
   nothing re-stamps them. A 2% adverse move during the bump window aborts
   the bumped withdrawal even though its deadline is live; 0.5% still
   mines. The threshold is exactly the 100bps tolerance (100bps passes,
   101bps aborts). This is the reported "recurrence on a larger
   withdrawal": with N bins, one breaching bin aborts the whole tx, so the
   risk grows with size — and cash-out (all bins, 100%) is the most
   exposed path.
2. **With the default config an original can never confirm after its first
   window.** `TX_DEADLINE_SECONDS` (120s) equals
   `TX_CONFIRMATION_TIMEOUT_MS` (120s), so the original's deadline expires
   exactly when its window ends. The "original confirms while a bump is in
   flight" race therefore always resolves to the original's deadline abort
   with the bump dropped (exactly one terminal outcome — verified). With a
   600s TTL the original can confirm in the second window, also as the
   single outcome.
3. **Blind status lookups report failures for txs that confirmed.** If
   every lookup throws, the kit reports `timeout` (or
   `rbf_resubmit_failed` when the original confirmed in the resubmit gap)
   while the tx is `success` on chain — proven by a lookup after
   connectivity is restored. On the resubmit-failure path the report also
   claims the bumped fee that was never paid, and `bumps` counts a
   broadcast that never happened.
4. **The fix assumes wall time tracks chain time.** With the chain 60s
   ahead, every "fresh" deadline carries only a 60s window; 150s ahead,
   even the original is dead on arrival. Nothing in the kit measures
   chain time.

## Suggested follow-ups

Re-check (or re-stamp) the min-out bounds before each bump; distinguish a
lookup outage from a genuine timeout instead of bumping blindly and
reporting failure; record fee/bumps only for broadcasts that actually
happened; consider stamping deadlines from chain time, or a skew margin,
rather than the wall clock.
