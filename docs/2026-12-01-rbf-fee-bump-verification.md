# Independent Verification of PR #14 (`49d5276`): Fee-Bump Deadline Fix

**Repo:** `BitflowFinance/bitflow-market-maker-public`  
**Commits Verified:** Pre-fix `ea8e6895fa8d88f4e21ea78dc51cdebbc79e66ee` (**RED**, 7 failed / 5 passed in `test/rbfVerification.test.ts`), Fix `49d52760286fdbe1725341ee55279c40aab4f696` (**GREEN**, 19 files / 242 tests passed), `main` HEAD `a447820`, local verification branch `verify/rbf-deadline-matrix` (`dffffb3`).

## 1. What PR #14 Does
Before `49d5276`, `prepareAddLiquidity`, `prepareShapedAddLiquidity`, `prepareWithdrawLiquidity` (`src/liquidity.ts`), and `prepareSwap` (`src/swap.ts`) stamped the router's `(optional uint)` deadline once at prepare time (`now + TX_DEADLINE_SECONDS`, default `120s`). Because `TX_CONFIRMATION_TIMEOUT_MS` (`120_000ms`) equals `TX_DEADLINE_SECONDS`, every replace-by-fee (RBF) retry in `submitWithConfirmation` (`src/wallet.ts:253`) re-signed the expired prepare-time deadline and aborted on-chain with `ERR_DEADLINE_PASSED` (`u5009`).

PR #14 records `deadlineArgIndex` on `ContractCall` / `LiquidityCall` builders and calls `withFreshDeadline` (`src/wallet.ts:331-337`) inside both `signAndBroadcast` (v6, `src/wallet.ts:350`) and `broadcastLiquidity` (v7, `src/liquidity.ts:448`), re-stamping `Math.floor(Date.now() / 1000) + CONFIG.TX_DEADLINE_SECONDS` at each sign while leaving all other args, post-conditions, and nonces untouched.

## 2. Verification Matrix Results (`test/rbfVerification.test.ts`)
Driven through real `submitWithConfirmation` + call builders/primitives with fake clock (`vi.useFakeTimers({ toFake: ['Date'] })`) and mocked signing/broadcast/status polling (`ea8e689` vs `49d5276`):

| Scenario | Pre-fix `ea8e689` | Fix `49d5276` | Key Verified Behavior |
| --- | --- | --- | --- |
| `addLiquidity` (orig + 3 RBF bumps) | **RED** (stale `T0+120` on bumps 1–3) | **GREEN** | `v7` path; deadlines re-stamped at each sign (`50k -> 75k -> 112.5k -> 150k`) |
| `swap` (orig + 3 RBF bumps) | **RED** (stale `T0+120` on bumps 1–3) | **GREEN** | `v6` path via `signAndBroadcast`; fresh deadlines + bounds preserved |
| Small withdrawal (1 bin, `liquidity.ts:953 -> broadcastV7`) | **RED** (stale `T0+120` on bumps 1–3) | **GREEN** | DLP amount, `minX`/`minY`, 4 PCs, nonce invariant; deadlines live |
| Large withdrawal (11 bins, 1000x size, `broadcastV7`) | **RED** (stale `T0+120` on bumps 1–3) | **GREEN** | All 11 bin tuples, `totalMinX`/`Y`, 14 PCs, nonce invariant; deadlines live |
| Original tx confirms while RBF bump in flight | Pass | **GREEN** | Resolves `ok: true` with `tx0` (pins fee-reporting quirk below) |
| Confirm-in-gap (`submit` throws, `recheck` finds `tx0`) | Pass | **GREEN** | Recovers `tx0` `success` via `recheck` |
| Transient status-lookup failure -> recovery | **RED** (bump 1 stale deadline) | **GREEN** | `getTransaction` returns `null`, bumps once, confirms on `tx1` |
| Persistent lookup outage during `recheck` | Pass | **GREEN** | Pins residual `rbf_resubmit_failed` even if `tx0` confirmed |
| Fee-cap exhaustion (`MAX_TX_FEE_USTX=150_000`, 4th bump) | **RED** (stale deadlines) | **GREEN** | With `TX_MAX_FEE_BUMPS=4`, 4th attempt hits `timeout_max_fee` at `150_000` |
| Wall-clock vs chain-clock skew (`+130s` chain lead) | **RED** (`deadlineArgIndex` absent) | **GREEN** | Pins residual `u5009` risk when `stacks-block-time` leads wall clock |
| Wall-clock forward jump during `pollOutcome` | Pass | **GREEN** | Pins 1-poll-per-window premature timeout under `Date.now()` jump |
| Single terminal outcome / notification | Pass | **GREEN** | `dropped_replace_by_fee` ignored; 1 log/result on `success` or `abort` |

## 3. Residual Issues & Why "Large Withdrawal" Recurs After the Fix
1. **Fee-cap exhaustion & check ordering (`src/wallet.ts:271-278`, `.env*.example`):** Multi-bin large withdrawals (`withdraw-liquidity-same-multi` + `nftMaybeSentPcs`) produce larger serialized txs requiring higher absolute fees during congestion. With `.env*.example`'s `MAX_TX_FEE_USTX=150000` and `baseFee=50_000`, bump 3 hits `150_000`. With default `TX_MAX_FEE_BUMPS=3`, L271 (`bump >= TX_MAX_FEE_BUMPS`) runs before L276 (`bumped <= fee`), returning `timeout` instead of `timeout_max_fee`. Subsequent ticks hold on `GUARDRAIL pending_tx` (`src/mm.ts:208`), and if the stuck tx mines after `signTime + 120s`, it still fails with `ERR_DEADLINE_PASSED` (`u5009`).
2. **Wall-clock vs chain-clock skew (`src/wallet.ts:319-337`):** `txDeadline()` uses `Date.now()`, not `stacks-block-time`. If the chain clock leads local wall clock by `> 120s` (or `> 120s - confirmationDelay`), every RBF bump re-stamps an already-expired deadline (`u5009`).
3. **`pollOutcome` wall-clock & error-swallowing (`src/wallet.ts:206-239, 267, 293`):**
   - Non-monotonic `Date.now() < deadlineMs` exits early on wall-clock jumps.
   - `getTransaction` swallows `fetchJson` errors (each burning `1s+2s+4s = 7s` of retries per `txId`) to `null`, indistinguishable from `'pending'`. During API outages, `submitWithConfirmation` bumps unnecessarily and its 2-interval `recheck` (`10s`) can falsely return `rbf_resubmit_failed` when `tx0` actually confirmed.
4. **Fee attribution on earlier-tx confirmation (`src/wallet.ts:269, 295`):** If `tx0` (`50_000`) confirms after bump 1 (`75_000`) is created, `SubmitResult.fee` reports `75_000` instead of `50_000`.
5. **Fixed prepare-time slippage (`src/liquidity.ts:933-953`):** Large withdrawals hold prepare-time `minX`/`minY` (1% default) across up to ~8 min of RBF bumps; bin reserve shifts >1% cause on-chain post-condition aborts.

## 4. Exact Reproduction Commands & Pins
- **Pre-fix RED (`ea8e689`):** `git checkout ea8e689 && git checkout verify/rbf-deadline-matrix -- test/rbfVerification.test.ts && npx vitest run test/rbfVerification.test.ts && npm test && npm run typecheck` (see `run_red.log`: `7 failed | 5 passed` in `rbfVerification.test.ts`, `typecheck` exit 0).
- **Fix GREEN (`49d5276`):** `git checkout 49d5276 && git checkout verify/rbf-deadline-matrix -- test/rbfVerification.test.ts && npm test && npm run typecheck && npm run build` (see `run_green.log`: `19 files / 242 passed`, `typecheck` exit 0, `build` exit 0).
- **Branch GREEN (`verify/rbf-deadline-matrix`, `dffffb3`):** `npm test && npm run typecheck && npm run build`.

## Raw evidence in this branch
- Green run (`49d5276`, 19 files / 242 tests, typecheck+build exit 0): `docs/verification/2026-12-01-rbf-run-green.log`
- Red run (`ea8e689`, 7 failed / 5 passed in `test/rbfVerification.test.ts`, typecheck exit 0): `docs/verification/2026-12-01-rbf-run-red.log`
