#!/usr/bin/env bash
# Build and package the standalone macOS Tauri app bundle (`~/Applications/DeepGemini.app`)
# with a stable CFBundleIdentifier, code signature, and user LaunchAgent for native XPC.
# Assembles and signs inside a staging bundle first, then swaps atomically so a live running
# `deepgemini-daemon` binary inode is never truncated in place on arm64 macOS.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/identity.sh
source "$ROOT/scripts/identity.sh"
STAGE_APP="$APP_DIR/.DeepGemini.app.stage.$$"
OLD_APP="$APP_DIR/.DeepGemini.app.old.$$"
BUNDLE_ID="$LABEL"
XPC_SERVICE="$LABEL.xpc"
PLIST_TMP="${PLIST_PATH}.tmp.$$"
CERT_TMP_DIR=""
LOCAL_CERT_NAME="DeepGemini Local Dev"

cleanup_stage() {
  rm -rf "$STAGE_APP" "$OLD_APP" "$PLIST_TMP" ${CERT_TMP_DIR:+"$CERT_TMP_DIR"} 2>/dev/null || true
}
trap cleanup_stage EXIT

if [[ "${1:-}" == "--from-package" && -e "$APP_PATH" && ! -x "$APP_BIN" ]]; then
  echo "Refusing to replace an unrelated bundle at $APP_PATH" >&2
  exit 1
fi
mkdir -p "$APP_DIR"
if [[ ! -w "$APP_DIR" ]]; then
  echo "[deepgemini] 错误：没有 $APP_DIR 的写权限。请用管理员账户运行，或设置 DEEPGEMINI_APP_DIR=\"\$HOME/Applications\" 装到用户目录。" >&2
  exit 1
fi

ICON_SRC="$ROOT/crates/daemon/icons/icon.icns"
if [[ "${1:-}" == "--from-package" ]]; then
  # Installed bundles need no checkout, compiler, registry or profile edit.
  BIN_SRC="$ROOT/plugin/native/deepgemini-daemon"
  [[ -f "$BIN_SRC" ]] || { echo "DeepGemini package is missing its daemon" >&2; exit 1; }
else
  echo "[deepgemini] Building DeepGemini.app..."
  (
    cd "$ROOT/crates/daemon/web"
    if [[ ! -d node_modules ]]; then pnpm install --frozen-lockfile; fi
    pnpm build
  )
  (cd "$ROOT" && cargo build --locked -p deepgemini-daemon -p deepgemini-relay --release)
  BIN_SRC="$ROOT/target/release/deepgemini-daemon"
fi

RELAY_SRC="$(dirname "$BIN_SRC")/deepgemini-relay"
[[ -f "$RELAY_SRC" ]] || { echo "DeepGemini package is missing its Rust relay" >&2; exit 1; }

rm -rf "$STAGE_APP"
mkdir -p "$STAGE_APP/Contents/MacOS" "$STAGE_APP/Contents/Resources"
cp -f "$BIN_SRC" "$STAGE_APP/Contents/MacOS/deepgemini-daemon"
chmod +x "$STAGE_APP/Contents/MacOS/deepgemini-daemon"
install -m 755 "$RELAY_SRC" "$STAGE_APP/Contents/MacOS/deepgemini-relay"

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
  <string>DeepGemini</string>
  <key>CFBundleExecutable</key>
  <string>deepgemini-daemon</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>DeepGemini</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.4.1</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAccessibilityUsageDescription</key>
  <string>DeepGemini 需要“辅助功能”权限来在虚拟显示器中驱动 Gemini.app 任务模式。</string>
</dict>
</plist>
EOF

# Pick a stable code-signing identity so macOS TCC Accessibility grants survive rebuilds.
# Order: explicit env > "DeepGemini Local Dev" (auto-created in login keychain on first build) >
# first valid "Apple Development" cert > ad-hoc fallback.
find_signing_identity() {
  local all_ids valid_ids dev_cert
  all_ids="$(security find-identity -p codesigning 2>/dev/null || true)"
  if echo "$all_ids" | grep -q "\"${LOCAL_CERT_NAME}\""; then
    echo "$LOCAL_CERT_NAME"
    return 0
  fi
  [[ "${1:-}" != "--from-package" ]] || return 1
  valid_ids="$(security find-identity -v -p codesigning 2>/dev/null || true)"
  dev_cert="$(echo "$valid_ids" | sed -n 's/.*"\(Apple Development:[^"]*\)".*/\1/p' | head -n 1 || true)"
  if [[ -n "$dev_cert" ]]; then
    echo "$dev_cert"
    return 0
  fi
  return 1
}

ensure_local_signing_cert() {
  local login_kc="$HOME/Library/Keychains/login.keychain-db"
  [[ -f "$login_kc" ]] || return 1
  command -v openssl >/dev/null 2>&1 || return 1
  command -v security >/dev/null 2>&1 || return 1

  CERT_TMP_DIR="$(mktemp -d /tmp/deepgemini-cert.XXXXXX)"
  chmod 700 "$CERT_TMP_DIR"
  cat > "$CERT_TMP_DIR/openssl.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = v3_codesign
prompt = no

[dn]
CN = ${LOCAL_CERT_NAME}

[v3_codesign]
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
EOF

  if ! openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -keyout "$CERT_TMP_DIR/key.pem" \
    -out "$CERT_TMP_DIR/cert.pem" \
    -config "$CERT_TMP_DIR/openssl.cnf" 2>/dev/null; then
    return 1
  fi

  local pass
  pass="$(openssl rand -hex 16)"
  local p12_args=(-export -in "$CERT_TMP_DIR/cert.pem" -inkey "$CERT_TMP_DIR/key.pem" -out "$CERT_TMP_DIR/cert.p12" -passout "pass:${pass}")
  if ! /usr/bin/openssl pkcs12 "${p12_args[@]}" 2>/dev/null; then
    return 1
  fi

  if ! security import "$CERT_TMP_DIR/cert.p12" -k "$login_kc" -P "$pass" \
    -T /usr/bin/codesign -T /usr/bin/security >/dev/null 2>&1; then
    return 1
  fi
  rm -rf "$CERT_TMP_DIR"
  CERT_TMP_DIR=""

  security find-identity -p codesigning 2>/dev/null | grep -q "\"${LOCAL_CERT_NAME}\""
}

SIGN_IDENTITY="${DEEPGEMINI_SIGN_IDENTITY:-}"
if [[ -z "$SIGN_IDENTITY" ]]; then
  SIGN_IDENTITY="$(find_signing_identity "${1:-}" || true)"
fi
if [[ -z "$SIGN_IDENTITY" && "${1:-}" != "--from-package" ]]; then
  echo "[deepgemini] Creating local code-signing cert '${LOCAL_CERT_NAME}' in login keychain..."
  if ensure_local_signing_cert; then
    SIGN_IDENTITY="$LOCAL_CERT_NAME"
  fi
fi

# Sign inside out. Recursive signing would assign the daemon's identifier
# to the standalone MCP executable as well.
codesign --force --sign "${SIGN_IDENTITY:--}" --identifier io.deepgemini.relay "$STAGE_APP/Contents/MacOS/deepgemini-relay"
if [[ -n "$SIGN_IDENTITY" ]]; then
  echo "[deepgemini] Signing staged bundle with stable identity: $SIGN_IDENTITY"
  codesign --force --sign "$SIGN_IDENTITY" --identifier "$BUNDLE_ID" "$STAGE_APP"
else
  echo "[deepgemini] Signing staged bundle with ad-hoc signature (bundle id: $BUNDLE_ID)"
  codesign --force --sign - --identifier "$BUNDLE_ID" "$STAGE_APP"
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
    <string>DeepGemini</string>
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
  <string>/tmp/deepgemini-daemon.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/deepgemini-daemon.log</string>
</dict>
</plist>
EOF
plutil -replace ProgramArguments.0 -string "$APP_BIN" "$PLIST_TMP"
plutil -lint "$PLIST_TMP" >/dev/null
mv -f "$PLIST_TMP" "$PLIST_PATH"

echo "[deepgemini] Built standalone app: $APP_PATH (LaunchAgent: $PLIST_PATH)"
