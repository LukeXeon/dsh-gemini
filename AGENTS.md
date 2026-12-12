# DeepGemini 开发与自托管重启规范

## 安全铁律
当你在 DSH（通过 `deepgemini`）中自托管开发本仓库时：
- **严禁直接 `kill` 或 `pkill` 正在运行的 `deepgemini-daemon` 或 `dsh web` 进程**（这会立刻切断当前会话的 MCP 工具链路）。
- 开发、修改、静态检查和单元测试全部在当前工作区完成，不影响正在运行的实例：
  - 统一多语言 Lint：`./scripts/lint.sh`（覆盖单文件 1000 行上限、Rust `fmt` + `clippy`、`plugin/` 与 `crates/daemon/web/` 的 `oxlint` + `tsc`、Shell `bash -n`）
  - Rust Workspace（`crates/xpc` + `crates/daemon` + `crates/napi`）：`cargo test --workspace`
  - DSH plugin（含 `napi-rs` 原生 `.node` 扩展）：`cd plugin && pnpm build && pnpm test`

## 标准重启接力流程
只有当用户明确要求“重启”时，按改动范围执行对应脚本（脚本先完成全部编译，再脱离父进程延迟 2 秒平滑替换，确保当前轮次回复能正常送达）：
- **沙箱权限要求**：在 DSH 中通过 `bash` 工具执行 `./scripts/restart-all.sh` 时，**必须显式传入 `sandbox_permissions: "danger-full-access"`**（并提供 `justification`），否则新拉起的 `dsh web` 会继承 `workspace-write` 限制而无法写入 `~/.dsh`（脚本前置探测到无写权限时会立即中止并保护当前会话不断线）。
1. **只改了 `crates/daemon` 或 `crates/xpc`**：执行 `./scripts/restart-daemon.sh`（通过 LaunchAgent `io.deepgemini.daemon` 热重启 `DeepGemini.app` 守护进程，DSH Web UI 不断线）。
2. **只改了 `plugin/` 或 `crates/napi`**：执行 `./scripts/restart-all.sh --plugin-only`（跳过 daemon 编译，接力重启 daemon + `dsh web`）。
3. **全量更新（`crates/` + `plugin/`）**：执行 `./scripts/restart-all.sh`（接力重启 LaunchAgent `DeepGemini.app` + `dsh web`，刷新浏览器即可自动恢复当前会话）。

## 本地代码签名与辅助功能（TCC）权限持久化
- `./scripts/build-app.sh` 会自动在登录钥匙串中复用或首次自动创建自签名代码签名证书 `DeepGemini Local Dev`，使 `DeepGemini.app` 的 Designated Requirement 绑定到固定证书指纹，避免每次 rebuild 重授辅助功能权限。

## 显示 / 隐藏 Gemini 窗口
- 通过 macOS 顶部菜单栏的 **DeepGemini** 控制面板一键显示 / 隐藏窗口、重启 Gemini、查看自动健康巡检或修复本地 MCP 连接。
- 或在终端执行 `./scripts/gemini-window.sh [show|hide|toggle|status|restart]`（隐藏时停放至虚拟显示器）。
