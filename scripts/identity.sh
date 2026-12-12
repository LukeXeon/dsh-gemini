#!/usr/bin/env bash
# Sourced by the installer and development scripts. Keep the existing signing
# and launchd identities on upgrade. Clean installs use the DeepGemini IDs.
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
LABEL="io.deepgemini.daemon"
if [[ ! -e "$LAUNCH_AGENTS_DIR/$LABEL.plist" && -f "$LAUNCH_AGENTS_DIR/io.dsh.gemini-daemon.plist" ]]; then
  LABEL="io.dsh.gemini-daemon"
fi
PLIST_PATH="$LAUNCH_AGENTS_DIR/$LABEL.plist"
APP_DIR="${DEEPGEMINI_APP_DIR:-/Applications}"
if [[ -z "${DEEPGEMINI_APP_DIR:-}" && -d "$HOME/Applications/DeepGemini.app" ]]; then
  APP_DIR="$HOME/Applications"
fi
APP_PATH="$APP_DIR/DeepGemini.app"
APP_BIN="$APP_PATH/Contents/MacOS/deepgemini-daemon"
export LABEL PLIST_PATH APP_DIR APP_PATH APP_BIN LAUNCH_AGENTS_DIR
