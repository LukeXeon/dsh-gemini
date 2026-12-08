# dsh-gemini

在 **DeepSeek Harness (`dsh`)** 中直接驱动 **macOS Gemini 桌面版的任务模式（Task Mode + 原生 MCP）**，无需自建编码 IDE，也无需将 Gemini 降级为 prompt 拼接的伪工具调用。

## 背景与定位

**DeepSeek Harness (`dsh`)** 已经具备完善的编码 Agent 基础设施（Web/Desktop UI、会话日志、沙箱、权限审批、Diff 视图、终端、附件管理与插件体系），而 macOS 上的 **Gemini 桌面版** 提供了强大的任务模式（Task Mode）与原生 MCP 支持。

`dsh-gemini` 通过一个轻量的本地 Rust 守护进程（`dsh-gemini-daemon`）配合**零第三方运行时依赖**的 DSH Cordis 插件（`@dsh-gemini/plugin`），将 Gemini 桌面版直接接入 `dsh`，使其成为原生模型提供方（`Gemini Desktop`）：

- **额度**：使用 Gemini App 的任务模式额度（与普通对话共用 Gemini App 额度池），不进入 Antigravity / 代码模式。
- **不修改 Gemini**：不注入、不篡改 Gemini.app 本体，仅在 `~/.gemini/config/mcp_config.json` 中维护独立的 `dsh` 条目（不影响已有其他 MCP 配置），通过 macOS Accessibility API 操控隐藏停放的 Gemini 窗口。
- **内置状态与权限引导**：在 DSH Web 界面内嵌悬浮引导卡片，当缺少 macOS 辅助功能权限、未安装或未登录 Gemini、或守护进程离线时自动提示，并支持一键打开「系统设置 › 隐私与安全性 › 辅助功能」或显示 Gemini 窗口，授权/恢复后自动消失。

## 工作原理

```
DeepSeek Harness (Web/Desktop UI · Session Log · 沙箱 · 审批 · Diff · 终端)
  └── @dsh-gemini/plugin (零依赖 Cordis 插件)
        ├── GeminiDesktopAdapter (ctx.llm -> provider: "gemini-desktop")
        │     ├── 维护 replayState（复用同一 Gemini 对话，仅发送增量消息）
        │     ├── 物化粘贴图片附件传给 Gemini，结束后自动清理临时文件
        │     ├── 辅助请求（如会话标题生成）自动新建临时对话并在结束后删除
        │     └── 消费 daemon SSE，输出 reasoning-delta / text-delta
        ├── Gemini 控制面板（右下角状态胶囊：显示/隐藏窗口 · 重启 · 刷新模型 · 自检 · 权限引导 · MCP 调用记录）
        └── McpBridgeServer (http://127.0.0.1:41937/mcp, Bearer 认证)
              └── 动态暴露 DSH ctx.tools 给 Gemini.app；每次调用回落到
                  ctx.tools.execute()（完整走 DSH 审批与沙箱，执行摘要写入推理流与控制面板）
                      ▲
                      │ 原生 MCP (Streamable HTTP JSON-RPC)
                      │
                 Gemini.app（任务模式，窗口停放至右下角 1px + AXObserver 防闪烁）
                      ▲
                      │ macOS Accessibility API
                      │
        dsh-gemini-daemon (Rust HTTP/SSE 守护进程 @127.0.0.1:41936)
```

1. 启动后，插件在 `127.0.0.1:41937/mcp` 拉起本地 MCP 桥，向 `dsh-gemini-daemon` 注册 `~/.gemini/config/mcp_config.json` 中的 `dsh` 条目，并在 DSH 中注册 `Gemini Desktop` 提供方与 Web 控制面板。
2. 你在 DSH 中发送消息时，插件把增量消息加上 `[DSH sid=<sessionId> turn=<nonce>]` 头发送给 daemon；daemon 通过 AX 操作 Gemini.app（新建或复用对话 → 切到「任务」→ 选模型 → 粘贴文本/图片 → 发送）并持续通过 SSE 推送思考步骤、Markdown 增量和完成状态。
3. Gemini 在执行任务时通过 `client:execute_mcp` 回调本地 MCP 桥，携带 `_dsh_sid`；插件据此定位到对应的 DSH Agent，调用 `ctx.tools.execute()` 走 DSH 原生审批与沙箱执行，并将执行摘要实时写入推理流与控制面板调用记录（完全符合 DSH Session Log v4 完整性校验，历史记录永不损坏）。

## 架构边界与已知限制

由于底层驱动的是 **Gemini 桌面客户端 UI（而非无状态 HTTP API）**，这套架构存在以下固有边界，无法凭空绕过：

- **上下文压缩（Compaction）无法真正改写云端历史**：
  - Gemini 对话的上下文由 Gemini 客户端/云端持有，本地无法通过 AX API 直接编辑、删减或替换已有对话里的历史消息。
  - 当 DSH 发起辅助摘要请求（例如标题生成或压缩总结，`purpose` 属于辅助任务）时，插件会开一个临时 Gemini 对话完成生成后自动删除它；**但主会话对应的云端 Gemini 对话历史不会被同步裁剪**。如果上下文过长，实际需要开启新会话才能彻底脱离旧上下文。
- **Token 用量为本地估算值**：
  - Gemini 桌面版界面不暴露服务端计费的精确 prompt/completion token 计数；插件通过开源库 [ai-tokenizer](https://github.com/coder/ai-tokenizer)（采用 Gemini 3 Pro 校准系数）在本地估算每轮输入、缓存复用、推理与输出 token，并上报给 DSH `usage` 通道及控制面板展示。
- **工具循环由 Gemini 主导，而非 DSH LLM 循环主导**：
  - DSH 对接常规 API 模型时，是 DSH 自己驱动 `LLM -> tool-call -> tool-result -> LLM`；而在 `dsh-gemini` 中，多步工具调用循环在 Gemini 云端任务模式内完成，本地工具通过 MCP 桥反向回调 DSH 执行。
  - 单次 MCP 工具调用受 Gemini 云端约 ~20 秒的超时限制（长时间运行的命令需转后台或分步读取）。
  - Gemini 自身的内置能力（如内置联网搜索、内部思考）不会作为 DSH 的本地工具卡片落盘。
  - 模型偶尔可能忽略 MCP 工具而直接回答；插件通过 MCP server 描述引导其优先使用 `dsh` 工具。
- **macOS 与 Gemini UI 结构依赖**：
  - 仅支持 macOS（需在 **系统设置 › 隐私与安全性 › 辅助功能** 中为终端或 daemon 授权），且需已安装并登录支持任务模式的 Gemini.app。
  - Gemini.app 必须在后台持续运行，Dock 图标会一直保留（窗口通过停放至右下角 1px + `AXObserver` 防闪烁来隐藏，不修改 Gemini 本体）。
  - 控件定位依赖 Gemini 的 Accessibility 树和本地化文案；Gemini 大版本改版若导致自检失败，需要更新 `daemon/src/gemini/ui.rs`。

## 环境要求与构建

要求：macOS 14+、已登录的 Gemini 桌面版（支持任务模式）、Rust 1.85+、Node.js >= 24.9.0（推荐 `nvm install 24 && nvm use 24`）。

```bash
# 1. 构建 Rust AX 守护进程
cd daemon && cargo build --release

# 2. 编译 DSH Cordis 插件（零第三方运行时依赖）
cd ../plugin && ./node_modules/.bin/tsc -p tsconfig.json
```

## 运行与常用命令

```bash
# 一键启动 daemon + dsh web（自动加载 plugin/cordis.patch.yml）
./scripts/start.sh
```

启动后在 DSH 界面右上角模型选择器中选择 **Gemini Desktop** 即可使用。

### Web 控制面板

启动后，DSH Web 右下角会常驻一个 **Gemini 状态胶囊**，点击即可展开完整控制面板（缺少权限、未登录或守护进程离线时会自动弹出引导）：

- **一键控制**：显示 / 隐藏 Gemini 窗口、重启 Gemini（重新加载 MCP 工具）、刷新模型列表、运行自检、打开 macOS 辅助功能设置
- **状态总览**：驱动阶段、辅助功能授权、窗口停放状态、当前/可用模型、Gemini 版本与语言、任务模式与额度
- **MCP 诊断**：实时显示桥接连通状态、工具数量、调用/失败计数及最近工具调用记录

### 开发重启接力脚本

在开发调试 `dsh-gemini` 本身时，可使用以下脚本平滑重启对应组件：

```bash
./scripts/restart-daemon.sh   # 重新编译 release daemon 并安全替换端口 41936 上的旧进程
./scripts/restart-dsh.sh      # 重新编译插件并重启 dsh web
```

更多开发与接力约定见 [AGENTS.md](AGENTS.md)。

## 测试

```bash
# Rust 守护进程 lint + 单元测试
cd daemon && cargo clippy --all-targets -- -D warnings && cargo test

# TS 插件编译 + 单元测试（需 Node 24）
cd plugin && ./node_modules/.bin/tsc -p tsconfig.json && node --test test/*.test.mjs
```
