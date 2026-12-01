# Independent verification of the PR #14 fee-bump deadline fix

**Pinned commit tested:** `49d5276` (PR #14's merge; HEAD `a447820` at test time).
**Tests:** `test/txDeadlineBumps.test.ts` (9 tests) + the existing
`test/txDeadline.test.ts` (add-liquidity). All run locally with a simulated
chain clock and mocked signing/broadcast: no network, no wallet, no fees.

## What the tests drive

The real `submitWithConfirmation` loop, original submit + all three fee
bumps, for **add-liquidity** (existing test), **swap**, and **withdrawal**
both **small (1 bin)** and **large (13 bins)**. Every sign is recorded
(deadline argument, nonce, fee, post-conditions) and checked:

- every signature gets `deadline = sign time + TX_DEADLINE_SECONDS` (120s);
- nonce, amounts, min-out/min-dlp, slippage, post-conditions and the fee
  cap never change across bumps (fees run 0.05 → 0.075 → 0.1125 → 0.15 STX);
- original confirming while a bump is in flight reports exactly that one
  terminal outcome (the original tx, 1 bump);
- a superseded tx that reports `dropped_replace_by_fee` is ignored and the
  bump's success is the single outcome;
- status-lookup failures read as "still pending" — the submit runs its full
  bump sequence and times out cleanly, no crash, no fake confirmation;
- fee-cap exhaustion: starting at the cap reports `timeout_max_fee` with 0
  bumps (no pointless re-sign); starting mid-cap stops at the cap after 1 bump.

## Red / green proof

- On the fix (`49d5276`, HEAD `a447820`): **9/9 pass**.
- On the old code (`ea8e689`, same test file copied in): **5 fail, 4 pass**.
  The failures are the deadline-freshness assertions — e.g. the small
  withdrawal's second sign carries deadline `1795089720` (the prepared
  T0+120s) where a fresh one would be `1795089842` (sign time + 120s):
  already expired by 122s, i.e. exactly the `ERR_DEADLINE_PASSED`
  (u5009) the fix addresses. The 4 passing tests pin behaviour the fix
  does not change (confirmation races, cap-at-start, clock skew).

## Findings

1. **The fix works for every call type and both signing paths** — add,
   withdraw and swap, via v6 `signAndBroadcast` and v7
   `broadcastLiquidity`. Cash-out's withdraw step goes through the same
   v7 path, so it is covered too; its token-transfer and STX-sweep steps
   carry no router deadline and need none.
2. **No — the problem does not recur on a larger withdrawal.** A 13-bin
   withdrawal is one call with 13 positions, not 13 calls: the deadline
   is still the single trailing argument, re-stamped on every sign, and
   the large-withdrawal test proves all four signs carry fresh deadlines
   with identical amounts, mins and post-conditions.
3. **What the fix still misses: wall-clock skew.** The re-stamped
   deadline is `Date.now() + TTL`, but the router enforces it against
   stacks-block-time. If the wall clock trails the chain by more than the
   120s TTL, every broadcast — original or bump — carries a deadline the
   chain already passed. The skew test shows it: at +180s skew the fresh
   deadline is 60s in the past from the chain's view; at +60s it is still
   live. A follow-up could anchor the deadline to chain tip time (BFF
   `quotes/v2/status`, Hiro tip) or add a skew margin.
