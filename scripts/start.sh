#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DAEMON_BIN="$ROOT/daemon/target/release/dsh-gemini-daemon"
PATCH_FILE="$ROOT/plugin/cordis.patch.yml"

if [[ ! -x "$DAEMON_BIN" ]]; then
  echo "[dsh-gemini] Building release daemon..."
  (cd "$ROOT/daemon" && cargo build --release)
fi

if ! curl -sf http://127.0.0.1:41936/health >/dev/null 2>&1; then
  echo "[dsh-gemini] Starting dsh-gemini-daemon on http://127.0.0.1:41936 ..."
  "$DAEMON_BIN" >/tmp/dsh-gemini-daemon.log 2>&1 &
  DAEMON_PID=$!
  trap 'kill "$DAEMON_PID" 2>/dev/null || true' EXIT
  for _ in $(seq 1 30); do
    if curl -sf http://127.0.0.1:41936/health >/dev/null 2>&1; then
      break
    fi
    sleep 0.3
  done
fi

if [[ -s "$HOME/.nvm/nvm.sh" ]]; then
  source "$HOME/.nvm/nvm.sh"
  nvm use 24 >/dev/null 2>&1 || true
fi

echo "[dsh-gemini] Daemon ready. Starting DeepSeek Harness Web UI..."
exec npx --yes @deepseek-ai/dsh web --patch "$PATCH_FILE" "$@"
