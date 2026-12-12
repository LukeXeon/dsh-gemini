#!/usr/bin/env bash
# Shared application and service identity for builds and local development.
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
LABEL="io.deepgemini.daemon"
PLIST_PATH="$LAUNCH_AGENTS_DIR/$LABEL.plist"
APP_DIR="${DEEPGEMINI_APP_DIR:-$HOME/Applications}"
APP_PATH="$APP_DIR/DeepGemini.app"
APP_BIN="$APP_PATH/Contents/MacOS/deepgemini-daemon"
export LABEL PLIST_PATH APP_DIR APP_PATH APP_BIN LAUNCH_AGENTS_DIR
