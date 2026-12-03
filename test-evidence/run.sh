#!/usr/bin/env bash
# Runs the fee-bump tests (test/feeBump.test.ts + test/helpers/sim*.ts) against
# the kit's source at several commits and saves the output here.
#
#   test-evidence/run.sh [ref ...]     default: ea8e689 49d5276 a447820
#
# For each ref it checks out that commit's src/ into a temporary git worktree,
# copies in this branch's test files, links this checkout's node_modules
# (package.json and the lockfile are unchanged between ea8e689 and main), and
# runs vitest. No network and no keys are used. Expected result: every test
# fails on ea8e689 (before PR #14) and passes on 49d5276 (PR #14) and later.
set -uo pipefail

root="$(git rev-parse --show-toplevel)"
out="$root/test-evidence"
refs=("$@")
[ ${#refs[@]} -eq 0 ] && refs=(ea8e689 49d5276 a447820)
tests=(test/feeBump.test.ts test/helpers/simChain.ts test/helpers/simLogger.ts)

for ref in "${refs[@]}"; do
  sha="$(git -C "$root" rev-parse --short=7 "$ref^{commit}")"
  tmp="$(mktemp -d)"
  git -C "$root" worktree add --quiet --detach "$tmp" "$sha"
  for f in "${tests[@]}"; do mkdir -p "$tmp/$(dirname "$f")"; cp "$root/$f" "$tmp/$f"; done
  ln -s "$root/node_modules" "$tmp/node_modules"
  log="$out/feeBump-$sha.txt"
  {
    echo "# fee-bump tests against $sha ($(git -C "$root" log -1 --format='%h %s' "$sha"))"
    echo "# src/ from $sha; tests from $(git -C "$root" rev-parse --short=7 HEAD) (this branch)"
    echo "# node $(node --version), $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo
  } > "$log"
  (cd "$tmp" && npx vitest run test/feeBump.test.ts --reporter=verbose --no-color) >> "$log" 2>&1
  echo "exit code: $?" >> "$log"
  git -C "$root" worktree remove --force "$tmp"
  echo "$sha: $(grep -E '^ +Tests ' "$log" | sed 's/^ *//') -> $log"
done
