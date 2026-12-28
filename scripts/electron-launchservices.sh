#!/bin/bash
# Development only: starts node_modules' Electron.app through LaunchServices
# instead of exec'ing its binary, for features macOS grants to apps only.
#
# electron-vite spawns Electron's binary directly, and macOS then sees a bare
# process named "Electron", not the app com.github.Electron: ActivityKit
# refuses its Live Activity ("App does not exist"). Through `open` it is the
# app. Use it as electron-vite's Electron:
#
#   ELECTRON_EXEC_PATH="$PWD/scripts/electron-launchservices.sh" npm run dev:electron
#
# Everything electron-vite gives the child comes along: the environment (as
# --env), the arguments (relative paths made absolute, since the app starts
# in /) and the output (through a log this script follows). Stopping this
# script stops the app. See docs/live-activity.md.

set -euo pipefail

ELECTRON_APP="$(cd "$(dirname "$0")/.." && pwd)/node_modules/electron/dist/Electron.app"
LOG="$(mktemp -t electron-launchservices)"

ARGS=()
for arg in "$@"; do
  if [ "$arg" = "." ] || [ -e "$arg" ]; then ARGS+=("$(cd "$arg" 2>/dev/null && pwd || echo "$PWD/$arg")"); else ARGS+=("$arg"); fi
done

ENV_ARGS=()
while IFS= read -r -d '' entry; do
  case "$entry" in
    _=*|PWD=*|OLDPWD=*|SHLVL=*|TERM_SESSION_ID=*) ;;
    *) ENV_ARGS+=(--env "$entry") ;;
  esac
done < <(env -0)

tail -n +1 -F "$LOG" 2>/dev/null &
TAIL_PID=$!

# -n: a new instance even when another Electron.app runs; -W: wait for it.
open -n -W -a "$ELECTRON_APP" --stdout "$LOG" --stderr "$LOG" "${ENV_ARGS[@]}" --args "${ARGS[@]}" &
OPEN_PID=$!

stop() {
  # The app is LaunchServices' child, not ours: find it by its arguments.
  pkill -TERM -f "$ELECTRON_APP/Contents/MacOS/Electron ${ARGS[0]}" 2>/dev/null || true
  kill "$TAIL_PID" 2>/dev/null || true
}
trap 'stop; exit 0' INT TERM

wait "$OPEN_PID" || true
kill "$TAIL_PID" 2>/dev/null || true
rm -f "$LOG"
