#!/usr/bin/env bash
# Unified multi-language lint & format check across Rust, TypeScript/JS, and Shell scripts.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "[lint] 1/3 Rust (cargo fmt --check + cargo clippy -D warnings)..."
(cd "$ROOT" && cargo fmt --all -- --check)
(cd "$ROOT" && cargo clippy --workspace --all-targets -- -D warnings)

echo "[lint] 2/3 TypeScript / JavaScript (oxlint + tsc --noEmit)..."
(cd "$ROOT/plugin" && pnpm lint)

echo "[lint] 3/3 Shell scripts (bash -n + optional shellcheck)..."
bash -n "$ROOT"/scripts/*.sh
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -x "$ROOT"/scripts/*.sh
else
  echo "[lint] shellcheck not installed; skipped (bash -n passed)"
fi

echo "[lint] All checks passed."
