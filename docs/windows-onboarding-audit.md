# Windows onboarding: dry runs and demo launch

AI-assisted, 2 December 2026. Base: `a447820d9a484768650f65116fc4d59f0912b7a5`. Proposed contribution is MIT-licensed. No funds, live mode or real signatures were used.

## Observed setup

The fresh clone started at 07:02:22 UTC. Configured `--pool sbtc` and `--pool stx` runs finished by 07:03:48 UTC: **1 minute 26 seconds**. Both reached `decision="rebalance"` and `dry_run: plan logged, no transactions sent`. `EXECUTION_MODE=dry_run` was explicit and `SIGNER_KEY` was blank. The test address was an empty earning address. These were read-only live-data dry runs, not actual liquidity deployments.

Dependency installation used an already warm package cache and an npm-lock-derived local pnpm lock. This is not a cold-install timing claim. The curated agent runtime initially lacked npm, so setup used its bundled pnpm; an isolated official npm 11.6.2 copy was later added for the actual `npm run ui:demo` check. None of those local tooling files are part of this change.

The first two commands in the log explicitly selected a nonexistent env file, so they skipped the supplied pool examples and returned `no_data`. That was **my harness mistake**, not a repository defect. The corrected runs copied the supplied public example files and selected those configurations. The chronological evidence preserves both attempts.

## Repository friction and fix

The original `ui:demo` script starts with `CONSOLE_BRIDGE_DEMO=1`, which Windows cmd treats as an executable name. It exits 1 before starting the app. Separately, `main.ts` directly spawns `npm`; Windows cannot execute the npm.cmd shim this way without a shell.

The patch uses a portable `--demo` flag (retaining support for the existing environment flag) and launches npm's JavaScript entry through `process.execPath`. Arguments stay separate, including paths containing spaces; no shell is introduced. A normal Windows Node installation is supported through its adjacent npm entry, and a missing CLI gets a useful error. POSIX command fallback remains available. Child windows stay hidden.

## Checks

Four launcher tests pass, including an actual child-process check with spaces and a literal ampersand argument. Root typecheck and build pass. On Windows, the patched **actual** `npm run ui:demo` served both the API and page with HTTP 200 and exposed both fake preview bots (`preview-sbtc`, `preview-stx`). The log confirmed fake Bridge demo mode. The test process tree was stopped afterward.

The complete Windows suite reproduces the two existing POSIX permission assertions in `console.test.ts`; the new launcher tests pass. Linux CI is required before claiming the complete bounty checks pass. The chronological setup log and before/after demo output are included below; machine paths, hostnames and the empty address are redacted. No chat transcripts, private keys or private account files are included.

## Reproduction evidence

Paths, hostname and the empty earning address are redacted; trailing whitespace is removed. Outcomes and times are unchanged.

### timed-log.json

```json
{
  "startedAt": "2026-12-02T07:02:22.448Z",
  "clock": "Actual UTC wall clock, no simulated setup timing",
  "steps": [
    {
      "label": "clone",
      "startedAt": "2026-12-02T07:02:22.449Z",
      "elapsedMs": 509,
      "exit": 0
    },
    {
      "label": "locked-dependency-install",
      "startedAt": "2026-12-02T07:02:22.961Z",
      "elapsedMs": 1047,
      "exit": 0
    },
    {
      "label": "tick-sbtc",
      "startedAt": "2026-12-02T07:02:24.009Z",
      "elapsedMs": 1171,
      "exit": 0
    },
    {
      "label": "tick-stx",
      "startedAt": "2026-12-02T07:02:25.180Z",
      "elapsedMs": 820,
      "exit": 0
    },
    {
      "label": "configured-tick-sbtc",
      "startedAt": "2026-12-02T07:03:45.189Z",
      "elapsedMs": 1576,
      "exit": 0,
      "decision": "rebalance"
    },
    {
      "label": "configured-tick-stx",
      "startedAt": "2026-12-02T07:03:46.766Z",
      "elapsedMs": 1559,
      "exit": 0,
      "decision": "rebalance"
    }
  ],
  "executionMode": "dry_run",
  "fundsDeposited": 0,
  "signingKeyConfigured": false,
  "finishedAt": "2026-12-02T07:03:48.325Z",
  "elapsedMinutes": 1.4312833333333332,
  "notes": [
    {
      "at": "2026-12-02T07:03:45.187Z",
      "text": "The initial harness explicitly selected a nonexistent env file and therefore bypassed the supplied pool examples. Both initial commands exited without a configured pool; those are not qualifying dry-run ticks. Corrected the harness to use copied public examples. This was a harness mistake, not a repository defect."
    }
  ]
}
```

### configured-tick-sbtc.txt

```text
UTC: 2026-12-02T07:03:45.189Z
Exit: 0
◇ injected env (27) from .env.sbtc // tip: ⌘ override existing { override: true }
[07:03:45.690] [32mINFO[39m: [36m[index] starting environment="dev" mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10" strategy="sbtc-usdcx-curve" profile="sbtc" env_file="<checkout>\.env.sbtc" signer="<empty-earning-address>"[39m
[07:03:45.845] [32mINFO[39m: [36m[index] BFF reachable url="https://bff.bitflowapis.finance/api"[39m
[07:03:46.033] [32mINFO[39m: [36m[index] token_meta resolved base=sbtc-token/8d quote=usdcx-token/6d[39m
[07:03:46.033] [32mINFO[39m: [36m[mm] tick_start id=1 mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10"[39m
[07:03:46.646] [32mINFO[39m: [36m[mm] active_bin id=401 bin_step=10 usdcx-token=2187.371172 sbtc-token=0.02110197 active_bin_price=599.581327[39m
[07:03:46.646] [32mINFO[39m: [36m[mm] wallet usdcx-token=0 sbtc-token=0 owned_bins=0[39m
[07:03:46.646] [32mINFO[39m: [36m[mm] conversion=swap_only (rebalance via pool swaps)[39m
[07:03:46.646] [32mINFO[39m: [36m[mm] ref price=59816.00 age_ms=0 vol=0.00000 f=0.000 (f*=0.38 soft=0.52 hard=0.67) bid_frac=1.50 width=6 size=0.45 active_bin=401 active_price=599.581327 ref_price_micro=598.160000 d_bps=24 active_imbalance_bps=2682 our_skew_bps=0[39m
[07:03:46.646] [32mINFO[39m: [36m[mm] inventory f=0.000 < f*=0.38; cash-heavy, leaning bids (bid_frac=1.50) to re-accumulate V passively (M6)[39m
[07:03:46.646] [32mINFO[39m: [36m[mm] DECISION=rebalance type=reposition reposition: initial deploy (no liquidity); rebuild curve on active bin 401[39m
[07:03:46.646] [32mINFO[39m: [36m[plan] plan type=reposition target_bin=401 steps=1 reason="reposition: initial deploy (no liquidity); rebuild curve on active bin 401"[39m
[07:03:46.646] [32mINFO[39m: [36m[plan] step 1/1 add_shaped_liquidity offsets=[-6,-5,-4,-3,-2,-1,0,1,2,3,4,5,6] size_fraction=0.45 bid_fraction=1.5 estimated=true -- deploy 13-bin curve (half_width=6 decay=0.6 size=0.45 bid_frac=1.50) centered on active bin 401[39m
[07:03:46.646] [32mINFO[39m: [36m[mm] dry_run: plan logged, no transactions sent[39m
[07:03:46.646] [32mINFO[39m: [36m[mm] tick_end id=1 decision="rebalance" duration="0.61s"[39m
```

### configured-tick-stx.txt

```text
UTC: 2026-12-02T07:03:46.766Z
Exit: 0
◇ injected env (29) from .env.stx // tip: ⌘ override existing { override: true }
[07:03:47.271] [32mINFO[39m: [36m[index] starting environment="dev" mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10" strategy="stx-usdcx-curve" profile="stx" env_file="<checkout>\.env.stx" signer="<empty-earning-address>"[39m
[07:03:47.416] [32mINFO[39m: [36m[index] BFF reachable url="https://bff.bitflowapis.finance/api"[39m
[07:03:47.595] [32mINFO[39m: [36m[index] token_meta resolved base=stx/6d quote=usdcx-token/6d[39m
[07:03:47.595] [32mINFO[39m: [36m[mm] tick_start id=1 mode="dry_run" pool="SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-stx-usdcx-v-1-bps-10"[39m
[07:03:48.093] [32mINFO[39m: [36m[mm] active_bin id=469 bin_step=10 usdcx-token=1267.747267 stx=15016.946738 active_bin_price=0.266222[39m
[07:03:48.093] [32mINFO[39m: [36m[mm] wallet usdcx-token=0 stx=0 owned_bins=0[39m
[07:03:48.093] [32mINFO[39m: [36m[mm] conversion=swap_only (rebalance via pool swaps)[39m
[07:03:48.094] [32mINFO[39m: [36m[mm] ref price=0.27 age_ms=0 vol=0.00000 f=0.000 (f*=0.38 soft=0.52 hard=0.67) bid_frac=1.50 width=13 size=0.35 active_bin=469 active_price=0.266222 ref_price_micro=0.266865 d_bps=24 active_imbalance_bps=5194 our_skew_bps=0[39m
[07:03:48.094] [32mINFO[39m: [36m[mm] inventory f=0.000 < f*=0.38; cash-heavy, leaning bids (bid_frac=1.50) to re-accumulate V passively (M6)[39m
[07:03:48.094] [32mINFO[39m: [36m[mm] DECISION=rebalance type=reposition reposition: initial deploy (no liquidity); rebuild curve on active bin 469[39m
[07:03:48.094] [32mINFO[39m: [36m[plan] plan type=reposition target_bin=469 steps=1 reason="reposition: initial deploy (no liquidity); rebuild curve on active bin 469"[39m
[07:03:48.094] [32mINFO[39m: [36m[plan] step 1/1 add_shaped_liquidity offsets=[-13,-12,-11,-10,-9,-8,-7,-6,-5,-4,-3,-2,-1,0,1,2,3,4,5,6,7,8,9,10,11,12,13] size_fraction=0.35 bid_fraction=1.5 estimated=true -- deploy 27-bin curve (half_width=13 decay=0.6 size=0.35 bid_frac=1.50) centered on active bin 469[39m
[07:03:48.094] [32mINFO[39m: [36m[mm] dry_run: plan logged, no transactions sent[39m
[07:03:48.094] [32mINFO[39m: [36m[mm] tick_end id=1 decision="rebalance" duration="0.5s"[39m
```

### windows-demo-before.txt

```text
Original script under Windows cmd
Exit 1
'CONSOLE_BRIDGE_DEMO' is not recognized as an internal or external command,
operable program or batch file.
```

### windows-demo-after.txt

```text

> bitflow-market-maker-public@0.1.0 ui:demo
> tsx src/console/main.ts --demo


added 89 packages in 13s

Bitflow Market Maker is running: http://127.0.0.1:5891
Only this computer can open it. Bots started from the page stop when this process stops.
Bridge demo mode: balances and transfers on the Bridge page are made up. Do not send real BTC.


> bitflow-mm-ui@0.1.0 dev
> vite --port 5891 --strictPort --host 127.0.0.1


  VITE v6.4.5  ready in 424 ms

  ➜  Local:   http://127.0.0.1:5891/
```

### demo-quality-check.json

```json
{
  "observedAt": "2026-12-02T07:06:59.330Z",
  "originalWindowsCommandExit": 1,
  "patchedApiStatus": 200,
  "patchedPageStatus": 200,
  "previewIds": [
    "preview-sbtc",
    "preview-stx"
  ],
  "htmlServed": true,
  "fakeBridgeModeConfirmed": true,
  "realSigningKeyConfigured": false,
  "fundsDeposited": 0,
  "ownProcessId": 19732
}
```
