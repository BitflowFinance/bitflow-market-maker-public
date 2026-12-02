# Fee-bump deadline fix (PR #14): independent verification

**Verdict: the fix works.** Through the real `submitWithConfirmation` loop
(original + 3 fee bumps, simulated chain clock, mocked signing/broadcast),
every signature of every call type carries `deadline = sign time + 120s`:
add-liquidity, swap, small withdraw (1 bin) and large withdraw (20 bins).
The deadline defect does **not** recur on large withdrawals.

**Red / green proof** (`test/feeBumpDeadline.test.ts`, 11 tests; the file only
imports APIs present on both commits, and finds the deadline slot by position
so the same file runs on both):
- `ea8e689` (pre-fix): the 4 deadline-freshness tests **fail** — bumps re-sign
  the prepare-time deadline, already expired when the first replacement goes
  out. The other 7 tests pass (they pin pre-existing loop behaviour).
- `49d5276` / main `a447820`: **11/11 pass**; full suite 241/241, plus
  `npm run typecheck` and `npm run build` clean.

**What the tests pin.** Nonce identical across all signs; amounts, slippage
bounds (`min-dlp` / `min-x` / `min-y` / `minReceived`) and post-conditions
byte-identical; fees `50k → 75k → 112.5k → 150k` µSTX, never above the cap.
Original confirming while a bump is in flight yields exactly one terminal
outcome (also when the resubmit fails because the nonce is now used — the
recheck returns the original's success). A failed tx-status lookup is
swallowed to `null` and the loop keeps polling; recovery still confirms.
Calls without a deadline pass through unchanged.

## What the fix still misses

1. **Prepare-time bounds go stale, worst for large withdrawals.** The fix
   re-stamps only the deadline. `min-x` / `min-y` per bin, the totals and the
   post-conditions are byte-identical across all four signs (asserted), frozen
   at prepare time. The slippage tolerance (`LIQUIDITY_SLIPPAGE_BPS`) was
   sized for one 120 s window, but the RBF window runs to ~8 minutes. If the
   pool moves beyond tolerance during the bump window, the bumped tx aborts on
   min-out — same outward symptom as the old bug (fee paid, tx fails), a
   different abort code. This is the most likely explanation for a "recurrence
   on a larger withdrawal" in the reliability notes: not the deadline, the
   bounds. Suggested: re-prepare (or re-check bounds) before each bump.
2. **Wall-clock / chain-time skew is unhandled.** `txDeadline()` reads
   `Date.now()` only; no chain time enters the sign path. If the local clock
   lags chain time by more than the 120 s TTL, every broadcast — original and
   bumps alike — is dead on arrival with `ERR_DEADLINE_PASSED` despite fresh
   stamps (demonstrated: 60 s skew live, 180 s skew dead). Suggested: derive
   the deadline from a recent block header, or at least measure and warn on
   skew.
3. **Fee-cap headroom is thin by default.** The default ladder ends exactly
   at the 150 k µSTX cap on bump 3. With a lower cap (tested 100 k) the loop
   stops with `timeout_max_fee` after 2 bumps and never signs above the cap.
   If the base fee estimate is already at/near the cap during congestion, the
   kit gets zero to one effective bumps.

**Method.** `test/feeBumpDeadline.test.ts` drives the real loop with
`vi.useFakeTimers` (Date only), stubbed `makeContractCall` /
`broadcastTransaction` (v6 + v7) recording every sign, and a scripted
`fetchJson` that advances the clock 61 s per status poll. Mocks and dry runs
only; no broadcasts, no wallet funding. Full outputs:
`fee-bump-green.log` (fix) and `fee-bump-red-ea8e689.log` (old code).
