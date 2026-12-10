import { unlink } from 'node:fs/promises'
import type {
  AttachmentStoreLike,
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
import { estimateTurnUsage, type TokenUsageTracker } from './tokenizer.js'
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
  MAX_GEMINI_IMAGES_PER_TURN,
  buildDeltaPrompt,
  classifyGeminiFailureCode,
  computeLastSyncedAnchor,
  computeLatestCompactionHash,
  computeMarkdownDelta,
  computeMessageAnchor,
  convertToolContentToMcpBlocks,
  deriveFallbackSessionTitle,
  extractCleanGeminiSidebarTitle,
  extractSystemAndDeveloperInstructions,
  hasStepInterruptingInput,
  isGeminiReplayState,
  isMissingChatError,
  isOwnMcpConfirmationCard,
  materializeImages,
  pickDenyCardButton,
  pickSafeAllowCardButton,
  type GeminiReplayState,
} from './adapter-prompt.js'
import {
  emitStaticTextResponse,
  runCompactionStream,
  runEphemeralAuxiliaryStream,
} from './auxiliary-local.js'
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
const ABORTED_FINISH_CHUNK: StreamChunk = {
  type: 'finish',
  reason: { kind: 'aborted', failure: { message: 'Aborted by user', code: 'ABORTED' } },
}

export interface AdapterExtraOptions extends SessionTitleTrackerOptions {
  syncStatePath?: string
  modelCatalogPath?: string
  streamIdleTimeoutMs?: number
  logger?: {
    info?(message: string): void
    warn(message: string): void
  }
  getInFlightMcpCalls?: () => number
  onActiveToolsChange?: (sessionKey: string, tools: readonly DshToolDefinition[] | undefined) => void
  decideExternalCardApproval?: (ctx: ExternalCardApprovalContext) => Promise<'allow' | 'deny' | 'ignore'>
}

/**
 * Structural implementation of DSH's `LlmAdapter` contract (zero runtime @deepseek-ai imports).
 */
export class GeminiDesktopAdapter {
  private cachedModels: string[] = []
  private lastKnownModel: string | null = null
  private readonly knownToolNames = new Set<string>()
  private readonly syncStore: SessionSyncStore
  private readonly titleTracker: SessionTitleTracker
  private readonly sessionQueue = new SessionTurnQueue()
  private readonly concurrencyGate = new TurnConcurrencyGate()
  private readonly auxConcurrencyGate = new TurnConcurrencyGate(1)
  private readonly modelCatalogPath?: string
  private readonly streamIdleTimeoutMs: number
  private readonly logger?: AdapterExtraOptions['logger']
  private readonly getInFlightMcpCalls?: () => number
  private readonly onActiveToolsChange?: (sessionKey: string, tools: readonly DshToolDefinition[] | undefined) => void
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
    const persisted = loadPersistedModelCatalog(this.modelCatalogPath)
    this.cachedModels = persisted.models
    this.lastKnownModel = persisted.currentModel
  }

  /** Returns the currently bound Gemini sidebar `chatId` for `sid`, if known and not deleted. */
  getKnownChatId(sid: string): string | undefined {
    return this.syncStore.getKnownChatId(sid)
  }

  /** Marks a session's bound Gemini chat as deleted so a future unarchive/resume starts cleanly. */
  forgetSessionChat(sid: string, chatId?: string): void {
    this.syncStore.forgetSessionChat(sid, chatId)
    this.titleTracker.forgetSession(sid)
  }

  flushSyncState(): void {
    this.syncStore.flush()
  }

  dispose(): void {
    this.titleTracker.dispose()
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
      for (const t of options.tools) {
        if (t?.name) this.knownToolNames.add(t.name)
      }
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
        isSessionBusy: (compactSid) => (
          this.sessionQueue.isLocked(`session:${compactSid}`)
          || Boolean(this.activeRegistry.getTurn?.(compactSid))
        ),
        streamIdleTimeoutMs: this.streamIdleTimeoutMs,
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
    const attachments = this.getAttachments()
    const currentCompactionHash = computeLatestCompactionHash(options.messages)
    const currentLastAnchor = computeLastSyncedAnchor(options.messages)
    const currentSysInfo = extractSystemAndDeveloperInstructions(options)
    let currentSystemHash = currentSysInfo.hash
    const turnToolsKey = sid ?? 'default'
    const hasExplicitTools = Array.isArray(options.tools)
    if (hasExplicitTools) {
      this.onActiveToolsChange?.(turnToolsKey, options.tools)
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
        const mustInterruptExisting = modelChanged
          || !existing.hasAwaitingResults()
          || hasStepInterruptingInput(
            existingSync?.systemHash,
            currentSysInfo.hash,
          )
        if (!mustInterruptExisting) {
          existing.resumeStep()
          const delivered = await existing.deliverToolResults(
            options.messages,
            attachments,
            options.signal,
          )
          if (delivered > 0) {
            turn = existing
            resumed = true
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
          this.activeRegistry.markAborted?.(sid)
          this.activeRegistry.deleteTurn?.(sid, existing)
          await existing.disposeAndSettle(true, true)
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
        if (hasExplicitTools) this.onActiveToolsChange?.(turnToolsKey, undefined)
        yield ABORTED_FINISH_CHUNK
        return
      }
      let releaseWindowLock: (() => void) | undefined = acquired
      let concurrencyLease: { release: () => void } | undefined
      let turnCreated = false
      try {
        const resolved = this.syncStore.resolveReplayState(sid, options.messages)
        replay = resolved.replay
        deliveredCount = resolved.deliveredCount
        const prevSystemParagraphs = this.syncStore.getChatSystemParagraphs(replay?.geminiChatId)
        const built = buildDeltaPrompt(
          options,
          replay,
          this.mcpServerName,
          deliveredCount,
          attachments,
          prevSystemParagraphs,
        )
        currentSystemHash = built.systemHash
        reusedChatId = built.chatId

        if (built.imageRefs.length > MAX_GEMINI_IMAGES_PER_TURN) {
          if (hasExplicitTools) this.onActiveToolsChange?.(turnToolsKey, undefined)
          const offloadImages = built.imageRefs.length - MAX_GEMINI_IMAGES_PER_TURN
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                message: `Gemini Desktop supports at most ${MAX_GEMINI_IMAGES_PER_TURN} images per turn (got ${built.imageRefs.length})`,
                code: 'IMAGE_OFFLOAD_REQUIRED',
                offloadImages,
              },
            },
          }
          return
        }

        const leaseResult = await this.concurrencyGate.acquire(options.signal)
        if (leaseResult === 'aborted') {
          if (hasExplicitTools) this.onActiveToolsChange?.(turnToolsKey, undefined)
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
        )
        releaseWindowLock = undefined
        concurrencyLease = undefined
        turnCreated = true
        if (sid) {
          this.activeRegistry.registerTurn?.(sid, turn)
        }
      } finally {
        if (!turnCreated && hasExplicitTools) {
          this.onActiveToolsChange?.(turnToolsKey, undefined)
        }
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
    let nextBlockIndex = 0
    let finishedReason: 'stop' | 'tool-calls' | 'aborted' | 'error' = 'stop'
    let completedNormally = false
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

    const buildReplayEnvelope = (
      chatId: string,
      syncedCount: number,
      anchorOverride?: string,
    ): { response: GeminiReplayState } => {
      const anchor = anchorOverride ?? currentLastAnchor
      return {
        response: {
          geminiChatId: chatId,
          syncedCount,
          ...(sid ? { sessionId: sid } : {}),
          ...(currentSystemHash ? { systemHash: currentSystemHash } : {}),
          ...(anchor ? { lastSyncedAnchor: anchor } : {}),
          ...(currentCompactionHash ? { compactionHash: currentCompactionHash } : {}),
        },
      }
    }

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
        )
        turn.attachSessionLeave(heldLeave)
        if (sid) this.activeRegistry.registerTurn?.(sid, turn)
        return true
      } catch (err) {
        heldLease?.release()
        heldLock?.()
        heldLeave?.()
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
          finishedReason = 'error'
          errorMessage = `Gemini Desktop stream timed out waiting for response (idle > ${Math.round(this.streamIdleTimeoutMs / 1000)}s)`
          break
        }
        if (item.kind === 'turn-teardown') {
          finishedReason = 'aborted'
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
          finishedReason = item.isAbort ? 'aborted' : 'error'
          errorMessage = item.message
          break
        }
        if (item.kind === 'tool-call') {
          if (item.call.aborted) continue
          if (options.signal?.aborted) {
            turn.awaitingResults.set(item.call.callId, item.call)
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
              turn.awaitingResults.set(c.callId, c)
            }
            finishedReason = 'aborted'
            break
          }
          if (activeBatch.length === 0) continue

          for (const chunk of closeOpenBlocks()) yield chunk

          for (const call of activeBatch) {
            const idx = nextBlockIndex++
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
            turn.awaitingResults.set(call.callId, call)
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
          if (ev.card) {
            dispatchConfirmationCard({
              daemon: this.daemon,
              mcpServerName: this.mcpServerName,
              knownToolNames: this.knownToolNames,
              decideExternalCardApproval: this.decideExternalCardApproval,
              turn,
              sid,
              chatId: ev.chatId,
              card: ev.card,
              signal: options.signal,
            })
          }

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

          const { delta: textDelta, nextBaseline } = computeMarkdownDelta(
            turn.emittedText,
            ev.markdown,
            allowPostToolReplacement,
          )
          turn.emittedText = nextBaseline
          if (textDelta) {
            allowPostToolReplacement = false
            stepText += textDelta
            stepEmittedText += textDelta
            if (reasoningBlockIndex !== null && !reasoningClosed) {
              reasoningClosed = true
              yield {
                type: 'block-end',
                index: reasoningBlockIndex,
                block: { type: 'reasoning', text: stepReasoning },
              }
            }
            if (textBlockIndex === null) {
              textBlockIndex = nextBlockIndex++
              yield { type: 'block-start', index: textBlockIndex, blockType: 'text' }
            }
            yield { type: 'text-delta', index: textBlockIndex, text: textDelta }
          }
          continue
        }
        if (ev.type === 'done') {
          turn.activeChatId = ev.chatId
          if (ev.chatTitle) {
            this.titleTracker.recordNativeTitle(sid, ev.chatTitle, options.model)
          }
          const { delta: finalDelta, nextBaseline } = computeMarkdownDelta(
            turn.emittedText,
            ev.markdown,
            allowPostToolReplacement,
          )
          turn.emittedText = nextBaseline
          if (finalDelta) {
            allowPostToolReplacement = false
            stepText += finalDelta
            stepEmittedText += finalDelta
            if (reasoningBlockIndex !== null && !reasoningClosed) {
              reasoningClosed = true
              yield {
                type: 'block-end',
                index: reasoningBlockIndex,
                block: { type: 'reasoning', text: stepReasoning },
              }
            }
            if (textBlockIndex === null) {
              textBlockIndex = nextBlockIndex++
              yield { type: 'block-start', index: textBlockIndex, blockType: 'text' }
            }
            yield { type: 'text-delta', index: textBlockIndex, text: finalDelta }
          }
          if (ev.reason === 'stopped') {
            finishedReason = 'aborted'
          } else {
            completedNormally = true
          }
          break
        }
      }
    } finally {
      if (finishedReason !== 'tool-calls') {
        if (sid || hasExplicitTools) {
          this.onActiveToolsChange?.(turnToolsKey, undefined)
        }
        const shouldAbortGemini = finishedReason === 'aborted' || !completedNormally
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
          && finishedReason === 'error'
          && nextBlockIndex === 0
          && !turn.activeChatId
        ) {
          this.syncStore.restoreSnapshot(sid, prevSync, prevDelivered)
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
        if (sid || hasExplicitTools) {
          this.onActiveToolsChange?.(turnToolsKey, undefined)
        }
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
        ? buildReplayEnvelope(turn.activeChatId, turn.syncedCount)
        : undefined
      const stepUsage = estimateTurnUsage({
        system: options.system,
        messages: options.messages,
        syncedCount: replay?.syncedCount,
        reasoningText: stepReasoning,
        outputText: stepEmittedText,
      })
      yield { type: 'usage', usage: stepUsage }
      yield {
        type: 'finish',
        reason: { kind: 'tool-calls' },
        ...(stepReplayState ? { replayState: stepReplayState } : {}),
      }
      return
    }

    const finalStepEmittedText = stepText
    for (const chunk of closeOpenBlocks()) yield chunk

    if (
      finishedReason === 'stop'
      && completedNormally
      && !options.signal?.aborted
      && nextBlockIndex === 0
      && !turn.emittedText.trim()
      && !turn.totalReasoning.trim()
    ) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: 'Gemini Desktop returned an empty response',
            code: 'EMPTY_RESPONSE',
          },
        },
      }
      return
    }

    if (finishedReason === 'stop' && !options.signal?.aborted && (completedNormally || turn.deliveredToGemini)) {
      const usage = estimateTurnUsage({
        system: options.system,
        messages: options.messages,
        syncedCount: replay?.syncedCount,
        reasoningText: turn.totalReasoning,
        outputText: turn.emittedText,
      })
      const effectiveModel = (options.model && options.model !== 'default')
        ? options.model
        : (this.lastKnownModel ?? undefined)
      if (effectiveModel) {
        this.lastKnownModel = effectiveModel
      }
      this.tokenTracker?.record(usage, {
        model: effectiveModel,
        sessionId: sid,
        timestampMs: Date.now(),
      })
      this.onTurnComplete?.()
      yield { type: 'usage', usage }
    }

    if (finishedReason === 'error') {
      const msg = errorMessage ?? 'Gemini Desktop error'
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: msg, code: classifyGeminiFailureCode(msg) },
        },
      }
      return
    }

      if (finishedReason === 'aborted' || options.signal?.aborted) {
        const abortReplayState = (turn.deliveredToGemini && turn.activeChatId)
          ? buildReplayEnvelope(turn.activeChatId, turn.syncedCount)
          : undefined
        yield {
          ...ABORTED_FINISH_CHUNK,
          ...(abortReplayState ? { replayState: abortReplayState } : {}),
        }
        return
      }

    const steerUnacknowledged = turn.pendingSteerFromIndex !== null && !finalStepEmittedText.trim()
    let replayState: { response: GeminiReplayState } | undefined
    if (steerUnacknowledged) {
      const unackSynced = turn.pendingSteerFromIndex!
      const unackAnchor = unackSynced > 0
        ? computeLastSyncedAnchor(options.messages.slice(0, unackSynced))
        : undefined
      replayState = turn.activeChatId
        ? buildReplayEnvelope(turn.activeChatId, unackSynced, unackAnchor)
        : undefined
    } else {
      turn.pendingSteerFromIndex = null
      const finalAssistantAnchor = finalStepEmittedText.trim()
        ? computeMessageAnchor({
          role: 'assistant',
          content: [{ type: 'text', text: finalStepEmittedText }],
        })
        : currentLastAnchor
      replayState = turn.activeChatId
        ? buildReplayEnvelope(turn.activeChatId, options.messages.length + 1, finalAssistantAnchor)
        : undefined
    }
    if (sid && replayState) {
      this.syncStore.setSessionSync(sid, replayState.response)
    }

    yield {
      type: 'finish',
      reason: { kind: 'stop' },
      ...(replayState ? { replayState } : {}),
    }
  }
}
