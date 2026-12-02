# Windows dry run on both Bitflow pools

On 2 December 2026 both pools completed a wallet-free tick within **3 min 06.506 s** of the first clone attempt. The first sBTC tick planned a rebalance. The first STX tick held because quotes were one block behind. The unchanged STX configuration subsequently planned a rebalance as well. Both documented npm commands had produced a plan within **4 min 29.439 s**. All five completed ticks recorded `executed: false`, zero fees and an empty transaction-ID list.

## Setup

Fresh shallow clone of [BitflowFinance/bitflow-market-maker-public at a447820](https://github.com/BitflowFinance/bitflow-market-maker-public/tree/a447820d9a484768650f65116fc4d59f0912b7a5). Windows 10 x64 build 19045, Git 2.55.0.windows.3, Node 24.19.0, npm 11.17.0, tsx 4.22.4. The timer includes source review, the failed clone, installation and the first-launch investigation. Commands ran from the repository root. The full wall-clock timestamps, log excerpts and per-process metrics are in [the accompanying JSON](windows-dry-run-evidence.json).

Installed the checked-in lockfile with `npm ci --ignore-scripts --no-audit --no-fund`, copied the two example profiles and ran with a clean environment, `EXECUTION_MODE=dry_run` and both signer fields empty. The bot read public market data. No wallet was created, connected or funded for the ticks, and no transaction was signed or broadcast.

## Timeline

Times are UTC. Durations below include process startup and exit.

| Time | Command or observation | Result |
| --- | --- | --- |
| 18:27:55.905 | First `git clone --depth 1` | Restricted Windows account failed to initialize Git's Schannel credentials. |
| 18:28:12.243–18:28:17.931 | Anonymous HTTPS clone in the regular account | Cloned the requested upstream revision. |
| 18:28:49.782–18:28:57.270 | Install from the lockfile | Installed 124 packages. |
| 18:29:42.328–18:29:43.688 | `npm run tick -- --pool sbtc`, then `--pool stx` in the restricted account | Both exited 1 in tsx before printing the bot's startup line. |
| 18:30:45.770–18:30:52.125 | `npm run tick -- --pool sbtc` in the regular account | Exit 0, active bin 392, rebalance planned, no transactions sent. |
| 18:30:52.173–18:31:02.411 | `npm run tick -- --pool stx` in the regular account | Exit 0, active bin 448, hold. The quotes were one block behind the chain tip and the allowed lag was zero. |
| 18:31:14.152–18:31:21.691 | `npm run typecheck`, then `npm run build` in the restricted account | Both exited 0. |
| 18:31:21.817–18:31:31.373 | `node dist/index.js --once --pool sbtc` in the restricted account | Exit 0, bin 392, hold on a one-block quote lag. |
| 18:31:31.504–18:31:36.803 | `node dist/index.js --once --pool stx` in the restricted account | Exit 0, bin 448, rebalance planned, no transactions sent. |
| 18:32:17.886–18:32:25.344 | Repeat the original npm STX command in the regular account | Exit 0, bin 448, rebalance planned with the same profile settings. |

## Friction and change

1. **The restricted account's TypeScript launcher stopped before startup.** Both profiles exited with `uv_os_get_passwd returned ENOMEM`. A standalone call to Node's `os.userInfo()` failed with the same error. tsx 4.22.4 calls this API when constructing its temporary-directory name on Windows. The README showed the compiled command for a long-running loop, and following that example would start more than one tick. The README change documents a diagnostic and the compiled **one-shot** form, verified on both profiles under the same restriction. The ordinary npm command worked in the regular account.
2. **The Git TLS error happened before Bitflow ran.** Retrying the public clone from the regular account succeeded. No repository code, network setting or certificate configuration changed.
3. **The first STX run produced a hold and no plan line.** The log explicitly recorded `stale_tip`, and the corresponding metrics entry showed the active bin and an empty transaction list. An independent one-shot run on the same settings later produced a plan. The walkthrough distinguishes these outcomes.
4. **Two existing Windows-only test failures appeared during validation.** Both tests assert POSIX mode 0600. On this Windows filesystem Node returned 0666. The documentation patch leaves these tests intact.

## Verification

The native Windows run passed typecheck and build. Its full test suite had 228 passing and 2 failing tests out of 230. The failures were the two existing file-mode assertions in `test/console.test.ts`.

An independent copy of the exact archived source plus the README patch was tested on a native Linux filesystem in Ubuntu 24.04 (WSL2), using Node 20.19.5 and npm 10.8.2. The full Linux suite passed all 230 tests in 18 files, followed by successful `npm run typecheck` and `npm run build`. These checks finished at 18:34:53 UTC.

This was an AI-assisted onboarding run. The contribution uses the upstream MIT license.
