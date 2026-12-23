#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pi="$here/../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"

if [[ ! -f "$pi" ]]; then
  echo "error: pi is not installed. Run: bun install" >&2
  exit 1
fi

options=(
  --no-extensions --extension "$here/index.ts"
  --no-builtin-tools --no-mcp
  --no-skills --append-system-prompt "$here/skills/droidpilot/SKILL.md"
  --no-context-files --no-prompt-templates --no-themes --no-approve
)
[[ -n "${DROIDPILOT_PROVIDER:-}" ]] && options+=(--provider "$DROIDPILOT_PROVIDER")
[[ -n "${DROIDPILOT_MODEL:-}" ]] && options+=(--model "$DROIDPILOT_MODEL")
[[ -n "${DROIDPILOT_THINKING:-}" ]] && options+=(--thinking "$DROIDPILOT_THINKING")

export PI_SKIP_VERSION_CHECK=1
exec node "$pi" "${options[@]}" "$@"
