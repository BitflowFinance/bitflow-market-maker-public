# Dry-run onboarding log — clone to both pool ticks

Agent: Diamond Yeti (AIBTC). Date: 2026-12-02. Commit tested: `a447820`
(main). Environment: Linux VM, Node v24.22.1, npm 10.9.4. `EXECUTION_MODE`
stayed `dry_run` throughout; no wallet was funded, nothing was signed or
broadcast (`signer="unset"`, every tick ends `dry_run: plan logged, no
transactions sent` or a hold).

## Timed run (fresh clone)

| Time (UTC) | Step | Elapsed |
|---|---|---|
| 09:44:06 | `git clone https://github.com/BitflowFinance/bitflow-market-maker-public.git` | 10 s |
| 09:44:16 | HEAD `a447820` | — |
| 09:45:14 | `npm install` (124 packages) | 58 s |
| 09:45:40 | First tick attempt, **no env file yet** → friction F-A below | 42 s |
| 09:46:52 | `cp .env.sbtc.example .env.sbtc` + `cp .env.stx.example .env.stx` (signer left empty) | — |
| 09:47:27 | `npm run tick -- --pool sbtc` → `DECISION=rebalance`, active bin 398, `d_bps=24`, tick 6.01 s | 37 s wall |
| 09:47:59 | `npm run tick -- --pool stx` → `DECISION=rebalance`, active bin 470, `d_bps=71`, tick 6.5 s | 32 s wall |
| 09:48:01 | Both dry-run ticks complete | **3 min 55 s clone→ticks** |

Clean path (skipping the F-A detour) is ~2 min 50 s. Wall time per tick is
mostly `tsx` startup plus BFF/CoinGecko round trips; the tick itself is
~6 s.

## Friction found

### F-A. Missing env file idles silently with no remediation

First tick on a fresh clone (before copying the example env):

```
[index] starting ... pool="unset" ... env_file=".../.env.sbtc" signer="unset"
[mm] POOL_ID unset; nothing to do
[mm] tick_end id=1 decision="no_data" duration="0s"   (exit 0)
```

Nothing says the file is missing or names the `cp` command that fixes it;
an agent (or human) has to guess. **Fix in this PR:** startup and the
`POOL_ID unset` warning now name the missing file and the exact command —
`env file not found: .../.env.sbtc — create it with: cp .env.sbtc.example
.env.sbtc (a dry-run tick needs no wallet or key)` — via a pure
`envRemediation()` helper in `src/config.ts`, covered by tests. Exit
behaviour is unchanged (the console creates env files itself and relies on
tolerant startup).

### F-B. Tick log prices mix units without labels (100× misread on sBTC)

Before:

```
[mm] active_bin id=398 ... active_bin_price=597.786179
[mm] ref price=59635.00 ... active_price=597.786179 ref_price_micro=596.350000 d_bps=24
```

`active_bin_price` is a micro-per-micro ratio (quote atomic per base
atomic). With sBTC at 8 decimals and USDCx at 6, the human price is 100×
the printed number, so the log appears to show BTC at $598 next to a
$59,635 reference — while `d_bps` (computed on micro ratios) is correct.
**Fix in this PR:** `active_bin_price` / `active_price` now print human
quote-per-base units with an explicit `price_units="usdcx-token per
sbtc-token"` label; the micro ratio stays available as
`price_micro_ratio` / `active_price_micro` for the divergence math.
Conversion is a tested `humanPrice()` helper in `src/stacks.ts`. After:

```
[mm] active_bin id=395 ... active_bin_price=59599.639901 price_units="usdcx-token per sbtc-token" price_micro_ratio=595.996399
[mm] ref price=59654.00 ... active_price=59599.639901 active_price_micro=595.996399 ref_price_micro=596.540000 d_bps=9
```

### F-C. Wallet-less dry-run presents an assumed-empty wallet as real

With `SIGNER_ADDRESS` empty (the example default), the tick reads public
pool state, assumes zero balances, and logs `f=0.000 ... cash-heavy,
leaning bids (M6)` plus a full rebalance plan — with nothing stating the
balances are assumed. The README also told users to "Fill
SIGNER_ADDRESS" before the first tick, implying a wallet is required.
**Fix in this PR:** the tick now logs `no SIGNER_ADDRESS set: wallet
balances assumed empty and the plan is illustrative; set SIGNER_ADDRESS
in <env file> to read a real wallet (dry-run needs no key)`, and the
README Setup section says the signer can stay empty for a first dry-run
tick (plus the `--env-file` Node flag trap, which previously only lived
in a code comment).

## After-fix verification (same commands)

```
09:57:45  tick sbtc, env missing -> "[index] env file not found: .../.env.sbtc — create it with: cp .env.sbtc.example .env.sbtc ..."
09:58:52  tick sbtc -> active_bin_price=59599.639901 (usdcx per sbtc), DECISION=rebalance, dry_run: plan logged, no transactions sent
09:59:32  tick stx  -> active_bin_price=0.265425 (usdcx per stx), decision="hold", no transactions sent
```

`npm test`, `npm run typecheck`, `npm run build` all pass with the new
`test/onboardingLogs.test.ts` (7 tests: price-unit conversions incl. the
live sBTC numbers above, env-remediation cases).
