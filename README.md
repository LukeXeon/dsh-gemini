# DeepGemini

在 **DeepSeek Harness（DSH）** 里选择 **DeepGemini**，就能让 macOS 上已登录的 Gemini.app 用任务模式读代码、改文件、跑测试和协作分工。你在 DSH 里看回复、审批工具、检查 Diff 和追踪任务。DeepGemini 使用原生桌面客户端，不修改 Gemini.app，也不需要填写 Gemini API Key。

[安装](#安装) · [双循环](#双循环) · [Agent Team](#agent-team) · [连接与权限](#连接与权限) · [数据与压缩](#数据与压缩) · [排障](#排障) · [开发与验收](#开发与验收)

## 架构总览

**一轮对话走两条路。** 左边传递消息和回复，右边通过模型上下文协议（MCP）传递工具调用和结果。绿色的两个组件都在 DSH 进程里。

```mermaid
flowchart TB
    D["DSH 会话与 Agent 循环<br/>审批 · 沙箱 · Diff · 日志"]
    A["模型适配器<br/>DeepGeminiAdapter"]
    B["工具桥<br/>McpBridgeServer"]
    H["DeepGemini.app<br/>菜单栏与原生守护进程"]
    R["本地转接器<br/>Node.js · relay.mjs"]
    G["Gemini.app<br/>任务模式"]
    D <-->|模型请求与流式输出| A
    D <-->|tool-call 与 tool-result| B
    A <-->|原生 XPC| H
    B <-->|本机 HTTP| R
    H <-->|辅助功能 AX| G
    R <-->|MCP 标准输入输出| G
    classDef host fill:#e5efff,stroke:#4975bb,color:#163c74
    classDef plugin fill:#dcf5ef,stroke:#218571,color:#105849
    classDef gemini fill:#f0e9ff,stroke:#8561c2,color:#4d3081
    class D host
    class A,B plugin
    class G gemini
```

| 谁在运行 | 它负责什么 |
| --- | --- |
| DSH | 保存会话与任务板，根据项目策略审批和执行工具，记录实际结果。 |
| `deepgemini` 插件 | 在 DSH 进程里注册模型适配器和 MCP 服务。用会话、轮次和工具调用 ID 把两条路对齐。Web 客户端显示额度和连接状态。 |
| DeepGemini.app | 通过 macOS 辅助功能（AX）选择模型、提交消息、观察回复和确认卡。通过 XPC 把变化送回插件。 |
| Gemini.app | 在任务模式里决定下一步。需要本地工具时，通过原生关联应用启动转接器。 |
| `relay.mjs` | 从当前用户的私有目录读取最新地址和凭据，把 Gemini 的标准输入输出请求转给本机 MCP 服务。工具由 DSH 执行。 |

例如你要求“修复加法函数并跑测试”，Gemini 可以先请求 `read`，读到文件内容后再请求 `edit` 和 `bash`。DSH 会分别记录这三次调用，Gemini 可以在同一个回答里完成这三步。

## 安装

使用 macOS 14+、已登录且支持任务模式的 Gemini.app，以及带插件管理器的 DSH。当前组合包 `deepgemini@0.3.0` 声明 `engines.dsh = ^0.2.3-alpha.4`、Node.js `>=24.9.0`。Node.js 还需满足所用 DSH 版本的要求。

### 通过 DSH 插件管理器安装

1. Git 安装会在本机编译，需要 Xcode Command Line Tools、Rust 1.95+ 和 pnpm 11。也可以直接使用[预编译包](#已有预编译包)。
2. 在插件管理器里安装 `github:LukeXeon/DeepGemini`。需要固定版本时，在末尾加 `#` 和完整提交哈希。若 pnpm 请求构建授权，核对来源后批准该提交的 `prepare` 脚本。
3. 启用后，按 macOS 提示在「系统设置 → 隐私与安全性 → 辅助功能」中允许 **DeepGemini.app**。在 DSH 里选择 **DeepGemini**。
4. 在测试项目里要求它“用 `read` 读取 README 的第一行”。确认 DSH 里有 `read` 的调用卡片、返回内容和正确回复，这能同时验证两条路径。

> [!IMPORTANT]
> 新建 Gemini 本地连接器时，DeepGemini 会自动勾选完整文件访问并关联。转接进程因此可以读取、写入和执行项目外的文件。DSH 项目策略只约束经 DSH 执行的工具。使用敏感仓库前，还请阅读[数据与压缩](#数据与压缩)中的外部服务说明。

### 已有预编译包

在插件管理器里输入本地 `.tgz` 的绝对路径，或从安装包所在目录运行以下命令。预编译包已包含原生组件，CPU 架构须与运行 DSH 的 Node.js 一致。

```bash
dsh plugin --profile web add "file:$PWD/deepgemini-0.3.0.tgz"
```

首次启动 Web 服务用 `dsh web`。请保留本地安装包，方便 pnpm 重新安装依赖。需要自己生成安装包时，见[开发与验收](#开发与验收)。

### 升级与迁移

仓库根目录就是 DSH 组合包。[package.json](package.json) 声明插件入口和 Web 客户端，[cordis.patch.yml](cordis.patch.yml) 按包名插入插件。普通安装无需修改 DSH 源码、手写插件路径或配置固定端口。

- **更新插件**　等活动任务结束后，在插件管理器里安装目标 Git 提交或新的 `.tgz` 文件。插件检测到已有在线守护进程时会直接复用。如果这次也修改了守护进程或转接器，开发者可从同一版本的源码运行 `./scripts/restart-daemon.sh` 更新原生应用，DSH Web 保持运行。
- **迁移旧版**　如果以前手动配置过 `@dsh-gemini/plugin`，先移除旧组合包和自己添加的 `plugin/dist/index.js` 绝对路径条目，保留其他配置。安装后用 `dsh --profile web --dump-config` 检查只有一层 `deepgemini`。配置输出可能含有其他插件的凭据，请勿原样分享。

| 标识 | 新安装 | 从旧版升级 |
| --- | --- | --- |
| 模型显示名 / 路由 | DeepGemini / `gemini-desktop` | 沿用路由，已有会话仍可选用 |
| Gemini 连接器 | `DeepGemini` | 可复用已登记的 `dsh` 或 `DshBridge` |
| LaunchAgent | `io.deepgemini.daemon` | 仅有旧清单时沿用 `io.dsh.gemini-daemon` |
| 会话与转接器目录 | `~/.deepgemini/` 和 `~/.cache/deepgemini/` | 新目录不存在时可分别复用 `~/.dsh-gemini/` 和 `~/.cache/dsh-gemini/` |

## 双循环

Gemini 调用工具后要等待 MCP 响应，DSH 则要收到 `tool-call` 才会执行工具。两边如何避免互相等待？**插件先结束当前 DSH 模型步骤，保留 Gemini 的活动轮次。** DSH 执行完工具，在下一步带回结果，插件便能回复原先那次 MCP 请求。

```mermaid
sequenceDiagram
    participant D as DSH
    participant P as DeepGemini 插件
    participant H as 原生守护进程
    participant G as Gemini.app
    D->>P: 会话 S 开始新步骤
    P->>H: send_turn，轮次 T
    H->>G: 提交增量消息
    loop 每批本地工具调用
        G->>P: 经转接器请求工具，携带 S 和 T
        P-->>D: tool-call 与调用 ID
        Note over P,G: 保留原生事件流，等待工具结果
        D->>D: 审批并执行
        D->>P: 同一 ID 的 tool-result
        P-->>G: 返回 MCP 结果
    end
    G-->>H: 回复更新
    H-->>P: XPC 事件流
    P-->>D: 正文、用量与续接信息
```

| 需要解决的问题 | 对应标识 | 有效范围 |
| --- | --- | --- |
| 这是哪个成员的请求？ | `_dsh_sid` | DSH 会话，区分主代理和子代理 |
| 旧轮次迟到的请求还能执行吗？ | `_dsh_turn` | 每次新提交生成的随机标识。缺失、过期或会话不匹配会被拒绝 |
| 两次 `read` 乱序返回，应该交给谁？ | `toolCallId` | 每次工具调用独立配对，不依赖名称和返回顺序 |
| 下一轮在哪个 Gemini 对话里继续？ | `geminiChatId` 与 `replayState` | 记录会话绑定和已同步位置，尽量只发送增量 |

DSH 停止会话或切换模型时，插件会中止相应的活动轮次。后台任务通知和成员回信可以随工具结果送达。新的用户指令或运行策略变化可能需要先停止旧轮次，再带着已完成的工具结果继续。详见[插件内部状态机](plugin/README.md#轮次状态机)。

## Agent Team

每个成员都有自己的 DSH 会话、Gemini 对话和活动轮次。任务板负责记录**工作状态**，`send_message` 负责把**结果送到另一个成员**。任务已完成和主代理已读到结果是两个独立事件。

下面是一次真实验收的调用分布。两个文件都以减法实现开头，各自带一个随机码。主代理只负责任务分派和核对。

```mermaid
flowchart TB
    L["主代理 · 4 次调用<br/>建两个任务，启动两名成员"]
    A["alpha · 8 次调用<br/>将 alpha.mjs 改为加法"]
    B["beta · 7 次调用<br/>将 beta.mjs 改为乘法"]
    T["任务板 · task-1<br/>completed · revision 3"]
    U["任务板 · task-2<br/>completed · revision 3"]
    F["主代理 · 1 次调用<br/>team_task_list 核对并汇总"]
    L --> A
    L --> B
    A -->|team_task_update| T
    B -->|team_task_update| U
    T -->|alpha 发回随机码| F
    U -->|beta 发回随机码| F
    classDef worker fill:#e5efff,stroke:#4975bb,color:#163c74
    classDef shared fill:#dcf5ef,stroke:#218571,color:#105849
    class A,B worker
    class T,U shared
```

- **结果**　一次用户请求，3 个会话，20 次工具调用。逐一核对了调用 ID、文件改动、任务版本和两个随机码，未发现缺失结果或工具错误。调用次数是这次实测的记录，模型可以选择不同的执行顺序。
- **并发**　同一会话的新轮次排队，跨会话最多同时占用 12 个原生执行槽。守护进程在一个 Gemini 窗口中轮流观察多个对话，常规时间片为 950 ms，等待处理和已完成的对话可优先。48 轮排队测试使用模拟负载。
- **任务详情**　`team_task_create`、`team_task_update` 和 `team_task_list` 的标准成功回执会省略重复的 `description`，保留负责人、版本、依赖和写入范围等字段。用 `team_task_get` 取完整说明。DSH 原始日志保持完整。

## 连接与权限

### 从启用到首条消息

插件在 DSH 进程内监听 `127.0.0.1` 的动态端口，生成随机凭据。Gemini 保存的是稳定的本地启动命令。插件换端口后，转接器从 `endpoint.json` 读取新地址，通常可以直接复用已有连接器。

```mermaid
sequenceDiagram
    participant P as DSH 插件
    participant H as DeepGemini.app
    participant G as Gemini.app
    P->>H: 探测 XPC，按需安装或启动
    P->>H: 登记地址、凭据和 Node.js 路径
    H->>H: 发布转接器和 endpoint.json
    alt 已有匹配记录
        H->>H: 核对后复用连接器
    else 需要新建或重新关联
        H->>G: 空闲时通过 AX 完成关联
        G-->>H: 只读核对保存结果
    end
    loop 发送前最多等待约 45 秒
        P->>H: 查询健康状态
        H-->>P: registered 与 configuredUrl
    end
    P->>H: 就绪后提交一次
```

**服务在线和连接器就绪是两个状态。** 首次启用、热加载或守护进程重启时，插件可能已经连上 XPC，Gemini 仍在核验本地应用。此时只轮询健康状态。连接器报错、等待超时或用户取消时，不发送这条消息。转接器也不会自动重发结果未知的工具调用。

### Gemini 弹出确认卡时

```mermaid
flowchart TB
    C["Gemini 请求本地工具"]
    C -->|出现确认卡| M{"卡片匹配？"}
    M -->|是| Y["允许本次调用"]
    M -->|否| N["不自动放行"]
    C -->|无需确认卡| R["MCP 服务校验凭据、会话、<br/>轮次和工具范围"]
    Y --> R
    R -->|通过| D["DSH 按项目策略审批"]
    R -->|拒绝| E["返回错误，不执行工具"]
    D -->|允许| X["执行并记录结果"]
    D -->|拒绝| E
    classDef ok fill:#dcf5ef,stroke:#218571,color:#105849
    classDef stop fill:#ffeddf,stroke:#cb7836,color:#823f13
    class D,X ok
    class N,E stop
```

- **macOS 辅助功能**授权给 DeepGemini.app，用于观察和操作 Gemini 的界面。
- **Gemini 完整文件访问**是本地连接器的持久权限。新建时核对读、写、执行三项。已存在的受限连接器会保留原权限，重新关联不会升级权限。需要变更时，移除对应连接器后重新添加，连接器 ID 会改变。
- **Gemini 工具确认卡**需要匹配连接器名称和当前轮次的已知工具。如果卡片显示会话或轮次标识，插件也会核对这些字段。匹配后只选择本次允许。每张卡的等待上限约为 30 秒，工具交给 DSH 时重置计时，连续调用同名工具也能分别处理。
- **DSH 项目策略**决定实际工具能否执行。Gemini 自带的公开网页搜索走 Gemini 自身的服务，不会生成 DSH 本地工具卡片。

## 数据与压缩

正常对话使用已登录的 Gemini.app。发送给模型的上下文可能包括项目指令、用户消息、图片以及工具返回的代码和命令输出。**当 DSH 请求压缩历史时，部分路径还会向其他模型服务发送内容。**

```mermaid
flowchart TB
    C["DSH 请求压缩历史"]
    C -->|可复用对话并取得锁| G["在原 Gemini 对话生成摘要"]
    C -->|无绑定或会话忙| H["尝试 DSH 免费模型"]
    H -->|不可用| A["尝试外部服务<br/>OpenCode、Kilo AI<br/>或 Pollinations"]
    A -->|均不可用| L["本地提取摘要"]
    G -->|成功| F["摘要交回 DSH"]
    H -->|成功| F
    A -->|成功| F
    L --> F
    classDef remote fill:#ffeddf,stroke:#cb7836,color:#823f13
    class A remote
```

外部请求可能包含部分系统提示、会话文本、工具调用摘要和错误片段。插件可能同时尝试多个候选服务。当前插件设置页没有“只在本地压缩”的开关。

压缩开始时，插件会尝试归档历史并结束本会话中未完成的轮次。原对话压缩没有产生有效正文时也可能改用本地摘要，超时和用户取消会单独结束处理。

| 本地位置 | 保存什么 |
| --- | --- |
| `~/.deepgemini/` | 连接器标记 `connector-id`、会话绑定 `session_sync.json`、模型缓存和 Token 统计 |
| `~/.cache/deepgemini/` | Node.js 链接、`relay.mjs` 和含凭据的 `endpoint.json`。目录权限 `0700`，凭据文件权限 `0600` |
| 系统临时目录下的 `deepgemini-compaction/` | 压缩前的 Markdown 记录，每个会话最多保留最近 5 份。跳过系统与开发者消息，长工具输出会截断，图片用占位符表示 |

## 排障

先看菜单栏里的 **DeepGemini** 控制面板。这里能查看活动会话、MCP 调用与失败记录、额度和健康巡检结果。排查时从上往下找第一个没有通过的检查。

```mermaid
flowchart TB
    A["能选到 DeepGemini？"]
    A -->|否| B["检查 profile 与插件开关"]
    A -->|是| C["ctl health 有响应？"]
    C -->|否| D["检查 LaunchAgent 与 XPC"]
    C -->|是| E["axTrusted 为 true？"]
    E -->|否| F["检查辅助功能授权"]
    E -->|是| G["mcpConfig.registered<br/>为 true？"]
    G -->|否| H["检查错误或修复关联"]
    G -->|是| I["调用 read 核对工具结果"]
    classDef action fill:#dcf5ef,stroke:#218571,color:#105849
    class B,D,F,H,I action
```

默认按用户安装时，可以在终端直接检查。若使用系统级开发安装，把路径改为 `/Applications/DeepGemini.app` 下的可执行文件。

```bash
DG="$HOME/Applications/DeepGemini.app/Contents/MacOS/deepgemini-daemon"
"$DG" ctl health
"$DG" ctl panel
```

| 症状 | 建议操作 |
| --- | --- |
| 连接器一直未就绪 | 检查 Gemini 登录、任务模式和 `mcpConfig.error`。确认当前 DSH 实例拥有连接后，可在面板修复，或运行 `"$DG" ctl repair-mcp`。修复会触发重新核验。 |
| DSH 有工具，Gemini 找不到 | 对比当前成员可用的工具与 Gemini 关联应用保存的工具目录。Gemini 可能缓存工具列表，同一团队成员也可能使用不同的工具范围。 |
| 请求等待较久 | 看 `scheduler.activeSessions` 和 `activeCard`，必要时用 `"$DG" ctl window show` 查看 Gemini。检查后用 `"$DG" ctl window hide` 停放回后台。 |
| 额度耗尽或显示 `QUOTA` | 查看菜单栏中的额度和重置时间。守护进程在发送前会复查超过 60 秒的耗尽记录。额度取自 Gemini 界面，Token 数由插件本地估算。 |
| 工具返回中断 | 先查 DSH 调用记录、Diff 和任务版本，再决定是否重试写入。`wait_agent`、阻塞式 `job_output` 和支持自动转后台的前台 `bash` 都限制单次等待时间，最长 15 秒。 |

**后台行为**　隐藏时 Gemini 窗口停放在虚拟显示器上，守护进程尽量恢复原来的前台窗口。粘贴图片和复制 Markdown 可能短暂使用剪贴板，检测到用户复制了新内容时会跳过恢复。系统弹窗、输入焦点和 Gemini 界面变化仍可能影响后台操作。

**停用与卸载**　可以在 DSH 插件管理器停用，或运行 `dsh plugin --profile web remove deepgemini`。移除组合包后，菜单栏应用、LaunchAgent、本地数据和系统授权会保留。如需撤销权限，可在 Gemini 移除该关联应用，并在 macOS 设置中关闭 DeepGemini 的辅助功能权限。

## 开发与验收

从仓库根目录执行。`pnpm install` 会通过 `prepare` 构建 TypeScript、控制面板和 Rust 原生组件。开发时可以链接仓库根目录，或打包后在一次性 DSH 配置中验证安装与卸载。

```bash
pnpm install --frozen-lockfile
pnpm pack --pack-destination artifacts
./scripts/test-package.sh artifacts/deepgemini-0.3.0.tgz
```

- **链接本地源码**　构建后运行 `dsh plugin --profile web add "link:$PWD"`。链接目标是含 `dsh.bundle` 的根目录。已经安装 Git 或压缩包版本时，修改本地源码不会自动更新那份安装。
- **检查代码**　依次运行 `./scripts/lint.sh`、`cargo test --workspace`、`(cd plugin && pnpm build && pnpm test)`。这些检查无需启动真实的团队任务。
- **实机验收**　在本机 DSH Web 选用 DeepGemini 作为默认模型，将本机登录链接放入环境变量 `DSH_WEB_URL`，再运行 `node scripts/test-agent-team.mjs`。脚本会使用真实 Gemini 额度，在独立临时目录创建测试文件和团队会话。请勿分享登录链接。
- **复查结果**　运行 `node scripts/test-agent-team.mjs --verify /path/to/run.json`。使用首次运行输出的记录路径和有效的 `DSH_WEB_URL`，只读核对会话与文件，不再请求模型。

继续阅读[插件源码导览](plugin/README.md)，了解打包产物、轮次状态机、会话恢复和具体代码入口。需要重载时遵循[自托管开发规范](AGENTS.md)，不要直接终止正在运行的守护进程或 DSH Web。
