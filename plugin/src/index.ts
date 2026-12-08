import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentPresetRegistryLike,
  AgentPresetScopeLease,
  AttachmentStoreLike,
  DshContext,
  DshToolDefinition,
} from './dsh-types.js'
import { DaemonClient } from './daemon-client.js'
import { ensureDaemonRunning } from './daemon-launcher.js'
import { McpBridgeServer, type McpToolSchema } from './mcp-bridge.js'
import { GeminiDesktopAdapter, TurnBridgeRegistry } from './adapter.js'
import { TokenUsageTracker } from './tokenizer.js'

export const name = 'dsh-gemini'
export const inject = ['llm', 'agents', 'tools'] as const

export interface PluginConfig {
  /** Base URL of the local Rust/Tauri DSH Gemini daemon. */
  daemonUrl?: string
  /** Optional bearer token for authenticating with `dsh-gemini-daemon` (defaults to `~/.dsh-gemini/daemon.token`). */
  daemonToken?: string
  /** Optional path to the standalone `DSH Gemini.app` bundle for auto-start. */
  daemonAppPath?: string
  /** Whether to automatically launch `DSH Gemini.app` / daemon when DSH starts. */
  autoStartDaemon?: boolean
  /** Provider route key exposed to DSH's model selector. */
  provider?: string
  /** Server name written into ~/.gemini/config/mcp_config.json. */
  mcpServerName?: string
  /** Fixed port for the local MCP bridge (0 = ephemeral, fixed avoids unnecessary Gemini restarts). */
  mcpPort?: number
  /** Stable bearer token for MCP auth (persisted in `~/.dsh-gemini/mcp.token` if omitted). */
  mcpToken?: string
  /** Whether to automatically register the MCP server in ~/.gemini/config/mcp_config.json on startup. */
  autoRegisterMcp?: boolean
}

function dataDir(): string {
  return join(homedir(), '.dsh-gemini')
}

function readDaemonToken(explicit?: string): string | undefined {
  const direct = explicit?.trim() || process.env.DSH_GEMINI_DAEMON_TOKEN?.trim()
  if (direct) return direct
  try {
    const tok = readFileSync(join(dataDir(), 'daemon.token'), 'utf8').trim()
    return tok.length >= 16 ? tok : undefined
  } catch {
    return undefined
  }
}

function loadOrCreateMcpToken(explicit?: string): string {
  const direct = explicit?.trim()
  if (direct) return direct
  const dir = dataDir()
  const path = join(dir, 'mcp.token')
  try {
    const existing = readFileSync(path, 'utf8').trim()
    if (existing.length >= 16) {
      try { chmodSync(path, 0o600) } catch {}
      return existing
    }
  } catch {
    // Generate new token below.
  }

  const generated = randomBytes(24).toString('hex')
  try {
    mkdirSync(dir, { recursive: true })
    const tmp = `${path}.tmp.${process.pid}`
    writeFileSync(tmp, `${generated}\n`, { mode: 0o600 })
    renameSync(tmp, path)
  } catch {
    // Sandboxed / ephemeral test runs fall back to the in-memory random token.
  }
  return generated
}

export function apply(ctx: DshContext, rawConfig: PluginConfig = {}): void {
  const config = {
    daemonUrl: rawConfig.daemonUrl ?? 'http://127.0.0.1:41936',
    daemonToken: rawConfig.daemonToken,
    daemonAppPath: rawConfig.daemonAppPath,
    autoStartDaemon: rawConfig.autoStartDaemon ?? true,
    provider: rawConfig.provider ?? 'gemini-desktop',
    mcpServerName: rawConfig.mcpServerName ?? 'dsh',
    mcpPort: rawConfig.mcpPort ?? 41937,
    mcpToken: rawConfig.mcpToken ?? '',
    autoRegisterMcp: rawConfig.autoRegisterMcp ?? true,
  }

  const daemon = new DaemonClient(
    config.daemonUrl.replace(/\/+$/, ''),
    () => readDaemonToken(config.daemonToken),
  )
  const token = loadOrCreateMcpToken(config.mcpToken)
  const turnBridge = new TurnBridgeRegistry()
  const tokenTracker = new TokenUsageTracker()

  let mcpRef: McpBridgeServer | null = null
  let presetLease: AgentPresetScopeLease | undefined
  let presetAcquirePromise: Promise<void> | null = null
  let pluginDisposed = false
  let restartedForPresetTools = false
  let ackResetEpoch = 0
  let lastModelsSignature = ''
  const observedTools = new Map<string, McpToolSchema>()

  const pushTelemetry = () => {
    if (!mcpRef) return
    void (async () => {
      const res = await daemon.pushTelemetry({
        mcp: mcpRef.getStats(),
        tokenUsage: tokenTracker.getStats(),
        ackResetEpoch,
        updatedAt: Date.now(),
      })
      if (typeof res?.resetEpoch === 'number' && res.resetEpoch > ackResetEpoch) {
        ackResetEpoch = res.resetEpoch
        tokenTracker.reset()
        await daemon.pushTelemetry({
          mcp: mcpRef.getStats(),
          tokenUsage: tokenTracker.getStats(),
          ackResetEpoch,
          updatedAt: Date.now(),
        })
      }
    })()
  }

  const syncModelsIfChanged = async () => {
    try {
      const remote = await daemon.listModels()
      const list = Array.isArray(remote.models) ? remote.models : []
      if (list.length === 0) return
      const sig = `${remote.currentModel ?? ''}\u0000${list.join('\u0001')}`
      if (sig !== lastModelsSignature) {
        lastModelsSignature = sig
        await adapter.listModels(config.provider)
        ctx.emit('llm/models-updated', config.provider)
      }
    } catch {
      // Daemon may still be starting up.
    }
  }

  const collectTools = (): McpToolSchema[] => {
    const byName = new Map<string, McpToolSchema>()
    const addAll = (defs: readonly DshToolDefinition[] | undefined) => {
      if (!defs) return
      for (const def of defs) {
        if (!def?.name || byName.has(def.name)) continue
        byName.set(def.name, {
          name: def.name,
          description: def.description ?? '',
          inputSchema: def.parameters ? structuredClone(def.parameters) : { type: 'object', properties: {} },
        })
      }
    }
    const tryGetAll = (scope?: unknown) => {
      try {
        addAll(ctx.tools.getAll(scope))
      } catch {
        // Ignore unavailable or unloaded scopes.
      }
    }

    // 1. Default Agent Preset scope (exposes scoped coding tools: read, write, edit, glob, grep, bash, etc.)
    if (presetLease?.key !== undefined) {
      tryGetAll(presetLease.key)
    }
    // 2. Active Agent scopes (captures session/preset-specific tools)
    try {
      const agents = ctx.agents.list?.() ?? []
      for (const agent of agents) {
        tryGetAll(agent)
      }
    } catch {
      // Ignore if agents.list is unavailable.
    }
    // 3. Unscoped global tools (e.g. team_task_*)
    tryGetAll(undefined)
    // 4. Tools observed directly on live GenerateOptions.tools
    for (const [toolName, schema] of observedTools) {
      if (!byName.has(toolName)) {
        byName.set(toolName, schema)
      }
    }
    return [...byName.values()]
  }

  const ensurePresetScope = (registry: AgentPresetRegistryLike | undefined): Promise<void> => {
    if (!registry || presetLease || pluginDisposed) return Promise.resolve()
    if (presetAcquirePromise) return presetAcquirePromise
    const beforeCount = collectTools().length
    presetAcquirePromise = (async () => {
      try {
        const lease = await registry.acquireScope()
        if (pluginDisposed) {
          await lease[Symbol.asyncDispose]?.().catch(() => undefined)
          return
        }
        presetLease = lease
        const afterCount = collectTools().length
        ctx.logger.info(`dsh-gemini acquired default preset tool scope (${beforeCount} -> ${afterCount} tools)`)
        pushTelemetry()
        if (
          !restartedForPresetTools
          && mcpRef?.hasClientConnected
          && afterCount > beforeCount
        ) {
          restartedForPresetTools = true
          ctx.logger.info('dsh-gemini tool catalog expanded after Gemini connected; restarting Gemini to reload tools/list')
          void daemon.restartGemini().catch(() => undefined)
        }
      } catch (err: unknown) {
        ctx.logger.warn(`dsh-gemini could not acquire default preset scope: ${String(err)}`)
      } finally {
        presetAcquirePromise = null
      }
    })()
    return presetAcquirePromise
  }

  const mcp = new McpBridgeServer(
    token,
    {
      listTools(): McpToolSchema[] {
        return collectTools()
      },
      async executeTool(sid, toolName, args) {
        // Preferred path: hand the tool call off to the active Gemini turn so DSH's own
        // `agent-loop` advertises it in `assistant/message`, executes it with native
        // `ToolCallTree` UI + approvals + Session Log v4, and returns the result on step N+1.
        const bridged = turnBridge.dispatchMcpToolCall(sid, toolName, args)
        if (bridged) {
          const result = await bridged
          setTimeout(pushTelemetry, 0)
          return result
        }

        // Fallback path (direct MCP call outside an active DSH turn): execute directly
        // without orphan Session Log v4 `log` metadata.
        const agent = sid ? ctx.agents.get(sid) : undefined
        const callId = `gemini-mcp-${randomUUID()}`
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: callId,
            name: toolName,
            arguments: JSON.stringify(args),
          }],
          signal: new AbortController().signal,
          ...(agent ? { agent } : {}),
        })

        const first = batch.results[0]?.result
        setTimeout(pushTelemetry, 0)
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
  mcpRef = mcp

  let attachmentsRef: AttachmentStoreLike | undefined
  let agentPresetsRef: AgentPresetRegistryLike | undefined

  if (ctx.inject) {
    ctx.inject(['attachments'], (attCtx) => {
      attachmentsRef = attCtx.attachments
    })
    ctx.inject(['agentPresets'], (presetCtx) => {
      agentPresetsRef = presetCtx.agentPresets
      void ensurePresetScope(agentPresetsRef)
    })
  } else {
    attachmentsRef = (ctx.get?.('attachments') as AttachmentStoreLike | undefined) ?? ctx.attachments
    agentPresetsRef = (ctx.get?.('agentPresets') as AgentPresetRegistryLike | undefined) ?? ctx.agentPresets
  }
  const getAttachments = (): AttachmentStoreLike | undefined => attachmentsRef

  const adapter = new GeminiDesktopAdapter(
    daemon,
    turnBridge,
    getAttachments,
    config.mcpServerName,
    tokenTracker,
    pushTelemetry,
    (tools) => {
      let added = false
      for (const def of tools) {
        if (!def?.name || observedTools.has(def.name)) continue
        observedTools.set(def.name, {
          name: def.name,
          description: def.description ?? '',
          inputSchema: def.parameters ? structuredClone(def.parameters) : { type: 'object', properties: {} },
        })
        added = true
      }
      if (added) pushTelemetry()
    },
  )

  ctx.effect(() => {
    const disposeAdapter = ctx.llm.registerAdapter([config.provider], adapter)
    let disposed = false
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let telemetryTimer: ReturnType<typeof setInterval> | null = null

    void (async () => {
      // Acquire default preset scope BEFORE opening MCP so Gemini's initial tools/list
      // immediately includes all scoped coding tools (read/write/edit/glob/grep/bash).
      if (agentPresetsRef) {
        await Promise.race([
          ensurePresetScope(agentPresetsRef),
          new Promise<void>(r => setTimeout(r, 3000)),
        ])
        if (disposed) return
      }

      await mcp.start()
      if (disposed) {
        await mcp.stop()
        return
      }
      ctx.logger.info(`dsh-gemini MCP bridge listening on ${mcp.serverUrl} (${collectTools().length} tools)`)

      // Auto-start the standalone DSH Gemini Tauri daemon if offline.
      if (config.autoStartDaemon) {
        await ensureDaemonRunning({
          daemonUrl: config.daemonUrl,
          daemonAppPath: config.daemonAppPath,
          logger: ctx.logger,
        })
        if (disposed) return
      }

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

      pushTelemetry()
      telemetryTimer = setInterval(() => {
        pushTelemetry()
        void syncModelsIfChanged()
      }, 5000)
      telemetryTimer.unref?.()

      await syncModelsIfChanged()
    })()

    return () => {
      disposed = true
      pluginDisposed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (telemetryTimer) clearInterval(telemetryTimer)
      turnBridge.disposeAll()
      disposeAdapter()
      const lease = presetLease
      presetLease = undefined
      const disposeLease = lease?.[Symbol.asyncDispose]
      if (disposeLease) {
        void disposeLease.call(lease).catch(() => undefined)
      }
      void mcp.stop()
    }
  }, 'dsh-gemini.lifecycle()')
}
