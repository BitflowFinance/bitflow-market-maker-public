# Fee-bump deadline fix (PR #14) — independent verification summary

Bounty: AIBTC mx54l5bq0831646b867f. Commits pinned: pre-fix `ea8e689`, fix as merged on main at `a447820` (contains PR #14). Test file: `test/feeBumpDeadlineVerification.test.ts` (11 tests). Recorded output: `RED_OUTPUT.txt`, `GREEN_OUTPUT.txt`, `FULL_SUITE_ON_FIX.txt` in the mission folder.

## Method

The suite drives the real builders (`buildAddLiquidityCall`, `buildSwapCall`, `buildWithdrawLiquidityCall`), the real sign paths (`signAndBroadcast`, `broadcastLiquidity`) and the real `submitWithConfirmation` loop. Signing and broadcast are stubbed at the two stacks libraries; transaction status is served by a simulated chain that keeps its own clock, prices inclusion by fee per unit of execution cost, applies a block-production lag, and mines a transaction as an abort once chain time passes the deadline it was signed with (the router's ERR_DEADLINE_PASSED). No network, no keys, no real broadcasts.

## Result

9 of 11 tests fail on `ea8e689` and pass on the fix. The remaining 2 pass on both, deliberately: the confirmation-race guard and the fee-cap exit live in code PR #14 did not change (verified by diff), so they are regression coverage, not fix evidence. Full suite on the fix: 241 passed (230 existing + 11 new); `npm run typecheck` and `npm run build` clean.

## What the fix gets right

Every signature, the original plus all three bumps, across add-liquidity, swap, and small and large withdrawals, carries deadline = its own sign time + the configured TTL. Nonce, amounts, min-out / min-dlp bounds, post-conditions and the fee ladder (0.05 → 0.075 → 0.1125 → 0.15 STX, capped) never change across bumps. A bump that finally pays enough is mined exactly once; there are no duplicate terminal outcomes in any scenario.

## The large-withdrawal question

The reliability notes are right that a large withdrawal can still fail after the fix, but the deadline bug is not what recurs. Priced per execution cost (64 bins at 20,000 uSTX per bin needs 1.28 STX against a 0.15 STX fee cap), no permitted fee can buy inclusion while congestion lasts, so the loop times out after three bumps. The difference the fix makes is visible in the attempts themselves: each one arrives with a live deadline and the plan stays executable for about eight minutes, where the old code's bumps were dead on arrival. If congestion clears mid-flight, a bump executes the withdrawal (covered by a test). If it clears only after the last deadline has passed, the surviving attempt can only be mined as an abort: the fee is paid and nothing moves. The residual failure is economic, cap versus cost, not temporal.

## What the fix still misses

- Deadlines are stamped from the wall clock (`Date.now()`), but the router enforces them against chain block time. A node whose wall clock runs behind chain time gets a shorter real window than the TTL suggests. Measured with the chain running 1.5x ahead of the wall clock: the first bump's fresh deadline had 60 of its 120 seconds of chain life left at signing, the second bump's had 0, and that bump was mined as an abort despite the fix. Nothing in the kit currently reads chain time for the deadline.
- The prepare-time bounds (min-out, min-dlp, active-bin tolerance) stay frozen while a replaced transaction can now execute up to ~8 minutes after the plan. PR #14 notes this too; it is restated here because the wider execution window makes the staleness window wider as well.
- After the loop reports a timeout, the last bump can still be live in the mempool for the rest of its window with no caller watching it. That tail is inherent to the design, but it means a timeout result is not a guarantee that nothing will execute.

## Reproduce

```
npm ci
npx vitest run test/feeBumpDeadlineVerification.test.ts   # on a447820: 11 passed
git checkout ea8e689 -- .  # or a worktree at ea8e689 with the same test file
npx vitest run test/feeBumpDeadlineVerification.test.ts   # 9 failed, 2 passed
npm test && npm run typecheck && npm run build            # on the fix: all green
```

AI assistance was used to write these tests; every scenario was run locally against both commits and the outputs are attached unedited.
