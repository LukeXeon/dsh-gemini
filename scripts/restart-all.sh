#!/usr/bin/env bash
# Self-hosting relay restart: rebuild DSH Gemini.app + plugin first, then detach and smoothly
# restart both DSH Gemini.app (via LaunchAgent XPC) and `dsh web` after 2s so the current agent turn can finish cleanly.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${DSH_GEMINI_APP_DIR:-/Applications}/DSH Gemini.app"
LABEL="io.dsh.gemini-daemon"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
GUI_DOMAIN="gui/$(id -u)"
DSH_LOG="/tmp/dsh-gemini-web.log"
RESTART_LOG="/tmp/dsh-gemini-restart.log"

# Pre-flight check: ensure the new `dsh web` process will have write access to ~/.dsh
# BEFORE stopping the currently running instance.
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
if [[ -d "$DSH_HOME_DIR" ]]; then
  PROBE_FILE="$DSH_HOME_DIR/.dsh-gemini-restart-probe.$$"
  if ! (: > "$PROBE_FILE") 2>/dev/null; then
    echo "[dsh-gemini] 错误：当前执行环境无权写入 $DSH_HOME_DIR（处于受限文件沙箱模式）。" >&2
    echo "[dsh-gemini] 请在调用 DSH bash 工具时传入 sandbox_permissions=\"danger-full-access\"，或在系统终端运行本脚本。当前服务未中断。" >&2
    exit 1
  fi
  rm -f "$PROBE_FILE"
fi

if [[ "${1:-}" == "--plugin-only" ]]; then
  echo "[dsh-gemini] 1/2 Skipping DSH Gemini.app rebuild (--plugin-only)..."
else
  echo "[dsh-gemini] 1/2 Building standalone DSH Gemini.app..."
  "$ROOT/scripts/build-app.sh"
fi

echo "[dsh-gemini] 2/2 Building DSH plugin..."
(cd "$ROOT/plugin" && pnpm build)

find_dsh_web_pids() {
  local pid cmd
  for pid in $(lsof -tiTCP:3080 -sTCP:LISTEN 2>/dev/null || true); do
    cmd="$(ps -p "$pid" -o comm= 2>/dev/null || true)"
    if [[ "$cmd" == *node* || "$cmd" == *dsh* ]]; then
      printf '%s\n' "$pid"
    fi
  done
}

OLD_DAEMON_PIDS="$(pgrep -x "dsh-gemini-daemon" || true)"
OLD_DSH_PIDS="$(find_dsh_web_pids)"

# Detect the working directory of the running `dsh web` process so `pnpm dsh web` restarts cleanly.
DSH_CWD="${DSH_REPO_DIR:-}"
if [[ -z "$DSH_CWD" && -n "$OLD_DSH_PIDS" ]]; then
  FIRST_DSH_PID="$(printf '%s\n' "$OLD_DSH_PIDS" | head -n 1)"
  DSH_CWD="$(lsof -a -p "$FIRST_DSH_PID" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1 || true)"
fi
if [[ -z "$DSH_CWD" && -d "$(dirname "$ROOT")/deepseek-harness" ]]; then
  DSH_CWD="$(dirname "$ROOT")/deepseek-harness"
fi
DSH_CWD="${DSH_CWD:-$ROOT}"

DELAY_SECS="${DSH_RESTART_DELAY_SECS:-2}"

perl -MPOSIX -e 'POSIX::setsid(); open STDIN, "</dev/null"; open STDOUT, ">", $ARGV[0] or open STDOUT, ">/dev/null"; open STDERR, ">&STDOUT"; shift @ARGV; exec @ARGV' -- "$RESTART_LOG" bash -c '
  OLD_DAEMON_PIDS="$1"
  OLD_DSH_PIDS="$2"
  APP_PATH="$3"
  ENSURE_BUNDLE="$4"
  DSH_LOG="$5"
  DSH_CWD="$6"
  DELAY_SECS="$7"
  GUI_DOMAIN="$8"
  LABEL="$9"
  PLIST_PATH="${10}"
  APP_BIN="${APP_PATH}/Contents/MacOS/dsh-gemini-daemon"

  find_web_pids() {
    local pid cmd
    for pid in $(lsof -tiTCP:3080 -sTCP:LISTEN 2>/dev/null || true); do
      cmd="$(ps -p "$pid" -o comm= 2>/dev/null || true)"
      if [[ "$cmd" == *node* || "$cmd" == *dsh* ]]; then
        printf "%s\n" "$pid"
      fi
    done
  }

  echo "[dsh-gemini-restart] $(date "+%Y-%m-%d %H:%M:%S") scheduled relay sleeping ${DELAY_SECS}s..."
  sleep "$DELAY_SECS"
  echo "[dsh-gemini-restart] stopping old daemon ($OLD_DAEMON_PIDS) and dsh web ($OLD_DSH_PIDS)..."
  launchctl bootout "${GUI_DOMAIN}/${LABEL}" 2>/dev/null || true
  for pid in $OLD_DAEMON_PIDS $OLD_DSH_PIDS; do
    kill "$pid" 2>/dev/null || true
  done
  for _ in $(seq 1 35); do
    alive=0
    for pid in $OLD_DAEMON_PIDS $OLD_DSH_PIDS; do
      if kill -0 "$pid" 2>/dev/null; then
        alive=1
        break
      fi
    done
    d_up="$(pgrep -x "dsh-gemini-daemon" || true)"
    w_up="$(find_web_pids)"
    if [[ "$alive" -eq 0 && -z "$d_up" && -z "$w_up" ]]; then
      break
    fi
    sleep 0.3
  done
  for pid in $OLD_DAEMON_PIDS $OLD_DSH_PIDS $(pgrep -x "dsh-gemini-daemon" || true) $(find_web_pids); do
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
    fi
  done
  sleep 0.3

  echo "[dsh-gemini-restart] bootstrapping LaunchAgent ${LABEL} (${PLIST_PATH})..."
  launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH" 2>/dev/null || true
  launchctl kickstart -k "${GUI_DOMAIN}/${LABEL}" 2>/dev/null || open -g -j -a "$APP_PATH" --args --background
  daemon_ready=0
  for _ in $(seq 1 40); do
    if "$APP_BIN" ctl health >/dev/null 2>&1; then
      echo "[dsh-gemini-restart] XPC daemon health check passed."
      daemon_ready=1
      break
    fi
    sleep 0.3
  done
  if [[ "$daemon_ready" -eq 0 ]]; then
    echo "[dsh-gemini-restart] WARNING: XPC daemon health check did not pass within 12s; continuing dsh web startup."
  fi

  if [[ -s "$HOME/.nvm/nvm.sh" ]]; then
    # shellcheck disable=SC1091
    source "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
    nvm use 24 >/dev/null 2>&1 || true
  fi

  cd "$DSH_CWD"
  if command -v pnpm >/dev/null 2>&1 && [[ -f package.json ]]; then
    DSH=(pnpm dsh)
  elif command -v dsh >/dev/null 2>&1; then
    DSH=(dsh)
  else
    DSH=(npx --yes @deepseek-ai/dsh)
  fi
  "$ENSURE_BUNDLE" "${DSH[@]}" || echo "[dsh-gemini-restart] linking the plugin bundle failed; dsh web starts without it"
  echo "[dsh-gemini-restart] starting dsh web in $DSH_CWD -> $DSH_LOG"
  exec "${DSH[@]}" web --no-open </dev/null >"$DSH_LOG" 2>&1
' _ "$OLD_DAEMON_PIDS" "$OLD_DSH_PIDS" "$APP_PATH" "$ROOT/scripts/ensure-bundle.sh" "$DSH_LOG" "$DSH_CWD" "$DELAY_SECS" "$GUI_DOMAIN" "$LABEL" "$PLIST_PATH" &

echo "已安排在 ${DELAY_SECS} 秒后接力重启 DSH Gemini.app (LaunchAgent XPC) 与 DSH Web UI（cwd: ${DSH_CWD}，接力日志：${RESTART_LOG}，服务日志：${DSH_LOG}），刷新浏览器即可接续当前会话。"
