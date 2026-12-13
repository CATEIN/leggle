#!/usr/bin/env bash
# Emulator helpers (run in WSL / Linux / macOS with the Pebble SDK).
#   tools/emu.sh install flint          build is not rerun; installs build/leggle.pbw
#   tools/emu.sh shot flint name        screenshot -> build/shots/<platform>_<name>.png
#   tools/emu.sh press flint down down select
#   tools/emu.sh hold flint select      long press
#   tools/emu.sh logs flint             follow watch + PebbleKit JS logs
export PATH="$HOME/.local/bin:$PATH"
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here" || exit 1
cmd=$1; p=$2; shift 2
case "$cmd" in
  install)
    for attempt in 1 2 3 4 5; do
      pebble install --emulator "$p" build/leggle.pbw 2>&1 | grep -q "App install succeeded" && { echo installed; exit 0; }
      sleep 5
    done
    echo "install failed"; exit 1 ;;
  shot)
    mkdir -p build/shots
    pebble screenshot --emulator "$p" --no-open "build/shots/${p}_$1.png" >/dev/null 2>&1 && echo "build/shots/${p}_$1.png" ;;
  press)
    for b in "$@"; do pebble emu-button --emulator "$p" click "$b" >/dev/null 2>&1; sleep 0.4; done ;;
  hold)
    pebble emu-button --emulator "$p" --duration 1000 click "$1" >/dev/null 2>&1 ;;
  logs)
    pebble logs --emulator "$p" ;;
  *) echo "unknown command $cmd"; exit 1 ;;
esac
