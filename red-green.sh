#!/usr/bin/env bash
# Red/green proof for the PR #14 fee-bump deadline verification.
#
#   RED   -> ea8e689  (pre-fix, PR #13)
#   GREEN -> 49d5276  (PR #14 merge)
#   GREEN -> a447820  (main, includes PR #14)
#
# The same two test files are dropped into each checkout. No network, no key,
# no broadcast: signing, broadcast and the tx-status endpoint are mocked and
# the chain is simulated.
#
# Usage: bash red-green.sh > PRUEBAS-ROJO-VERDE.txt
set -u

REPO="${REPO:-$(cd "$(dirname "$0")" && pwd)}"
BRANCH="bounty/pr14-fee-bump-deadline-verification"
FILES="test/feeBumpDeadline.test.ts test/helpers/simulatedChain.ts"

cd "$REPO" || exit 1

run_at() {
  local commit="$1" label="$2"
  git checkout -q "$commit"
  echo
  echo "################################################################################"
  echo "# $label"
  echo "# commit: $(git rev-parse HEAD)"
  echo "# $(git log --oneline -1)"
  echo "# node $(node -v) / npm $(npm -v)"
  echo "################################################################################"
  git checkout "$BRANCH" -- $FILES
  echo
  echo "--- npx vitest run test/feeBumpDeadline.test.ts ---"
  npx vitest run test/feeBumpDeadline.test.ts 2>&1 | grep -vE '^\{"level":30'
  echo
  echo "--- npm test (full suite) ---"
  npm test 2>&1 | grep -vE '^\{"level":30' | tail -25
  echo
  echo "--- npm run typecheck ---"
  npm run typecheck 2>&1 | tail -4
  echo
  echo "--- npm run build ---"
  npm run build 2>&1 | tail -4
}

run_at ea8e689 "RED  -- pre-fix commit ea8e689 (expect the new tests to FAIL)"
run_at 49d5276 "GREEN -- PR #14 merge 49d5276 (expect the new tests to PASS)"
run_at main "GREEN -- main a447820, includes PR #14 (expect the new tests to PASS)"

git checkout -q "$BRANCH"
git reset -q
echo
echo "# branch restored: $BRANCH"