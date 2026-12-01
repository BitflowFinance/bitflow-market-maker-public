# Verifying PR #14: is the fee-bump deadline fix complete?

**Tested on** `main` at `a447820d9a484768650f65116fc4d59f0912b7a5` (contains the fix, merge commit `49d52760286fdbe1725341ee55279c40aab4f696`), **against** the pre-fix commit `ea8e689` ("fix: name the BFF host and cause on fetch failures…").
**Ran with** Node 22.23.5 / npm 10.9.9, no network, no keys, no broadcast: signing and broadcast are stubbed, the chain is simulated.

## What was added

| File | What it is |
| --- | --- |
| `test/rbfDeadlineSim.test.ts` | 14 tests driving the real `submitWithConfirmation` through the real primitives (`addLiquidity`, `addShapedLiquidity`, `swap`, `withdrawLiquidity`) with a simulated chain clock |
| `test/support/chainSim.ts` | the simulator: wall clock vs chain clock, blocks, fee-rate gate, status lookups, mempool, supersession |
| `test/withdrawTxSize.test.ts` | measures the serialized size of the kit's own calls (unsigned, local) — the input to the fee-rate discussion |
| `proof/` | the raw output of every run quoted below |

Each test asserts the five things the brief asks for:

1. **Deadline** — every signature carries `deadline = its own sign time (wall clock) + TX_DEADLINE_SECONDS`, for the original and for all three bumps.
2. **Nothing else moves** — `nonce`, `amount`, `min-received` / `min-dlp` / `min-x` / `min-y` (the slippage bounds), `max-x/y-fee`, post-conditions, post-condition mode and function name are identical in every signature; only the deadline argument differs.
3. **Fee cap** — every fee signed is `min(base × 1.5ⁿ, MAX_TX_FEE_USTX)` and never above the cap.
4. **One terminal outcome** — at most one tx per nonce reaches the chain, it is the tx the kit reports, and the reported `ok` matches the chain's status (checked across all 15 scenario runs in the last test).
5. **The deadline is what decides inclusion** — a tx mined after its deadline aborts on-chain (`abort_by_response`, the `ERR_DEADLINE_PASSED` / `u5009` case); nothing is excused.

## Red before, green after

```
$ git checkout ea8e689 && npx vitest run test/rbfDeadlineSim.test.ts
      Tests  13 failed | 1 passed (14)          # proof/red-ea8e689.txt
$ git checkout a447820 && npx vitest run test/rbfDeadlineSim.test.ts
      Tests  14 passed (14)                     # proof/green-a447820.txt
$ npm test          → 247 passed (20 files)     # proof/npm-test-a447820.txt
$ npm run typecheck → clean                     # proof/typecheck.txt
$ npm run build     → clean                     # proof/build.txt
```

The failures on `ea8e689` are the bug itself, not a compile error: the second signature carries the *prepare-time* deadline.

```
expected { index: 2, deadline: 1795089720 } to deeply equal { index: 2, deadline: 1795089840 }
                       ^ prepared at T0+120s                      ^ signed at T0+120s, so T0+240s
```

The one test that passes on both commits is the control where `MAX_TX_FEE_USTX` equals the base fee, so **no bump is ever signed** and there is no deadline to re-stamp.

That assertion fires before the outcome is reached, so the pre-fix run was repeated once with the deadline assertion removed (`proof/red-ea8e689-abort.txt`). All four signatures carry the same deadline `1795089720` (= prepare time + 120 s); the fourth is signed at `1795089960` and the chain mines it at `1795089975`, **255 s past its deadline**. It aborts and the wallet pays 168,750 µSTX: the incident in the report, reproduced end to end.

## Results (all on `a447820`)

| Scenario | Signatures | Outcome |
| --- | --- | --- |
| add-liquidity (auto, 1 position) | 4 (50k → 75k → 112.5k → 168.75k µSTX) | bump 3 mined, success |
| add-liquidity (shaped curve, 5 positions) | 4 | bump 3 mined, success |
| swap | 4 | bump 3 mined, success |
| withdrawal, 1 bin, 100 % (1,902 B) | 4 | bump 3 mined, success |
| withdrawal, 21 bins, 100 % (15,022 B) | 4 | bump 3 mined, success |
| original confirms while a bump is in flight | 2 (replacement rejected: nonce used) | original reported, success |
| status lookups failing for two windows | 4 | bump 3 mined, success |
| status lookups failing from the last window on | 4 | kit reports `timeout` — the tx had already mined |
| host clock 20 s ahead of chain time | 4 | bump 3 mined, success |
| host clock 90 s ahead of chain time | 1 | mined 15 s past its deadline, aborts |
| host clock 130 s ahead | 1 | deadline already behind chain time at signing |
| fee cap 100,000 µSTX | 3 | `timeout_max_fee`, never above the cap |
| fee cap = base fee | 1 | `timeout_max_fee`, no bump signed |
| congested mempool 60 µSTX/byte, 1 bin | 4 | bump 3 mined (88.7 µSTX/B), success |
| congested mempool 60 µSTX/byte, 21 bins | 4 | `timeout`, nothing ever minable (11.2 µSTX/B) |

## The question: does the large-withdrawal problem recur after the fix?

**Not as a deadline failure.** The withdrawal path is identical at every size: one `(optional uint)` argument, re-stamped from `Date.now()` at each sign. 21 bins or 1 bin, all four signatures carry their own full window (and the fee ladder is byte-for-byte the same as a swap's). If your notes show a *deadline* rejection on a large withdrawal after `49d5276`, that would contradict this code, so please send the txid — but nothing in the fix is size-dependent.

**It does still fail, for a second reason the fix does not touch: fee rate, not fee.** A Stacks transaction's inclusion priority is `fee / cost`, where cost grows with size, execution and post-condition count ([Hiro](https://www.hiro.so/blog/improved-fee-estimations-in-the-hiro-wallet-and-stacks-api)). A 100 % withdrawal of every bin the wallet owns packs **one position tuple and one NFT post-condition per bin**, and this kit pays an absolute fee chosen from mempool percentiles for contract calls — never scaled to the transaction it is paying for:

| Call | Serialized size | Fee rate at the top rung (168,750 µSTX) |
| --- | --- | --- |
| swap | 558 B | 302 µSTX/byte |
| withdrawal, 1 bin | 1,902 B | 88.7 µSTX/byte |
| add-liquidity, 11 positions | 8,682 B | 19.4 µSTX/byte |
| withdrawal, 21 bins | 15,022 B | **11.2 µSTX/byte** |

So the 21-bin withdrawal asks for **7.9× the fee of the one-bin withdrawal at exactly the same absolute fee**, and it exhausts `TX_MAX_FEE_BUMPS` (3) long before its fee rate is competitive. The test at a simulated 60 µSTX/byte network shows precisely that: the one-bin withdrawal gets in on the third bump; the 21-bin one signs four replacements, every one with a valid deadline, and none is ever admitted. **Same symptom as the original bug — a withdrawal that never lands and a wallet that paid 0.05 → 0.16875 STX in fees — with the deadline no longer involved.** That is the most likely source of a "recurrence" note, and it explains why it is reported on *large* withdrawals specifically.

Two smaller mechanisms point the same way, and neither is fixed by re-stamping a deadline:

- **The bounds are frozen while the window grew.** Bumped transactions can land up to `(TX_MAX_FEE_BUMPS + 1) × TX_CONFIRMATION_TIMEOUT_MS` ≈ 8 minutes after the plan. `min-x` / `min-y` / `min-dlp` / the active-bin tolerance are still the prepare-time numbers (the PR body says so). A withdrawal is priced off the bin's *live* composition, so a swap that crosses a bin inside those 8 minutes moves the payout below the frozen floor and the replacement aborts — with the higher fee paid. A 21-bin withdrawal is 21 independent chances of that (with a 1 % floor, `1 − (1 − p)²¹`), which is why size correlates with the observation even where the code is size-blind.
- **Late confirmations are outside the loop.** When lookups fail past the last window, the kit returns `timeout` while the replacement is still in the mempool (and, in the test, still mines and confirms). Conversely `SubmitResult.fee` is the *last signed* fee, not the fee of the tx that mined: in the "original confirms during a bump" scenario it reports 75,000 µSTX while the chain took 50,000, and `bumps` counts a replacement that never reached the mempool. `feeUstx` feeds metrics and the fee reports, so those numbers run high.

## What the fix still misses (concrete)

1. **Deadline is host-clock, the contract reads chain time.** `txDeadline()` is `Date.now() + TTL`; the routers compare against `stacks-block-time`, the current block's timestamp. Consensus only bounds how far that timestamp may lead the *signers'* clocks (≤15 s). Nothing bounds the *host's* clock against it, and nothing in the kit reads chain time, so the effective window is `TTL − (host clock − chain time)` one-for-one: a VM whose clock drifts ahead by 90 s gives a 120 s deadline only 30 s of chain time (tested), and drift ≥ TTL makes even the first signature dead on arrival (tested at 130 s). The reverse drift silently *lengthens* the window. `stacks-block-time` (Clarity 4) or `get-stacks-block-info? time` lets the kit anchor the deadline to chain time and remove the assumption entirely.
2. **Fee is not size-aware.** The base fee is a percentile of *some* contract call's fee; the bump ladder multiplies that number. For a multi-bin withdrawal, estimate from the actual payload with `POST /v2/fees/transaction` (`fee = fee_rate × estimated_cost_scalar`, which accounts for bytes, post-conditions, read/write and runtime) instead of a flat percentile.
3. **Bounds outlive their snapshot.** Re-derive `min-x` / `min-y` / `min-dlp` (and re-run the prepare) before each bump, or widen them for multi-bin withdrawals — otherwise a late-but-valid transaction aborts by design.
4. **Report what was paid.** Keep `txid → fee` and return the mined tx's fee; count only broadcasts that reached the mempool; re-check once before declaring `timeout` / `timeout_max_fee`.
5. **Log the abort kind.** `status="abort_by_response"` cannot distinguish `u5009` (deadline) from a router assertion (amount/min-out), which is exactly why the two failure modes keep being confused in reliability notes.

## Limits of this verification

- The chain is simulated, as the bounty requires: no mainnet, no funding, no live fees. Block cadence, inclusion delay, fee-rate gate and deadline enforcement are modelled in `test/support/chainSim.ts` and documented there; the *relative* fee-rate comparison is the result, not the absolute µSTX/byte numbers.
- Sizes are measured by serializing the kit's real builders locally (`test/withdrawTxSize.test.ts`); they will drift only if the builders change.
- The clock-skew magnitude is a parameter, not a measurement of any particular host: post-3.0 the block timestamp itself is validated to lead the signers' clocks by at most 15 s, so the realistic offender is a drifting *host* clock, not the chain. The claim is structural — the kit never reads chain time, so any drift eats the window one-for-one.
- No mainnet reproduction of a stuck transaction was attempted.

## Reproduce

```bash
npm ci
npx vitest run test/rbfDeadlineSim.test.ts test/withdrawTxSize.test.ts
npm test && npm run typecheck && npm run build
# red: check out ea8e689, copy test/rbfDeadlineSim.test.ts + test/support/, run the same vitest command
```
