#!/usr/bin/env bash
# Build and package the standalone macOS Tauri app bundle (`/Applications/DSH Gemini.app`)
# with a stable CFBundleIdentifier, code signature, and user LaunchAgent for native XPC.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="${DSH_GEMINI_APP_DIR:-/Applications}"
APP_NAME="DSH Gemini.app"
APP_PATH="$APP_DIR/$APP_NAME"
LEGACY_APP_PATH="$HOME/Applications/$APP_NAME"
BUNDLE_ID="io.dsh.gemini-daemon"
XPC_SERVICE="io.dsh.gemini-daemon.xpc"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$LAUNCH_AGENTS_DIR/${BUNDLE_ID}.plist"

if [[ ! -w "$APP_DIR" ]]; then
  echo "[dsh-gemini] 错误：没有 $APP_DIR 的写权限。请用管理员账户运行，或设置 DSH_GEMINI_APP_DIR=\"\$HOME/Applications\" 装到用户目录。" >&2
  exit 1
fi

BIN_SRC="$ROOT/target/release/dsh-gemini-daemon"
ICON_SRC="$ROOT/daemon/icons/icon.icns"

echo "[dsh-gemini] Building release Tauri daemon from workspace root..."
(cd "$ROOT" && cargo build -p dsh-gemini-daemon --release)

mkdir -p "$APP_PATH/Contents/MacOS" "$APP_PATH/Contents/Resources"
cp -f "$BIN_SRC" "$APP_PATH/Contents/MacOS/dsh-gemini-daemon"
chmod +x "$APP_PATH/Contents/MacOS/dsh-gemini-daemon"

if [[ -f "$ICON_SRC" ]]; then
  cp -f "$ICON_SRC" "$APP_PATH/Contents/Resources/icon.icns"
fi

cat > "$APP_PATH/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>DSH Gemini</string>
  <key>CFBundleExecutable</key>
  <string>dsh-gemini-daemon</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>DSH Gemini</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAccessibilityUsageDescription</key>
  <string>DSH Gemini 需要“辅助功能”权限来在虚拟显示器中驱动 Gemini.app 任务模式。</string>
</dict>
</plist>
EOF

# Pick a stable code-signing identity if available in Keychain so TCC Accessibility
# survives rebuilds without re-toggling. Order: explicit env > "DSH Gemini Local Dev" >
# first "Apple Development" cert > ad-hoc fallback.
SIGN_IDENTITY="${DSH_GEMINI_SIGN_IDENTITY:-}"
if [[ -z "$SIGN_IDENTITY" ]]; then
  IDENTITIES="$(security find-identity -v -p codesigning 2>/dev/null || true)"
  if echo "$IDENTITIES" | grep -q '"DSH Gemini Local Dev"'; then
    SIGN_IDENTITY="DSH Gemini Local Dev"
  else
    DEV_CERT="$(echo "$IDENTITIES" | sed -n 's/.*"\(Apple Development:[^"]*\)".*/\1/p' | head -n 1 || true)"
    if [[ -n "$DEV_CERT" ]]; then
      SIGN_IDENTITY="$DEV_CERT"
    fi
  fi
fi

if [[ -n "$SIGN_IDENTITY" ]]; then
  echo "[dsh-gemini] Signing $APP_PATH with stable identity: $SIGN_IDENTITY"
  codesign --force --deep --sign "$SIGN_IDENTITY" --identifier "$BUNDLE_ID" "$APP_PATH"
else
  echo "[dsh-gemini] Signing $APP_PATH with ad-hoc signature (bundle id: $BUNDLE_ID)"
  echo "[dsh-gemini] Tip: create a self-signed Code Signing cert named 'DSH Gemini Local Dev' in Keychain Access to keep TCC grants permanently across rebuilds."
  codesign --force --deep --sign - --identifier "$BUNDLE_ID" "$APP_PATH"
fi

# Install/update the user LaunchAgent plist registering the XPC Mach service.
# Note: we intentionally do NOT bootout/kickstart here so building never interrupts a live daemon.
mkdir -p "$LAUNCH_AGENTS_DIR"
cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${BUNDLE_ID}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${APP_PATH}/Contents/MacOS/dsh-gemini-daemon</string>
    <string>--background</string>
  </array>
  <key>MachServices</key>
  <dict>
    <key>${XPC_SERVICE}</key>
    <true/>
  </dict>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>${BUNDLE_ID}</string>
  </array>
  <key>KeepAlive</key>
  <dict>
    <key>Crashed</key>
    <true/>
  </dict>
  <key>StandardOutPath</key>
  <string>/tmp/dsh-gemini-daemon.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/dsh-gemini-daemon.log</string>
</dict>
</plist>
EOF
plutil -lint "$PLIST_PATH" >/dev/null

# Builds before the move to /Applications went to ~/Applications. Remove that copy so the plugin's
# auto-launch and LaunchServices only see one bundle with this identifier.
if [[ "$LEGACY_APP_PATH" != "$APP_PATH" && -d "$LEGACY_APP_PATH" ]] \
  && [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$LEGACY_APP_PATH/Contents/Info.plist" 2>/dev/null || true)" == "$BUNDLE_ID" ]]; then
  echo "[dsh-gemini] Removing the old build at $LEGACY_APP_PATH"
  rm -rf "$LEGACY_APP_PATH"
fi

echo "[dsh-gemini] Built standalone app: $APP_PATH (LaunchAgent: $PLIST_PATH)"
