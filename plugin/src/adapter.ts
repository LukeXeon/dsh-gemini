import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  AssistantMessage,
  AttachmentStoreLike,
  DshToolDefinition,
  GenerateOptions,
  ImageAttachmentRef,
  ImageRequestTarget,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  RequestMessage,
  StreamChunk,
} from './dsh-types.js'
import type { DaemonClient, DaemonStreamEvent } from './daemon-client.js'
import { estimateTurnUsage, type TokenUsageTracker } from './tokenizer.js'

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

export interface PendingToolCall {
  callId: string
  name: string
  arguments: string
  resolve: (result: McpToolResult) => void
  reject: (err: Error) => void
}

type TurnQueueItem =
  | { kind: 'sse'; ev: DaemonStreamEvent }
  | { kind: 'tool-call'; call: PendingToolCall }
  | { kind: 'sse-error'; message: string; isAbort: boolean }
  | { kind: 'sse-end' }

/**
 * Keeps a single Gemini daemon SSE stream alive across multiple DSH `step`s within one DSH turn.
 *
 * When Gemini invokes an MCP tool mid-turn, the MCP bridge enqueues a `PendingToolCall` here.
 * `GeminiDesktopAdapter.stream()` yields native `tool-call` blocks and finishes the current step
 * with `{ kind: 'tool-calls' }`. DSH's `agent-loop` then commits a 100% valid Session Log v4
 * `assistant/message` + `tool/call` + `tool/result`, renders native `ToolCallTree` cards (with
 * approvals & diffs), and invokes `adapter.stream()` for `step + 1` carrying the `role: 'tool'`
 * messages. This controller delivers those results back to the pending MCP Promises and resumes
 * draining the same live Gemini SSE stream.
 */
class ActiveTurnController {
  private readonly queue: TurnQueueItem[] = []
  private waiter: (() => void) | null = null
  private readonly sseAbort = new AbortController()
  private disposed = false

  readonly awaitingResults = new Map<string, PendingToolCall>()
  readonly pressedCards = new Set<string>()
  activeChatId: string | undefined
  deliveredToGemini = false
  emittedStepsCount = 0
  emittedText = ''
  totalReasoning = ''

  constructor(
    readonly sessionId: string,
    private readonly daemon: DaemonClient,
    private readonly images: string[],
    initialChatId: string | undefined,
    readonly initialMessageCount: number,
    payload: { chatId?: string; text: string; images: string[]; model?: string },
  ) {
    this.activeChatId = initialChatId
    void this.pumpSse(payload)
  }

  private push(item: TurnQueueItem): void {
    this.queue.push(item)
    const w = this.waiter
    this.waiter = null
    w?.()
  }

  private async pumpSse(payload: { chatId?: string; text: string; images: string[]; model?: string }): Promise<void> {
    try {
      for await (const ev of this.daemon.sendTurnStream(payload, this.sseAbort.signal)) {
        if (this.disposed) return
        if (ev.type === 'started' || ev.type === 'observation' || ev.type === 'done') {
          this.activeChatId = ev.chatId
        }
        this.push({ kind: 'sse', ev })
      }
      if (!this.disposed) {
        this.push({ kind: 'sse-end' })
      }
    } catch (err: unknown) {
      if (this.disposed) return
      const isAbort = Boolean(
        this.sseAbort.signal.aborted
        || (err instanceof Error && err.name === 'AbortError'),
      )
      this.push({
        kind: 'sse-error',
        message: err instanceof Error ? err.message : String(err),
        isAbort,
      })
    }
  }

  enqueueToolCall(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    if (this.disposed) {
      return Promise.resolve({
        content: [{ type: 'text', text: 'Turn already ended' }],
        isError: true,
      })
    }
    const callId = `gemini-mcp-${randomUUID()}`
    const argumentsJson = JSON.stringify(args)
    return new Promise<McpToolResult>((resolve, reject) => {
      this.push({
        kind: 'tool-call',
        call: { callId, name, arguments: argumentsJson, resolve, reject },
      })
    })
  }

  hasAwaitingResults(): boolean {
    return this.awaitingResults.size > 0
  }

  /**
   * Matches `role: 'tool'` messages from DSH's next step against `awaitingResults`
   * and resolves the corresponding pending MCP HTTP responses.
   */
  deliverToolResults(messages: readonly RequestMessage[]): number {
    if (this.awaitingResults.size === 0) return 0
    let delivered = 0
    for (let i = messages.length - 1; i >= 0 && this.awaitingResults.size > 0; i--) {
      const m = messages[i]
      if (!m || m.role !== 'tool') continue
      const sourceObj = (m.source && typeof m.source === 'object') ? m.source as Record<string, unknown> : undefined
      const callId = m.toolCallId ?? (typeof sourceObj?.callId === 'string' ? sourceObj.callId : undefined)
      if (!callId) continue
      const pending = this.awaitingResults.get(callId)
      if (!pending) continue
      this.awaitingResults.delete(callId)
      const text = extractTextFromMessage(m)
      pending.resolve({
        content: [{ type: 'text', text: text || '(empty output)' }],
        isError: Boolean(m.isError),
      })
      delivered++
    }
    // Resolve any unmatched calls in this batch so Gemini's HTTP MCP request never hangs.
    if (delivered > 0 && this.awaitingResults.size > 0) {
      for (const pending of this.awaitingResults.values()) {
        pending.resolve({
          content: [{ type: 'text', text: 'Tool call did not receive a result from DSH (rejected, skipped, or failed)' }],
          isError: true,
        })
      }
      this.awaitingResults.clear()
    }
    return delivered
  }

  /** Drain any already-queued tool calls immediately (used for parallel tool batching). */
  drainQueuedToolCalls(): PendingToolCall[] {
    const out: PendingToolCall[] = []
    let i = 0
    while (i < this.queue.length) {
      const item = this.queue[i]
      if (item && item.kind === 'tool-call') {
        out.push(item.call)
        this.queue.splice(i, 1)
      } else {
        i++
      }
    }
    return out
  }

  async nextEvent(signal?: AbortSignal): Promise<TurnQueueItem | 'aborted'> {
    if (this.queue.length > 0) {
      return this.queue.shift()!
    }
    if (signal?.aborted) return 'aborted'
    return await new Promise<TurnQueueItem | 'aborted'>((resolve) => {
      const onAbort = () => {
        this.waiter = null
        resolve('aborted')
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiter = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve(this.queue.shift() ?? { kind: 'sse-end' })
      }
    })
  }

  dispose(abortGemini: boolean): void {
    if (this.disposed) return
    this.disposed = true
    this.sseAbort.abort()
    if (abortGemini && this.activeChatId) {
      void this.daemon.stopChat(this.activeChatId)
    }
    const cancelResult: McpToolResult = {
      content: [{ type: 'text', text: 'Tool call cancelled because the DSH turn ended' }],
      isError: true,
    }
    for (const pending of this.awaitingResults.values()) {
      pending.resolve(cancelResult)
    }
    this.awaitingResults.clear()
    for (const item of this.queue) {
      if (item.kind === 'tool-call') {
        item.call.resolve(cancelResult)
      }
    }
    this.queue.length = 0
    const w = this.waiter
    this.waiter = null
    w?.()
    for (const imgPath of this.images) {
      void unlink(imgPath).catch(() => undefined)
    }
  }
}

export interface ActiveSessionRegistry {
  enter(sessionId: string, signal?: AbortSignal): () => void
  drainToolLogs?(sessionId: string): string[]
  registerTurn?(sessionId: string, controller: ActiveTurnController): void
  getTurn?(sessionId: string): ActiveTurnController | undefined
  deleteTurn?(sessionId: string, controller: ActiveTurnController): void
}

/**
 * Coordinates live Gemini turns between `GeminiDesktopAdapter` and `McpBridgeServer`
 * so MCP tool calls are yielded natively to DSH's multi-step `agent-loop`.
 */
export class TurnBridgeRegistry implements ActiveSessionRegistry {
  private readonly turns = new Map<string, ActiveTurnController>()

  enter(_sessionId: string, _signal?: AbortSignal): () => void {
    return () => {}
  }

  registerTurn(sessionId: string, controller: ActiveTurnController): void {
    const prev = this.turns.get(sessionId)
    if (prev && prev !== controller) {
      prev.dispose(false)
    }
    this.turns.set(sessionId, controller)
  }

  getTurn(sessionId: string): ActiveTurnController | undefined {
    return this.turns.get(sessionId)
  }

  deleteTurn(sessionId: string, controller: ActiveTurnController): void {
    if (this.turns.get(sessionId) === controller) {
      this.turns.delete(sessionId)
    }
  }

  /**
   * Called by `McpBridgeServer` on `tools/call`. Returns a Promise if an active DSH turn
   * owns this session (so DSH will execute the tool natively), or `undefined` if no turn is active.
   */
  dispatchMcpToolCall(
    sid: string | undefined,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpToolResult> | undefined {
    let turn = sid ? this.turns.get(sid) : undefined
    if (!turn && this.turns.size === 1) {
      turn = this.turns.values().next().value
    }
    if (!turn) return undefined
    return turn.enqueueToolCall(toolName, args)
  }

  disposeAll(): void {
    for (const turn of this.turns.values()) {
      turn.dispose(false)
    }
    this.turns.clear()
  }
}

interface GeminiReplayState {
  geminiChatId: string
  syncedCount: number
}

function isGeminiReplayState(v: unknown): v is GeminiReplayState {
  if (!v || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return typeof r.geminiChatId === 'string' && typeof r.syncedCount === 'number'
}

/** Extract the latest replayState recorded by this adapter in the message history. */
function findLastReplayState(messages: readonly RequestMessage[]): GeminiReplayState | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'assistant') continue
    const assistant = m as AssistantMessage
    const replay = assistant.source?.replayState?.response
    if (isGeminiReplayState(replay)) {
      return replay
    }
  }
  return undefined
}

function extractTextFromMessage(msg: RequestMessage): string {
  const parts: string[] = []
  const content = msg.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'file' && block.attachment?.name) {
      parts.push(`[附带文件] ${block.attachment.name}`)
    }
  }
  return parts.join('\n').trim()
}

function extractImageRefs(messages: readonly RequestMessage[]): ImageAttachmentRef[] {
  const refs: ImageAttachmentRef[] = []
  for (const m of messages) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue
    for (const block of m.content) {
      if (block && typeof block === 'object' && block.type === 'image' && !block.offloaded && block.attachment) {
        refs.push(block.attachment)
      }
    }
  }
  return refs
}

function extForMediaType(mediaType: ImageAttachmentRef['mediaType']): string {
  switch (mediaType) {
    case 'image/png': return 'png'
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
  }
}

async function materializeImages(
  refs: readonly ImageAttachmentRef[],
  attachments: AttachmentStoreLike | undefined,
  signal?: AbortSignal,
): Promise<string[]> {
  if (refs.length === 0 || !attachments) return []
  const dir = join(homedir(), '.dsh-gemini', 'tmp-images')
  await mkdir(dir, { recursive: true })
  const paths: string[] = []
  for (const ref of refs) {
    const stored = await attachments.readImage(ref, signal)
    const safeId = ref.attachmentId.replace(/[^a-zA-Z0-9._-]/g, '_')
    const filePath = join(dir, `${safeId}.${extForMediaType(stored.ref.mediaType)}`)
    await writeFile(filePath, stored.data)
    paths.push(filePath)
  }
  return paths
}

function buildDeltaPrompt(
  options: GenerateOptions,
  replay: GeminiReplayState | undefined,
  mcpServerName: string,
): { text: string; imageRefs: ImageAttachmentRef[]; chatId?: string } {
  const isAuxiliary = options.purpose !== undefined
  const messages = options.messages

  // Auxiliary one-shot calls (title generation, compaction, etc.) always run in a fresh
  // temporary chat that gets deleted right after completion so the sidebar stays clean.
  if (isAuxiliary) {
    const chunks: string[] = []
    if (options.system) chunks.push(options.system.trim())
    for (const m of messages) {
      const t = extractTextFromMessage(m)
      if (!t) continue
      if (m.role === 'system') chunks.push(t)
      else chunks.push(`[${m.role}]\n${t}`)
    }
    return { text: chunks.join('\n\n'), imageRefs: [] }
  }

  // Main conversation: send only messages added since the last synced Gemini chat state.
  const canReuse = replay !== undefined && replay.syncedCount > 0 && replay.syncedCount < messages.length
  const slice = canReuse ? messages.slice(replay.syncedCount) : messages
  const userMessages = slice.filter(m => m.role === 'user')
  const latestText = userMessages.map(extractTextFromMessage).filter(Boolean).join('\n\n').trim()
  const imageRefs = extractImageRefs(userMessages)

  const sid = options.sessionId ? String(options.sessionId) : 'default'
  const nonce = randomBytes(4).toString('hex')
  const headerLines: string[] = [`[DSH sid=${sid} turn=${nonce}]`]
  if (!canReuse) {
    headerLines.push(
      `你正在通过 DeepSeek Harness (DSH) 的本地 MCP 服务器 "${mcpServerName}" 为用户执行本地编码任务。` +
      `调用 "${mcpServerName}" 工具时请传入 _dsh_sid="${sid}"。` +
      `所有本地文件读写、搜索、终端命令及 git 操作都必须通过 "${mcpServerName}" MCP 工具执行（不要调用 Gemini 内置的 git MCP 或其他本地工具），不要凭空猜测文件内容。`,
    )
  }

  const body = latestText || (imageRefs.length > 0 ? '请查看附带的图片并按要求处理。' : '继续。')
  return {
    text: `${headerLines.join('\n')}\n\n${body}`,
    imageRefs,
    chatId: canReuse ? replay.geminiChatId : undefined,
  }
}

/**
 * Structural implementation of DSH's `LlmAdapter` contract (zero runtime @deepseek-ai imports).
 */
export class GeminiDesktopAdapter {
  private cachedModels: string[] = []
  /**
   * In-memory sync watermark per session. Protects against aborted turns where Gemini
   * already received the user message (daemon emitted `started` with a `chatId`) but DSH
   * did not commit a `replayState` onto an `assistant/message`.
   */
  private readonly sessionSyncState = new Map<string, GeminiReplayState>()

  constructor(
    private readonly daemon: DaemonClient,
    private readonly activeRegistry: ActiveSessionRegistry,
    private readonly getAttachments: () => AttachmentStoreLike | undefined,
    private readonly mcpServerName: string,
    private readonly tokenTracker?: TokenUsageTracker,
    private readonly onTurnComplete?: () => void,
    private readonly onToolsObserved?: (tools: readonly DshToolDefinition[]) => void,
  ) {}

  private resolveReplayState(
    sid: string | undefined,
    messages: readonly RequestMessage[],
  ): GeminiReplayState | undefined {
    const persisted = findLastReplayState(messages)
    if (!sid) return persisted
    const mem = this.sessionSyncState.get(sid)
    if (!mem || mem.syncedCount <= 0 || mem.syncedCount >= messages.length) {
      return persisted
    }
    if (!persisted) return mem
    if (mem.geminiChatId === persisted.geminiChatId && mem.syncedCount > persisted.syncedCount) {
      return mem
    }
    return persisted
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
      badge: { text: 'MCP', tone: 'info' as const },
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

    const isAuxiliary = options.purpose !== undefined
    const sid = options.sessionId ? String(options.sessionId) : undefined
    const replay = isAuxiliary ? undefined : this.resolveReplayState(sid, options.messages)

    // Check if we are resuming an active Gemini turn after DSH executed tool-calls for step N.
    let turn: ActiveTurnController | undefined
    let resumed = false
    if (!isAuxiliary && sid && this.activeRegistry.getTurn) {
      const existing = this.activeRegistry.getTurn(sid)
      if (existing && existing.hasAwaitingResults()) {
        const delivered = existing.deliverToolResults(options.messages)
        if (delivered > 0) {
          turn = existing
          resumed = true
        } else {
          existing.dispose(false)
          this.activeRegistry.deleteTurn?.(sid, existing)
        }
      } else if (existing) {
        existing.dispose(false)
        this.activeRegistry.deleteTurn?.(sid, existing)
      }
    }

    const leaveSession = (!isAuxiliary && sid && !resumed)
      ? this.activeRegistry.enter(sid, options.signal)
      : undefined

    if (!turn) {
      const { text, imageRefs, chatId } = buildDeltaPrompt(options, replay, this.mcpServerName)
      const images = await materializeImages(imageRefs, this.getAttachments(), options.signal)
      const model = options.model === 'default' ? undefined : options.model
      turn = new ActiveTurnController(
        sid ?? 'default',
        this.daemon,
        images,
        chatId,
        options.messages.length,
        { chatId, text, images, model },
      )
      if (!isAuxiliary && sid) {
        this.activeRegistry.registerTurn?.(sid, turn)
      }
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

    const computeDelta = (prev: string, next: string): string => {
      if (!next || next === prev) return ''
      if (!prev) return next
      if (next.startsWith(prev)) return next.slice(prev.length)
      if (next.length > prev.length) return next.slice(prev.length)
      return ''
    }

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
          // Give parallel MCP calls from Gemini a brief 35ms window to coalesce into one DSH batch.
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

        // Handle daemon SSE event
        const ev = item.ev
        if (ev.type === 'started') {
          turn.activeChatId = ev.chatId
          turn.deliveredToGemini = true
          if (!isAuxiliary && sid && ev.chatId) {
            this.sessionSyncState.set(sid, {
              geminiChatId: ev.chatId,
              syncedCount: turn.initialMessageCount,
            })
          }
          continue
        }
        if (ev.type === 'error') {
          finishedReason = 'error'
          errorMessage = ev.message
          break
        }
        if (ev.type === 'observation') {
          turn.activeChatId = ev.chatId
          if (!turn.deliveredToGemini && ev.chatId) {
            turn.deliveredToGemini = true
            if (!isAuxiliary && sid) {
              this.sessionSyncState.set(sid, {
                geminiChatId: ev.chatId,
                syncedCount: turn.initialMessageCount,
              })
            }
          }
          if (ev.card && ev.card.buttons.length > 0 && !turn.pressedCards.has(ev.card.key)) {
            turn.pressedCards.add(ev.card.key)
            const allowBtn = ev.card.buttons.find(
              b => !/cancel|deny|reject|取消|拒绝|不允许/i.test(b.title),
            ) ?? ev.card.buttons[0]
            if (allowBtn) {
              void this.daemon.pressCard(ev.chatId, ev.card.key, allowBtn.id)
            }
          }

          if (!reasoningClosed) {
            const parts: string[] = []
            if (sid && this.activeRegistry.drainToolLogs) {
              for (const line of this.activeRegistry.drainToolLogs(sid)) {
                if (line) parts.push(line)
              }
            }
            if (ev.steps.length > turn.emittedStepsCount) {
              const newSteps = ev.steps.slice(turn.emittedStepsCount).filter(Boolean)
              turn.emittedStepsCount = ev.steps.length
              if (newSteps.length > 0) parts.push(...newSteps)
            } else if (!stepReasoning && !turn.totalReasoning && parts.length === 0) {
              const initial = [ev.heading, ev.summary].filter(Boolean).join('\n')
              if (initial) parts.push(initial)
            }
            if (parts.length > 0) {
              const prefix = stepReasoning ? '\n' : ''
              const reasoningDelta = prefix + parts.join('\n')
              stepReasoning += reasoningDelta
              turn.totalReasoning += reasoningDelta
              if (reasoningBlockIndex === null) {
                reasoningBlockIndex = nextBlockIndex++
                yield { type: 'block-start', index: reasoningBlockIndex, blockType: 'reasoning' }
              }
              yield { type: 'reasoning-delta', index: reasoningBlockIndex, text: reasoningDelta }
            }
          }

          const textDelta = computeDelta(turn.emittedText, ev.markdown)
          if (textDelta) {
            turn.emittedText = ev.markdown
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
          const finalDelta = computeDelta(turn.emittedText, ev.markdown)
          if (finalDelta) {
            turn.emittedText = ev.markdown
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
        leaveSession?.()
        const chatToDelete = isAuxiliary ? turn.activeChatId : undefined
        if (!isAuxiliary && sid) {
          this.activeRegistry.deleteTurn?.(sid, turn)
        }
        const shouldAbortGemini = finishedReason === 'aborted' || !completedNormally
        turn.dispose(shouldAbortGemini)
        if (chatToDelete) {
          void this.daemon.deleteChat(chatToDelete)
        }
      }
    }

    if (finishedReason === 'tool-calls') {
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    for (const chunk of closeOpenBlocks()) yield chunk

    if (finishedReason === 'stop' && !options.signal?.aborted) {
      const usage = estimateTurnUsage({
        system: options.system,
        messages: options.messages,
        syncedCount: !isAuxiliary ? replay?.syncedCount : 0,
        reasoningText: turn.totalReasoning,
        outputText: turn.emittedText,
      })
      this.tokenTracker?.record(usage)
      this.onTurnComplete?.()
      yield { type: 'usage', usage }
    }

    if (finishedReason === 'error') {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: errorMessage ?? 'Gemini Desktop error', code: 'PROVIDER_ERROR' },
        },
      }
      return
    }

    if (finishedReason === 'aborted' || options.signal?.aborted) {
      const abortReplayState = (!isAuxiliary && turn.deliveredToGemini && turn.activeChatId)
        ? {
          response: {
            geminiChatId: turn.activeChatId,
            syncedCount: turn.initialMessageCount,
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

    const replayState = (!isAuxiliary && turn.activeChatId)
      ? {
        response: {
          geminiChatId: turn.activeChatId,
          // +1 accounts for the assistant message DSH is about to commit for this turn.
          syncedCount: options.messages.length + 1,
        } satisfies GeminiReplayState,
      }
      : undefined
    if (!isAuxiliary && sid && replayState) {
      this.sessionSyncState.set(sid, replayState.response)
    }

    yield {
      type: 'finish',
      reason: { kind: 'stop' },
      ...(replayState ? { replayState } : {}),
    }
  }
}
