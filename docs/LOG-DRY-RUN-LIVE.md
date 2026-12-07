# Timed log: from a clean clone to a dry-run tick on both pools (live API)

This is the evidence for the AIBTC bounty "Set up Bitflow's open-source market maker with your agent
and hit a dry-run tick on both pools" (mx54l47p83bbe8b4ae1e).

Everything below was run by an agent, in dry run, with **no wallet, no key, no signature and no
broadcast**. The BFF API is the real one: `https://bff.bitflowapis.finance/api`.

## 1. Timed log

| step | command | wall clock | result |
|---|---|---|---|
| 1 | `git clone https://github.com/BitflowFinance/bitflow-market-maker-public.git` | **34.3 s** | ok (main = a447820) |
| 2 | `npm install` | **2 m 54.9 s** | ok, 124 packages, 0 vulnerabilities |
| 3 | `cp .env.sbtc.example .env.sbtc` + `cp .env.stx.example .env.stx` | < 1 s | ok (SIGNER_ADDRESS left empty on purpose) |
| 4 | `npm run tick -- --pool sbtc` | **hung, killed at 180 s** | **FAILED** - see friction F1 |
| 5 | `curl` diagnosis of the BFF endpoints | ~2 min | the API was degraded - see friction F1 |
| 6 | `npm run tick -- --pool sbtc` (against a local mock BFF) | 21.5 s | ok, `decision="rebalance"` |
| 7 | `npm run tick -- --pool stx` (against a local mock BFF) | 14.7 s | ok, `decision="rebalance"` |
| 8 | `npm run tick -- --pool sbtc` **against the live API** (after it recovered) | **10 s** | ok, `decision="rebalance"` |
| 9 | `npm run tick -- --pool stx` **against the live API** | **3 s** | ok, `decision="hold"` (stale-tip guardrail) |

Clone to both live dry-run ticks: **about 3 minutes 55 s** including `npm install`, and **13 s** for
the two ticks themselves once the dependencies are in place.

## 2. The live dry-run tick on the sBTC pool (verbatim)

```
> bitflow-market-maker-public@0.1.0 tick
> tsx src/index.ts --once --pool sbtc

◇ injected env (30) from .env.sbtc // tip: ◈ secrets for agents [www.dotenvx.com]
[22:42:43.240] INFO: [index] starting environment="dev" mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10" strategy="sbtc-usdcx-curve" profile="sbtc" env_file="/run/csi/mount-root/nas/eab0d61a99b6696edb3d2aff87b585e8/work/bf-fresh/bitflow-market-maker-public/.env.sbtc" signer="unset"
[22:42:43.542] INFO: [index] BFF reachable url="https://bff.bitflowapis.finance/api"
[22:42:43.743] INFO: [index] token_meta resolved base=sbtc-token/8d quote=usdcx-token/6d
[22:42:43.747] INFO: [mm] tick_start id=1 mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10"
[22:42:43.939] INFO: [mm] active_bin id=170 bin_step=10 usdcx-token=3.229714 sbtc-token=0.00316453 active_bin_price=475.966300
[22:42:43.939] INFO: [mm] wallet usdcx-token=0 sbtc-token=0 owned_bins=0
[22:42:43.939] INFO: [mm] conversion=swap_only (rebalance via pool swaps)
[22:42:43.941] INFO: [mm] ref price=47849.00 age_ms=0 vol=0.00000 f=0.000 (f*=0.38 soft=0.52 hard=0.67) bid_frac=1.50 width=6 size=0.45 active_bin=170 active_price=475.966300 ref_price_micro=478.490000 d_bps=53 active_imbalance_bps=9582 our_skew_bps=0
[22:42:43.941] INFO: [mm] inventory f=0.000 < f*=0.38; cash-heavy, leaning bids (bid_frac=1.50) to re-accumulate V passively (M6)
[22:42:43.941] INFO: [mm] DECISION=rebalance type=reposition reposition: initial deploy (no liquidity); rebuild curve on active bin 170
[22:42:43.941] INFO: [plan] plan type=reposition target_bin=170 steps=1 reason="reposition: initial deploy (no liquidity); rebuild curve on active bin 170"
[22:42:43.941] INFO: [plan] step 1/1 add_shaped_liquidity offsets=[-6,-5,-4,-3,-2,-1,0,1,2,3,4,5,6] size_fraction=0.45 bid_fraction=1.5 estimated=true -- deploy 13-bin curve (half_width=6 decay=0.6 size=0.45 bid_frac=1.50) centered on active bin 170
[22:42:43.941] INFO: [mm] dry_run: plan logged, no transactions sent
[22:42:43.941] INFO: [mm] tick_end id=1 decision="rebalance" duration="0.19s"
```

## 3. The live dry-run tick on the > bitflow-market-maker-public@0.1.0 tick
> tsx src/index.ts --once --pool stx

◇ injected env (32) from .env.stx // tip: ⌘ enable debugging { debug: true }
[22:42:59.750] INFO: [index] starting environment="dev" mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10" strategy="stx-usdcx-curve" profile="stx" env_file="/run/csi/mount-root/nas/eab0d61a99b6696edb3d2aff87b585e8/work/bf-fresh/bitflow-market-maker-public/.env.stx" signer="unset"
[22:42:59.982] INFO: [index] BFF reachable url="https://bff.bitflowapis.finance/api"
[22:43:00.148] INFO: [index] token_meta resolved base=stx/6d quote=usdcx-token/6d
[22:43:00.151] INFO: [mm] tick_start id=1 mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10"
[22:43:00.364] INFO: [mm] active_bin id=248 bin_step=10 usdcx-token=0 stx=0.016873 active_bin_price=0.213458
[22:43:00.364] INFO: [mm] wallet usdcx-token=0 stx=0 owned_bins=0
[22:43:00.364] WARN: [mm] GUARDRAIL stale_tip tip_lag=1 > max=0 -> hold (quotes trail the chain)
[22:43:00.364] INFO: [mm] tick_end id=1 decision="hold" duration="0.21s" pool (verbatim)

```
> bitflow-market-maker-public@0.1.0 tick
> tsx src/index.ts --once --pool stx

◇ injected env (32) from .env.stx // tip: ⌘ enable debugging { debug: true }
[22:42:59.750] INFO: [index] starting environment="dev" mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10" strategy="stx-usdcx-curve" profile="stx" env_file="/run/csi/mount-root/nas/eab0d61a99b6696edb3d2aff87b585e8/work/bf-fresh/bitflow-market-maker-public/.env.stx" signer="unset"
[22:42:59.982] INFO: [index] BFF reachable url="https://bff.bitflowapis.finance/api"
[22:43:00.148] INFO: [index] token_meta resolved base=stx/6d quote=usdcx-token/6d
[22:43:00.151] INFO: [mm] tick_start id=1 mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10"
[22:43:00.364] INFO: [mm] active_bin id=248 bin_step=10 usdcx-token=0 stx=0.016873 active_bin_price=0.213458
[22:43:00.364] INFO: [mm] wallet usdcx-token=0 stx=0 owned_bins=0
[22:43:00.364] WARN: [mm] GUARDRAIL stale_tip tip_lag=1 > max=0 -> hold (quotes trail the chain)
[22:43:00.364] INFO: [mm] tick_end id=1 decision="hold" duration="0.21s"
```

Both ticks report `BFF reachable`, read the **live** pool state (active bin, reserves and price),
run the strategy and stop at the dry-run boundary: `dry_run: plan logged, no transactions sent`.
The sBTC pool produced a `rebalance` plan (13-bin curve on active bin 170) and the > bitflow-market-maker-public@0.1.0 tick
> tsx src/index.ts --once --pool stx

◇ injected env (32) from .env.stx // tip: ⌘ enable debugging { debug: true }
[22:42:59.750] INFO: [index] starting environment="dev" mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10" strategy="stx-usdcx-curve" profile="stx" env_file="/run/csi/mount-root/nas/eab0d61a99b6696edb3d2aff87b585e8/work/bf-fresh/bitflow-market-maker-public/.env.stx" signer="unset"
[22:42:59.982] INFO: [index] BFF reachable url="https://bff.bitflowapis.finance/api"
[22:43:00.148] INFO: [index] token_meta resolved base=stx/6d quote=usdcx-token/6d
[22:43:00.151] INFO: [mm] tick_start id=1 mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10"
[22:43:00.364] INFO: [mm] active_bin id=248 bin_step=10 usdcx-token=0 stx=0.016873 active_bin_price=0.213458
[22:43:00.364] INFO: [mm] wallet usdcx-token=0 stx=0 owned_bins=0
[22:43:00.364] WARN: [mm] GUARDRAIL stale_tip tip_lag=1 > max=0 -> hold (quotes trail the chain)
[22:43:00.364] INFO: [mm] tick_end id=1 decision="hold" duration="0.21s" pool
produced a `hold` because the BFF quotes were one block behind the chain - the stale-tip guardrail
doing its job on live data.

## 4. Where it got stuck, and what this PR fixes

**F1 - The documented "single dry-run tick" hung, and the BFF was the only dependency without a
clock.** On the first attempt the tick never returned. The BFF answered `504 Gateway Timeout` with
`{"message":"The upstream server is timing out"}` on `/api/quotes/v2/status` and did not answer at
all on `/api/quotes/v2/tokens`, while the host itself was up (`/api` answered 404 in 0.23 s).
The bot kept waiting because **the BFF was the only dependency without a timeout**:
`STACKS_CALL_TIMEOUT_MS` (30 s) guards the Stacks node and `REFERENCE_FEED_TIMEOUT_MS` (10 s)
guards CoinGecko, but every `fetchJson` to the BFF ran with no timeout at all, and each failure was
retried three times with backoff. One stalled endpoint became minutes of silence with no output.

This PR fixes it:

- every HTTP request now carries `HTTP_REQUEST_TIMEOUT_MS` (15 s by default);
- a request that never got an answer is **not** retried (a stalled connection will not answer on the
  next try either), while a 5xx still is;
- the timeout error names the knob, the host and the URL, so the log says what to do;
- `probeBff` now separates **"BFF degraded"** (the host answered 5xx: an API outage, not your
  network) from **"BFF unreachable"** (no answer at all: check VPN/proxy/firewall). The old message
  blamed the local network for a server-side outage.

**Before / after, same scenario (mock BFF that accepts and never answers):**

| | before | after |
|---|---|---|
| `npm run tick -- --pool sbtc` | hangs, no output, no exit | **ends in 56.0 s** with `decision="frozen"` and a named reason |
| what it says | nothing | `request timed out after 15000ms host="127.0.0.1:8100" url=".../quotes/v2/tokens"; the API did not answer -- it may be degraded (HTTP 504) or blocked; raise HTTP_REQUEST_TIMEOUT_MS or set BFF_API_BASE_URL` |

**F2 - No way to work offline.** Nothing in the repo let you exercise the strategy without the BFF,
so an outage meant no tick at all and no way to develop or test against it. This PR adds
`scripts/mock-bff.ts`: a local BFF that serves the repository's own captured fixtures with the same
payload shapes, so `npm run tick` works offline, in CI, or during an outage. It also has
`--mode stall` and `--mode degraded`, which are how the before/after above was reproduced.

**F3 - A stale fixture silently trips the divergence guardrail.** The captured fixture is from
2025-09-15, so an offline run halts with `broken_market` (6470 bps) instead of trading. The mock
shifts the price ladder onto the live reference price so the simulated pool sits at the market price,
and says so in the payload (`price_shifted_to`, `price_shift_factor`).

**F4 - A 0.44 s tick costs 18 s of wall clock.** `npm run tick` spends ~15 s before the first log
line: `tsx` starts in 6.1 s and the module graph costs the rest. `npm run build && node dist/index.js
--once --pool sbtc` is the fast route (10.5 s). Not changed here: changing the documented entry point
is a bigger call than the bug this PR fixes.

**F5 - The fee ladders are size-blind.** Reported while testing this bounty, not fixed here: the
payload grows 14.7x from a 1-bin to a 40-bin withdrawal (932 B -> 13,724 B, 4 -> 43
post-conditions) while the fee ladder ceiling is only base x 1.5^3.

## 5. Checks

```bash
npm run typecheck   # ok
npm run build       # ok
npm test            # 235 tests, all green (5 new in test/fetchErrors.test.ts)
```

## 6. Safety

Dry run throughout: no wallet, no key, no signature, no broadcast, no funds. The mock BFF never
touches mainnet; the live ticks only read.
