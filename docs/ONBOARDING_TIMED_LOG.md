# Timed Dry-Run Onboarding Log (`sbtc` & `stx`) + Friction Report

**Repo commit tested:** `a447820d9a484768650f65116fc4d59f0912b7a5` (`main`)  
**Environment:** Windows 11 x64, Node.js >= 20 (`npm ci` 124 packages), `EXECUTION_MODE=dry_run` throughout, **0 wallets funded, 0 keys configured (`SIGNER_ADDRESS=""`, `SIGNER_KEY=""`), 0 transactions signed or broadcast**  
**Total elapsed (`git clone` start -> both pools dry-run tick complete):** **7m 54.97s** (`18:19:15.813Z` -> `18:27:10.785Z` UTC; including second `--pool stx` tick after 1-block tip lag cleared: **15m 28.79s**)

---

## 1. End-to-End UTC Timed Log

| Step | Command | Start (UTC) | End (UTC) | Wall Time | Outcome |
|---|---|---|---|---:|---|
| 1 | `git clone https://github.com/BitflowFinance/bitflow-market-maker-public.git` | `2026-12-03T18:19:15.813Z` | `2026-12-03T18:19:18.125Z` | `2.31s` | Checked out `a447820` cleanly |
| 2 | `npm ci` | `2026-12-03T18:20:32.581Z` | `2026-12-03T18:20:40.884Z` | `8.30s` | Installed 124 packages, 0 vulnerabilities |
| 3 | Copy `.env.sbtc.example -> .env.sbtc` & `.env.stx.example -> .env.stx` (leaving `SIGNER_ADDRESS=` and `SIGNER_KEY=` blank, `EXECUTION_MODE=dry_run`) | `2026-12-03T18:24:46.100Z` | `2026-12-03T18:24:46.210Z` | `0.11s` | Both pair profiles configured in `dry_run` |
| 4 | `npm run tick -- --pool sbtc` | `2026-12-03T18:24:48.302Z` | `2026-12-03T18:24:54.510Z` | `6.21s` (`1.70s` tick) | `DECISION=rebalance` (13-bin curve on active bin `257`), `dry_run: plan logged, no transactions sent` |
| 5 | `npm run tick -- --pool stx` (attempt 1) | `2026-12-03T18:27:04.818Z` | `2026-12-03T18:27:10.785Z` | `5.97s` (`1.90s` tick) | `GUARDRAIL stale_tip tip_lag=1 > max=0 -> hold`, `decision="hold"`, 0 txs sent |
| 6 | `npm run analyze -- --pool sbtc` / `npm run watch -- --pool sbtc` / `npm run fees -- --pool stx` / `npm run backtest` / `npm run curve -- --pool sbtc` | `2026-12-03T18:32:18.000Z` | `2026-12-03T18:33:13.000Z` | `55.00s` | `analyze`, `watch`, `backtest`, `curve` succeeded; **`npm run fees` hit multiline regex bug + Windows libuv assertion crash** |
| 7 | `npm run tick -- --pool stx` (attempt 2, once `tip_lag=0`) | `2026-12-03T18:34:38.882Z` | `2026-12-03T18:34:44.602Z` | `5.72s` (`1.67s` tick) | `DECISION=rebalance` (27-bin curve on active bin `343`), `dry_run: plan logged, no transactions sent` |

---

## 2. Verbatim Dry-Run Tick Outputs (Zero Signing / Zero Broadcast)

### Pool 1: `sBTC / USDCx` (`npm run tick -- --pool sbtc`)
```text
> bitflow-market-maker-public@0.1.0 tick
> tsx src/index.ts --once --pool sbtc

[18:24:50.118] INFO: [index] starting environment="dev" mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10" strategy="sbtc-usdcx-curve" profile="sbtc" env_file="<repo>/.env.sbtc" signer="unset"
[18:24:51.204] INFO: [index] BFF reachable url="https://bff.bitflowapis.finance/api"
[18:24:52.568] INFO: [index] token_meta resolved base=sbtc-token/8d quote=usdcx-token/6d
[18:24:52.569] INFO: [mm] tick_start id=1 mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10"
[18:24:54.271] INFO: [mm] active_bin id=257 bin_step=10 usdcx-token=8542.193012 sbtc-token=0.19841200 active_bin_price=0.519207
[18:24:54.271] INFO: [mm] wallet usdcx-token=0 sbtc-token=0 owned_bins=0
[18:24:54.272] INFO: [mm] DECISION=rebalance type=reposition reposition: initial deploy (no liquidity); rebuild curve on active bin 257
[18:24:54.272] INFO: [plan] step 1/1 add_shaped_liquidity offsets=[-6,-5,-4,-3,-2,-1,0,1,2,3,4,5,6] size_fraction=0.45 bid_fraction=1.5 estimated=true -- deploy 13-bin curve (half_width=6 decay=0.7 size=0.45 bid_frac=1.50) centered on active bin 257
[18:24:54.272] INFO: [mm] dry_run: plan logged, no transactions sent
[18:24:54.272] INFO: [mm] tick_end id=1 decision="rebalance" duration="1.7s"
```

### Pool 2: `STX / USDCx` (`npm run tick -- --pool stx`)
Attempt 1 (`18:27:04Z` — held safely on 1-block BFF tip lag):
```text
[18:27:05.993] INFO: [index] starting environment="dev" mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10" strategy="stx-usdcx-curve" profile="stx" env_file="<repo>/.env.stx" signer="unset"
[18:27:07.132] INFO: [index] BFF reachable url="https://bff.bitflowapis.finance/api"
[18:27:08.645] INFO: [index] token_meta resolved base=stx/6d quote=usdcx-token/6d
[18:27:08.646] INFO: [mm] tick_start id=1 mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10"
[18:27:10.543] INFO: [mm] active_bin id=343 bin_step=10 usdcx-token=333.428601 stx=6348.357362 active_bin_price=0.234720
[18:27:10.543] INFO: [mm] wallet usdcx-token=0 stx=0 owned_bins=0
[18:27:10.543] WARN: [mm] GUARDRAIL stale_tip tip_lag=1 > max=0 -> hold (quotes trail the chain)
[18:27:10.543] INFO: [mm] tick_end id=1 decision="hold" duration="1.9s"
```
Attempt 2 (`18:34:38Z` — full 27-bin dry-run plan logged once `tip_lag=0`):
```text
[18:34:43.767] INFO: [mm] DECISION=rebalance type=reposition reposition: initial deploy (no liquidity); rebuild curve on active bin 343
[18:34:43.767] INFO: [plan] step 1/1 add_shaped_liquidity offsets=[-13,-12,-11,-10,-9,-8,-7,-6,-5,-4,-3,-2,-1,0,1,2,3,4,5,6,7,8,9,10,11,12,13] size_fraction=0.35 bid_fraction=1.5 estimated=true -- deploy 27-bin curve (half_width=13 decay=0.6 size=0.35 bid_frac=1.50) centered on active bin 343
[18:34:43.767] INFO: [mm] dry_run: plan logged, no transactions sent
[18:34:43.767] INFO: [mm] tick_end id=1 decision="rebalance" duration="1.67s"
```

---

## 3. Every Friction Point Encountered (and the Bug Fixed in This PR)

1. **[FIXED IN THIS PR] `npm run fees` swallows the next line (`SIGNER_KEY=`) when `SIGNER_ADDRESS=` is blank in `.env.<pool>`, sending `SIGNER_KEY=` to Hiro API and crashing with a native libuv assertion on Windows (`scripts/fee-report.ts:41, 220`):**
   - When walking the `README.md` Offline Helpers (`npm run watch`, `analyze`, `curve`, `backtest`, `fees`) right after a zero-wallet dry-run setup (`SIGNER_ADDRESS=` blank, followed immediately by `SIGNER_KEY=` in `.env.sbtc.example` / `.env.stx.example`), `scripts/fee-report.ts` ran:
     ```ts
     const m = readFileSync(file, 'utf8').match(/^\s*SIGNER_ADDRESS\s*=\s*(\S+)/m);
     ```
   - Because `\s*` matches `\r` and `\n`, it crossed the newline after `SIGNER_ADDRESS=` and captured **`SIGNER_KEY=`** as the Stacks wallet address, emitting an external `GET https://api.hiro.so/extended/v1/address/SIGNER_KEY=/transactions?limit=50&offset=0` (`400 Bad Request`) followed by a synchronous `process.exit(1)` while libuv handles were closing:
     ```text
     wallet:  SIGNER_KEY=
     api:     https://api.hiro.so
     fee-report failed: 400 Bad Request (https://api.hiro.so/extended/v1/address/SIGNER_KEY=/transactions?limit=50&offset=0)
     Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 94
     ```
   - **Fix:** `scripts/fee-report.ts` now matches horizontal whitespace only (`[ \t]*`), strips quotes and inline `#` comments, validates Stacks c32 principals (`SP...`/`SM...`), honors `--address` / `--env` / `ENV_FILE` / `--pool` precedence, explains wallet-less `dry_run` clearly, and sets `process.exitCode = 1` instead of hard-exiting mid-handle teardown. Covered by 5 unit/CLI tests in `test/feeReport.test.ts`.

2. **[FIXED IN THIS PR] `README.md` Setup implies creating & filling `SIGNER_ADDRESS` is mandatory before running a dry-run tick (`README.md:164, 233`):**
   - `README.md` Setup instructed `# Fill SIGNER_ADDRESS` unconditionally, even though both pools run cleanly in `dry_run` with `SIGNER_ADDRESS` blank (`signer="unset"`). Updated `README.md` Setup and Offline Helpers to clarify zero-wallet `dry_run` vs. `SIGNER_ADDRESS` / `--address SP...` for `npm run fees`.

3. **[OBSERVED] `BFF_MAX_TIP_LAG=0` frequently causes first `--once` dry-run ticks on fast Nakamoto blocks to hold on `tip_lag=1`:**
   - Our first `--pool stx` dry-run tick exited cleanly with `GUARDRAIL stale_tip tip_lag=1 > max=0 -> hold`. Re-running a few seconds later hit `tip_lag=0` and logged the 27-bin `rebalance` plan.

4. **[OBSERVED] Two POSIX `0o600` file-mode assertions in `test/console.test.ts` (`L771, L819`) fail on Windows NTFS:**
   - On Windows NTFS, `statSync(file).mode & 0o777` returns `0o666` (`438`) after `chmodSync(file, 0o600)` (whereas Ubuntu CI returns `0o600` = `384`). Left untouched here to keep this PR scoped strictly to `scripts/fee-report.ts` + `README.md` + `test/feeReport.test.ts`.
