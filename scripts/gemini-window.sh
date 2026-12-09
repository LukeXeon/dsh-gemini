#!/usr/bin/env bash
# Quick helper to show/hide/toggle/status/restart Gemini.app via native XPC (`dsh-gemini-daemon ctl`).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_BIN="${DSH_GEMINI_APP_DIR:-/Applications}/DSH Gemini.app/Contents/MacOS/dsh-gemini-daemon"
if [[ ! -x "$APP_BIN" ]]; then
  APP_BIN="$ROOT/target/release/dsh-gemini-daemon"
fi
if [[ ! -x "$APP_BIN" ]]; then
  echo "[dsh-gemini] 错误：找不到 dsh-gemini-daemon 可执行文件，请先运行 ./scripts/build-app.sh。" >&2
  exit 1
fi

CMD="${1:-toggle}"
case "$CMD" in
  show)
    "$APP_BIN" ctl window show >/dev/null
    echo "Gemini 窗口已显示"
    ;;
  hide)
    "$APP_BIN" ctl window hide >/dev/null
    echo "Gemini 窗口已隐藏至后台虚拟显示器"
    ;;
  toggle)
    OUT="$("$APP_BIN" ctl window toggle)"
    if echo "$OUT" | grep -q '"showWindow":true'; then
      echo "Gemini 窗口已显示"
    else
      echo "Gemini 窗口已隐藏至后台虚拟显示器"
    fi
    ;;
  status)
    "$APP_BIN" ctl window status
    ;;
  restart)
    "$APP_BIN" ctl restart >/dev/null
    echo "已触发 Gemini.app 重启"
    ;;
  panel)
    "$APP_BIN" ctl panel >/dev/null
    echo "已唤起 DSH Gemini 控制面板"
    ;;
  health)
    "$APP_BIN" ctl health
    ;;
  *)
    echo "Usage: $0 [show|hide|toggle|status|restart|panel|health]" >&2
    exit 1
    ;;
esac
