#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_WORLD_URL="https://github.com/google-research/android_world.git"
ANDROID_WORLD_COMMIT="55ddaf5edc6f6c25673aed343907d5b9dca66f84"
AVD="${BENCH_AVD:-AndroidWorldAvd}"
PORT_FILE="$HERE/.emulator-port"
BOOT_LIMIT_SEC=300

say() { printf '==> %s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

SDK=""
for dir in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do
  if [ -n "$dir" ] && [ -d "$dir" ]; then SDK="$dir"; break; fi
done

missing=0
need() { printf 'MISSING: %s\n' "$*" >&2; missing=1; }
if [ -z "$SDK" ]; then
  need "Android SDK. Install Android Studio from https://developer.android.com/studio, or set ANDROID_HOME."
else
  [ -x "$SDK/platform-tools/adb" ] || need "adb. In Android Studio, open SDK Manager > SDK Tools and install 'Android SDK Platform-Tools'."
  [ -x "$SDK/emulator/emulator" ] || need "the Android emulator. In Android Studio, open SDK Manager > SDK Tools and install 'Android Emulator'."
fi
command -v git >/dev/null || need "git. Install it from https://git-scm.com."
command -v uv >/dev/null || need "uv. Install it from https://docs.astral.sh/uv/getting-started/installation/."
command -v ffmpeg >/dev/null || need "ffmpeg. macOS: 'brew install ffmpeg'. Debian or Ubuntu: 'sudo apt install ffmpeg'."
command -v bun >/dev/null || need "bun. Install it from https://bun.sh."
[ "$missing" -eq 0 ] || fail "Install the missing tools, then run this command again."
ADB="$SDK/platform-tools/adb"
export ANDROID_HOME="$SDK"

create_avd() {
  local tools="$SDK/cmdline-tools/latest/bin" abi image
  case "$(uname -m)" in
    arm64 | aarch64) abi="arm64-v8a" ;;
    *) abi="x86_64" ;;
  esac
  image="system-images;android-33;google_apis;$abi"
  [ -x "$tools/avdmanager" ] || fail "The AVD '$AVD' does not exist, and avdmanager is missing. In Android Studio, open SDK Manager > SDK Tools and install 'Android SDK Command-line Tools (latest)'."
  if [ -z "${JAVA_HOME:-}" ]; then
    for dir in "/Applications/Android Studio.app/Contents/jbr/Contents/Home" "$HOME/android-studio/jbr" /opt/android-studio/jbr; do
      if [ -x "$dir/bin/java" ]; then export JAVA_HOME="$dir"; break; fi
    done
  fi
  if [ ! -d "$SDK/system-images/android-33/google_apis/$abi" ]; then
    say "Downloading the Android 13 (API 33) system image"
    "$tools/sdkmanager" --sdk_root="$SDK" "$image" </dev/null ||
      fail "The system image was not installed. If the licenses are not accepted, run '$tools/sdkmanager --licenses', then run this command again."
  fi
  say "Creating the AVD '$AVD' (Pixel 6, API 33)"
  echo no | "$tools/avdmanager" create avd --name "$AVD" --package "$image" --device pixel_6 >/dev/null
  local config="${ANDROID_AVD_HOME:-$HOME/.android/avd}/$AVD.avd/config.ini" settings
  settings="$(grep -vE '^(hw.keyboard|hw.ramSize|hw.cpu.ncore|hw.gpu.enabled|hw.gpu.mode) *=' "$config")"
  printf '%s\n' "$settings" hw.keyboard=yes hw.ramSize=2048 hw.cpu.ncore=4 hw.gpu.enabled=yes hw.gpu.mode=auto >"$config"
}

booted() { [ "$("$ADB" -s "$SERIAL" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; }
avd_on() { "$ADB" -s "emulator-$1" emu avd name 2>/dev/null | head -1 | tr -d '\r'; }
running_ports() { "$ADB" devices | sed -n 's/^emulator-\([0-9]*\)[[:space:]]*device$/\1/p'; }
port_used() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

choose_port() {
  local port
  RUNNING=""
  for port in $(running_ports); do
    if [ "$(avd_on "$port")" = "$AVD" ]; then CONSOLE_PORT="$port"; RUNNING=1; return; fi
  done
  if [ -n "${BENCH_CONSOLE_PORT:-}" ]; then
    CONSOLE_PORT="$BENCH_CONSOLE_PORT"
    ! port_used "$CONSOLE_PORT" || fail "Port $CONSOLE_PORT is in use. Set BENCH_CONSOLE_PORT to another even number from 5554 to 5682."
    return
  fi
  for port in $(seq 5554 2 5682); do
    if ! port_used "$port" && ! port_used "$((port + 1))" && ! port_used "$((port + 3000))"; then
      CONSOLE_PORT="$port"
      return
    fi
  done
  fail "There is no free emulator port."
}

start_emulator() {
  choose_port
  SERIAL="emulator-$CONSOLE_PORT"
  local grpc_port=$((CONSOLE_PORT + 3000)) waited=0
  if [ -z "$RUNNING" ]; then
    if ! "$SDK/emulator/emulator" -list-avds | grep -qx "$AVD"; then create_avd; fi
    say "Starting the emulator '$AVD' ($SERIAL)"
    local flags=(-no-window -no-audio)
    if [ -n "${BENCH_SHOW_EMULATOR:-}" ]; then flags=(-no-audio); fi
    nohup "$SDK/emulator/emulator" -avd "$AVD" -no-snapshot -grpc "$grpc_port" \
      -port "$CONSOLE_PORT" "${flags[@]}" >"$HERE/emulator.log" 2>&1 </dev/null &
  fi
  until booted; do
    [ "$waited" -lt "$BOOT_LIMIT_SEC" ] || fail "The emulator did not start in $BOOT_LIMIT_SEC s. See $HERE/emulator.log."
    sleep 2
    waited=$((waited + 2))
  done
  port_used "$grpc_port" || fail "The emulator '$AVD' runs without gRPC on port $grpc_port. Close it, then run this command again."
  echo "$CONSOLE_PORT" >"$PORT_FILE"
  say "Emulator: ready ($SERIAL)"
}

if [ "${1:-}" = "--emulator-only" ]; then
  start_emulator
  exit 0
fi

if [ ! -d "$HERE/android_world/.git" ]; then
  say "Cloning AndroidWorld"
  git clone --quiet "$ANDROID_WORLD_URL" "$HERE/android_world"
fi
if [ "$(git -C "$HERE/android_world" rev-parse HEAD)" != "$ANDROID_WORLD_COMMIT" ]; then
  git -C "$HERE/android_world" cat-file -e "$ANDROID_WORLD_COMMIT" 2>/dev/null ||
    git -C "$HERE/android_world" fetch --quiet origin
  git -C "$HERE/android_world" checkout --quiet "$ANDROID_WORLD_COMMIT"
fi
say "AndroidWorld: ${ANDROID_WORLD_COMMIT:0:12}"

PYTHON="$HERE/.venv/bin/python"
[ -x "$PYTHON" ] || uv venv --quiet --python 3.11 "$HERE/.venv"
uv pip install --quiet --python "$PYTHON" -r "$HERE/requirements.lock"
SITE="$("$PYTHON" -c 'import site; print(site.getsitepackages()[0])')"
echo "$HERE/android_world" >"$SITE/android_world.pth"
if [ ! -f "$HERE/android_world/android_world/task_evals/information_retrieval/proto/task_pb2.py" ]; then
  (cd "$HERE/android_world" && "$PYTHON" -W ignore setup.py -q generate_protos)
fi
say "Python packages: ready"

start_emulator
say "Checking the AndroidWorld apps. The first setup takes several minutes."
(cd "$HERE" && "$PYTHON" setup_apps.py 2>"$HERE/setup-apps.log") ||
  fail "$(tail -n 1 "$HERE/setup-apps.log") (log: $HERE/setup-apps.log)"
say "Setup is complete."
