# Fee-bump deadline fix: verification and what it still misses

**Commit tested:** `49d52760286fdbe1725341ee55279c40aab4f696` (PR #14 merge)
**Old code:** `ea8e689` (PR #13 tip, before the fix)
**Tests:** `test/feeBump.test.ts` — 11 tests, `npx vitest run test/feeBump.test.ts`
**Everything mocked:** signing, broadcast and tx-status lookups are stubbed. No network,
no wallet funded, no live fees. Simulated clock via `vi.setSystemTime` only.

## Result

| Commit | `feeBump.test.ts` |
|---|---|
| `ea8e689` (old) | **11 failed / 11** — `withFreshDeadline` and `deadlineArgIndex` do not exist |
| `49d5276` (fix) | **11 passed / 11** |

Combined with the repo's existing `test/txDeadline.test.ts`: 17 passed on `49d5276`.

## What the fix does right

Every broadcast path stamps `deadline = sign time + TX_DEADLINE_SECONDS` at the moment it
signs, so a replacement sent 120 s into a confirmation timeout no longer carries an
already-expired `(optional uint)` deadline. Verified per sign time for add-liquidity (v7
path), swap and withdrawal (v6 path), and asserted that the deadline is strictly greater
than the sign time for all four broadcasts (original + 3 bumps at 1.5×: 0.05 → 0.075 →
0.1125 → 0.15 STX, capped at `MAX_TX_FEE_USTX`).

## What it still misses

**1. The slippage bound is still a prepare-time snapshot (this is the large-withdrawal
recurrence).** `withFreshDeadline` re-stamps exactly one slot — the trailing deadline. The
per-bin `min-x-amount` / `min-y-amount` values and every post-condition are byte-identical
across the original and all three bumps (`stripDeadline(args)` equality assertions in the
40-bin test). On a large position, the fee-bump window is `TX_CONFIRMATION_TIMEOUT_MS ×
(TX_MAX_FEE_BUMPS + 1)` — with the shipped defaults that is several minutes of live pool
movement. Reserves drift past a stale `min-x/min-y`, the final broadcast aborts
`ERR_BELOW_MIN` (u50xx) and still pays the highest fee. The deadline being fresh does not
help here: the call is *allowed* to execute, but its own price floor rejects it. That is
why the reliability notes see the problem come back on larger withdrawals after the fix —
larger position → more bins → longer tx → wider drift window, and the bound was computed
before any of it.

**2. Fee-cap exhaustion is terminal but indistinguishable from "still pending" downstream.**
With `MAX_TX_FEE_USTX = 60_000` and a 50 000 base, the ladder is 50k → 60k (capped) → the
next `ceil(fee × 1.5)` is still 60k → `bumped <= fee` → `status: 'timeout_max_fee'`. Only
two broadcasts happen. `submitWithConfirmation` returns `ok: false`, but `cashout.ts` and
the withdrawal runners only log the status string, so an operator sees "timeout" without
knowing whether the tx is still in the mempool (worth waiting) or the cap blocked it
(needs a manual fee). Classify `timeout_max_fee` separately.

**3. Status-lookup failures are indistinguishable from "pending".** `getTransaction`
swallows every fetch error and returns `null`, which `pollOutcome` reads as
`status = ''` → not success, not abort → keeps polling. A node outage therefore burns the
full confirmation window and triggers a replace-by-fee the tx never needed, paying a
higher fee for nothing. Count consecutive nulls and abort the bump loop (or surface a
distinct `status`) after N misses.

## Suggested fixes

1. Re-derive `min-x-amount` / `min-y-amount` on every re-sign, the way the deadline is
   re-derived — or widen them by the same TTL the deadline uses and clamp at a configured
   maximum slippage so a fresh quote cannot be arbitrarily worse.
2. Return a distinct terminal status for cap exhaustion and log it as
   `reason="fee cap"` rather than `timeout`.
3. Track consecutive status-lookup failures in `pollOutcome`; after N misses, stop bumping
   and report `status_lookup_failed` instead of a timeout.

## Reproduction

```bash
git checkout 49d5276
npx vitest run test/feeBump.test.ts        # 11 passed
git checkout ea8e689
npx vitest run test/feeBump.test.ts        # 11 failed
```
