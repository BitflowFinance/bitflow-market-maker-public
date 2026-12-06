#!/usr/bin/env bash
# Reproduce the red/green proof for the fee-bump deadline fix (PR #14).
#
#   ./test-evidence/run.sh
#
# Runs test/feeBumpDeadline.test.ts twice:
#   RED   -- in a temp worktree at ea8e689 (pre-fix): all 55 tests fail on the
#            deadline-freshness assertion (bumps carry the prepare-time stamp).
#   GREEN -- on the current checkout (fix 49d5276, verified at a447820): all pass.
# Dependencies are reused from this checkout's node_modules via symlink so the
# worktree needs no install. No network is used by the tests themselves.
set -u
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
TEST_FILE="test/feeBumpDeadline.test.ts"
OLD_COMMIT="ea8e689"
WORKTREE="$(mktemp -d)/bf-old"

echo "=== test file SHA-256 ==="
sha256sum "$TEST_FILE" || shasum -a 256 "$TEST_FILE"

echo
echo "=== RED: $TEST_FILE on $OLD_COMMIT (pre-fix) ==="
git worktree add --detach "$WORKTREE" "$OLD_COMMIT" >/dev/null 2>&1
cp "$TEST_FILE" "$WORKTREE/$TEST_FILE"
ln -s "$ROOT/node_modules" "$WORKTREE/node_modules"
(cd "$WORKTREE" && npx vitest run "$TEST_FILE" 2>&1 | tail -5)
git worktree remove --force "$WORKTREE"

echo
echo "=== GREEN: $TEST_FILE on $(git rev-parse --short HEAD) ==="
npx vitest run "$TEST_FILE" 2>&1 | tail -5

echo
echo "=== FULL SUITE + TYPECHECK + BUILD ==="
npm test 2>&1 | tail -4
npm run typecheck >/dev/null 2>&1 && echo "typecheck: OK" || echo "typecheck: FAIL"
npm run build >/dev/null 2>&1 && echo "build: OK" || echo "build: FAIL"
