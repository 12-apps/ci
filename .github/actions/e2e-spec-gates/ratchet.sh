#!/usr/bin/env bash
# Shrink-only + touch-must-fix ratchet over an e2e exceptions file.
# Usage: ratchet.sh coverage|content
# Env: EXCEPTIONS_FILE, BASE_REF (a branch name on `origin`), and optionally
# SKIP_FETCH=1 when the checkout already holds origin/$BASE_REF (a local
# pre-push). Moved from quality.yml's two "Enforce exceptions ratchet" steps
# (FUT-6116); the behaviour is unchanged.
set -eo pipefail
mode="${1:-}"
case "$mode" in
  coverage|content) ;;
  *) echo "::error::ratchet.sh: expected 'coverage' or 'content', got '$mode'"; exit 2 ;;
esac
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -z "$EXCEPTIONS_FILE" ] || [ ! -f "$EXCEPTIONS_FILE" ]; then
  echo "No $EXCEPTIONS_FILE — nothing to ratchet."
  exit 0
fi
if [ "${SKIP_FETCH:-}" != "1" ]; then
  git fetch --no-tags origin "$BASE_REF"
fi
merge_base="$(git merge-base "origin/$BASE_REF" HEAD)" || {
  echo "::error::Could not compute merge-base with origin/$BASE_REF"
  exit 1
}
# Distinguish "absent at base" (BASE_EXISTED=0 → this PR establishes the
# initial grandfather baseline, so shrink-only must NOT reject the seeded
# entries) from "present at base" (BASE_EXISTED=1 → enforce shrink-only).
base_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/e2e-$mode-base.XXXXXX")"
trap 'rm -rf "$base_dir"' EXIT
base_json="$base_dir/base.json"
if git show "$merge_base:$EXCEPTIONS_FILE" > "$base_json" 2>/dev/null; then
  BASE_EXISTED=1
else
  echo "[]" > "$base_json"
  BASE_EXISTED=0
fi
BASE_JSON="$base_json" BASE_EXISTED="$BASE_EXISTED" HEAD_FILE="$EXCEPTIONS_FILE" MERGE_BASE="$merge_base" \
  node "$here/$mode-ratchet.cjs"
