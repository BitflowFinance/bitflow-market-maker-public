# PR #14 verification: fee-bump deadlines on a simulated chain clock

Tests: `test/feeBumpSimChain.test.ts`. They use no network, no keys and no broadcasts. Global `fetch` is stubbed to throw, and every test asserts it was called 0 times.

## Setup

Signing (`makeContractCall`, v6 and v7), `broadcastTransaction` and the tx-status lookup (`fetchJson`) are replaced by a small simulated chain. Everything else runs the real code: the call builders, `signAndBroadcast` / `broadcastLiquidity`, and `submitWithConfirmation` with its polling loop. The simulated chain works like this:

- It has its own clock (wall time plus an optional skew). Each status lookup costs one 5 s poll step.
- A mined tx succeeds when `stacks-block-time <= deadline`. Otherwise it gets `(err u5009)`.
- Only one tx per nonce can be mined. A replace-by-fee drops the tx it replaces. A broadcast after the nonce is used is rejected (`BadNonce`).

The same file runs unchanged on all three commits, because it only imports APIs that exist on both sides.

| Commit | `feeBumpSimChain.test.ts` | Full suite |
|---|---|---|
| `ea8e689` (before #14) | **44 failed**, 5 passed | n/a |
| `49d5276` (#14 merge) | **49 passed** | n/a |
| `a447820` (main) | **49 passed** | 279 passed (19 files); `npm run typecheck` and `npm run build` exit 0 |

The 5 tests that also pass on `ea8e689` are expected to. Four are the "mined before the bump" dead-zone tests: only the original is ever signed in those, so the old and new code sign the same thing. The fifth is the byte-size test. On the old code the main scenario fails on the outcome itself: `status: "abort_by_response"` where `success` is expected.

## Coverage

There are 12 scenarios. Each one runs for add-liquidity, swap, a 1-bin withdrawal and a 40-bin withdrawal (48 tests), plus 1 size test.

| Case | Result on the fix |
|---|---|
| Original + 3 bumps (0.05 → 0.075 → 0.1125 → 0.15 STX); the 3rd bump mines | success, `bumps: 3` |
| Non-default TTL (300 s) | every signature gets sign time + 300 |
| Original confirms while bump 1 is in flight | bump rejected, original reported once, `bumps: 1` |
| Status lookups fail for the first 150 s | one success, nothing reported twice |
| Clock skew: chain 45 s ahead / 45 s behind | success |
| Fee cap exhausted (cap 0.1 STX) | `timeout_max_fee`, nothing signed above the cap |
| Bump budget exhausted | 4 signatures, `timeout`, nothing mined |

These invariants are checked on every signature in every test:

- The deadline equals `floor(signTime/1000) + TX_DEADLINE_SECONDS`.
- The nonce, contract and function never change.
- Every argument except the deadline is unchanged: amounts, bins, min-out / min-x / min-y and the active-bin tolerance.
- Post-conditions and post-condition mode are unchanged.
- Fees strictly increase and never exceed `MAX_TX_FEE_USTX`.
- At most one tx is mined per nonce, and the kit reports exactly that tx (no duplicate terminal outcomes).

## What #14 still misses

**1. Dead zone. This explains the larger withdrawal.** By default the deadline window equals the confirmation timeout (`TX_DEADLINE_SECONDS=120`, `TX_CONFIRMATION_TIMEOUT_MS=120000`). The kit only starts timing an attempt after `submit()` returns. So every attempt's deadline has already passed before its replacement is signed; the test asserts this for each pair of attempts. A miner that includes an attempt in that gap mines it as `(err u5009)`, and the attempt still pays its fee. The fix makes each replacement live when it is sent. It does not keep any attempt live until it is replaced.

Does the problem recur on a larger withdrawal? Yes. On the fixed code, a withdrawal mined 121 s after signing aborts with u5009. Here is why size makes it likely:

- `estimateFee()` returns one flat contract-call fee, whatever the tx size.
- A 1-bin withdrawal serializes to 296 argument bytes and carries 4 post-conditions. A 40-bin withdrawal is 7238 bytes with 43 post-conditions (measured in the size test).
- stacks-core miners walk the mempool `ORDER BY fee_rate DESC`, where fee_rate is the fee divided by a cost-and-length metric (`stackslib/src/core/mempool.rs`, `estimate_fee_rate` in `cost_estimates/mod.rs`).

So the large withdrawal bids far less per unit, waits longest, and is the call most likely to be mined after its own 120 s. I can't see your reliability notes, so this is the mechanism that fits the report, not a diagnosis from your logs.

Suggested fix: require `TX_DEADLINE_SECONDS` to exceed the confirmation timeout plus a margin (enforce it at config load), and scale the fee with tx size for multi-bin calls. The min-x / min-y / min-dlp bounds still guard the price.

**2. Clock skew.** The deadline comes from the bot's clock, but the router checks `stacks-block-time`. If the chain runs S seconds ahead, each window shrinks to TTL − S. At S ≥ TTL every attempt is dead on arrival, fix included (tested with a 130 s skew). Deriving the deadline from the chain tip's block time, or alerting on skew, would close this.

**3. A lookup outage can report a confirmed tx as failed.** `getTransaction` turns any lookup error into `null`, which the loop treats as pending. Here is the sequence when the original confirms during an outage:

1. The kit can't see the confirmation, so it bumps.
2. The node rejects the bump (`BadNonce`).
3. The recheck still can't read the status.
4. `submitWithConfirmation` returns `rbf_resubmit_failed` with `ok: false`, although the chain has a success.

Cash-out then throws "withdraw did not confirm". No funds are at risk, but the report is wrong. Suggested fix: on a nonce rejection, read the account nonce before declaring failure.
