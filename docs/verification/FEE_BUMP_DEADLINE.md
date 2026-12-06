# Fee-bump deadline fix (PR #14): independent verification

Tested commit: `main` at `a447820` (includes PR #14's merge `49d5276`). Old code: `ea8e689`.
Test file: `test/feeBumpDeadline.test.ts`. No network, no keys, no broadcasts: only `makeContractCall`, `broadcastTransaction` and the tx-status fetch are mocked. The call builders, `broadcastLiquidity` / `signAndBroadcast` and the real `submitWithConfirmation` loop run unchanged. The file uses only exports that exist on both commits, so the same file runs on both.

## How the simulated chain works

- Wall clock = fake `Date`; chain clock (`stacks-block-time`) = wall + configurable skew.
- Every tx-status poll moves wall time forward 10 s, so the 120 s confirmation window and the bumps happen exactly as in production (`TX_CONFIRMATION_TIMEOUT_MS=120000`, 3 bumps, ×1.5, cap 0.15 STX).
- A test picks which broadcast lands (original or bump N) and how long after its own broadcast. When it lands, the router check runs: `stacks-block-time <= deadline` → `success`, else `abort_by_response` (err u5009). Every other tx at that nonce becomes `dropped_replace_by_fee`. At most one tx per nonce can ever reach a terminal state, and the test asserts that.

## Every signature is checked for

deadline = `floor(sign time) + TX_DEADLINE_SECONDS`; the same nonce, function, every non-deadline argument (amounts, `min-dlp` / `min-received`, active-bin tolerance), post-conditions and post-condition mode; fee ≤ `MAX_TX_FEE_USTX`; fee sequence 0.05 → 0.075 → 0.1125 → 0.15 STX.

## Results: 10 tests, red on ea8e689, green on the fix

| Case | ea8e689 | a447820 |
| --- | --- | --- |
| add-liquidity, original + 3 bumps, bump 3 lands | ✗ `abort_by_response` (u5009) | ✓ success |
| swap (v6 `signAndBroadcast`), same | ✗ u5009 | ✓ |
| small withdrawal (1 bin), same | ✗ u5009 | ✓ |
| large withdrawal (120 bins), same | ✗ u5009 | ✓ |
| original confirms while bump 1 is in flight | ✗ bump signed an expired deadline | ✓ one success, on the original |
| original confirms in the gap, bump rejected `BadNonce` | ✗ expired deadline | ✓ re-check finds the original |
| status lookups down 3 min, bump 1 lands blind | ✗ u5009 | ✓ |
| status lookups never recover | ✗ expired deadlines | ✓ `timeout`, never claims success |
| chain clock 60 s ahead, bump 2 lands 45 s after send | ✗ u5009 | ✓ |
| fee cap hit on bump 1 (`timeout_max_fee`) | ✗ expired deadline | ✓ fee stays at the cap |

Full output: `fee-bump-deadline-ea8e689-red.txt` and `fee-bump-deadline-a447820-green.txt`. Whole suite on a447820: `npm test` 240/240, `npm run typecheck` and `npm run build` pass.

## The larger withdrawal: does it recur, and why

**In code, no.** A 120-bin withdrawal goes through the same path as a 1-bin one, and every bump gets a fresh deadline (tests 3 and 4). **On chain, yes, it can still fail, and the cause is the flat fee.** `estimateFee` returns one fee per *transaction* (from `tx_simple_fee_averages.contract_call`, clamped to 0.15 STX), whatever the tx size. A withdrawal grows by about 330 bytes per bin (one list entry plus one NFT post-condition). I signed the real builder output offline with a throwaway key (never funded, never broadcast):

| bins | tx bytes | µSTX/byte at 0.05 STX | at the 0.15 STX cap |
| --- | --- | --- | --- |
| 1 | 951 | 52.6 | 157.7 |
| 10 | 3,903 | 12.8 | 38.4 |
| 40 | 13,743 | 3.6 | 10.9 |
| 120 | 39,983 | 1.3 | 3.8 |

At the cap, a 120-bin withdrawal pays 14× less per byte than a 1-bin one does at the *base* fee. It also costs more to execute, so miners leave it in the mempool. Each signature now gets a full window, but that window (120 s) is the same as the confirmation timeout. If the tx isn't included within 120 s of chain time, it can only fail with u5009, and the bumps never get its fee rate to a competitive level before the cap. So the reported recurrence on a large withdrawal fits the fix working as designed, with the fee not scaling.

## What the fix still misses

1. **The fee doesn't scale with tx size** (above). Suggestion: scale the fee by byte length, or split large withdrawals into batches of N bins.
2. **No slack between the deadline and the bump.** `TX_DEADLINE_SECONDS` = `TX_CONFIRMATION_TIMEOUT_MS` / 1000 (both 120). A tx picked up just before the bump but mined just after its window aborts. Suggestion: a deadline of timeout + margin (e.g. 2×). The replacement keeps the same nonce anyway.
3. **The deadline uses wall-clock time, but the router checks chain time.** If the chain clock is S seconds ahead, the window shrinks to 120 − S. At S ≥ 120 every broadcast is dead on arrival. The test with skew = 60 s passes only because the bump lands inside the remaining 60 s. Suggestion: stamp from the latest block's `block_time` (`/extended/v2/blocks?limit=1`), or add the observed skew.
4. **A failed status lookup looks the same as a pending tx** (`getTransaction` returns `null` and the status becomes `''`). The kit then bumps blind. If lookups stay down after a bump has actually landed, the result is `timeout`, not success (last test), so a caller can't tell "failed" from "unknown". Suggestion: report `status_unknown` when the last N lookups errored.

## Added from the second branch (was PR #126)

A second, fuller suite now lives in `test/feeBumpSimChain.test.ts` (24 tests; summary in `docs/fee-bump-deadline-sim-chain.md`, output in `test-evidence/fee-bump-sim-chain/`). It was opened as a duplicate PR from this fork and has been moved here.

What it adds on top of the 10 tests above:

- A mempool that ranks by fee/byte, so a large withdrawal can miss its window even with a fresh deadline.
- Swap y-for-x as well as x-for-y; a 13-bin add and a 64-bin withdrawal.
- The default-TTL race: once a bump exists, the original can only land as u5009 (TTL equals the confirmation timeout). The same race succeeds with TTL 600 s.
- Clock skew the other way (chain 60 s behind) and chain 150 s ahead of wall time (every bump is already expired).
- The first signature is 15 s after prepare, as in a real tick, so even a lone, cap-clamped signature is red on the old code.

Those 24 tests are red on `ea8e689` and green on this commit. Together with the 10 tests above, `npm test` is 264/264.
