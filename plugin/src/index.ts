import { randomBytes, randomUUID } from 'node:crypto'
import type { AttachmentStoreLike, CommandServiceLike, ConnectionServiceLike, DshContext } from './dsh-types.js'
import { DaemonClient } from './daemon-client.js'
import { McpBridgeServer, type McpToolSchema } from './mcp-bridge.js'
import { GeminiDesktopAdapter } from './adapter.js'

export const name = 'dsh-gemini'
export const inject = ['llm', 'agents', 'tools'] as const

export interface PluginConfig {
  /** Base URL of the local Rust dsh-gemini-daemon. */
  daemonUrl?: string
  /** Provider route key exposed to DSH's model selector. */
  provider?: string
  /** Server name written into ~/.gemini/config/mcp_config.json. */
  mcpServerName?: string
  /** Fixed port for the local MCP bridge (0 = ephemeral, fixed avoids unnecessary Gemini restarts). */
  mcpPort?: number
  /** Stable bearer token for MCP auth (auto-generated if omitted). */
  mcpToken?: string
  /** Whether to automatically register the MCP server in ~/.gemini/config/mcp_config.json on startup. */
  autoRegisterMcp?: boolean
}

interface ActiveRun {
  sessionId: string
  signal?: AbortSignal
}

export function apply(ctx: DshContext, rawConfig: PluginConfig = {}): void {
  const config = {
    daemonUrl: rawConfig.daemonUrl ?? 'http://127.0.0.1:41936',
    provider: rawConfig.provider ?? 'gemini-desktop',
    mcpServerName: rawConfig.mcpServerName ?? 'dsh',
    mcpPort: rawConfig.mcpPort ?? 41937,
    mcpToken: rawConfig.mcpToken ?? '',
    autoRegisterMcp: rawConfig.autoRegisterMcp ?? true,
  }

  const daemon = new DaemonClient(config.daemonUrl.replace(/\/+$/, ''))
  const token = config.mcpToken || randomBytes(24).toString('hex')
  const activeRuns = new Map<string, ActiveRun>()

  const activeRegistry = {
    enter(sessionId: string, signal?: AbortSignal): () => void {
      activeRuns.set(sessionId, { sessionId, signal })
      return () => {
        activeRuns.delete(sessionId)
      }
    },
  }

  const mcp = new McpBridgeServer(
    token,
    {
      listTools(): McpToolSchema[] {
        try {
          const all = ctx.tools.getAll()
          return all.map((def) => ({
            name: def.name,
            description: def.description,
            inputSchema: def.parameters ? structuredClone(def.parameters) : { type: 'object', properties: {} },
          }))
        } catch {
          return []
        }
      },
      async executeTool(sid, toolName, args) {
        // Resolve the target DSH Agent: explicit _dsh_sid first, fallback to sole active Gemini run.
        let run = sid ? activeRuns.get(sid) : undefined
        if (!run && activeRuns.size === 1) {
          run = activeRuns.values().next().value
        }
        const sessionId = run?.sessionId ?? sid
        const agent = sessionId ? ctx.agents.get(sessionId) : undefined
        const boundary = agent ? ctx.agents.turnBoundaryOf(agent.session) : undefined
        const callId = `gemini-mcp-${randomUUID()}`
        const signal = run?.signal ?? new AbortController().signal

        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: callId,
            name: toolName,
            arguments: JSON.stringify(args),
          }],
          signal,
          ...(agent ? { agent } : {}),
          ...(agent && boundary && boundary.lastTurn > 0
            ? { log: { turn: boundary.lastTurn, step: 1 } }
            : {}),
        })

        const first = batch.results[0]?.result
        if (!first) {
          return { content: [{ type: 'text', text: 'Tool returned no result' }], isError: true }
        }
        const texts = first.content
          .map((block) => {
            if (block.type === 'text' && typeof block.text === 'string') return block.text
            return JSON.stringify(block)
          })
          .join('\n')
        return {
          content: [{ type: 'text', text: texts || '(empty output)' }],
          isError: Boolean(first.isError),
        }
      },
    },
    config.mcpPort,
  )

  let attachmentsRef: AttachmentStoreLike | undefined
  if (ctx.inject) {
    ctx.inject(['attachments'], (attCtx) => {
      attachmentsRef = attCtx.attachments
    })
  } else {
    attachmentsRef = (ctx.get?.('attachments') as AttachmentStoreLike | undefined) ?? ctx.attachments
  }
  const getAttachments = (): AttachmentStoreLike | undefined => attachmentsRef

  const adapter = new GeminiDesktopAdapter(daemon, activeRegistry, getAttachments, config.mcpServerName)

  const registerGeminiCommand = (targetCtx: DshContext, commands: CommandServiceLike) => {
    targetCtx.effect(() => commands.register({
      name: 'gemini',
      description: '显示/隐藏 Gemini.app 窗口，查看状态、打开辅助功能授权或重启（show | hide | toggle | status | permission | restart）',
      input: { hint: '[show|hide|toggle|status|permission|restart]' },
      async handler({ rawInput, signal }) {
        const sub = rawInput.trim().toLowerCase() || 'toggle'
        try {
          if (sub === 'show') {
            await daemon.setWindow(true)
            return { kind: 'success', text: '已显示 Gemini.app 窗口。' }
          }
          if (sub === 'hide') {
            await daemon.setWindow(false)
            return { kind: 'success', text: '已隐藏 Gemini.app 窗口（停放至右下角 1px）。' }
          }
          if (sub === 'toggle') {
            const st = await daemon.health(signal)
            const nextShow = !st.showWindow
            await daemon.setWindow(nextShow)
            return {
              kind: 'success',
              text: nextShow ? '已显示 Gemini.app 窗口。' : '已隐藏 Gemini.app 窗口（停放至右下角 1px）。',
            }
          }
          if (sub === 'status') {
            const st = await daemon.health(signal)
            const lines = [
              `阶段: ${st.phase}${st.message ? `（${st.message}）` : ''}`,
              `辅助功能权限: ${st.axTrusted ? '已授权' : '未授权（可运行 /gemini permission 打开系统设置）'}`,
              `窗口: ${st.showWindow ? '已显示' : '已隐藏（1px 防闪烁停放）'}`,
              `当前模型: ${st.currentModel ?? '未知'}`,
              `可用模型: ${st.models.length ? st.models.join(', ') : '暂无'}`,
            ]
            return { kind: 'success', text: lines.join('\n') }
          }
          if (sub === 'permission' || sub === 'accessibility' || sub === 'open-accessibility') {
            await daemon.openAccessibility()
            return {
              kind: 'success',
              text: '已打开「系统设置 › 隐私与安全性 › 辅助功能」。勾选授权后会自动生效，无需重启。',
            }
          }
          if (sub === 'restart') {
            await daemon.restartGemini()
            return { kind: 'success', text: '已触发 Gemini.app 重启（重新加载 MCP 工具列表）。' }
          }
          return { kind: 'error', text: `未知子命令 "${sub}"，可用：show | hide | toggle | status | permission | restart` }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err)
          return { kind: 'error', text: `操作 Gemini 失败：${msg}` }
        }
      },
    }), 'dsh-gemini.command()')
  }

  if (ctx.inject) {
    ctx.inject(['commands'], (cmdCtx) => {
      if (cmdCtx.commands) registerGeminiCommand(cmdCtx, cmdCtx.commands)
    })
  } else {
    const commands = ctx.commands ?? (ctx.get?.('commands') as CommandServiceLike | undefined)
    if (commands) registerGeminiCommand(ctx, commands)
  }

  const jsonResponse = (data: unknown, status = 200): Response => new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

  const registerWebRoutes = (targetCtx: DshContext, connection: ConnectionServiceLike) => {
    targetCtx.effect(() => {
      const disposers = [
        connection.fetch.register({
          path: '/api/dsh-gemini.status',
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: async (request) => {
            try {
              const status = await daemon.health(request.signal)
              return jsonResponse({ ...status, mcp: mcp.getStats() })
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err)
              return jsonResponse({
                phase: 'daemonOffline',
                message,
                installed: false,
                running: false,
                hidden: false,
                showWindow: false,
                axTrusted: false,
                version: null,
                uiLanguage: null,
                taskModeAvailable: null,
                models: [],
                currentModel: null,
                quota: 'unknown',
                selftest: [],
                mcp: mcp.getStats(),
              })
            }
          },
        }),
        connection.fetch.register({
          path: '/api/dsh-gemini.accessibility.open',
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async () => {
            try {
              await daemon.openAccessibility()
              return jsonResponse({ ok: true })
            } catch (err: unknown) {
              return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 502)
            }
          },
        }),
        connection.fetch.register({
          path: '/api/dsh-gemini.window',
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (request) => {
            try {
              const body = await request.json().catch(() => ({})) as { show?: unknown }
              await daemon.setWindow(Boolean(body.show))
              return jsonResponse({ ok: true })
            } catch (err: unknown) {
              return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 502)
            }
          },
        }),
        connection.fetch.register({
          path: '/api/dsh-gemini.restart',
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async () => {
            try {
              await daemon.restartGemini()
              return jsonResponse({ ok: true })
            } catch (err: unknown) {
              return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 502)
            }
          },
        }),
        connection.fetch.register({
          path: '/api/dsh-gemini.models.refresh',
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async () => {
            try {
              const models = await daemon.refreshModels()
              ctx.emit('llm/models-updated', config.provider)
              return jsonResponse({ ok: true, models })
            } catch (err: unknown) {
              return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 502)
            }
          },
        }),
        connection.fetch.register({
          path: '/api/dsh-gemini.selftest',
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async () => {
            try {
              const items = await daemon.selftest()
              return jsonResponse({ ok: true, items })
            } catch (err: unknown) {
              return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 502)
            }
          },
        }),
      ]
      return () => {
        for (const dispose of disposers) void dispose()
      }
    }, 'dsh-gemini.web-routes()')
  }

  if (ctx.inject) {
    ctx.inject(['connection'], (connCtx) => {
      if (connCtx.connection) registerWebRoutes(connCtx, connCtx.connection)
    })
  } else {
    const connection = ctx.connection ?? (ctx.get?.('connection') as ConnectionServiceLike | undefined)
    if (connection) registerWebRoutes(ctx, connection)
  }

  ctx.effect(() => {
    const disposeAdapter = ctx.llm.registerAdapter([config.provider], adapter)
    let disposed = false
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null

    void (async () => {
      await mcp.start()
      if (disposed) {
        await mcp.stop()
        return
      }
      ctx.logger.info(`dsh-gemini MCP bridge listening on ${mcp.serverUrl}`)
      let restartedForMcp = false
      if (config.autoRegisterMcp) {
        try {
          const reg = await daemon.registerMcp({
            serverName: config.mcpServerName,
            serverUrl: mcp.serverUrl,
            token,
            description:
              'DeepSeek Harness (DSH) local coding tools bridge. Use these tools for all local file operations, code search, and shell commands; pass _dsh_sid from the [DSH sid=...] message header.',
            restartIfChanged: true,
          })
          restartedForMcp = reg.restarted
          ctx.logger.info(`dsh-gemini MCP registered (changed=${reg.changed}, restarted=${reg.restarted})`)
        } catch (err: unknown) {
          ctx.logger.warn(`dsh-gemini failed to register MCP with daemon at ${config.daemonUrl}: ${String(err)}`)
        }

        // If Gemini was already running before the MCP bridge bound its port, mcp_config.json
        // may be unchanged (restarted=false) while Gemini failed to fetch tools/list on boot.
        // Wait briefly and trigger one Gemini restart if no MCP client has connected yet.
        if (!restartedForMcp && !disposed) {
          reconnectTimer = setTimeout(() => {
            if (disposed || mcp.hasClientConnected) return
            void (async () => {
              try {
                const st = await daemon.health()
                if (!disposed && !mcp.hasClientConnected && st.phase === 'ready') {
                  ctx.logger.info('dsh-gemini MCP bridge has no Gemini client yet; restarting Gemini to load tools/list')
                  await daemon.restartGemini()
                }
              } catch {
                // Ignore if daemon is not reachable yet.
              }
            })()
          }, 2500)
        }
      }
      try {
        await adapter.listModels(config.provider)
        ctx.emit('llm/models-updated', config.provider)
      } catch {
        // Daemon may still be bootstrapping Gemini.app.
      }
    })()

    return () => {
      disposed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      disposeAdapter()
      void mcp.stop()
    }
  }, 'dsh-gemini.lifecycle()')
}
