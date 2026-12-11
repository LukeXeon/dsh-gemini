#!/usr/bin/env bash
# Hot-restart DSH Gemini.app daemon via LaunchAgent WITHOUT interrupting the running DSH Web UI / session.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${DSH_GEMINI_APP_DIR:-/Applications}/DSH Gemini.app"
LABEL="io.dsh.gemini-daemon"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
GUI_DOMAIN="gui/$(id -u)"

"$ROOT/scripts/build-app.sh"

CURRENT_UID="$(id -u)"
OLD_PIDS="$(pgrep -u "$CURRENT_UID" -x "dsh-gemini-daemon" || true)"

perl -MPOSIX -e 'POSIX::setsid(); open STDIN, "</dev/null"; open STDOUT, ">/dev/null"; open STDERR, ">/dev/null"; exec @ARGV' -- bash -c '
  sleep 2
  GUI_DOMAIN="$1"
  LABEL="$2"
  PLIST_PATH="$3"
  OLD_PIDS="$4"
  APP_PATH="$5"

  is_daemon_pid() {
    local comm
    comm="$(ps -p "$1" -o comm= 2>/dev/null || true)"
    [[ "${comm##*/}" == "dsh-gemini-daemon" ]]
  }

  launchctl bootout "${GUI_DOMAIN}/${LABEL}" 2>/dev/null || true
  if [[ -n "$OLD_PIDS" ]]; then
    for pid in $OLD_PIDS; do
      if is_daemon_pid "$pid"; then
        kill "$pid" 2>/dev/null || true
      fi
    done
    for _ in $(seq 1 30); do
      alive=0
      for pid in $OLD_PIDS; do
        if kill -0 "$pid" 2>/dev/null && is_daemon_pid "$pid"; then
          alive=1
          break
        fi
      done
      if [[ "$alive" -eq 0 ]]; then
        break
      fi
      sleep 0.3
    done
    for pid in $OLD_PIDS; do
      if kill -0 "$pid" 2>/dev/null && is_daemon_pid "$pid"; then
        kill -9 "$pid" 2>/dev/null || true
      fi
    done
  fi

  launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH" 2>/dev/null || true
  launchctl kickstart -k "${GUI_DOMAIN}/${LABEL}" 2>/dev/null || open -g -j -a "$APP_PATH" --args --background
' _ "$GUI_DOMAIN" "$LABEL" "$PLIST_PATH" "$OLD_PIDS" "$APP_PATH" &

echo "已安排在 2 秒后通过 LaunchAgent 热重启 DSH Gemini.app（旧 PID: ${OLD_PIDS:-无}），DSH 会话不会中断。"
