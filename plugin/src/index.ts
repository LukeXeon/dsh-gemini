import { randomBytes, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentDefaultModelLike,
  AgentPresetRegistryLike,
  AgentPresetScopeLease,
  AttachmentStoreLike,
  DshContext,
  DshToolDefinition,
  SessionActivityEventPayload,
  SessionPersistenceLike,
  SessionsRegistryLike,
  SessionTitleServiceLike,
  WebServerLike,
} from './dsh-types.js'
import { Config, resolvePluginConfig, type PluginConfig } from './config.js'
import { DaemonClient, type GeminiStatus } from './daemon-client.js'
import { ensureDaemonRunning } from './daemon-launcher.js'
import { McpBridgeServer, type McpToolSchema } from './mcp-bridge.js'
import {
  GeminiDesktopAdapter,
  TurnBridgeRegistry,
  convertToolContentToMcpBlocks,
} from './adapter.js'
import { extractChatIdFromSessionEvents, syncNativeTitleToSession } from './title-backfill.js'
import { backfillFromSessionPersistence } from './token-activity.js'
import { TokenUsageTracker } from './tokenizer.js'

export const name = 'dsh-gemini'
export const inject = ['llm', 'agents', 'tools'] as const
export { Config, type PluginConfig }

function dataDir(): string {
  return join(homedir(), '.dsh-gemini')
}

const MCP_BRIDGE_DESCRIPTION =
  'DeepSeek Harness (DSH) local coding tools bridge. Use these tools for all local file operations, code search, and shell commands; pass _dsh_sid from the [DSH sid=...] message header.'

interface ArchiveCleanupAttempt {
  cancelled: boolean
  done: Promise<void>
}

export function apply(ctx: DshContext, rawConfig: PluginConfig = {}): void {
  const config = resolvePluginConfig(rawConfig)

  const pluginStartedAtMs = Date.now()
  const defaultTokenUsagePath = process.env.NODE_TEST_CONTEXT
    ? undefined
    : join(dataDir(), 'token_usage.json')
  const daemon = new DaemonClient(process.env.DSH_GEMINI_XPC_SERVICE)
  const token = randomBytes(24).toString('hex')
  const turnBridge = new TurnBridgeRegistry()
  const tokenTracker = new TokenUsageTracker({ storagePath: defaultTokenUsagePath })

  let mcpRef: McpBridgeServer | null = null
  let presetLease: AgentPresetScopeLease | undefined
  let presetAcquirePromise: Promise<void> | null = null
  let pluginDisposed = false
  let restartedForPresetTools = false
  let reregisteringMcp = false
  let backfillStarted = false
  let ackResetEpoch = tokenTracker.resetEpoch
  let lastModelsSignature = ''
  let lastToolsSignature = ''
  let toolsChangeTimer: ReturnType<typeof setTimeout> | null = null
  let cachedHealth: { at: number; status: GeminiStatus | null } = { at: 0, status: null }
  const observedTools = new Map<string, McpToolSchema>()
  const archiveCleanups = new Map<string, ArchiveCleanupAttempt>()
  const pendingCleanupTasks = new Set<Promise<void>>()

  const pushTelemetry = () => {
    if (!mcpRef || pluginDisposed) return
    void (async () => {
      const res = await daemon.pushTelemetry({
        mcp: mcpRef.getStats(),
        tokenUsage: tokenTracker.getStats(),
        ackResetEpoch,
        updatedAt: Date.now(),
      })
      if (typeof res?.resetEpoch === 'number' && res.resetEpoch > ackResetEpoch) {
        ackResetEpoch = res.resetEpoch
        tokenTracker.reset(ackResetEpoch)
        await daemon.pushTelemetry({
          mcp: mcpRef.getStats(),
          tokenUsage: tokenTracker.getStats(),
          ackResetEpoch,
          updatedAt: Date.now(),
        })
      }
      if (
        config.autoRegisterMcp
        && res?.mcpPeerRegistered === false
        && !res?.mcpOwnerActive
        && !reregisteringMcp
        && !pluginDisposed
        && mcpRef.port > 0
      ) {
        reregisteringMcp = true
        try {
          const reg = await daemon.registerMcp({
            serverName: config.mcpServerName,
            serverUrl: mcpRef.serverUrl,
            token,
            description: MCP_BRIDGE_DESCRIPTION,
            restartIfChanged: true,
          })
          ctx.logger.info(
            `dsh-gemini re-registered MCP with restarted daemon (changed=${reg.changed}, restarted=${reg.restarted})`,
          )
        } catch (err: unknown) {
          ctx.logger.debug(`dsh-gemini MCP re-registration skipped: ${String(err)}`)
        } finally {
          reregisteringMcp = false
        }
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

    if (presetLease?.key !== undefined) {
      tryGetAll(presetLease.key)
    }
    try {
      const agents = ctx.agents.list?.() ?? []
      for (const agent of agents) {
        tryGetAll(agent)
      }
    } catch {
      // Ignore if agents.list is unavailable.
    }
    tryGetAll(undefined)
    for (const [toolName, schema] of observedTools) {
      if (!byName.has(toolName)) {
        byName.set(toolName, schema)
      }
    }
    return [...byName.values()]
  }

  const computeToolsSignature = (tools: readonly McpToolSchema[]): string =>
    tools.map(t => t.name).sort().join('\u0001')

  const notifyIfToolsCatalogChanged = () => {
    if (pluginDisposed || !mcpRef) return
    const sig = computeToolsSignature(collectTools())
    if (sig === lastToolsSignature) return
    lastToolsSignature = sig
    mcpRef.notifyToolsListChanged()
    pushTelemetry()
  }

  const scheduleToolsCatalogSync = () => {
    if (pluginDisposed) return
    if (toolsChangeTimer) clearTimeout(toolsChangeTimer)
    toolsChangeTimer = setTimeout(() => {
      toolsChangeTimer = null
      notifyIfToolsCatalogChanged()
    }, 80)
    toolsChangeTimer.unref?.()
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
        const afterTools = collectTools()
        const afterCount = afterTools.length
        lastToolsSignature = computeToolsSignature(afterTools)
        ctx.logger.info(`dsh-gemini acquired default preset tool scope (${beforeCount} -> ${afterCount} tools)`)
        mcpRef?.notifyToolsListChanged()
        pushTelemetry()
        if (
          !restartedForPresetTools
          && mcpRef?.hasClientConnected
          && afterCount > beforeCount
          && !turnBridge.hasActiveTurns()
        ) {
          restartedForPresetTools = true
          ctx.logger.info('dsh-gemini tool catalog expanded after Gemini connected; restarting idle Gemini to reload tools/list')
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

  let attachmentsRef: AttachmentStoreLike | undefined
  let agentPresetsRef: AgentPresetRegistryLike | undefined
  let sessionsRef: SessionsRegistryLike | undefined
  let sessionPersistenceRef: SessionPersistenceLike | undefined
  let sessionTitleRef: SessionTitleServiceLike | undefined
  let agentDefaultModelRef: AgentDefaultModelLike | undefined
  let webServerRef: WebServerLike | undefined
  let webRouteOwnedByInject = false

  const startHistoricalBackfill = (persistence: SessionPersistenceLike | undefined) => {
    if (!persistence || backfillStarted || pluginDisposed) return
    backfillStarted = true
    void (async () => {
      const { importedTurns, scannedSessions } = await backfillFromSessionPersistence(
        tokenTracker,
        persistence,
        config.provider,
        pluginStartedAtMs,
        () => pluginDisposed,
      )
      if (importedTurns > 0 && !pluginDisposed) {
        ctx.logger.info(
          `dsh-gemini backfilled ${importedTurns} historical Gemini turns across ${scannedSessions} sessions`,
        )
        pushTelemetry()
      }
    })()
  }

  const registerWebStatusRoute = (srv: WebServerLike | undefined): (() => void) | undefined => {
    if (!srv || pluginDisposed) return undefined
    try {
      return srv.register({
        kind: 'exact',
        path: '/dsh-gemini/status',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { allow: 'GET', 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'method not allowed' }))
            return
          }
          const now = Date.now()
          if (now - cachedHealth.at > 2500) {
            try {
              const st = await daemon.health(AbortSignal.timeout(1500))
              cachedHealth = { at: now, status: st }
            } catch {
              cachedHealth = { at: now, status: null }
            }
          }
          const st = cachedHealth.status
          const mcpStats = mcpRef?.getStats()
          const defaultProvider = agentDefaultModelRef?.currentSelection?.()?.provider ?? null
          const payload = {
            provider: config.provider,
            defaultProvider,
            online: st !== null,
            phase: st?.phase ?? 'offline',
            message: st?.message ?? null,
            running: st?.running ?? false,
            virtualDisplay: st?.virtualDisplay ?? false,
            axTrusted: st?.axTrusted ?? false,
            currentModel: st?.currentModel ?? null,
            accountTier: st?.accountTier ?? null,
            quota: st?.quota ?? 'unknown',
            quotaPools: st?.quotaDetails?.pools ?? [],
            creditsText: st?.quotaDetails?.creditsText ?? null,
            activeSessions: st?.scheduler?.activeSessions ?? 0,
            todayTokens: tokenTracker.getTodayTokens(),
            totalTokens: tokenTracker.getStats().totalTokens,
            mcpConnected: mcpStats?.clientConnected ?? false,
            toolCount: mcpStats?.toolCount ?? 0,
            totalCalls: mcpStats?.totalCalls ?? 0,
          }
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify(payload))
        },
      })
    } catch (err: unknown) {
      ctx.logger.debug(`dsh-gemini skipped /dsh-gemini/status route registration: ${String(err)}`)
      return undefined
    }
  }

  if (ctx.inject) {
    ctx.inject(['attachments'], (attCtx) => {
      attachmentsRef = attCtx.attachments
    })
    ctx.inject(['agentPresets'], (presetCtx) => {
      agentPresetsRef = presetCtx.agentPresets
      void ensurePresetScope(agentPresetsRef)
    })
    ctx.inject(['sessions'], (sessCtx) => {
      sessionsRef = sessCtx.sessions
    })
    ctx.inject(['sessionPersistence'], (spCtx) => {
      sessionPersistenceRef = spCtx.sessionPersistence
      startHistoricalBackfill(sessionPersistenceRef)
    })
    ctx.inject(['sessionTitle'], (titleCtx) => {
      sessionTitleRef = titleCtx.sessionTitle
    })
    ctx.inject(['agentDefaultModel'], (modelCtx) => {
      agentDefaultModelRef = modelCtx.agentDefaultModel
    })
    ctx.inject(['webServer'], (webCtx) => {
      webServerRef = webCtx.webServer
      if (typeof webCtx.effect === 'function') {
        webRouteOwnedByInject = true
        webCtx.effect(() => registerWebStatusRoute(webCtx.webServer), 'dsh-gemini.webStatusRoute()')
      }
    })
  } else {
    attachmentsRef = (ctx.get?.('attachments') as AttachmentStoreLike | undefined) ?? ctx.attachments
    agentPresetsRef = (ctx.get?.('agentPresets') as AgentPresetRegistryLike | undefined) ?? ctx.agentPresets
    sessionsRef = (ctx.get?.('sessions') as SessionsRegistryLike | undefined) ?? ctx.sessions
    sessionPersistenceRef = (ctx.get?.('sessionPersistence') as SessionPersistenceLike | undefined) ?? ctx.sessionPersistence
    startHistoricalBackfill(sessionPersistenceRef)
    sessionTitleRef = (ctx.get?.('sessionTitle') as SessionTitleServiceLike | undefined) ?? ctx.sessionTitle
    agentDefaultModelRef = (ctx.get?.('agentDefaultModel') as AgentDefaultModelLike | undefined) ?? ctx.agentDefaultModel
    webServerRef = (ctx.get?.('webServer') as WebServerLike | undefined) ?? ctx.webServer
  }
  const getAttachments = (): AttachmentStoreLike | undefined => attachmentsRef

  const mcp = new McpBridgeServer(
    token,
    {
      listTools(): McpToolSchema[] {
        return collectTools()
      },
      async executeTool(sid, toolName, args, signal) {
        const bridged = turnBridge.dispatchMcpToolCall(sid, toolName, args)
        if (bridged) {
          const result = await bridged
          setTimeout(pushTelemetry, 0)
          return result
        }

        if (sid && turnBridge.wasRecentlyAborted(sid)) {
          setTimeout(pushTelemetry, 0)
          return {
            content: [{ type: 'text', text: 'Tool call cancelled because the DSH turn was already stopped' }],
            isError: true,
          }
        }

        if (!sid && turnBridge.activeTurnCount > 1) {
          setTimeout(pushTelemetry, 0)
          return {
            content: [{
              type: 'text',
              text: 'Missing _dsh_sid while multiple DSH sessions are active; pass _dsh_sid verbatim from the [DSH sid=...] message header.',
            }],
            isError: true,
          }
        }

        const agent = sid ? ctx.agents.get(sid) : undefined
        if (agent && typeof ctx.tools.get === 'function') {
          const globalTool = ctx.tools.get(toolName)
          const scopedTool = ctx.tools.get(toolName, agent)
          if (globalTool !== undefined && scopedTool === undefined) {
            setTimeout(pushTelemetry, 0)
            return {
              content: [{ type: 'text', text: `Tool "${toolName}" is restricted in session "${sid}"` }],
              isError: true,
            }
          }
        }

        const callId = `gemini-mcp-${randomUUID()}`
        const execSignal = signal ?? new AbortController().signal
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: callId,
            name: toolName,
            arguments: JSON.stringify(args),
          }],
          signal: execSignal,
          ...(agent ? { agent } : {}),
        })

        const first = batch.results[0]?.result
        setTimeout(pushTelemetry, 0)
        if (!first) {
          return { content: [{ type: 'text', text: 'Tool returned no result' }], isError: true }
        }
        const content = await convertToolContentToMcpBlocks(first.content, attachmentsRef, execSignal)
        return {
          content,
          isError: Boolean(first.isError),
        }
      },
    },
    0,
  )
  mcpRef = mcp

  const defaultSyncStatePath = process.env.NODE_TEST_CONTEXT
    ? undefined
    : join(dataDir(), 'session_sync.json')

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
      if (added) {
        notifyIfToolsCatalogChanged()
      }
    },
    {
      syncStatePath: defaultSyncStatePath,
      onSessionTitle: (sid, cleanTitle, model) => {
        const session = ctx.agents.get(sid)?.session ?? sessionsRef?.get?.(sid)
        void syncNativeTitleToSession(
          session,
          sessionTitleRef,
          cleanTitle,
          name,
          config.provider,
          model,
          () => pluginDisposed,
        )
      },
    },
  )

  const resolveSessionChatId = (sid: string): string | undefined => {
    const activeCid = turnBridge.getTurn(sid)?.activeChatId
    if (activeCid) return activeCid
    const memCid = adapter.getKnownChatId(sid)
    if (memCid) return memCid
    const session = ctx.agents.get(sid)?.session ?? sessionsRef?.get?.(sid)
    return extractChatIdFromSessionEvents(session, sid)
  }

  ctx.effect(() => {
    const disposeAdapter = ctx.llm.registerAdapter([config.provider], adapter)
    const eventDisposers: Array<() => void> = []
    let disposed = false
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let telemetryTimer: ReturnType<typeof setInterval> | null = null

    if (!webRouteOwnedByInject && webServerRef) {
      const disposeWebRoute = registerWebStatusRoute(webServerRef)
      if (disposeWebRoute) eventDisposers.push(disposeWebRoute)
    }

    if (typeof ctx.on === 'function') {
      eventDisposers.push(ctx.on('tools/change', () => {
        scheduleToolsCatalogSync()
      }))

      eventDisposers.push(ctx.on('workspace/session-stop', (payload: SessionActivityEventPayload) => {
        const sid = payload?.sessionId ? String(payload.sessionId) : ''
        if (!sid) return
        const hadActiveTurn = Boolean(turnBridge.getTurn(sid))
        const resolvedCid = resolveSessionChatId(sid)
        const activeCid = turnBridge.abortTurn(sid)
        const targetCid = activeCid ?? resolvedCid
        if (!hadActiveTurn && targetCid) {
          void daemon.stopChat(targetCid)
        }
      }))

      eventDisposers.push(ctx.on('workspace/session-archived', (payload: SessionActivityEventPayload) => {
        const sid = payload?.sessionId ? String(payload.sessionId) : ''
        if (!sid) return
        const hadActiveTurn = Boolean(turnBridge.getTurn(sid))
        const resolvedCid = resolveSessionChatId(sid)
        const activeCid = turnBridge.abortTurn(sid)
        const initialCid = activeCid ?? resolvedCid
        if (!config.cleanupChatOnArchive || (!initialCid && !hadActiveTurn)) return

        const existing = archiveCleanups.get(sid)
        if (existing) existing.cancelled = true

        const attempt: ArchiveCleanupAttempt = {
          cancelled: false,
          done: Promise.resolve(),
        }
        archiveCleanups.set(sid, attempt)

        const task = (async () => {
          await Promise.resolve()
          const settledCid = await turnBridge.waitSettled(sid)
          const targetCid = settledCid ?? initialCid ?? resolveSessionChatId(sid)
          if (!targetCid || disposed || attempt.cancelled) return
          const deleted = await daemon.deleteChat(targetCid)
          if (deleted && !disposed && !attempt.cancelled) {
            adapter.forgetSessionChat(sid, targetCid)
          }
        })()
          .catch((err: unknown) => {
            ctx.logger.debug(`dsh-gemini archive chat cleanup skipped for ${sid}: ${String(err)}`)
          })
          .finally(() => {
            pendingCleanupTasks.delete(task)
            if (archiveCleanups.get(sid) === attempt) {
              archiveCleanups.delete(sid)
            }
          })

        pendingCleanupTasks.add(task)
        attempt.done = task
      }))

      eventDisposers.push(ctx.on('workspace/session-unarchiving', async (payload: SessionActivityEventPayload) => {
        const sid = payload?.sessionId ? String(payload.sessionId) : ''
        if (!sid) return
        const attempt = archiveCleanups.get(sid)
        if (!attempt) return
        attempt.cancelled = true
        await attempt.done
        archiveCleanups.delete(sid)
      }))
    }

    void (async () => {
      if (agentPresetsRef) {
        await Promise.race([
          ensurePresetScope(agentPresetsRef),
          new Promise<void>(r => setTimeout(r, 3000)),
        ])
        if (disposed) return
      }

      lastToolsSignature = computeToolsSignature(collectTools())
      await mcp.start()
      if (disposed) {
        await mcp.stop()
        return
      }
      ctx.logger.info(`dsh-gemini MCP bridge listening on ${mcp.serverUrl} (${collectTools().length} tools)`)

      if (config.autoStartDaemon) {
        await ensureDaemonRunning({
          daemon,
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
            description: MCP_BRIDGE_DESCRIPTION,
            restartIfChanged: true,
          })
          restartedForMcp = reg.restarted
          ctx.logger.info(`dsh-gemini MCP registered (changed=${reg.changed}, restarted=${reg.restarted})`)
        } catch (err: unknown) {
          ctx.logger.warn(`dsh-gemini failed to register MCP with daemon via XPC (${daemon.xpcServiceName}): ${String(err)}`)
        }

        if (!restartedForMcp && !disposed) {
          reconnectTimer = setTimeout(() => {
            if (disposed || mcp.hasClientConnected || turnBridge.hasActiveTurns()) return
            void (async () => {
              try {
                const st = await daemon.health()
                if (
                  !disposed
                  && !mcp.hasClientConnected
                  && !turnBridge.hasActiveTurns()
                  && st.phase === 'ready'
                  && (st.scheduler?.activeSessions ?? 0) === 0
                ) {
                  ctx.logger.info('dsh-gemini MCP bridge has no Gemini client yet; restarting idle Gemini to load tools/list')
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
      if (toolsChangeTimer) clearTimeout(toolsChangeTimer)
      for (const off of eventDisposers) {
        try { off() } catch {}
      }
      for (const attempt of archiveCleanups.values()) {
        attempt.cancelled = true
      }
      archiveCleanups.clear()
      turnBridge.disposeAll()
      disposeAdapter()
      daemon.close()
      const lease = presetLease
      presetLease = undefined
      const disposeLease = lease?.[Symbol.asyncDispose]
      if (disposeLease) {
        void disposeLease.call(lease).catch(() => undefined)
      }
      void Promise.allSettled(pendingCleanupTasks)
      void mcp.stop()
    }
  }, 'dsh-gemini.lifecycle()')
}
