#!/usr/bin/env bash
# Unified multi-language static analysis & formatting check for dsh-gemini:
# 1. Rust workspace: rustfmt + clippy (-D warnings)
# 2. TypeScript / JavaScript plugin: oxlint (--deny-warnings) + tsc (--noEmit)
# 3. Shell scripts: bash -n syntax check (+ shellcheck if installed)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "[lint] 1/3 Rust (cargo fmt --check + clippy)..."
(cd "$ROOT" && cargo fmt --all -- --check)
(cd "$ROOT" && cargo clippy --workspace --all-targets -- -D warnings)

echo "[lint] 2/3 TypeScript / JavaScript (oxlint + tsc)..."
(cd "$ROOT/plugin" && pnpm lint)

echo "[lint] 3/3 Shell scripts (bash -n)..."
for sh in "$ROOT"/scripts/*.sh; do
  bash -n "$sh"
done
if command -v shellcheck >/dev/null 2>&1; then
  echo "[lint]     shellcheck..."
  shellcheck -S warning "$ROOT"/scripts/*.sh
fi

echo "[lint] All checks passed."
