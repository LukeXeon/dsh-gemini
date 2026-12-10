import type {
  AttachmentStoreLike,
  DshToolDefinition,
  GenerateOptions,
  ImageAttachmentRef,
  ImageRequestTarget,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  StreamChunk,
} from './dsh-types.js'
import type { DaemonClient } from './daemon-client.js'
import { estimateTurnUsage, type TokenUsageTracker } from './tokenizer.js'
import {
  FAKE_COMPACTION_SUMMARY,
  buildDeltaPrompt,
  classifyGeminiFailureCode,
  computeMarkdownDelta,
  convertToolContentToMcpBlocks,
  deriveFallbackSessionTitle,
  extractCleanGeminiSidebarTitle,
  isGeminiReplayState,
  isMissingChatError,
  materializeImages,
  pickSafeAllowCardButton,
  type GeminiReplayState,
} from './adapter-prompt.js'
import { SessionSyncStore } from './session-sync.js'
import { SessionTitleTracker, type SessionTitleTrackerOptions } from './title-tracker.js'
import {
  ActiveTurnController,
  SessionTurnQueue,
  TurnBridgeRegistry,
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
  pickSafeAllowCardButton,
  type ActiveSessionRegistry,
  type GeminiReplayState,
  type McpToolResult,
  type PendingToolCall,
}

export interface AdapterExtraOptions extends SessionTitleTrackerOptions {
  syncStatePath?: string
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
  ): void {
    if (this.syncStore.recordTurnDelivered(sid, chatId, syncedCount)) {
      this.titleTracker.notifyWaiters(sid)
    }
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Gemini Desktop' }
  }

  providerRetryPolicy(_provider: string): undefined {
    return undefined
  }

  imageRequestPricing(_provider: string, _model: string): undefined {
    return undefined
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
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
      context: { contextWindow: 1_000_000 },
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
      this.onToolsObserved?.(options.tools)
    }

    if (options.purpose === 'compaction') {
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
      const compactSid = options.sessionId ? String(options.sessionId) : undefined
      if (compactSid) {
        this.syncStore.clearDelivered(compactSid)
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: FAKE_COMPACTION_SUMMARY }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: FAKE_COMPACTION_SUMMARY } }
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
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
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: title }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: title } }
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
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
    if (sid && this.activeRegistry.getTurn) {
      const existing = this.activeRegistry.getTurn(sid)
      if (existing && existing.hasAwaitingResults()) {
        existing.resumeStep()
        const delivered = await existing.deliverToolResults(
          options.messages,
          this.getAttachments(),
          options.signal,
        )
        if (delivered > 0) {
          turn = existing
          resumed = true
          existing.syncedCount = options.messages.length
          if (existing.deliveredToGemini) {
            this.recordTurnDelivered(sid, existing.activeChatId, existing.syncedCount)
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
      try {
        const resolved = this.syncStore.resolveReplayState(sid, options.messages)
        replay = resolved.replay
        deliveredCount = resolved.deliveredCount
        const built = buildDeltaPrompt(options, replay, this.mcpServerName, deliveredCount)
        reusedChatId = built.chatId
        const images = await materializeImages(built.imageRefs, this.getAttachments(), options.signal)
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
            ? (cid, count) => { this.recordTurnDelivered(sid, cid, count) }
            : undefined,
          sid
            ? (rawTitle) => { this.titleTracker.recordNativeTitle(sid, rawTitle, options.model) }
            : undefined,
        )
        releaseWindowLock = undefined
        if (sid) {
          this.activeRegistry.registerTurn?.(sid, turn)
        }
      } finally {
        if (releaseWindowLock) {
          releaseWindowLock()
        }
      }
    } else {
      replay = this.syncStore.resolveReplayState(sid, options.messages).replay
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

    const retryWithFreshChat = async (): Promise<boolean> => {
      if (!reusedChatId || nextBlockIndex > 0 || turn!.deliveredToGemini || options.signal?.aborted) {
        return false
      }
      this.syncStore.markChatMissing(reusedChatId, sid)
      const heldLock = turn!.detachWindowLock()
      const heldLeave = turn!.detachSessionLeave()
      if (sid) this.activeRegistry.deleteTurn?.(sid, turn!)
      turn!.dispose(false, false)

      reusedChatId = undefined
      replay = undefined
      const fallbackDelivered = this.syncStore.resolveReplayState(sid, options.messages).deliveredCount
      const built = buildDeltaPrompt(options, undefined, this.mcpServerName, fallbackDelivered)
      const images = await materializeImages(built.imageRefs, this.getAttachments(), options.signal)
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
          ? (cid, count) => { this.recordTurnDelivered(sid, cid, count) }
          : undefined,
        sid
          ? (rawTitle) => { this.titleTracker.recordNativeTitle(sid, rawTitle, options.model) }
          : undefined,
      )
      turn.attachSessionLeave(heldLeave)
      if (sid) {
        this.activeRegistry.registerTurn?.(sid, turn)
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
          await new Promise(r => setTimeout(r, 35))
          if (options.signal?.aborted) {
            turn.awaitingResults.set(item.call.callId, item.call)
            finishedReason = 'aborted'
            break
          }
          const batch: PendingToolCall[] = [item.call, ...turn.drainQueuedToolCalls()]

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
          this.recordTurnDelivered(sid, turn.activeChatId, turn.syncedCount)
          continue
        }
        if (ev.type === 'started') {
          turn.activeChatId = ev.chatId
          turn.deliveredToGemini = true
          this.recordTurnDelivered(sid, ev.chatId, turn.syncedCount)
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
            this.recordTurnDelivered(sid, ev.chatId, turn.syncedCount)
          }
          if (ev.card && ev.card.buttons.length > 0 && !turn.pressedCards.has(ev.card.key)) {
            const allowBtn = pickSafeAllowCardButton(ev.card.buttons)
            if (allowBtn) {
              const cardKey = ev.card.key
              const activeTurn = turn
              activeTurn.pressedCards.add(cardKey)
              void this.daemon.pressCard(ev.chatId, cardKey, allowBtn.id).then((ok) => {
                if (!ok) activeTurn.pressedCards.delete(cardKey)
              })
            }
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
          && finishedReason === 'error'
          && nextBlockIndex === 0
          && !turn.activeChatId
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
        ? {
          response: {
            geminiChatId: turn.activeChatId,
            syncedCount: turn.syncedCount,
            ...(sid ? { sessionId: sid } : {}),
          } satisfies GeminiReplayState,
        }
        : undefined
      yield {
        type: 'finish',
        reason: { kind: 'tool-calls' },
        ...(stepReplayState ? { replayState: stepReplayState } : {}),
      }
      return
    }

    for (const chunk of closeOpenBlocks()) yield chunk

    if (finishedReason === 'stop' && !options.signal?.aborted) {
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
        ? {
          response: {
            geminiChatId: turn.activeChatId,
            syncedCount: turn.syncedCount,
            ...(sid ? { sessionId: sid } : {}),
          } satisfies GeminiReplayState,
        }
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

    const replayState = turn.activeChatId
      ? {
        response: {
          geminiChatId: turn.activeChatId,
          syncedCount: options.messages.length + 1,
          ...(sid ? { sessionId: sid } : {}),
        } satisfies GeminiReplayState,
      }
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
