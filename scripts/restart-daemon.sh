#!/usr/bin/env bash
# Hot-restart dsh-gemini-daemon WITHOUT interrupting the running DSH Web UI / session.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DAEMON_BIN="$ROOT/daemon/target/release/dsh-gemini-daemon"
LOG_FILE="/tmp/dsh-gemini-daemon.log"

echo "[dsh-gemini] Building release dsh-gemini-daemon..."
(cd "$ROOT/daemon" && cargo build --release)

OLD_PIDS="$(lsof -tiTCP:41936 -sTCP:LISTEN || pgrep -f "$DAEMON_BIN" || true)"

nohup bash -c '
  sleep 2
  if [[ -n "$1" ]]; then
    kill $1 2>/dev/null || true
    for _ in $(seq 1 30); do
      if ! lsof -tiTCP:41936 -sTCP:LISTEN >/dev/null 2>&1; then
        break
      fi
      sleep 0.3
    done
    kill -9 $1 2>/dev/null || true
  fi
  "$2" </dev/null >"$3" 2>&1 &
' _ "$OLD_PIDS" "$DAEMON_BIN" "$LOG_FILE" </dev/null >/dev/null 2>&1 &

echo "已安排在 2 秒后热重启 dsh-gemini-daemon（旧 PID: ${OLD_PIDS:-无}），DSH 会话不会中断。"
