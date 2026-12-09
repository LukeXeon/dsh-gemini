#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${DSH_GEMINI_APP_DIR:-$HOME/Applications}/DSH Gemini.app"

if [[ ! -d "$APP_PATH" ]]; then
  echo "[dsh-gemini] Building standalone DSH Gemini.app..."
  "$ROOT/scripts/build-app.sh"
fi

if [[ ! -f "$ROOT/plugin/dist/index.js" ]]; then
  echo "[dsh-gemini] Building DSH plugin..."
  (cd "$ROOT/plugin" && pnpm build)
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

DSH_CWD="${DSH_REPO_DIR:-}"
if [[ -z "$DSH_CWD" && -f "$(dirname "$ROOT")/deepseek-harness/package.json" ]]; then
  DSH_CWD="$(dirname "$ROOT")/deepseek-harness"
fi

if [[ -n "$DSH_CWD" && -f "$DSH_CWD/package.json" ]] && command -v pnpm >/dev/null 2>&1; then
  cd "$DSH_CWD"
  DSH=(pnpm dsh)
elif command -v dsh >/dev/null 2>&1; then
  DSH=(dsh)
else
  DSH=(npx --yes @deepseek-ai/dsh)
fi
"$ROOT/scripts/ensure-bundle.sh" "${DSH[@]}"

echo "[dsh-gemini] Daemon ready. Starting DeepSeek Harness Web UI..."
exec "${DSH[@]}" web "$@"
