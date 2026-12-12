# DeepGemini 插件源码导览

[主 README](../README.md) 介绍[安装](../README.md#安装)、[双循环](../README.md#双循环)和[实机验收](../README.md#开发与验收)。这里按一次调用在源码里经过的顺序解释实现。

## 组合包如何生成

DSH 从[根目录清单](../package.json)读取 `dsh.bundle` 和 `dsh.client`。组合包的 [Cordis 配置层](../cordis.patch.yml) 按包名 `deepgemini` 注册插件。当前目录的 [package.json](package.json) 只把开发命令转发给根目录。

```mermaid
flowchart LR
    T["TypeScript"] --> P["dist/index.js"]
    W["React 控制面板"] --> U["dist/web-ui"]
    W --> H["deepgemini-daemon"]
    R["Rust 转接器"] --> E["deepgemini-relay"]
    E --> K
    N["Rust N-API"] --> X["deepgemini-xpc.node"]
    P --> K["deepgemini<br/>DSH 组合包"]
    U --> K
    H --> K
    X --> K
    C["client.js、清单、图标<br/>与应用安装脚本"] --> K
    classDef pkg fill:#dcf5ef,stroke:#218571,color:#105849
    class K pkg
```

[build.mjs](scripts/build.mjs) 先编译插件，再由 [sync-web-ui.mjs](scripts/sync-web-ui.mjs) 构建并复制控制面板，最后由 [build-native.mjs](scripts/build-native.mjs) 构建三个原生文件。原生文件先写到临时路径再重命名，避免覆盖正在使用的文件内容。

- **DSH Web** 加载 [client.js](client.js)，通过需要登录的 `/deepgemini/status` 读取状态和订阅 SSE。`/deepgemini/ui` 和 `/deepgemini/api/invoke` 由 [web-ui.ts](src/web-ui.ts) 提供。
- **菜单栏应用** 使用同一套 [React 控制面板](../crates/daemon/web/src)。[daemon-launcher.ts](src/daemon-launcher.ts) 先探测 XPC。默认配置下，服务离线且缺少 LaunchAgent 清单时才调用 [build-app.sh](../scripts/build-app.sh) 的 `--from-package` 路径安装应用。
- **Rust 转接器** 随应用安装在 `Contents/MacOS/deepgemini-relay`。守护进程在登记 MCP 服务时把可执行文件发布到私有目录，Gemini 直接启动它。[标准输入输出处理](../crates/relay/src/main.rs) 负责逐行 JSON-RPC、并发与取消，[HTTP 传输](../crates/relay/src/transport.rs) 只直连 `127.0.0.1` 的指定端口。只有地址和令牌都未变化时才复用协商过的 MCP 会话头。
- **开发重载** 修改 Rust 转接器或守护进程后需要重建原生应用。仅热加载 DSH 插件不能替换正在运行的守护进程。构建和服务身份见 [identity.sh](../scripts/identity.sh) 与 [installation.ts](src/installation.ts)。

## 轮次状态机

[DeepGeminiAdapter.stream](src/adapter.ts) 处理一次 DSH 模型步骤。[ActiveTurnController](src/turn-bridge.ts) 持有跨步骤存活的 Gemini 事件流和待返回的工具调用。一次原生轮次可以经过多次等待和恢复。

```mermaid
stateDiagram-v2
    state "等待会话锁和执行槽" as Queued
    state "提交并观察 Gemini" as Active
    state "保留事件流，等工具结果" as Parked
    state "停止并结清待处理请求" as Stopping
    state "保存进度并释放资源" as Done
    [*] --> Queued
    Queued --> Active: 取得执行槽
    Queued --> [*]: 排队时取消
    Active --> Parked: 返回 tool-calls
    Parked --> Active: 按 ID 返回 MCP 结果
    Active --> Stopping: 取消、切换模型或错误
    Parked --> Stopping: 新指令、策略变化或取消
    Active --> Done: 收到最终回复
    Stopping --> [*]
    Done --> [*]
```

### 跟踪一次工具调用

1. [adapter-prompt.ts](src/adapter-prompt.ts) 和 [prompt-history.ts](src/prompt-history.ts) 生成 `<dsh-turn>` 头及本轮消息。`_dsh_sid` 指向会话，`_dsh_turn` 是该次提交的随机标识。原生守护进程另用数字 `turnId` 定位停止、按卡和观察操作。
2. [mcp-bridge.ts](src/mcp-bridge.ts) 解析请求并取出路由字段。[index.ts](src/index.ts) 要求本地工具调用提供两个标识，检查成员的工具范围，再让 `TurnBridgeRegistry` 查找对应的活动轮次。工具目录的合并与每轮可用范围见 [mcp-tool-catalog.ts](src/mcp-tool-catalog.ts)。
3. `enqueueToolCall` 为调用生成独立 ID。适配器在下一次事件循环中直接交付当前已排队的调用，不等待固定的合并时间，随后进入 `parkUntilNextStep`。只有 DSH 接手执行后，下一步才会携带结果。
4. `deliverToolResults` 通过 `toolCallId` 或 `source.callId` 找到等待中的请求。[team-receipts.ts](src/team-receipts.ts) 只精简能识别的单段 JSON 成功回执，错误、多段内容和 `team_task_get` 原样保留。然后再附加符合条件的后台通知。
5. 同一轮次恢复时继续消费事件流。若用户改令或策略变化需要重新提交，先停止旧轮次，结清未返回的 MCP 请求，再从消息历史构造新的增量请求。

### 三个不同的等待条件

| 场景 | 当前行为 | 源码 |
| --- | --- | --- |
| 插件刚启用 | 普通会话提交前最多等约 45 秒，核对 `registered` 和本实例的 `configuredUrl`。只轮询健康状态 | [daemon-client.ts](src/daemon-client.ts) |
| Gemini 等待确认 | 本连接器的已知工具优先选择「始终允许」。同一张卡持续等待约 30 秒会报错。新卡重新计时，进入工具步骤时清空计时和已按卡片集合 | [adapter-cards.ts](src/adapter-cards.ts) · [turn-bridge.ts](src/turn-bridge.ts) |
| 工具需要长时间等待 | `wait_agent` 的等待参数限制为 10–15 秒。阻塞式 `job_output` 和能转后台的前台 `bash` 最长等待 15 秒 | [mcp-bridge.ts](src/mcp-bridge.ts) · [job-watchdog.ts](src/job-watchdog.ts) |

## 会话恢复

`session_sync.json` 和 DSH 消息中的 `replayState` 共同提供恢复线索。插件按会话选取可用记录，避免子代理继承父代理的 Gemini 对话。DSH 压缩历史后，原来的消息下标可能已经变化。

```mermaid
flowchart TB
    S["读取会话的同步记录"]
    S -->|已有对话绑定| C["检查已同步位置"]
    S -->|没有可用绑定| N["新对话，重建上下文"]
    C -->|位置有效| I["提取增量，复用原对话"]
    C -->|历史折叠或下标越界| H["按锚点或摘要重新定位"]
    H --> I
    I -->|缺失且未投递、无输出| N
    N --> F["保存对话 ID 和同步位置"]
    I -->|已投递| F
    classDef sync fill:#dcf5ef,stroke:#218571,color:#105849
    class I,F sync
```

- [session-sync.ts](src/session-sync.ts) 负责选择恢复记录、排除已删除的对话，并在历史折叠后重新定位。[turn-replay.ts](src/turn-replay.ts) 负责写回同步位置和锚点。
- 只有复用对话明确缺失、尚未确认投递、未输出任何块且用户未取消时，适配器才尝试改用新对话。XPC 流断开本身不足以证明消息从未提交。
- [index.ts](src/index.ts) 中，`session-stop` 会停止关联任务。`session-archived` 默认在停止完成后尝试删除对应的 Gemini 侧栏对话。`session-unarchiving` 会取消尚可撤销的清理并等待它结束，无法恢复已经删除的远端对话。

## 按症状定位代码

| 现象 | 从这里开始检查 |
| --- | --- |
| 侧栏开错对话，或多成员切换慢 | [原生调度](../crates/daemon/src/gemini/worker/runtime.rs) · [侧栏定位](../crates/daemon/src/gemini/driver/sidebar.rs) |
| 连接器重复出现，或绑定的是另一实例 | [MCP 注册与断连](../crates/daemon/src/api.rs) · [转接器发布与只读核验](../crates/daemon/src/gemini/setup.rs) · [关联界面](../crates/daemon/src/gemini/driver/connector.rs) |
| 授权卡无法识别，或同名工具连续等待 | [AX 解析](../crates/daemon/src/gemini/ui/transcript.rs) · [卡片匹配](src/adapter-classifiers.ts) · [原生按卡](../crates/daemon/src/gemini/driver/actions.rs) |
| DSH 能列出模型，却没有回复流 | [XPC 客户端](src/daemon-client.ts) · [N-API 绑定](../crates/napi/src/lib.rs) · [原生传输](../crates/xpc/src/lib.rs) |
| 压缩时需要确认数据流向 | [压缩分支](src/auxiliary-local.ts) · [辅助模型选择](src/aux-llm.ts) · [请求内容](src/aux-llm-http.ts) · [本地归档](src/compaction-archive.ts) |
| 修改后需要复现竞态 | [首次安装与重载](test/installation.test.mjs) · [团队并发](test/agent-team.test.mjs) · [双循环](test/dual-loop.test.mjs) · [实机验收](../scripts/test-agent-team.mjs) |
