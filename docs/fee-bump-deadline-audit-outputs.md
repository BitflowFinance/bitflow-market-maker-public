# Fee-bump deadline audit: test output (red / green)

Same test file, two commits. File: test/feeBumpDeadline.audit.test.ts (13 tests).
Run with: npx vitest run test/feeBumpDeadline.audit.test.ts

## Green — a447820 (fix included, PR #14 merge 49d5276)

```
✓ test/feeBumpDeadline.audit.test.ts (13 tests) 142ms
Test Files  1 passed (1)
Tests  13 passed (13)
Start at  00:08:57
Duration  2.03s (transform 619ms, setup 0ms, import 1.45s, tests 142ms, environment 0ms)
```

## Red — ea8e689 (before the fix)

The 9 failures are exactly the deadline-freshness assertions; the 4 passes
are the tests that do not depend on fresh deadlines (duplicate-success,
skew-150s documentation, at-cap, abort).

```
× add-liquidity: original + 3 bumps each sign a deadline 120s after its own sign time 75ms
× swap: original + 3 bumps through signAndBroadcast keep a live deadline 12ms
× withdraw small (1 bin): original + 3 bumps keep a live deadline 11ms
× withdraw large (40 bins): original + 3 bumps keep a live deadline 55ms
× original confirming while a bump is in flight resolves on the original 6ms
✓ two txs reporting success in one poll surface exactly one terminal outcome 6ms
× transient status-lookup failures do not break the loop or duplicate outcomes 7ms
× permanent status-lookup failure still times out cleanly after 3 bumps 8ms
× clock skew +60s: the fresh window shrinks to 60s but stays live 8ms
✓ documents: clock skew +150s defeats even a freshly stamped deadline 8ms
✓ cap exhaustion at the first bump reports timeout_max_fee with no bump broadcast 4ms
× fee reaching the cap mid-sequence stops with timeout_max_fee, not timeout 5ms
✓ an aborting original resolves immediately as a single terminal outcome 2ms
⎯⎯⎯⎯⎯⎯⎯ Failed Tests 9 ⎯⎯⎯⎯⎯⎯⎯
Test Files  1 failed (1)
Tests  9 failed | 4 passed (13)
Start at  00:08:36
Duration  1.26s (transform 483ms, setup 0ms, import 728ms, tests 209ms, environment 0ms)
```

## Representative red failure (add-liquidity, ea8e689)

The first bump re-signs the prepare-time deadline instead of a fresh one:

```
AssertionError: expected { type: 'some', value: { …(2) } } to deeply equal { type: 'some', value: { …(2) } }

- Expected
+ Received

  {
    "type": "some",
    "value": {
      "type": "uint",
-     "value": 1795089842n,
+     "value": 1795089720n,
    },
  }

 ❯ assertFreshDeadlines test/feeBumpDeadline.audit.test.ts:237:25
    235|   for (const s of recorded) {
    236|     const idx = deadlineIndex(s.args);
    237|     expect(s.args[idx]).toEqual(cv.someCV(cv.uintCV(deadlineAt(s.atMs)…
       |                         ^
    238|     expect(deadlineAt(s.atMs)).toBeGreaterThan(s.atMs / 1000);
    239|   }
 ❯ test/feeBumpDeadline.audit.test.ts:297:5

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/9]⎯

 FAIL  test/feeBumpDeadline.audit.test.ts > audit: fee-bump deadline fix (PR #14) > swap: original + 3 bumps through signAndBroadcast keep a live deadline
AssertionError: expected { type: 10, …(1) } to deeply equal { type: 10, …(1) }

- Expected
+ Received

  {
    "type": 10,
    "value": {
      "type": 1,
-     "value": 1795089842n,
+     "value": 1795089720n,
    },
  }

 ❯ assertFreshDeadlines test/feeBumpDeadline.audit.test.ts:237:25
    235|   for (const s of recorded) {
    236|     const idx =
```
