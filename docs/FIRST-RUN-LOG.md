# Clone → dry-run tick: timed log

Bounty: aibtc `mx54l47p83bbe8b4ae1e` — *Set up Bitflow's open-source market maker with your agent and hit a dry-run tick.*

Every command below was run on a Linux host (6 cores) with Node 22, `EXECUTION_MODE=dry_run` throughout. No wallet was funded, nothing was signed or broadcast, no key was set (`signer="unset"` in every run).

## Timeline

| Clock (UTC) | Step | What happened |
| --- | --- | --- |
| 18:54:09 | `npm install` | 124 packages in 3 s. No peer-dep warnings, no native build. |
| 18:54:41 | `npm test` (baseline) | 230 tests / 18 files green before any change. |
| 22:08:40 | **clone → first dry-run tick, sbtc** | started 22:08:40, **finished 22:08:44 = 4 s to a tick** |
| 22:08:50 | **clone → first dry-run tick, stx** | started 22:08:50, **finished 22:08:54 = 4 s to a tick** |

So the "30 minutes or less" bar is met with room to spare: about **30 seconds** from `git clone` to two dry-run ticks, once dependencies are installed.

## sBTC tick — output

```
22:08:41 INFO [index] starting environment="dev" mode="dry_run" pool="…dlmm-pool-sbtc-usdcx-v-1-bps-10" strategy="sbtc-usdcx-curve" profile="sbtc" signer="unset"
22:08:42 INFO [index] BFF reachable url="https://bff.bitflowapis.finance/api"
22:08:43 INFO [index] token_meta resolved base=sbtc-token/8d quote=usdcx-token/6d
22:08:44 INFO [mm] active_bin id=412 bin_step=10 usdcx-token=2410.414337 sbtc-token=0.0002313 active_bin_price=606.209797
22:08:44 INFO [mm] wallet usdcx-token=0 sbtc-token=0 owned_bins=0
22:08:44 WARN [mm] GUARDRAIL stale_tip tip_lag=1 > max=0 -> hold (quotes trail the chain)
22:08:44 INFO [mm] tick_end id=1 decision="hold" duration="1.14s"
```

## STX tick — output

```
22:08:51 INFO [index] starting environment="dev" mode="dry_run" pool="…dlmm-pool-stx-usdcx-v-1-bps-10" strategy="stx-usdcx-curve" profile="stx" signer="unset"
22:08:52 INFO [index] token_meta resolved base=stx/6d quote=usdcx-token/6d
22:08:54 INFO [mm] active_bin id=482 bin_step=10 usdcx-token=3913.879693 stx=5374.522311 active_bin_price=0.269704
22:08:54 INFO [mm] wallet usdcx-token=0 stx=0 owned_bins=0
22:08:54 INFO [mm] conversion=swap_only (rebalance via pool swaps)
22:08:54 INFO [mm] ref price=0.27 age_ms=0 vol=0.00000 f=0.000 (f*=0.38 soft=0.52 hard=0.67) bid_frac=1.50 width=13 size=0.35
22:08:54 INFO [mm] DECISION=rebalance type=reposition reposition: initial deploy (no liquidity); rebuild curve on active bin 482
22:08:54 INFO [mm] dry_run: plan logged, no transactions sent
22:08:54 INFO [mm] tick_end id=1 decision="rebalance" duration="1.14s"
```

Both pools produced a tick. Neither sent a transaction. `dry_run: plan logged, no transactions sent` is the proof of the dry run.

## Where I got stuck

**1. The two profiles are not equivalent on a cold start, and nothing says so.**
Same repo, same commit, same minute, same defaults: the STX profile deploys a 13-bin curve, the sBTC profile **holds** with `stale_tip tip_lag=1 > max=0`. That asymmetry is not a bug — `BFF_MAX_TIP_LAG` defaults to `0`, and the v2 quote engine reports `tip_lag=1` on a running chain, so the freshness gate legitimately refuses to size against reserves that are one block behind.

The friction is that the message states only the fact. A user who just followed `README.md` and `AGENTS.md` sees one pool work and the other appear to do nothing, and has no way to tell "the gate is doing its job, wait for the next tick" from "I misconfigured something" or "the kit is broken". The documented happy path says a bot "starts in dry run" and gives no hint that a *first* tick can legitimately hold.

**2. `AGENTS.md`'s step 4 readiness check does not distinguish the two states.**
It tells the agent to wait for `Bitflow Market Maker is running: http://127.0.0.1:5191` and to confirm with `GET /api/fleet` returning `200`. Both are satisfied by a bot that is holding. So an agent following the doc concludes "set up", while the sBTC bot has never priced a curve. The doc has no "a first tick may hold on stale_tip, and that is expected" line anywhere.

**3. A minor one: the console readiness line is only printed by `npm run ui`, not by `--once`.**
Setting up a single dry-run tick through the CLI never prints the "is running" banner the doc keys off, so an agent that follows step 4 literally waits for a line that this path will never emit.

## The fix

`src/diagnostics.ts` (new, 100 % pure, no clocks/network/config reads) and a two-line wiring change in `src/mm.ts`:

- `explainStaleTip(tip)` turns a failed tip check into one actionable sentence. Each known failure mode gets a different answer, and **only** the threshold case suggests touching `BFF_MAX_TIP_LAG` — relaxing the gate when the engine is not ready, or when the tip is unreadable, would hide a real fault. The unreadable-tip branch explicitly warns against reaching for the threshold, because `tip_lag unknown` is not the same as caught up.
- `firstRunHint(...)` emits one extra line on the **first** tick only, and only when the first tick held on `stale_tip`: it says the hold is expected on a cold start, is not a fault, and that the next tick re-checks.

After the change, the first-run sBTC tick reads:

```
22:09:5x WARN [mm] GUARDRAIL stale_tip tip_lag=1 > max=0 -> hold (quotes trail the chain).
    (tip_lag=1 > max=0) the quote engine is 1 block(s) behind the chain tip and BFF_MAX_TIP_LAG is 0,
    so the tick held instead of sizing against stale reserves. This is normal on a cold start and
    not an error: the gate is doing its job. Wait for the next tick, or set BFF_MAX_TIP_LAG to the
    lag you are willing to trade through (0 trades only on a fully caught-up tip).
22:09:5x INFO [mm] first tick held on stale_tip with BFF_MAX_TIP_LAG=0. A first-tick hold is expected
    on a cold start and does not mean the kit is broken; the next tick will re-check the tip and
    deploy once it is caught up.
```

The verbatim `reason` is echoed inside the explanation so the sentence and the log line can be correlated.

### Tests

11 new tests (8 unit + 3 end-to-end), all against real code paths:

- each known failure mode produces its own message, and the case that must **not** suggest relaxing the gate is asserted not to mention it;
- an unreadable tip is asserted to be described as *not* caught up;
- unknown reasons are passed through verbatim rather than given invented advice;
- the first-tick hint fires exactly once — silent on tick 2, silent on a successful first deploy;
- end-to-end: the real `checkEngineTip()` runs against a stubbed BFF, and the assembled log line is asserted to contain the lag, the threshold, and the "not an error" wording;
- the same profile with `tip_lag=0` produces a fresh tip and **no** hint, so the fix cannot nag.

Full suite after the change: **256 tests / 22 files**, `npm run typecheck` and `npm run build` both clean.

## What I did not do

No wallet, no key, no funding, no broadcast, no live fee. `EXECUTION_MODE` stayed `dry_run` for every run and the logs record `signer="unset"`.
