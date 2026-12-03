# Fee-bump deadline fix (PR #14) — independent verification

**Status: TESTS RUN 3 Dec 2026 (~21:05 WIB) — user approved proceeding past the
execution-risk flag for this repo only.** `npm ci` (124 packages, Node
v24.22.1), the new test file run on all three pins, full suite + typecheck +
build on main. Logs under `logs/`. No push, PR, AIBTC submission, wallet, or
account was created.

- Repo: `BitflowFinance/bitflow-market-maker-public`
- Pins: pre-fix `ea8e689`, fix `49d5276` (PR #14), main `a447820` — all three
  resolve as commits in the clone.
- Bounty: AIBTC "Independently verify the kit's fee-bump deadline fix (PR #14)
  with a simulated clock", 150,000 sats, closes ~8 Dec 2026. 47 submissions
  already did the basic red/green verification.

## The fix, as read

`withFreshDeadline` (`src/wallet.ts:331`) re-stamps the router deadline argument
to `sign time + TX_DEADLINE_SECONDS` on **every** sign. Both sign paths use it:
`signAndBroadcast` (v6, `src/wallet.ts:335`) and `broadcastLiquidity` (v7,
`src/liquidity.ts:444`). Every router-call builder marks its deadline slot
(`deadlineArgIndex`): add (`src/liquidity.ts:360`), withdraw
(`src/liquidity.ts:426`), swap (`src/swap.ts:178`). All prepare paths pass a
deadline — including `prepareShapedAddLiquidity` (`src/liquidity.ts:882`), the
curve strategy's main path, plus cash-out withdraw and the manual runners.
`sbtcWithdraw` / `usdcxWithdraw` carry no deadline argument at all, so there
is nothing to re-stamp there. The fix is complete across all call paths that
carry a deadline.

## Test results (actual, not expected)

`test/feeBumpDeadlineVerification.test.ts` (11 tests) drives the real
`submitWithConfirmation` loop, stubbing only signing, broadcast and tx-status,
with a simulated clock (61s per poll; 5s per poll in the F1 test). Original +
3 RBF bumps for add-liquidity, swap (v6), 1-bin and 30-bin withdrawal, and the
30-position shaped-add shape; deadline = sign time + TTL on every signature;
nonce/amounts/slippage/post-conditions byte-stable; fee ladder
0.05/0.075/0.1125/0.15 STX, never above `MAX_TX_FEE_USTX`. Edge cases:
original confirms mid-bump (one terminal outcome), transient + persistent
status-lookup failure, fee-cap exhaustion (`timeout_max_fee`), chain clock
+200s (abort on arrival).

| Run | Result | Detail |
| --- | --- | --- |
| `ea8e689` (pre-fix) | **6 failed / 5 passed** | Tests 1–5 fail on the stale prepare-time deadline (e.g. shaped-add: bump carries `1795089720`, expected `1795089842`); test 10 (F1) fails. Tests 6, 7, 8, 9, 11 pass. `logs/red-ea8e689.log` |
| `49d5276` (fix) | **10 passed / 1 failed** | Only test 10 (F1) fails. `logs/green-49d5276.log` |
| `a447820` (main) | **10 passed / 1 failed** | Only test 10 (F1) fails. `logs/green-a447820.log` |
| Full suite, `a447820` | **240 passed / 1 failed (241 total, 19 files)** | The single failure is test 10 (F1 pin, by design). All 230 pre-existing tests pass — no regressions. `logs/full-suite-a447820.log` |
| Typecheck + build, `a447820` | **both exit 0** | `logs/typecheck-build-a447820.log`. Note: repo `tsconfig.json` excludes `test/`, so typecheck/build do not cover the new test file (same as the repo's own tests). |

## Harness changes made while running (assertions unchanged)

1. **Cross-commit adaptation (needed before the first run):** the draft
   imported `txDeadline` from `src/wallet`, which does not exist on `ea8e689`
   (added by PR #14), and used `call.deadlineArgIndex`, which is also absent
   pre-fix. The test now defines `txDeadline` locally with the identical
   formula and resolves the deadline arg as
   `call.deadlineArgIndex ?? last function arg` (the deadline is the last arg
   in every builder on all three pins). Same file, same assertions, runs RED
   on `ea8e689` and GREEN on the fix commits.
2. **Two harness bugs found on the first RED attempt (7 failed, incl. 2
   timeouts) and fixed:** (a) the `fetchJson` mock did not advance the fake
   clock when a lookup threw, so `pollOutcome` looped forever on persistent
   failure — the clock now advances on every lookup, failed ones included;
   (b) the F1 test set a real 5s `TX_POLL_INTERVAL_MS`, but fake timers fake
   only `Date`, so 24 polls cost 120s of real time against the 5s vitest
   timeout — the 5s spacing now lives in simulated time (`stepMs` per
   lookup) with the real sleep at 1ms. Clean re-run: 6 failed / 5 passed,
   2.2s, zero timeouts.

## NEW findings

**F1 — `pollOutcome` skips the final status check (minor, `src/wallet.ts:225-239`).
CONFIRMED BY TEST on all three commits.** The loop is
`while (Date.now() < deadlineMs) { check all; sleep(interval); }` and returns
`timeout` without one last check. Test 10 (tx confirms at T0+117s, last poll
at T0+115s): on current code the loop reports `timeout` and broadcasts a
spurious RBF replacement for an already-spent nonce — observed result
`{ ok: true, status: 'success', txId: <original>, bumps: 1 }` with 2 signs
instead of the expected `{ ..., bumps: 0 }` with 1 sign. The outcome
self-corrects to success (the next `pollOutcome` sees the original confirmed),
but only after the phantom broadcast. Fix: one final status check after the
loop exits.

**F2 — multi-step gas reserve ignores the bump ladder (`src/mm.ts:202-213`).
Re-verified by reading on `a447820`; NOT covered by tests.** `executeGuardedPlan`
checks `stxBalance >= pf.fee * steps.length`, but each step can bump to
`MAX_TX_FEE_USTX` (up to ~3.4x the base fee with the default 1.5x ladder). A
plan can pass the `low_gas_multistep` guardrail and still run dry mid-plan
after bumps, leaving earlier steps mined and later steps failing. Fix: reserve
`MAX_TX_FEE_USTX * steps.length` (or re-check balance per step).

**F3 — failed steps still count their fee as paid (`src/primitives.ts:52-55`,
`src/mm.ts:220`). Re-verified by reading on `a447820`; NOT covered by tests.**
`settle()` sets `feeUstx: res.fee` even when `ok` is false, and
`executeGuardedPlan` sums it into `feesPaidUstx`. A timed-out step's fee —
possibly a bumped fee that was never broadcast, let alone mined — is recorded
as gas paid, overstating PnL gas costs. (Extension of known gap #9, which is
about `SubmitResult.fee` itself.)

## Already-known gaps — verified in code, NOT presented as new

1. Wall-clock deadline vs `stacks-block-time` skew; skew ≥ TTL = dead on
   arrival (`src/wallet.ts:319-320`, `Date.now()`).
2. `TX_DEADLINE_SECONDS` (120) == `TX_CONFIRMATION_TIMEOUT_MS` (120,000)
   (`src/config.ts:215,263`) — the last replacement's deadline expires as the
   loop gives up.
3. Flat fee ladder vs tx size: post-conditions grow per bin (one NFT
   maybe-sent PC per bin), so large withdrawals starve on fee-rate and hit the
   cap (`src/wallet.ts:274-278`, `src/liquidity.ts` builders).
4. Frozen prepare-time bounds (min-out/min-dlp/active-bin tolerance) — pinned
   as intended by the repo's own `test/txDeadline.test.ts`.
5. Bump-count check precedes the fee-cap check (`src/wallet.ts:271` vs `:276`):
   fee at cap + bumps exhausted returns plain `timeout`, not `timeout_max_fee`.
6. `pending_tx` guardrail holds the next tick (`src/mm.ts:208-212`) — the
   mechanism that stops a timed-out tx from being double-submitted.
7. Status-lookup outage while the original confirms → `rbf_resubmit_failed`
   despite on-chain success (`src/wallet.ts:224-235` swallows lookup errors;
   recheck window is only `2 * TX_POLL_INTERVAL_MS`, `:293`).
8. No reconciliation after final timeout (late-mining last replacement).
9. `SubmitResult.fee` reports the bumped fee when the original confirms
   (`src/wallet.ts:267,293,295`). Test 6 in the new file pins this as
   documentation (passes on all commits).

## Non-findings checked and discarded

- An `abort_by_response` on the original short-circuiting the loop looks like a
  missed rescue, but it is correct: the mined abort consumed the nonce, so no
  same-nonce bump could ever broadcast.
- No call path bypasses the re-stamp: every deadline-carrying builder sets
  `deadlineArgIndex` and every broadcast goes through `signAndBroadcast` or
  `broadcastLiquidity`.

## What remains

1. Open a PR against `BitflowFinance/bitflow-market-maker-public` with
   `test/feeBumpDeadlineVerification.test.ts` + this summary (needs a GitHub
   account with push access — do NOT push from here without approval).
2. Submit the PR link on the AIBTC bounty page (needs AIBTC agent registration
   — separate step, not done; the bounty page's install-based registration path
   failed a safety check and was not run).
3. Optional follow-up tests for F2/F3 (gas-reserve and fee-accounting pins) —
   not written yet; F1 is the test-verified new finding, F2/F3 are
   code-verified only.
