# PR #14 fee-bump deadline fix: independent verification

**Pinned commits.** Before the fix: `ea8e689`. Fix: `49d5276` (PR #14 merge). Branch base: main `a447820`.
**Test:** `test/feeBumpDeadline.sim.test.ts`, 23 tests, no `src/` changes. **Evidence:** `bounty-evidence/`.

| Commit | This file | Full suite | typecheck / build |
|---|---|---|---|
| ea8e689 (before) | **23 failed / 23** (all assertion failures, no missing exports) | n/a | n/a |
| 49d5276 (PR #14) | **23 passed / 23** | n/a | n/a |
| branch head on a447820 | **23 passed / 23** | 253 passed | pass / pass |

**Reproduce:** `npm ci && ./bounty-evidence/run.sh`. It checks out each commit in a temp worktree, copies in the same test file (the sha256 is in every output header), and rewrites the `.txt` outputs.

## How it works
The real tick primitives drive the real `submitWithConfirmation` loop: `withdrawLiquidity` and `swap` go through prepare, then `broadcastV7`/`broadcast`. The add runs `prepareAddLiquidity` + `broadcastLiquidity`. Only signing, broadcast, status lookups, BFF reads and the clock are simulated.

The simulated chain has its own clock, so chain time = wall time + skew. A call mined after its deadline aborts with `(err u5009)` and still pays its fee. Only one tx per nonce can ever mine, the nonce/fee rules are enforced (BadNonce, ConflictingNonceInMempool), and a miner can still include a replaced tx. `fetch` is stubbed, and every test asserts it was never called. No keys are used.

## Coverage
Every case below runs the original plus all three bumps: add-liquidity, swap, a 1-bin withdrawal and a 60-bin withdrawal.

Every signature is checked for:
- deadline = floor(sign time) + `TX_DEADLINE_SECONDS`, tested at 45, 120 and 300
- the same nonce
- every other argument byte-identical, with amount, min-out, min-x/min-y, min-dlp and bin tolerance also checked against the fixture
- post-conditions and their mode byte-identical
- fees of 0.05 / 0.075 / 0.1125 / 0.15 STX, never above the cap

Other cases:
- the original confirming while a bump is in flight, and in the gap before a bump (BadNonce, then recheck)
- a transient status outage, and an outage that lasts the whole run
- clock skew of +30, 0 and -30 s, checked at the exact second the deadline passes, plus skew larger than the TTL
- cap exhaustion three ways: cap hit on bump 1, base fee above the cap, cap hit on the last bump
- the tx left behind after a timeout

Every test also checks for zero duplicate terminal outcomes: at most one tx is mined per nonce, the reported txid is the mined one, and nothing is signed in the 10 simulated minutes after return.

On ea8e689, bumps 1 to 3 carry deadline minus sign time of 0, -120 and -240 s, so they can only abort. That flips each "mined bump succeeds" test from success to u5009.

## Findings: what the fix still misses
1. **The fix works as designed.** Each signature gets its own full window, nothing else changes, and fees stay within the cap.
2. **There is zero slack, because TTL == confirmation timeout (both 120 s).** Each replacement is signed only once the previous attempt has reached its deadline. So:
   - (a) If the original confirms while bump 1 is in flight, it still aborts u5009. With TTL 300, the same race confirms.
   - (b) When the loop gives up (`timeout` or `timeout_max_fee`), its last tx (0.15 STX on the full ladder) is still in the mempool at its deadline second. Any later inclusion can only abort u5009 and still pays that fee.
3. **Clock skew.** The deadline comes from the bot's wall clock, but the router checks `stacks-block-time`. Each attempt's effective window is TTL minus skew (chain ahead of wall), and the tests pin that boundary to the second. With skew of TTL or more, every attempt is dead on arrival even with the fix.
4. **Status outages are misreported.** `getTransaction` turns lookup errors into "pending". An outage that hides a confirmed original therefore ends as `rbf_resubmit_failed` (ok=false) even though the chain says success. A short outage recovers correctly.
5. **Cap hit on the last bump reports the wrong status (minor).** A cap hit on the last allowed bump is reported as `timeout`, not `timeout_max_fee`, because the bump-budget check runs first. Nothing reconciles the real result after return.

## The larger withdrawal: does it recur, and why?
**Yes, it can, but not because of the deadline stamp.** The stamp is identical at any size: the 60-bin call passes every per-signature check.

The cause is that the fee ladder is a flat amount per tx:

| Withdrawal | Size | Post-conditions | Fee rate at the 0.15 STX cap |
|---|---|---|---|
| 1-bin | 988 bytes | 4 | 151.8 uSTX/B |
| 60-bin | 20,340 bytes | 63 | 7.4 uSTX/B |

In a simulated market at 60.7 uSTX/B:
- **1-bin:** confirms on bump 1 (0.075 STX).
- **60-bin:** is never included during the roughly 8 minute run, so the bot reports `timeout`. When the mempool clears, its 0.15 STX bump mines after its deadline and fails with (err u5009).

That is the same symptom as the original bug. Miners rank by fee against estimated cost, and execution cost also grows with bins, so the byte ratio is a conservative proxy. This is a model, not a mainnet replay.

## Suggested follow-ups
- Default the TTL above the confirmation timeout plus one poll interval.
- Price fee bumps by size or cost, or split large withdrawals into chunks.
- Before returning a timeout, keep tracking the last tx until its deadline passes, and report the on-chain result.
- Base the deadline on chain time, or add a margin for skew.
- Tell lookup errors apart from "pending".

The simulation assumes the routers abort when `stacks-block-time > deadline`. If they use `>=`, the boundary shifts by 1 s.
