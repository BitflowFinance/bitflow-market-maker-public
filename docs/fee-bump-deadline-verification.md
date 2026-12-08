# Fee-bump deadline fix (PR #14) — independent verification

Bounty mx54l5bq0831646b867f. Tested commit `a447820` (main, includes the PR
#14 merge `49d5276`); red proof against `ea8e689` (pre-fix). Suite:
`test/feeBumpDeadlineMatrix.test.ts` — 14 tests, all offline (signing and
broadcast stubbed, tx-status polled against a simulated chain clock).

## What was verified

`submitWithConfirmation` drives the original submit plus all three fee bumps
(0.05 → 0.075 → 0.1125 → 0.16875 STX at the default 1.5× multiplier) for:

- add-liquidity (`add-relative-liquidity-same-multi`, stacks-tx-v7 path)
- swap (`swap-x-for-y-simple-range-multi`, @stacks/transactions v6 path)
- small withdrawal (1 bin) and large withdrawal (48 bins, whale amounts)

For every signature the suite asserts:

- the trailing `(optional uint)` deadline equals `floor(sign time / 1000) +
  TX_DEADLINE_SECONDS` — i.e. each broadcast gets its own full window;
- everything else is byte-identical across bumps: nonce, amounts, slippage
  bounds (`min-dlp`, `min-received`, `min-x`/`min-y`), post-conditions,
  post-condition mode;
- the fee sequence follows the RBF rule and never exceeds `MAX_TX_FEE_USTX`.

Edge cases covered: the original confirming while a bump resubmit is rejected
(nonce already consumed — the catch-path recheck resolves on the original
txid), the bump itself being the confirming tx, transient and persistent
tx-status lookup failures, wall-vs-chain clock skew, fee-cap exhaustion
(`timeout_max_fee`), and calls without a deadline passing through untouched.

Red/green: on `ea8e689` the 8 tests that exercise bumps fail (each bump
re-signs the expired prepare-time deadline); on the fix all 14 pass.
`npm test` (the two `console.test.ts` POSIX-mode assertions fail on Windows
only — they pass on the Linux CI runner), `npm run typecheck`,
`npm run build` all clean.

## Does the problem recur on a larger withdrawal? Yes — under congestion, and the fix cannot prevent it.

The fix guarantees each *signature* a fresh 120 s window, but the router
checks the deadline against `stacks-block-time` at *inclusion*, not at
broadcast. A 48-bin `withdraw-liquidity-same-multi` is a substantially larger
transaction than a 1-bin one: longer argument list, more post-conditions,
more execution work. Inclusion latency grows with transaction size and
mempool congestion while `TX_DEADLINE_SECONDS` stays fixed at 120 s. When
inclusion latency exceeds the TTL, the transaction is mined as
`ERR_DEADLINE_PASSED` no matter how fresh the stamp.

The suite demonstrates this directly: with a simulated +200 s inclusion
delay for a 48-bin withdraw, the first broadcast's deadline passes long
before the chain can include it, and `pollOutcome` reports
`abort_by_response` before any bump is even attempted. Fee bumps do not
rescue the case, because each replacement inherits the same size-driven
latency while the TTL is unchanged.

Practical mitigations (not in this PR): split very large withdrawals into
batches, scale `TX_DEADLINE_SECONDS` with position count, or treat an
`abort_by_response` carrying `ERR_DEADLINE_PASSED` as bump-worthy instead of
terminal.

## What the fix still misses

1. **Wall-clock vs chain-time skew.** `txDeadline()` stamps from the signer's
   `Date.now()`, but enforcement uses `stacks-block-time`. A signer clock
   running `s` seconds behind chain time shrinks the effective window to
   `TTL − s`; skew ≥ TTL makes every signature stillborn — operationally
   indistinguishable from the original bug. Stamping from the node's chain
   tip (`/v2/info` block time) would close this.
2. **`timeout` is not terminal.** After the bump ladder exhausts, the last
   signed transaction remains in the mempool with a live deadline and can
   still be mined up to ~TTL later; the caller has already been told the
   operation failed. The resubmit-failure recheck window is only
   `2 × TX_POLL_INTERVAL_MS` (~10 s), so an original that confirms slightly
   later is reported `rbf_resubmit_failed` even though it succeeded. A
   deferred-resolution state or a longer recheck would remove the false
   negatives.
3. **First-window edge.** With defaults, `TX_CONFIRMATION_TIMEOUT_MS` equals
   `TX_DEADLINE_SECONDS`, so the original's window ends exactly when bump 1
   signs — intended per the PR description, but an operator raising the
   confirmation timeout above the TTL lets the original expire before its
   first replacement.

None of these are regressions; the fix is correct and strictly better than
`ea8e689`. They are residual risks worth a follow-up.
