#!/usr/bin/env bash
# Quick helper to show/hide/toggle/status Gemini.app via dsh-gemini-daemon.
set -euo pipefail

BASE_URL="${DSH_GEMINI_URL:-http://127.0.0.1:41936}"
CMD="${1:-toggle}"
TOKEN="${DSH_GEMINI_DAEMON_TOKEN:-}"
if [[ -z "$TOKEN" && -f "$HOME/.dsh-gemini/daemon.token" ]]; then
  TOKEN="$(tr -d '[:space:]' < "$HOME/.dsh-gemini/daemon.token")"
fi

AUTH_ARGS=()
if [[ -n "$TOKEN" ]]; then
  AUTH_ARGS=(-H "Authorization: Bearer $TOKEN")
fi

case "$CMD" in
  show)
    curl -sf -X POST "${AUTH_ARGS[@]}" "$BASE_URL/window" -H 'content-type: application/json' -d '{"show":true}' >/dev/null
    echo "Gemini 窗口已显示"
    ;;
  hide)
    curl -sf -X POST "${AUTH_ARGS[@]}" "$BASE_URL/window" -H 'content-type: application/json' -d '{"show":false}' >/dev/null
    echo "Gemini 窗口已隐藏至后台虚拟显示器"
    ;;
  toggle)
    NEXT_SHOW="$(curl -sf "${AUTH_ARGS[@]}" "$BASE_URL/health" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.showWindow ? "false" : "true")')"
    curl -sf -X POST "${AUTH_ARGS[@]}" "$BASE_URL/window" -H 'content-type: application/json' -d "{\"show\":$NEXT_SHOW}" >/dev/null
    if [[ "$NEXT_SHOW" == "true" ]]; then
      echo "Gemini 窗口已显示"
    else
      echo "Gemini 窗口已隐藏至后台虚拟显示器"
    fi
    ;;
  status)
    curl -sf "${AUTH_ARGS[@]}" "$BASE_URL/health" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(JSON.stringify({ phase: d.phase, running: d.running, hidden: d.hidden, showWindow: d.showWindow, virtualDisplay: d.virtualDisplay, currentModel: d.currentModel, models: d.models }, null, 2))'
    ;;
  restart)
    curl -sf -X POST "${AUTH_ARGS[@]}" "$BASE_URL/restart" >/dev/null
    echo "已触发 Gemini.app 重启"
    ;;
  *)
    echo "Usage: $0 [show|hide|toggle|status|restart]" >&2
    exit 1
    ;;
esac
