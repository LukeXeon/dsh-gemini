#!/usr/bin/env bash
# Hot-restart dsh-gemini-daemon WITHOUT interrupting the running DSH Web UI / session.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DAEMON_BIN="$ROOT/daemon/target/release/dsh-gemini-daemon"
LOG_FILE="/tmp/dsh-gemini-daemon.log"

echo "[dsh-gemini] Building release dsh-gemini-daemon..."
(cd "$ROOT/daemon" && cargo build --release)

OLD_PIDS="$(pgrep -f "$DAEMON_BIN" || true)"

nohup bash -c '
  sleep 2
  if [[ -n "$1" ]]; then
    kill $1 2>/dev/null || true
    sleep 0.5
  fi
  "$2" >"$3" 2>&1 &
' _ "$OLD_PIDS" "$DAEMON_BIN" "$LOG_FILE" >/dev/null 2>&1 &

echo "已安排在 2 秒后热重启 dsh-gemini-daemon（旧 PID: ${OLD_PIDS:-无}），DSH 会话不会中断。"
