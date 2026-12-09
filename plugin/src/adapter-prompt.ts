import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AssistantMessage,
  AttachmentStoreLike,
  ContentBlock,
  GenerateOptions,
  ImageAttachmentRef,
  RequestMessage,
} from './dsh-types.js'
import type { McpToolContentBlock } from './mcp-bridge.js'
import type { McpToolResult } from './turn-bridge.js'

const ANCHOR_SIZES = [32, 20, 12, 8] as const
const MAX_REPLAY_TOOL_CHARS = 1_500
const MAX_REPLAY_HISTORY_CHARS = 24_000

export const FAKE_COMPACTION_SUMMARY =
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

const PINNED_REMINDER_KINDS = new Set([
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
  'tmux-context',
])

const TRAILING_TURN_REMINDER_KINDS = new Set([
  ...PINNED_REMINDER_KINDS,
  'time-context',
  'repeat-tool-reminder',
  'ptc-mode',
])

const PRE_PROMPT_STATUS_KINDS = new Set([
  'user-approval',
  'plan-mode',
  'working-directory',
  'model-selection',
  'skill-invocation',
  'session-reference',
])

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

/**
 * Maps Gemini daemon / UI failure strings onto canonical DSH `BuiltinLlmFailureCode`s
 * so DSH's native `QuotaNoticeHost` (`QUOTA`), auto-compaction (`CONTEXT_WINDOW_EXCEEDED`),
 * and retry/auth flows (`CONTINUABLE_FAILURES`) trigger automatically.
 */
export function classifyGeminiFailureCode(message: string | undefined): string {
  if (!message) return 'SERVER'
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
  if (/xpc|daemon|disconnect|econnrefused|stream closed|守护进程|连接已断开/i.test(message)) {
    return 'TRANSPORT'
  }
  return 'SERVER'
}

const CARD_DENY_RE = /cancel|deny|reject|decline|dismiss|block|stop|\bno\b|取消|拒绝|不允许|阻止|放弃/i
const CARD_ALWAYS_ALLOW_RE = /always|forever|remember|all\s+future|don'?t\s+ask|never\s+ask|permanently|auto[- ]?approve|始终|永久|总是|全部允许|不再询问|一律允许/i
const CARD_ONE_TIME_ALLOW_RE = /allow\s*(?:once|this|now)?|run\s*(?:once|this|now)?|approve|confirm|continue|accept|proceed|\bok\b|\byes\b|允许(?:一次|本次)?|仅此次允许|运行|确认|同意|继续|确定/i

/**
 * Selects a safe one-time allow button from a Gemini confirmation card.
 *
 * Never selects deny/cancel buttons or scope-escalating buttons ("Always allow" / "始终允许"),
 * and never blindly falls back to `buttons[0]`.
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
 * MCP 2025-03-26 `content` blocks, reading normalized raster bytes from `AttachmentStoreLike`.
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
 * Computes incremental Markdown text delta across AX tree observations.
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

  if (lcp >= Math.floor(limit * 0.5)) {
    return { delta: '', nextBaseline: next }
  }
  return { delta: '', nextBaseline: prev }
}

export function isMissingChatError(message: string | undefined): boolean {
  if (!message) return false
  return /无法在 Gemini 中打开对话|侧栏里找不到这个对话/.test(message)
}

export function isCompactionCheckpointMessage(msg: RequestMessage): boolean {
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

function isUntaggedSystemReminderBlock(msg: RequestMessage): boolean {
  const trimmed = extractTextFromMessage(msg)
  return trimmed.startsWith('<system-reminder>') && trimmed.endsWith('</system-reminder>')
}

function isTurnTrailingSystemReminder(msg: RequestMessage): boolean {
  if (msg.role !== 'user' || isCompactionCheckpointMessage(msg)) return false
  const kind = getMessageSourceKind(msg)
  if (kind !== undefined) {
    return TRAILING_TURN_REMINDER_KINDS.has(kind)
  }
  return isUntaggedSystemReminderBlock(msg)
}

function isPrePromptStatusReminder(msg: RequestMessage): boolean {
  if (msg.role !== 'user' || isCompactionCheckpointMessage(msg)) return false
  const kind = getMessageSourceKind(msg)
  return kind !== undefined && PRE_PROMPT_STATUS_KINDS.has(kind)
}

function isEphemeralTimeReminder(msg: RequestMessage): boolean {
  if (!isTurnTrailingSystemReminder(msg)) return false
  if (getMessageSourceKind(msg) === 'time-context') return true
  const trimmed = extractTextFromMessage(msg)
  return /^<system-reminder>\s*Time sampled while preparing turn \d+, step \d+:/i.test(trimmed)
}

function isPinnedWorkspaceReminder(msg: RequestMessage): boolean {
  if (!isTurnTrailingSystemReminder(msg) || isEphemeralTimeReminder(msg)) return false
  const kind = getMessageSourceKind(msg)
  if (kind !== undefined) {
    return PINNED_REMINDER_KINDS.has(kind)
  }
  return true
}

function isEmptyRetryMarker(msg: RequestMessage): boolean {
  if (msg.role !== 'user' || getMessageSourceKind(msg) !== 'retry') return false
  return extractTextFromMessage(msg) === '' && extractImageRefs([msg]).length === 0
}

function isTurnTriggerUserPrompt(msg: RequestMessage): boolean {
  return (
    msg.role === 'user'
    && !isCompactionCheckpointMessage(msg)
    && !isTurnTrailingSystemReminder(msg)
    && !isPrePromptStatusReminder(msg)
    && !isEmptyRetryMarker(msg)
  )
}

function dedupeTailReminders(userMessages: readonly RequestMessage[]): RequestMessage[] {
  let lastTimeIdx = -1
  let lastRuntimeIdx = -1
  for (let i = 0; i < userMessages.length; i++) {
    const m = userMessages[i]!
    if (isEphemeralTimeReminder(m)) lastTimeIdx = i
    if (getMessageSourceKind(m) === 'runtime-context') lastRuntimeIdx = i
  }
  return userMessages.filter((m, idx) => {
    if (isEmptyRetryMarker(m)) return false
    if (isEphemeralTimeReminder(m) && idx !== lastTimeIdx) return false
    if (getMessageSourceKind(m) === 'runtime-context' && idx !== lastRuntimeIdx) return false
    return true
  })
}

/**
 * Determines where the current turn's trailing user messages start when building a fresh
 * Gemini chat prompt (`canReuse === false`) or recovering an empty retry turn.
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
  let seenTurnPrompt = false
  let currentHumanRpcId: string | undefined

  while (tailStart > 0) {
    const prev = messages[tailStart - 1]
    if (!prev || prev.role !== 'user' || isCompactionCheckpointMessage(prev)) {
      break
    }
    if (isEmptyRetryMarker(prev) || isPrePromptStatusReminder(prev)) {
      tailStart--
      continue
    }
    if (isTurnTrailingSystemReminder(prev)) {
      if (seenTurnPrompt) {
        break
      }
      tailStart--
      continue
    }
    const rpcId = getHumanRpcId(prev)
    if (
      seenTurnPrompt
      && (hasAssistantOrToolOrCompact || clampedDelivered > 0)
      && currentHumanRpcId !== undefined
      && rpcId !== undefined
      && rpcId !== currentHumanRpcId
    ) {
      break
    }
    seenTurnPrompt = true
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
 * Ignores replay envelopes inherited from a different `sessionId` (e.g. `subagent_fork`).
 */
export function findLastReplayState(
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
  return isUntaggedSystemReminderBlock(msg)
}

/**
 * Appends `user` messages spliced into a multi-step turn while tools ran into `<dsh-new-input>`.
 */
export async function appendNewInput(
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

export async function materializeImages(
  refs: readonly ImageAttachmentRef[],
  attachments: AttachmentStoreLike | undefined,
  signal?: AbortSignal,
): Promise<string[]> {
  if (refs.length === 0 || !attachments) return []
  const baseDir = process.env.DSH_GEMINI_TMP_DIR?.trim() || join(tmpdir(), 'dsh-gemini-images')
  await mkdir(baseDir, { recursive: true, mode: 0o700 })
  const nonce = randomUUID()
  const paths: string[] = []
  try {
    for (const ref of refs) {
      const stored = await attachments.readImage(ref, signal)
      const safeId = ref.attachmentId.replace(/[^a-zA-Z0-9._-]/g, '_')
      const filePath = join(baseDir, `${nonce}_${safeId}.${extForMediaType(stored.ref.mediaType)}`)
      await writeFile(filePath, stored.data, { mode: 0o600 })
      paths.push(filePath)
    }
    return paths
  } catch (err) {
    for (const p of paths) {
      void unlink(p).catch(() => undefined)
    }
    throw err
  }
}

export function buildDeltaPrompt(
  options: GenerateOptions,
  replay: GeminiReplayState | undefined,
  mcpServerName: string,
  deliveredCount = 0,
): { text: string; imageRefs: ImageAttachmentRef[]; chatId?: string } {
  const messages = options.messages
  const hasCompaction = messages.some(isCompactionCheckpointMessage)
  const hasDeltaSlice = replay !== undefined && replay.syncedCount > 0 && replay.syncedCount < messages.length
  const canReuse = replay !== undefined && (hasDeltaSlice || hasCompaction)

  let latestText = ''
  let imageRefs: ImageAttachmentRef[] = []
  let historyPrefix = ''
  let activeUsers: RequestMessage[] = []

  if (canReuse) {
    let sliceStart = hasDeltaSlice
      ? ((deliveredCount > replay.syncedCount && deliveredCount < messages.length) ? deliveredCount : replay.syncedCount)
      : findCurrentTurnSplitIndex(messages, 0)
    let rawUsers = messages.slice(sliceStart).filter(m => m.role === 'user' && !isCompactionCheckpointMessage(m))
    // When DSH's native Retry button appends an empty `source.kind = 'retry'` marker after a failed
    // turn on an existing chat, step back to `replay.syncedCount` so the retried prompt & images are recovered.
    if (
      hasDeltaSlice
      && !rawUsers.some(isTurnTriggerUserPrompt)
      && rawUsers.some(isEmptyRetryMarker)
      && sliceStart > replay.syncedCount
    ) {
      sliceStart = findCurrentTurnSplitIndex(messages, replay.syncedCount)
      rawUsers = messages.slice(sliceStart).filter(m => m.role === 'user' && !isCompactionCheckpointMessage(m))
    }
    activeUsers = dedupeTailReminders(rawUsers)
    latestText = activeUsers.map(extractTextFromMessage).filter(Boolean).join('\n\n').trim()
    imageRefs = extractImageRefs(activeUsers)
  } else {
    const splitIdx = findCurrentTurnSplitIndex(messages, deliveredCount)
    if (splitIdx <= 0) {
      activeUsers = dedupeTailReminders(messages.filter(m => m.role === 'user'))
      latestText = activeUsers.map(extractTextFromMessage).filter(Boolean).join('\n\n').trim()
      imageRefs = extractImageRefs(activeUsers)
    } else {
      const priorSlice = messages.slice(0, splitIdx)
      activeUsers = dedupeTailReminders(messages.slice(splitIdx).filter(m => m.role === 'user'))
      latestText = activeUsers.map(extractTextFromMessage).filter(Boolean).join('\n\n').trim()
      imageRefs = extractImageRefs(activeUsers)

      const tailHasTimeReminder = activeUsers.some(isEphemeralTimeReminder)
      const tailHasRuntimeContext = activeUsers.some(m => getMessageSourceKind(m) === 'runtime-context')

      const renderedPrior: Array<{ pinned: boolean; text: string }> = []
      for (let idx = 0; idx < priorSlice.length; idx++) {
        const m = priorSlice[idx]
        if (!m || m.role === 'system' || m.role === 'developer') continue
        if (isCompactionCheckpointMessage(m) || isEmptyRetryMarker(m)) continue
        if (isEphemeralTimeReminder(m) && tailHasTimeReminder) continue
        if (getMessageSourceKind(m) === 'runtime-context' && tailHasRuntimeContext) continue

        if (isTurnTrailingSystemReminder(m) || isPrePromptStatusReminder(m)) {
          const rawReminder = extractTextFromMessage(m)
          if (rawReminder) {
            renderedPrior.push({ pinned: isPinnedWorkspaceReminder(m), text: rawReminder })
          }
          continue
        }
        if (isTurnTriggerUserPrompt(m)) {
          const promptText = extractTextFromMessage(m)
          if (!promptText) continue
          let answered = false
          for (let j = idx + 1; j < priorSlice.length; j++) {
            const nextMsg = priorSlice[j]
            if (!nextMsg) continue
            if (isTurnTriggerUserPrompt(nextMsg)) break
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

  let promptBody = latestText
  if (!promptBody) {
    promptBody = imageRefs.length > 0 ? '请查看附带的图片并按要求处理。' : '继续。'
  } else if (!activeUsers.some(isTurnTriggerUserPrompt) && imageRefs.length === 0) {
    promptBody = `继续。\n\n${promptBody}`
  }

  return {
    text: `${headerLines.join('\n')}\n\n${historyPrefix}${promptBody}`,
    imageRefs,
    chatId: canReuse ? replay.geminiChatId : undefined,
  }
}
