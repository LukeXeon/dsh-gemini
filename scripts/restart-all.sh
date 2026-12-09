#!/usr/bin/env bash
# Self-hosting relay restart: rebuild DSH Gemini.app + plugin first, then detach and smoothly
# restart both DSH Gemini.app and `dsh web` after 2s so the current agent turn can finish cleanly.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${DSH_GEMINI_APP_DIR:-$HOME/Applications}/DSH Gemini.app"
PROFILE_PATCH_FILE="${DSH_PROFILE_DIR:-$HOME/.dsh/profiles/web}/cordis.patch.yml"
PATCH_FILE="${DSH_GEMINI_PATCH_FILE:-$ROOT/plugin/cordis.patch.yml}"
if [[ -z "${DSH_GEMINI_PATCH_FILE:-}" && -f "$PROFILE_PATCH_FILE" ]] && grep -Eq 'id:[[:space:]]*["'\'']?dsh-gemini["'\'']?' "$PROFILE_PATCH_FILE" 2>/dev/null; then
  # Profile patch already mounts dsh-gemini; avoid double-inserting the same plugin ID.
  PATCH_FILE=""
fi
DSH_LOG="/tmp/dsh-gemini-web.log"
RESTART_LOG="/tmp/dsh-gemini-restart.log"

# Pre-flight check: ensure the new `dsh web` process will have write access to ~/.dsh
# BEFORE stopping the currently running instance.
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
if [[ -d "$DSH_HOME_DIR" ]]; then
  PROBE_FILE="$DSH_HOME_DIR/.dsh-gemini-restart-probe.$$"
  if ! (: > "$PROBE_FILE") 2>/dev/null; then
    echo "[dsh-gemini] 错误：当前执行环境无权写入 $DSH_HOME_DIR（处于受限文件沙箱模式）。" >&2
    echo "[dsh-gemini] 请在调用 DSH bash 工具时传入 sandbox_permissions=\"danger-full-access\"，或在系统终端运行本脚本。当前服务未中断。" >&2
    exit 1
  fi
  rm -f "$PROBE_FILE"
fi

echo "[dsh-gemini] 1/2 Building standalone DSH Gemini.app..."
if [[ "${1:-}" != "--plugin-only" ]]; then
  "$ROOT/scripts/build-app.sh"
fi

echo "[dsh-gemini] 2/2 Building DSH plugin..."
(cd "$ROOT/plugin" && pnpm build)

OLD_DAEMON_PIDS="$(lsof -tiTCP:41936 -sTCP:LISTEN || pgrep -f "dsh-gemini-daemon" || true)"
OLD_DSH_PIDS="$(lsof -tiTCP:3080 -sTCP:LISTEN || true)"

# Detect the working directory of the running `dsh web` process so `pnpm dsh web` restarts cleanly.
DSH_CWD="${DSH_REPO_DIR:-}"
if [[ -z "$DSH_CWD" && -n "$OLD_DSH_PIDS" ]]; then
  FIRST_DSH_PID="$(printf '%s\n' "$OLD_DSH_PIDS" | head -n 1)"
  DSH_CWD="$(lsof -a -p "$FIRST_DSH_PID" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1 || true)"
fi
if [[ -z "$DSH_CWD" && -d "$(dirname "$ROOT")/deepseek-harness" ]]; then
  DSH_CWD="$(dirname "$ROOT")/deepseek-harness"
fi
DSH_CWD="${DSH_CWD:-$ROOT}"

DELAY_SECS="${DSH_RESTART_DELAY_SECS:-2}"

perl -MPOSIX -e 'POSIX::setsid(); open STDIN, "</dev/null"; open STDOUT, ">", $ARGV[0] or open STDOUT, ">/dev/null"; open STDERR, ">&STDOUT"; shift @ARGV; exec @ARGV' -- "$RESTART_LOG" bash -c '
  echo "[dsh-gemini-restart] $(date "+%Y-%m-%d %H:%M:%S") scheduled relay sleeping ${7}s..."
  sleep "$7"
  echo "[dsh-gemini-restart] stopping old daemon ($1) and dsh web ($2)..."
  for pid in $1 $2; do
    kill "$pid" 2>/dev/null || true
  done
  for _ in $(seq 1 35); do
    alive=0
    for pid in $1 $2; do
      if kill -0 "$pid" 2>/dev/null; then
        alive=1
        break
      fi
    done
    d_up="$(lsof -tiTCP:41936 -sTCP:LISTEN 2>/dev/null || true)"
    w_up="$(lsof -tiTCP:3080 -sTCP:LISTEN 2>/dev/null || true)"
    m_up="$(lsof -tiTCP:41937 -sTCP:LISTEN 2>/dev/null || true)"
    if [[ "$alive" -eq 0 && -z "$d_up" && -z "$w_up" && -z "$m_up" ]]; then
      break
    fi
    sleep 0.3
  done
  for pid in $1 $2 $(lsof -tiTCP:41936 -tiTCP:3080 -tiTCP:41937 -sTCP:LISTEN 2>/dev/null || true); do
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
    fi
  done
  sleep 0.3

  echo "[dsh-gemini-restart] launching $3 ..."
  open -g -j -a "$3" --args --background
  for _ in $(seq 1 40); do
    if curl -sf http://127.0.0.1:41936/health >/dev/null 2>&1; then
      break
    fi
    sleep 0.3
  done

  if ! command -v node >/dev/null 2>&1 && [[ -s "$HOME/.nvm/nvm.sh" ]]; then
    source "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
    nvm use 24 >/dev/null 2>&1 || true
  fi

  PATCH_ARGS=()
  if [[ -n "$4" ]]; then
    PATCH_ARGS=(--patch "$4")
  fi

  cd "$6"
  echo "[dsh-gemini-restart] starting dsh web in $6 (${PATCH_ARGS[*]:-profile-patch}) -> $5"
  if command -v pnpm >/dev/null 2>&1 && [[ -f package.json ]]; then
    exec pnpm dsh web "${PATCH_ARGS[@]}" --no-open </dev/null >"$5" 2>&1
  elif command -v dsh >/dev/null 2>&1; then
    exec dsh web "${PATCH_ARGS[@]}" --no-open </dev/null >"$5" 2>&1
  else
    exec npx --yes @deepseek-ai/dsh web "${PATCH_ARGS[@]}" --no-open </dev/null >"$5" 2>&1
  fi
' _ "$OLD_DAEMON_PIDS" "$OLD_DSH_PIDS" "$APP_PATH" "$PATCH_FILE" "$DSH_LOG" "$DSH_CWD" "$DELAY_SECS" &

echo "已安排在 ${DELAY_SECS} 秒后接力重启 DSH Gemini.app 与 DSH Web UI（cwd: ${DSH_CWD}，接力日志：${RESTART_LOG}，服务日志：${DSH_LOG}），刷新浏览器即可接续当前会话。"
