#!/usr/bin/env bash
# Hot-restart DeepGemini.app daemon via LaunchAgent WITHOUT interrupting the running DSH Web UI / session.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/identity.sh
source "$ROOT/scripts/identity.sh"
GUI_DOMAIN="gui/$(id -u)"

"$ROOT/scripts/build-app.sh"

LOG="$HOME/Library/Logs/DeepGemini-reload.log"
mkdir -p "$(dirname "$LOG")"
perl -MPOSIX -e 'POSIX::setsid(); open STDIN, "</dev/null"; open STDOUT, ">", $ARGV[0] or open STDOUT, ">/dev/null"; open STDERR, ">&STDOUT"; shift @ARGV; exec @ARGV' -- "$LOG" bash -c '
  sleep 2
  exec /bin/bash "$@"
' _ "$ROOT/scripts/reload-agent.sh" "$GUI_DOMAIN" "$LABEL" "$PLIST_PATH" "$APP_BIN" &

echo "已安排在 2 秒后通过 LaunchAgent 热重启 DeepGemini.app，DSH Web 保持运行。接力日志见 $LOG"
