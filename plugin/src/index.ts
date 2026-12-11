import { randomBytes, randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentDefaultModelLike,
  AgentPresetRegistryLike,
  AgentPresetScopeLease,
  ApprovalServiceLike,
  AttachmentStoreLike,
  DshContext,
  JobRegistryLike,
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
import { McpToolCatalog } from './mcp-tool-catalog.js'
import { buildCanonicalMcpDescription } from './adapter-prompt.js'
import {
  GeminiDesktopAdapter,
  TurnBridgeRegistry,
  convertToolContentToMcpBlocks,
} from './adapter.js'
import { extractChatIdFromSessionEvents, syncNativeTitleToSession } from './title-backfill.js'
import { backfillFromSessionPersistence } from './token-activity.js'
import { TokenUsageTracker } from './tokenizer.js'
import { JobStallWatchdog } from './job-watchdog.js'
import { registerWebUiRoutes } from './web-ui.js'

export const name = 'dsh-gemini'
export const inject = ['llm', 'agents', 'tools'] as const
export { Config, type PluginConfig }

function dataDir(): string {
  return join(homedir(), '.dsh-gemini')
}

interface ArchiveCleanupAttempt {
  cancelled: boolean
  done: Promise<void>
}

export function apply(ctx: DshContext, rawConfig: PluginConfig = {}): void {
  const config = resolvePluginConfig(rawConfig)
  const mcpDescription = buildCanonicalMcpDescription(config.mcpServerName)

  const pluginStartedAtMs = Date.now()
  const defaultTokenUsagePath = process.env.NODE_TEST_CONTEXT
    ? undefined
    : join(dataDir(), 'token_usage.json')
  const daemon = new DaemonClient(process.env.DSH_GEMINI_XPC_SERVICE)
  const token = randomBytes(24).toString('hex')
  const turnBridge = new TurnBridgeRegistry(ctx.logger)
  const tokenTracker = new TokenUsageTracker({ storagePath: defaultTokenUsagePath })

  let mcpRef: McpBridgeServer | null = null
  let adapterRef: GeminiDesktopAdapter | null = null
  let presetLeases: AgentPresetScopeLease[] = []
  let presetAcquirePromise: Promise<void> | null = null
  let pluginDisposed = false
  let restartedForPresetTools = false
  let reregisteringMcp = false
  let backfillStarted = false
  let ackResetEpoch = tokenTracker.resetEpoch
  let lastModelsSignature = ''
  let lastBroadcastSignature = ''
  let cachedHealth: { at: number; status: GeminiStatus | null } = { at: 0, status: null }
  const archiveCleanups = new Map<string, ArchiveCleanupAttempt>()
  const pendingCleanupTasks = new Set<Promise<void>>()
  const sseClients = new Set<ServerResponse>()

  let attachmentsRef: AttachmentStoreLike | undefined
  let agentPresetsRef: AgentPresetRegistryLike | undefined
  let sessionsRef: SessionsRegistryLike | undefined
  let sessionPersistenceRef: SessionPersistenceLike | undefined
  let sessionTitleRef: SessionTitleServiceLike | undefined
  let agentDefaultModelRef: AgentDefaultModelLike | undefined
  let approvalRef: ApprovalServiceLike | undefined
  let webServerRef: WebServerLike | undefined
  let webRouteOwnedByInject = false
  let fallbackJobWatchdogDispose: (() => void) | null = null

  const startJobWatchdog = (jobs: JobRegistryLike): (() => void) => {
    const watchdog = new JobStallWatchdog({
      jobs,
      agents: ctx.agents,
      providerId: config.provider,
      logger: ctx.logger,
    })
    return watchdog.start()
  }

  const buildStatusPayload = async (forceRefresh = false) => {
    const now = Date.now()
    if (forceRefresh || now - cachedHealth.at > 2000) {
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
    return {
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
      creditsRemaining: st?.quotaDetails?.creditsRemaining ?? null,
      activeSessions: st?.scheduler?.activeSessions ?? 0,
      todayTokens: tokenTracker.getTodayTokens(),
      totalTokens: tokenTracker.getStats().totalTokens,
      mcpConnected: mcpStats?.clientConnected ?? false,
      toolCount: mcpStats?.toolCount ?? 0,
      totalCalls: mcpStats?.totalCalls ?? 0,
    }
  }

  const broadcastStatusToSseClients = () => {
    if (pluginDisposed || sseClients.size === 0) return
    void (async () => {
      try {
        const payload = await buildStatusPayload(false)
        const json = JSON.stringify(payload)
        if (json === lastBroadcastSignature) return
        lastBroadcastSignature = json
        const frame = `data: ${json}\n\n`
        for (const client of sseClients) {
          if (client.writableEnded || client.destroyed) {
            sseClients.delete(client)
            continue
          }
          try {
            client.write(frame)
          } catch {
            sseClients.delete(client)
          }
        }
      } catch {
        // Ignore transient status broadcast failures.
      }
    })()
  }

  const collectDshSessions = () => {
    const byChat = new Map<string, {
      chatId: string
      sessionId: string
      title?: string
      model?: string
      active: boolean
      syncedCount?: number
    }>()
    const resolveSessionMeta = (sid: string) => {
      const session = ctx.agents.get(sid)?.session ?? sessionsRef?.get?.(sid)
      const title = session ? sessionTitleRef?.get?.(session)?.title?.trim() : undefined
      const model = session?.requestHeader?.()?.config?.model?.trim()
      return { title: title || undefined, model: model || undefined }
    }
    for (const b of adapterRef?.getDshSessionBindings() ?? []) {
      const activeTurn = turnBridge.getTurn(b.sessionId)
      const meta = resolveSessionMeta(b.sessionId)
      byChat.set(b.chatId, {
        chatId: b.chatId,
        sessionId: b.sessionId,
        ...(meta.title ? { title: meta.title } : {}),
        ...(activeTurn?.requestedModel || meta.model ? { model: activeTurn?.requestedModel ?? meta.model } : {}),
        active: Boolean(activeTurn),
        syncedCount: b.syncedCount,
      })
    }
    for (const sid of turnBridge.getActiveSessionIds()) {
      const turn = turnBridge.getTurn(sid)
      const cid = turn?.activeChatId
      if (!cid) continue
      const existing = byChat.get(cid)
      const meta = resolveSessionMeta(sid)
      byChat.set(cid, {
        chatId: cid,
        sessionId: sid,
        ...(meta.title ?? existing?.title ? { title: meta.title ?? existing?.title } : {}),
        ...(turn.requestedModel ?? meta.model ?? existing?.model
          ? { model: turn.requestedModel ?? meta.model ?? existing?.model }
          : {}),
        active: true,
        ...(existing?.syncedCount !== undefined ? { syncedCount: existing.syncedCount } : {}),
      })
    }
    return [...byChat.values()]
  }

  const pushTelemetry = () => {
    if (!mcpRef || pluginDisposed) return
    void (async () => {
      const dshSessions = collectDshSessions()
      const res = await daemon.pushTelemetry({
        mcp: mcpRef.getStats(),
        tokenUsage: tokenTracker.getStats(),
        dshSessions,
        ackResetEpoch,
        updatedAt: Date.now(),
      })
      if (typeof res?.resetEpoch === 'number' && res.resetEpoch > ackResetEpoch) {
        ackResetEpoch = res.resetEpoch
        tokenTracker.reset(ackResetEpoch)
        await daemon.pushTelemetry({
          mcp: mcpRef.getStats(),
          tokenUsage: tokenTracker.getStats(),
          dshSessions: collectDshSessions(),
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
            description: mcpDescription,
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
      broadcastStatusToSseClients()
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

  const toolCatalog = new McpToolCatalog({
    ctx,
    getPresetLeases: () => presetLeases,
    getMcp: () => mcpRef,
    isDisposed: () => pluginDisposed,
    onCatalogChanged: () => pushTelemetry(),
    getActiveSessionIds: () => turnBridge.getActiveSessionIds(),
  })

  const ensurePresetScope = (registry: AgentPresetRegistryLike | undefined): Promise<void> => {
    if (!registry || presetLeases.length > 0 || pluginDisposed) return Promise.resolve()
    if (presetAcquirePromise) return presetAcquirePromise
    const beforeCount = toolCatalog.collectTools().length
    presetAcquirePromise = (async () => {
      try {
        const acquired: AgentPresetScopeLease[] = []
        try {
          const lease = await registry.acquireScope(undefined)
          if (pluginDisposed) {
            await lease[Symbol.asyncDispose]?.().catch(() => undefined)
            return
          }
          acquired.push(lease)
        } catch {
          // Default preset scope unavailable; fall back to global tools.
        }
        if (acquired.length === 0) return
        presetLeases = acquired
        const afterTools = toolCatalog.collectTools()
        const afterCount = afterTools.length
        toolCatalog.syncBaselineSignature(afterTools)
        ctx.logger.info(
          `dsh-gemini acquired ${acquired.length} preset tool scope(s) (${beforeCount} -> ${afterCount} tools)`,
        )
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
        ctx.logger.warn(`dsh-gemini could not acquire preset scopes: ${String(err)}`)
      } finally {
        presetAcquirePromise = null
      }
    })()
    return presetAcquirePromise
  }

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

  const registerWebRoutes = (srv: WebServerLike | undefined): (() => void) | undefined => {
    if (!srv || pluginDisposed) return undefined
    try {
      const disposeRoute = srv.register({
        kind: 'exact',
        path: '/dsh-gemini/status',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { allow: 'GET', 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'method not allowed' }))
            return
          }
          const acceptHeader = typeof req.headers?.accept === 'string' ? req.headers.accept : ''
          if (acceptHeader.includes('text/event-stream')) {
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-store',
              connection: 'keep-alive',
              'x-accel-buffering': 'no',
            })
            sseClients.add(res)
            const keepAlive = setInterval(() => {
              if (res.writableEnded || res.destroyed) {
                clearInterval(keepAlive)
                sseClients.delete(res)
                return
              }
              try {
                res.write(': keepalive\n\n')
              } catch {
                clearInterval(keepAlive)
                sseClients.delete(res)
              }
            }, 15_000)
            keepAlive.unref?.()
            res.on('close', () => {
              clearInterval(keepAlive)
              sseClients.delete(res)
            })
            try {
              const initial = await buildStatusPayload(false)
              if (!res.writableEnded && !res.destroyed) {
                res.write(`data: ${JSON.stringify(initial)}\n\n`)
              }
            } catch {
              // Keep SSE open for subsequent pushes.
            }
            return
          }

          const payload = await buildStatusPayload(false)
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify(payload))
        },
      })
      const disposeWebUi = registerWebUiRoutes(srv, {
        daemon,
        getFallbackTokenUsage: () => tokenTracker.getStats(),
        onResetTokenUsage: (epoch) => {
          if (epoch > ackResetEpoch) {
            ackResetEpoch = epoch
            tokenTracker.reset(ackResetEpoch)
            pushTelemetry()
          }
        },
        onMutate: () => {
          cachedHealth = { at: 0, status: cachedHealth.status }
          broadcastStatusToSseClients()
        },
        ensureDaemon: async () => {
          const res = await ensureDaemonRunning({
            daemon,
            daemonAppPath: config.daemonAppPath,
            logger: ctx.logger,
          })
          return res.online
        },
      })
      return () => {
        for (const client of sseClients) {
          try { client.end() } catch {}
        }
        sseClients.clear()
        disposeWebUi()
        disposeRoute()
      }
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
    ctx.inject(['approval'], (appCtx) => {
      approvalRef = appCtx.approval
    })
    ctx.inject(['webServer'], (webCtx) => {
      webServerRef = webCtx.webServer
      if (typeof webCtx.effect === 'function') {
        webRouteOwnedByInject = true
        webCtx.effect(() => registerWebRoutes(webCtx.webServer), 'dsh-gemini.webRoutes()')
      }
    })
    ctx.inject(['jobs'], (jobsCtx) => {
      const jobsService = (jobsCtx.get?.('jobs') as JobRegistryLike | undefined) ?? jobsCtx.jobs
      if (!jobsService) return
      if (typeof jobsCtx.effect === 'function') {
        jobsCtx.effect(() => startJobWatchdog(jobsService), 'dsh-gemini.jobWatchdog()')
      } else {
        fallbackJobWatchdogDispose?.()
        fallbackJobWatchdogDispose = startJobWatchdog(jobsService)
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
    approvalRef = (ctx.get?.('approval') as ApprovalServiceLike | undefined) ?? ctx.approval
    webServerRef = (ctx.get?.('webServer') as WebServerLike | undefined) ?? ctx.webServer
    const jobsService = (ctx.get?.('jobs') as JobRegistryLike | undefined) ?? ctx.jobs
    if (jobsService) {
      fallbackJobWatchdogDispose = startJobWatchdog(jobsService)
    }
  }
  const getAttachments = (): AttachmentStoreLike | undefined => attachmentsRef

  const mcp = new McpBridgeServer(
    token,
    {
      listTools(): McpToolSchema[] {
        return toolCatalog.collectTools()
      },
      getSessionContext(rawSid) {
        const trimmed = typeof rawSid === 'string' ? rawSid.trim() : ''
        const resolvedSid = trimmed || turnBridge.getSingleActiveSessionId()
        if (!resolvedSid) return undefined
        setTimeout(pushTelemetry, 0)
        return adapterRef?.getRestoredSessionContext(resolvedSid)
      },
      async executeTool(rawSid, toolName, args, signal, turnNonce) {
        const trimmedSid = typeof rawSid === 'string' ? rawSid.trim() : ''
        const sid = trimmedSid.length > 0 ? trimmedSid : undefined
        const trimmedTurnNonce = typeof turnNonce === 'string' ? turnNonce.trim() : ''
        const hasTurnNonce = trimmedTurnNonce.length > 0
        const agent = sid ? ctx.agents.get(sid) : undefined
        if (agent && typeof ctx.tools.get === 'function') {
          const globalTool = ctx.tools.get(toolName)
          const scopedTool = ctx.tools.get(toolName, agent)
          if (globalTool !== undefined && scopedTool === undefined) {
            let availableHint = ''
            try {
              const allowed = ctx.tools.getAll(agent).map(t => t.name).filter(Boolean)
              if (allowed.length > 0) {
                availableHint = ` Available tools in this session: ${allowed.join(', ')}.`
              }
            } catch {
              // Ignore if scoped enumeration is unavailable.
            }
            setTimeout(pushTelemetry, 0)
            return {
              content: [{
                type: 'text',
                text: `Tool "${toolName}" is restricted in session "${sid}" under its active mode or preset.${availableHint}`,
              }],
              isError: true,
            }
          }
        }

        const bridged = turnBridge.dispatchMcpToolCall(
          sid,
          toolName,
          args,
          signal,
          turnNonce,
          (activeSid, name) => toolCatalog.isToolAllowedForTurn(activeSid, name),
        )
        if (bridged) {
          const result = await bridged
          setTimeout(pushTelemetry, 0)
          return result
        }

        if (sid && turnBridge.wasRecentlyAborted(sid)) {
          const cancelReason = turnBridge.getRecentAbortReason(sid)
          setTimeout(pushTelemetry, 0)
          const text = cancelReason === 'user-steer'
            ? 'Tool call cancelled because a new user message interrupted the turn'
            : cancelReason === 'context-injection'
              ? 'Tool call cancelled because updated session context interrupted the turn'
              : cancelReason === 'compaction'
                ? 'Tool call cancelled because context compaction interrupted the turn'
                : 'Tool call cancelled because the DSH turn was already stopped'
          return {
            content: [{ type: 'text', text }],
            isError: true,
            ...(cancelReason ? { nonErrorCancelReason: cancelReason } : {}),
          }
        }

        if (sid || hasTurnNonce) {
          setTimeout(pushTelemetry, 0)
          return {
            content: [{
              type: 'text',
              text: sid
                ? `No active DSH turn found for _dsh_sid="${sid}"; pass the exact _dsh_sid from the current <dsh-turn sid="..."> message header.`
                : `No active DSH turn found for _dsh_turn="${trimmedTurnNonce}"; pass the exact _dsh_sid and _dsh_turn from the current <dsh-turn sid="..." turn="..."> message header.`,
            }],
            isError: true,
          }
        }

        if (!sid && turnBridge.activeTurnCount > 1) {
          setTimeout(pushTelemetry, 0)
          return {
            content: [{
              type: 'text',
              text: 'Missing _dsh_sid while multiple DSH sessions are active; pass _dsh_sid verbatim from the <dsh-turn sid="..."> message header.',
            }],
            isError: true,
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
  const defaultModelCatalogPath = process.env.NODE_TEST_CONTEXT
    ? undefined
    : join(dataDir(), 'models.json')

  const adapter = new GeminiDesktopAdapter(
    daemon,
    turnBridge,
    getAttachments,
    config.mcpServerName,
    tokenTracker,
    pushTelemetry,
    undefined,
    {
      syncStatePath: defaultSyncStatePath,
      modelCatalogPath: defaultModelCatalogPath,
      hostLlm: ctx.llm,
      logger: ctx.logger,
      getInFlightMcpCalls: () => mcpRef?.inFlightCalls ?? 0,
      onActiveToolsChange: (sessionKey, tools, token) => {
        toolCatalog.setActiveTurnTools(sessionKey, tools, token)
      },
      decideExternalCardApproval: async ({ sessionId, card, signal }) => {
        const agent = sessionId ? ctx.agents.get(sessionId) : undefined
        if (!approvalRef?.request || !agent) {
          return sessionId ? 'deny' : 'ignore'
        }
        const label = card.toolDisplay?.trim() || card.title?.trim() || 'gemini_native_action'
        const verdict = await approvalRef.request({
          agent,
          toolName: `gemini:${label}`,
          summary: card.title ?? label,
          reason: 'Gemini Desktop requested confirmation for a built-in app action outside DSH MCP',
          signal,
        })
        return verdict === 'allowed-once' ? 'allow' : 'deny'
      },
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
  adapterRef = adapter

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
    let startupPresetTimer: ReturnType<typeof setTimeout> | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let telemetryTimer: ReturnType<typeof setInterval> | null = null
    let reaperTimer: ReturnType<typeof setInterval> | null = null

    if (!webRouteOwnedByInject && webServerRef) {
      const disposeWebRoutes = registerWebRoutes(webServerRef)
      if (disposeWebRoutes) eventDisposers.push(disposeWebRoutes)
    }

    if (typeof ctx.on === 'function') {
      eventDisposers.push(ctx.on('tools/change', () => {
        toolCatalog.scheduleSync()
      }))

      eventDisposers.push(ctx.on('session/event', (session: unknown, event: unknown) => {
        const ev = event as { type?: unknown; data?: Record<string, unknown> } | undefined
        const sid = String((session as { id?: unknown })?.id ?? '')
        if (!sid || !ev) return
        if (ev.type === 'model/selection') {
          const active = turnBridge.getTurn(sid)
          if (!active) return
          const nextProvider = typeof ev.data?.provider === 'string' ? ev.data.provider : undefined
          const nextModel = typeof ev.data?.model === 'string' ? ev.data.model : undefined
          const providerChanged = Boolean(nextProvider && nextProvider !== config.provider)
          const modelChanged = Boolean(
            nextModel && active.requestedModel !== undefined && nextModel !== active.requestedModel,
          )
          if (providerChanged || modelChanged) {
            ctx.logger.info(
              `dsh-gemini aborting parked/active turn for ${sid} on model/selection (${active.requestedModel ?? 'default'} -> ${nextProvider ?? config.provider}/${nextModel ?? 'default'})`,
            )
            turnBridge.abortTurn(sid)
          }
          return
        }
        if (ev.type === 'turn/end') {
          const active = turnBridge.getTurn(sid)
          if (!active?.isParked) return
          ctx.logger.warn(`dsh-gemini reclaiming orphaned parked turn for ${sid} after turn/end`)
          turnBridge.abortTurn(sid)
        }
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
          if (deleted && !disposed) {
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
        if (archiveCleanups.get(sid) === attempt) {
          archiveCleanups.delete(sid)
        }
      }))
    }

    void (async () => {
      if (agentPresetsRef) {
        await Promise.race([
          ensurePresetScope(agentPresetsRef),
          new Promise<void>((r) => {
            startupPresetTimer = setTimeout(r, 3000)
            startupPresetTimer.unref?.()
          }),
        ])
        if (startupPresetTimer) {
          clearTimeout(startupPresetTimer)
          startupPresetTimer = null
        }
        if (disposed) return
      }

      toolCatalog.syncBaselineSignature(toolCatalog.collectTools())
      await mcp.start()
      if (disposed) {
        await mcp.stop()
        return
      }
      ctx.logger.info(`dsh-gemini MCP bridge listening on ${mcp.serverUrl} (${toolCatalog.collectTools().length} tools)`)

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
            description: mcpDescription,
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
          reconnectTimer.unref?.()
        }
      }

      pushTelemetry()
      telemetryTimer = setInterval(() => {
        pushTelemetry()
        void syncModelsIfChanged()
      }, 5000)
      telemetryTimer.unref?.()

      reaperTimer = setInterval(() => {
        if (disposed) return
        const reaped = turnBridge.reapStaleParkedTurns(10 * 60_000, (sid) => {
          const agent = ctx.agents.get(sid)
          if (!agent) return false
          if ((agent.inbox?.nextStep?.length ?? 0) > 0 || (agent.inbox?.nextTurn?.length ?? 0) > 0) {
            return true
          }
          if (typeof ctx.agents.turnBoundaryOf === 'function') {
            try {
              const boundary = ctx.agents.turnBoundaryOf(agent.session)
              if (boundary && boundary.openTurnStartSeq === null) return false
            } catch {
              // Fall through conservatively.
            }
          }
          return true
        })
        for (const sid of reaped) {
          ctx.logger.warn(`dsh-gemini reaped stale parked turn for session ${sid}`)
        }
      }, 30_000)
      reaperTimer.unref?.()

      await syncModelsIfChanged()
    })()

    return () => {
      disposed = true
      pluginDisposed = true
      if (startupPresetTimer) clearTimeout(startupPresetTimer)
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (telemetryTimer) clearInterval(telemetryTimer)
      if (reaperTimer) clearInterval(reaperTimer)
      if (fallbackJobWatchdogDispose) {
        try { fallbackJobWatchdogDispose() } catch {}
        fallbackJobWatchdogDispose = null
      }
      toolCatalog.dispose()
      for (const client of sseClients) {
        try { client.end() } catch {}
      }
      sseClients.clear()
      for (const off of eventDisposers) {
        try { off() } catch {}
      }
      for (const attempt of archiveCleanups.values()) {
        attempt.cancelled = true
      }
      archiveCleanups.clear()
      turnBridge.disposeAll()
      adapter.flushSyncState()
      adapter.dispose()
      disposeAdapter()
      daemon.close()
      const leases = presetLeases
      presetLeases = []
      for (const lease of leases) {
        const disposeLease = lease?.[Symbol.asyncDispose]
        if (disposeLease) {
          void disposeLease.call(lease).catch(() => undefined)
        }
      }
      void Promise.allSettled(pendingCleanupTasks)
      void mcp.stop()
    }
  }, 'dsh-gemini.lifecycle()')
}
