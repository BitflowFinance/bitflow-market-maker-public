# Fee-bump deadline fix (PR #14): independent verification

**What was verified:** `test/feeBumpDeadline.test.ts` (13 tests) drives the original
submit plus all three fee bumps through the real `submitWithConfirmation` loop
with a simulated chain clock and mocked signing/broadcast — no network, no keys,
no live fees. The simulated chain models the checks the deployed routers
actually enforce, read from `dlmm-liquidity-router-v-1-2` and
`dlmm-swap-router-v-1-2` on api.hiro.so: deadline vs `stacks-block-time`
(u5009 liquidity / u2012 swap), per-bin min-x/min-y enforced by the DLMM core
on every bin of a withdraw, router-level total minimums (u5002/u5003), and the
swap's min-received (u2003). All minimums are prepare-time values; the chain
moves reserves between prepare and mine time by a configured drift.

**Red/green:** the same file run on `ea8e689` (pre-fix) fails 9 of 13 tests —
every deadline-freshness assertion (bump 2 re-signed the prepare-time deadline,
`expected 1796212920 to be 1796213042`). On `49d5276` and later all 13 pass.
`npm test` (243 tests), `npm run typecheck` and `npm run build` all pass.
Full outputs: `test-output-old.txt` / `test-output-fix.txt` (attached to the
bounty submission; not committed).

## Findings

**1. The deadline fix works — for every call type.** Add-liquidity, swap, and
both small (1-bin) and large (12-bin) withdrawals: each of the 4 signatures
carries deadline = its own sign time + 120s, and nonce, amounts, slippage,
post-conditions and the fee cap (0.05 → 0.075 → 0.1125 → 0.15 STX) never
change across bumps. All deadline-carrying calls go through the two
re-stamping sign paths (`signAndBroadcast`, `broadcastLiquidity`); the cash-out
STX sweep carries no deadline, so there is no third path the fix misses.

**2. The deadline problem does NOT recur on a large withdrawal — but the
bumped large withdrawal can still fail, on stale minimums.** Mined after the
bumps with one bin's reserves down 2% (the rest down 0.5%, slippage 1%), the
12-bin withdrawal aborts with `ERR_MINIMUM_X_AMOUNT` (u5002) even though its
deadline is fresh; the 1-bin withdrawal under the same window succeeds. Why:
the per-bin minimums, the total minimums and the inflow post-conditions are
all fixed at prepare time, and the withdraw is atomic — the DLMM core enforces
each bin's minimum, so one bin breaching kills the whole call. The failure
probability therefore grows with bin count, and PR #14 knowingly leaves every
non-deadline prepare-time bound stale for the ~8-minute bump window. Same
shape for swaps (stale min-received) and adds (stale min-dlp). The symptom
looks identical to the old bug (bumped tx fails, higher fee paid) but the cause
is now u5002/u5003, not u5009.

**3. Clock skew is not covered by the fix.** Deadlines are stamped from the
wall clock, but the router judges them against `stacks-block-time`. With the
chain 180s ahead, even the first broadcast is already expired in chain time
and mines u5009 on the fixed code. With the chain behind, the bumped tx
confirms — but stays valid far longer in chain time than the kit intended, so
stale price bounds execute late. The kit never reads chain time; stamping
from the latest block's `burn_block_time` (or adding a skew margin) would
close this.

**4. Races and failures are handled cleanly.** Original confirming (or
aborting) in the gap before a resubmit is reported exactly once, attributed to
the original tx; the bump is never broadcast and can never mine. Status
lookup failures (Hiro 500s) are survived — polling continues, bumps proceed.
Cap exhaustion stops at `MAX_TX_FEE_USTX` with `timeout_max_fee` and never
broadcasts above the cap. Zero duplicate terminal outcomes in all 13 scenarios.

**What the fix still misses:** only the deadline is re-stamped. The remaining
exposure is (a) stale prepare-time minimums/post-conditions over the bump
window — worst for large multi-bin withdrawals — and (b) wall-clock vs
chain-time skew. Neither loses funds beyond the fee of a failed tx (the
aborts are fail-closed), but both reproduce the user-visible symptom the fix
was meant to end.
