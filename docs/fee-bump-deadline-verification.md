# Fee-bump deadline fix: independent verification

Bounty: *Independently verify the kit's fee-bump deadline fix (PR #14) with a simulated clock* (aibtc `mx54l5bq0831646b867f`).

Pinned commits:

| Role | Commit | Tree |
| --- | --- | --- |
| Old code (red) | `ea8e6895fa8d88f4e21ea78dc51cdebbc79e66ee` | PR #13, before the fix |
| Fix (green) | `49d52760286fdbe1725341ee55279c40aab4f696` | PR #14 merge |
| main at test time (green) | `a447820` | CI/docs only on top of the fix |

Test: `test/feeBumpDeadline.audit.test.ts`. It drives the real
`submitWithConfirmation` loop and stubs only signing (`makeContractCall`),
broadcast (`broadcastTransaction`) and the Hiro status endpoint (`fetchJson`).
No network, no keys, no broadcasts, no fees.

```bash
npx vitest run test/feeBumpDeadline.audit.test.ts
npm test && npm run typecheck && npm run build
```

## The simulated chain

The test keeps two clocks: the bot's wall clock (fake `Date`) and the chain
clock (wall + configurable skew). Blocks arrive every 15 s. A transaction is
included when its fee clears an execution-cost threshold for that block; if the
block's time is past the call's deadline the router aborts it with
`ERR_DEADLINE_PASSED (err u5009)`, the same rule as `stacks-block-time`. A
same-nonce resubmit replaces the pending transaction (`dropped_replace_by_fee`),
a resubmit against an already-mined nonce is rejected, and the status endpoint
can lag or fail. These are the only behaviours the simulator invents; every
other step is the code under test.

## Results

Green on `49d5276` and `a447820`: 12/12 tests, full suite 242/242, typecheck and
build clean. Red on `ea8e689`: 7/12 fail, all on the deadline assertions (the
bumps re-sign the prepare-time deadline). Five tests pass on both because they
do not assert re-stamping; they cover unchanged retry behaviour.

| # | Test | ea8e689 | 49d5276 |
| --- | --- | --- | --- |
| 1 | add liquidity: original + 3 bumps, fresh deadline each sign | FAIL | PASS |
| 2 | swap: original + 3 bumps, fresh deadline each sign | FAIL | PASS |
| 3 | small (1-bin) withdrawal: original + 3 bumps | FAIL | PASS |
| 4 | large (40-bin) withdrawal: needs the 3rd bump, succeeds | FAIL | PASS |
| 5 | large withdrawal + chain clock ahead: deadline still bites | FAIL | PASS |
| 6 | control: same congestion, clocks aligned, last bump in time | FAIL | PASS |
| 7 | original confirms while a bump is in flight | PASS | PASS |
| 8 | transient status 503s retried without a needless bump | PASS | PASS |
| 9 | status outage for a whole window → false failure | PASS | PASS |
| 10 | wall clock far behind chain time: born expired | PASS | PASS |
| 11 | fee cap exhaustion: `timeout_max_fee`, never overpays | FAIL | PASS |
| 12 | prepared call is not mutated by a bumped run | PASS | PASS |

Every green run asserts, on all four signatures of the ladder (0.05 → 0.075 →
0.1125 → 0.15 STX):

- `deadline == floor(sign time / 1000) + TX_DEADLINE_SECONDS` for that signature;
- nonce constant; fee never above `MAX_TX_FEE_USTX`;
- every function argument except the trailing deadline byte-identical across
  bumps (amount, min-out / min-DLP, slippage bounds, active-bin tolerance);
- post-conditions and `PostConditionMode` identical;
- exactly one terminal outcome, one mined transaction.

On `ea8e689` the same assertions fail with e.g. `expected 1795089720 to be
1795089840`: bump 1 re-signs the deadline stamped at prepare time, so by the
time it is signed the value is already in the past. The large-withdrawal test
also flips from `success` to an on-chain deadline abort.

## Finding 1 — the fix does what it says

All four paths that carry a router deadline (add, swap, both withdrawal sizes)
now re-stamp the deadline at every signature, including all three fee bumps,
through both signing adapters (`@stacks/transactions` v6 for swaps, `stacks-tx-v7`
for liquidity). A 40-bin withdrawal costs more to execute and in the simulation
only clears at the 0.15 STX bump; it confirms because that third signature has a
fresh 120 s window. On the old code it could only be mined as `u5009`.

## Finding 2 — does the large withdrawal still fail after the fix?

**With the two clocks aligned: no.** The 40-bin withdrawal needs all three bumps
and succeeds (block T+405 s, deadline T+480 s). The reported recurrence is not
the original prepare-time bug: the bumps do get fresh deadlines.

**With chain time ahead of wall time: yes, it reproduces.** The deadline is
computed from the bot's wall clock, never from chain time. A 90 s skew eats 90 s
of every 120 s window. In the test the last bump is signed at T+360 s (deadline
T+480 s on both clocks, but chain time is already T+450 s), a fee spike holds it
until the block at chain T+495 s, and the router aborts it with `u5009` even
though every signature had a mathematically fresh deadline. The control run with
the same congestion and zero skew confirms in time. This is the same failure
signature as the original report, with a different root cause: the fix re-anchors
the deadline to *sign* time but not to *chain* time.

A second, quieter form: with aligned clocks, if inclusion takes longer than the
TTL, `submitWithConfirmation` stops polling exactly when the last deadline
expires (the confirmation timeout and the deadline window are both 120 s). The
tx then aborts on chain after the client has already returned `status="timeout"`.
The operator sees a deadline failure behind a timeout result, which is why a
"fixed" run can still look like the old bug in the explorer.

## Finding 3 — status lookup failures can report a false negative

`getTransaction` swallows every error as `null`, and `pollOutcome` cannot tell
"pending" from "unknown". Two tested consequences:

- A transient 503 burst is retried and does not cause a needless bump (test 8).
- An outage covering the whole first window makes the client bump blind. If the
  original was already mined, the bump is rejected as a used nonce; the re-check
  only waits two poll intervals, and if the outage is still on, the result is
  `rbf_resubmit_failed` while the chain holds a successful transaction (test 9).
  That is a false failure an operator may act on (e.g. re-run cash-out).

## Finding 4 — smaller reporting gaps

- When the original confirms while a bump is in flight, the result is correctly
  one `success`, but `result.fee` reports the attempted 0.075 STX bump, not the
  0.05 STX the mined original paid. `primitives.ts` uses that value for gas
  accounting, so PnL overstates gas on this path.
- `primitives.settle` reports `txId`/`fee` of the last attempt in the same way.

## What the fix still misses

1. **Deadline is not chain-anchored.** Compute `deadline` from the chain tip's
   block time (e.g. the latest block's `burn_block_time`) plus the TTL, not from
   `Date.now()`. Failing that, add an explicit skew margin larger than the
   observed host/chain drift.
2. **TTL is shorter than a realistic inclusion window.** 120 s is fine for a
   healthy chain but not for a congested one, and a large withdrawal has a higher
   execution cost and a longer queue. Increase the TTL (with the existing
   min-out / min-DLP guards still bounding price risk) or make it configurable
   per transaction size.
3. **The client stops polling when the deadline expires.** Set
   `TX_CONFIRMATION_TIMEOUT_MS` below `TX_DEADLINE_SECONDS * 1000` so the last
   abort is observable, or keep polling one block past the final deadline so the
   reported status distinguishes `timeout` from `abort_by_response`.
4. **Do not bump on unknown status.** Treat repeated lookup failures as a hold
   (or query a second node) instead of assuming pending; lengthen the post-error
   re-check beyond two poll intervals.
5. **Track the fee per tx id.** Report the fee of the transaction that actually
   mined when an earlier attempt confirms during a bump.
6. **Distinguish 404 from transport errors** in `getTransaction`, so a real
   "not found" can be handled differently from an API outage.

## Reproduce

```bash
git checkout ea8e6895fa8d88f4e21ea78dc51cdebbc79e66ee   # red: 7 failed / 5 passed
npx vitest run test/feeBumpDeadline.audit.test.ts
git checkout 49d52760286fdbe1725341ee55279c40aab4f696   # green: 12 passed
npx vitest run test/feeBumpDeadline.audit.test.ts
npm test && npm run typecheck && npm run build           # 242 passed, clean
```

Test output is attached in the pull request description (red and green runs).
