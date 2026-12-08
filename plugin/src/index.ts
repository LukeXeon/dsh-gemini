import { randomBytes, randomUUID } from 'node:crypto'
import type { AttachmentStoreLike, ConnectionServiceLike, DshContext } from './dsh-types.js'
import { DaemonClient } from './daemon-client.js'
import { McpBridgeServer, type McpToolSchema } from './mcp-bridge.js'
import { GeminiDesktopAdapter } from './adapter.js'
import { TokenUsageTracker } from './tokenizer.js'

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
  toolLogs: string[]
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
      activeRuns.set(sessionId, { sessionId, signal, toolLogs: [] })
      return () => {
        activeRuns.delete(sessionId)
      }
    },
    drainToolLogs(sessionId: string): string[] {
      const run = activeRuns.get(sessionId)
      if (!run || run.toolLogs.length === 0) return []
      return run.toolLogs.splice(0, run.toolLogs.length)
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
        const callId = `gemini-mcp-${randomUUID()}`
        const signal = run?.signal ?? new AbortController().signal
        const started = Date.now()

        // Do NOT pass `log: { turn, step }` here: DSH Session Log v4 requires every `tool/call`
        // to be advertised by a preceding `assistant/message` with a matching `tool-call` block,
        // otherwise reloading the stored session fails with `has no advertised tool lifecycle`.
        // Instead, we surface tool activity in the reasoning stream and the Web control panel.
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: callId,
            name: toolName,
            arguments: JSON.stringify(args),
          }],
          signal,
          ...(agent ? { agent } : {}),
        })

        const first = batch.results[0]?.result
        const durationMs = Date.now() - started
        const argPreview = JSON.stringify(args)
        const shortArgs = argPreview.length > 80 ? `${argPreview.slice(0, 80)}…` : argPreview
        if (!first) {
          run?.toolLogs.push(`[工具] ${toolName}(${shortArgs}) → 无返回 (${durationMs}ms)`)
          return { content: [{ type: 'text', text: 'Tool returned no result' }], isError: true }
        }
        const texts = first.content
          .map((block) => {
            if (block.type === 'text' && typeof block.text === 'string') return block.text
            return JSON.stringify(block)
          })
          .join('\n')
        const isError = Boolean(first.isError)
        run?.toolLogs.push(
          isError
            ? `[工具] ${toolName}(${shortArgs}) → 失败 (${durationMs}ms): ${texts.slice(0, 100)}`
            : `[工具] ${toolName}(${shortArgs}) → 完成 (${durationMs}ms)`,
        )
        return {
          content: [{ type: 'text', text: texts || '(empty output)' }],
          isError,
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

  const tokenTracker = new TokenUsageTracker()
  const adapter = new GeminiDesktopAdapter(daemon, activeRegistry, getAttachments, config.mcpServerName, tokenTracker)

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
              return jsonResponse({ ...status, mcp: mcp.getStats(), tokenUsage: tokenTracker.getStats() })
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
                tokenUsage: tokenTracker.getStats(),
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
