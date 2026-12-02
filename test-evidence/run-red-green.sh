#!/usr/bin/env bash
# Red/green evidence for the PR #14 fee-bump deadline verification.
#
# Runs test/feeBumpDeadline.verify.test.ts (this branch's file, unmodified)
# against src/ at ea8e689 (pre-fix, expect RED) and 49d5276 (PR #14 merge,
# expect GREEN), in throwaway git worktrees. Requires `npm install` to have
# been run once in this checkout (node_modules is symlinked into each
# worktree; PR #14 changed no dependencies).
#
# Usage: bash test-evidence/run-red-green.sh
# Outputs: test-evidence/red-ea8e689.txt, test-evidence/green-49d5276.txt

set -u
cd "$(dirname "$0")/.." || exit 1
REPO="$PWD"
VITEST="$REPO/node_modules/.bin/vitest"
TMPDIR="${TMPDIR:-$REPO/.tmp-evidence}"
mkdir -p "$TMPDIR" test-evidence

if [ ! -x "$VITEST" ]; then
  echo "vitest not found at $VITEST - run npm install first" >&2
  exit 1
fi

run_at() {
  commit="$1"
  label="$2"
  out="$3"
  wt="$TMPDIR/wt-$label"
  git worktree remove --force "$wt" >/dev/null 2>&1 || true
  rm -rf "$wt"
  git worktree add --detach "$wt" "$commit" >/dev/null 2>&1 || {
    echo "worktree add failed for $commit" >&2
    return 1
  }
  mkdir -p "$wt/test/fixtures"
  cp "$REPO/test/feeBumpDeadline.verify.test.ts" "$wt/test/"
  cp "$REPO/test/fixtures/feeBumpCorpus.json" "$wt/test/fixtures/"
  ln -s "$REPO/node_modules" "$wt/node_modules"
  {
    echo "=== $label @ $commit ==="
    git -C "$wt" rev-parse HEAD
    echo "command: vitest run test/feeBumpDeadline.verify.test.ts"
    (cd "$wt" && TMPDIR="$TMPDIR" "$VITEST" run test/feeBumpDeadline.verify.test.ts 2>&1)
    echo "exit_code=$?"
  } | tee "$out"
  code=$(grep -o 'exit_code=[0-9]*' "$out" | tail -1 | cut -d= -f2)
  git worktree remove --force "$wt" >/dev/null 2>&1 || true
  return "${code:-1}"
}

run_at ea8e689 red test-evidence/red-ea8e689.txt
red_code=$?
run_at 49d5276 green test-evidence/green-49d5276.txt
green_code=$?

echo
echo "=== summary ==="
echo "ea8e689 (pre-fix) exit=$red_code  (non-zero expected: RED)"
echo "49d5276 (PR #14)  exit=$green_code (zero expected: GREEN)"
grep -h "Tests " test-evidence/red-ea8e689.txt test-evidence/green-49d5276.txt || true

if [ "$red_code" -ne 0 ] && [ "$green_code" -eq 0 ]; then
  echo "RED/GREEN PROOF OK"
  exit 0
fi
echo "RED/GREEN PROOF FAILED" >&2
exit 1
