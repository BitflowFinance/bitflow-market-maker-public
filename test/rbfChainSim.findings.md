# Verification of the PR #14 fee-bump deadline fix — findings

**Scope.** Independent verification of PR #14 ("re-stamp the router deadline on
every sign so fee bumps can succeed", merged in `49d5276`) using
`test/rbfChainSim.test.ts`: a simulated chain behind the kit's real submit
path. No network, no signing keys, no broadcasts — signing and broadcast are
stubbed, the tx-status seam (`fetchJson`) is answered by the chain model, and
everything between the real call builders and `makeContractCall` is the real
code (`buildAddLiquidityCall` / `buildSwapCall` / `buildWithdrawLiquidityCall`
→ `signAndBroadcast` / `broadcastLiquidity` → `submitWithConfirmation`).

**Commits pinned.** Red: `ea8e689` (pre-fix, parent of #14). Green: `a447820`
(current `main`, includes #14). Config under test: TTL 120 s, confirmation
timeout 120 s, max 3 bumps, bump multiplier 1.5, fee cap 150 000 µSTX.

**How the model seals a tx's fate.** Every status poll advances the chain
clock 20 s. A broadcast carries the deadline that was actually signed. If its
fee clears the chain's fee floor it mines 10 s later — as success if that
moment is inside its signed deadline, otherwise as `abort_by_response`
(`ERR_DEADLINE_PASSED`), which is the incident #14 fixed. A below-floor tx
never mines and is dropped once chain time passes its deadline. Broadcasting
a replacement settles/drops older same-nonce txs first, so a resubmit after
the original confirmed fails with a conflicting-nonce error, like the real
chain.

## Result

| | ea8e689 (pre-fix) | a447820 (fix) |
|---|---|---|
| rbfChainSim suite | **8 failed / 8** | **8 passed / 8** |
| Full suite (`npm test`) | — | 238 passed |
| `npm run typecheck` / `npm run build` | — | pass / pass |

Every failure on the old code is behavioural — bumps re-sign the prepare-time
deadline, land after it, and abort — not an import or harness error: the suite
computes the deadline inline so it runs unchanged on both revisions.

## Coverage

Original submission plus all three fee bumps for: add-liquidity, swap, a
small (1-bin) withdrawal and a large (20-bin) withdrawal; every signature
asserted to carry deadline = its own sign time + TTL, with nonce, amounts,
min-out/min-dlp, bin tolerance and all other arguments byte-identical across
replacements, fees strictly increasing and never above the cap. Plus:
original confirming while a bump is in flight, status-lookup failures that
recover, chain clock 90 s ahead of the local clock, and fee-cap exhaustion.
Every scenario asserts exactly one terminal outcome.

## Findings

1. **The fix works, including on large withdrawals.** The reliability note
   about the problem recurring on a larger withdrawal does **not** reproduce:
   re-stamping happens at sign time in `wallet.ts`, independent of how many
   bins or arguments the call carries, so the 20-bin withdrawal behaves
   exactly like the 1-bin one (success on bump 2, one terminal outcome).
2. **Lookup failures burn window, harmlessly — now.** Each failed status
   lookup still costs a poll step of chain time, so an outage during a stuck
   tx accelerates the bump cadence. Pre-fix this compounded the bug (the
   bump that followed was already expired); with re-stamping it is benign.
3. **Clock skew is bounded by the TTL, and nothing measures it.** The
   deadline is stamped from the local wall clock. At 90 s of chain-ahead
   skew (TTL 120 s) bumps still land inside their window, but the safety
   margin is exactly TTL − skew: a local clock more than one TTL ahead of
   chain time would make even a freshly stamped deadline already expired
   on-chain. The kit never compares local time against chain/block time.
4. **Fee-cap exhaustion is a slow, single timeout — as designed.** With the
   floor above the cap, fees stop at the cap, no tx can mine, and the
   submission ends in exactly one timeout after the last bump's full
   confirmation window. No duplicate terminal outcomes in any scenario.
5. **Confirm-during-bump reports the right tx.** When the original confirms
   while a bump is being prepared, the resubmit fails on the used nonce and
   `submitWithConfirmation` re-checks and reports the original's success —
   and the (never-broadcastable) bump signature still satisfies the
   deadline invariant on the fixed code.

*AI assistance disclosed: this suite and summary were prepared by an AI
agent (Eternal Shrike / xuqing-agent) and reviewed against the kit's
CONTRIBUTING rules — dry run and tests only throughout.*
