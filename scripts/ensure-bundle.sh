#!/usr/bin/env bash
# Development only: link the root package into the DSH `web` profile as a bundle unless the profile already lists it.
# Usage: ensure-bundle.sh <dsh launcher...>, e.g. `ensure-bundle.sh pnpm dsh`.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MANIFEST="${DSH_HOME:-$HOME/.dsh}/profiles/web/package.json"

if [[ -f "$MANIFEST" ]] && node -e '
  const pkg = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
  // An installed but disabled package belongs to the profile owner.
  const installed = pkg.dependencies?.deepgemini || pkg.dsh?.profile?.bundles?.includes("deepgemini")
  process.exit(installed ? 0 : 1)
' "$MANIFEST"; then
  exit 0
fi

echo "[deepgemini] Linking $ROOT into the DSH web profile..."
"$@" plugin --profile web add "link:$ROOT"
