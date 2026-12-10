import type {
  AttachmentStoreLike,
  DshToolDefinition,
  GenerateOptions,
  ImageAttachmentRef,
  ImageRequestTarget,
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
  coalesceIncomingToolCalls,
  dispatchConfirmationCard,
  type ExternalCardApprovalContext,
} from './adapter-cards.js'
import {
  DEFAULT_IMAGE_REQUEST_TARGET,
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

export interface AdapterExtraOptions extends SessionTitleTrackerOptions {
  syncStatePath?: string
  getInFlightMcpCalls?: () => number
  hasPendingNextStep?: (sessionId: string) => boolean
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
  private readonly getInFlightMcpCalls?: () => number
  private readonly hasPendingNextStep?: (sessionId: string) => boolean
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
    this.getInFlightMcpCalls = extraOptions.getInFlightMcpCalls
    this.hasPendingNextStep = extraOptions.hasPendingNextStep
    this.decideExternalCardApproval = extraOptions.decideExternalCardApproval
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
    return {
      maxRetries: 2,
      retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'TIMEOUT', 'TRANSPORT'],
    }
  }

  imageRequestPricing(_provider: string, _model: string): undefined {
    return undefined
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    const scale = Math.min(
      1,
      DEFAULT_IMAGE_REQUEST_TARGET.width / Math.max(1, image.width),
      DEFAULT_IMAGE_REQUEST_TARGET.height / Math.max(1, image.height),
    )
    return {
      width: Math.max(1, Math.round(image.width * scale)),
      height: Math.max(1, Math.round(image.height * scale)),
      maxImageBytes: DEFAULT_IMAGE_REQUEST_TARGET.maxImageBytes,
      imageTargetBytes: DEFAULT_IMAGE_REQUEST_TARGET.imageTargetBytes,
    }
  }

  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    try {
      const res = await this.daemon.listModels()
      if (res.models.length > 0) {
        this.cachedModels = res.models
      }
      if (res.currentModel) {
        this.lastKnownModel = res.currentModel
      }
    } catch {
      // Keep last known catalog if daemon is still starting up.
    }
    const list = this.cachedModels.length > 0 ? this.cachedModels : ['default']
    return list.map(id => ({
      provider,
      id,
      name: id === 'default' ? 'Gemini Desktop (Default)' : id,
      description: 'Gemini.app Task Mode + Native MCP via DSH Tools',
      inputModalities: ['text', 'image'] as const,
    }))
  }

  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return {
      provider,
      id: model,
      name: model === 'default' ? 'Gemini Desktop (Default)' : model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: 512_000 },
      defaultMaxTokens: 65_536,
    }
  }

  async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model),
      stream: options => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.stop && options.stop.length > 0) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: 'Gemini Desktop does not support stop sequences', code: 'UNSUPPORTED_OPTION' },
        },
      }
      return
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
      })
      return
    }

    if (options.purpose === 'session-title') {
      if (options.signal?.aborted) {
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: { message: 'Aborted by user', code: 'ABORTED' },
          },
        }
        return
      }
      const title = await this.titleTracker.resolveSessionTitle(options)
      yield* emitStaticTextResponse(title, options.signal)
      return
    }

    if (options.purpose !== undefined) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: `Gemini Desktop does not run auxiliary purpose "${options.purpose}"`,
            code: 'UNSUPPORTED_OPTION',
          },
        },
      }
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

    if (sid && this.activeRegistry.getTurn) {
      const existing = this.activeRegistry.getTurn(sid)
      if (existing) {
        const existingSync = this.syncStore.getSync(sid)
        const isOnlyWaitAgent = existing.awaitingResults.size > 0
          && [...existing.awaitingResults.values()].every(c => c.name === 'wait_agent')
        const mustInterruptExisting = existing.isPreempted
          || !existing.hasAwaitingResults()
          || hasStepInterruptingInput(
            options.messages,
            existing.syncedCount,
            existingSync?.systemHash,
            currentSysInfo.hash,
            isOnlyWaitAgent,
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
            existing.syncedCount = options.messages.length
            if (existing.deliveredToGemini) {
              this.recordTurnDelivered(sid, existing.activeChatId, existing.syncedCount, {
                lastSyncedAnchor: currentLastAnchor,
                compactionHash: currentCompactionHash,
              })
            }
          } else {
            this.activeRegistry.deleteTurn?.(sid, existing)
            await existing.disposeAndSettle(true, true)
          }
        } else {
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

    if (!turn) {
      const queueKey = `session:${sid ?? 'default'}`
      const acquired = await this.sessionQueue.acquire(queueKey, options.signal)
      if (acquired === 'aborted') {
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: { message: 'Aborted by user', code: 'ABORTED' },
          },
        }
        return
      }
      let releaseWindowLock: (() => void) | undefined = acquired
      let concurrencyLease: { release: () => void; yieldTemporarily: () => () => void } | undefined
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
          yield {
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: { message: 'Aborted by user', code: 'ABORTED' },
            },
          }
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
          sid
            ? (cid, count) => {
              this.syncStore.recordChatSystemParagraphs(cid, currentSysInfo.paragraphs)
              this.recordTurnDelivered(sid, cid, count, {
                systemHash: currentSystemHash,
                lastSyncedAnchor: currentLastAnchor,
                compactionHash: currentCompactionHash,
              })
            }
            : undefined,
          sid
            ? (rawTitle) => { this.titleTracker.recordNativeTitle(sid, rawTitle, options.model) }
            : undefined,
          concurrencyLease,
        )
        releaseWindowLock = undefined
        concurrencyLease = undefined
        if (sid) {
          this.activeRegistry.registerTurn?.(sid, turn)
          if (this.hasPendingNextStep?.(sid)) {
            turn.preemptForNextStep()
          }
        }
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
    let nextBlockIndex = 0
    let finishedReason: 'stop' | 'tool-calls' | 'aborted' | 'error' = 'stop'
    let completedNormally = false
    let preemptedByNextStep = false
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
      const heldLock = turn!.detachWindowLock()
      const heldLease = turn!.detachConcurrencyLease()
      const heldLeave = turn!.detachSessionLeave()
      if (sid) this.activeRegistry.deleteTurn?.(sid, turn!)
      turn!.dispose(false, false)

      reusedChatId = undefined
      replay = undefined
      const fallbackDelivered = this.syncStore.resolveReplayState(sid, options.messages).deliveredCount
      const built = buildDeltaPrompt(options, undefined, this.mcpServerName, fallbackDelivered, attachments)
      currentSystemHash = built.systemHash
      const images = await materializeImages(built.imageRefs, attachments, options.signal)
      const retryTurnId = allocateClientTurnId()
      const initialMsgCount = options.messages.length
      turn = new ActiveTurnController(
        retryTurnId,
        sid ?? 'default',
        this.daemon,
        images,
        undefined,
        initialMsgCount,
        { turnId: retryTurnId, text: built.text, images, model },
        heldLock,
        sid
          ? (cid, count) => {
            this.syncStore.recordChatSystemParagraphs(cid, currentSysInfo.paragraphs)
            this.recordTurnDelivered(sid, cid, count, {
              systemHash: currentSystemHash,
              lastSyncedAnchor: currentLastAnchor,
              compactionHash: currentCompactionHash,
            })
          }
          : undefined,
        sid
          ? (rawTitle) => { this.titleTracker.recordNativeTitle(sid, rawTitle, options.model) }
          : undefined,
        heldLease,
      )
      turn.attachSessionLeave(heldLeave)
      if (sid) {
        this.activeRegistry.registerTurn?.(sid, turn)
        if (this.hasPendingNextStep?.(sid)) {
          turn.preemptForNextStep()
        }
      }
      return true
    }

    try {
      while (true) {
        const item = await turn.nextEvent(options.signal)
        if (item === 'aborted') {
          finishedReason = 'aborted'
          break
        }
        if (item.kind === 'preempt-next-step') {
          preemptedByNextStep = true
          finishedReason = 'stop'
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
          if (options.signal?.aborted) {
            turn.awaitingResults.set(item.call.callId, item.call)
            finishedReason = 'aborted'
            break
          }
          if (turn.isPreempted) {
            turn.awaitingResults.set(item.call.callId, item.call)
            preemptedByNextStep = true
            finishedReason = 'stop'
            break
          }
          const batch = await coalesceIncomingToolCalls(
            turn,
            item.call,
            this.getInFlightMcpCalls,
            options.signal,
          )
          if (options.signal?.aborted) {
            for (const c of batch) {
              turn.awaitingResults.set(c.callId, c)
            }
            finishedReason = 'aborted'
            break
          }
          if (turn.isPreempted) {
            for (const c of batch) {
              turn.awaitingResults.set(c.callId, c)
            }
            preemptedByNextStep = true
            finishedReason = 'stop'
            break
          }

          for (const chunk of closeOpenBlocks()) yield chunk

          for (const call of batch) {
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
          && (
            (preemptedByNextStep && !turn.deliveredToGemini)
            || (finishedReason === 'error' && nextBlockIndex === 0 && !turn.activeChatId)
          )
        ) {
          this.syncStore.restoreSnapshot(sid, prevSync, prevDelivered)
        }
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
        ? buildReplayEnvelope(turn.activeChatId, turn.syncedCount)
        : undefined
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
        type: 'finish',
        reason: {
          kind: 'aborted',
          failure: { message: 'Aborted by user', code: 'ABORTED' },
        },
        ...(abortReplayState ? { replayState: abortReplayState } : {}),
      }
      return
    }

    if (preemptedByNextStep && !turn.deliveredToGemini) {
      const preservedReplay = prevSync ? { response: prevSync } : undefined
      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        ...(preservedReplay ? { replayState: preservedReplay } : {}),
      }
      return
    }

    const finalAssistantAnchor = finalStepEmittedText.trim()
      ? computeMessageAnchor({
        role: 'assistant',
        content: [{ type: 'text', text: finalStepEmittedText }],
      })
      : currentLastAnchor
    const replayState = turn.activeChatId
      ? buildReplayEnvelope(turn.activeChatId, options.messages.length + 1, finalAssistantAnchor)
      : undefined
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
