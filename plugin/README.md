# DeepGemini (`deepgemini`)

在 **DeepSeek Harness（DSH）** 中接入 **macOS Gemini 桌面版任务模式（Task Mode）** 的插件。插件在本地运行 MCP 桥接服务并与 `DeepGemini.app` 守护进程通信，使 Gemini 能够通过原生 MCP 调用 DSH 的本地工具（经过 DSH 审批、沙箱、Diff 与 Session Log v4），并在输入框底部展示实时配额状态胶囊。

## 运行要求

- **仅支持 macOS（`darwin`）**，macOS 14+。
- 已安装并登录支持任务模式的 **Gemini.app**（隐藏时停放至虚拟显示器后台运行）。
- 从[仓库根目录的安装说明](../README.md#安装)安装组合包。首次启用时会安装随包分发的 `DeepGemini.app`，需要在 **系统设置 › 隐私与安全性 › 辅助功能** 中完成授权。
- 此目录包含插件源代码和开发脚本。DSH 的组合包入口位于仓库根目录。

## 核心能力

- **原生模型提供方**：在模型选择器中注册 `DeepGemini`（默认路由 `gemini-desktop`），复用 Gemini.app 侧栏对话、思考与回答流式输出及多模态图片输入。
- **DSH 原生工具桥接**：在本地 `127.0.0.1:0`（OS 动态分配端口）提供随机 Bearer Token 认证的 MCP 桥接服务，并通过 XPC 将动态地址与令牌协商给 `DeepGemini.app` 写入配置，向 Gemini 暴露默认 Agent Preset、活跃 Agent 与全局 `ctx.tools` 工具集，并随 `tools/change` 动态广播更新。
- **会话生命周期同步**：随 DSH 会话停止、归档、取消归档自动停止或回收对应的 Gemini 侧栏对话；会话标题直接镜像 Gemini 侧栏生成的原生标题。
- **配额状态胶囊与提示**：提供 `/deepgemini/status` 状态接口，通过 `conversation.composer.dock` 插槽在输入框底部实时显示 5 小时 / 周额度与运行状态，并通过 `shell.quota-notice` 插槽展示额度用尽提示。

## 凭据与本地文件

本插件与 `DeepGemini.app` 通过 macOS 原生 XPC（`io.deepgemini.daemon.xpc`）通信，由内核按同 UID 鉴权，本地 MCP 转接器使用以下运行文件。

- `plugin/relay.mjs` 编译时嵌入 `DeepGemini.app`，注册时释放到本地，复用 DSH 的 Node.js。新建连接器时启用完整文件访问。此权限作用于转接进程，DSH 继续按项目审批工具调用。
- `~/.cache/deepgemini/` 目录权限为 0700，内含 Node 链接、独立 stdio 转接器和权限为 0600 的 `endpoint.json`。守护进程原子更新地址和凭据。
- `~/.deepgemini/connector-id` 记录已确认的 Gemini 本地连接器。首次启动由守护进程通过辅助功能关联应用。工具卡只自动处理本连接器的已知工具，实际执行仍遵循 DSH 会话权限。
- Gemini 可以缓存关联时的工具目录。修改插件后，若工具缺失，请检查 Gemini 本地连接器与 DSH 面板中的工具列表。

## 已知限制

- **上下文压缩区分忙闲路径（三级自动回退）**：Gemini 桌面版在云端管理上下文，不支持原地截断。会话空闲或溢出恢复触发压缩（`purpose: 'compaction'`）时，插件会在原 Gemini 对话内请求生成结构化检查点摘要并重锚；若压缩触发于某轮对话进行中（会话互斥锁被占用）或尚未绑定侧栏对话，为避免死锁会优先走零配置多级免费模型级联（宿主免费插件 → OpenCode v2 → Kilo AI → Pollinations），全部免费上游不可用时自动降级到本地抽取式压缩引擎（ConPACT 约束保护 + `Intl.Segmenter` + `minisearch` BM25+ + `graphology` 加权 PageRank + 次模预算选句），之后继续复用原对话。
- **中途切换模型会立即中断当前步**：会话内切换模型或提供方（`model/selection`）时会立即中止当前正在流式或等待工具的 Gemini turn，使新模型立即生效并避免与切换触发的压缩争锁。
- **Token 用量估算**：客户端不暴露服务端计费 Token，插件使用 `ai-tokenizer` 在本地估算每轮输入、缓存复用、推理与输出 Token。
- **MCP 单次调用超时**：受 Gemini 云端约 20 秒的 MCP 调用超时限制，桥接层会将 `wait_agent`、阻塞式 `job_output` 与可转后台的前台 `bash` 等待时间控制在 15 秒以内。
- **依赖界面结构**：守护进程依赖 Gemini.app 的 Accessibility 树定位控件，客户端大版本改版后可能需要同步更新守护进程。
