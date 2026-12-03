# Dry-run onboarding report: clone to a dry-run tick on both pools

Bounty: AIBTC `mx54l47p83bbe8b4ae1e` (Bitflow market maker starter kit, dry-run tick on both pools).

- Upstream base: `a447820d9a484768650f65116fc4d59f0912b7a5` (main at the time of the run)
- Fix commits: `df435a8` (curve view prices) and `efec8c6` (backtest width)
- Tested commit SHA: `efec8c63364bf3b8ab80a6c6766ccde96a6ffabf` (fresh clone, `npm ci`, `npm test`, `npm run typecheck`, `npm run build`, both dry-run ticks; log below)
- Machine: Linux x86_64, Node v24.22.1, npm 11.21.1, git 2.47.3. The agent followed README.md and AGENTS.md as written.

## Safety statement

- `EXECUTION_MODE=dry_run` the whole time (the pair example files, unchanged).
- `SIGNER_ADDRESS` and `SIGNER_KEY` were left empty. No key was created, imported or loaded, so nothing could be signed.
- No wallet was funded and nobody was asked for funds. No transaction was signed or broadcast on any network.
- Only public read-only endpoints were used (Bitflow BFF, CoinGecko). Both recorded ticks in `data/metrics.<pool>.jsonl` have `executed=false` and `txIds=[]`.
- The page (`npm run ui`) was not used to create a bot or a wallet.

## Timed log 1: first run from upstream `a447820` (UTC, 2026-12-03)

| Time (UTC) | Step | Result |
| --- | --- | --- |
| 00:11:03.602 | `git clone https://github.com/BitflowFinance/bitflow-market-maker-public` | done 00:11:03.871 (0.3 s) |
| 00:11:21.379 | `npm install` | done 00:11:23.102, 124 packages, 0 vulnerabilities, plus an npm 11 `install-scripts` warning for esbuild (friction 7) |
| 00:11:30.361 | `npm run tick -- --pool sbtc` before any env file (the AGENTS.md command list shows this command first) | exit 0 at 00:11:32.779, `POOL_ID unset; nothing to do`, `decision="no_data"` (friction 3) |
| 00:11:38.721 | `cp .env.sbtc.example .env.sbtc` and `cp .env.stx.example .env.stx`, wallet fields left empty | done |
| 00:11:38.725 | `npm run tick -- --pool sbtc` | exit 0 at 00:11:40.544, **DECISION=rebalance, `dry_run: plan logged, no transactions sent`** |
| 00:11:49.865 | `npm run tick -- --pool stx` | exit 0 at 00:11:51.309, **DECISION=rebalance, `dry_run: plan logged, no transactions sent`** |
| 00:12:06 | `npm test`, `npm run typecheck`, `npm run build` on `a447820` | all pass, 18 files, 230 tests |
| about 00:13 (not individually timed) | the README "Offline helpers" after the ticks: `analyze`, `curve`, `watch`, `backtest`, for both pools | `curve --pool stx` price column unreadable (friction 1); `backtest` compares against the wrong width and invents repositions (friction 2) |

Clone to both dry-run ticks: 47.7 s of wall time (00:11:03.602 to 00:11:51.309), including the wasted first tick.

## Timed log 2: verification from a fresh clone of the fix (UTC, 2026-12-03)

| Time (UTC) | Step | Result |
| --- | --- | --- |
| 00:16:49.117 | fresh clone, checkout `efec8c6` | done 00:16:49.161 |
| 00:16:49.170 | `npm ci` | exit 0 at 00:16:50.477 |
| 00:16:50.478 | `npm test` | exit 0 at 00:16:52.356, **20 files, 240 tests passed** |
| 00:16:52.357 | `npm run typecheck` | exit 0 at 00:16:53.883 |
| 00:16:53.884 | `npm run build` | exit 0 at 00:16:55.607 |
| 00:16:55.611 | copy both pair example env files, wallet fields empty | done |
| 00:16:55.612 | `npm run tick -- --pool sbtc` | exit 0 at 00:16:57.199, DECISION=rebalance, dry run |
| 00:16:57.200 | `npm run tick -- --pool stx` | exit 0 at 00:16:58.388, DECISION=rebalance, dry run |
| 00:16:58.390 | `npm run backtest -- --pool sbtc`, `npm run curve -- --pool sbtc` | exit 0, exit 0 |
| 00:16:59.572 | `npm run backtest -- --pool stx`, `npm run curve -- --pool stx` | exit 0, exit 0 |

## Dry-run tick output (verification run at `efec8c6`, ANSI colors removed)

### `npm run tick -- --pool sbtc`

```
[00:16:56.107] INFO: [index] starting environment="dev" mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10" strategy="sbtc-usdcx-curve" profile="sbtc" env_file=".../.env.sbtc" signer="unset"
[00:16:56.338] INFO: [index] BFF reachable url="https://bff.bitflowapis.finance/api"
[00:16:56.626] INFO: [index] token_meta resolved base=sbtc-token/8d quote=usdcx-token/6d
[00:16:56.626] INFO: [mm] tick_start id=1 mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10"
[00:16:56.964] INFO: [mm] active_bin id=384 bin_step=10 usdcx-token=23.050625 sbtc-token=0.00810021 active_bin_price=589.479605
[00:16:56.964] INFO: [mm] wallet usdcx-token=0 sbtc-token=0 owned_bins=0
[00:16:56.964] INFO: [mm] conversion=swap_only (rebalance via pool swaps)
[00:16:56.965] INFO: [mm] ref price=59002.00 age_ms=0 vol=0.00000 f=0.000 (f*=0.38 soft=0.52 hard=0.67) bid_frac=1.50 width=6 size=0.45 active_bin=384 active_price=589.479605 ref_price_micro=590.020000 d_bps=9 active_imbalance_bps=9080 our_skew_bps=0
[00:16:56.965] INFO: [mm] inventory f=0.000 < f*=0.38; cash-heavy, leaning bids (bid_frac=1.50) to re-accumulate V passively (M6)
[00:16:56.965] INFO: [mm] DECISION=rebalance type=reposition reposition: initial deploy (no liquidity); rebuild curve on active bin 384
[00:16:56.965] INFO: [plan] plan type=reposition target_bin=384 steps=1 reason="reposition: initial deploy (no liquidity); rebuild curve on active bin 384"
[00:16:56.965] INFO: [plan] step 1/1 add_shaped_liquidity offsets=[-6,-5,-4,-3,-2,-1,0,1,2,3,4,5,6] size_fraction=0.45 bid_fraction=1.5 estimated=true -- deploy 13-bin curve (half_width=6 decay=0.6 size=0.45 bid_frac=1.50) centered on active bin 384
[00:16:56.965] INFO: [mm] dry_run: plan logged, no transactions sent
[00:16:56.965] INFO: [mm] tick_end id=1 decision="rebalance" duration="0.34s"
```

### `npm run tick -- --pool stx`

```
[00:16:57.550] INFO: [index] starting environment="dev" mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10" strategy="stx-usdcx-curve" profile="stx" env_file=".../.env.stx" signer="unset"
[00:16:57.774] INFO: [index] BFF reachable url="https://bff.bitflowapis.finance/api"
[00:16:58.005] INFO: [index] token_meta resolved base=stx/6d quote=usdcx-token/6d
[00:16:58.006] INFO: [mm] tick_start id=1 mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10"
[00:16:58.293] INFO: [mm] active_bin id=440 bin_step=10 usdcx-token=886.886501 stx=14048.850356 active_bin_price=0.258616
[00:16:58.293] INFO: [mm] wallet usdcx-token=0 stx=0 owned_bins=0
[00:16:58.293] INFO: [mm] conversion=swap_only (rebalance via pool swaps)
[00:16:58.294] INFO: [mm] ref price=0.26 age_ms=0 vol=0.00000 f=0.000 (f*=0.38 soft=0.52 hard=0.67) bid_frac=1.50 width=13 size=0.35 active_bin=440 active_price=0.258616 ref_price_micro=0.256559 d_bps=80 active_imbalance_bps=6051 our_skew_bps=0
[00:16:58.294] INFO: [mm] inventory f=0.000 < f*=0.38; cash-heavy, leaning bids (bid_frac=1.50) to re-accumulate V passively (M6)
[00:16:58.294] INFO: [mm] DECISION=rebalance type=reposition reposition: initial deploy (no liquidity); rebuild curve on active bin 440
[00:16:58.294] INFO: [plan] plan type=reposition target_bin=440 steps=1 reason="reposition: initial deploy (no liquidity); rebuild curve on active bin 440"
[00:16:58.295] INFO: [plan] step 1/1 add_shaped_liquidity offsets=[-13,-12,-11,-10,-9,-8,-7,-6,-5,-4,-3,-2,-1,0,1,2,3,4,5,6,7,8,9,10,11,12,13] size_fraction=0.35 bid_fraction=1.5 estimated=true -- deploy 27-bin curve (half_width=13 decay=0.6 size=0.35 bid_frac=1.50) centered on active bin 440
[00:16:58.295] INFO: [mm] dry_run: plan logged, no transactions sent
[00:16:58.295] INFO: [mm] tick_end id=1 decision="rebalance" duration="0.29s"
```

The first run on `a447820` produced the same shape: sBTC rebalance at bin 384 (13-bin curve), STX rebalance at bin 442 (27-bin curve), both `dry_run: plan logged, no transactions sent`.

## Friction list

Numbered in the order the agent hit them. "Fixed here" means this branch fixes it. For the rest, open upstream PRs already target the same point, so this branch does not duplicate them.

1. **Fixed here (`df435a8`). `npm run curve -- --pool stx` prints every bin as `0.3`.** README sends you to the offline helpers right after the tick. On STX/USDCx the price column uses `toFixed(1)` and the header `toFixed(2)`, so all 21 bins around the active bin read `0.3` and the header reads `price 0.26`. The column cannot show the 10 bps step between bins, which is the whole point of a curve view. Before and after on the same pool, a few minutes apart (the active bin moved from 441 to 440):

   ```
   before (a447820)                              after (efec8c6)
   active bin 441 · price 0.26                   active bin 440 · price 0.258616
     451 +10           0.3                         450 +10      0.261214
     450  +9           0.3                         449  +9      0.260953
     449  +8           0.3                         448  +8      0.260692
   ```

   Fix: a small `formatBinPrice` in `src/binPrice.ts` (six significant digits, one decimal at 1000 and above so sBTC output is unchanged, `?` instead of `0.0` for a missing bin). Tests: `test/binPrice.test.ts`.

2. **Fixed here (`efec8c6`). `npm run backtest` compares against a width the bot never uses and invents repositions.** On a fresh clone, after the two dry-run ticks:
   - `<- current` is pinned to half-width 3, the narrowest candidate (`Math.min(...widths)`), while the pair files run 6 (sBTC) and 13 (STX). For STX the real width is not even in the table, so every `vs cur` and `LVR~1/W` figure is relative to the wrong row.
   - The current row scored `-100%` against itself whenever it had no repositions (`base` was forced to 1).
   - The first tick every new user runs (before copying the env file, friction 3) is recorded as `decision="no_data"`, `activeBinId=-1`. The script counted it, so the jump from bin -1 to bin 384 showed as one reposition at every width.
   - Two ticks 7.6 s apart were extrapolated to `11300.0` reps/day.

   ```
   (rows trimmed to W=3 and W=6; full tables have 7 or 8 rows)
   before (a447820), npm run backtest            after (efec8c6)
   bin-path ticks: 2                             bin-path ticks: 1   current half-width: 6 (from the last tick)
     3 ±0.7% | 1 11300.0 |  0% | 1.00x <- current   3 ±0.7% | 0  - | 0% | 2.00x
     6 ±1.3% | 1 11300.0 |  0% | 0.50x              6 ±1.3% | 0  - | 0% | 1.00x  <- current
   before, --pool stx: 3 is current, 13 missing  after, --pool stx: 13 listed and marked current
   ```

   Fix: the logic moved to `src/backtestWidth.ts` so it is type-checked and unit-tested. Current is the latest recorded `signals.width` (or `--current N`) and is always in the table, `no_data` ticks are skipped, and reps/day is shown only with at least an hour of history. README notes the behavior. Tests: `test/backtestWidth.test.ts`, including an end-to-end run of the script on the exact rows a fresh clone writes. That test fails on `a447820` and passes on `efec8c6`.

3. **A tick with no `.env.<pool>` is a silent success.** `npm run tick -- --pool sbtc` exits 0 with `POOL_ID unset; nothing to do` and dotenv still prints `injected env (0) from .env.sbtc` for a file that does not exist. AGENTS.md lists the tick command before any env setup. Open PRs #19, #21, #31, #34, #40, #52, #65 and #67 target this.
4. **An unset signer reads as a real empty wallet.** With no `SIGNER_ADDRESS` the tick logs `wallet usdcx-token=0 sbtc-token=0` and an M6 "cash-heavy, leaning bids" decision, as if a real wallet were empty. README Prerequisites list a funded dedicated account and its key before Setup, though dry run needs neither. Open PRs #19, #20, #28, #54, #55 and #69 target this.
5. **dotenv promo lines in bot output.** Each run prints a rotating dotenv tip (`tip: encrypted .env [www.dotenvx.com]`, `auth for agents [www.vestauth.com]`) before the first log line, which is noise for an agent parsing output. Open PRs #32 and #42 target this.
6. **Tick price units.** The tick prints `ref price=58999.00` next to `active_price=589.479605` (an atomic ratio) for sBTC, and `ref price=0.26` (two decimals) next to `active_price=0.258616` for STX. Open PRs #62 and #69 target this. Friction 1 is the same class of problem in the curve view, which none of those PRs touch.
7. **npm 11 `install-scripts` warning.** `npm install` ends with `2 packages have install scripts not yet covered by allowScripts: esbuild@0.25.12, esbuild@0.28.1`. Everything still worked, since tsx uses esbuild's prebuilt platform package, but an agent may stop on it. No fix here. A README line saying it is safe to ignore for dry runs would be enough.
8. **`environment="dev"` in the startup line is not explained** anywhere in README or AGENTS.md. It is minor and not fixed here.

## Checks on the fix

- `npm test`: 20 files, 240 tests passed (230 before plus 10 new).
- `npm run typecheck`: pass.
- `npm run build`: pass.
- No `ui/` files changed.

## License

Contributed under the repository's MIT license.
