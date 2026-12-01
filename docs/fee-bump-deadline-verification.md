# Fee-bump deadline fix (PR #14): independent verification

Pinned commit: `a447820d9a484768650f65116fc4d59f0912b7a5` (main, includes the
PR #14 merge `49d5276`). Old-code baseline: `ea8e689`. Tests:
`test/feeBumpDeadlineVerification.test.ts` (12 tests). Everything runs
locally with mocked signing, broadcast and tx-status lookups; no network
signing, no broadcasts, no funds.

## Method

The real builders, `signAndBroadcast` / `broadcastLiquidity` and
`submitWithConfirmation` run end to end. A simulated clock advances wall
time 61s per status poll, so each confirmation window (120s) expires
deterministically and every fee bump signs at a known time. Each mock sign
records the full call: function args, nonce, fee, post-conditions and mode.
The test file uses only the pre-fix API surface (the deadline is the
trailing argument in every builder; the expected value is sign time +
`TX_DEADLINE_SECONDS`), so the identical file runs on both commits.

## Findings

- **Fix verified.** For add-liquidity, swap (both directions), a small
  withdrawal and a large withdrawal, the original submit plus all three
  bumps (0.05 -> 0.075 -> 0.1125 -> 0.15 STX at the test cap) each carry
  `deadline = sign time + TTL`, live at sign time. A non-default TTL (45s)
  is honoured, so the window is the configured one, not a constant.
- **Nothing else moves.** Across bumps, the non-deadline args (amounts,
  min-dlp / min-out / min-x / min-y, max fees, active-bin tolerance),
  nonce, post-conditions, post-condition mode and the fee cap are
  byte-identical; fees follow the multiplier and never exceed the cap.
- **Large withdrawal does not recur at this layer.** A 48-bin withdrawal
  with trillion-scale amounts behaves exactly like the 1-bin case: the
  re-stamp is size-independent, since bin count and amounts never reach
  the deadline slot. If the reported recurrence is real, its cause sits
  outside the builder/sign path (see below), not in a size-dependent
  deadline bug.
- **Races resolve once.** The original confirming while a bump is in
  flight wins; a resubmit that fails because the original confirmed in
  the gap still reports the original; two successes in one poll and a
  bump abort each produce exactly one terminal outcome; status-lookup
  failures are treated as pending and the bump still confirms; cap
  exhaustion stops with `timeout_max_fee` and no extra sign, and an
  over-cap base fee clamps.

## What the fix still misses

- **Wall time vs chain time.** The stamp is `Date.now() + TTL`; the router
  compares against stacks-block-time. With chain time 180s ahead of wall
  time (TTL 120s), every stamp is already expired on chain at sign time
  (margin -60s in the skew test); 300s behind gives 420s of margin. The
  fix has no chain-time source, so clock skew beyond the TTL defeats it.
- **Mempool delay after the last bump.** Each broadcast gets a fresh
  window, but a bump that then sits unmined longer than the TTL still
  expires before mining. The fix removes the guaranteed-expired bump,
  not expiry itself.
- **Prepare-time bounds stay stale.** Min-out / min-dlp / active-bin
  tolerance are still the prepare-time values on every bump (as PR #14
  notes), so a late bump can abort on slippage bounds rather than the
  deadline; the two aborts are easy to confuse in reliability notes.
- Calls built without a deadline keep `(none)` and never expire, by
  design; every prepare path in the kit passes a deadline.

## Red / green evidence

- `ea8e689` + this test file: **12 failed** (every bump re-signs the
  expired prepare-time deadline).
- `a447820` + this test file: **12 passed**.
- Full suite on `a447820`: `npm test` 242 passed (19 files),
  `npm run typecheck` clean, `npm run build` clean.
