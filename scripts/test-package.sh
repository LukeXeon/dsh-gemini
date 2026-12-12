#!/usr/bin/env bash
# Usage: ./scripts/test-package.sh <archive.tgz> [dsh launcher ...]
# Set DSH_REPO_DIR for a source launcher, e.g. ... archive.tgz pnpm dsh
set -euo pipefail
ARCHIVE="${1:?Expected a packaged DeepGemini .tgz}"
ARCHIVE="$(cd "$(dirname "$ARCHIVE")" && pwd)/$(basename "$ARCHIVE")"
shift
if [[ $# -eq 0 ]]; then set -- dsh; fi
[[ "$(uname -s)" == Darwin && -f "$ARCHIVE" ]] || exit 1
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/deepgemini-install.XXXXXXXX")"
trap 'rm -rf "$SANDBOX"' EXIT
export DSH_HOME="$SANDBOX/dsh"
if [[ -n "${DSH_REPO_DIR:-}" ]]; then cd "$DSH_REPO_DIR"; fi

"$@" plugin --profile web add "file:$ARCHIVE"
"$@" --profile web --dump-config > "$SANDBOX/with-plugin"
[[ "$(grep -c '^# == deepgemini$' "$SANDBOX/with-plugin")" == 1 ]]
PROFILE="$DSH_HOME/profiles/web"
(
  cd "$PROFILE"
  # Exercise quoting and plist escaping without bootstrapping a LaunchAgent.
  export HOME="$SANDBOX/test home & user" DEEPGEMINI_SIGN_IDENTITY="-"
  mkdir -p "$HOME"
  node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { name, apply } from 'deepgemini'

assert.equal(name, 'deepgemini')
assert.equal(typeof apply, 'function')
const profile = JSON.parse(readFileSync('package.json', 'utf8'))
assert.deepEqual(profile.dsh.profile.bundles.filter(x => x === name), [name])
const entry = import.meta.resolve(name)
for (const key of ['client', 'icon', 'locale/en.json', 'locale/zh.json', 'cordis.patch.yml', 'package.json']) {
  assert.ok(existsSync(fileURLToPath(import.meta.resolve(name + '/' + key))), key)
}
assert.ok(existsSync(new URL('./web-ui/index.html', entry)))
const { loadNativeXpcBinding } = await import(new URL('./xpc-binding.js', entry))
const native = loadNativeXpcBinding()
assert.equal(await native.selfTestAnonymousXpc(), true)
assert.equal(native.defaultXpcServiceName(), 'io.deepgemini.daemon.xpc')
const { installPackagedDaemon } = await import(new URL('./daemon-launcher.js', entry))
await installPackagedDaemon()
NODE
  APP="$HOME/Applications/DeepGemini.app"
  PLIST="$HOME/Library/LaunchAgents/io.deepgemini.daemon.plist"
  codesign --verify --strict --deep "$APP"
  [[ "$(plutil -extract Label raw "$PLIST")" == io.deepgemini.daemon ]]
  [[ "$(plutil -extract ProgramArguments.0 raw "$PLIST")" == "$APP/Contents/MacOS/deepgemini-daemon" ]]
  [[ -x "$APP/Contents/MacOS/deepgemini-daemon" ]]
  [[ -x "$APP/Contents/MacOS/deepgemini-relay" ]]
  codesign --verify --strict "$APP/Contents/MacOS/deepgemini-relay"
  codesign -dv "$APP/Contents/MacOS/deepgemini-relay" 2>&1 | grep -Fx 'Identifier=io.deepgemini.relay'
  [[ -f "$APP/Contents/Resources/icon.icns" ]]
)
"$@" plugin --profile web remove deepgemini
"$@" --profile web --dump-config > "$SANDBOX/without-plugin"
if grep -q '^# == deepgemini$' "$SANDBOX/without-plugin" || [[ -e "$PROFILE/node_modules/deepgemini" ]]; then
  echo "DeepGemini was not removed from the test profile" >&2
  exit 1
fi
echo "DeepGemini package installation, XPC, app signing and uninstall passed"
