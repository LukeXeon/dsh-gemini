#!/usr/bin/env bash
# Self-hosting relay restart: rebuild daemon + plugin first, then detach and smoothly restart both
# dsh-gemini-daemon and `dsh web` after 2s so the current agent turn can finish cleanly.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DAEMON_BIN="$ROOT/daemon/target/release/dsh-gemini-daemon"
PATCH_FILE="$ROOT/plugin/cordis.patch.yml"
DAEMON_LOG="/tmp/dsh-gemini-daemon.log"
DSH_LOG="/tmp/dsh-gemini-web.log"

echo "[dsh-gemini] 1/2 Building release daemon..."
(cd "$ROOT/daemon" && cargo build --release)

echo "[dsh-gemini] 2/2 Building DSH plugin..."
(cd "$ROOT/plugin" && ./node_modules/.bin/tsc -p tsconfig.json)

OLD_DAEMON_PIDS="$(lsof -tiTCP:41936 -sTCP:LISTEN || pgrep -f "$DAEMON_BIN" || true)"
OLD_DSH_PIDS="$(lsof -tiTCP:3080 -sTCP:LISTEN || true)"

nohup bash -c '
  sleep 2
  if [[ -n "$1" ]]; then
    kill $1 2>/dev/null || true
  fi
  if [[ -n "$2" ]]; then
    kill $2 2>/dev/null || true
  fi
  sleep 1
  if [[ -n "$2" ]]; then
    kill -9 $2 2>/dev/null || true
  fi

  "$3" </dev/null >"$4" 2>&1 &
  for _ in $(seq 1 30); do
    if curl -sf http://127.0.0.1:41936/health >/dev/null 2>&1; then
      break
    fi
    sleep 0.3
  done

  if [[ -s "$HOME/.nvm/nvm.sh" ]]; then
    source "$HOME/.nvm/nvm.sh"
    nvm use 24 >/dev/null 2>&1 || true
  fi
  cd "$7"
  npx --yes @deepseek-ai/dsh web --no-open --patch "$5" </dev/null >"$6" 2>&1 &
' _ "$OLD_DAEMON_PIDS" "$OLD_DSH_PIDS" "$DAEMON_BIN" "$DAEMON_LOG" "$PATCH_FILE" "$DSH_LOG" "$ROOT" </dev/null >/dev/null 2>&1 &

echo "已安排在 2 秒后接力重启 dsh-gemini-daemon 与 DSH Web UI（日志：$DSH_LOG），刷新浏览器即可接续当前会话。"
