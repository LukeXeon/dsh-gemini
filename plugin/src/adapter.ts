import { unlink } from 'node:fs/promises'
import type {
  AttachmentStoreLike,
  DshLlmServiceLike,
  DshToolDefinition,
  GenerateOptions,
  ImageAttachmentRef,
  ImageRequestTarget,
  LlmImageRequestPricing,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  LlmRetryPolicyLike,
  PreparedAdapterCall,
  StreamChunk,
} from './dsh-types.js'
import type { DaemonClient } from './daemon-client.js'
import type { TokenUsageTracker } from './tokenizer.js'
import {
  extractSessionContextSnapshot,
  formatRestoredSessionContext,
} from './session-context.js'
import {
  GEMINI_RETRY_POLICY,
  buildGeminiModelList,
  createGeminiImageRequestPricing,
  loadPersistedModelCatalog,
  persistModelCatalog,
  resolveGeminiImageRequestTarget,
  resolveGeminiModelInfo,
} from './model-catalog.js'
import {
  coalesceIncomingToolCalls,
  dispatchConfirmationCard,
  type ExternalCardApprovalContext,
} from './adapter-cards.js'
import {
  ABORTED_FINISH_CHUNK,
  buildFinishChunk,
  finishError,
  isAbortedTermination,
  isErrorTermination,
  usageOfStep,
  type TurnTerminationReason,
} from './adapter-failure.js'
import {
  MAX_GEMINI_IMAGES_PER_TURN,
  buildDeltaPrompt,
  classifyGeminiFailureCode,
  computeLastSyncedAnchor,
  computeLatestCompactionHash,
  computeMarkdownDelta,
  convertToolContentToMcpBlocks,
  deriveFallbackSessionTitle,
  extractCleanGeminiSidebarTitle,
  extractSystemAndDeveloperInstructions,
  classifyStepInterruptingInput,
  isGeminiReplayState,
  isMissingChatError,
  isOwnMcpConfirmationCard,
  materializeImages,
  pickDenyCardButton,
  pickSafeAllowCardButton,
  type GeminiReplayState,
} from './adapter-prompt.js'
import { buildReplayEnvelope, resolveFinalReplayState } from './turn-replay.js'
import {
  emitStaticTextResponse,
  runCompactionStream,
  runEphemeralAuxiliaryStream,
} from './auxiliary-local.js'
import { FreeAuxClient } from './aux-llm.js'
import { SessionSyncStore } from './session-sync.js'
import { SessionTitleTracker, type SessionTitleTrackerOptions } from './title-tracker.js'
import {
  ActiveTurnController,
  SessionTurnQueue,
  TurnBridgeRegistry,
  TurnConcurrencyGate,
  allocateClientTurnId,
  type ActiveSessionRegistry,
  type McpToolResult,
  type PendingToolCall,
} from './turn-bridge.js'

export {
  TurnBridgeRegistry,
  classifyGeminiFailureCode,
  computeMarkdownDelta,
  convertToolContentToMcpBlocks,
  deriveFallbackSessionTitle,
  extractCleanGeminiSidebarTitle,
  isGeminiReplayState,
  isOwnMcpConfirmationCard,
  pickDenyCardButton,
  pickSafeAllowCardButton,
  type ActiveSessionRegistry,
  type ExternalCardApprovalContext,
  type GeminiReplayState,
  type McpToolResult,
  type PendingToolCall,
}

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000

export interface AdapterExtraOptions extends SessionTitleTrackerOptions {
  syncStatePath?: string
  modelCatalogPath?: string
  streamIdleTimeoutMs?: number
  hostLlm?: DshLlmServiceLike
  freeAuxClient?: FreeAuxClient
  logger?: {
    info?(message: string): void
    warn(message: string): void
    debug?(message: string): void
  }
  getInFlightMcpCalls?: (sid?: string) => number
  onActiveToolsChange?: (sessionKey: string, tools: readonly DshToolDefinition[] | undefined, token?: symbol) => void
  decideExternalCardApproval?: (ctx: ExternalCardApprovalContext) => Promise<'allow' | 'deny' | 'ignore'>
}

/**
 * Structural implementation of DSH's `LlmAdapter` contract (zero runtime @deepseek-ai imports).
 */
export class GeminiDesktopAdapter {
  private cachedModels: string[] = []
  private lastKnownModel: string | null = null
  private readonly syncStore: SessionSyncStore
  private readonly titleTracker: SessionTitleTracker
  private readonly sessionQueue = new SessionTurnQueue()
  private readonly concurrencyGate = new TurnConcurrencyGate()
  private readonly auxConcurrencyGate = new TurnConcurrencyGate(1)
  private readonly modelCatalogPath?: string
  private readonly streamIdleTimeoutMs: number
  private readonly freeAuxClient?: FreeAuxClient
  private readonly logger?: AdapterExtraOptions['logger']
  private readonly getInFlightMcpCalls?: (sid?: string) => number
  private readonly pendingDeferredReminders = new Map<string, string[]>()
  private readonly onActiveToolsChange?: (sessionKey: string, tools: readonly DshToolDefinition[] | undefined, token?: symbol) => void
  private readonly decideExternalCardApproval?: (
    ctx: ExternalCardApprovalContext,
  ) => Promise<'allow' | 'deny' | 'ignore'>

  constructor(
    private readonly daemon: DaemonClient,
    private readonly activeRegistry: ActiveSessionRegistry,
    private readonly getAttachments: () => AttachmentStoreLike | undefined,
    private readonly mcpServerName: string,
    private readonly tokenTracker?: TokenUsageTracker,
    private readonly onTurnComplete?: () => void,
    private readonly onToolsObserved?: (tools: readonly DshToolDefinition[]) => void,
    extraOptions: AdapterExtraOptions = {},
  ) {
    this.syncStore = new SessionSyncStore(extraOptions.syncStatePath)
    this.titleTracker = new SessionTitleTracker(daemon, this.syncStore, activeRegistry, extraOptions)
    this.modelCatalogPath = extraOptions.modelCatalogPath
    this.streamIdleTimeoutMs = (
      typeof extraOptions.streamIdleTimeoutMs === 'number'
      && Number.isFinite(extraOptions.streamIdleTimeoutMs)
      && extraOptions.streamIdleTimeoutMs > 0
    )
      ? extraOptions.streamIdleTimeoutMs
      : DEFAULT_STREAM_IDLE_TIMEOUT_MS
    this.logger = extraOptions.logger
    this.getInFlightMcpCalls = extraOptions.getInFlightMcpCalls
    this.onActiveToolsChange = extraOptions.onActiveToolsChange
    this.decideExternalCardApproval = extraOptions.decideExternalCardApproval
    this.freeAuxClient = extraOptions.freeAuxClient ?? (
      process.env.NODE_TEST_CONTEXT
        ? undefined
        : new FreeAuxClient({ hostLlm: extraOptions.hostLlm })
    )
    const persisted = loadPersistedModelCatalog(this.modelCatalogPath)
    this.cachedModels = persisted.models
    this.lastKnownModel = persisted.currentModel
  }

  /** Returns the currently bound Gemini sidebar `chatId` for `sid`, if known and not deleted. */
  getKnownChatId(sid: string): string | undefined {
    return this.syncStore.getKnownChatId(sid)
  }

  /** Returns all known non-deleted DSH sessionId <-> Gemini chatId bindings. */
  getDshSessionBindings(): Array<{ sessionId: string; chatId: string; syncedCount: number }> {
    return this.syncStore.getAllSyncedBindings()
  }

  /** Returns the formatted authoritative session context for Gemini cloud-compaction recovery. */
  getRestoredSessionContext(sid: string): string | undefined {
    const snap = this.syncStore.getSessionContext(sid)
    return snap ? formatRestoredSessionContext(sid, snap) : undefined
  }

  /** Marks a session's bound Gemini chat as deleted so a future unarchive/resume starts cleanly. */
  forgetSessionChat(sid: string, chatId?: string): void {
    this.syncStore.forgetSessionChat(sid, chatId)
    this.titleTracker.forgetSession(sid)
    this.pendingDeferredReminders.delete(sid)
  }

  flushSyncState(): void {
    this.syncStore.flush()
  }

  dispose(): void {
    this.titleTracker.dispose()
    this.pendingDeferredReminders.clear()
  }

  hasPendingTitleRequest(sid: string): boolean {
    return this.titleTracker.hasPendingRequest(sid)
  }

  private recordTurnDelivered(
    sid: string | undefined,
    chatId: string | undefined,
    syncedCount: number,
    meta?: { systemHash?: string; lastSyncedAnchor?: string; compactionHash?: string },
  ): void {
    if (this.syncStore.recordTurnDelivered(sid, chatId, syncedCount, meta)) {
      this.titleTracker.notifyWaiters(sid)
    }
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Gemini Desktop' }
  }

  providerRetryPolicy(_provider: string): LlmRetryPolicyLike {
    return GEMINI_RETRY_POLICY
  }

  imageRequestPricing(provider: string, model: string): LlmImageRequestPricing {
    return createGeminiImageRequestPricing(image => this.imageRequestTarget(provider, model, image))
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    return resolveGeminiImageRequestTarget(image)
  }

  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    try {
      const res = await this.daemon.listModels()
      let changed = false
      if (res.models.length > 0) {
        if (
          res.models.length !== this.cachedModels.length
          || res.models.some((m, idx) => m !== this.cachedModels[idx])
        ) {
          this.cachedModels = [...res.models]
          changed = true
        }
      }
      if (res.currentModel && res.currentModel !== this.lastKnownModel) {
        this.lastKnownModel = res.currentModel
        changed = true
      }
      if (changed) {
        persistModelCatalog(this.modelCatalogPath, this.cachedModels, this.lastKnownModel)
      }
    } catch {
      // Keep last known catalog if daemon is still starting up.
    }
    return buildGeminiModelList(provider, this.cachedModels)
  }

  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return resolveGeminiModelInfo(provider, model)
  }

  async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model),
      stream: options => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.stop && options.stop.length > 0) {
      this.logger?.warn('dsh-gemini ignoring unsupported stop sequences (Gemini Desktop has no stop-sequence control)')
    }

    if (options.tools && options.tools.length > 0) {
      this.onToolsObserved?.(options.tools)
    }

    if (options.purpose === 'compaction') {
      yield* runCompactionStream(options, {
        daemon: this.daemon,
        syncStore: this.syncStore,
        titleTracker: this.titleTracker,
        sessionQueue: this.sessionQueue,
        concurrencyGate: this.concurrencyGate,
        tokenTracker: this.tokenTracker,
        lastKnownModel: this.lastKnownModel,
        onTurnComplete: this.onTurnComplete,
        activeRegistry: this.activeRegistry,
        freeAuxClient: this.freeAuxClient,
        streamIdleTimeoutMs: this.streamIdleTimeoutMs,
        logger: this.logger,
      })
      return
    }

    if (options.purpose === 'session-title') {
      if (options.signal?.aborted) {
        yield ABORTED_FINISH_CHUNK
        return
      }
      const title = await this.titleTracker.resolveSessionTitle(options)
      yield* emitStaticTextResponse(title, options.signal)
      return
    }

    if (options.purpose !== undefined) {
      yield* runEphemeralAuxiliaryStream(options, {
        daemon: this.daemon,
        concurrencyGate: this.concurrencyGate,
        auxConcurrencyGate: this.auxConcurrencyGate,
        tokenTracker: this.tokenTracker,
        lastKnownModel: this.lastKnownModel,
        onTurnComplete: this.onTurnComplete,
        streamIdleTimeoutMs: this.streamIdleTimeoutMs,
      })
      return
    }

    const sid = options.sessionId ? String(options.sessionId) : undefined
    if (sid) {
      this.titleTracker.enterTurn(sid, options.model)
    }

    try {
      yield* this.streamConversationTurn(options, sid)
    } finally {
      if (sid) {
        this.titleTracker.leaveTurn(sid)
      }
    }
  }

  private async *streamConversationTurn(
    options: GenerateOptions,
    sid: string | undefined,
  ): AsyncIterable<StreamChunk> {
    let turn: ActiveTurnController | undefined
    let resumed = false
    let resumedBaseSyncedCount: number | undefined
    const attachments = this.getAttachments()
    const currentCompactionHash = computeLatestCompactionHash(options.messages)
    const currentLastAnchor = computeLastSyncedAnchor(options.messages)
    const currentSysInfo = extractSystemAndDeveloperInstructions(options)
    if (sid) {
      const nextContext = extractSessionContextSnapshot(options, this.syncStore.getSessionContext(sid))
      if (nextContext) {
        this.syncStore.updateSessionContext(sid, nextContext)
      }
    }
    let currentSystemHash = currentSysInfo.hash
    const turnToolsKey = sid ?? 'default'
    const hasExplicitTools = Array.isArray(options.tools)
    let interruptedPreviousTurn = false
    const bindTurnTools = (targetTurn: ActiveTurnController) => {
      if (!hasExplicitTools) return
      targetTurn.toolNames = new Set(['get_session_context', ...(options.tools ?? []).map(t => t.name)])
      const token = Symbol('turn-tools')
      this.onActiveToolsChange?.(turnToolsKey, options.tools, token)
      targetTurn.attachOnDispose(() => { this.onActiveToolsChange?.(turnToolsKey, undefined, token) })
    }

    if (sid && this.activeRegistry.getTurn) {
      const existing = this.activeRegistry.getTurn(sid)
      if (existing) {
        const existingSync = this.syncStore.getSync(sid)
        const modelChanged = existing.requestedModel !== undefined
          && existing.requestedModel !== options.model
        if (modelChanged) {
          this.logger?.warn(
            `dsh-gemini model changed mid-turn (${existing.requestedModel} -> ${options.model}); switching Gemini turn`,
          )
        }
        const stepInterruptReason = classifyStepInterruptingInput(
          existingSync?.systemHash,
          currentSysInfo.hash,
          options.messages,
        )
        const mustInterruptExisting = modelChanged
          || !existing.hasAwaitingResults()
          || stepInterruptReason !== undefined
        if (!mustInterruptExisting) {
          existing.resumeStep()
          const delivered = await existing.deliverToolResults(
            options.messages,
            attachments,
            options.signal,
            (reminders) => {
              const cur = this.pendingDeferredReminders.get(sid) ?? []
              for (const r of reminders) if (!cur.includes(r)) cur.push(r)
              this.pendingDeferredReminders.set(sid, cur)
            },
          )
          if (delivered > 0) {
            turn = existing
            resumed = true
            resumedBaseSyncedCount = existing.syncedCount
            bindTurnTools(existing)
            existing.syncedCount = existing.pendingSteerFromIndex !== null
              ? existing.pendingSteerFromIndex
              : options.messages.length
            if (existing.deliveredToGemini) {
              this.recordTurnDelivered(sid, existing.activeChatId, existing.syncedCount, {
                lastSyncedAnchor: currentLastAnchor,
                compactionHash: currentCompactionHash,
              })
            }
          } else {
            this.activeRegistry.markAborted?.(sid)
            this.activeRegistry.deleteTurn?.(sid, existing)
            await existing.disposeAndSettle(true, true)
          }
        } else {
          interruptedPreviousTurn = true
          this.activeRegistry.markAborted?.(sid, stepInterruptReason)
          this.activeRegistry.deleteTurn?.(sid, existing)
          await existing.disposeAndSettle(true, true, stepInterruptReason)
        }
      }
    }

    let replay: GeminiReplayState | undefined
    let reusedChatId: string | undefined
    let deliveredCount = 0
    const prevSync = sid ? this.syncStore.getSync(sid) : undefined
    const prevDelivered = sid ? this.syncStore.getDelivered(sid) : undefined
    const model = options.model === 'default' ? undefined : options.model
    const onTurnDelivered = sid
      ? (cid: string | undefined, count: number) => {
        this.syncStore.recordChatSystemParagraphs(cid, currentSysInfo.paragraphs)
        this.recordTurnDelivered(sid, cid, count, {
          systemHash: currentSystemHash,
          lastSyncedAnchor: currentLastAnchor,
          compactionHash: currentCompactionHash,
        })
      }
      : undefined
    const onTurnTitle = sid
      ? (rawTitle: string | null | undefined) => { this.titleTracker.recordNativeTitle(sid, rawTitle, options.model) }
      : undefined

    if (!turn) {
      const queueKey = `session:${sid ?? 'default'}`
      const acquired = await this.sessionQueue.acquire(queueKey, options.signal)
      if (acquired === 'aborted') {
        yield ABORTED_FINISH_CHUNK
        return
      }
      let releaseWindowLock: (() => void) | undefined = acquired
      let concurrencyLease: { release: () => void } | undefined
      try {
        const resolved = this.syncStore.resolveReplayState(sid, options.messages)
        replay = resolved.replay
        deliveredCount = resolved.deliveredCount
        const prevSystemParagraphs = this.syncStore.getChatSystemParagraphs(replay?.geminiChatId)
        const deferredReminders = sid ? this.pendingDeferredReminders.get(sid) : undefined
        const built = buildDeltaPrompt(
          options,
          replay,
          this.mcpServerName,
          deliveredCount,
          attachments,
          prevSystemParagraphs,
          interruptedPreviousTurn,
          deferredReminders,
        )
        if (sid && deferredReminders?.length) this.pendingDeferredReminders.delete(sid)
        currentSystemHash = built.systemHash
        reusedChatId = built.chatId

        if (built.imageRefs.length > MAX_GEMINI_IMAGES_PER_TURN) {
          const offloadImages = built.imageRefs.length - MAX_GEMINI_IMAGES_PER_TURN
          yield finishError(
            `Gemini Desktop supports at most ${MAX_GEMINI_IMAGES_PER_TURN} images per turn (got ${built.imageRefs.length})`,
            'IMAGE_OFFLOAD_REQUIRED',
            { offloadImages },
          )
          return
        }

        const leaseResult = await this.concurrencyGate.acquire(options.signal)
        if (leaseResult === 'aborted') {
          yield ABORTED_FINISH_CHUNK
          return
        }
        concurrencyLease = leaseResult

        const images = await materializeImages(built.imageRefs, attachments, options.signal)
        const turnId = allocateClientTurnId()
        const initialMsgCount = options.messages.length
        turn = new ActiveTurnController(
          turnId,
          sid ?? 'default',
          this.daemon,
          images,
          built.chatId,
          initialMsgCount,
          { turnId, chatId: built.chatId, text: built.text, images, model },
          releaseWindowLock,
          onTurnDelivered,
          onTurnTitle,
          concurrencyLease,
          options.model,
          built.turnNonce,
          this.logger,
        )
        releaseWindowLock = undefined
        concurrencyLease = undefined
        if (sid) {
          this.activeRegistry.registerTurn?.(sid, turn)
        }
        bindTurnTools(turn)
      } finally {
        concurrencyLease?.release()
        if (releaseWindowLock) {
          releaseWindowLock()
        }
      }
    } else {
      replay = this.syncStore.resolveReplayState(sid, options.messages).replay
      currentSystemHash = replay?.systemHash ?? currentSysInfo.hash
    }

    if (sid && !resumed) {
      turn.attachSessionLeave(this.activeRegistry.enter?.(sid, options.signal))
    }

    let reasoningBlockIndex: number | null = null
    let reasoningClosed = false
    let stepReasoning = ''
    let textBlockIndex: number | null = null
    let stepText = ''
    let stepEmittedText = ''
    const stepToolCalls: Array<{ name: string; arguments: string }> = []
    let nextBlockIndex = 0
    let finishedReason: TurnTerminationReason = 'stop'
    let completedNormally = false
    let isEmptyResponse = false
    let errorMessage: string | undefined
    let allowPostToolReplacement = resumed && turn.emittedText.length > 0

    const closeOpenBlocks = function* (): Generator<StreamChunk> {
      if (reasoningBlockIndex !== null && !reasoningClosed) {
        reasoningClosed = true
        yield {
          type: 'block-end',
          index: reasoningBlockIndex,
          block: { type: 'reasoning', text: stepReasoning },
        }
      }
      if (textBlockIndex !== null) {
        yield {
          type: 'block-end',
          index: textBlockIndex,
          block: { type: 'text', text: stepText },
        }
        textBlockIndex = null
        stepText = ''
      }
    }

    const replayCtx = () => ({
      sessionId: sid,
      systemHash: currentSystemHash,
      lastAnchor: currentLastAnchor,
      compactionHash: currentCompactionHash,
    })

    const retryWithFreshChat = async (): Promise<boolean> => {
      if (!reusedChatId || nextBlockIndex > 0 || turn!.deliveredToGemini || options.signal?.aborted) {
        return false
      }
      this.syncStore.markChatMissing(reusedChatId, sid)
      const fallbackDelivered = this.syncStore.resolveReplayState(sid, options.messages).deliveredCount
      const built = buildDeltaPrompt(options, undefined, this.mcpServerName, fallbackDelivered, attachments)
      if (built.imageRefs.length > MAX_GEMINI_IMAGES_PER_TURN) {
        return false
      }
      const images = await materializeImages(built.imageRefs, attachments, options.signal)
      if (options.signal?.aborted) {
        for (const p of images) void unlink(p).catch(() => undefined)
        return false
      }

      const prevTurn = turn!
      const heldLock = prevTurn.detachWindowLock()
      const heldLease = prevTurn.detachConcurrencyLease()
      const heldLeave = prevTurn.detachSessionLeave()
      const heldOnDispose = prevTurn.detachOnDispose()
      if (sid) this.activeRegistry.deleteTurn?.(sid, prevTurn)
      prevTurn.dispose(false, false)

      reusedChatId = undefined
      replay = undefined
      currentSystemHash = built.systemHash
      const retryTurnId = allocateClientTurnId()
      const initialMsgCount = options.messages.length
      try {
        turn = new ActiveTurnController(
          retryTurnId,
          sid ?? 'default',
          this.daemon,
          images,
          undefined,
          initialMsgCount,
          { turnId: retryTurnId, text: built.text, images, model },
          heldLock,
          onTurnDelivered,
          onTurnTitle,
          heldLease,
          options.model,
          built.turnNonce,
          this.logger,
        )
        turn.attachSessionLeave(heldLeave)
        turn.attachOnDispose(heldOnDispose)
        if (sid) this.activeRegistry.registerTurn?.(sid, turn)
        return true
      } catch (err) {
        heldLease?.release()
        heldLock?.()
        heldLeave?.()
        heldOnDispose?.()
        for (const p of images) void unlink(p).catch(() => undefined)
        throw err
      }
    }

    try {
      while (true) {
        const item = await turn.nextEvent(options.signal, this.streamIdleTimeoutMs)
        if (item === 'aborted') {
          finishedReason = 'aborted'
          break
        }
        if (item === 'idle-timeout') {
          finishedReason = 'idle-timeout'
          errorMessage = `Gemini Desktop stream timed out waiting for response (idle > ${Math.round(this.streamIdleTimeoutMs / 1000)}s)`
          break
        }
        if (item.kind === 'turn-teardown') {
          finishedReason = 'turn-teardown'
          break
        }
        if (item.kind === 'sse-end') {
          completedNormally = true
          break
        }
        if (item.kind === 'sse-error') {
          if (!item.isAbort && isMissingChatError(item.message) && await retryWithFreshChat()) {
            continue
          }
          finishedReason = item.isAbort
            ? 'aborted'
            : (item.missingDone ? 'missing-done' : 'error')
          errorMessage = item.message
          break
        }
        if (item.kind === 'tool-call') {
          if (item.call.aborted) continue
          if (options.signal?.aborted) {
            if (!item.call.aborted) turn.awaitingResults.set(item.call.callId, item.call)
            finishedReason = 'aborted'
            break
          }
          const batch = await coalesceIncomingToolCalls(
            turn,
            item.call,
            this.getInFlightMcpCalls,
            options.signal,
          )
          const activeBatch = batch.filter(c => !c.aborted)
          if (options.signal?.aborted) {
            for (const c of activeBatch) {
              if (!c.aborted) turn.awaitingResults.set(c.callId, c)
            }
            finishedReason = 'aborted'
            break
          }
          if (activeBatch.length === 0) continue

          for (const chunk of closeOpenBlocks()) yield chunk

          for (const call of activeBatch) {
            const idx = nextBlockIndex++
            stepToolCalls.push({ name: call.name, arguments: call.arguments })
            yield { type: 'block-start', index: idx, blockType: 'tool-call' }
            yield {
              type: 'tool-call-delta',
              index: idx,
              id: call.callId,
              name: call.name,
              argumentsDelta: call.arguments,
            }
            yield {
              type: 'block-end',
              index: idx,
              block: { type: 'tool-call', id: call.callId, name: call.name, arguments: call.arguments },
            }
            if (!call.aborted) turn.awaitingResults.set(call.callId, call)
          }

          finishedReason = 'tool-calls'
          break
        }

        const ev = item.ev
        if (ev.type === 'submitted') {
          turn.deliveredToGemini = true
          if (ev.chatId) {
            turn.activeChatId = ev.chatId
          }
          this.syncStore.recordChatSystemParagraphs(turn.activeChatId, currentSysInfo.paragraphs)
          this.recordTurnDelivered(sid, turn.activeChatId, turn.syncedCount, {
            systemHash: currentSystemHash,
            lastSyncedAnchor: currentLastAnchor,
            compactionHash: currentCompactionHash,
          })
          continue
        }
        if (ev.type === 'started') {
          turn.activeChatId = ev.chatId
          turn.deliveredToGemini = true
          this.syncStore.recordChatSystemParagraphs(ev.chatId, currentSysInfo.paragraphs)
          this.recordTurnDelivered(sid, ev.chatId, turn.syncedCount, {
            systemHash: currentSystemHash,
            lastSyncedAnchor: currentLastAnchor,
            compactionHash: currentCompactionHash,
          })
          continue
        }
        if (ev.type === 'error') {
          if (isMissingChatError(ev.message) && await retryWithFreshChat()) {
            continue
          }
          finishedReason = 'error'
          errorMessage = ev.message
          break
        }
        if (ev.type === 'observation') {
          turn.activeChatId = ev.chatId
          if (ev.chatTitle) {
            this.titleTracker.recordNativeTitle(sid, ev.chatTitle, options.model)
          }
          if (!turn.deliveredToGemini && ev.chatId) {
            turn.deliveredToGemini = true
            this.syncStore.recordChatSystemParagraphs(ev.chatId, currentSysInfo.paragraphs)
            this.recordTurnDelivered(sid, ev.chatId, turn.syncedCount, {
              systemHash: currentSystemHash,
              lastSyncedAnchor: currentLastAnchor,
              compactionHash: currentCompactionHash,
            })
          }
          if (turn.checkApprovalTimeout(Boolean(ev.card || ev.waitingInput))) {
            finishedReason = 'error'
            errorMessage = 'Gemini 工具授权未完成，请在 DSH Gemini 面板修复本地连接'
            break
          }
          const cardSignal = ev.card && options.signal
            ? AbortSignal.any([options.signal, turn.abortSignal])
            : turn.abortSignal
          dispatchConfirmationCard({
            daemon: this.daemon,
            mcpServerName: this.mcpServerName,
            knownToolNames: turn.toolNames,
            decideExternalCardApproval: this.decideExternalCardApproval,
            turn,
            sid,
            chatId: ev.chatId,
            card: ev.card,
            signal: cardSignal,
          })

          if (!reasoningClosed) {
            const parts: string[] = []
            if (ev.steps.length > turn.emittedStepsCount) {
              const newSteps = ev.steps.slice(turn.emittedStepsCount).filter(Boolean)
              turn.emittedStepsCount = ev.steps.length
              if (newSteps.length > 0) parts.push(...newSteps)
            } else if (!stepReasoning && !turn.totalReasoning && parts.length === 0) {
              const initial = [ev.heading, ev.summary].filter(Boolean).join('\n\n')
              if (initial) parts.push(initial)
            }
            if (parts.length > 0) {
              const prefix = stepReasoning ? '\n' : ''
              const reasoningDelta = prefix + parts.join('\n\n') + '\n'
              stepReasoning += reasoningDelta
              turn.totalReasoning += reasoningDelta
              if (reasoningBlockIndex === null) {
                reasoningBlockIndex = nextBlockIndex++
                yield { type: 'block-start', index: reasoningBlockIndex, blockType: 'reasoning' }
              }
              yield { type: 'reasoning-delta', index: reasoningBlockIndex, text: reasoningDelta }
            }
          }

          if (!(ev.authoritative && textBlockIndex !== null)) {
            const { delta, nextBaseline } = computeMarkdownDelta(turn.emittedText, ev.markdown, allowPostToolReplacement)
            turn.emittedText = nextBaseline
            if (delta) {
              allowPostToolReplacement = false
              stepText += delta
              stepEmittedText += delta
              if (reasoningBlockIndex !== null && !reasoningClosed) {
                reasoningClosed = true
                yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepReasoning } }
              }
              if (textBlockIndex === null) {
                textBlockIndex = nextBlockIndex++
                yield { type: 'block-start', index: textBlockIndex, blockType: 'text' }
              }
              yield { type: 'text-delta', index: textBlockIndex, text: delta }
            }
          }
          continue
        }
        if (ev.type === 'done') {
          turn.activeChatId = ev.chatId
          if (ev.chatTitle) this.titleTracker.recordNativeTitle(sid, ev.chatTitle, options.model)
          if (ev.authoritative && ev.markdown.trim() && textBlockIndex !== null) {
            allowPostToolReplacement = false
            stepText = ev.markdown
            stepEmittedText = ev.markdown
            turn.emittedText = ev.markdown
          } else {
            const { delta, nextBaseline } = computeMarkdownDelta(turn.emittedText, ev.markdown, allowPostToolReplacement)
            turn.emittedText = nextBaseline
            if (delta) {
              allowPostToolReplacement = false
              stepText += delta
              stepEmittedText += delta
              if (reasoningBlockIndex !== null && !reasoningClosed) {
                reasoningClosed = true
                yield { type: 'block-end', index: reasoningBlockIndex, block: { type: 'reasoning', text: stepReasoning } }
              }
              if (textBlockIndex === null) {
                textBlockIndex = nextBlockIndex++
                yield { type: 'block-start', index: textBlockIndex, blockType: 'text' }
              }
              yield { type: 'text-delta', index: textBlockIndex, text: delta }
            }
          }
          if (ev.reason === 'stopped') {
            finishedReason = 'aborted'
          } else {
            completedNormally = true
          }
          break
        }
      }
      if (
        finishedReason === 'stop'
        && completedNormally
        && !options.signal?.aborted
        && nextBlockIndex === 0
        && !turn.emittedText.trim()
        && !turn.totalReasoning.trim()
      ) {
        isEmptyResponse = true
        completedNormally = false
        finishedReason = 'error'
        errorMessage = 'Gemini Desktop returned an empty response'
      }
    } finally {
      if (finishedReason !== 'tool-calls') {
        const shouldAbortGemini = isAbortedTermination(finishedReason) || (!completedNormally && !isEmptyResponse)
        if (sid) {
          if (shouldAbortGemini) {
            this.activeRegistry.markAborted?.(sid)
          }
          this.activeRegistry.deleteTurn?.(sid, turn)
        }
        await turn.disposeAndSettle(shouldAbortGemini, true)
        if (
          sid
          && !resumed
          && isErrorTermination(finishedReason)
          && nextBlockIndex === 0
        ) {
          this.syncStore.rollbackFailedTurnSync(
            sid,
            turn.activeChatId ? (prevSync ?? replay) : prevSync,
            turn.activeChatId,
            prevDelivered,
          )
        }
        this.syncStore.flush()
        if (sid) {
          this.titleTracker.notifyWaiters(sid)
          if (completedNormally && turn.activeChatId && !this.titleTracker.hasTitle(sid)) {
            this.titleTracker.harvestPostTurnTitle(sid, turn.activeChatId, options.model)
          }
        }
      }
    }

    if (finishedReason === 'tool-calls') {
      const parked = turn
      if (parked.pendingSteerFromIndex !== null) {
        parked.pendingSteerFromIndex = null
        parked.syncedCount = options.messages.length
        if (sid && parked.deliveredToGemini) {
          this.recordTurnDelivered(sid, parked.activeChatId, parked.syncedCount, {
            lastSyncedAnchor: currentLastAnchor,
            compactionHash: currentCompactionHash,
          })
        }
      }
      parked.parkUntilNextStep(options.signal, () => {
        if (sid && this.activeRegistry.abortTurn) {
          this.activeRegistry.abortTurn(sid)
          return
        }
        if (sid) {
          this.activeRegistry.markAborted?.(sid)
          this.activeRegistry.deleteTurn?.(sid, parked)
        }
        void parked.disposeAndSettle(true, true)
      })
      const stepReplayState = turn.activeChatId
        ? buildReplayEnvelope(turn.activeChatId, turn.syncedCount, replayCtx())
        : undefined
      const stepUsage = usageOfStep(options, {
        syncedCount: resumed ? resumedBaseSyncedCount : replay?.syncedCount,
        reasoningText: stepReasoning,
        outputText: stepEmittedText,
        toolCalls: stepToolCalls,
      })
      const stepModel = (options.model && options.model !== 'default') ? options.model : (this.lastKnownModel ?? undefined)
      if (stepModel) this.lastKnownModel = stepModel
      this.tokenTracker?.record(stepUsage, { model: stepModel, sessionId: sid, timestampMs: Date.now(), countTurn: false })
      this.onTurnComplete?.()
      yield { type: 'usage', usage: stepUsage }
      yield buildFinishChunk('tool-calls', { replayState: stepReplayState })
      return
    }

    const finalStepEmittedText = stepText
    for (const chunk of closeOpenBlocks()) yield chunk

    if (isEmptyResponse) {
      yield finishError('Gemini Desktop returned an empty response', 'EMPTY_RESPONSE')
      return
    }

    if (finishedReason === 'stop' && !options.signal?.aborted && (completedNormally || turn.deliveredToGemini)) {
      const usage = usageOfStep(options, {
        syncedCount: resumed ? resumedBaseSyncedCount : replay?.syncedCount,
        reasoningText: stepReasoning,
        outputText: stepEmittedText,
      })
      const effectiveModel = (options.model && options.model !== 'default') ? options.model : (this.lastKnownModel ?? undefined)
      if (effectiveModel) this.lastKnownModel = effectiveModel
      this.tokenTracker?.record(usage, { model: effectiveModel, sessionId: sid, timestampMs: Date.now(), countTurn: true })
      this.onTurnComplete?.()
      yield { type: 'usage', usage }
    }

    if (isErrorTermination(finishedReason)) {
      yield buildFinishChunk(finishedReason, { message: errorMessage })
      return
    }

    if (isAbortedTermination(finishedReason) || options.signal?.aborted) {
      const abortReplayState = (turn.deliveredToGemini && turn.activeChatId)
        ? buildReplayEnvelope(turn.activeChatId, turn.syncedCount, replayCtx())
        : undefined
      const abortReason: TurnTerminationReason = isAbortedTermination(finishedReason)
        ? finishedReason
        : 'aborted'
      yield buildFinishChunk(abortReason, { replayState: abortReplayState })
      return
    }

    const { replayState, steerAcknowledged } = resolveFinalReplayState({
      chatId: turn.activeChatId,
      messages: options.messages,
      pendingSteerFromIndex: turn.pendingSteerFromIndex,
      finalStepEmittedText,
      ctx: replayCtx(),
    })
    if (steerAcknowledged) {
      turn.pendingSteerFromIndex = null
    }
    if (sid && replayState) {
      this.syncStore.setSessionSync(sid, replayState.response)
    }

    yield buildFinishChunk('stop', { replayState })
  }
}
