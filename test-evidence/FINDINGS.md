# PR #14 fee-bump deadline fix: verification findings

Pins: old `ea8e689` (before #14), fix `49d5276` (#14), main `a447820`. Tests: `test/feeBump.test.ts`
with `test/helpers/simChain.ts` and `test/helpers/simLogger.ts`. Written with AI assistance by apeir.

**Result: 50 tests, 50/50 red on `ea8e689`, 50/50 green on `49d5276` and `a447820`.** Reproduce with
`test-evidence/run.sh`. The outputs are in `test-evidence/feeBump-<sha>.txt`. The full suite (`npm test`)
passes, and `npm run typecheck` and `npm run build` are clean. `src/` is not touched.

## Method

The kit's own code runs from the BFF snapshot to the signed call: `prepareSwap`, `prepareAddLiquidity`,
`prepareWithdrawLiquidity` and `primitives.withdrawLiquidity`, then `signAndBroadcast` (v6) or `broadcastLiquidity` (v7), then
`submitWithConfirmation`. Signing, broadcast and tx-status lookups go to a simulated one-nonce chain
(replace-by-fee, BadNonce after a mine, indexer lag, lookup outages, chain clock with skew). That chain
applies the routers' `stacks-block-time <= deadline` check (`u5009` liquidity, `u2012` swap). `Date` and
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
| Larger withdrawal recurrence | `small vs large withdrawal …` (fee-rate miner, TTL 120 vs 600) |

Tests marked `GAP:` pass on the fix because they pin current behaviour that is arguably wrong. A later
fix should flip them on purpose.

## Does it recur on a larger withdrawal after the fix?

**Yes, with the default config, but not because of stale stamping.** #14 stamps 1-bin and 31-bin
withdrawals identically. The default `TX_DEADLINE_SECONDS` (120) equals `TX_CONFIRMATION_TIMEOUT_MS`
(120 s), so each signature expires the moment the kit stops watching it. A tx that is included after its
own window is therefore already `ERR_DEADLINE_PASSED`. `estimateFee` is flat per call, while a 31-bin
`withdraw-liquidity-same-multi` costs far more to execute. In the test's fee-rate model, a 1-bin withdrawal
clears on the original. A 31-bin one needs 0.155 STX, which is above the 0.15 cap. It uses all 3 bumps, is
mined 30 s after the kit gives up, and returns `(err u5009)` while paying the capped fee. With TTL 600 the
same run succeeds. The fee-rate model is an assumption, since we cannot see the reporter's transactions,
but it is the only path in the code that links withdrawal size to `u5009` after #14.

## What the fix still misses

1. **No slack between TTL and the confirmation window.** Default the TTL to window + poll + margin (180 to
   300 s), or warn when `TX_DEADLINE_SECONDS * 1000 <= TX_CONFIRMATION_TIMEOUT_MS`.
2. **The deadline uses the local wall clock only.** If the local clock is behind chain time by more than
   the TTL, every signature is already expired when it is signed. Stamp from chain-tip time + TTL, or at
   least log the skew.
3. **A lookup outage during the BadNonce re-check reports a confirmed tx as `rbf_resubmit_failed`.** That
   re-check lasts only `2 × TX_POLL_INTERVAL_MS`. Keep polling known txids until a lookup succeeds or the
   window ends.
4. **`SubmitResult.fee` reports the last bump's fee even when the original is what confirmed.** In the
   BadNonce case, that bump was never accepted. Return the fee of the tx that resolved.
5. **Prepare-time `min-x`/`min-y`/`min-received` can now land about 8 minutes later.** The deadline is
   fresh but the price bounds are not, so after a price move the call can fail on slippage instead of the
   deadline. This is not simulated here.
6. **`prepareWithdrawLiquidity` does not cap positions at the router's `(list 326)`.** This is not
   simulated here.

No fund-loss issue was found: an expired call costs only its fee.
