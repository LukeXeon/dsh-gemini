#!/usr/bin/env bash
# Link plugin/ into the DSH `web` profile as a bundle unless the profile already lists it.
# Usage: ensure-bundle.sh <dsh launcher...>, e.g. `ensure-bundle.sh pnpm dsh`.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MANIFEST="${DSH_HOME:-$HOME/.dsh}/profiles/web/package.json"

if [[ -f "$MANIFEST" ]] && node -e '
  const bundles = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).dsh?.profile?.bundles
  process.exit(Array.isArray(bundles) && bundles.includes("@dsh-gemini/plugin") ? 0 : 1)
' "$MANIFEST"; then
  exit 0
fi

echo "[dsh-gemini] Linking $ROOT/plugin into the DSH web profile..."
"$@" plugin --profile web add "link:$ROOT/plugin"
