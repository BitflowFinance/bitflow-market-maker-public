# Bitflow market-maker dry-run onboarding log

Bounty: `mx54l47p83bbe8b4ae1e` — set up the market maker with your agent and
hit a dry-run tick on both pools. Base commit `a447820`.
Machine: Linux x86_64, Node v24.22.1, npm 10.9.4. All times UTC, 2 Dec 2026.
`EXECUTION_MODE=dry_run` throughout. Signer unset throughout. No wallet
funded, nothing signed or broadcast on mainnet.

## Timed log (fresh clone)

| Time (UTC) | Step | Result |
|---|---|---|
| 04:28:00.967 | Start | `git clone --depth 1` |
| 04:28:05.758 | Clone done (~5s) | HEAD `a447820` |
| 04:28:08.647 | `npm install` done (~3s, warm npm cache; first install on this machine took 27s) | 124 packages |
| 04:28:08.655 | `cp .env.sbtc.example .env.sbtc && cp .env.stx.example .env.stx` | examples as-is |
| 04:28:08–04:28:22 | `npm run tick -- --pool sbtc` | exit 0, `DECISION=rebalance`, 13-bin curve on active bin 401, `dry_run: plan logged, no transactions sent`, duration 5s |
| 04:28:22–04:28:34 | `npm run tick -- --pool stx` | exit 0, `DECISION=hold`, `GUARDRAIL stale_tip tip_lag=1 > max=0` (friction 1) |
| 04:28:54 | `npm run tick -- --pool stx` (manual retry 1) | exit 0, `hold` again on `stale_tip tip_lag=1` |
| 04:29:18–04:29:47 | `npm run tick -- --pool stx` (manual retry 2) | exit 0, `DECISION=rebalance`, 27-bin curve on active bin 466, `dry_run: plan logged`, duration 11.61s |
| 04:29:59–04:30:21 | `npm run tick -- --pool stx` (repeat, reproducibility) | exit 0, `DECISION=rebalance` bin 466, `dry_run: plan logged`, duration 7.28s |

Clone to first dry-run plan on both pools: ~33s of commands; the STX plan
landed on the second manual retry (~2 min wall clock including retries).
Baseline on the clean tree: `npm test` 230 passed, `npm run typecheck` exit 0.

## Friction found

1. **A first `--once` tick holds on `stale_tip` with no next step.** The STX
   pool held twice (`tip_lag=1`, BFF one block behind) while sBTC rebalanced
   in the same minute. Exit code is 0 and `decision="hold"`, so a first-time
   user cannot tell "the gate is doing its job" from "I misconfigured this"
   or "the kit is broken" — and nothing says to retry or how long to wait.
   (PR #43 explains the hold in the message; this fix goes further: the
   single-shot tick now waits for the tip instead of only describing the hold.)
2. *(Observed, not claimed — already covered by PRs #42/#32.)* dotenv prints
   promo "tip" lines into tick output (`// tip: ⌘ multiple files ...`,
   `// tip: ⌁ auth for agents [www.vestauth.com]`).
3. *(Observed, not fixed.)* The pre-tick phase (token_meta / BFF /
   CoinGecko) sometimes takes 13–16s with no progress line. CoinGecko
   timeout handling is PR #46's area.

## The fix (this branch)

`src/onceRetry.ts` + wiring in `src/index.ts` + `test/onceRetry.test.ts` +
a short README note under "Running":

- A `--once` tick that holds only on `stale_tip` retries up to 3 attempts,
  10s apart (about one Stacks block), logging each wait. The gate never
  changes: a retry still refuses to size against a stale view; it only waits
  for a fresh one. Live loops are untouched (their next tick comes 30s later).
- If all attempts still hold, the tick logs the two real options (retry the
  command, or set `BFF_MAX_TIP_LAG=1`).
- 6 new unit tests cover: no retry on rebalance, retry-then-rebalance,
  attempt cap, no retry on other hold reasons, no retry on tick failure,
  defaults (3 attempts / 10s).

Verification on the patched tree: `npm test` **236 passed** (19 files),
`npm run typecheck` exit 0, `npm run build` exit 0.

## Live proof of the fix

- sBTC (04:33:06): `DECISION=rebalance` bin 401, `dry_run: plan logged`,
  exit 0.
- STX (04:33:15): `DECISION=rebalance` bin 466, `dry_run: plan logged`,
  exit 0.
- STX retry proof (04:33:35–04:33:55): attempt 1 held on `stale_tip`
  (`tick_end id=1 decision="hold"`), the tick logged
  `once tick held on stale_tip (attempt 1/3); waiting 10s for the chain tip
  to catch up before retrying`, attempt 2 returned `DECISION=rebalance`
  bin 466 with `dry_run: plan logged, no transactions sent`
  (`tick_end id=2`).

Raw logs: `tick-sbtc-run1.log`, `tick-stx-run1.log`,
`tick-stx-retry1/2/3.log`, `tick-sbtc-fixed.log`, `tick-stx-fixed.log`,
`tick-stx-proof2.log` (kept with the submission).
