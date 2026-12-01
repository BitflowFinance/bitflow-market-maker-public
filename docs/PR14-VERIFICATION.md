# PR #14 verification: does the fee-bump deadline fix actually hold?

**Commit tested:** `49d5276` — *fix: re-stamp the router deadline on every sign so fee bumps can succeed (#14)*
**Baseline for red-before/green-after:** `ea8e689` — *fix: name the BFF host and cause on fetch failures; refresh audited deps (#13)*
**Everything below runs with mocked signing and broadcast, a simulated chain clock, no network, no key material and no fee.**

---

## What the fix does

`src/wallet.ts` adds `withFreshDeadline()` and calls it from both signing paths
(`signAndBroadcast` for v6 calls, `broadcastLiquidity` for v7 liquidity calls). Instead of
replaying the `deadline` value baked into the call at prepare time, every signature —
the original broadcast *and* each replace-by-fee bump — recomputes it as
`floor(now / 1000) + CONFIG.TX_DEADLINE_SECONDS`.

That matters because `TX_CONFIRMATION_TIMEOUT_MS` equals the deadline TTL: by the time the
first replacement goes out, a prepare-time deadline has already passed. The router then
mines the replacement as `ERR_DEADLINE_PASSED (u5009)` — which **still costs the higher
fee**. The old behaviour was not "the bump might fail"; it was "every bump is guaranteed to
fail while paying more".

## The evidence

15 tests across two files, all green on `49d5276`, and the behavioural one red on `ea8e689`.

Red on the old code, with the real reason (not a compile error):

```
FAIL test/pr14RedBeforeGreen.test.ts > a fee bump re-stamps the router deadline instead of replaying a stale one
AssertionError: signature 1 signed at 2026-11-19T12:02:02.000Z carries deadline 1795089720,
which the router would already treat as passed: expected 1795089720 to be greater than 1795089722
```

Green on the fix: 15/15, plus the whole existing suite at 245/245, `tsc --noEmit` clean and
`tsc` build clean.

| Gate | Command | Result |
| --- | --- | --- |
| Full suite | `npm test` | 245 passed / 20 files |
| Typecheck | `npm run typecheck` | exit 0 |
| Build | `npm run build` | exit 0 |
| PR #14 + proof | `npx vitest run test/pr14FeeBumpDeadline.test.ts test/pr14RedBeforeGreen.test.ts` | 15 passed |

### Coverage against the brief's checklist

- **Original submit plus all three fee bumps** — `small withdrawal: 4 signatures, 4 increasing deadlines, each its own full window`, and the red/green proof. The fee ladder asserted is `0.05 → 0.075 → 0.1125 → 0.15 STX`, i.e. `TX_FEE_BUMP_MULTIPLIER 1.5` applied three times.
- **Add-liquidity, swap, and both a small and a large withdrawal** — one table-driven test drives all four through the real builders (`buildAddLiquidityCall`, `buildSwapCall`, `buildWithdrawLiquidityCall`) and the real broadcast paths. The large withdrawal is 12 bins × 1,000,000 units.
- **`deadline = sign time + configured TTL`** — asserted per signature, not once per run: `deadlineSeconds == floor(signAtMs/1000) + TX_DEADLINE_SECONDS`, for every signature including each bump.
- **Nonce, amount, slippage, post-conditions and the fee cap never change** — the nonce is a single value across all four signatures (that is what makes a bump a *replacement*), every non-deadline argument is deep-equal to the prepared call, and the fee never exceeds `MAX_TX_FEE_USTX`.
- **Original confirming while a bump is in flight** — the replacement is refused for a consumed nonce, the prior tx is re-checked, and exactly one terminal outcome is returned (`ok: true`, `status: 'success'`).
- **Status lookup failure** — transient: retried inside the window, no bump, success. Persistent: exactly one `timeout` outcome, never a false success (see gap 2).
- **Clock skew** — three cases: chain lagging 90 s (margin grows), chain leading by 60 s (deadline still in the future, margin shrinks by exactly 60 s), chain leading by 200 s (deadline already past — pinned as the gap the fix cannot close).
- **Cap exhaustion** — `0.14 → 0.15 (cap)`, then the bump cannot grow, so it stops as `timeout_max_fee` without exceeding the cap and without a second terminal outcome.
- **Zero duplicate terminal outcomes** — each scenario asserts a single resolved outcome object; the run never returns two.

## Does the problem recur on a larger withdrawal after the fix?

**No — not from this cause, and the size of the withdrawal is not what mattered.**

Two separate things were tangled together in the reliability note:

1. **The deadline bug was size-independent.** It was a pure clock arithmetic error:
   `deadline(prepare) + TTL` is in the past by the time a bump is signed, for every call
   type and every size. The tests show it firing on a 1-bin small withdrawal exactly as on
   a 12-bin large one; nothing in the path branches on size, bin count or amount.
2. **A larger withdrawal is *slower to confirm* in practice, which made the bug visible.**
   More bins means a bigger transaction, a higher fee requirement and a longer wait to be
   mined — so a large withdrawal is far more likely to exhaust the confirmation window and
   actually take a bump. On a small withdrawal the original often confirms inside the
   window and the broken bump path is never reached. That is why the symptom looked
   size-dependent while the defect was not.

With the fix, a large withdrawal that needs three bumps still carries a live deadline on
every one, so it no longer converts a slow confirm into a guaranteed failed replacement.

## What the fix still misses

Two real gaps, both pinned by tests so a future change has to face them:

1. **A chain clock ahead of the wallet clock by more than the TTL defeats the fix.**
   The stamped value is always *wall clock* + TTL. If `stacks-block-time` leads the
   wallet's clock by more than `TX_DEADLINE_SECONDS`, the deadline is already in the past
   on the very first signature. Mitigation is cheap: require a 2xx confirmation before
   signing, or stamp `chain_time + TTL` when a chain tip is available.
2. **A failing status lookup is indistinguishable from a pending tx, so a run can report
   failure for a tx that actually confirmed.** `getTransaction()` catches the fetch error
   and returns `null`, which `pollOutcome()` reads as "not resolved". A wallet that cannot
   reach the node will keep replacing until the budget is spent and then report `timeout`,
   even if the original mined. The caller then logs the action as failed while funds may
   have moved. Worth distinguishing `null` (unknown) from `pending`, and settling on the
   nonce having been consumed.

Neither gap is introduced by PR #14 and neither is a regression; both are pre-existing and
now documented by executable tests rather than folklore.

## Things worth knowing when reviewing

- The tests assert against the **call builder's own** `deadlineArgIndex` rather than a
  hard-coded position, so a builder that stops marking its deadline fails the suite
  instead of silently passing.
- `broadcastLiquidity` passes `nonce` as a **bigint** while `signAndBroadcast` passes a
  number. The assertions compare them as strings so this v6/v7 difference does not make
  the nonce-stability check vacuous.
- The simulated chain clock is modelled as `wall clock + fixed skew` and does **not**
  accumulate during polling, because the point of the skew tests is the offset between the
  two clocks, not their rate.
