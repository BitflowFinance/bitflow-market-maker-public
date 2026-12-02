# Independent verification of PR #14 — fee-bump deadline re-stamp

**Pinned commits.** Fix under test: `49d5276` ("fix: re-stamp the router deadline
on every sign so fee bumps can succeed (#14)"), run on main `a447820` (two
docs/CI commits later, no code changes to the paths involved). Pre-fix
baseline: `ea8e689`. Suite: `test/feeBumpDeadlineVerification.test.ts`
(8 tests). Only the network boundary is mocked; the call builders, both
broadcast paths (`signAndBroadcast` v6, `broadcastLiquidity` v7) and
`submitWithConfirmation` are the real code. A simulated chain clock (skewable
against the wall clock) and miner model apply the on-chain rule: a tx mined
once stacks-block-time passes the deadline in its signed args is mined as
`abort_by_response` (ERR_DEADLINE_PASSED, u5009), consumes the nonce, and
still pays its fee.

## Result

7 of 8 tests fail on `ea8e689` and pass on the fix. The 8th (small withdrawal
mined inside the first window, no bump) passes on both — it is the control
case: with no bump signed, the bug cannot bite.

Verified on the fix, driving the original submit plus all three fee bumps
through `submitWithConfirmation` for add-liquidity, swap, a small (1-bin) and
a large (40-bin) withdrawal:

- Every signature — original and every bump — carries
  `deadline = its own sign time + TX_DEADLINE_SECONDS`. On the old code every
  bump re-signed the prepare-time deadline, which had already passed when the
  first replacement went out (the confirmation timeout equals the TTL), so
  every bump was guaranteed to be mined as a fee-paying failure.
- Nonce, amounts, slippage bounds (min-out / min-dlp / total min-x/min-y),
  post-conditions and all other args are byte-identical across bumps; the fee
  steps 1.5× per bump and never exceeds `MAX_TX_FEE_USTX` (cap exhaustion
  ends in `timeout_max_fee`, not an over-cap broadcast).
- The original confirming while a bump is in flight resolves exactly once,
  to the original; status-lookup failures are treated as pending and the tx
  still resolves on the bump. Zero duplicate terminal outcomes in every
  scenario.

## Does the problem recur on a larger withdrawal? Yes — twice, neither time
## because of the bump's own deadline

1. **The stale original is still live.** Re-stamping gives the *replacement*
   a fresh deadline; it cannot recall the already-signed original sitting in
   the mempool. A large withdrawal is exactly the tx most likely to still be
   pending when its first deadline lapses (bigger payload, same fee
   schedule). If a miner includes the stale original after that point, it is
   mined as `abort_by_response` (u5009), the nonce is consumed, the fee is
   paid, and the correctly re-stamped bump can never land — demonstrated in
   the "STALE original" test, where the bump's deadline is provably fresh
   and the operation still aborts on the original. The window is the gap
   between the original's deadline passing and the replacement actually
   taking over the mempool slot; the fix narrows the damage (the bump is
   right there to take over) but does not close the window.

2. **Clock skew defeats the stamp.** `txDeadline()` reads the signer's wall
   clock (`Date.now()`); the router enforces chain block time. With the wall
   clock 180s behind chain time (TTL is 120s), every signature — original and
   bumps — is born expired on-chain, even though each one is stamped exactly
   `sign time + TTL` (skew test). The fix never consults chain time, so an
   operator with a drifting clock gets the pre-fix failure mode back, on any
   operation size.

## Suggested follow-ups (not in this PR)

- Stamp from a chain-time estimate (e.g. the latest block's `burn_block_time`
  / stacks tip time seen during preflight) instead of the wall clock, or at
  least warn when local time drifts from the node's.
- Accept that a pending router tx becomes a liability the moment its
  deadline passes: the only safe recovery is the replacement landing first,
  which argues for bumping *before* the deadline lapses rather than after a
  full confirmation timeout equal to the TTL.

## Evidence

- `npm test` with this suite on `49d5276`+: 8/8 pass; full repo suite
  238/238 pass; `npm run typecheck` and `npm run build` pass.
- Same suite on `ea8e689`: 7 fail / 1 pass (the no-bump control case).
- Mocks and dry runs only: no broadcasts, no wallet funding, no live fees.
