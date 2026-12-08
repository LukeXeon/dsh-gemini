#!/usr/bin/env bash
# Self-hosting relay restart: rebuild DSH Gemini.app + plugin first, then detach and smoothly
# restart both DSH Gemini.app and `dsh web` after 2s so the current agent turn can finish cleanly.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${DSH_GEMINI_APP_DIR:-$HOME/Applications}/DSH Gemini.app"
PATCH_FILE="$HOME/.dsh/profiles/web/cordis.patch.yml"
if [[ ! -f "$PATCH_FILE" ]]; then
  PATCH_FILE="$ROOT/plugin/cordis.patch.yml"
fi
DSH_LOG="/tmp/dsh-gemini-web.log"

echo "[dsh-gemini] 1/2 Building standalone DSH Gemini.app..."
if [[ "${1:-}" != "--plugin-only" ]]; then
  "$ROOT/scripts/build-app.sh"
fi

echo "[dsh-gemini] 2/2 Building DSH plugin..."
(cd "$ROOT/plugin" && pnpm build)

OLD_DAEMON_PIDS="$(lsof -tiTCP:41936 -sTCP:LISTEN || pgrep -f "dsh-gemini-daemon" || true)"
OLD_DSH_PIDS="$(lsof -tiTCP:3080 -sTCP:LISTEN || true)"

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

perl -MPOSIX -e 'POSIX::setsid(); open STDIN, "</dev/null"; open STDOUT, ">/dev/null"; open STDERR, ">/dev/null"; exec @ARGV' -- bash -c '
  sleep "$7"
  for pid in $1 $2; do
    kill "$pid" 2>/dev/null || true
  done
  for _ in $(seq 1 30); do
    alive=0
    for pid in $1 $2; do
      if kill -0 "$pid" 2>/dev/null; then
        alive=1
        break
      fi
    done
    d_up="$(lsof -tiTCP:41936 -sTCP:LISTEN 2>/dev/null || true)"
    w_up="$(lsof -tiTCP:3080 -sTCP:LISTEN 2>/dev/null || true)"
    if [[ "$alive" -eq 0 && -z "$d_up" && -z "$w_up" ]]; then
      break
    fi
    sleep 0.3
  done
  for pid in $1 $2; do
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
    fi
  done
  sleep 0.3

  open -g -j -a "$3" --args --background
  for _ in $(seq 1 40); do
    if curl -sf http://127.0.0.1:41936/health >/dev/null 2>&1; then
      break
    fi
    sleep 0.3
  done

  if [[ -s "$HOME/.nvm/nvm.sh" ]]; then
    source "$HOME/.nvm/nvm.sh"
    nvm use 24 >/dev/null 2>&1 || true
  fi
  cd "$6"
  if command -v pnpm >/dev/null 2>&1 && [[ -f package.json ]]; then
    exec pnpm dsh web --patch "$4" --no-open </dev/null >"$5" 2>&1
  elif command -v dsh >/dev/null 2>&1; then
    exec dsh web --patch "$4" --no-open </dev/null >"$5" 2>&1
  else
    exec npx --yes @deepseek-ai/dsh web --patch "$4" --no-open </dev/null >"$5" 2>&1
  fi
' _ "$OLD_DAEMON_PIDS" "$OLD_DSH_PIDS" "$APP_PATH" "$PATCH_FILE" "$DSH_LOG" "$DSH_CWD" "$DELAY_SECS" &

echo "已安排在 ${DELAY_SECS} 秒后接力重启 DSH Gemini.app 与 DSH Web UI（cwd: ${DSH_CWD}，日志：${DSH_LOG}），刷新浏览器即可接续当前会话。"
