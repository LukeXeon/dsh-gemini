# DeepGemini 开发与自托管重启规范

## 安全铁律
当你在 DSH（通过 `deepgemini`）中自托管开发本仓库时：
- **严禁直接 `kill` 或 `pkill` 正在运行的 `deepgemini-daemon` 或 `dsh web` 进程**（这会立刻切断当前会话的 MCP 工具链路）。
- 开发、修改、静态检查和单元测试全部在当前工作区完成，不影响正在运行的实例：
  - 统一多语言 Lint：`./scripts/lint.sh`（覆盖单文件 1000 行上限、Rust `fmt` + `clippy`、`plugin/` 与 `crates/daemon/web/` 的 `oxlint` + `tsc`、Shell `bash -n`）
  - Rust Workspace（`crates/xpc`、`crates/daemon`、`crates/compactor`、`crates/napi`、`crates/relay`）：`cargo test --workspace`
  - DSH plugin（含 `napi-rs` 原生 `.node` 扩展）：`cd plugin && pnpm build && pnpm test`

DSH 组合包入口在仓库根目录，`plugin/package.json` 仅转发开发命令。首次构建在根目录执行 `pnpm install --frozen-lockfile`。重启前注意当前 profile 的安装来源，只有链接到这个工作区的开发安装才会直接使用这里的插件构建产物。其他安装来源见 [README](README.md#安装)。

## 标准重启接力流程
只有当用户明确要求“重启”时，按改动范围执行对应脚本（脚本先完成全部编译，再脱离父进程延迟 2 秒平滑替换，确保当前轮次回复能正常送达）：
- **沙箱权限要求**：在 DSH 中通过 `bash` 工具执行 `./scripts/restart-all.sh` 时，**必须显式传入 `sandbox_permissions: "danger-full-access"`**（并提供 `justification`），否则新拉起的 `dsh web` 会继承 `workspace-write` 限制而无法写入 `~/.dsh`（脚本前置探测到无写权限时会立即中止并保护当前会话不断线）。
1. **只改了 `crates/daemon`、`crates/relay` 或 `crates/xpc`**，执行 `./scripts/restart-daemon.sh`。通过 LaunchAgent 热重启 `DeepGemini.app`，DSH Web 保持运行。接力日志在 `~/Library/Logs/DeepGemini-reload.log`。
2. **只改了插件逻辑或 `crates/napi`**，执行 `./scripts/restart-all.sh --plugin-only`。跳过独立应用的重建与安装，仍会构建组合包并接力重启守护进程和 `dsh web`。组合包构建也会编译原生组件。
3. **全量更新（`crates/` + `plugin/`）**，执行 `./scripts/restart-all.sh`。脚本重建原生应用和插件，接力重启守护进程和 `dsh web`，刷新浏览器后可恢复当前会话。

`crates/relay` 构建独立的 Rust 可执行文件 `deepgemini-relay`，随菜单栏应用签名分发。修改转接器后需要重建独立应用，不能只用 `--plugin-only`。两种重启脚本都通过 `scripts/reload-agent.sh` 等待 launchd 释放服务名并检查 XPC 健康状态。

## 本地代码签名与辅助功能（TCC）权限持久化
- 开发构建会优先使用指定的签名身份或已有证书，找不到可用身份时会尝试创建 `DeepGemini Local Dev`。组合包安装使用 `--from-package`，不会自动创建证书。没有可用的指定身份或本地开发证书时会使用临时签名。
- 应用标识和 LaunchAgent 标签使用 `io.deepgemini.daemon`。签名身份变化后应检查 `axTrusted`。

## 显示 / 隐藏 Gemini 窗口
- 通过 macOS 顶部菜单栏的 **DeepGemini** 控制面板一键显示 / 隐藏窗口、重启 Gemini、查看自动健康巡检或修复本地 MCP 连接。
- 或在终端执行 `./scripts/gemini-window.sh [show|hide|toggle|status|health|panel|restart]`（隐藏时停放至虚拟显示器）。
