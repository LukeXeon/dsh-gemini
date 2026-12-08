# dsh-gemini

Drive **Gemini.app Task Mode (Native MCP)** directly inside **DeepSeek Harness (`dsh`)** without building a custom IDE or degrading Gemini to prompt-hacked OpenAI tool calling.

## Architecture

```
DeepSeek Harness (Web/Desktop UI + Session Log + Sandbox + Approvals + Diff + Terminal)
  └── @dsh-gemini/plugin (Cordis plugin)
        ├── GeminiDesktopAdapter (ctx.llm -> provider: "gemini-desktop")
        │     ├── Native sessionId + purpose + ReplayEnvelope (incremental sync, auto-clean auxiliary chats)
        │     └── Streams reasoning-delta / text-delta from dsh-gemini-daemon SSE
        └── McpBridgeServer (127.0.0.1:41937/mcp)
              └── Dynamically exposes DSH ctx.tools to Gemini.app; executes every MCP call
                  through ctx.tools.execute() (full DSH approvals, sandbox, diff & session log)
                      ▲
                      │ Native MCP (HTTP JSON-RPC)
                      │
                 Gemini.app (Task Mode, parked off-screen 1px + AXObserver anti-flash)
                      ▲
                      │ macOS Accessibility API
                      │
        dsh-gemini-daemon (Rust HTTP/SSE daemon on 127.0.0.1:41936)
```

## Build

```bash
# 1. Build the Rust AX daemon
cd daemon && cargo build --release

# 2. Build the DSH Cordis plugin
cd ../plugin && pnpm install && pnpm build
```

## Run with DeepSeek Harness

Requires Node.js >= 24.9.0 (`nvm install 24 && nvm use 24`).

```bash
./scripts/start.sh
```

Then select **Gemini Desktop** in the DSH model picker.
