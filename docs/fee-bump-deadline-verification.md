# PR #14 fee-bump deadline fix — independent verification

**Pins:** pre-fix `ea8e689` · fix `49d5276` (PR #14) · main `a447820`.
**Verdict:** the fix is correct for the bug it targets. Every broadcast —
original and each of the three fee bumps — now signs
`deadline = floor(signMs/1000) + TX_DEADLINE_SECONDS`, with nonce, amounts,
slippage bounds, trait/principal args and post-conditions byte-identical
across bumps. The reported recurrence on a large withdrawal is **not** a
deadline effect (see below); four residual issues remain, none of them the
deadline stamping itself.

## The bug (ea8e689)

Call builders stamped the router deadline once, at prepare time
(`deadline()` in `liquidity.ts`, the equivalent in `prepareSwap`), and both
signing paths (`signAndBroadcast`, `broadcastLiquidity`) passed
`call.functionArgs` verbatim on every sign. `submitWithConfirmation` waits
`TX_CONFIRMATION_TIMEOUT_MS` (default 120 s) before the first replace-by-fee
bump, and the deadline TTL is also 120 s — so the first bump was signed with
a deadline that had already passed, and every bump after it was mined as
`ERR_DEADLINE_PASSED` (u5009) while still paying the higher fee. A
prepare-to-broadcast gap ate into the original's window the same way.

## The fix (49d5276)

Builders record `deadlineArgIndex` (the trailing `(optional uint)` router
arg) and both signing paths re-stamp that one slot via `withFreshDeadline`
at each `makeContractCall`. Nothing else in the call changes; the fee
ladder, nonce handling and polling are untouched.

## Method (three layers, invariants first)

Invariants I1–I6 are stated at the top of
`test/feeBumpDeadline.verify.test.ts`: fresh future deadline per sign;
nonce/args/post-conditions frozen; fee ladder
`min(cap, ceil(fee × multiplier))` with `timeout_max_fee` stop; exactly one
terminal outcome and no broadcast after a terminal status; chain-effective
window `= TTL − skew`.

1. **Scenarios** drive the original + 3 bumps through the real
   `submitWithConfirmation`, real builders and real signing paths (only
   `makeContractCall`, `broadcastTransaction` and the tx-status fetch are
   stubbed; each status poll advances a simulated clock). Coverage:
   add-liquidity (single + shaped 3-bin), swap both directions, withdraw
   small (1 bin) and large (12 bins), prepare gap, bump signing exactly at
   the prepared deadline, no-deadline calls, original-confirming-during-bump
   race, resubmit-throws recheck, abort, `dropped_replace_by_fee`, status
   lookup failures, cap exhaustion, base-fee-above-cap clamp, zero bumps,
   multiplier 1.1, partial-fill floors, nonce/replay, post-condition deny
   mode + byte-identity, trait-arg immutability, duplicate-bin list.
2. **Property runs:** 150 seeded configurations (TTL, timeout, multiplier,
   cap, base fee, bumps, skew, op) assert I1–I6; 60 seeded status scripts
   assert terminal uniqueness. A shrinker reduces any failing config to a
   minimal counterexample before reporting.
3. **Regression corpus:** `test/fixtures/feeBumpCorpus.json` pins 10
   scenarios (incl. residual findings) to exact outcomes; replayed in CI.

The test file imports no symbol introduced by PR #14, so the identical
file runs on `ea8e689` and fails there for the behavioural reason.

## Red / green proof

`bash test-evidence/run-red-green.sh` (outputs committed alongside):

| Commit | New suite (51 tests) |
|---|---|
| `ea8e689` pre-fix | **34 failed**, 17 passed |
| `49d5276` PR #14 | **51 passed** |
| `a447820` main | **51 passed**; full suite 281/281, typecheck + build pass |

The 17 tests that pass on `ea8e689` pin behaviour PR #14 does not change
(terminal-status handling, no-deadline calls, single-sign cases where
prepare time equals sign time, and the F2/F4 characterizations below).
Shrunk property counterexample on `ea8e689`:
`{op:add, ttlSec:30, timeoutMs:1000, pollStepMs:1000, maxBumps:1}` —
bump 1 signs 1 s after prepare with deadline `signTime+TTL−1`.

## Does the problem recur on a large withdrawal?

Not via the deadline. `submitWithConfirmation` takes no amount/size input
and both signing paths re-stamp unconditionally, so deadline behaviour is
provably identical for a 1-bin and a 12-bin withdraw — both are driven
through all three bumps above with fresh deadlines. What does scale with
size is the **bump horizon economics (F3):** mins (`min-x/min-y`, DLP burn
post-condition) are sized at prepare time and frozen, while the last bump
executes 360–480 s later (4 × 120 s windows) against a 100 bps slippage
budget. A large withdraw therefore aborts on stale mins far more readily
than a small one, which reads as "the deadline problem came back" but is a
re-pricing problem. Fix direction: re-prepare instead of bumping once the
horizon exceeds the slippage budget, or widen mins with bump age.

## Residual findings (characterized in tests, unchanged by PR #14)

- **F1 — wall clock vs chain clock (Clarity 0x000f).** The deadline is
  stamped from wall time; the routers check `stacks-block-time`. Chain
  window `= TTL − skew`: at skew ≥ TTL (120 s default) every broadcast is
  born expired on-chain and no bump can recover. Stamp from a chain-time
  read, or require TTL > worst-case skew + timeout, and log the effective
  window.
- **F2 — RBF recheck window too short.** When a resubmit throws (original
  confirmed in the gap), the recheck polls for only
  `TX_POLL_INTERVAL_MS × 2`. A confirmation visible after that window is
  reported as `rbf_resubmit_failed` — a false negative, proven in-test.
  Recheck for a full confirmation window or until the nonce advances.
- **F3 — stale mins over the bump horizon** (above).
- **F4 — duplicate bin ids (Clarity 0x0006, low).**
  `buildWithdrawLiquidityCall` sums duplicate bins into the totals and the
  DLP burn post-condition without deduplication. Unreachable from
  `prepareWithdrawLiquidity` (per-bin positions are unique); a builder-side
  uniqueness assert would close it.
- **F5 — float fee ladder (cosmetic).** `ceil(Number(fee) × multiplier)`
  drifts +1 uSTX per bump at multiplier 1.1 (50000 → 55001 → 60502 →
  66553). Harmless; pinned so a BigInt-rational ladder updates it
  deliberately.

Post-conditions (0x000a/0x000b): deny mode is preserved on every sign and
PCs are byte-identical across bumps while only the deadline arg moves —
correct, since PCs bound asset transfers and cannot see the deadline; the
router arg is the deadline enforcement. Trait/principal args (0x0007) are
likewise immutable across bumps.

## Rerun

```bash
npm install
npx vitest run test/feeBumpDeadline.verify.test.ts   # green on 49d5276+
bash test-evidence/run-red-green.sh                  # red ea8e689 / green 49d5276
npm test && npm run typecheck && npm run build
```

Mocks and simulated clock only: no network, no signing keys, no broadcasts,
no funds.
