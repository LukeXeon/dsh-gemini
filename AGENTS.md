# dsh-gemini 开发与自托管重启规范

## 安全铁律
当你在 DSH（通过 `dsh-gemini`）中自托管开发本仓库时：
- **严禁直接 `kill` 或 `pkill` 正在运行的 `dsh-gemini-daemon` 或 `dsh web` 进程**（这会立刻切断当前会话的 MCP 工具链路）。
- 开发、修改、静态检查和单元测试全部在当前工作区完成，不影响正在运行的实例：
  - Rust daemon：`cd daemon && cargo clippy --all-targets -- -D warnings && cargo test`
  - DSH plugin：`cd plugin && pnpm build && pnpm test`

## 标准重启接力流程
只有当用户明确要求“重启”时，按改动范围执行对应脚本（脚本先完成全部编译，再脱离父进程延迟 2 秒平滑替换，确保当前轮次回复能正常送达）：
1. **只改了 `daemon/`（Rust 代码）**：执行 `./scripts/restart-daemon.sh`（热重启守护进程，DSH Web UI 不断线）。
2. **改了 `plugin/` 或全量更新**：执行 `./scripts/restart-all.sh`（接力重启 daemon + `dsh web`，刷新浏览器即可自动恢复当前会话）。

## 显示 / 隐藏 Gemini 窗口
- 在 DSH 输入框内直接输入斜杠命令：
  - `/gemini` 或 `/gemini toggle`：一键切换显示 / 隐藏
  - `/gemini show`：显示并激活 Gemini.app 窗口
  - `/gemini hide`：隐藏并停放到屏幕右下角 1px
  - `/gemini status`：查看 Gemini 状态与模型列表
  - `/gemini restart`：重启 Gemini.app（重新加载 MCP 工具）
- 或在终端执行 `./scripts/gemini-window.sh [show|hide|toggle|status|restart]`。
