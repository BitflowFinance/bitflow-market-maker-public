# PR #14 fee-bump deadline fix: verification findings

Pins: old `ea8e689` (before #14), fix `49d5276` (#14), main `a447820`. Tests: `test/feeBump.test.ts`
with `test/helpers/simChain.ts` and `test/helpers/simLogger.ts`. Written with AI assistance by apeir.

**Result: 52 tests, 52/52 red on `ea8e689`, 52/52 green on `49d5276` and `a447820`.** Reproduce with
`test-evidence/run.sh`. The outputs are in `test-evidence/feeBump-<sha>.txt`. The full suite (`npm test`)
passes, and `npm run typecheck` and `npm run build` are clean. `src/` is not touched. The mainnet check
below is `test-evidence/onchain-withdrawals.mjs` (read-only Hiro API, not part of `npm test`), output in
`onchain-withdrawals.txt`.

## Method

The kit's own code runs from the BFF snapshot to the signed call: `prepareSwap`, `prepareAddLiquidity`,
`prepareWithdrawLiquidity` and `primitives.withdrawLiquidity`, then `signAndBroadcast` (v6) or `broadcastLiquidity` (v7), then
`submitWithConfirmation`. Signing, broadcast and tx-status lookups go to a simulated one-nonce chain
(replace-by-fee, BadNonce after a mine, indexer lag, lookup outages, chain clock with skew). Each
signature's wire size is measured with the real library from an unsigned copy of the same call. That chain
applies the routers' `stacks-block-time <= deadline` check (`u5009` liquidity, `u2012` swap) and, when
a test sets bin balances, dlmm-core's per-bin withdraw check, folded before the deadline as the router does. `Date` and
timers are faked. Global `fetch` throws, so the tests use no network and no keys.

Every test checks every signature: `deadline - floor(sign time) == TX_DEADLINE_SECONDS`. On `ea8e689` the
margins read `[117, -3, -123, -243]` instead of `[120, 120, 120, 120]`. Nonce, contract, function, every
non-deadline argument (amounts, min-out, min-dlp, max fees, min-x/min-y), post-conditions and mode equal
the prepared call. Each fee is at or below `MAX_TX_FEE_USTX`. The kit returns exactly one outcome that
matches the chain, then makes no further signature, broadcast or lookup for 15 simulated minutes.

| Bounty requirement | Tests (each runs on add-liquidity, swap, 1-bin and 31-bin withdrawal unless noted) |
|---|---|
| Original + 3 bumps through `submitWithConfirmation` | `original + 3 fee bumps …` (adds swap y-for-x and the tick path) |
| deadline = sign time + configured TTL | every test; TTL 300 s case; TTL 600 s large-withdrawal case |
| Original confirms while a bump is in flight | `… indexed late: bump 1 is rejected (BadNonce)` · `… bump 1 accepted, then the original is mined anyway` |
| Status lookup failure | `… lookups fail for the whole first window` · `GAP: original confirms while lookups are down` |
| Clock skew wall vs chain | chain +45 s · chain −60 s · `GAP:` chain +150 s (more than the TTL) |
| Cap exhaustion | cap on bump 3 (`timeout`) · cap on bump 1 (`timeout_max_fee`) · base above cap (clamped) |
| Zero duplicate terminal outcomes | `drive()` in every test: one outcome, then silence |
| Larger withdrawal recurrence | `small vs large withdrawal …`: price moved after prepare (`u1022` on 1 bin, `u5001` on 31 bins, inside a fresh deadline); measured wire sizes with a per-byte fee-rate miner, TTL 120 vs 600 |

Tests marked `GAP:` pass on the fix because they pin current behaviour that is arguably wrong. A later
fix should flip them on purpose.

## Does it recur on a larger withdrawal after the fix?

**Yes. Large withdrawals still fail after #14, for two reasons, and mainnet now shows both.** #14 stamps
1-bin and 31-bin withdrawals identically (every test checks it), so neither is a stamping bug.

Mainnet, read-only (`onchain-withdrawals.txt`: the last 9,493 calls to `dlmm-liquidity-router-v-1-2`,
12-01 22:46Z to 12-08 09:08Z; 23 failed with `u5009` across all functions). 47 `withdraw-liquidity-same-multi`
calls had 31 to 81 bins, all from one sender whose calls have the kit's shape (deny mode, deadline about
sign time + 120 s, 0.05/0.06 STX fees). 21 of the 47 failed:

- **Stale per-bin bounds (14, 12-03 to 12-04):** `(err u5001)`, mined 21 to 118 s **before** the deadline
  at the base fee. dlmm-core replayed at each parent block: 12 of 14 hold a bin at or next to the active bin
  that pays less than the min-x/min-y the kit computed at prepare time from the BFF ladder (for example
  nonce 457, bin -188: pays y 7,600 against min-y 124,407; nonce 460: bins -202..-198 hold no X but ask for
  min-x > 0). In the other two an earlier tx in the same block likely moved the bin.
- **Deadline (7, 12-05 22:39Z to 12-06 10:52Z):** mined 4 to 644 s **after** the deadline (6 `(err u5009)`,
  one `(err u5001)`), 31 to 61 bins. Each carries the fee this sender's successful calls pay unbumped
  (0.05/0.06 STX; a first bump at the default 1.5x would be 0.075 STX or more), so the original signature
  was mined after its 120 s window and no bump took its place. The replay finds no failing bin within 4 of
  the active bin, so the deadline alone failed them. Five were late by 170 s or less, which a 300 s TTL
  would have covered. After the last four in a row, the sender made no large withdrawal for the rest of
  the window.
- The only other large withdrawals in the window (6 to 21 bins, other senders, TTL about 300 s): 4 of 4 succeeded.

Why size matters for the bounds: dlmm-core checks `floor(amount * balance / bin-shares) >= min` per bin, so
one bin that the price crossed since prepare fails the whole call. A 31- or 81-bin withdrawal spans the
active bin and its neighbours, where the price moves; a 1-bin withdrawal of a far bin does not. The router
folds core over the positions; the step after a failing bin unwraps the error as `ERR_NO_RESULT_DATA`,
so the operator sees `(err u5001)` instead of `u1022`/`u1023` (only a failure in the last position
shows core's code). That fold also runs before the deadline assert, so a withdrawal that fails a bin
reports `u5001` even if its deadline has also passed.

The tests reproduce both sides: after a 3-bin price move, the 1-bin withdrawal aborts with
`(err u1022)` and the 31-bin one with `(err u5001)`, each mined 100 s before a correctly stamped deadline.

Why size matters for the deadline: `estimateFee` is flat per call and the cap is flat, so a large
withdrawal pays the lowest fee per byte (sizes measured with the real `@stacks/transactions`) and waits longest:

| Call | Wire size | Fee per byte at 0.05 STX (original) | at 0.15 STX (cap, bump 3) |
|---|---|---|---|
| swap | 558 B | 89.6 uSTX/B | 268.8 uSTX/B |
| add-liquidity, 1 bin | 901 B | 55.5 uSTX/B | 166.5 uSTX/B |
| withdrawal, 1 bin | 848 B | 59.0 uSTX/B | 176.9 uSTX/B |
| withdrawal, 31 bins | 10,791 B | 4.6 uSTX/B | 13.9 uSTX/B |

Each extra bin adds 331 B. Because the default `TX_DEADLINE_SECONDS` (120) equals
`TX_CONFIRMATION_TIMEOUT_MS` (120 s), a large withdrawal left pending past its window is already
`u5009` when mined, which is what the seven late withdrawals above show. In a market clearing at
50 uSTX/B (an assumption) the 31-bin call uses all 3 bumps and is mined as `u5009` at the capped fee;
TTL 600 fixes that run.

## What the fix still misses

1. **No slack between TTL and the confirmation window.** Observed on mainnet: seven 31- to 61-bin withdrawals
   mined 4 to 644 s after a 120 s deadline (above). Default the TTL to window + poll + margin (180 to
   300 s), or warn when `TX_DEADLINE_SECONDS * 1000 <= TX_CONFIRMATION_TIMEOUT_MS`.
2. **The deadline uses the local wall clock only.** If the local clock is behind chain time by more than
   the TTL, every signature is already expired when it is signed. Stamp from chain-tip time + TTL, or at
   least log the skew.
3. **A lookup outage during the BadNonce re-check reports a confirmed tx as `rbf_resubmit_failed`.** That
   re-check lasts only `2 × TX_POLL_INTERVAL_MS`. Keep polling known txids until a lookup succeeds or the
   window ends.
4. **`SubmitResult.fee` reports the last bump's fee even when the original is what confirmed.** In the
   BadNonce case, that bump was never accepted. Return the fee of the tx that resolved.
5. **Prepare-time `min-x`/`min-y`/`min-received` are never refreshed.** This is the observed
   large-withdrawal failure (above): per-bin minimums from the BFF ladder versus the chain's bins at
   inclusion. A bump re-signs the same stale bounds up to 8 minutes later. Price each bin's minimums
   from on-chain `get-bin-balances` at prepare and on each re-sign (core needs min-x + min-y > 0 per
   bin, so a minimum cannot simply be zeroed).
6. **`prepareWithdrawLiquidity` does not cap positions at the router's `(list 326)`.** This is not
   simulated here.
7. **Fees are not sized to the call.** A flat fee and a flat cap leave large withdrawals cheapest per byte
   (table above), and those are the ones mined late. Scale the fee and the cap by wire size or bin count, or split large withdrawals.
8. **`pollOutcome` returns `timeout` without a lookup after its last sleep.** A confirmation in the final
   poll interval is missed, so the kit signs a needless bump. The node rejects it (BadNonce) and the
   re-check then finds the original (the `indexed late` tests cover that recovery). One last lookup
   before returning would avoid the extra signature.
9. **The router reports a failed bin as `(err u5001)`.** The kit logs the abort without the bin or
   the core code, so the operator cannot tell a stale bound from anything else. On a `u5001`, re-read
   the bins and log which one failed.
10. **`prepareWithdrawLiquidity` takes bin totals from the ladder, not the inventory.** It reads each
   bin's shares from the `quotes/v2/bins` ladder, whose `liquidity` v2 nulls on low-liquidity bins
   (AGENTS.md). `toBig(null)` is 0, so `calcWithdrawAmounts` returns nothing and an owned bin is left out
   of the withdrawal without a log line, including a 100% cash-out. The v2 inventory already carries the
   bin's `binShares` and reserves, and `deployedPositionValue` prefers them; use `ub.liquidity ??
   pb.liquidity` (and the inventory reserves) here too. Latent today: neither pool's live ladder had a
   null `liquidity` among its 1,001 bins at 12-03 19:35Z. Reproduced with a mocked ladder only; not part
   of the suite.

No fund-loss issue was found: an expired or bound-failed call costs only its fee.
