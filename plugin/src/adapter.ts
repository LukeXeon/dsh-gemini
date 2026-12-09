import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type {
  AssistantMessage,
  AttachmentStoreLike,
  ContentBlock,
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
import type { ChatSummary, DaemonClient, DaemonStreamEvent, SendTurnPayload } from './daemon-client.js'
import type { McpToolContentBlock } from './mcp-bridge.js'
import { estimateTurnUsage, type TokenUsageTracker } from './tokenizer.js'

export interface McpToolResult {
  content: McpToolContentBlock[]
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

const MAX_SYNC_SESSIONS = 200
const MAX_ABORTED_SESSIONS = 200
const ABORT_GUARD_TTL_MS = 30_000
const ANCHOR_SIZES = [32, 20, 12, 8] as const
const MAX_REPLAY_TOOL_CHARS = 1_500
const MAX_REPLAY_HISTORY_CHARS = 24_000
const FAKE_COMPACTION_SUMMARY =
  'Gemini Desktop manages conversation context natively in the existing chat session; history compaction is a no-op.'

const PLACEHOLDER_SIDEBAR_TITLES = new Set([
  'gemini',
  'new chat',
  'untitled',
  'loading',
  'loading...',
  '新对话',
  '新建对话',
  '未命名',
  '加载中',
  '加载中...',
  '正在加载',
])

/**
 * Extracts a finalized Gemini-generated sidebar title, rejecting initial raw prompt
 * previews (`[DSH sid=...]`, `[GCode sid=...]`) and zero-state placeholders.
 */
export function extractCleanGeminiSidebarTitle(rawTitle: string | null | undefined): string | undefined {
  if (typeof rawTitle !== 'string') return undefined
  const compact = rawTitle.replace(/\s+/g, ' ').trim()
  if (!compact) return undefined
  if (/\[(?:DSH|GCode)\s+sid=/i.test(compact)) return undefined
  if (PLACEHOLDER_SIDEBAR_TITLES.has(compact.toLowerCase())) return undefined
  return compact
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_.-]/.test(ch))
}

function truncateAtWordBoundary(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input
  if (!isAsciiWordChar(input[maxLen - 1]) || !isAsciiWordChar(input[maxLen])) {
    return input.slice(0, maxLen).trim()
  }
  let wordStart = maxLen - 1
  while (wordStart > 0 && isAsciiWordChar(input[wordStart - 1])) {
    wordStart--
  }
  let wordEnd = maxLen
  while (wordEnd < input.length && isAsciiWordChar(input[wordEnd])) {
    wordEnd++
  }
  if (wordEnd <= maxLen + 6) {
    return input.slice(0, wordEnd).trim()
  }
  if (wordStart > 0) {
    return input.slice(0, wordStart).trim()
  }
  return input.slice(0, maxLen).trim()
}

/**
 * Local deterministic title fallback used only when a first turn is aborted before
 * Gemini.app renames its sidebar chat or when running offline without a live sidebar.
 */
export function deriveFallbackSessionTitle(messages: readonly RequestMessage[]): string {
  let candidate = ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const raw = extractTextFromMessage(m).trim()
    if (!raw) continue

    const jsonIdx = raw.indexOf('[{')
    if (jsonIdx >= 0) {
      try {
        const arr = JSON.parse(raw.slice(jsonIdx)) as Array<{ text?: unknown }>
        if (Array.isArray(arr)) {
          for (let j = arr.length - 1; j >= 0; j--) {
            const t = arr[j]?.text
            if (typeof t === 'string' && t.trim().length > 0) {
              candidate = t.trim()
              break
            }
          }
        }
      } catch {
        // Fall back to raw message text below.
      }
    }
    if (!candidate) {
      candidate = raw
    }
    if (candidate) break
  }

  const cleaned = candidate
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/^\[(?:DSH|GCode)\s+sid=[^\]]*\]\s*/gim, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(?<![0-9A-Za-z])([0-9a-fA-F]{7})[0-9a-fA-F]{5,33}(?![0-9A-Za-z])/g, '$1')
    .replace(/(?:\/[\w.-]+){2,}\/([\w.-]+)/g, '$1')
    .replace(/^[#>*\-\d.\s]+/gm, ' ')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0) ?? ''

  const clause = (cleaned.split(/[。！？!?；;\n]/)[0] ?? cleaned)
    .replace(/[\s"'“”‘’【】[\]()（）]+/g, ' ')
    .trim()

  if (!clause) return 'New Session'

  const hasCjk = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(clause)
  if (hasCjk) {
    const compact = clause.replace(/\s+/g, ' ').trim()
    return truncateAtWordBoundary(compact, 24) || 'New Session'
  }

  const words = clause.split(/\s+/).filter(Boolean).slice(0, 7).join(' ')
  return truncateAtWordBoundary(words, 48) || 'New Session'
}

let nextClientTurnSeq = (Date.now() % 1_000_000_000) * 1000
function allocateClientTurnId(): number {
  nextClientTurnSeq += 1
  return nextClientTurnSeq
}

/**
 * Maps Gemini daemon / UI failure strings onto canonical DSH `BuiltinLlmFailureCode`s
 * so DSH's native `QuotaNoticeHost` (`QUOTA`), auto-compaction (`CONTEXT_WINDOW_EXCEEDED`),
 * and retry/auth flows trigger automatically.
 */
export function classifyGeminiFailureCode(message: string | undefined): string {
  if (!message) return 'PROVIDER_ERROR'
  if (/额度已用完|额度不足|配额已用|quota.*exhausted|usage limit|reached your.*limit|out of quota/i.test(message)) {
    return 'QUOTA'
  }
  if (/需要登录|退出登录|重新登录|未登录|needs?_?login|sign[- ]?in required/i.test(message)) {
    return 'AUTH'
  }
  if (/rate[- ]?limit|too many requests|请求过于频繁/i.test(message)) {
    return 'RATE_LIMIT'
  }
  if (/context[\s_-]*(?:length|window)|内容过长|超出.*上下文|token limit exceeded/i.test(message)) {
    return 'CONTEXT_WINDOW_EXCEEDED'
  }
  if (/超时|timed? out/i.test(message)) {
    return 'TIMEOUT'
  }
  return 'PROVIDER_ERROR'
}

const CARD_DENY_RE = /cancel|deny|reject|decline|dismiss|block|stop|\bno\b|取消|拒绝|不允许|阻止|放弃/i
const CARD_ALWAYS_ALLOW_RE = /always|forever|remember|all\s+future|don'?t\s+ask|never\s+ask|permanently|auto[- ]?approve|始终|永久|总是|全部允许|不再询问|一律允许/i
const CARD_ONE_TIME_ALLOW_RE = /allow\s*(?:once|this|now)?|run\s*(?:once|this|now)?|approve|confirm|continue|accept|proceed|\bok\b|\byes\b|允许(?:一次|本次)?|仅此次允许|运行|确认|同意|继续|确定/i

/**
 * Selects a safe one-time allow button from a Gemini confirmation card.
 *
 * Never selects deny/cancel buttons or scope-escalating buttons ("Always allow" / "始终允许"),
 * and never blindly falls back to `buttons[0]`. When no explicit one-time allow button matches,
 * returns `undefined` so the card stays surfaced in the control panel for manual confirmation.
 */
export function pickSafeAllowCardButton(
  buttons: ReadonlyArray<{ id: string; title: string }>,
): { id: string; title: string } | undefined {
  const candidates = buttons.filter((b) => {
    const label = `${b.title} ${b.id}`.trim()
    if (!label) return false
    if (CARD_DENY_RE.test(label)) return false
    if (CARD_ALWAYS_ALLOW_RE.test(label)) return false
    return CARD_ONE_TIME_ALLOW_RE.test(label)
  })
  if (candidates.length === 0) return undefined
  const explicitOnce = candidates.find(b =>
    /once|this\s+time|一次|本次|此次/i.test(`${b.title} ${b.id}`),
  )
  return explicitOnce ?? candidates[0]
}

/**
 * Converts DSH tool result blocks (text, image attachments, file references) into
 * MCP 2025-03-26 `content` blocks, reading normalized raster bytes from `AttachmentStoreLike`
 * so image-returning tools (`read_image`, `document_render`, `im_read_image`, etc.) reach
 * Gemini's multimodal vision input intact.
 */
export async function convertToolContentToMcpBlocks(
  content: string | readonly {
    type: string
    text?: string
    attachment?: ImageAttachmentRef | { name?: string }
    offloaded?: true
    [key: string]: unknown
  }[],
  attachments?: AttachmentStoreLike,
  signal?: AbortSignal,
): Promise<McpToolContentBlock[]> {
  if (typeof content === 'string') {
    const trimmed = content.trim()
    return [{ type: 'text', text: trimmed ? content : '(empty output)' }]
  }
  if (!Array.isArray(content)) {
    return [{ type: 'text', text: '(empty output)' }]
  }

  const out: McpToolContentBlock[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text.length > 0) {
        out.push({ type: 'text', text: block.text })
      }
      continue
    }
    if (block.type === 'image' && block.attachment && 'attachmentId' in block.attachment) {
      const ref = block.attachment
      if (!block.offloaded && attachments) {
        try {
          const stored = await attachments.readImage(ref, signal)
          out.push({
            type: 'image',
            data: Buffer.from(stored.data).toString('base64'),
            mimeType: stored.ref.mediaType,
          })
          continue
        } catch {
          // Fall through to descriptive text fallback if attachment bytes cannot be read.
        }
      }
      const label = ref.name ?? ref.attachmentId
      out.push({
        type: 'text',
        text: `[图片附件: ${label} (${ref.mediaType}, ${ref.width}x${ref.height})]`,
      })
      continue
    }
    if (block.type === 'file') {
      const name = (block.attachment && 'name' in block.attachment && typeof block.attachment.name === 'string')
        ? block.attachment.name
        : 'file'
      out.push({ type: 'text', text: `[附带文件] ${name}` })
    }
  }

  if (out.length === 0) {
    return [{ type: 'text', text: '(empty output)' }]
  }
  return out
}

/**
 * Per-session FIFO mutex.
 *
 * Serializes turns ONLY within the exact same `sessionId` (so a single conversation cannot race
 * its own `replayState`), while allowing different DSH sessions (Session A, Session B, subagents) to dispatch concurrently to the Rust daemon's
 * Time-Sliced Round-Robin AX Scheduler.
 */
class SessionTurnQueue {
  private readonly queues = new Map<string, {
    locked: boolean
    waiters: Array<{ grant: (release: () => void) => void; cancel: () => void }>
  }>()

  async acquire(key: string, signal?: AbortSignal): Promise<(() => void) | 'aborted'> {
    if (signal?.aborted) return 'aborted'
    let q = this.queues.get(key)
    if (!q) {
      q = { locked: false, waiters: [] }
      this.queues.set(key, q)
    }
    if (!q.locked) {
      q.locked = true
      return this.makeRelease(key, q)
    }
    const bucket = q
    return await new Promise<(() => void) | 'aborted'>((resolve) => {
      const entry = {
        grant: (release: () => void) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(release)
        },
        cancel: () => {
          resolve('aborted')
        },
      }
      const onAbort = () => {
        const idx = bucket.waiters.indexOf(entry)
        if (idx !== -1) bucket.waiters.splice(idx, 1)
        if (!bucket.locked && bucket.waiters.length === 0) {
          this.queues.delete(key)
        }
        entry.cancel()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      bucket.waiters.push(entry)
    })
  }

  private makeRelease(
    key: string,
    bucket: { locked: boolean; waiters: Array<{ grant: (release: () => void) => void; cancel: () => void }> },
  ): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = bucket.waiters.shift()
      if (next) {
        next.grant(this.makeRelease(key, bucket))
      } else {
        bucket.locked = false
        this.queues.delete(key)
      }
    }
  }
}

/**
 * Computes incremental Markdown text delta across AX tree observations.
 *
 * Handles:
 * 1. Normal prefix growth (`next.startsWith(prev)`).
 * 2. Mid-stream AX reflows (e.g. fenced code blocks converting into `code-widget` buttons
 *    where earlier fence markers shrink/normalize while new lines stream at the tail).
 * 3. Post-tool bubble replacement (`allowReplacement`), where Gemini replaces pre-tool
 *    transitional prose with a fresh final answer.
 */
export function computeMarkdownDelta(
  prev: string,
  next: string,
  allowReplacement = false,
): { delta: string; nextBaseline: string } {
  if (!next) return { delta: '', nextBaseline: prev }
  if (next === prev) return { delta: '', nextBaseline: next }
  if (!prev) return { delta: next, nextBaseline: next }
  if (next.startsWith(prev)) {
    return { delta: next.slice(prev.length), nextBaseline: next }
  }

  // Suffix-anchor alignment: locate the tail of `prev` inside `next` so earlier AX fence/whitespace
  // normalization neither drops nor duplicates newly appended characters.
  for (const size of ANCHOR_SIZES) {
    if (prev.length < size) continue
    const anchor = prev.slice(prev.length - size)
    const idx = next.lastIndexOf(anchor)
    if (idx !== -1) {
      return {
        delta: next.slice(idx + anchor.length),
        nextBaseline: next,
      }
    }
  }

  if (allowReplacement) {
    return {
      delta: `\n\n${next}`,
      nextBaseline: next,
    }
  }

  // Surrogate-safe longest common prefix fallback.
  const limit = Math.min(prev.length, next.length)
  let lcp = 0
  while (lcp < limit && prev.charCodeAt(lcp) === next.charCodeAt(lcp)) {
    lcp++
  }
  if (lcp > 0) {
    const prevCode = prev.charCodeAt(lcp - 1)
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      lcp--
    }
  }

  if (next.length > prev.length && lcp > 0) {
    return {
      delta: next.slice(Math.max(lcp, prev.length)),
      nextBaseline: next,
    }
  }

  // `next` shrank due to AX normalization with no new tail yet; realign baseline for future frames.
  if (lcp >= Math.floor(limit * 0.5)) {
    return { delta: '', nextBaseline: next }
  }
  return { delta: '', nextBaseline: prev }
}

function isMissingChatError(message: string | undefined): boolean {
  if (!message) return false
  return /无法在 Gemini 中打开对话|侧栏里找不到这个对话/.test(message)
}

/**
 * Keeps a single Gemini daemon SSE stream alive across multiple DSH `step`s within one DSH turn.
 */
class ActiveTurnController {
  private readonly queue: TurnQueueItem[] = []
  private waiter: (() => void) | null = null
  private readonly sseAbort = new AbortController()
  private disposed = false
  private settlePromise: Promise<void> | null = null
  private unpark: (() => void) | undefined
  private leaveSession: (() => void) | undefined

  readonly awaitingResults = new Map<string, PendingToolCall>()
  readonly pressedCards = new Set<string>()
  activeChatId: string | undefined
  deliveredToGemini = false
  emittedStepsCount = 0
  emittedText = ''
  totalReasoning = ''

  constructor(
    readonly turnId: number,
    readonly sessionId: string,
    private readonly daemon: DaemonClient,
    private readonly images: string[],
    initialChatId: string | undefined,
    public syncedCount: number,
    payload: SendTurnPayload,
    private releaseWindowLock?: () => void,
    private readonly onDelivered?: (chatId: string | undefined, syncedCount: number) => void,
    private readonly onChatTitle?: (rawTitle: string | null | undefined) => void,
  ) {
    this.activeChatId = initialChatId
    void this.pumpSse(payload)
  }

  detachWindowLock(): (() => void) | undefined {
    const fn = this.releaseWindowLock
    this.releaseWindowLock = undefined
    return fn
  }

  attachSessionLeave(fn: (() => void) | undefined): void {
    this.leaveSession = fn
  }

  detachSessionLeave(): (() => void) | undefined {
    const fn = this.leaveSession
    this.leaveSession = undefined
    return fn
  }

  private push(item: TurnQueueItem): void {
    this.queue.push(item)
    const w = this.waiter
    this.waiter = null
    w?.()
  }

  private async pumpSse(payload: SendTurnPayload): Promise<void> {
    try {
      for await (const ev of this.daemon.sendTurnStream(payload, this.sseAbort.signal)) {
        if (this.disposed) return
        if (ev.type === 'submitted') {
          this.deliveredToGemini = true
          if (ev.chatId) {
            this.activeChatId = ev.chatId
          }
          this.onDelivered?.(this.activeChatId, this.syncedCount)
        } else if (ev.type === 'started' || ev.type === 'observation' || ev.type === 'done') {
          if (ev.chatId) {
            this.activeChatId = ev.chatId
          }
          if (ev.type === 'started' || ev.type === 'observation') {
            this.deliveredToGemini = true
            this.onDelivered?.(this.activeChatId, this.syncedCount)
          }
          if ((ev.type === 'observation' || ev.type === 'done') && ev.chatTitle) {
            this.onChatTitle?.(ev.chatTitle)
          }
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
   * Called after a step yields `finish: tool-calls`. DSH runs the tools and then calls
   * `stream()` again, unless the turn is cancelled meanwhile (user Stop, `interrupt_agent`,
   * parent cancellation): then no next step arrives, so `onAbort` must stop the Gemini task.
   */
  parkUntilNextStep(signal: AbortSignal | undefined, onAbort: () => void): void {
    this.unpark?.()
    if (!signal || this.disposed) return
    if (signal.aborted) {
      onAbort()
      return
    }
    const listener = (): void => {
      this.unpark = undefined
      if (!this.disposed) onAbort()
    }
    signal.addEventListener('abort', listener, { once: true })
    this.unpark = () => {
      this.unpark = undefined
      signal.removeEventListener('abort', listener)
    }
  }

  resumeStep(): void {
    this.unpark?.()
  }

  /**
   * Matches `role: 'tool'` messages from DSH's next step against `awaitingResults`
   * and resolves the corresponding pending MCP HTTP responses (including base64 image blocks).
   * Input that DSH spliced into this step while the tools ran is appended to the last result
   * (see `appendNewInput`), because Gemini receives nothing else inside its running task.
   */
  async deliverToolResults(
    messages: readonly RequestMessage[],
    attachments?: AttachmentStoreLike,
    signal?: AbortSignal,
  ): Promise<number> {
    if (this.awaitingResults.size === 0) return 0
    const resolved: Array<{ pending: PendingToolCall; result: McpToolResult }> = []
    for (let i = messages.length - 1; i >= 0 && this.awaitingResults.size > 0; i--) {
      const m = messages[i]
      if (!m || m.role !== 'tool') continue
      const sourceObj = (m.source && typeof m.source === 'object') ? m.source as Record<string, unknown> : undefined
      const callId = m.toolCallId ?? (typeof sourceObj?.callId === 'string' ? sourceObj.callId : undefined)
      if (!callId) continue
      const pending = this.awaitingResults.get(callId)
      if (!pending) continue
      this.awaitingResults.delete(callId)
      const content = await convertToolContentToMcpBlocks(
        m.content as Parameters<typeof convertToolContentToMcpBlocks>[0],
        attachments,
        signal,
      )
      resolved.unshift({ pending, result: { content, isError: Boolean(m.isError) } })
    }
    const delivered = resolved.length
    if (delivered > 0) {
      await appendNewInput(resolved[delivered - 1]!.result, messages, attachments, signal)
      for (const { pending, result } of resolved) {
        pending.resolve(result)
      }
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

  private teardownLocalState(): void {
    if (this.disposed) return
    this.disposed = true
    this.unpark?.()
    const leave = this.leaveSession
    this.leaveSession = undefined
    leave?.()
    this.sseAbort.abort()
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

  /**
   * Disposes the turn and, when `abortGemini` is true, awaits daemon turn-stop settlement
   * (including active-pane Stop + first-message sidebar `chatId` harvest) BEFORE releasing
   * the per-session mutex so a follow-up turn never races an unsettled first message.
   */
  async disposeAndSettle(abortGemini: boolean, releaseWindow = true): Promise<void> {
    this.teardownLocalState()
    if (!abortGemini) {
      if (this.settlePromise) {
        await this.settlePromise
      }
      if (releaseWindow) {
        const rel = this.releaseWindowLock
        this.releaseWindowLock = undefined
        rel?.()
      }
      return
    }

    if (!this.settlePromise) {
      this.settlePromise = (async () => {
        const outcome = await this.daemon.stopTurn(this.turnId)
        if (outcome && typeof outcome.submitted === 'boolean') {
          if (outcome.submitted) {
            this.deliveredToGemini = true
            if (outcome.chatId) {
              this.activeChatId = outcome.chatId
            }
            this.onDelivered?.(this.activeChatId, this.syncedCount)
          }
        } else if (this.activeChatId) {
          await this.daemon.stopChat(this.activeChatId)
        }
      })().catch(() => undefined)
    }

    try {
      await this.settlePromise
    } finally {
      if (releaseWindow) {
        const rel = this.releaseWindowLock
        this.releaseWindowLock = undefined
        rel?.()
      }
    }
  }

  dispose(abortGemini: boolean, releaseWindow = true): void {
    if (abortGemini) {
      void this.disposeAndSettle(true, releaseWindow)
      return
    }
    this.teardownLocalState()
    if (releaseWindow) {
      const rel = this.releaseWindowLock
      this.releaseWindowLock = undefined
      rel?.()
    }
  }
}

export interface ActiveSessionRegistry {
  enter?(sessionId: string, signal?: AbortSignal): () => void
  registerTurn?(sessionId: string, controller: ActiveTurnController): void
  getTurn?(sessionId: string): ActiveTurnController | undefined
  deleteTurn?(sessionId: string, controller: ActiveTurnController): void
  markAborted?(sessionId: string): void
  wasRecentlyAborted?(sessionId: string): boolean
}

/**
 * Coordinates live Gemini turns between `GeminiDesktopAdapter` and `McpBridgeServer`
 * so MCP tool calls are yielded natively to DSH's multi-step `agent-loop`.
 */
export class TurnBridgeRegistry implements ActiveSessionRegistry {
  private readonly turns = new Map<string, ActiveTurnController>()
  private readonly abortedAt = new Map<string, number>()

  registerTurn(sessionId: string, controller: ActiveTurnController): void {
    this.abortedAt.delete(sessionId)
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

  markAborted(sessionId: string): void {
    if (this.abortedAt.has(sessionId)) {
      this.abortedAt.delete(sessionId)
    } else if (this.abortedAt.size >= MAX_ABORTED_SESSIONS) {
      const oldest = this.abortedAt.keys().next().value
      if (oldest !== undefined) this.abortedAt.delete(oldest)
    }
    this.abortedAt.set(sessionId, Date.now())
  }

  wasRecentlyAborted(sessionId: string): boolean {
    const ts = this.abortedAt.get(sessionId)
    if (ts === undefined) return false
    if (Date.now() - ts > ABORT_GUARD_TTL_MS) {
      this.abortedAt.delete(sessionId)
      return false
    }
    return true
  }

  /**
   * Immediately aborts any in-flight turn for `sessionId` (used by `workspace/session-stop`
   * and `workspace/session-archived`) and returns its `activeChatId` if one was open.
   */
  abortTurn(sessionId: string): string | undefined {
    this.markAborted(sessionId)
    const active = this.turns.get(sessionId)
    if (!active) return undefined
    const chatId = active.activeChatId
    this.turns.delete(sessionId)
    void active.disposeAndSettle(true, true)
    return chatId
  }

  /**
   * Called by `McpBridgeServer` on `tools/call`. Returns a Promise if an active DSH turn
   * owns this session (so DSH will execute the tool natively), or `undefined` if no turn is active.
   *
   * When `sid` is explicitly provided, it must match `this.turns.get(sid)` so late tool calls
   * from an ended session can never leak into a different active session.
   */
  dispatchMcpToolCall(
    sid: string | undefined,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpToolResult> | undefined {
    if (sid) {
      const exact = this.turns.get(sid)
      return exact ? exact.enqueueToolCall(toolName, args) : undefined
    }
    if (this.turns.size === 1) {
      return this.turns.values().next().value?.enqueueToolCall(toolName, args)
    }
    return undefined
  }

  disposeAll(): void {
    for (const turn of this.turns.values()) {
      turn.dispose(false)
    }
    this.turns.clear()
    this.abortedAt.clear()
  }
}

export interface GeminiReplayState {
  geminiChatId: string
  syncedCount: number
  sessionId?: string
}

export function isGeminiReplayState(v: unknown): v is GeminiReplayState {
  if (!v || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return typeof r.geminiChatId === 'string' && typeof r.syncedCount === 'number'
}

function isCompactionCheckpointMessage(msg: RequestMessage): boolean {
  if (msg.role !== 'user') return false
  const text = extractTextFromMessage(msg)
  return text.includes('<compacted-summary>') && text.includes('</compacted-summary>')
}

function getMessageSourceKind(msg: RequestMessage): string | undefined {
  if (!msg.source || typeof msg.source !== 'object') return undefined
  const kind = (msg.source as Record<string, unknown>).kind
  return typeof kind === 'string' ? kind : undefined
}

function getHumanRpcId(msg: RequestMessage): string | undefined {
  if (!msg.source || typeof msg.source !== 'object') return undefined
  const rpcId = (msg.source as Record<string, unknown>).rpcId
  return typeof rpcId === 'string' && rpcId.length > 0 ? rpcId : undefined
}

function isSystemReminderUserMessage(msg: RequestMessage): boolean {
  if (msg.role !== 'user' || isCompactionCheckpointMessage(msg)) return false
  const kind = getMessageSourceKind(msg)
  if (kind !== undefined && kind !== 'user' && kind !== 'retry') {
    return true
  }
  const trimmed = extractTextFromMessage(msg)
  return trimmed.startsWith('<system-reminder>') && trimmed.endsWith('</system-reminder>')
}

function isEphemeralTimeReminder(msg: RequestMessage): boolean {
  if (!isSystemReminderUserMessage(msg)) return false
  if (getMessageSourceKind(msg) === 'time-context') return true
  const trimmed = extractTextFromMessage(msg)
  return /^<system-reminder>\s*Time sampled while preparing turn \d+, step \d+:/i.test(trimmed)
}

function isHumanUserPrompt(msg: RequestMessage): boolean {
  return msg.role === 'user' && !isCompactionCheckpointMessage(msg) && !isSystemReminderUserMessage(msg)
}

/**
 * Determines where the current turn's trailing user messages start when building a fresh
 * Gemini chat prompt (`canReuse === false`).
 *
 * Respects:
 * 1. `deliveredCount`: watermark of messages already delivered to Gemini in earlier (possibly aborted) turns.
 * 2. Structural DSH turn boundaries: `<system-reminder>` blocks always trail a turn's human prompt, so a
 *    `<system-reminder>` preceding the current human prompt (or a distinct `rpcId` after prior turns) marks
 *    an earlier aborted turn that produced no `assistant/message`.
 */
function findCurrentTurnSplitIndex(
  messages: readonly RequestMessage[],
  deliveredCount: number,
): number {
  const clampedDelivered = (deliveredCount > 0 && deliveredCount < messages.length) ? deliveredCount : 0
  const hasAssistantOrToolOrCompact = messages.some(
    m => m.role === 'assistant' || m.role === 'tool' || isCompactionCheckpointMessage(m),
  )

  let tailStart = messages.length
  let seenHumanPrompt = false
  let currentHumanRpcId: string | undefined

  while (tailStart > 0) {
    const prev = messages[tailStart - 1]
    if (!prev || prev.role !== 'user' || isCompactionCheckpointMessage(prev)) {
      break
    }
    if (isSystemReminderUserMessage(prev)) {
      if (seenHumanPrompt) {
        break
      }
      tailStart--
      continue
    }
    const rpcId = getHumanRpcId(prev)
    if (
      seenHumanPrompt
      && (hasAssistantOrToolOrCompact || clampedDelivered > 0)
      && currentHumanRpcId !== undefined
      && rpcId !== undefined
      && rpcId !== currentHumanRpcId
    ) {
      break
    }
    seenHumanPrompt = true
    if (rpcId !== undefined && currentHumanRpcId === undefined) {
      currentHumanRpcId = rpcId
    }
    tailStart--
  }

  const hasPriorTurnMessages = tailStart > 0 && messages.slice(0, tailStart).some(
    m => m.role === 'user' || m.role === 'assistant' || m.role === 'tool',
  )
  const structuralSplit = (hasAssistantOrToolOrCompact || hasPriorTurnMessages) ? tailStart : 0
  return Math.max(structuralSplit, clampedDelivered)
}

/**
 * Extract the latest replayState recorded by this adapter in the message history.
 * Ignores replay envelopes inherited from a different `sessionId` (e.g. `subagent_fork`)
 * so a forked child conversation never hijacks its parent's Gemini sidebar chat.
 */
function findLastReplayState(
  messages: readonly RequestMessage[],
  sid?: string,
): GeminiReplayState | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'assistant') continue
    const assistant = m as AssistantMessage
    const replay = assistant.source?.replayState?.response
    if (isGeminiReplayState(replay)) {
      if (sid && replay.sessionId && replay.sessionId !== sid) {
        return undefined
      }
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

function isAmbientRuntimeReminder(msg: RequestMessage): boolean {
  const kind = getMessageSourceKind(msg)
  if (kind === 'runtime-context') return true
  if (kind !== undefined) return false
  const trimmed = extractTextFromMessage(msg)
  return trimmed.startsWith('<system-reminder>') && trimmed.endsWith('</system-reminder>')
}

/**
 * Appends the `user` messages that follow the last assistant message (agent messages,
 * subagent completion notices, user steering, and runtime notices that DSH spliced into this
 * step while the previous step's tools ran) to `result` inside a `<dsh-new-input>` block.
 * Ephemeral time reminders and compaction checkpoints are skipped, and ambient
 * `<system-reminder>` runtime-context snapshots are forwarded separately without labelling them
 * as user prompts.
 */
async function appendNewInput(
  result: McpToolResult,
  messages: readonly RequestMessage[],
  attachments?: AttachmentStoreLike,
  signal?: AbortSignal,
): Promise<void> {
  let start = messages.length
  while (start > 0 && messages[start - 1]?.role !== 'assistant') start--
  if (start === 0) return
  const texts: string[] = []
  const runtimeReminders: string[] = []
  const images: McpToolContentBlock[] = []
  for (const m of messages.slice(start)) {
    if (m.role !== 'user' || isCompactionCheckpointMessage(m) || isEphemeralTimeReminder(m)) continue
    if (isAmbientRuntimeReminder(m)) {
      const reminderText = extractTextFromMessage(m)
      if (reminderText) runtimeReminders.push(reminderText)
      continue
    }
    const blocks = await convertToolContentToMcpBlocks(
      m.content as Parameters<typeof convertToolContentToMcpBlocks>[0],
      attachments,
      signal,
    )
    const parts: string[] = []
    for (const b of blocks) {
      if (b.type === 'image') images.push(b)
      else if (b.text !== '(empty output)') parts.push(b.text)
    }
    if (parts.length > 0) texts.push(parts.join('\n'))
  }
  if (runtimeReminders.length > 0) {
    result.content.push({
      type: 'text',
      text: `<dsh-runtime-context>\n${runtimeReminders.join('\n\n')}\n</dsh-runtime-context>`,
    })
  }
  if (texts.length > 0 || images.length > 0) {
    const body = texts.length > 0 ? texts.join('\n\n') : '(见附带的图片)'
    result.content.push(
      { type: 'text', text: `<dsh-new-input>\n以下是执行工具期间新收到的输入（用户补充消息或子代理/后台任务通知）：\n${body}\n</dsh-new-input>` },
      ...images,
    )
  }
}

function summarizeHistoryMessage(msg: RequestMessage): string | undefined {
  if (msg.role === 'system' || msg.role === 'developer') return undefined
  if (msg.role === 'user') {
    const text = extractTextFromMessage(msg)
    return text ? `[user]\n${text}` : undefined
  }
  if (msg.role === 'assistant') {
    const parts: string[] = []
    if (typeof msg.content === 'string') {
      if (msg.content.trim()) parts.push(msg.content.trim())
    } else if (Array.isArray(msg.content)) {
      for (const b of msg.content as ContentBlock[]) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'text' && b.text.trim()) {
          parts.push(b.text.trim())
        } else if (b.type === 'tool-call') {
          const argPreview = b.arguments.length > 160 ? `${b.arguments.slice(0, 160)}…` : b.arguments
          parts.push(`[tool-call ${b.name}] ${argPreview}`)
        }
      }
    }
    return parts.length > 0 ? `[assistant]\n${parts.join('\n')}` : undefined
  }
  if (msg.role === 'tool') {
    const raw = extractTextFromMessage(msg)
    if (!raw) return undefined
    const clipped = raw.length > MAX_REPLAY_TOOL_CHARS
      ? `${raw.slice(0, MAX_REPLAY_TOOL_CHARS)}\n...[truncated]`
      : raw
    return `[tool${msg.isError ? ' error' : ''}]\n${clipped}`
  }
  return undefined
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
  const baseDir = process.env.DSH_GEMINI_TMP_DIR?.trim() || join(tmpdir(), 'dsh-gemini-images')
  await mkdir(baseDir, { recursive: true })
  const nonce = randomUUID()
  const paths: string[] = []
  for (const ref of refs) {
    const stored = await attachments.readImage(ref, signal)
    const safeId = ref.attachmentId.replace(/[^a-zA-Z0-9._-]/g, '_')
    const filePath = join(baseDir, `${nonce}_${safeId}.${extForMediaType(stored.ref.mediaType)}`)
    await writeFile(filePath, stored.data)
    paths.push(filePath)
  }
  return paths
}

function buildDeltaPrompt(
  options: GenerateOptions,
  replay: GeminiReplayState | undefined,
  mcpServerName: string,
  deliveredCount = 0,
): { text: string; imageRefs: ImageAttachmentRef[]; chatId?: string } {
  const messages = options.messages

  // Main conversation: send only messages added since the last synced Gemini chat state.
  // After a no-op compaction, DSH shrinks `messages` with a `<compacted-summary>` checkpoint
  // (`syncedCount >= messages.length`); keep reusing the same Gemini chat and send only the
  // current turn's new user messages.
  const hasCompaction = messages.some(isCompactionCheckpointMessage)
  const hasDeltaSlice = replay !== undefined && replay.syncedCount > 0 && replay.syncedCount < messages.length
  const canReuse = replay !== undefined && (hasDeltaSlice || hasCompaction)

  let latestText = ''
  let imageRefs: ImageAttachmentRef[] = []
  let historyPrefix = ''

  if (canReuse) {
    const sliceStart = hasDeltaSlice
      ? ((deliveredCount > replay.syncedCount && deliveredCount < messages.length) ? deliveredCount : replay.syncedCount)
      : findCurrentTurnSplitIndex(messages, 0)
    const slice = messages.slice(sliceStart)
    const userMessages = slice.filter(m => m.role === 'user' && !isCompactionCheckpointMessage(m))
    latestText = userMessages.map(extractTextFromMessage).filter(Boolean).join('\n\n').trim()
    imageRefs = extractImageRefs(userMessages)
  } else {
    const splitIdx = findCurrentTurnSplitIndex(messages, deliveredCount)
    if (splitIdx <= 0) {
      const userMessages = messages.filter(m => m.role === 'user')
      latestText = userMessages.map(extractTextFromMessage).filter(Boolean).join('\n\n').trim()
      imageRefs = extractImageRefs(userMessages)
    } else {
      const priorSlice = messages.slice(0, splitIdx)
      const tailUsers = messages.slice(splitIdx).filter(m => m.role === 'user')
      latestText = tailUsers.map(extractTextFromMessage).filter(Boolean).join('\n\n').trim()
      imageRefs = extractImageRefs(tailUsers)

      const tailHasTimeReminder = tailUsers.some(isEphemeralTimeReminder)
      const tailHasRuntimeContext = tailUsers.some(m => getMessageSourceKind(m) === 'runtime-context')

      // Assemble prior context keeping the newest entries within MAX_REPLAY_HISTORY_CHARS,
      // while preserving first-turn workspace `<system-reminder>` blocks (`AGENTS.md`, `cwd`,
      // `available_skills`) and explicitly marking earlier human prompts that were interrupted
      // before receiving an assistant response.
      const renderedPrior: Array<{ pinned: boolean; text: string }> = []
      for (let idx = 0; idx < priorSlice.length; idx++) {
        const m = priorSlice[idx]
        if (!m || m.role === 'system' || m.role === 'developer') continue
        if (isCompactionCheckpointMessage(m)) continue
        if (isEphemeralTimeReminder(m) && tailHasTimeReminder) continue
        if (getMessageSourceKind(m) === 'runtime-context' && tailHasRuntimeContext) continue

        if (isSystemReminderUserMessage(m)) {
          const rawReminder = extractTextFromMessage(m)
          if (rawReminder) {
            renderedPrior.push({ pinned: !isEphemeralTimeReminder(m), text: rawReminder })
          }
          continue
        }
        if (isHumanUserPrompt(m)) {
          const promptText = extractTextFromMessage(m)
          if (!promptText) continue
          let answered = false
          for (let j = idx + 1; j < priorSlice.length; j++) {
            const nextMsg = priorSlice[j]
            if (!nextMsg) continue
            if (isHumanUserPrompt(nextMsg)) break
            if (nextMsg.role === 'tool') {
              answered = true
              break
            }
            if (nextMsg.role === 'assistant' && summarizeHistoryMessage(nextMsg) !== undefined) {
              answered = true
              break
            }
          }
          renderedPrior.push({
            pinned: false,
            text: answered
              ? `[user]\n${promptText}`
              : `[user (该条消息已被用户中断，无需继续执行)]\n${promptText}`,
          })
          continue
        }
        const summary = summarizeHistoryMessage(m)
        if (summary) {
          renderedPrior.push({ pinned: false, text: summary })
        }
      }

      if (renderedPrior.length > 0) {
        const pinnedItems = renderedPrior.filter(x => x.pinned).map(x => x.text)
        const others = renderedPrior.filter(x => !x.pinned).map(x => x.text)
        const selectedTail: string[] = []
        let budget = Math.max(4_000, MAX_REPLAY_HISTORY_CHARS - pinnedItems.join('\n\n').length)
        for (let i = others.length - 1; i >= 0; i--) {
          const entry = others[i]!
          if (entry.length > budget && selectedTail.length > 0) break
          selectedTail.unshift(entry.length > budget ? entry.slice(entry.length - budget) : entry)
          budget -= entry.length + 2
          if (budget <= 0) break
        }
        const combined = [...pinnedItems, ...selectedTail].join('\n\n').trim()
        if (combined) {
          historyPrefix = `<conversation-history>\n${combined}\n</conversation-history>\n\n`
        }
      }
    }
  }

  const sid = options.sessionId ? String(options.sessionId) : 'default'
  const nonce = randomBytes(4).toString('hex')
  const headerLines: string[] = [`[DSH sid=${sid} turn=${nonce}]`]
  if (!canReuse) {
    headerLines.push(
      `你正在通过 DeepSeek Harness (DSH) 的本地 MCP 服务器 "${mcpServerName}" 为用户执行本地编码任务。` +
      `调用 "${mcpServerName}" 工具时请传入 _dsh_sid="${sid}"。` +
      `所有本地文件读写、搜索、终端命令及 git 操作都必须通过 "${mcpServerName}" MCP 工具执行（不要调用 Gemini 内置的 git MCP 或其他本地工具），不要凭空猜测文件内容。`,
    )
  } else {
    headerLines.push(`(调用 "${mcpServerName}" MCP 工具时请继续传入 _dsh_sid="${sid}")`)
  }

  const promptBody = latestText || (imageRefs.length > 0 ? '请查看附带的图片并按要求处理。' : '继续。')
  return {
    text: `${headerLines.join('\n')}\n\n${historyPrefix}${promptBody}`,
    imageRefs,
    chatId: canReuse ? replay.geminiChatId : undefined,
  }
}

export interface AdapterExtraOptions {
  syncStatePath?: string
  /** Notified when Gemini.app's sidebar produces or updates a session's native title. */
  onSessionTitle?: (sid: string, title: string, model: string | undefined) => void
  /** Internal timing overrides for deterministic unit tests. */
  titleTurnStartGraceMs?: number
  titleMaxWaitMs?: number
  titlePostTurnPollIntervalMs?: number
  titlePostTurnMaxPolls?: number
}

interface PersistedSyncStore {
  version: 1
  sync: Record<string, GeminiReplayState>
  delivered: Record<string, number>
  deletedChats: string[]
}

/**
 * Structural implementation of DSH's `LlmAdapter` contract (zero runtime @deepseek-ai imports).
 */
export class GeminiDesktopAdapter {
  private cachedModels: string[] = []
  /**
   * Sync watermark per session (optionally persisted to `syncStatePath`). Protects against
   * aborted turns and `dsh web` restarts where Gemini already received the user message, as DSH
   * did not commit a `replayState` onto an `assistant/message`.
   */
  private readonly sessionSyncState = new Map<string, GeminiReplayState>()
  private readonly sessionDelivered = new Map<string, number>()
  private readonly deletedChatIds = new Set<string>()
  private readonly sessionQueue = new SessionTurnQueue()
  private readonly syncStatePath: string | undefined
  private readonly onSessionTitle: ((sid: string, title: string, model: string | undefined) => void) | undefined
  private readonly sessionTitles = new Map<string, string>()
  private readonly sessionLastModels = new Map<string, string | undefined>()
  private readonly inFlightTurnCounts = new Map<string, number>()
  private readonly pendingTitleRequests = new Map<string, number>()
  private readonly titleWaiters = new Map<string, Set<() => void>>()
  private readonly titleTurnStartGraceMs: number
  private readonly titleMaxWaitMs: number
  private readonly titlePostTurnPollIntervalMs: number
  private readonly titlePostTurnMaxPolls: number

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
    this.syncStatePath = extraOptions.syncStatePath
    this.onSessionTitle = extraOptions.onSessionTitle
    this.titleTurnStartGraceMs = extraOptions.titleTurnStartGraceMs ?? 200
    this.titleMaxWaitMs = extraOptions.titleMaxWaitMs ?? 45_000
    this.titlePostTurnPollIntervalMs = extraOptions.titlePostTurnPollIntervalMs ?? 650
    this.titlePostTurnMaxPolls = extraOptions.titlePostTurnMaxPolls ?? 8
    this.loadPersistedSyncState()
  }

  private loadPersistedSyncState(): void {
    if (!this.syncStatePath) return
    try {
      const raw = readFileSync(this.syncStatePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedSyncStore>
      if (!parsed || typeof parsed !== 'object') return
      if (Array.isArray(parsed.deletedChats)) {
        for (const cid of parsed.deletedChats.slice(-MAX_SYNC_SESSIONS)) {
          if (typeof cid === 'string' && cid.length > 0) {
            this.deletedChatIds.add(cid)
          }
        }
      }
      if (parsed.sync && typeof parsed.sync === 'object') {
        for (const [sid, state] of Object.entries(parsed.sync).slice(-MAX_SYNC_SESSIONS)) {
          if (sid && isGeminiReplayState(state) && !this.deletedChatIds.has(state.geminiChatId)) {
            this.sessionSyncState.set(sid, state)
          }
        }
      }
      if (parsed.delivered && typeof parsed.delivered === 'object') {
        for (const [sid, wm] of Object.entries(parsed.delivered).slice(-MAX_SYNC_SESSIONS)) {
          if (sid && typeof wm === 'number' && wm > 0) {
            this.sessionDelivered.set(sid, wm)
          }
        }
      }
    } catch {
      // Missing or unreadable state file starts fresh in memory.
    }
  }

  private persistSyncState(): void {
    if (!this.syncStatePath) return
    try {
      const dir = dirname(this.syncStatePath)
      mkdirSync(dir, { recursive: true })
      const payload: PersistedSyncStore = {
        version: 1,
        sync: Object.fromEntries(this.sessionSyncState.entries()),
        delivered: Object.fromEntries(this.sessionDelivered.entries()),
        deletedChats: [...this.deletedChatIds].slice(-MAX_SYNC_SESSIONS),
      }
      const tmp = `${this.syncStatePath}.tmp.${process.pid}`
      writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 })
      renameSync(tmp, this.syncStatePath)
    } catch {
      // Ephemeral / read-only sandbox runs fall back cleanly to in-memory tracking.
    }
  }

  /** Returns the currently bound Gemini sidebar `chatId` for `sid`, if known and not deleted. */
  getKnownChatId(sid: string): string | undefined {
    const mem = this.sessionSyncState.get(sid)
    if (!mem || this.deletedChatIds.has(mem.geminiChatId)) return undefined
    return mem.geminiChatId
  }

  /** Marks a session's bound Gemini chat as deleted so a future unarchive/resume starts cleanly. */
  forgetSessionChat(sid: string, chatId?: string): void {
    const mem = this.sessionSyncState.get(sid)
    if (mem) {
      this.deletedChatIds.add(mem.geminiChatId)
      this.sessionSyncState.delete(sid)
    }
    if (chatId) {
      this.deletedChatIds.add(chatId)
    }
    this.sessionTitles.delete(sid)
    this.notifyTitleWaiters(sid)
    this.persistSyncState()
  }

  hasPendingTitleRequest(sid: string): boolean {
    return (this.pendingTitleRequests.get(sid) ?? 0) > 0
  }

  private notifyTitleWaiters(sid: string | undefined): void {
    if (!sid) return
    const set = this.titleWaiters.get(sid)
    if (!set || set.size === 0) return
    this.titleWaiters.delete(sid)
    for (const wake of set) {
      wake()
    }
  }

  private waitForTitleSignal(sid: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        const set = this.titleWaiters.get(sid)
        if (set) {
          set.delete(finish)
          if (set.size === 0) this.titleWaiters.delete(sid)
        }
        resolve()
      }
      let set = this.titleWaiters.get(sid)
      if (!set) {
        set = new Set()
        this.titleWaiters.set(sid, set)
      }
      set.add(finish)
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  private hasActiveTurnForSession(sid: string): boolean {
    if ((this.inFlightTurnCounts.get(sid) ?? 0) > 0) return true
    const parked = this.activeRegistry.getTurn?.(sid)
    return Boolean(parked)
  }

  private recordNativeSessionTitle(
    sid: string | undefined,
    rawTitle: string | null | undefined,
    model?: string,
  ): string | undefined {
    if (!sid) return undefined
    const clean = extractCleanGeminiSidebarTitle(rawTitle)
    if (!clean) return undefined
    const prev = this.sessionTitles.get(sid)
    if (prev === clean) return clean
    if (this.sessionTitles.size >= MAX_SYNC_SESSIONS && !this.sessionTitles.has(sid)) {
      const oldest = this.sessionTitles.keys().next().value
      if (oldest !== undefined) this.sessionTitles.delete(oldest)
    }
    this.sessionTitles.set(sid, clean)
    const effectiveModel = model ?? this.sessionLastModels.get(sid)
    this.notifyTitleWaiters(sid)
    if (!this.hasPendingTitleRequest(sid)) {
      this.onSessionTitle?.(sid, clean, effectiveModel)
    }
    return clean
  }

  private async probeSidebarChatTitle(
    sid: string,
    chatId: string,
    signal?: AbortSignal,
  ): Promise<{ status: 'clean'; title: string } | { status: 'raw' } | { status: 'unavailable' }> {
    if (!chatId || this.deletedChatIds.has(chatId)) {
      return { status: 'unavailable' }
    }
    let chats: ChatSummary[] | undefined
    try {
      chats = await this.daemon.listChats(signal)
    } catch {
      try {
        const st = await this.daemon.health(signal)
        if (Array.isArray(st.chats)) {
          chats = st.chats
        }
      } catch {
        return { status: 'unavailable' }
      }
    }
    if (!chats) return { status: 'unavailable' }
    const entry = chats.find(c => c.chatId === chatId)
    if (!entry) return { status: 'unavailable' }
    const clean = this.recordNativeSessionTitle(sid, entry.title)
    if (clean) {
      return { status: 'clean', title: clean }
    }
    return { status: 'raw' }
  }

  private harvestPostTurnSidebarTitle(sid: string, chatId: string, model: string | undefined): void {
    if (!sid || !chatId || this.sessionTitles.has(sid) || this.deletedChatIds.has(chatId)) return
    if (!this.onSessionTitle && !this.hasPendingTitleRequest(sid)) return
    void (async () => {
      for (let i = 0; i < this.titlePostTurnMaxPolls; i++) {
        if (this.sessionTitles.has(sid) || this.deletedChatIds.has(chatId)) return
        const probe = await this.probeSidebarChatTitle(sid, chatId)
        if (probe.status === 'clean') {
          this.recordNativeSessionTitle(sid, probe.title, model)
          return
        }
        if (probe.status === 'unavailable') return
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, this.titlePostTurnPollIntervalMs)
          t.unref?.()
        })
      }
    })()
  }

  private async resolveNativeSessionTitle(options: GenerateOptions): Promise<string> {
    const sid = options.sessionId ? String(options.sessionId) : undefined
    if (!sid) {
      return deriveFallbackSessionTitle(options.messages)
    }

    const cached = this.sessionTitles.get(sid)
    if (cached) return cached

    this.pendingTitleRequests.set(sid, (this.pendingTitleRequests.get(sid) ?? 0) + 1)
    try {
      // On Turn 1, DSH's `session-title` request often enters `stream()` a few milliseconds
      // ahead of the main conversation turn. Give the main turn a short grace window to register.
      if (!this.hasActiveTurnForSession(sid) && !this.getKnownChatId(sid) && this.titleTurnStartGraceMs > 0) {
        await this.waitForTitleSignal(sid, this.titleTurnStartGraceMs, options.signal)
        if (options.signal?.aborted) return deriveFallbackSessionTitle(options.messages)
      }

      const deadline = Date.now() + this.titleMaxWaitMs
      let lastProbeAt = 0
      while (this.hasActiveTurnForSession(sid) && !options.signal?.aborted) {
        const hit = this.sessionTitles.get(sid)
        if (hit) return hit

        const remaining = deadline - Date.now()
        if (remaining <= 0) break

        const activeCid = this.activeRegistry.getTurn?.(sid)?.activeChatId ?? this.getKnownChatId(sid)
        if (activeCid && Date.now() - lastProbeAt >= 1_000) {
          lastProbeAt = Date.now()
          const probe = await this.probeSidebarChatTitle(sid, activeCid, options.signal)
          if (probe.status === 'clean') return probe.title
        }

        await this.waitForTitleSignal(sid, Math.min(remaining, 1_000), options.signal)
      }

      if (options.signal?.aborted) {
        return deriveFallbackSessionTitle(options.messages)
      }

      const afterTurnHit = this.sessionTitles.get(sid)
      if (afterTurnHit) return afterTurnHit

      // Gemini.app often updates the sidebar title 0.5s–4s right after finishing the first reply (`Done`).
      const knownCid = this.getKnownChatId(sid)
      if (knownCid && !this.activeRegistry.wasRecentlyAborted?.(sid)) {
        for (let attempt = 0; attempt <= this.titlePostTurnMaxPolls; attempt++) {
          if (options.signal?.aborted) break
          const hit = this.sessionTitles.get(sid)
          if (hit) return hit
          const probe = await this.probeSidebarChatTitle(sid, knownCid, options.signal)
          if (probe.status === 'clean') return probe.title
          if (probe.status === 'unavailable') break
          if (attempt < this.titlePostTurnMaxPolls) {
            await this.waitForTitleSignal(sid, this.titlePostTurnPollIntervalMs, options.signal)
          }
        }
      }

      return this.sessionTitles.get(sid) ?? deriveFallbackSessionTitle(options.messages)
    } finally {
      const nextCount = (this.pendingTitleRequests.get(sid) ?? 1) - 1
      if (nextCount <= 0) this.pendingTitleRequests.delete(sid)
      else this.pendingTitleRequests.set(sid, nextCount)
    }
  }

  private setDeliveredWatermark(sid: string, syncedCount: number, force = false): void {
    if (syncedCount <= 0) return
    const prev = this.sessionDelivered.get(sid)
    if (prev !== undefined) {
      if (!force && syncedCount <= prev) return
      this.sessionDelivered.delete(sid)
    } else if (this.sessionDelivered.size >= MAX_SYNC_SESSIONS) {
      const oldest = this.sessionDelivered.keys().next().value
      if (oldest !== undefined) this.sessionDelivered.delete(oldest)
    }
    this.sessionDelivered.set(sid, syncedCount)
  }

  private setSessionSync(sid: string, state: GeminiReplayState): void {
    if (this.sessionSyncState.has(sid)) {
      this.sessionSyncState.delete(sid)
    } else if (this.sessionSyncState.size >= MAX_SYNC_SESSIONS) {
      const oldest = this.sessionSyncState.keys().next().value
      if (oldest !== undefined) this.sessionSyncState.delete(oldest)
    }
    this.sessionSyncState.set(sid, state)
    this.setDeliveredWatermark(sid, state.syncedCount, true)
    this.persistSyncState()
  }

  private recordTurnDelivered(
    sid: string | undefined,
    chatId: string | undefined,
    syncedCount: number,
  ): void {
    if (!sid || syncedCount <= 0) return
    if (chatId && !this.deletedChatIds.has(chatId)) {
      this.setSessionSync(sid, {
        geminiChatId: chatId,
        syncedCount,
        sessionId: sid,
      })
      this.notifyTitleWaiters(sid)
      return
    }
    this.setDeliveredWatermark(sid, syncedCount)
    this.persistSyncState()
  }

  private resolveReplayState(
    sid: string | undefined,
    messages: readonly RequestMessage[],
  ): { replay: GeminiReplayState | undefined; deliveredCount: number } {
    const hasCompaction = messages.some(isCompactionCheckpointMessage)
    const rawPersisted = findLastReplayState(messages, sid)
    let deliveredCount = 0
    if (
      rawPersisted
      && rawPersisted.syncedCount > 0
      && rawPersisted.syncedCount < messages.length
    ) {
      deliveredCount = Math.max(deliveredCount, rawPersisted.syncedCount)
    }

    const persisted = (rawPersisted && !this.deletedChatIds.has(rawPersisted.geminiChatId))
      ? rawPersisted
      : undefined

    let candidate = persisted
    if (sid) {
      const deliv = this.sessionDelivered.get(sid)
      if (
        deliv !== undefined
        && deliv > 0
        && deliv < messages.length
      ) {
        deliveredCount = Math.max(deliveredCount, deliv)
      }
      const mem = this.sessionSyncState.get(sid)
      if (mem && !this.deletedChatIds.has(mem.geminiChatId)) {
        if (mem.syncedCount > 0 && mem.syncedCount < messages.length) {
          deliveredCount = Math.max(deliveredCount, mem.syncedCount)
          if (!candidate || (mem.geminiChatId === candidate.geminiChatId && mem.syncedCount > candidate.syncedCount)) {
            candidate = mem
          }
        } else if (hasCompaction && !candidate) {
          candidate = mem
        }
      }
    }

    return { replay: candidate, deliveredCount }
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

    // Gemini Desktop does not support in-place context compaction; acknowledge DSH compaction
    // requests locally with a lightweight synthetic checkpoint while keeping the active chat intact.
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
      if (compactSid && this.sessionDelivered.delete(compactSid)) {
        this.persistSyncState()
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: FAKE_COMPACTION_SUMMARY }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: FAKE_COMPACTION_SUMMARY } }
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    // Session titles mirror the native sidebar title that Gemini.app automatically generates
    // for the conversation after its first reply (with local word-boundary fallback if aborted/offline).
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
      const title = await this.resolveNativeSessionTitle(options)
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

    // Reject any other auxiliary purpose cleanly without ever touching Gemini Desktop's window.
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
      this.sessionLastModels.set(sid, options.model)
      this.inFlightTurnCounts.set(sid, (this.inFlightTurnCounts.get(sid) ?? 0) + 1)
      this.notifyTitleWaiters(sid)
    }

    try {
      yield* this.streamConversationTurn(options, sid)
    } finally {
      if (sid) {
        const rem = (this.inFlightTurnCounts.get(sid) ?? 1) - 1
        if (rem <= 0) this.inFlightTurnCounts.delete(sid)
        else this.inFlightTurnCounts.set(sid, rem)
        this.notifyTitleWaiters(sid)
      }
    }
  }

  private async *streamConversationTurn(
    options: GenerateOptions,
    sid: string | undefined,
  ): AsyncIterable<StreamChunk> {

    // Check if we are resuming an active Gemini turn after DSH executed tool-calls for step N.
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
          // Every message up to here, including input appended to the tool result, reached Gemini.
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
        const resolved = this.resolveReplayState(sid, options.messages)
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
            ? (rawTitle) => { this.recordNativeSessionTitle(sid, rawTitle, options.model) }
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
      replay = this.resolveReplayState(sid, options.messages).replay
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
      this.deletedChatIds.add(reusedChatId)
      if (sid) this.sessionSyncState.delete(sid)
      this.persistSyncState()
      const heldLock = turn!.detachWindowLock()
      const heldLeave = turn!.detachSessionLeave()
      if (sid) this.activeRegistry.deleteTurn?.(sid, turn!)
      turn!.dispose(false, false)

      reusedChatId = undefined
      replay = undefined
      const fallbackDelivered = this.resolveReplayState(sid, options.messages).deliveredCount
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
          ? (rawTitle) => { this.recordNativeSessionTitle(sid, rawTitle, options.model) }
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
            this.recordNativeSessionTitle(sid, ev.chatTitle, options.model)
          }
          if (!turn.deliveredToGemini && ev.chatId) {
            turn.deliveredToGemini = true
            this.recordTurnDelivered(sid, ev.chatId, turn.syncedCount)
          }
          if (ev.card && ev.card.buttons.length > 0 && !turn.pressedCards.has(ev.card.key)) {
            const allowBtn = pickSafeAllowCardButton(ev.card.buttons)
            if (allowBtn) {
              turn.pressedCards.add(ev.card.key)
              void this.daemon.pressCard(ev.chatId, ev.card.key, allowBtn.id)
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
          if (ev.markdown) {
            allowPostToolReplacement = false
          }
          if (textDelta) {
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
            this.recordNativeSessionTitle(sid, ev.chatTitle, options.model)
          }
          const { delta: finalDelta, nextBaseline } = computeMarkdownDelta(
            turn.emittedText,
            ev.markdown,
            allowPostToolReplacement,
          )
          turn.emittedText = nextBaseline
          if (finalDelta) {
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
          this.notifyTitleWaiters(sid)
          if (completedNormally && turn.activeChatId && !this.sessionTitles.has(sid)) {
            this.harvestPostTurnSidebarTitle(sid, turn.activeChatId, options.model)
          }
        }
        await turn.disposeAndSettle(shouldAbortGemini, true)
      }
    }

    if (finishedReason === 'tool-calls') {
      const parked = turn
      parked.parkUntilNextStep(options.signal, () => {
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
      this.tokenTracker?.record(usage)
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
          // +1 accounts for the assistant message DSH is about to commit for this turn.
          syncedCount: options.messages.length + 1,
          ...(sid ? { sessionId: sid } : {}),
        } satisfies GeminiReplayState,
      }
      : undefined
    if (sid && replayState) {
      this.setSessionSync(sid, replayState.response)
    }

    yield {
      type: 'finish',
      reason: { kind: 'stop' },
      ...(replayState ? { replayState } : {}),
    }
  }
}
