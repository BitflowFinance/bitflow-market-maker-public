# Verifying the fee-bump deadline fix (PR #14)

Bounty: _Independently verify the kit's fee-bump deadline fix (PR #14) with a simulated clock_.

## Commits tested

| Role | Commit |
|---|---|
| Pre-fix (red) | `ea8e689` |
| Fix (green) | `49d5276` |
| Current main (green) | `a447820` |

## How to reproduce

```bash
npm ci
npx vitest run test/feeBumpDeadline.test.ts   # the 10 cases below
npm test                                      # 240/240 on the fix
npm run typecheck && npm run build            # both pass
```

The tests stub only `makeContractCall`, `broadcastTransaction` and the tx-status
fetch. `submitWithConfirmation`, the real call builders, `signAndBroadcast` and
`broadcastLiquidity` run unmodified. The fake chain reports a tx as mined at a
chosen wall time and compares its Clarity deadline with that block's chain time
(`stacks-block-time`). No network, signing, wallet or fees are involved.

## Results

All 10 cases fail on `ea8e689` and pass on `49d5276` / `a447820`.

| Case | Pre-fix | Fix |
|---|---|---|
| Add-liquidity: original + 3 bumps each get `deadline = sign time + TTL` | fail | pass |
| Swap: each v6 signature gets a fresh deadline | fail | pass |
| Small withdrawal: each v7 signature gets a fresh deadline | fail | pass |
| Large withdrawal (5 bins, 1e15 each): each v7 signature gets a fresh deadline | fail | pass |
| Original confirms while a bump is in flight → one success, no duplicate terminal | fail | pass |
| Bump rejected because the original won the nonce → recheck once | fail | pass |
| Status lookup failure → no false terminal, bump loop continues | fail | pass |
| Fee-cap exhaustion → stop without signing past the cap | fail | pass |
| Large withdrawal: residual failure on the original tx after the bump | fail | pass |
| Chain clock 180 s ahead of wall time: fresh deadline still expires | fail | pass |

Red proof (trimmed):

```
× add-liquidity: original plus all three fee bumps carry sign time + TTL
× swap: every v6 sign gets its own deadline
× small withdrawal: every v7 sign gets its own deadline
× large withdrawal: every v7 sign gets its own deadline
× the original confirming while a bump is in flight ...
× a bump rejected because the original won the nonce ...
× a failed status lookup does not resolve or stop the bump loop
× fee-cap exhaustion stops without signing past the cap
× a large withdrawal can still fail on the original tx after the first bump
× a chain clock ahead of wall time can expire even a freshly stamped deadline
Tests  10 failed (10)        # ea8e689
Tests  10 passed (10)        # 49d5276, a447820
```

## What the fix gets right

- The deadline is now stamped at **sign** time, not at prepare time, for add,
  withdraw and swap. The original and all three fee bumps each carry
  `deadline = floor(sign time / 1000) + TX_DEADLINE_SECONDS`.
- The rest of each call is invariant across bumps: nonce, amounts, min-out /
  min-dlp, post-conditions and post-condition mode are unchanged; the bumped fee
  never exceeds `MAX_TX_FEE_USTX`.
- A bump rejected because the original confirmed is recovered by the existing
  re-check; exactly one terminal outcome is reported.
- Foreign-status failures and cap exhaustion do not create a false success and
  do not sign past the cap.

## What the fix still misses

1. **The original broadcast keeps its prepare-time deadline.** The replacement
   does not cancel the original; it only competes for the same nonce. If the
   original is mined in the gap after its own deadline but before the replacement
   is accepted, it is mined as `ERR_DEADLINE_PASSED` and the whole run fails,
   even though the replacement carried a fresh deadline. `test/feeBumpDeadline.test.ts`
   demonstrates this on a five-bin, 1e15-unit withdrawal: `ok: false`,
   `status: "abort_by_response"`, `bumps: 1`.
   A larger withdrawal is more exposed because the call is bigger (more bins and
   post-conditions), so propagation/mining is slower and the gap between the
   original's deadline and the replacement is wider. The code path is the same
   for small and large withdrawals; size only widens the race.
2. **The deadline is computed from the local wall clock, not chain time.**
   `txDeadline()` uses `Date.now()`; the router compares against
   `stacks-block-time`. With the chain clock 180 s ahead and a 120 s TTL, even a
   freshly stamped deadline is already in the past when the block is evaluated
   (tested). A 30 s lag still succeeds, so the failure needs skew comparable to
   the TTL.

## Suggested follow-ups

- Derive the deadline from the node's chain tip time (or add a configurable
  safety margin) instead of `Date.now()` alone.
- Close the original-tx race: either use an original TTL comfortably longer than
  `TX_CONFIRMATION_TIMEOUT_MS`, bump before the original expires, or wait for the
  original to be dropped/mined before broadcasting the replacement.
- For very large withdrawals, consider splitting the call or extending the
  original window.
