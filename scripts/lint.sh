#!/usr/bin/env bash
# Unified multi-language static analysis, formatting, and file-size guard for deepgemini:
# 1. Code file line-count limit: every code file MUST be <= 1000 lines (warns at > 900 lines)
# 2. Rust workspace: rustfmt + clippy (-D warnings)
# 3. TypeScript / JavaScript plugin: oxlint (--deny-warnings, max-lines <= 1000) + tsc (--noEmit)
# 4. Shell scripts: bash -n syntax check (+ shellcheck if installed)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MAX_LINES=1000
WARN_LINES=900

echo "[lint] 1/4 Code file size limit (<= ${MAX_LINES} lines)..."
over_limit=0
while IFS= read -r rel; do
  [[ -z "$rel" ]] && continue
  case "$rel" in
    target/*|*/target/*|node_modules/*|*/node_modules/*|plugin/dist/*|crates/daemon/web/dist/*|crates/daemon/gen/*)
      continue
      ;;
  esac
  case "$rel" in
    *.rs|*.ts|*.tsx|*.js|*.mjs|*.cjs|*.html|*.css|*.sh)
      full="$ROOT/$rel"
      [[ -f "$full" ]] || continue
      lines="$(wc -l < "$full" | tr -d ' ')"
      if (( lines > MAX_LINES )); then
        echo "[lint] ERROR: $rel has ${lines} lines (exceeds hard limit of ${MAX_LINES} lines; split into smaller modules)." >&2
        over_limit=1
      elif (( lines > WARN_LINES )); then
        echo "[lint] NOTICE: $rel has ${lines} lines (approaching ${MAX_LINES}-line cap; consider splitting soon)."
      fi
      ;;
  esac
done < <(git -C "$ROOT" ls-files --cached --others --exclude-standard)

if (( over_limit != 0 )); then
  exit 1
fi

echo "[lint] 2/4 Rust (cargo fmt --check + clippy)..."
(cd "$ROOT" && cargo fmt --all -- --check)
(cd "$ROOT" && cargo clippy --workspace --all-targets -- -D warnings)

echo "[lint] 3/4 TypeScript / JavaScript (oxlint + tsc)..."
(cd "$ROOT/plugin" && pnpm lint)
(cd "$ROOT" && pnpm exec oxlint --deny-warnings scripts/*.mjs && node --check scripts/test-agent-team.mjs)
(cd "$ROOT/crates/daemon/web" && pnpm lint)

echo "[lint] 4/4 Shell scripts (bash -n)..."
for sh in "$ROOT"/scripts/*.sh; do
  bash -n "$sh"
done
if command -v shellcheck >/dev/null 2>&1; then
  echo "[lint]     shellcheck..."
  shellcheck -S warning "$ROOT"/scripts/*.sh
fi

echo "[lint] All checks passed."
