# Fee-bump deadline fix (PR #14) — independent verification findings

**Commits tested:** fix at `49d5276` (PR #14 merge), verified on `a447820` (current
main); pre-fix baseline `ea8e689` (parent of the fix). The only functional delta
between `ea8e689` and `a447820` in `src/` is the deadline re-stamping itself
(`git diff ea8e689..a447820 -- src/` touches only `wallet.ts`, `liquidity.ts`,
`swap.ts` for this change), which makes a clean red/green proof possible.

**Method:** `test/feeBumpDeadline.test.ts` (55 tests) drives the real call
builders and the real `submitWithConfirmation` loop with only signing/broadcast
stubbed and a simulated clock (fake `Date`; every tx-status lookup advances it
61s, expiring each 120s confirmation window and forcing replace-by-fee). The
file uses only APIs present at both commits — no `withFreshDeadline`,
`txDeadline`, or `deadlineArgIndex` — and reads the stamped deadline back from
the trailing `(optional uint)` argument of each captured `makeContractCall`.
Every scenario is parametrized across all five router operations (add, swap
x-for-y, swap y-for-x, 1-bin withdraw, 32-bin withdraw) plus TTL 300s/600s
variants (`CONFIG` is read at sign time, so TTL is overridable per test).

**Red/green numbers (exact):**
- On `ea8e689`: **55/55 tests fail**, every failure the same assertion —
  stamped deadline = prepare time + TTL vs expected bump sign time + TTL
  (e.g. stamped `1795089720` vs expected `1795089842`), i.e. each bump
  re-signed a deadline that had already passed. Fee ladder, nonce, args and
  post-conditions assertions all hold on the old code; only freshness fails.
- On `a447820`: **55/55 pass**; full suite **285/285** (230 pre-existing + 55
  new), `npm run typecheck` and `npm run build` clean.
- Reproduce with `./test-evidence/run.sh` (worktree at `ea8e689` + current
  checkout). Full outputs: `test-evidence/red-output.txt`,
  `test-evidence/green-output.txt`. Test file SHA-256:
  `0c2a43f7312240646f8710aefeff84dd8714acc91406f3ef63d30d2db2e9ffb7`
  (also in `test-evidence/test-file-sha256.txt`).

## Requirement → test map

| Bounty requirement | Covered by |
|---|---|
| Original + all 3 fee bumps through `submitWithConfirmation`, simulated clock | "original + 3 bumps" tests × 5 ops |
| Add-liquidity | add-liquidity rows in every scenario |
| Swap | swap x-for-y **and** y-for-x rows in every scenario |
| Small withdrawal | withdraw 1-bin rows |
| Large withdrawal | withdraw 32-bin rows (+ bin-list length assertion) |
| Every signature deadline = sign time + TTL | `expectFreshDeadlines` in all 55 tests; TTL 300s/600s variants |
| Nonce / amounts / slippage bounds / post-conditions / fee cap never change | `expectFullBumpLoop` invariants (shared nonce, args equal except deadline slot, PCs equal, fee ladder capped) |
| Original confirming while a bump is in flight | race tests × 5 ops (single outcome, original txid, loop stops) |
| Status lookup failure | lookup-failure tests × 5 ops (`getTransaction` null ×3, loop survives) |
| Wall-vs-chain clock skew | skew tests × 5 ops (chain +150s ⇒ stamp already past) |
| Cap exhaustion | cap tests × 5 ops (`timeout_max_fee`, fee ≤ cap, last stamp fresh) |
| Zero duplicate terminal outcomes | race + resubmit-throws tests (exactly one `SubmitResult`, no extra bumps) |
| Red on old code / green on fix, pinned commits | `test-evidence/run.sh`, `red-output.txt`, `green-output.txt` |
| `npm test` / `typecheck` / `build` pass | `test-evidence/green-output.txt` (285/285, exits 0) |
| Large-withdrawal recurrence: does it happen, why | 32-bin tests + mainnet scan + wire-size table (below) |

Not covered: the tick path (`primitives.ts` prepare functions fetch live BFF
state; the builders + broadcast functions they funnel into are covered
directly). No-deadline calls (`noneCV`) are not parametrized — every test
asserts freshness so the red run stays a clean 55/55.

## The large-withdrawal recurrence: does it reproduce, and why?

**Not as a stamping bug.** The 32-bin withdrawal tests pass on the fix and
fail on `ea8e689` exactly like the 1-bin ones: stamping is size-independent
(one trailing arg, re-stamped in `broadcastLiquidity` for every caller —
tick primitives, manual runners and cash-out all funnel through the two fixed
broadcast functions; there is no other router-call broadcast path in `src/`).
So a post-fix large withdrawal cannot be carrying a prepare-time deadline.

**Mainnet evidence** (`test-evidence/mainnet-scan.md`, raw data alongside):
read-only Hiro API scan of the most recent 2,000 liquidity-router +
1,000 swap-router calls (2026-12-03 → 2026-12-06 UTC, all router users):

- `u5009` still occurs: **9 calls (0.30%)**, all liquidity router, 3 distinct
  senders, missing their deadlines by only **4–485s** (6 of 9 within 50s) —
  near-misses consistent with slow inclusion, not long-stale stamps.
- On the kit's withdraw entrypoint (`withdraw-liquidity-same-multi`, n=212):
  1–8 bins went 205/206 success with **zero** u5009; the only 9+-bin
  failures (3 of 6 calls, 31/31/41 bins) are **all u5009**. Small numbers,
  but every large-withdrawal failure is a deadline failure.
- Successful calls land with a **median deadline margin of 1,146s** — at
  least half of mainnet callers stamp TTLs of ~19 minutes or more, vs this
  kit's 120s default. 15% of successes still landed with <120s to spare.
- `u5001` (193 calls) concentrates in the relative *withdraw* entrypoint (`withdraw-liquidity-multi`, 143/661 = 22%) that this kit avoids; the kit's absolute withdraw entrypoint has zero u5001. (Its add path uses `add-relative-liquidity-same-multi`, which had 8 u5001 in the scan.)

**Wire sizes** (`test-evidence/measure-wire-size.ts`, real builders + real
unsigned tx serialization, offline):

| call | arg bytes | post-conditions | PC bytes | full tx bytes | fee (uSTX) | uSTX/byte |
|---|---:|---:|---:|---:|---:|---:|
| withdraw 1 bin(s) | 296 | 4 | 456 | 951 | 60000 | 63.1 |
| withdraw 8 bin(s) | 1542 | 11 | 1506 | 3247 | 60000 | 18.5 |
| withdraw 32 bin(s) | 5814 | 35 | 5106 | 11119 | 60000 | 5.4 |
| withdraw 64 bin(s) | 11510 | 67 | 9906 | 21615 | 60000 | 2.8 |
| add 1 position(s) | 333 | 3 | 296 | 832 | 60000 | 72.1 |
| add 11 position(s) | 2273 | 13 | 1796 | 4272 | 60000 | 14.0 |
| add 21 position(s) | 4213 | 23 | 3296 | 7712 | 60000 | 7.8 |
| swap x-for-y | 184 | 2 | 178 | 558 | 60000 | 107.5 |
| swap y-for-x | 184 | 2 | 178 | 558 | 60000 | 107.5 |

A 32-bin withdrawal is an 11,119-byte tx with 35 post-conditions competing
at the same size-blind fee as a 951-byte 1-bin withdrawal (5.4 vs 63.1
uSTX/byte at the 60,000 uSTX default) — the most likely reason the symptom
correlates with withdrawal size: bigger tx, same fee, slower inclusion,
deadline expires first.

## What the fix still misses (numbered, with concrete fixes)

1. **Wall-clock stamp vs chain-time comparison.** The stamp is
   `Date.now()` + TTL (`txDeadline`), but the router compares against
   stacks block time. Chain time ahead of the host wall clock by more than
   the TTL makes a just-stamped deadline already expired (pinned by the
   skew tests). *Fix:* stamp from the latest block's `block_time` (one
   read the kit already makes for nonce/balance), or add a skew margin.
2. **TTL == confirmation timeout dead zone.** With both at 120s, the
   original's window closes exactly when the first bump fires; a tx mined
   in that gap fails u5009 (pinned by the mined-late tests: inclusion at
   sign+121s is past a 120s deadline). *Fix:* TTL > timeout + margin
   (e.g. 300s TTL with a 120s timeout — the TTL-variant tests show the
   stamp follows `CONFIG` correctly).
3. **~8-minute total plan life.** 4 broadcasts × 120s; if none is mined
   inside its window the last expires exactly as before. The fix removes
   *guaranteed* expiry, not expiry under sustained congestion. *Fix:*
   more bumps and/or a longer overall budget for large calls.
4. **Size-blind fee estimation.** `estimateFee` prices a generic contract
   call from mempool percentiles; nothing scales with serialized size
   (table above: 11.7× bytes from 1→32 bins at identical fee). *Fix:*
   scale the base fee by tx byte size or bin count (one concrete form:
   cap = max(150000, bytes×20)).
5. **No chunking.** `prepareWithdrawLiquidity` puts every bin in one call
   with a post-condition per bin. *Fix:* chunk withdrawals above ~16 bins
   into multiple calls so each stays small and independently bumpable.
6. **120s default TTL vs production norms.** Mainnet successes land with
   median 1,146s margins; the kit's 120s default operates ~10× closer to
   the edge than typical callers. *Fix:* raise the default TTL (the
   slippage bounds, not the deadline, are what guard execution price).
7. **`SubmitResult.fee` quirk (pre-existing).** When the original confirms
   after a bump was broadcast, the result reports the bump's fee, not what
   the confirmed original paid — logs/metrics overstate the fee in that
   race. *Fix:* track fee per txid and report the confirmed tx's fee.
8. **Short recheck after a throwing resubmit.** The recheck budget is
   `TX_POLL_INTERVAL_MS * 2`; a slow indexer can make a confirmed original
   look unresolved and report `rbf_resubmit_failed`. *Fix:* recheck for a
   full confirmation window before declaring failure.

**Bottom line:** PR #14 does what it claims on every path we could drive
(55/55 red → green, suite 285/285); the residual large-withdrawal risk is
clock basis + inclusion economics, not stale stamping — and mainnet data
shows the same u5009 signature concentrated in large withdrawals today.
