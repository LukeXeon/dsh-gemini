# DeepGemini

在 **DeepSeek Harness（`dsh`）** 中直接使用 **macOS Gemini 桌面版的任务模式（Task Mode）**。Gemini 通过原生 MCP 调用 DSH 的本地工具，工具调用照常经过 DSH 的审批、沙箱、Diff 和 Session Log v4，不需要自建编码 IDE，也不用把工具调用拼进 prompt。

## 特性

- **原生模型提供方**：在 DSH 模型选择器里显示为 `DeepGemini`，使用 Gemini App 的任务模式额度（与普通对话共用同一额度池），不进入 Antigravity / 代码模式。
- **工具由 DSH 执行**：Gemini 发起的 MCP 工具调用会被转成 DSH 原生 tool-call，显示为 `ToolCallTree` 卡片，支持 ImageBlock 图片回传。
- **不修改 Gemini.app**：使用 Gemini 自带的「关联应用 → 自定义 → 本地 MCP」界面新建 DSH 连接器并勾选「授予完整文件访问权限」。Gemini 窗口停放在虚拟显示器上，在后台运行。
- **多会话并发**：多个 DSH 会话可以同时运行，每个会话轮流观察 950ms，出现待确认或已完成的会话优先处理。MCP 回调按 `_dsh_sid` 分发到对应会话。
- **额度保护**：额度用完时，消息不会发给 Gemini，DSH 直接收到 `QUOTA` 错误和重置时间。
- **菜单栏控制面板**：显示 5 小时额度和周额度、Token 活动热力图与趋势、侧栏会话管理，以及统一的「系统与工具看板」（MCP 调用统计、失败记录与健康巡检），状态在 Gemini 空闲时自动同步。

## 工作原理

### 组件

```mermaid
flowchart TB
  subgraph dsh["dsh web"]
    loop@{ shape: subproc, label: "agent-loop<br/>审批 · 沙箱 · Diff · Session Log" }
    subgraph plugin["deepgemini"]
      adapter["DeepGeminiAdapter"]
      bridge["McpBridgeServer<br/>127.0.0.1:0 (动态端口)"]
    end
  end
  daemon@{ shape: procs, label: "DeepGemini.app<br/>XPC LaunchAgent" }
  gemini@{ shape: rounded, label: "Gemini.app<br/>任务模式" }
  vd@{ shape: display, label: "虚拟显示器" }
  relay["本地 MCP 连接器<br/>Node.js stdio 转接器"]

  loop <-->|ctx.llm| adapter
  bridge -->|tool-call| loop
  adapter e1@-->|macOS XPC + napi-rs| daemon
  daemon -.->|停放窗口| vd
  daemon -.->|发布当前回环地址| relay
  daemon e2@-->|Accessibility API| gemini
  gemini e3@-->|stdio| relay
  relay -->|HTTP| bridge

  e1@{ animate: true }
  e2@{ animate: true }
  e3@{ animate: true }
```

| 组件 | 目录 | 作用 |
| --- | --- | --- |
| `deepgemini-xpc` | `crates/xpc/` | 共享 macOS 原生 XPC 传输库（基于 `rama-net-apple-xpc`），实现 Mach 服务 RPC、同 UID 鉴权、对端断连检测与反向匿名端点事件流。 |
| `DeepGemini.app` | `crates/daemon/` | Tauri 菜单栏应用与 LaunchAgent XPC 守护进程（`io.deepgemini.daemon.xpc`），前端控制面板位于 `crates/daemon/web/`（React + TypeScript）。通过 macOS Accessibility API 操作 Gemini.app，读取额度和模型列表。 |
| `deepgemini-xpc-napi` | `crates/napi/` | 面向 Node.js 的 `napi-rs` 原生 XPC 客户端绑定（编译产物拷贝至 `plugin/native/deepgemini-xpc.node`）。 |
| `deepgemini` | `plugin/` | DSH Cordis 插件。注册 `DeepGemini` 模型提供方，运行本地 MCP 桥（OS 动态端口 + 随机 Bearer Token），提供 `/deepgemini/status` 状态接口并在输入框底部显示 5 小时 / 周额度胶囊及额度用尽提示。运行时不依赖 `@deepseek-ai/*` 包。 |
| 脚本 | `scripts/` | 构建、多语言静态检查（`lint.sh`）、启动、窗口控制和接力重启。 |

插件启动时获取默认 Agent Preset 工具，在 127.0.0.1 上监听动态端口，并通过 XPC 向守护进程登记地址和随机凭据。守护进程自动完成本地应用关联，只读核对 Gemini 保存的连接器 ID、名称、启动命令和工具目录。新安装默认使用 `DeepGemini`，已有连接器会沿用登记过的名称和命令。插件换端口时只需发布新的本地地址。

转接器随 `DeepGemini.app` 一起分发，复用运行 DSH 的 Node.js。Gemini 的完整文件访问授权适用于本地转接进程，范围包括项目目录外的文件。转接器只转发请求，实际的工具执行仍由 DSH 按项目权限和审批策略处理。

Gemini 在添加应用时发现工具，执行时可能另起进程直接调用。每次请求由 `plugin/relay.mjs` 从当前用户私有的 `~/.cache/deepgemini/endpoint.json` 读取地址与凭据，转交给插件。端口或工具目录变化不会触发 Gemini 重启。关联失败可从菜单栏面板修复，也可以运行 `"$HOME/Applications/DeepGemini.app/Contents/MacOS/deepgemini-daemon" ctl repair-mcp`，随后用 `./scripts/gemini-window.sh health` 检查 `mcpConfig`。

### 一轮对话

```mermaid
sequenceDiagram
  autonumber
  participant D as DSH
  participant P as 插件
  participant M as daemon
  participant G as Gemini.app

  D->>P: ctx.llm 请求
  P->>M: 增量消息<br/>&lt;dsh-turn sid="…" turn="…" /&gt;
  M->>G: 选模型<br/>粘贴并发送
  loop 直到本轮完成
    G-->>M: 思考与回答增量
    M-->>P: XPC 反向端点流
    P-->>D: 增量输出
    opt Gemini 调用 DSH 工具
      G-->>M: DSH 连接器授权卡（如有）
      M->>G: 自动允许本次 DSH 请求
      G->>P: MCP 调用（_dsh_sid / _dsh_turn）
      P->>D: yield tool-call
      D->>D: 审批、执行
      D->>P: tool-result
      P->>G: MCP 响应
    end
  end
  P-->>D: 完成 + usage
```

- Agent Team 的每个成员使用独立会话和轮次。创建、更新和列出任务时，MCP 回执保留任务 ID、负责人、版本、状态、依赖和写入范围，完整任务说明可用 `team_task_get` 查询。DSH 日志保留原始结果。
- 同一个 DSH 会话的后续轮次复用同一个 Gemini 对话（`replayState`），`subagent_fork` 使用独立对话。
- 后台通知随工具结果传递。用户追加输入或运行策略变化会先停止旧轮次，再以新用户消息续跑并携带已完成的工具结果。
- 仅当授权卡的应用名和当前工具匹配时，才自动处理 Gemini 的一次性确认。实际执行必须匹配活动会话与轮次，交由 DSH 审批和沙箱处理。没有活动轮次的请求不会直接调用宿主工具。
- DSH 在工具执行期间取消这一轮（用户停止、`interrupt_agent`、父会话取消）时，插件会立即停止对应的 Gemini 任务。
- DSH 会话停止、归档或取消归档（`workspace/session-stop`、`session-archived`、`session-unarchiving`）时，插件会停止并回收对应的 Gemini 侧栏对话。
- 会话标题直接使用 Gemini.app 首轮回复后在侧栏生成的标题；中断或离线时，插件在本地按词边界截取一个标题。
- 粘贴的图片会先写成临时文件交给 Gemini，本轮结束后删除。

### 额度检查

```mermaid
flowchart TD
  start@{ shape: stadium, label: "DSH 发来新消息" }
  exhausted{"额度已用完？"}
  reread["超过 60 秒未读时<br/>重新读取用量限额"]
  still{"仍然用完？"}
  send["发送给 Gemini"]
  watch{"Gemini 拒收或<br/>提示用量上限？"}
  quota@{ shape: lean-r, label: "返回 QUOTA<br/>附重置时间" }
  done@{ shape: stadium, label: "正常回答" }

  start --> exhausted
  exhausted -->|否| send
  exhausted -->|是| reread --> still
  still -->|否| send
  still -->|是| quota
  send --> watch
  watch -->|是| quota
  watch -->|否| done
```

发送后，如果输入框拒绝提交，或 Gemini 在这条消息之后显示用量上限提示且没有回答，本轮也会立即以 `QUOTA` 结束。

## 已知限制

DeepGemini 依赖 Gemini 桌面客户端的界面和任务状态。

- **上下文压缩区分忙闲路径（三级自动回退）**：Gemini 桌面版在云端管理对话上下文，不支持原地截断。会话空闲或溢出恢复触发压缩（`purpose: 'compaction'`）时，插件会在原 Gemini 对话内请求生成结构化检查点摘要并重锚；若压缩触发于某轮对话进行中（会话互斥锁被占用）或尚未绑定侧栏对话，为避免死锁，插件优先通过零配置多级免费模型级联（宿主免费插件 → OpenCode v2 → Kilo AI → Pollinations）生成摘要，全部免费上游不可用时自动降级到本地抽取式压缩引擎（ConPACT 硬约束保护 + `Intl.Segmenter` + `minisearch` BM25+ + `graphology` 加权 PageRank + 次模预算选句），之后继续复用原 Gemini 对话。
- **中途切换模型会立即中断当前步**：与普通无状态 API 提供方“下一 step 生效”不同，会话内切换模型或提供方（`model/selection`）时会立即中止当前正在流式或等待工具的 Gemini turn，使新模型立即生效并避免与切换触发的压缩争锁。
- **daemon 重启瞬间的流式请求不做 N-API 层自动重发**：`send_turn` 非幂等，N-API 层仅对健康检查、模型列表、停止等幂等控制接口自动重试；若恰好撞上 daemon 重启，流会以 `TRANSPORT` 失败并交由 DSH 上层重试策略接管。
- **Token 用量是本地估算**：Gemini 桌面版不显示服务端计费的 token 数。插件用 [ai-tokenizer](https://github.com/coder/ai-tokenizer)（Gemini 3 Pro 校准系数）估算每轮的输入、缓存复用、推理和输出 token，上报给 DSH 的 `usage` 通道和控制面板。
- **工具循环由 Gemini 驱动**：对接普通 API 模型时，DSH 自己循环 `LLM → tool-call → tool-result → LLM`。这里多步工具循环在 Gemini 云端的任务模式里进行，本地工具通过 MCP 桥回调 DSH 执行。
  - Gemini 云端对单次 MCP 调用有约 20 秒超时。MCP 桥会把 `wait_agent`、带 `wait: true` 的 `job_output`，以及能自动转后台的前台 `bash` 的等待上限压到 15 秒以内（`wait_agent` 最少 10 秒），超时后转后台，或由模型再次调用来取结果。
  - Gemini 内置的联网搜索和内部思考不会作为 DSH 工具卡片记录。
  - 模型偶尔会忽略 MCP 工具直接回答；MCP server 的描述会引导它优先使用 `dsh` 工具。
- **依赖 macOS 和 Gemini 的界面结构**：控件定位依赖 Gemini 的 Accessibility 树和本地化文案。Gemini 大版本改版导致巡检失败时，需要更新 `crates/daemon/src/gemini/ui.rs` 及 `crates/daemon/src/gemini/ui/`。

> [!IMPORTANT]
> - 仅支持 macOS，需要在 **系统设置 › 隐私与安全性 › 辅助功能** 中授权 `DeepGemini.app`。
> - 需要已安装并登录支持任务模式的 Gemini.app，并保持它在后台运行。Gemini 的 Dock 图标会一直存在；隐藏时窗口停放在虚拟显示器上渲染。

## 安装

需要 macOS 14+、支持任务模式且已登录的 Gemini.app、Node.js 24.9+ 和支持组合包的 DSH。DeepGemini 的仓库根目录就是 DSH 组合包，插件管理器会按包名加载服务端和网页客户端。

### 使用本机架构的预编译包

在 DSH 插件管理器中安装 `deepgemini-0.3.0.tgz` 的绝对路径，或在安装包所在目录执行以下命令。

```bash
dsh plugin --profile web add "file:$PWD/deepgemini-0.3.0.tgz"
dsh web
```

包内包含 macOS 守护进程、MCP 转接器、XPC 原生扩展和控制面板。第一次启用时插件会把签名应用安装到 `~/Applications/DeepGemini.app`，并在用户的 `~/Library/LaunchAgents` 中注册 XPC 服务。安装包和运行 DSH 的 Node.js 应使用相同的 CPU 架构。请保留本地安装包，方便 pnpm 重新安装依赖。

按系统提示授予 DeepGemini 辅助功能权限，然后在 DSH 模型选择器中选择 **DeepGemini**。插件复用 `gemini-desktop` 路由，已有会话和模型选择继续有效。已有安装也会沿用原来的 LaunchAgent 标识、连接器、缓存和会话目录。首次建立 Gemini 本地连接时会开启转接器的完整文件访问，DSH 按各自的项目策略审批工具。

### 从源码构建

需要 Xcode Command Line Tools、Rust 1.95+ 和 pnpm 11。在 DSH 插件管理器中输入 `github:LukeXeon/DeepGemini` 即可安装 Git 版本。pnpm 11 会询问是否允许该提交的 `prepare` 脚本，在核对来源后只允许对应提交即可。预编译包无需运行这个构建脚本。

也可从仓库根目录构建本机架构的组合包。

```bash
pnpm install --frozen-lockfile
pnpm pack --pack-destination artifacts
dsh plugin --profile web add "file:$PWD/artifacts/deepgemini-0.3.0.tgz"
```

开发时可在构建后用 `dsh plugin --profile web add "link:$PWD"` 链接根目录。无需修改 DSH 源码或手写 Cordis 插件路径。用 `dsh --profile web --dump-config` 可检查是否只有一层 `deepgemini`。如果此前手写过指向 `plugin/dist/index.js` 的配置，请先移除旧插件条目和旧组合包，避免同一个提供方被注册两次。

### 停用与卸载

在 DSH 插件管理器中停用，或执行 `dsh plugin --profile web remove deepgemini` 移除组合包。DSH 卸载保留已有的会话数据、菜单栏应用和本地授权。要撤销授权，可在 Gemini 关联应用中移除该连接器，并在系统设置中关闭应用的辅助功能权限。

### 菜单栏控制面板

`DeepGemini.app` 常驻 macOS 顶部菜单栏，点击图标打开控制面板：

| 分区 | 内容 |
| --- | --- |
| 额度与用量 | 空闲时在虚拟显示器上读取 5 小时额度、周额度、重置时间和剩余点数；持久化的 Token 活动面板（GitHub 风格每日热力图、24h/7d/30d/全部用量趋势与活跃时段图表、上下文复用率、连续活跃天数及模型占比），自动回填 DSH 历史会话并支持一键清零 |
| 会话管理 | 多会话轮流处理的后台队列与侧栏对话列表；在面板内直接审批 Gemini 确认卡；停止、删除单个对话，或一键清理不活跃的临时会话 |
| 设置与状态 | 运行状态与窗口控制（在主屏显示 / 隐藏回后台、重启 Gemini、辅助功能授权入口、一键修复本地 MCP 连接）；统一的「系统与工具看板」（本地 MCP 连接与就绪工具数、调用成功率与失败次数、最近调用失败记录、系统环境自动健康巡检） |

也可以在终端控制 Gemini 窗口：

```bash
./scripts/gemini-window.sh [show|hide|toggle|status|restart]
```

## 开发

开发 `DeepGemini` 本身时，用下面的脚本重启对应组件。脚本先完成全部编译，再脱离父进程，延迟 2 秒替换旧进程。

| 改动范围 | 命令 | 说明 |
| --- | --- | --- |
| 只改 `crates/daemon` 或 `crates/xpc` | `./scripts/restart-daemon.sh` | 重新构建 `DeepGemini.app` 并通过 LaunchAgent 热重启，DSH Web UI 不断线 |
| 只改 `plugin/` 或 `crates/napi` | `./scripts/restart-all.sh --plugin-only` | 跳过 daemon 编译（仍会构建 `crates/napi` 与 TS），接力重启 daemon 和 `dsh web` |
| 全量更新 | `./scripts/restart-all.sh` | 重新构建两者，接力重启 LaunchAgent daemon 和 `dsh web`，刷新浏览器即可恢复当前会话 |

> [!WARNING]
> 在 DSH 里通过 `DeepGemini` 开发本仓库时，不要直接 `kill` / `pkill` 正在运行的 `deepgemini-daemon` 或 `dsh web`，这会立刻切断当前会话的 MCP 工具链路。完整约定见 [AGENTS.md](AGENTS.md)。

### 测试

```bash
# 一键多语言静态检查（单文件 1000 行上限 + Rust rustfmt/clippy + plugin & daemon/web oxlint/tsc + Shell bash -n）
./scripts/lint.sh

# Rust Workspace（crates/xpc + crates/daemon + crates/napi）单元测试
cargo test --workspace

# 用实际 DSH 在临时目录测试组合包安装、原生 XPC、应用签名和卸载
./scripts/test-package.sh artifacts/deepgemini-0.3.0.tgz

# TS 插件 + 原生 XPC addon：编译 + 单元测试（需要 Node 24）
cd plugin && pnpm build && pnpm test
```

### 实机 Agent Team 验收

在本机 DSH Web 中选用 DeepGemini 作为默认模型。将本机 DSH Web 登录链接放入当前 shell 的 `DSH_WEB_URL` 环境变量，勿提交或分享该链接。在仓库根目录运行 `node scripts/test-agent-team.mjs`。这会实际使用 Gemini 额度，在独立临时目录创建一个 DSH 会话和两名成员，保留测试记录供复查。

脚本只向主代理发送一次请求，随后只读检查父子会话。它核对任务版本、负责人、每次调用与结果的 ID、两个源文件和只有成员读文件才能得到的随机码。运行 `node scripts/test-agent-team.mjs --verify /path/to/run.json` 可复查已有结果，不会再次调用模型。
