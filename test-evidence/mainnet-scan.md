# Mainnet evidence scan — DLMM router deadline outcomes

Read-only scan of recent mainnet contract calls to the two Bitflow DLMM
routers, run 2026-12-06 ~02:50 UTC. Purpose: check whether
`ERR_DEADLINE_PASSED` (`err u5009`) still occurs on mainnet after the PR #14
fix era, how it correlates with withdrawal size, and what deadline margins
successful calls actually land with.

## Method (exact queries)

- Endpoint: `GET https://api.mainnet.hiro.so/extended/v1/address/{contract}/transactions?limit=50&offset={n}`
  (Hiro Stacks API; the endpoint intermittently returns 504 under load —
  the script retries with backoff and stops on 429).
- Contracts:
  - liquidity: `SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-liquidity-router-v-1-2` — 40 pages (2,000 txs)
  - swap: `SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-swap-router-v-1-2` — 20 pages (1,000 txs)
- Kept only `contract_call` txs whose `contract_call.contract_id` is the
  router (all 3,000 fetched txs qualified).
- Per tx extracted: function name, `tx_status`, err code parsed from
  `tx_result.repr` (`(err uNNNN)`), fee, block height, `block_time`
  (Stacks block time — the clock the router compares the deadline against),
  deadline from the trailing `deadline-time` function arg, bin count from
  the tuple count in the first function arg's repr.
- Scripts: `mainnet-scan.py` (fetch) + `mainnet-aggregate.py` (summarize)
  in this directory. Raw extracted records: `mainnet-scan-records.json`.
  Aggregates: `mainnet-scan-summary.json`.

## Sample bounds

| router | calls | block heights | block_time window (UTC) |
|---|---:|---|---|
| dlmm-liquidity-router-v-1-2 | 2,000 | 9,650,263 – 9,656,418 | 2026-12-04 20:37 → 2026-12-06 02:51 |
| dlmm-swap-router-v-1-2 | 1,000 | 9,643,704 – 9,656,439 | 2026-12-03 17:15 → 2026-12-06 02:56 |

This is **all router traffic** (every bot/frontend), not just this kit —
no tx in the sample can be attributed to a specific client. It shows what
the deadline mechanism does in production, not what this kit's users hit.

## Headline numbers

- **Deadline arg present in 2,998 / 3,000 calls** — the deadline path is
  the norm, not an edge case.
- **`u5009` (deadline passed): 9 calls (0.30%)**, all on the liquidity
  router, zero on the swap router. 6 carry `abort_by_response`, 3 carry
  `abort_by_post_condition` with `tx_result = (err u5009)` (the contract
  returned the err, then the inflow post-conditions failed on zero
  movement; verified by fetching one in full). Only **3 distinct senders**
  account for all 9.
- **Margins** (`deadline − block_time` at inclusion):
  - successes (n=2,395): min 1s, p10 91s, **median 1,146s**, p90 1,160s,
    max 7,196s; **365 successes (15%) landed with < 120s to spare**.
    Median margin ≥ 1,146s means at least half of mainnet callers stamp
    TTLs of ~19 minutes or more — this kit's 120s default is far more
    aggressive than typical production traffic.
  - the 9 `u5009` failures missed by **4s to 485s** (6 of 9 within 50s) —
    near-misses, not long-stale stamps. That pattern fits slow inclusion
    (mempool wait > TTL) rather than prepare-time stamping, though sender
    internals are not observable from chain data.
- **Size correlation on the kit's withdraw entrypoint**
  (`withdraw-liquidity-same-multi`, n=212, max 81 bins):
  - 1–8 bins: 205/206 success, **zero u5009**.
  - 9+ bins: only 6 calls, **3 failed with u5009** (31, 31, 41 bins),
    3 succeeded. Tiny numbers — treat as suggestive, not proof — but
    every large-withdrawal failure in the sample is a deadline failure,
    and no small-withdrawal failure is.
- **`u5001` (193 calls)** concentrates in the *multi-bin relative* entrypoints
  this kit doesn't use: `withdraw-liquidity-multi` 143/661 (22%),
  `add-liquidity-multi` 42/629. The kit's own add entrypoint
  (`add-relative-liquidity-same-multi`) had 8/498 u5001; only its withdraw
  entrypoint (`withdraw-liquidity-same-multi`) has **zero** u5001 — consistent with
  the code comment that relative entrypoints resolve bins at execution
  time and fail on stale per-bin bounds.
- Swap router failures are dominated by `u2003` (295 of 1,000) and
  `u2012` (37) — slippage/output-bound errors, not deadlines.

## What this does and does not prove

Does prove: `u5009` still occurs on mainnet in the fix era (the fix is in
this kit's signing path, not the router, so other clients are unaffected);
deadline misses are near-misses concentrated in few senders; large
withdrawals on the kit's entrypoint fail by deadline when they fail;
typical mainnet TTLs are ~10× this kit's 120s default.

Does not prove: that any sampled tx came from this kit, or why a given
sender's tx waited (mempool delay vs stale stamp vs clock basis are not
distinguishable from tx data alone). The kit-side mechanisms are pinned
by the simulated-clock tests; this scan only shows the same failure
signature exists in production traffic.
