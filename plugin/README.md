# Gemini Desktop (`@dsh-gemini/plugin`)

在 **DeepSeek Harness（DSH）** 中接入 **macOS Gemini 桌面版任务模式（Task Mode）** 的插件。插件在本地运行 MCP 桥接服务并与 `DSH Gemini.app` 守护进程通信，使 Gemini 能够通过原生 MCP 调用 DSH 的本地工具（经过 DSH 审批、沙箱、Diff 与 Session Log v4），并在输入框底部展示实时配额状态胶囊。

## 运行要求

- **仅支持 macOS（`darwin`）**，macOS 14+。
- 已安装并登录支持任务模式的 **Gemini.app**（隐藏时停放至虚拟显示器后台运行）。
- 已构建并运行 `DSH Gemini.app` 守护进程，且在 **系统设置 › 隐私与安全性 › 辅助功能** 中完成授权。

## 核心能力

- **原生模型提供方**：在模型选择器中注册 `Gemini Desktop`（默认路由 `gemini-desktop`），复用 Gemini.app 侧栏对话、思考与回答流式输出及多模态图片输入。
- **DSH 原生工具桥接**：通过匿名 macOS XPC 端点与 `DSH Gemini.app` 内置的 `dsh-gemini-mcp` stdio shim 提供零端口、零令牌的 MCP 桥接服务，向 Gemini 暴露默认 Agent Preset、活跃 Agent 与全局 `ctx.tools` 工具集，并随 `tools/change` 动态广播更新。
- **会话生命周期同步**：随 DSH 会话停止、归档、取消归档自动停止或回收对应的 Gemini 侧栏对话；会话标题直接镜像 Gemini 侧栏生成的原生标题。
- **配额状态胶囊**：通过 `/dsh-gemini/status` 与输入框底部 `conversation.composer.dock` 插槽实时显示 5 小时 / 周额度与运行状态。

## 凭据与本地文件

全链路（插件 ↔ `DSH Gemini.app` ↔ `dsh-gemini-mcp` stdio shim）均采用 macOS 原生 XPC 通信，由内核按同 UID 鉴权，零本地 TCP 监听端口、零共享认证令牌文件。本地配置仅维护：

- `~/.gemini/config/mcp_config.json`：仅维护独立的 `dsh` stdio MCP 服务条目（指向 `/Applications/DSH Gemini.app/Contents/MacOS/dsh-gemini-mcp`），不修改其他配置。

## 已知限制

- **上下文压缩**：Gemini 桌面版在云端管理上下文，不支持原地压缩；触发 `/compact` 或自动压缩时，插件在本地返回占位摘要并继续复用原对话。
- **Token 用量估算**：客户端不暴露服务端计费 Token，插件使用 `ai-tokenizer` 在本地估算每轮输入、缓存复用、推理与输出 Token。
- **MCP 单次调用超时**：受 Gemini 云端约 20 秒的 MCP 调用超时限制，桥接层会将 `wait_agent`、阻塞式 `job_output` 与可转后台的前台 `bash` 等待时间控制在 15 秒以内。
- **依赖界面结构**：守护进程依赖 Gemini.app 的 Accessibility 树定位控件，客户端大版本改版后可能需要同步更新守护进程。
