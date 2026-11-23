#!/bin/bash
# PreToolUse: never run Convex data-mutating commands (even on dev).
# Block with exit 2; Claude must hand the command to the user instead.
input=$(cat)
tool=$(echo "$input" | jq -r '.tool_name // empty')
cmd=$(echo "$input" | jq -r '.tool_input.command // empty')

block() {
  cat >&2 <<MSG
BLOCKED: $1
Project rule: Claude must NEVER run Convex functions or data-changing commands, even on dev.
Do NOT retry or work around it. Instead, tell the user:
  1. The exact command to run (e.g. npx convex run <module>:<fn> '<json args>').
  2. WARNING: what it writes/changes, which tables, and whether it is reversible.
  3. Whether it targets dev or prod (add --prod only if intended) and any backup advice.
Then stop and let the user run it manually.
MSG
  exit 2
}

if [[ "$tool" == mcp__convex__* ]]; then
  case "$tool" in
    *__run|*__import*|*__envSet|*__envRemove) block "Convex MCP tool '$tool'" ;;
  esac
  exit 0
fi

[ "$tool" = "Bash" ] || exit 0

# convex run / import (npx convex, bunx convex, pnpm exec convex, node_modules/.bin/convex ...)
if echo "$cmd" | grep -Eq '(^|[^[:alnum:]_-])convex[[:space:]]+(run|import)([[:space:]]|$)'; then
  block "convex run/import executes functions or writes data: $cmd"
fi
# convex env set/remove changes deployment config
if echo "$cmd" | grep -Eq '(^|[^[:alnum:]_-])convex[[:space:]]+env[[:space:]]+(set|remove|unset)([[:space:]]|$)'; then
  block "convex env change: $cmd"
fi
# direct HTTP calls to a Convex deployment
if echo "$cmd" | grep -Eiq '(curl|wget|http)[^|;&]*\.convex\.(cloud|site)'; then
  block "direct HTTP call to a Convex deployment: $cmd"
fi
exit 0
