# Fee-bump deadline: verification report

**Bounty:** Independently verify the kit's fee-bump deadline fix (PR #14) with a simulated clock.
**Tested commits:** `ea8e689` (pre-fix) and `49d5276` (PR #14 merge, ancestor of current `main`; suite also green at `main` = `a447820`).
**Method:** one self-contained Vitest file, `test/feeBumpDeadline.test.ts`, driving the **real** `submitWithConfirmation` once per case. Only `makeContractCall`, `broadcastTransaction` and the tx-status fetch are mocked; the wall clock is Vitest's fake `Date`. No network, no signing, no broadcast, no funds.
**Red → green:** 8 failed / 5 passed on `ea8e689`; **13 passed (13)** on the fix. Raw output attached (`red-ea8e689.log`, `green-main.log`).

## What the original bug was, confirmed by execution

On `ea8e689` the deadline is baked into `functionArgs` at *build* time and reused verbatim by every replace-by-fee attempt. The suite catches this directly:

```
AssertionError: expected 1795089720n to be 1795089842n   <- stale deadline vs sign-time + TTL
AssertionError: expected 10 to be 'some'                 <- swap call carried no deadline slot at all
```

`TX_CONFIRMATION_TIMEOUT_MS` equals the deadline window, so by the time the first bump is signed the call is already expired: every bump is mined as `ERR_DEADLINE_PASSED` while paying the **higher** fee. On the fix, each sign carries `floor(signTime/1000) + TX_DEADLINE_SECONDS` (measured per sign, not read back from the fix's own helper), and everything else — nonce, amount, min-received, post-conditions, fee cap — is byte-identical across bumps.

## Cases covered

| Case | Assertion |
| --- | --- |
| add-liquidity: submit + 3 bumps | 4 signs, each deadline = its own sign time + TTL |
| payload stability | stripping the deadline slot makes all bumps equal to the original |
| swap | 4 signs, each with a fresh deadline; amount/min-received/post-conditions untouched |
| withdrawal, small / large / very large (10 / 500,000 / 500k atoms) | every sign re-stamps a future deadline |
| original confirms while a bump is in flight | returns the **original** txid, single terminal outcome |
| status-lookup failure | exactly one terminal outcome (`timeout`), no duplicate results |
| fee-cap exhaustion | `timeout_max_fee`, zero extra broadcasts |
| clock skew, wall vs chain | stamped = wall sign time + TTL; chain-visible margin measured and pinned |
| large-withdrawal recurrence | reproduced as fee headroom, not deadline |

## Findings

**1. The deadline fix holds.** Every bump gets a full window; nothing else in the payload moves. 13/13 green, and the 8 red assertions on `ea8e689` are all deadline-related.

**2. Residual gap — clock skew is not compensated.** The router compares the deadline to *chain* time; the fix stamps from `Date.now()`. If the chain runs ahead of the host by more than `TX_DEADLINE_SECONDS` (lagging RPC node, VM without NTP, container drift), the freshly stamped deadline is **already in the chain's past**: measured margin `deadline − (wall sign time + skew)` = `TTL − skew`, negative at 300 s skew with a 120 s TTL. Skew exactly equal to the TTL gives a zero-margin window that only survives if the router accepts `deadline == now`. Suggestion: clamp with the chain tip the kit already fetches (`/v2/info` burn block time) and widen the deadline by the observed offset, or at minimum log the offset when it exceeds a threshold.

**3. The large-withdrawal recurrence is fee headroom, not the deadline.** Starting a large withdrawal near `MAX_TX_FEE_USTX` leaves room for exactly one bump (`100k → 150k` at ×1.5, then `bumped <= fee`): the suite returns `timeout_max_fee` with `bumps: 1` while the tx is still pending — the same operator-visible symptom the reliability note describes, with the deadline now provably fresh on both signs. Suggestion: scale the base fee with the withdrawal's expected cost (or raise the cap for withdrawals above a size threshold) so a large withdrawal still gets three useful bumps.

**4. Status-lookup failures are treated as "still pending".** A failing status endpoint consumes a bump and a fee increment instead of retrying the lookup, so an RPC hiccup can burn the whole bump budget. Cheap improvement: retry the lookup once with backoff before paying for a new fee.

**5. No duplicate terminal outcomes.** All return paths inside `submitWithConfirmation` produce one result; the "confirmed during a bump" and "resubmit failed, re-check prior txs" paths both re-poll before deciding, and the suite asserts a single outcome for each.

## How to reproduce

```bash
git clone https://github.com/BitflowFinance/bitflow-market-maker-public && cd bitflow-market-maker-public
cp test/feeBumpDeadline.test.ts test/  # from this PR
npm install
npx vitest run test/feeBumpDeadline.test.ts     # 13 passed  (main)
git worktree add /tmp/mm-old ea8e689 && cp test/feeBumpDeadline.test.ts /tmp/mm-old/test/
cd /tmp/mm-old && npm install && npx vitest run test/feeBumpDeadline.test.ts   # 8 failed, 5 passed
npm test && npm run typecheck && npm run build  # all green on main
```
