#!/usr/bin/env bash
# Hot-restart DSH Gemini.app daemon WITHOUT interrupting the running DSH Web UI / session.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${DSH_GEMINI_APP_DIR:-$HOME/Applications}/DSH Gemini.app"

"$ROOT/scripts/build-app.sh"

OLD_PIDS="$(lsof -tiTCP:41936 -sTCP:LISTEN || pgrep -f "dsh-gemini-daemon" || true)"

perl -MPOSIX -e 'POSIX::setsid(); open STDIN, "</dev/null"; open STDOUT, ">/dev/null"; open STDERR, ">/dev/null"; exec @ARGV' -- bash -c '
  sleep 2
  if [[ -n "$1" ]]; then
    for pid in $1; do
      kill "$pid" 2>/dev/null || true
    done
    for _ in $(seq 1 30); do
      alive=0
      for pid in $1; do
        if kill -0 "$pid" 2>/dev/null; then
          alive=1
          break
        fi
      done
      if [[ "$alive" -eq 0 ]] && ! lsof -tiTCP:41936 -sTCP:LISTEN >/dev/null 2>&1; then
        break
      fi
      sleep 0.3
    done
    for pid in $1; do
      if kill -0 "$pid" 2>/dev/null; then
        kill -9 "$pid" 2>/dev/null || true
      fi
    done
  fi
  open -g -j -a "$2" --args --background
' _ "$OLD_PIDS" "$APP_PATH" &

echo "已安排在 2 秒后热重启 DSH Gemini.app（旧 PID: ${OLD_PIDS:-无}），DSH 会话不会中断。"
