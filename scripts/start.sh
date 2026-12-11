#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${DSH_GEMINI_APP_DIR:-/Applications}/DSH Gemini.app"
APP_BIN="$APP_PATH/Contents/MacOS/dsh-gemini-daemon"
LABEL="io.dsh.gemini-daemon"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
GUI_DOMAIN="gui/$(id -u)"

if [[ ! -d "$APP_PATH" || ! -f "$PLIST_PATH" ]]; then
  echo "[dsh-gemini] Building standalone DSH Gemini.app and LaunchAgent..."
  "$ROOT/scripts/build-app.sh"
fi

if [[ ! -f "$ROOT/plugin/dist/index.js" || ! -f "$ROOT/plugin/native/dsh-gemini-xpc.node" ]]; then
  echo "[dsh-gemini] Building DSH plugin..."
  (cd "$ROOT/plugin" && pnpm build)
fi

if ! launchctl print "${GUI_DOMAIN}/${LABEL}" >/dev/null 2>&1; then
  echo "[dsh-gemini] Bootstrapping LaunchAgent ${LABEL}..."
  launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH" 2>/dev/null || true
fi

if ! "$APP_BIN" ctl health >/dev/null 2>&1; then
  echo "[dsh-gemini] Activating ${LABEL} via launchd..."
  launchctl kickstart "${GUI_DOMAIN}/${LABEL}" 2>/dev/null || open -g -j -a "$APP_PATH" --args --background
  daemon_ready=0
  for _ in $(seq 1 40); do
    if "$APP_BIN" ctl health >/dev/null 2>&1; then
      daemon_ready=1
      break
    fi
    sleep 0.3
  done
  if [[ "$daemon_ready" -eq 0 ]]; then
    echo "[dsh-gemini] WARNING: XPC daemon health check did not respond within 12s; plugin will retry on demand." >&2
  fi
fi

if [[ -s "$HOME/.nvm/nvm.sh" ]]; then
  set +u
  # shellcheck disable=SC1091
  source "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
  nvm use 24 >/dev/null 2>&1 || true
  set -u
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

echo "[dsh-gemini] Daemon ready (XPC). Starting DeepSeek Harness Web UI..."
exec "${DSH[@]}" web "$@"
