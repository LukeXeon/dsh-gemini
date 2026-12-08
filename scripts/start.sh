#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${DSH_GEMINI_APP_DIR:-$HOME/Applications}/DSH Gemini.app"
PATCH_FILE="$HOME/.dsh/profiles/web/cordis.patch.yml"
if [[ ! -f "$PATCH_FILE" ]]; then
  PATCH_FILE="$ROOT/plugin/cordis.patch.yml"
fi

if [[ ! -d "$APP_PATH" ]]; then
  echo "[dsh-gemini] Building standalone DSH Gemini.app..."
  "$ROOT/scripts/build-app.sh"
fi

if ! curl -sf http://127.0.0.1:41936/health >/dev/null 2>&1; then
  echo "[dsh-gemini] Launching $APP_PATH ..."
  open -g -j -a "$APP_PATH" --args --background
  for _ in $(seq 1 40); do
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
if command -v pnpm >/dev/null 2>&1; then
  exec pnpm dsh web --patch "$PATCH_FILE" "$@"
else
  exec npx --yes @deepseek-ai/dsh web --patch "$PATCH_FILE" "$@"
fi
