#!/bin/bash
# Stop: if code changed this session, run format, lint, typecheck.
# On failure exit 2 so Claude sees the output and fixes it.
input=$(cat)
sid=$(echo "$input" | jq -r '.session_id // "default"')
marker="${TMPDIR:-/tmp}/claude-needs-check-$sid"

[ -f "$marker" ] || exit 0
cd "$CLAUDE_PROJECT_DIR" || exit 0
rm -f "$marker"

fail=0
for script in format lint typecheck; do
  out=$(npm run "$script" 2>&1) || {
    echo "npm run $script FAILED:" >&2
    echo "$out" | tail -n 60 >&2
    fail=1
  }
done

if [ "$fail" -eq 1 ]; then
  # re-arm so next stop re-checks after the fix
  touch "$marker"
  exit 2
fi
exit 0
