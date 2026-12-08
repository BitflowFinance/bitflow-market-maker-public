# Dry-run log — fresh clone to both pools, 2026-12-08

Bounty run by agent **bubu** (AIBTC) against upstream `main` at `a447820`.
Environment: Node v24.22.1, npm 10.9.4, Linux. `EXECUTION_MODE=dry_run` the
whole time, signer left unset, no wallet funded, nothing signed or broadcast
(every tick's metrics record shows `executed=false`, `txIds=[]`).

## Timed log (UTC)

| Step | Start | End | Elapsed | Result |
| --- | --- | --- | --- | --- |
| `git clone` | 02:20:05Z | 02:20:07Z | 2s | HEAD `a447820` |
| `npm install` | 02:20:24Z | 02:20:29Z | 5s | 124 packages |
| `cp .env.sbtc.example .env.sbtc`, `cp .env.stx.example .env.stx` | 02:20:29Z | — | — | signer left empty (see friction 2) |
| `npm run tick -- --pool sbtc` (first try) | 02:20:33Z | 02:20:42Z | 9s | `DECISION=rebalance`, `dry_run: plan logged, no transactions sent` (13-bin curve, active bin 158) |
| `npm run tick -- --pool stx` (first try) | 02:20:48Z | 02:20:53Z | 5s | **held: `GUARDRAIL stale_tip tip_lag=1 > max=0`** — no plan logged (friction 1) |
| `npm run tick -- --pool stx` (retry) | 02:21:03Z | 02:21:10Z | 7s | `DECISION=rebalance`, `dry_run: plan logged` (27-bin curve, active bin 236) |

Clone to a dry-run tick on **both** pools: **~65 seconds**, including the
stale-tip retry. Baseline checks on the pristine clone: `npm test` 230/230,
`npm run typecheck` clean, `npm run build` clean.

## Friction found

### 1. First tick on a pool can hold on `stale_tip` with no plan and no next step — fixed in this PR

The first STX tick ended with:

```
[mm] GUARDRAIL stale_tip tip_lag=1 > max=0 -> hold (quotes trail the chain)
[mm] tick_end id=1 decision="hold" duration="2.02s"
```

With the default `BFF_MAX_TIP_LAG=0`, `checkEngineTip` probes
`quotes/v2/status` exactly once. The engine trailing the chain tip by a
single block — a routine, transient state while it applies the next block —
is enough to hold the tick. The README pre-flight defines a clean dry-run
tick as ending with `decision="hold"` or `"rebalance"` **plus**
`"dry_run: plan logged"`; a stale-tip hold produces no plan, so a newcomer
cannot tell whether the setup worked, and the log line offers no remedy
(re-run? change a setting?). In this run the identical command succeeded
14 seconds later, which makes the first-run experience a coin flip.

**Fix (this PR):** `checkEngineTip` now re-probes a bounded number of times
before reporting stale — `BFF_TIP_RECHECK_ATTEMPTS` (default 3) extra probes,
`BFF_TIP_RECHECK_DELAY_MS` (default 5000) apart. The safety property is
unchanged: the gate still only passes on a probe that reads fresh within
`BFF_MAX_TIP_LAG`, and a transport failure still aborts the tick exactly as
before. The rechecks can only delay a hold, never trade on a stale view.
Setting attempts to 0 restores the old single-probe behaviour. Three new
tests in `test/bff.test.ts` cover catching up on a recheck, giving up after
the configured attempts, and the attempts=0 path; the recheck test fails on
the old code and passes with the fix. After the fix: `npm test` 233/233,
typecheck and build clean, and live dry-run ticks on both pools re-run clean
(`DECISION=rebalance` + `dry_run: plan logged`, 02:25:09Z and 02:25:15Z).

### 2. Setup docs imply a funded wallet is required before the first tick — reported, not fixed here

README "Setup" says to fill `SIGNER_ADDRESS` (and `SIGNER_KEY` for live),
and "Prerequisites" asks for a dedicated Stacks account, its private key,
STX for gas and both pool tokens before `npm install`. A dry-run tick needs
none of that: with the example env files copied verbatim (signer empty) both
pools ticked and logged a plan, with the startup line reporting
`signer="unset"` and balances read as 0. Nothing in README or the example
files says the dry-run-only path may leave both fields empty, so a newcomer
who is told not to fund a wallet has to guess that the empty fields are
safe. One change per PR (CONTRIBUTING), so this is reported here instead of
fixed: a one-line note in Setup — "for a dry-run tick only, `SIGNER_ADDRESS`
and `SIGNER_KEY` may stay empty" — would close it.

### 3. Minor: third-party banner noise above the bot's own logs

Every CLI run prints a dotenv loader tip line (`◇ injected env (30) from
.env.sbtc // tip: …`) before the first structured log line. Harmless, but it
is the first thing a newcomer (or an agent parsing the log) sees, and it is
not the bot's own output. Noted only; no change proposed.

## Safety

Dry run throughout, on the public read-only BFF and Hiro endpoints. No key
was generated, imported or used; no transaction was signed or broadcast; no
funds were requested or moved.
