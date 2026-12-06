#!/usr/bin/env bash
# Runs test/feeBumpSimChain.test.ts against the pre-fix commit, the fix merge and
# main. Offline: no network, no signing (signing/broadcast/status are simulated).
set -euo pipefail
root=$(git rev-parse --show-toplevel)
test_file="$root/test/feeBumpSimChain.test.ts"
for c in ea8e689 49d5276 a447820; do
  wt=$(mktemp -d)
  git -C "$root" worktree add -q "$wt" "$c"
  ln -s "$root/node_modules" "$wt/node_modules"
  cp "$test_file" "$wt/test/"
  echo "== $c"
  (cd "$wt" && npx vitest run test/feeBumpSimChain.test.ts) || true
  git -C "$root" worktree remove --force "$wt"
done
