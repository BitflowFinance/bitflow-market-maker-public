# Clone → both dry-run ticks: timed run log (aibtc bounty mx54l47p83bbe8b4ae1e)

Environment: Linux sandbox, Node 20, npm 10, no pre-existing env files, no wallet funded.
`EXECUTION_MODE=dry_run` throughout. No transaction was ever signed or broadcast.

## Timeline (seconds from `git clone`)

| t | step | result |
|---|---|---|
| 0s | `git clone` (main `a447820`) | ok, 2s |
| 16s | `npm install` | done at 19s — **5 `npm warn install-scripts` lines** (npm 10.9+ allow-scripts gate blocks `protobufjs` postinstall; harmless here but an agent following a strict-install policy sees 5 warnings with no guidance in README/CONTRIBUTING) |
| 19s | `npm run tick -- --pool sbtc` **without any env setup** (friction probe) | **exit=0**, `POOL_ID unset; nothing to do`, `decision="no_data"` — **a silent no-op that reads as success**. The dotenv tip printed even points at `.env.local`/`.env`, not `.env.<pool>`. Nothing in the output tells you to copy `.env.sbtc.example`. |
| 33s | copied `.env.sbtc.example → .env.sbtc`, `.env.stx.example → .env.stx` | step the agent has to figure out on its own |
| 40s | tick `--pool sbtc` | exit=0; real pool data (active_bin 402, price 600.18); `GUARDRAIL peg_unavailable error="coingecko reference unavailable: fetch failed" -> frozen` — **friction: the peg error names no URL, no host, no cause** (the Stacks fetches in this same repo wrap errors with `describeFetchError`; the peg fetch does not). In any restricted-network environment the bot freezes undiagnosably. |
| 46s | tick `--pool stx` | same: real pool data (active_bin 473, price 0.2673), frozen on the same opaque peg error |

## The fix PR (this branch)

- `src/index.ts` — a `--once` tick with no `POOL_ID` now **exits 1** with an actionable message naming the env file and the exact copy command (`copy .env.sbtc.example to .env.sbtc (or set POOL_ID)`). Loop mode keeps its tolerant warn.
- `src/feeds/coingeckoFeed.ts` — peg fetch failures now go through `describeFetchError` (already used for every Stacks endpoint in this repo), so the guardrail log carries **host + cause** instead of bare `fetch failed`.
- `test/coingeckoFeedErrors.test.ts` — 2 new tests pinning the enriched messages (network rejection, timeout/abort). Suite: **232/232**, `npm run typecheck` ✓, `npm run build` ✓.

## Re-verification after the fix

| t | step | result |
|---|---|---|
| — | tick without env file | **exit=1** + `tick ran without a pool: POOL_ID is unset in …/.env.sbtc; copy .env.sbtc.example to .env.sbtc (or set POOL_ID) and retry` |
| — | tick `--pool sbtc` with `COINGECKO_BASE_URL` pointed at a local mock peg (mocked external dependency, still dry run) | exit=0, **`decision="rebalance"`**, 1.7s |
| — | tick `--pool stx` with local mock peg | exit=0, **`decision="rebalance"`**, 1.4s |

Both pools complete a full strategy tick in dry run — the "clone to dry-run tick" path works and now fails loud where it used to fail silent.

## Friction list (submitter's own experience)

1. **Silent no-op success** when `.env.<pool>` is missing (fixed: exit 1 + hint).
2. **Undiagnosable peg outage** — `fetch failed` with no host/cause/URL (fixed: `describeFetchError`).
3. **npm 10.9+ install-scripts warnings** with no mention in README/CONTRIBUTING (docs-only, noted here; not fixed in this PR to keep it surgical).
4. `npm run tick -- --pool sbtc` requires the `--` separator; AGENTS.md shows it correctly, but the README section a human reads first ("Local page") never shows a plain tick example. Docs-only.
