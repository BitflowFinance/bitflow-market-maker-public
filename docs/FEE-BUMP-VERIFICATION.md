# PR #14 fee-bump deadline fix — independent verification summary

**Pinned commits.** Pre-fix `ea8e689`; fix merge `49d5276`; tested on main
`a447820` (which contains the fix). Suite: `test/feeBumpSimChain.test.ts`
(10 tests, no network, no keys, no signing — signing, broadcast and tx-status
are stubbed; everything between the call builders and `submitWithConfirmation`
is the real code).

**Method.** A small simulated chain sits behind the mocks, with its own chain
clock (which can run ahead of the signer's wall clock), a mempool keyed by
nonce with replace-by-fee replacement, and a miner that applies the router's
rules at inclusion time: a call whose signed deadline is behind chain time
aborts (`err u5009`), and a withdrawal whose prepare-time min-outs no longer
fit the pool's drifting reserves aborts on slippage.

**Red / green.** The same test file fails 3 tests on `ea8e689` and passes
10/10 on `a447820`:

- add-liquidity ladder — on the old code bumps 1–3 re-sign the prepare-time
  deadline, which is already in the past when the first bump goes out;
- swap — on the old code the bumped replacement aborts on its stale deadline
  instead of mining;
- large withdrawal — on the old code it aborts with reason `deadline`; on the
  fix the same scenario aborts with reason `min_out` (see below).

The other 7 tests pass on both versions: they characterize behavior the fix
does not change (confirmation race, status-lookup failures, fee-cap
exhaustion, controls).

**What the fix gets right.** For add-liquidity, swap, and small and large
withdrawals, every signature — original plus all three bumps at
0.05 → 0.075 → 0.1125 → 0.15 STX — carries `deadline = sign time + TTL`.
Nonce, amounts, slippage bounds and post-conditions are byte-identical across
bumps, the fee never exceeds the cap, and every nonce reaches exactly one
terminal outcome, including when the original confirms while a bump is in
flight and when status lookups fail transiently.

**Does the large-withdrawal problem recur after the fix? Yes — but it is no
longer the deadline.** In the simulation a 25-bin withdrawal whose min-outs
were quoted with 2% headroom only gets mined after the third bump; by then
the pool has drifted ~3% and the router refuses the call on its minimums
(the same stale values are also baked into its inflow post-conditions).
A 1-bin withdrawal under identical drift that mines promptly succeeds.
The deadline machinery is doing its job; what expires is the *quote*, not
the deadline. Only the fee is ever refreshed during the bump ladder — the
min-outs (and, for adds, the expected active bin) are frozen at prepare
time, so a long-stuck large withdrawal can be unmineable for a second,
independent reason. Re-quoting or widening min-outs mid-ladder would change
the call's economics and is a design decision, not a bug fix; we flag it
rather than change it.

**What the fix still misses: clock skew.** The deadline is stamped from the
signer's wall clock (`Date.now()`), but the router compares against
stacks-block-time. With chain time 200s ahead of the signer (TTL is 120s),
even a freshly stamped deadline is already passed on-chain and the first
broadcast aborts with u5009 — no amount of re-stamping helps. A 30s skew
confirms fine. Nothing in the kit measures or corrects for signer-vs-chain
skew; a preflight comparison of local time against the node's block time
would close this.

**Scope note.** This is a simulation: the router's deadline and min-out
rules are modelled from the kit's own comments and error names, not from a
live contract call. Amounts, fee ladder and timing constants are the kit's
configured defaults.
