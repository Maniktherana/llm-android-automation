#!/usr/bin/env bash
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

case "${1:-smoke}" in
  smoke) tasks=--smoke ;;
  full) tasks=--all ;;
  *) echo "usage: $0 [full]" >&2; exit 2 ;;
esac
if [ -z "${DROIDPILOT_PROVIDER:-}" ] || [ -z "${DROIDPILOT_MODEL:-}" ]; then
  echo "ERROR: set DROIDPILOT_PROVIDER and DROIDPILOT_MODEL. See android-world/README.md." >&2
  exit 1
fi

"$here/setup.sh" || exit 1
"$here/.venv/bin/python" "$here/run.py" "$tasks"
status=$?
"$here/.venv/bin/python" "$here/score.py" || exit 1
exit "$status"
