#!/usr/bin/env bash
# Quick helper to show/hide/toggle/status Gemini.app via dsh-gemini-daemon.
set -euo pipefail

BASE_URL="${DSH_GEMINI_URL:-http://127.0.0.1:41936}"
CMD="${1:-toggle}"

case "$CMD" in
  show)
    curl -sf -X POST "$BASE_URL/window" -H 'content-type: application/json' -d '{"show":true}' >/dev/null
    echo "Gemini 窗口已显示"
    ;;
  hide)
    curl -sf -X POST "$BASE_URL/window" -H 'content-type: application/json' -d '{"show":false}' >/dev/null
    echo "Gemini 窗口已隐藏并停放到右下角 1px"
    ;;
  toggle)
    HIDDEN="$(curl -sf "$BASE_URL/health" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.showWindow ? "false" : "true")')"
    curl -sf -X POST "$BASE_URL/window" -H 'content-type: application/json' -d "{\"show\":$HIDDEN}" >/dev/null
    if [[ "$HIDDEN" == "true" ]]; then
      echo "Gemini 窗口已显示"
    else
      echo "Gemini 窗口已隐藏并停放到右下角 1px"
    fi
    ;;
  status)
    curl -sf "$BASE_URL/health" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(JSON.stringify({ phase: d.phase, running: d.running, hidden: d.hidden, showWindow: d.showWindow, currentModel: d.currentModel, models: d.models }, null, 2))'
    ;;
  restart)
    curl -sf -X POST "$BASE_URL/restart" >/dev/null
    echo "已触发 Gemini.app 重启"
    ;;
  *)
    echo "Usage: $0 [show|hide|toggle|status|restart]" >&2
    exit 1
    ;;
esac
