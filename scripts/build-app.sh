#!/usr/bin/env bash
# Build and package the standalone macOS Tauri app bundle (`/Applications/DSH Gemini.app`)
# with a stable CFBundleIdentifier, code signature, and user LaunchAgent for native XPC.
# Assembles and signs inside a staging bundle first, then swaps atomically so a live running
# `dsh-gemini-daemon` binary inode is never truncated in place on arm64 macOS.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="${DSH_GEMINI_APP_DIR:-/Applications}"
APP_NAME="DSH Gemini.app"
APP_PATH="$APP_DIR/$APP_NAME"
STAGE_APP="$APP_DIR/.DSH Gemini.app.stage.$$"
OLD_APP="$APP_DIR/.DSH Gemini.app.old.$$"
BUNDLE_ID="io.dsh.gemini-daemon"
XPC_SERVICE="io.dsh.gemini-daemon.xpc"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$LAUNCH_AGENTS_DIR/${BUNDLE_ID}.plist"
PLIST_TMP="${PLIST_PATH}.tmp.$$"

cleanup_stage() {
  rm -rf "$STAGE_APP" "$OLD_APP" "$PLIST_TMP" 2>/dev/null || true
}
trap cleanup_stage EXIT

if [[ ! -w "$APP_DIR" ]]; then
  echo "[dsh-gemini] 错误：没有 $APP_DIR 的写权限。请用管理员账户运行，或设置 DSH_GEMINI_APP_DIR=\"\$HOME/Applications\" 装到用户目录。" >&2
  exit 1
fi

BIN_SRC="$ROOT/target/release/dsh-gemini-daemon"
ICON_SRC="$ROOT/crates/daemon/icons/icon.icns"

echo "[dsh-gemini] Building React + TypeScript Tauri frontend (crates/daemon/web)..."
(
  cd "$ROOT/crates/daemon/web"
  if [[ ! -d node_modules ]]; then
    pnpm install
  fi
  pnpm build
)

echo "[dsh-gemini] Building release Tauri daemon from workspace root..."
(cd "$ROOT" && cargo build -p dsh-gemini-daemon --release)

rm -rf "$STAGE_APP"
mkdir -p "$STAGE_APP/Contents/MacOS" "$STAGE_APP/Contents/Resources"
cp -f "$BIN_SRC" "$STAGE_APP/Contents/MacOS/dsh-gemini-daemon"
chmod +x "$STAGE_APP/Contents/MacOS/dsh-gemini-daemon"

if [[ -f "$ICON_SRC" ]]; then
  cp -f "$ICON_SRC" "$STAGE_APP/Contents/Resources/icon.icns"
fi

cat > "$STAGE_APP/Contents/Info.plist" <<EOF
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
  echo "[dsh-gemini] Signing staged bundle with stable identity: $SIGN_IDENTITY"
  codesign --force --deep --sign "$SIGN_IDENTITY" --identifier "$BUNDLE_ID" "$STAGE_APP"
else
  echo "[dsh-gemini] Signing staged bundle with ad-hoc signature (bundle id: $BUNDLE_ID)"
  echo "[dsh-gemini] Tip: create a self-signed Code Signing cert named 'DSH Gemini Local Dev' in Keychain Access to keep TCC grants permanently across rebuilds."
  codesign --force --deep --sign - --identifier "$BUNDLE_ID" "$STAGE_APP"
fi
codesign --verify --deep --strict "$STAGE_APP"

if [[ -d "$APP_PATH" ]]; then
  mv "$APP_PATH" "$OLD_APP"
fi
if ! mv "$STAGE_APP" "$APP_PATH"; then
  if [[ -d "$OLD_APP" && ! -d "$APP_PATH" ]]; then
    mv "$OLD_APP" "$APP_PATH" || true
  fi
  exit 1
fi
rm -rf "$OLD_APP"

# Install/update the user LaunchAgent plist registering the XPC Mach service.
# Note: we intentionally do NOT bootout/kickstart here so building never interrupts a live daemon.
mkdir -p "$LAUNCH_AGENTS_DIR"
cat > "$PLIST_TMP" <<EOF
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
plutil -lint "$PLIST_TMP" >/dev/null
mv -f "$PLIST_TMP" "$PLIST_PATH"

echo "[dsh-gemini] Built standalone app: $APP_PATH (LaunchAgent: $PLIST_PATH)"
