#!/bin/bash
# PostToolUse: flag session as having code changes.
sid=$(jq -r '.session_id // "default"')
touch "${TMPDIR:-/tmp}/claude-needs-check-$sid"
