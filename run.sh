#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

usage() {
  cat <<'TEXT'
usage:
  ./run.sh                      run the quick tasks on your emulator and print a score table
  ./run.sh "<goal>"             let the agent do one goal on your emulator
  ./run.sh android-world        set up AndroidWorld, run its five-task smoke test, print the scores
  ./run.sh android-world full   run all 116 AndroidWorld tasks (run it again to resume)
  ./run.sh test                 unit tests and typecheck; no emulator and no API key

environment:
  one API key: OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY or OPENROUTER_API_KEY
  DROIDPILOT_PROVIDER and DROIDPILOT_MODEL choose any other pi provider and model
  DROIDPILOT_SERIAL names the device; a physical phone is used only when it is named here
TEXT
}

say() { printf '==> %s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

install_dependencies() {
  command -v bun >/dev/null || fail "bun is missing. Install it: curl -fsSL https://bun.sh/install | bash"
  bun install --frozen-lockfile --silent || fail "the dependencies were not installed. Try: bun install"
}

choose_model() {
  command -v node >/dev/null || fail "Node.js is missing. Install version 22.19 or later from https://nodejs.org"
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' \
    || fail "Node.js $(node --version) is too old. Install version 22.19 or later from https://nodejs.org"

  if [[ -z "${DROIDPILOT_PROVIDER:-}" && -z "${DROIDPILOT_MODEL:-}" ]]; then
    if [[ -n "${OPENAI_API_KEY:-}" ]]; then DROIDPILOT_PROVIDER=openai DROIDPILOT_MODEL=gpt-6-luna
    elif [[ -n "${ANTHROPIC_API_KEY:-}" ]]; then DROIDPILOT_PROVIDER=anthropic DROIDPILOT_MODEL=claude-sonnet-5-5
    elif [[ -n "${GEMINI_API_KEY:-}" ]]; then DROIDPILOT_PROVIDER=google DROIDPILOT_MODEL=gemini-3.8-flash
    elif [[ -n "${OPENROUTER_API_KEY:-}" ]]; then DROIDPILOT_PROVIDER=openrouter DROIDPILOT_MODEL=openai/gpt-6-luna
    else fail "no model API key is set. Set one, for example: export OPENAI_API_KEY=<your key>"
    fi
  fi
  [[ -n "${DROIDPILOT_PROVIDER:-}" && -n "${DROIDPILOT_MODEL:-}" ]] \
    || fail "set both variables, for example: export DROIDPILOT_PROVIDER=openai DROIDPILOT_MODEL=gpt-6-luna"
  export DROIDPILOT_PROVIDER DROIDPILOT_MODEL
  node node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js auth check --provider "$DROIDPILOT_PROVIDER" >/dev/null 2>&1 \
    || fail "pi has no API key for the provider '$DROIDPILOT_PROVIDER'. Set the key variable of that provider. The names are in node_modules/@earendil-works/pi-coding-agent/docs/providers.md"
  say "model: $DROIDPILOT_PROVIDER/$DROIDPILOT_MODEL"
}

find_sdk() {
  local dir
  for dir in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do
    if [[ -n "$dir" && -x "$dir/platform-tools/adb" ]]; then
      export ANDROID_HOME="$dir"
      adb="$dir/platform-tools/adb"
      return
    fi
  done
  fail "the Android SDK was not found. Install Android Studio from https://developer.android.com/studio, or run: export ANDROID_HOME=<sdk folder>"
}

running_emulator() { "$adb" devices | awk '$1 ~ /^emulator-/ && $2 == "device" { print $1; exit }'; }

choose_device() {
  find_sdk
  if [[ -z "${DROIDPILOT_SERIAL:-}" ]]; then
    DROIDPILOT_SERIAL="$(running_emulator)"
    [[ -n "$DROIDPILOT_SERIAL" ]] || boot_emulator
  fi
  export DROIDPILOT_SERIAL
  [[ "$("$adb" -s "$DROIDPILOT_SERIAL" get-state 2>/dev/null)" == device ]] \
    || fail "the device $DROIDPILOT_SERIAL is not connected. See the connected devices with: $adb devices"
  say "device: $DROIDPILOT_SERIAL"
}

boot_emulator() {
  local emulator="$ANDROID_HOME/emulator/emulator" log avd pid second
  [[ -x "$emulator" ]] || fail "no emulator is running and the Android Emulator is not installed. In Android Studio, open SDK Manager > SDK Tools and install it."
  avd="$("$emulator" -list-avds 2>/dev/null | grep -E '^[A-Za-z0-9._-]+$' | head -n 1 || true)"
  [[ -n "$avd" ]] || fail "you have no virtual device. In Android Studio, open Device Manager and create one."
  log="$(mktemp)"
  say "starting the emulator $avd (log: $log)"
  nohup "$emulator" -avd "$avd" -no-snapshot-save >"$log" 2>&1 &
  pid=$!
  for ((second = 0; second < 240; second += 2)); do
    kill -0 "$pid" 2>/dev/null || fail "the emulator stopped: $(tail -n 2 "$log")"
    DROIDPILOT_SERIAL="$(running_emulator)"
    if [[ -n "$DROIDPILOT_SERIAL" && "$("$adb" -s "$DROIDPILOT_SERIAL" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]]; then
      return
    fi
    sleep 2
  done
  fail "the emulator $avd did not start in 4 minutes. See $log"
}

case "${1:-}" in
  -h | --help) usage; exit ;;
  test)
    install_dependencies
    bun run typecheck
    exec bun run test
    ;;
  android-world)
    [[ $# -le 2 && "${2:-full}" == full ]] || { usage >&2; exit 2; }
    install_dependencies
    choose_model
    exec android-world/bench.sh "${@:2}"
    ;;
  "")
    install_dependencies
    choose_model
    choose_device
    exec bun pi-extension/tasks/run.ts --serial "$DROIDPILOT_SERIAL"
    ;;
  *" "*)
    [[ $# -eq 1 ]] || fail "put the whole goal in one pair of quotes"
    install_dependencies
    choose_model
    choose_device
    exec pi-extension/pi.sh "$1"
    ;;
  *) echo "error: unknown command '$1'" >&2; usage >&2; exit 2 ;;
esac
