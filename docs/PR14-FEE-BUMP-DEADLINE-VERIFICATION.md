# PR #14 fee-bump deadline: independent verification

Tests only. No `src/` change, no network, no key, no broadcast: signing,
broadcast and the tx-status endpoint are mocked and the chain is simulated.

- **Fix under test:** `49d5276` (PR #14, "re-stamp the router deadline on every
  sign so fee bumps can succeed"), also verified on `main` = `a447820`.
- **Pre-fix baseline:** `ea8e689` (PR #13).
- **Files:** `test/feeBumpDeadline.test.ts` (13 tests) and
  `test/helpers/simulatedChain.ts` (the simulated chain).

## How the test works

The kit's real call builders, its real `signAndBroadcast` / `broadcastLiquidity`
paths and its real `submitWithConfirmation` loop run against a simulated chain
that keeps its own clock (`chainTime = wallTime + skew`), a mempool, and a
miner that orders transactions by fee rate and applies the router's deadline
rule when one lands (past the deadline -> `abort_by_response`, the node's name
for `ERR_DEADLINE_PASSED` / `err u5009`).

Only `makeContractCall` (v6 and v7), `broadcastTransaction` and `fetchJson`
(the tx-status endpoint) are replaced. `vi.useFakeTimers({ toFake: ['Date'] })`
drives the wall clock; the status lookup moves it forward one confirmation
window, so the 120 s confirmation timeout and the 120 s deadline window behave
like production.

## Cases covered

| # | Case | What is asserted |
|---|---|---|
| 1 | add-liquidity (v7 path) | original + 3 bumps; `deadline == floor(signTime/1000) + TX_DEADLINE_SECONDS` on every signature; nonce, amounts, slippage bounds, post-conditions, post-condition mode and the fee cap unchanged; fee ladder 0.05 / 0.075 / 0.1125 / 0.16875 STX |
| 2 | swap (v6 path) | same |
| 3 | small withdrawal (1 bin) | same |
| 4 | large withdrawal (40 bins) | same |
| 5 | all four calls | the trailing `(optional uint)` deadline is the only argument that changes between the original and the bumps |
| 6 | the original confirms while a bump is in flight | exactly one terminal outcome; the result names the transaction that landed; the in-flight replacement never lands; **the reported fee is the last fee signed, not the fee paid** |
| 7 | a failing tx-status lookup | read as "still pending"; the ladder continues normally |
| 8 | a status outage over the whole window | the kit reports `rbf_resubmit_failed` for a transaction the chain had already mined |
| 9 | chain clock 180 s ahead of the wall clock | every signature satisfies "sign time + TTL" and every one of them is born expired -> `abort_by_response` |
| 10 | chain clock 60 s behind the wall clock | the window only gets wider |
| 11 | fee-cap exhaustion | no signature above `MAX_TX_FEE_USTX`; a base fee already at the cap stops the ladder with `timeout_max_fee`; a ladder that reaches the cap on its last rung is clamped |
| 12 | the last attempt | its deadline expires at the exact instant the kit stops watching it (no margin) |
| 13 | large withdrawal vs a fee-rate ordered mempool | a 40-bin withdrawal never wins a block with the kit's ladder, and the same call lands on the first attempt when the fee covers its size |

## Red / green

Same two files, same command, on three commits:

| commit | `npx vitest run test/feeBumpDeadline.test.ts` | `npm test` | typecheck | build |
|---|---|---|---|---|
| `ea8e689` (pre-fix) | **13 failed** / 0 passed | 13 failed, 224 passed | ok | ok |
| `49d5276` (PR #14) | **13 passed** | 243 passed (19 files) | ok | ok |
| `a447820` (main) | **13 passed** | 243 passed (19 files) | ok | ok |

Every red failure is the same real defect: the replacement re-signs the
deadline that was prepared at call time, so the router would reject it
(`expected 1796472240 to be 1796472120` -- the prepare-time deadline instead of
the sign-time one). The raw output is attached to the PR.

## Verdict on the reported large-withdrawal recurrence

**The deadline problem does not come back as a stamping bug: the fix is
correct and size-independent.** A 1-bin and a 40-bin withdrawal both sign
`deadline = sign time + TTL` on all four broadcasts.

**But a large withdrawal still fails, and the cause is the fee ladder, not the
deadline.** Measured from the kit's own builders (`serializeCVBytes` +
`postConditionToHex` + a 180-byte envelope):

| call | args | post-conditions | # PCs | payload |
|---|---|---|---|---|
| swap | 184 B | 178 B | 2 | 542 B |
| add, 1 bin | 402 B | 296 B | 3 | 878 B |
| withdraw, 1 bin | 296 B | 456 B | 4 | 932 B |
| withdraw, 11 bins | 2 076 B | 1 956 B | 14 | 4 212 B |
| withdraw, 21 bins | 3 856 B | 3 456 B | 24 | 7 492 B |
| withdraw, 40 bins | 7 238 B | 6 306 B | 43 | 13 724 B |
| withdraw, 80 bins | 14 358 B | 12 306 B | 83 | 26 844 B |

One tuple and one NFT maybe-sent post-condition per bin
(`src/liquidity.ts:267`, `src/liquidity.ts:396`), so the payload grows linearly
with the number of bins: 14.7x for 40 bins, 28.8x for 80.

At the kit's 0.05 STX base fee that is 53.6 uSTX/byte for a 1-bin withdrawal
and 3.6 uSTX/byte for a 40-bin one. The ladder tops out at `0.05 x 1.5^3 =
0.16875` STX = 12.3 uSTX/byte, still 4.4x below the small withdrawal's rate,
and the 40-bin call needs **736 267 uSTX (0.736 STX)** to reach that rate --
4.4x more than the ladder can ever pay. Stacks orders the mempool by fee rate,
so the big call waits behind ordinary traffic; `submitWithConfirmation`
(`src/wallet.ts:253`) gives up and the position stays in the pool.

The recurrence looks like a deadline failure because there is no margin:
`TX_DEADLINE_SECONDS` (120) equals `TX_CONFIRMATION_TIMEOUT_MS` (120 000)
(`src/config.ts:215`, `src/config.ts:263`), so each attempt is watched for
exactly as long as its deadline lasts, and the last attempt expires at the
instant the kit stops watching it. A transaction that lands a second later is
mined as `ERR_DEADLINE_PASSED` -- the same symptom PR #14 removed, but caused
by the missing margin and the size-blind fee.

**The fix guarantees that each attempt is alive when it is signed. It does not
guarantee that it is included in time.**

## What the fix still misses

1. **The deadline is stamped from the host wall clock, the router judges it
   against stacks-block-time** (`src/wallet.ts:319`). The effective window is
   `TTL - skew`; a host clock 180 s behind the chain makes every signature
   dead on arrival (test 9). Derive the deadline from the node's
   burn-block-time instead.
2. **No margin between the deadline and the confirmation window**
   (`src/config.ts:215` vs `src/config.ts:263`). Test 12 pins the last
   attempt's deadline to the instant the kit gives up.
3. **The fee ladder is size-blind** (`src/wallet.ts:271-280`): the base fee is
   an absolute amount that does not know the size of the call, and three 1.5x
   rungs can only win a block for a call up to ~3.4x the size of the call the
   fee was sized for. Size the fee by bytes, or scale the ladder with the
   payload.
4. **A failing tx-status lookup is read as "still pending"**
   (`src/wallet.ts:206-215`). If the node is unreachable for the whole window,
   the kit reports `rbf_resubmit_failed` (`src/wallet.ts:297`) for a
   transaction that actually mined (test 8).
5. **The reported fee is the last fee signed, not the fee paid**
   (`src/wallet.ts:270`, logged and recorded as gas at
   `src/primitives.ts:49`). Test 6 shows 0.075 STX reported for a transaction
   that paid 0.05 STX.
6. **No reconciliation after the last timeout** (`src/wallet.ts:271-272`): the
   last replacement can still be in the mempool, nobody checks again, and
   `GUARDRAIL pending_tx` (`src/mm.ts:210`) blocks the following ticks.
7. **Minor:** the bump-budget check (`src/wallet.ts:271`) runs before the
   fee-cap check (`src/wallet.ts:276`), so a run that hits the cap on its last
   rung is reported as `timeout`, not `timeout_max_fee`.
8. **Not covered by these tests:** the slippage bounds and post-conditions stay
   frozen at prepare time and are not refreshed on a replacement, even though a
   replacement can land minutes later. PR #14's own commit message notes this;
   a large withdrawal is the most exposed case.

## Reproducing

```bash
npm ci
npx vitest run test/feeBumpDeadline.test.ts
```

To see the red run, check out `ea8e689`, copy `test/feeBumpDeadline.test.ts`
and `test/helpers/simulatedChain.ts` in, and run the same command.