# Independent verification: fee-bump deadline fix (PR #14)

Status: verification of merged PR #14 (`49d5276`), against pre-fix `ea8e689`.

## Question

PR #14 was reported to fix stale `deadline` arguments during fee bumps, but the
reliability notes mention the problem **recurring on a larger withdrawal**.
This suite tests whether that recurrence is real and, if so, where it comes
from.

## Method

The tests rebuild the four router calls with the real builders and drive the
real `submitWithConfirmation` / `signAndBroadcast` / `broadcastLiquidity`
functions. Only `makeContractCall` (signing) and `broadcastTransaction` are
stubbed. Every status poll advances a simulated wall clock by 61 seconds, so
the original submission and all three 1.5x fee bumps are exercised.

Coverage:

- add-liquidity: original + 3 bumps, fresh deadline on every signature
- swap: same four-signature check through `signAndBroadcast`
- small withdrawal: same four-signature check
- large withdrawal: 20-bin batch, same four-signature check
- all non-deadline arguments (nonce, amounts, min-out/min-dlp,
  post-conditions, post-condition mode) stay byte-for-byte identical
- original confirms while a bump is in flight: one terminal success
- status lookup failure: retried, no second terminal outcome
- status lookup failure with a real signer: the retry/bump keeps a fresh deadline
- clock skew: deadline is wall clock + 120 s TTL
- fee-cap exhaustion: stops at `MAX_TX_FEE_USTX`, does not keep signing
- tight-cap large withdrawal: recurrence stops at `timeout_max_fee`, not
  `ERR_DEADLINE_PASSED`

Command:

```sh
npx vitest run test/txDeadline.independent.test.ts
```

## Results

| Revision | Result |
| --- | --- |
| pre-fix `ea8e689` | 8 failed / 2 passed |
| fix `49d5276` | 10 passed |
| full suite on main | 240 passed |
| `npm run typecheck` | clean |

The two tests that pass on old code are the state-machine cases that do not
inspect a deadline; every deadline-sensitive case fails before the fix and
passes after it. The new status-lookup-with-real-signer case is included in
that red count (8/10 fail before the fix).

## Large-withdrawal conclusion

The deadline bug does **not** recur in the 20-bin withdrawal path: all four
signatures carry `sign time + 120 s`, and all other calldata is unchanged.

The only large-withdrawal-specific stop reproduced here is **fee-cap
exhaustion**: with `MAX_TX_FEE_USTX=3000000` a base fee above roughly
1.33M uSTX is needed before the cap binds, and the loop stops at
`timeout_max_fee`, not `ERR_DEADLINE_PASSED`.

Residual risks are separate from the stale-deadline fix: wall clock vs chain
clock, a fixed 120 s TTL that does not adapt to transaction size or mempool
conditions, status-query exceptions being treated as pending, and no mainnet
stuck-transaction / real RBF propagation test.

No mainnet transaction was broadcast.
