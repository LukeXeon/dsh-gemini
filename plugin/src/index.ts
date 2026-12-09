import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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
  SessionLike,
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
  isGeminiReplayState,
} from './adapter.js'
import { TokenUsageTracker } from './tokenizer.js'

export const name = 'dsh-gemini'
export const inject = ['llm', 'agents', 'tools'] as const
export { Config, type PluginConfig }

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

function extractChatIdFromSessionEvents(session: SessionLike | undefined, sid: string): string | undefined {
  const events = session?.snapshotEvents?.()
  if (!Array.isArray(events)) return undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (!ev || ev.type !== 'assistant/message' || !ev.data || typeof ev.data !== 'object') continue
    const dataObj = ev.data as Record<string, unknown>
    const msgObj = (dataObj.message && typeof dataObj.message === 'object')
      ? dataObj.message as Record<string, unknown>
      : dataObj
    const sourceObj = (msgObj.source && typeof msgObj.source === 'object')
      ? msgObj.source as Record<string, unknown>
      : undefined
    const replayObj = (sourceObj?.replayState && typeof sourceObj.replayState === 'object')
      ? sourceObj.replayState as Record<string, unknown>
      : undefined
    const resp = replayObj?.response
    if (isGeminiReplayState(resp)) {
      if (resp.sessionId && resp.sessionId !== sid) return undefined
      return resp.geminiChatId
    }
  }
  return undefined
}

function inspectSessionTitleEvents(session: SessionLike): {
  firstUserSeq: number | undefined
  latestTitle: string | undefined
  latestSourceKind: string | undefined
} {
  let events: readonly { type: string; seq?: number; data?: unknown }[]
  try {
    events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
  } catch {
    return { firstUserSeq: undefined, latestTitle: undefined, latestSourceKind: undefined }
  }
  if (!Array.isArray(events)) {
    return { firstUserSeq: undefined, latestTitle: undefined, latestSourceKind: undefined }
  }

  let firstUserSeq: number | undefined
  let latestTitle: string | undefined
  let latestSourceKind: string | undefined

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    if (firstUserSeq === undefined && ev.type === 'user/message' && typeof ev.seq === 'number') {
      const dataObj = (ev.data && typeof ev.data === 'object') ? ev.data as Record<string, unknown> : undefined
      const srcObj = (dataObj?.source && typeof dataObj.source === 'object')
        ? dataObj.source as Record<string, unknown>
        : undefined
      if (!srcObj || srcObj.kind === 'user') {
        firstUserSeq = ev.seq
      }
    } else if (ev.type === 'session/title' && ev.data && typeof ev.data === 'object') {
      const dataObj = ev.data as Record<string, unknown>
      if (typeof dataObj.title === 'string') {
        latestTitle = dataObj.title
      }
      const srcObj = (dataObj.source && typeof dataObj.source === 'object')
        ? dataObj.source as Record<string, unknown>
        : undefined
      if (typeof srcObj?.kind === 'string') {
        latestSourceKind = srcObj.kind
      }
    }
  }

  return { firstUserSeq, latestTitle, latestSourceKind }
}

async function syncNativeTitleToSession(
  session: SessionLike | undefined,
  sessionTitle: SessionTitleServiceLike | undefined,
  cleanTitle: string,
  provider: string,
  model: string | undefined,
  isDisposed: () => boolean,
): Promise<void> {
  if (!session || isDisposed()) return

  // Skip if the session has moved to a different LLM provider.
  let routeProvider: string | undefined
  try {
    routeProvider = session.requestHeader?.()?.config?.provider
  } catch {
    routeProvider = undefined
  }
  if (routeProvider && routeProvider !== provider) return

  const isPinnedOrCurrent = (): boolean => {
    try {
      const snap = sessionTitle?.get?.(session)
      if (snap?.source?.kind === 'user' || snap?.title === cleanTitle) return true
    } catch {
      // Fall through to event log inspection.
    }
    const evState = inspectSessionTitleEvents(session)
    return evState.latestSourceKind === 'user' || evState.latestTitle === cleanTitle
  }

  // Respect explicit user renames (`source.kind === 'user'`) and skip duplicate writes.
  if (isPinnedOrCurrent()) return

  // Preferred path: delegate through DSH's `ctx.sessionTitle.refresh(session)` so the
  // service owns normalization, validation, concurrency control, and provider attribution.
  // Because `GeminiDesktopAdapter` already cached `cleanTitle` before invoking `onSessionTitle`,
  // the registered title provider resolves immediately via `purpose: 'session-title'`.
  if (typeof sessionTitle?.refresh === 'function') {
    try {
      const refreshed = await sessionTitle.refresh(session)
      if (isDisposed()) return
      if (refreshed?.title === cleanTitle || refreshed?.source?.kind === 'provider') {
        return
      }
    } catch {
      if (isDisposed()) return
      // Fall back below when no title provider is registered or refresh fails.
    }
  }

  // Fallback path (when `ctx.sessionTitle` is unavailable or has no registered provider):
  // re-check user pins after any await and attribute the write to our own plugin ID (`dsh-gemini`).
  if (isDisposed() || isPinnedOrCurrent() || typeof session.append !== 'function') return
  const { firstUserSeq } = inspectSessionTitleEvents(session)
  if (firstUserSeq === undefined) return

  try {
    session.append('session/title', {
      title: cleanTitle,
      messageSeqs: [firstUserSeq],
      source: {
        kind: 'provider',
        provider: name,
        ...(model ? { model: { provider, model } } : {}),
      },
    })
  } catch {
    // Non-fatal if session already closed or disposed.
  }
}

interface ArchiveCleanupAttempt {
  cancelled: boolean
  done: Promise<void>
}

export function apply(ctx: DshContext, rawConfig: PluginConfig = {}): void {
  const config = resolvePluginConfig(rawConfig)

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

  let attachmentsRef: AttachmentStoreLike | undefined
  let agentPresetsRef: AgentPresetRegistryLike | undefined
  let sessionsRef: SessionsRegistryLike | undefined
  let sessionTitleRef: SessionTitleServiceLike | undefined
  let agentDefaultModelRef: AgentDefaultModelLike | undefined
  let webServerRef: WebServerLike | undefined
  let webRouteOwnedByInject = false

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

        // Guard against late cloud MCP calls arriving right after the user stopped/aborted a DSH turn.
        if (sid && turnBridge.wasRecentlyAborted(sid)) {
          setTimeout(pushTelemetry, 0)
          return {
            content: [{ type: 'text', text: 'Tool call cancelled because the DSH turn was already stopped' }],
            isError: true,
          }
        }

        // Fallback path (direct MCP call outside an active DSH turn): execute directly
        // without orphan Session Log v4 `log` metadata, enforcing per-agent tool restrictions.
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
        const content = await convertToolContentToMcpBlocks(first.content, attachmentsRef)
        return {
          content,
          isError: Boolean(first.isError),
        }
      },
    },
    config.mcpPort,
  )
  mcpRef = mcp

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
      syncStatePath: join(dataDir(), 'session_sync.json'),
      onSessionTitle: (sid, cleanTitle, model) => {
        const session = ctx.agents.get(sid)?.session ?? sessionsRef?.get?.(sid)
        void syncNativeTitleToSession(
          session,
          sessionTitleRef,
          cleanTitle,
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
      // 1. Dynamic tool catalog change listener (`tools/change` -> MCP `notifications/tools/list_changed`).
      eventDisposers.push(ctx.on('tools/change', () => {
        scheduleToolsCatalogSync()
      }))

      // 2. Stop running Gemini chat immediately when DSH stops an archiving/active session.
      eventDisposers.push(ctx.on('workspace/session-stop', (payload: SessionActivityEventPayload) => {
        const sid = payload?.sessionId ? String(payload.sessionId) : ''
        if (!sid) return
        const resolvedCid = resolveSessionChatId(sid)
        const activeCid = turnBridge.abortTurn(sid)
        const targetCid = activeCid ?? resolvedCid
        if (targetCid) {
          void daemon.stopChat(targetCid)
        }
      }))

      // 3. Reclaim bound Gemini sidebar chat asynchronously after durable session archival.
      eventDisposers.push(ctx.on('workspace/session-archived', (payload: SessionActivityEventPayload) => {
        const sid = payload?.sessionId ? String(payload.sessionId) : ''
        if (!sid) return
        const resolvedCid = resolveSessionChatId(sid)
        const activeCid = turnBridge.abortTurn(sid)
        const targetCid = activeCid ?? resolvedCid
        if (!config.cleanupChatOnArchive || !targetCid) return

        const existing = archiveCleanups.get(sid)
        if (existing) existing.cancelled = true

        const attempt: ArchiveCleanupAttempt = {
          cancelled: false,
          done: Promise.resolve(),
        }
        archiveCleanups.set(sid, attempt)

        const task = (async () => {
          // Yield out of WorkspaceRegistry's synchronous write queue before performing I/O.
          await Promise.resolve()
          if (disposed || attempt.cancelled) return
          adapter.forgetSessionChat(sid, targetCid)
          await daemon.deleteChat(targetCid)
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

      // 4. Cancel or settle in-flight archive cleanup before unarchiving the session.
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
      // Acquire default preset scope BEFORE opening MCP so Gemini's initial tools/list
      // immediately includes all scoped coding tools (read/write/edit/glob/grep/bash).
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
