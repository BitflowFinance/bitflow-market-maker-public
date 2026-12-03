#!/usr/bin/env bash
# Reproduces the red/green evidence for test/feeBumpDeadline.sim.test.ts.
# Runs the same test file against the pre-fix commit, the PR #14 merge and the
# current branch. Offline once node_modules is installed (npm ci); the tests
# stub fetch and assert it is never called.
set -u
cd "$(git rev-parse --show-toplevel)"
OUT=bounty-evidence
TEST=test/feeBumpDeadline.sim.test.ts
SUM=$(sha256sum "$TEST" | cut -d' ' -f1)
TMP=$(mktemp -d)
export LOG_LEVEL=silent

header() {
  echo "# commit: $1 ($(git rev-parse "$1"))"
  echo "# test file: $TEST sha256=$SUM"
  echo "# node: $(node -v)  vitest: $(npx vitest --version)"
  echo "# command: LOG_LEVEL=silent npx vitest run $TEST --reporter=verbose"
  echo
}

run_at() { # commit label
  local dir="$TMP/$1"
  git worktree add -q --detach "$dir" "$1"
  ln -s "$PWD/node_modules" "$dir/node_modules"
  cp "$TEST" "$dir/$TEST"
  { header "$1"; (cd "$dir" && npx vitest run "$TEST" --reporter=verbose 2>&1); echo "# exit code: $?"; } \
    | sed -E 's/[0-9]+ms//g; s/[[:space:]]+$//' > "$OUT/$2.txt"
  git worktree remove --force "$dir"
}

run_at ea8e689 ea8e689-before-fix-RED
run_at 49d5276 49d5276-pr14-merge-GREEN

HEAD_SHA=$(git rev-parse --short HEAD)
{ header HEAD; npx vitest run "$TEST" --reporter=verbose 2>&1; echo "# exit code: $?"; } \
  | sed -E 's/[0-9]+ms//g; s/[[:space:]]+$//' > "$OUT/branch-head-GREEN.txt"
{ echo "# branch head on main a447820: npm test, npm run typecheck, npm run build"; echo;
  npm test 2>&1; echo "# npm test exit code: $?"; echo;
  npm run typecheck 2>&1; echo "# typecheck exit code: $?"; echo;
  npm run build 2>&1; echo "# build exit code: $?"; } | sed -E 's/[0-9]+ms//g; s/[[:space:]]+$//' > "$OUT/branch-head-full-suite.txt"
rm -rf "$TMP"
echo "wrote $OUT/*.txt (test sha256=$SUM, head=$HEAD_SHA)"
