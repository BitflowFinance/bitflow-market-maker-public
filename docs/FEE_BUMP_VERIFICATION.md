# PR #14 fee-bump deadline fix: verification on a simulated chain

Tested commits: **before** `ea8e689`, **after** `49d5276` (PR #14 merge) and `a447820` (main). Same test file on all three: `test/feeBumpSimulation.test.ts` (28 tests). Mocks and a simulated clock only: no network, no signing key, no wallet, no broadcast.

## Result
- **The fix works.** For add-liquidity, swap, a 1-bin withdrawal and a 27-bin withdrawal, every one of the 4 signatures (original + 3 bumps) now carries `deadline = its own sign time + TX_DEADLINE_SECONDS`. Before the fix the bumps carry the prepare-time deadline, are mined as `abort_by_response` (u5009) and still pay 0.075 to 0.15 STX.
- Red on `ea8e689`: 16 of 28 fail (every test that signs a bump and asserts its deadline or its outcome). Green on `49d5276` and `a447820`: 28/28, and the full suite passes (258 tests), plus typecheck and build.
- The other 12 pass on both commits on purpose: they pin behaviour the fix does not change (fee cap, no-bump confirmation, sanity of the simulator, and the three KNOWN GAP tests below).
- Never changing across bumps (asserted per signature): nonce, target function, all amounts, min-out / min-dlp / max-fee slippage args, bins, active-bin tolerance, post-conditions and post-condition mode, and fee <= `MAX_TX_FEE_USTX`.

## Does the problem recur on a larger withdrawal? Yes, but not from the deadline bug.
(I could not find the "reliability notes" in the repo, so I tested the claim directly.)
- A 27-bin withdrawal signs to **9,479 bytes** vs 951 for a 1-bin one (558 swap, 901 add). `estimateFee()` reads one flat `contract_call` percentile and ignores the size of this tx.
- **Assumption (not verified on mainnet):** miners rank by fee relative to size/cost, so a 10x larger tx needs far more absolute fee. The simulated market prices at size x rate, tuned so the 1-bin withdrawal clears on the third rung (0.1125 STX) and the 27-bin one never fits under the 0.15 STX cap in `.env.*.example`.
- Result in the sim, with the fix: the large withdrawal runs the whole ladder with correct deadlines on all 4 signatures and ends in `timeout`. The ladder is simply too short for a big tx. `config.ts` defaults to a 3 STX cap, so the examples' 0.15 cap is what bites.
- **KNOWN GAP (still true after the fix):** the loop returns `timeout` and abandons the last signed tx, which stays in the mempool holding the nonce. When the market eases later it is mined with its old deadline: `abort_by_response`, fee burned, and nothing was withdrawn. No code re-signs it.

## Other things the fix still misses (each pinned by a KNOWN GAP test)
1. **Clock skew.** The deadline is stamped from `Date.now()` but the router compares it with chain block time. If the bot's clock is behind the chain by more than TX_DEADLINE_SECONDS, every signature (original and all bumps) is dead on arrival and the first mined tx aborts. A skew below the TTL silently shrinks the real window by that amount. Fix idea: stamp from the chain tip time (`/v2/info`) or measure and apply the offset.
2. **Status lookup failures can turn a success into a reported failure.** `getTransaction` swallows errors and reads them as "pending". If lookups are down while the original confirms, the bump is rejected (BadNonce) and the 2-poll recheck can also fail, so the caller gets `ok:false, status: rbf_resubmit_failed` for a tx that succeeded.
3. **Abandoned last bump** (above).
4. **Size-blind fees** (above).

## Cases covered (all four operation types unless noted)
original + 3 bumps via `submitWithConfirmation` with simulated chain clock and mocked broadcast; clears on rung 3; ladder exhausted at cap; `timeout_max_fee`; base fee above cap; original confirming while a bump is in flight (BadNonce) with exactly one terminal outcome; bump superseding the original (`dropped_replace_by_fee` ignored); transient and long status-lookup outages; clock skew behind/ahead; large-withdrawal fee-ladder exhaustion and late u5009.

## Reproduce
```
git checkout 49d5276   # or main a447820
cp test/feeBumpSimulation.test.ts test/   # or apply the patch
npm test && npm run typecheck && npm run build
git checkout ea8e689 && npx vitest run test/feeBumpSimulation.test.ts   # red
```
