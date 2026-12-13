#!/usr/bin/env bash
# Build the watchapp for every target platform (run in WSL / Linux / macOS with the
# Pebble SDK installed). Output: build/leggle.pbw
export PATH="$HOME/.local/bin:$PATH"
cd "$(dirname "$0")/.." || exit 1
pebble build 2>&1 | grep -vE "^\[ *[0-9]+/[0-9]+\]" | tail -${TAIL:-40}
exit ${PIPESTATUS[0]}
