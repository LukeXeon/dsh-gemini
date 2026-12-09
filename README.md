# dsh-gemini

在 **DeepSeek Harness (`dsh`)** 中直接驱动 **macOS Gemini 桌面版的任务模式（Task Mode + 原生 MCP）**，无需自建编码 IDE，也无需将 Gemini 降级为 prompt 拼接的伪工具调用。

## 背景与定位

**DeepSeek Harness (`dsh`)** 已经具备完善的编码 Agent 基础设施（Web/Desktop UI、会话日志、沙箱、权限审批、Diff 视图、终端、附件管理与插件体系），而 macOS 上的 **Gemini 桌面版** 提供了强大的任务模式（Task Mode）与原生 MCP 支持。

`dsh-gemini` 通过独立的 macOS **Tauri 菜单栏守护应用（`DSH Gemini.app` / `dsh-gemini-daemon`）** 配合轻量的 DSH Cordis 插件（`@dsh-gemini/plugin`，不依赖 `@deepseek-ai/*` 运行时包，仅依赖 `ai-tokenizer` 做本地 token 估算），将 Gemini 桌面版直接接入 `dsh`，使其成为原生模型提供方（`Gemini Desktop`）：

- **额度**：使用 Gemini App 的任务模式额度（与普通对话共用 Gemini App 额度池），不进入 Antigravity / 代码模式。如果上次读取「用量限额」时额度池已用完，发送前会先重新读取一次（60 秒内读过就直接用），仍然用完就不把消息发给 Gemini、直接报错，已重置则照常发送。发送后如果输入框拒绝提交，或 Gemini 在这条消息之后显示用量上限提示且没有回答，也会立即结束本轮。这些情况下 DSH 收到的错误码都是 `QUOTA`，并附带已用完额度池的重置时间。
- **不修改 Gemini**：不注入、不篡改 Gemini.app 本体，仅在 `~/.gemini/config/mcp_config.json` 中维护独立的 `dsh` 条目（不影响已有其他 MCP 配置），通过 `waterkit-automation` 虚拟显示器 + macOS Accessibility API 在后台离屏驱动 Gemini 窗口。
- **分时时间片轮转 AX 调度（多会话并发）**：将多会话消息提交、流式观测（950ms 时间片轮转 + 待确认/完成状态抢占）、离屏官方配额读取、模型切换与历史会话清理拆分为独立 AX 时间片，支持多个 DSH 会话同时运行并按 `_dsh_sid` 严格隔离 MCP 工具回调。
- **按 Topic 组织的零重复菜单栏控制面板**：`DSH Gemini.app` 常驻 macOS 菜单栏，所有状态（5 小时额度与周额度进度条、模型目录、侧栏会话、12 项链路健康度）均在后台空闲时间片自动同步，按「额度与用量 / 模型与路由 / 会话与任务 / MCP 桥接 / 运行时与状态」5 个 Topic 呈现，零重复控件、零手动刷新按钮、零无关开关。

## 工作原理

```
DeepSeek Harness (Web/Desktop UI · Session Log v4 · 沙箱 · 审批 · Diff · 终端)
  └── @dsh-gemini/plugin (轻量 Cordis Host + Client 插件，仅依赖 ai-tokenizer，导出原生 Config Schema)
        ├── GeminiDesktopAdapter (ctx.llm -> provider: "gemini-desktop")
        │     ├── 维护 replayState（复用同一 Gemini 对话，隔离 subagent_fork，/compact 本地占位应答并保持原对话）
        │     ├── Step-Yielding TurnBridge（将 MCP 工具调用原生 yield 为 DSH tool-call，支持 ImageBlock 多模态回传）
        │     ├── 物化粘贴图片附件传给 Gemini，结束后自动清理临时文件
        │     ├── 会话标题直接同步复用 Gemini.app 首轮回复后自动生成的原生侧栏标题（中断/离线时本地词边界兜底），零外部接口依赖
        │     └── 消费 daemon SSE，输出 reasoning-delta / text-delta / usage 及标准 LlmFailure 错误码（QUOTA/AUTH 等）
        ├── DSH 宿主事件与前端槽位集成
        │     ├── 监听 workspace/session-stop · session-archived · session-unarchiving 自动停止并回收 Gemini 侧栏对话
        │     ├── 监听 tools/change 通过 MCP Streamable HTTP SSE 推送 notifications/tools/list_changed
        │     └── 注册 /dsh-gemini/status 与 conversation.composer.dock 输入框底部实时 5h/周配额状态胶囊
        └── McpBridgeServer (http://127.0.0.1:41937/mcp, Bearer 认证)
              └── 合并默认 Agent Preset、活跃 Agent 与全局 ctx.tools 暴露给 Gemini.app；
                  通过 TurnBridge 交由 DSH agent-loop 原生执行（完整走审批、沙箱、Diff 与 Session Log v4）
                      ▲
                      │ 原生 MCP (Streamable HTTP JSON-RPC)
                      │
                 Gemini.app（任务模式，后台停放至虚拟显示器 + AXObserver 防抢焦）
                      ▲
                      │ macOS Accessibility API
                      │
        DSH Gemini.app / dsh-gemini-daemon (Tauri 菜单栏应用 + Rust HTTP/SSE 守护进程 @127.0.0.1:41936)
```

1. 启动后，插件先获取默认 Agent Preset 工具作用域，在 `127.0.0.1:41937/mcp` 拉起本地 MCP 桥，按需自动启动 `DSH Gemini.app`，向 daemon 注册 `~/.gemini/config/mcp_config.json` 中的 `dsh` 条目，并在 DSH 中注册 `Gemini Desktop` 模型提供方。
2. 你在 DSH 中发送消息时，插件把增量消息加上 `[DSH sid=<sessionId> turn=<nonce>]` 头发送给 daemon；daemon 通过 AX 操作 Gemini.app（新建或复用对话 → 切到「任务」→ 选模型 → 粘贴文本/图片 → 发送）并持续通过 SSE 推送思考步骤、Markdown 增量和完成状态。
3. Gemini 在执行任务时通过 `client:execute_mcp` 回调本地 MCP 桥，携带 `_dsh_sid`；插件通过 Step-Yielding `TurnBridge` 将工具调用原生 yield 给 DSH `agent-loop`，由 DSH 渲染原生 `ToolCallTree` 卡片、执行审批与沙箱、写入合规的 Session Log v4，并在下一步将 `tool/result` 回填给挂起的 MCP 请求，继续消费同一条 Gemini SSE 流。工具执行期间到达的新输入（子代理 `send_message`、子代理完成通知、用户追加的消息、运行时提示）会以 `<dsh-new-input>` 块附在这次回填的工具结果末尾，因为 Gemini 在任务进行中只能收到工具结果。
4. 如果 DSH 在工具执行期间取消了这一轮（用户停止、`interrupt_agent`、父会话取消），插件会立即停止对应的 Gemini 任务。

## 架构边界与已知限制

由于底层驱动的是 **Gemini 桌面客户端 UI（而非无状态 HTTP API）**，这套架构存在以下固有边界，无法凭空绕过：

- **上下文压缩（Compaction）为轻量空操作（假装压缩）**：
  - Gemini 桌面版客户端原生管理云端对话上下文，不支持原地上下文压缩。
  - 当 DSH 触发 `/compact` 或自动压缩（`purpose: 'compaction'`）时，插件不唤起 Gemini 窗口，直接本地返回轻量占位摘要完成检查点；后续轮次继续复用原有 Gemini 对话，不轮换也不删除旧对话。
- **Token 用量为本地估算值**：
  - Gemini 桌面版界面不暴露服务端计费的精确 prompt/completion token 计数；插件通过开源库 [ai-tokenizer](https://github.com/coder/ai-tokenizer)（采用 Gemini 3 Pro 校准系数）在本地估算每轮输入、缓存复用、推理与输出 token，并上报给 DSH `usage` 通道及控制面板展示。
- **工具循环由 Gemini 主导，而非 DSH LLM 循环主导**：
  - DSH 对接常规 API 模型时，是 DSH 自己驱动 `LLM -> tool-call -> tool-result -> LLM`；而在 `dsh-gemini` 中，多步工具调用循环在 Gemini 云端任务模式内完成，本地工具通过 MCP 桥反向回调 DSH 执行。
  - 单次 MCP 工具调用受 Gemini 云端约 ~20 秒的超时限制（长时间运行的命令需转后台或分步读取）。因此 MCP 桥会把 `wait_agent`、带 `wait: true` 的 `job_output` 以及支持自动转后台任务的前台 `bash` 等待上限控制在 15 秒以内（`wait_agent` 最少 10 秒），超时后转后台或由模型再次调用收集结果。
  - Gemini 自身的内置能力（如内置联网搜索、内部思考）不会作为 DSH 的本地工具卡片落盘。
  - 模型偶尔可能忽略 MCP 工具而直接回答；插件通过 MCP server 描述引导其优先使用 `dsh` 工具。
- **macOS 与 Gemini UI 结构依赖**：
  - 仅支持 macOS（需在 **系统设置 › 隐私与安全性 › 辅助功能** 中为 `DSH Gemini.app` 授权），且需已安装并登录支持任务模式的 Gemini.app。
  - Gemini.app 必须在后台持续运行，Dock 图标会一直保留（隐藏时窗口移至虚拟显示器离屏渲染 + `AXObserver` 防抢焦，不修改 Gemini 本体）。
  - 控件定位依赖 Gemini 的 Accessibility 树和本地化文案；Gemini 大版本改版若导致自检失败，需要更新 `daemon/src/gemini/ui.rs`。

## 环境要求与构建

要求：macOS 14+、已登录的 Gemini 桌面版（支持任务模式）、Rust 1.85+、Node.js >= 24.9.0（推荐 `nvm install 24 && nvm use 24`）。

```bash
# 1. 构建并签名独立的 macOS 菜单栏应用（/Applications/DSH Gemini.app；没有写权限时可设 DSH_GEMINI_APP_DIR="$HOME/Applications"）
./scripts/build-app.sh

# 2. 编译 DSH Cordis 插件
cd plugin && pnpm build

# 3. 以组合包形式把插件链接进 DSH 的 web profile（只需一次，start.sh 发现未安装时会自动执行）
dsh plugin --profile web add "link:$PWD"
```

## 运行与常用命令

```bash
# 一键启动 DSH Gemini.app + dsh web（插件组合包未安装时先链接进 web profile）
./scripts/start.sh
```

启动后在 DSH 界面右上角模型选择器中选择 **Gemini Desktop** 即可使用。

### 菜单栏控制面板与窗口控制

`DSH Gemini.app` 启动后常驻 macOS 顶部菜单栏，点击图标即可打开按 Topic 分区的控制面板（也可在终端运行 `./scripts/gemini-window.sh [show|hide|toggle|status|restart]`）：

- **额度与用量**：后台虚拟屏静默采集 **5 小时额度**、**周额度进度条**、重置时间与剩余点数，并展示本地估算 Token 用量（支持一键清零累计）
- **模型与路由**：后台自动感知并持久化任务模式模型列表，点击任意模型即可分时切换默认模型
- **会话与任务**：实时展示多会话 AX 时间片轮转队列、直接在面板内审批 Gemini 确认卡、停止活跃会话或按时间片批量清理非活跃临时会话
- **MCP 桥接**：实时检查 `mcp_config.json` 注册健康度、已暴露 DSH 工具清单与最近工具调用耗时流水
- **运行时与状态**：展示 AX 调度器时间片计数、虚拟显示器隔离状态、12 项实时链路健康巡检（Gemini 尚未就绪时也会巡检，便于看出卡在哪一项），以及唯一的重启 Gemini / 应急主屏显隐 / 辅助功能授权入口

### 开发重启接力脚本

在开发调试 `dsh-gemini` 本身时，可使用以下脚本平滑重启对应组件：

```bash
./scripts/restart-daemon.sh              # 重新构建 DSH Gemini.app 并热重启（DSH Web UI 不断线）
./scripts/restart-all.sh                 # 重新构建 DSH Gemini.app + 插件，并接力重启 daemon 与 dsh web
./scripts/restart-all.sh --plugin-only   # 仅重新编译插件并接力重启（跳过 Rust 编译）
```

更多开发与接力约定见 [AGENTS.md](AGENTS.md)。

## 测试

```bash
# Rust 守护进程 lint + 单元测试
cd daemon && cargo clippy --all-targets -- -D warnings && cargo test

# TS 插件编译 + 单元测试（需 Node 24）
cd plugin && pnpm build && pnpm test
```
