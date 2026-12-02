# Dry-run walkthrough and offline metrics profile selection

AI-assisted run on 2026-12-02 against upstream
`a447820d9a484768650f65116fc4d59f0912b7a5`.

Both profiles reached a dry-run tick without a funded wallet, signer address,
or signing key. No transaction was signed or broadcast. The change is limited
to choosing the local metrics file in the offline helpers; it does not alter
the bot, its strategy, or execution controls.

## Timing and commands

The clock started at **05:33:29.499 UTC** before the first clone attempt.
Both first dry-run commands had finished by **05:35:49.133 UTC**, a total of
**2 minutes 19.635 seconds** including the local setup interruptions below.

1. Clone the public repository and read `README.md`, `AGENTS.md`, and
   `CONTRIBUTING.md`.
2. `npm install` started at 05:35:11.876 UTC and completed at 05:35:24.714 UTC.
3. Copy `.env.sbtc.example` to `.env.sbtc` and `.env.stx.example` to `.env.stx`.
   The examples already use `EXECUTION_MODE=dry_run` and have empty signer
   fields. The subprocess environment also explicitly set
   `EXECUTION_MODE=dry_run`, `SIGNER_KEY=`, and `SIGNER_ADDRESS=`.
4. Start these independent profile commands together at 05:35:42.858 UTC:

   ```sh
   EXECUTION_MODE=dry_run SIGNER_KEY= SIGNER_ADDRESS= npm run tick -- --pool sbtc
   EXECUTION_MODE=dry_run SIGNER_KEY= SIGNER_ADDRESS= npm run tick -- --pool stx
   ```

| Profile | Command finished UTC | Duration | Result |
| --- | --- | --- | --- |
| sbtc | 05:35:48.111 | 5.253 s | active bin 401; `decision="hold"`, `stale_tip=1` |
| stx | 05:35:49.133 | 6.275 s | active bin 467; `decision="hold"`, `stale_tip=1` |

Both exits were 0. Both read the pool, showed zero wallet balances and no owned
bins, and reached `tick_end` in `dry_run`. The holds were the existing freshness
guard working with its unchanged `BFF_MAX_TIP_LAG=0`; they did not log a
rebalance plan. I did not relax that guard to make a demonstration pass.

A single repeat of each profile with the same configuration after validation
started at 05:38:19.215 UTC. sBTC finished at 05:38:23.805 with a 13-bin
rebalance plan and `dry_run: plan logged, no transactions sent`. STX finished
at 05:38:22.792 and again held on `stale_tip=1`. This is not a claim that the
STX run reached a rebalance plan.

## Friction reproduced and fixed

After collecting both profile files, I compared the offline helpers using the
same `--pool=stx` spelling accepted by the bot's configuration parser:

```text
$ npm run analyze -- --pool stx
file: data/metrics.stx.jsonl
pool: ...dlmm-pool-stx-usdcx-v-1-bps-10

$ npm run analyze -- --pool=stx
file: data/metrics.sbtc.jsonl
pool: ...dlmm-pool-sbtc-usdcx-v-1-bps-10
```

Both commands exited 0 on upstream. The equals form silently selected the
wrong profile. `npm run watch -- --pool=stx` made the same selection: it reported
`no valued ticks in data/metrics.sbtc.jsonl`, while the space form correctly
named the STX file. No valued ticks is expected for these initial held ticks;
selecting the sBTC file when STX was requested is the bug.

The two offline scripts now accept both pool spellings. An explicit metrics
file still takes precedence, and the no-argument default remains sBTC.

The regression runs each real script in a temporary directory containing
distinct sBTC and STX fixture files. It tests both spellings, the existing
default, and the explicit-file override without accessing any network or
loading wallet configuration.

Before the fix: **2 failed, 6 passed**. Both failures were the equals form
reading the sBTC file. After the fix: **19 files, 238 tests passed**;
`npm run typecheck` and `npm run build` both exited 0.

## Other setup interruptions and limits

- The first clone was redirected by this machine's global Git URL rewrite to
  an unavailable mirror. I retried the official GitHub URL with
  `GIT_CONFIG_GLOBAL=/dev/null` for that command only. This was an environment
  issue, not a repository defect.
- Node 24.22.3 was available but `npm` was absent from the default PATH. I used
  the bundled Corepack npm shim with a local cache for installation and the
  first ticks. npm 12.2.3 reported blocked dependency install scripts; those
  ticks nevertheless ran.
- That application's signed Node executable could not load Rollup's native
  addon because of macOS library validation. Final tests and the repeat ticks
  used the official Node 22.23.5 distribution with npm 10.9.9, installed outside
  the checkout and checked against nodejs.org's SHA-256 manifest. No dependency
  or lockfile change is included in the contribution.
- The initial stale-tip hold, dotenv banner, and coloured redirected output
  were observed. Existing contributions already address them; this change
  does not duplicate those fixes.

## Evidence

The adjacent [evidence directory](./2026-12-02-metrics-profile/) contains the
timestamped command records, first and repeat tick logs, pre-fix regression
output, and passing validation output. ANSI styling is removed, the checkout's
absolute path is replaced with `<repo>`, and the test logger's hostname is
redacted. No env file, key, wallet data, machine hostname, or account credential
is included. The mock wallet broadcast lines in the test output are unit-test
fixtures, not mainnet activity.

This contribution is offered under the repository's MIT license.
