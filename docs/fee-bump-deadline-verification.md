# Fee-bump deadline fix (PR #14): independent verification

## Verdict

The fix works. Every signed broadcast in the replace-by-fee loop, original
plus all three bumps, carries `deadline = sign time + 120s TTL` for
add-liquidity, swap, small withdrawal and large withdrawal, including the
real `prepareWithdrawLiquidity` path at 100 percent. The deadline problem
does **not** recur on a large withdrawal after the fix. What can still fail
on a large withdrawal is different: the prepare-time min-out bounds, not the
deadline. See "What the fix still misses" below.

## What was tested

File: `test/feeBumpVerification.test.ts` (14 tests). Run it with
`npx vitest run test/feeBumpVerification.test.ts`. It drives the real
`submitWithConfirmation` loop with only signing, broadcast and chain reads
stubbed, on a simulated clock (61s per status poll). No network, no signing
keys, no live funds. The tests import only APIs that exist on both the old
and the fixed code, so the same file runs red on the old code and green on
the fix.

| Case | Result on fix | Result on ea8e689 |
|---|---|---|
| Add-liquidity, original + 3 bumps, deadline = sign time + TTL | pass | fail (bumps re-sign the prepare-time deadline) |
| Swap via `signAndBroadcast`, same | pass | fail |
| Small withdrawal, same | pass | fail |
| Large withdrawal (5 bins, 1e9 micro-units per bin), same | pass | fail |
| Large withdrawal via real `prepareWithdrawLiquidity` (100 pct) | pass | fail |
| Builders record `deadlineArgIndex` at the trailing deadline slot | pass | fail (undefined) |
| Original confirming while a bump is in flight: one outcome, original wins, no third broadcast | pass | pass (pre-existing) |
| Bump confirming: one outcome, on the bump txid | pass | pass (pre-existing) |
| Status lookup failure: absorbed, run still resolves once | pass | pass (pre-existing) |
| Fee-cap exhaustion: `timeout_max_fee`, fee never above cap | pass | fail (deadline part only; cap logic pre-exists) |
| Call without a deadline passes through unchanged | pass | pass (pre-existing) |
| Clock skew 30s: every signed deadline still ahead of chain time | pass | fail |
| Clock skew 180s: freshly stamped deadline already past in chain time | pass (pins the gap) | fail (stale deadlines) |
| No-deadline marking: `deadlineArgIndex` undefined | pass | pass |

Totals: 14/14 pass on the fix (tested at main `a447820`, after the PR #14
merge `49d5276`); 9 fail and 5 pass on the old code `ea8e689`. Full suite
on the fix: 244 tests pass, `npm run typecheck` and `npm run build` pass.

## Invariants held on every bump

Nonce fixed (7). Amounts, slippage bounds (`minReceived`, `minDlp`,
`minX`, `minY`), post-conditions and post-condition mode identical across
all four signs. Fee ladder exactly 0.05, 0.075, 0.1125, 0.15 STX, never
above `MAX_TX_FEE_USTX`. Exactly one terminal outcome per run: no duplicate
success, no broadcast after resolution.

## What the fix still misses

1. **Min-out bounds are prepare-time values.** The fix re-stamps only the
   deadline. `minX`/`minY` (and `minReceived`/`minDlp`) are fixed at prepare
   time with `LIQUIDITY_SLIPPAGE_BPS`. During the up-to-8-minute RBF window
   the pool can move, and a large withdrawal can then abort on min-out even
   though its deadline is fresh. Large withdrawals carry the largest
   absolute min amounts, so the same relative price move bites hardest
   there. If a post-fix large withdrawal was seen failing, this is the
   likely cause, not the deadline: the on-chain error would be a min-out
   abort, not `ERR_DEADLINE_PASSED` (err u5009). A follow-up could re-check
   or re-stamp the min bounds at each bump, or fail the run early when the
   quote moves past tolerance.
2. **Wall-clock trust.** `txDeadline()` stamps `Date.now()`. It never reads
   chain time. If the chain runs more than one TTL (120s) ahead of the wall
   clock, even a freshly stamped deadline is already expired in chain time
   and the tx is still rejected with `ERR_DEADLINE_PASSED`. A follow-up
   could anchor the deadline to the latest Stacks block time, add a skew
   margin, or refuse to sign when node time and wall time disagree by more
   than a threshold.
