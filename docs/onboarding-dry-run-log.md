# Onboarding dry-run log: clone to a tick on both pools

Agent run, 2026-12-02 (times UTC; tick-phase times are from the tool logs,
clone/install times approximate to ±2 min). `EXECUTION_MODE=dry_run` throughout; no
wallet funded, nothing signed or broadcast. Repo at main `a447820`.

## Timed log

| Time (UTC) | Step | Result |
|---|---|---|
| 02:32 | `git clone https://github.com/BitflowFinance/bitflow-market-maker-public.git` | ~2 s, clean |
| 02:32 | `npm install` | 19 s, 124 packages, no errors |
| 02:33 | `npm test` (baseline) | 14 s, 18 files / 230 tests, all pass |
| 02:42 | `npm run tick -- --pool sbtc` (no `.env.sbtc` yet) | **Stuck**: ends `decision="no_data"`, only log is `[mm] POOL_ID unset; nothing to do`. Nothing says which file to create or where it comes from. Had to go read the README to find the `cp .env.sbtc.example .env.sbtc` step. |
| 02:42 | `cp .env.sbtc.example .env.sbtc && cp .env.stx.example .env.stx` | instant; no keys filled in (dry run needs none) |
| 02:43:03–07 | `npm run tick -- --pool sbtc` | Tick runs: BFF reachable, token_meta resolved, active_bin 401, price 599.58. Ends `decision="hold"` — `GUARDRAIL stale_tip tip_lag=2 > max=0`. |
| 02:43:10–13 | `npm run tick -- --pool stx` | Same shape: active_bin 468, price 0.265956. Ends `decision="hold"` — `GUARDRAIL stale_tip engine not ready`. |
| 02:44:32 | `npm run tick -- --pool sbtc` (retry, ~90 s later) | `decision="rebalance"`, duration 1.48 s. Full tick: ref price 59951.00, d_bps=1. |
| 02:44:38 | `npm run tick -- --pool stx` (retry) | `decision="rebalance"`, duration 1.68 s. Ref price 0.27, d_bps=29. |

Clone to both dry-run ticks: ~2 minutes of work, ~3.5 minutes wall clock
including the retry wait. No signing, no broadcasts, no funds.

## Where I got stuck

1. **POOL_ID unset is a silent dead end (fixed in this PR).** The first
   tick exits `no_data` with only `POOL_ID unset; nothing to do`. The README
   documents the copy step, but the CLI itself never mentions it, so an agent
   (or user) following only the tick output has no next step. Fix:
   `src/mm.ts` now logs `POOL_ID unset; nothing to do — copy
   <env-file>.example to <env-file> and set POOL_ID (see README "Quick
   start")`, with a test in `test/mm.test.ts` that fails before the fix and
   passes after it.
2. **First ticks held on `stale_tip`.** Both pools held on the first attempt
   (`tip_lag=2` on sBTC, `engine not ready` on STX) with `BFF_MAX_TIP_LAG=0`
   (the default). A retry ~90 s later passed the guardrail on both pools.
   This is the guardrail working as designed (Bitflow's guidance is to trade
   only on a caught-up view), so I did not change it — noting it here because
   a first-time user can reasonably read the first `hold` as "broken". The
   log line itself (`quotes trail the chain`) explains it.
3. **No other friction.** `npm install`, the test suite, BFF reachability
   and the dry-run ticks all worked first try; no API key was needed.

## Environment

Node v24.22.1, Linux sandbox, no `SIGNER_ADDRESS` / `SIGNER_KEY` set (dry
run). `.env.sbtc` / `.env.stx` are gitignored copies of the shipped examples.
