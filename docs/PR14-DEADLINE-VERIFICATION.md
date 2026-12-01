# PR #14 deadline fix — independent verification

Verification of `49d5276` ("fix: re-stamp the router deadline on every sign so fee bumps can succeed", PR #14)
by driving `submitWithConfirmation` through the original submit plus all three fee bumps with a
simulated chain clock and stubbed signing/broadcast.

Tests: `test/feeBumpDeadline.test.ts` (19 tests). No network, no keys, no funds.

| Code under test | Result |
| --- | --- |
| pre-fix `ea8e689` (the commit before PR #14) | 19 / 19 fail |
| fix `49d5276` (+ `a447820` on `main`) | 19 / 19 pass; `npm test` 249/249, `npm run typecheck`, `npm run build` pass |

## What the harness does

`makeContractCall` (v6 and `stacks-tx-v7`) and `broadcastTransaction` are stubs that record the exact
`functionArgs`, nonce, fee and post-conditions handed to the signer. `fetchJson` is the node: it answers
transaction status and advances two independent clocks — wall time (`Date.now()`, what `txDeadline()` reads)
and chain time (`stacks-block-time`, what the router compares the deadline against). A test can therefore
say "this transaction is included at this chain time", or "this lookup fails", and watch what the real
confirmation loop does with it.

## Coverage

| Case | Test |
| --- | --- |
| add-liquidity, original + 3 bumps | *add-liquidity: the original and all three bumps sign deadline = their own sign time + TTL* |
| swap, original + 3 bumps | *swap: …* |
| small withdrawal (1 bin), original + 3 bumps | *small withdrawal (1 bin): …* |
| large withdrawal (40 bins), original + 3 bumps | *large withdrawal (40 bins): …* |
| `deadline = sign time + configured TTL` | every test; TTL 45 s / 600 s checked separately |
| nonce, amount, slippage, post-conditions, fee cap fixed | `expectFullLadderAtCap` on every ladder test |
| already-expired prepared deadline | *an already-expired prepared deadline is replaced at sign time* |
| original confirms while a bump is in flight | *the original confirms while a bump is in flight …* |
| status lookup failure (recovers / whole ladder) | two tests in "edge cases" |
| clock skew (chain ahead 45 s, behind 60 s, ≥ TTL) | three tests in "clock skew …" |
| cap exhaustion | *cap exhaustion: the ladder stops at MAX_TX_FEE_USTX …* |
| zero duplicate terminal outcomes | asserted in every test (`terminalDecisions()`) |

## Findings

**1. The fix works, for all three call types.** Every signature — the original and all three replacements —
carries `deadline = floor(sign time / 1000) + TX_DEADLINE_SECONDS`, and nothing else in the call changes:
same nonce, same amounts/min-out/min-dlp/active-bin tolerance, same post-conditions, same mode, and no fee
above `MAX_TX_FEE_USTX`. On `ea8e689` the same tests show the old behaviour exactly: all four signatures
carry the deadline prepared at 12:00:00 (`…520`) while they are signed at 12:02, 12:04 and 12:07, i.e. the
first replacement is already expired when it goes out. The prepared deadline expires at the very moment the
first bump is signed, because `TX_CONFIRMATION_TIMEOUT_MS === TX_DEADLINE_SECONDS * 1000`.

**2. Does it recur on a larger withdrawal? Not as a stale deadline — but the same failure is still
reachable, and a large withdrawal is the likeliest place to hit it.** The withdraw path is re-stamped
exactly like swap and add (same tests, 1-bin and 40-bin, identical results), so the defect PR #14 removed is
gone there too. What remains is not about staleness but about the size of the window and of the transaction:

- Each attempt is watched for exactly `TTL` and then abandoned (`TX_CONFIRMATION_TIMEOUT_MS` = 120 s =
  `TX_DEADLINE_SECONDS`). The last replacement's deadline therefore expires at the instant the loop gives up,
  so a withdrawal that outlives all four rungs can only be mined afterwards as a deadline abort — at the top
  fee. The loop reports `timeout`, the abort lands later, unseen.
- The withdrawal call grows one NFT `willMaybeSendAsset` post-condition per bin (plus one DLP burn and up to
  two inflow conditions), and every rung re-signs that same weight. Serialised with `stacks-tx-v7`, one bin
  is 1.5 KB / 2 post-conditions; 10 bins 7.3 KB / 11; 40 bins 26.7 KB / 41; 80 bins 52.5 KB / 81. At a flat
  0.05 STX that is 33.8 → 6.9 → 1.9 → 0.95 uSTX/byte, and at the 0.15 STX cap still 101 → 20.6 → 5.6 → 2.9.
  Stacks orders its mempool by fee rate, so the heavier the withdrawal, the longer it sits at every rung —
  which is exactly how it reaches the zero-margin last attempt.
- The deadline is derived from the host's wall clock while the router compares `stacks-block-time`. Measured
  today, chain time trailed wall time by about 30 s (latest block 20:10:28 against 20:11:02), and the two
  diverge further with an unsynchronised host clock or a long gap between Bitcoin blocks. With skew `S` the
  usable window is `TTL - S`, not `TTL`; at `S >= TTL` every signature is born expired and the ladder only
  pays more (test: *skew of at least one TTL …*).

So: the deadline bug does not recur on a large withdrawal, but "bump mined as `ERR_DEADLINE_PASSED` at the
highest fee" still can, through window length and transaction weight rather than through a stale deadline.

**3. What the fix still misses (small, same area):**

- No margin between the deadline and the confirmation timeout, so the final replacement has zero slack. A
  TTL of `timeout + expected block time` (or one extra rung) would give the last attempt room to land.
- Fee is absolute while the payload grows with the bin count; the cap is hit at 5.6 uSTX/byte for a 40-bin
  withdrawal. Sizing the bump (or the ladder) from the transaction's byte length would keep the fee rate
  competitive, and batching very large withdrawals would keep the call small.
- A replacement whose broadcast throws is reported with the bumped fee, although only the earlier, cheaper
  transaction reached the node (`the original confirms while a bump is in flight …`), so gas accounting
  overstates what the run paid.

## Reproduce

```bash
# green
npm test                     # 249 tests, includes test/feeBumpDeadline.test.ts
npx vitest run test/feeBumpDeadline.test.ts

# red: the same file on the pre-fix commit
git worktree add ../pre-pr14 ea8e689
cp test/feeBumpDeadline.test.ts ../pre-pr14/test/
cd ../pre-pr14 && npm install && npx vitest run test/feeBumpDeadline.test.ts   # 19 failed
```
