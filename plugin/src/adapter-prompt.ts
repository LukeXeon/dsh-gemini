import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AssistantMessage,
  AttachmentStoreLike,
  ContentBlock,
  GenerateOptions,
  ImageAttachmentRef,
  ImageRequestTarget,
  RequestMessage,
} from './dsh-types.js'
import type { McpToolContentBlock } from './mcp-bridge.js'
import type { McpToolResult } from './turn-bridge.js'

export {
  buildCanonicalMcpDescription,
  classifyGeminiFailureCode,
  deriveFallbackSessionTitle,
  extractCleanGeminiSidebarTitle,
  isOwnMcpConfirmationCard,
  pickDenyCardButton,
  pickSafeAllowCardButton,
} from './adapter-classifiers.js'

const ANCHOR_SIZES = [32, 20, 12, 8] as const
const MAX_REPLAY_TOOL_CHARS = 1_500
const MAX_REPLAY_HISTORY_CHARS = 24_000
const MAX_SYSTEM_INSTRUCTIONS_CHARS = 48_000
const MAX_UNSYNCED_TOOL_CHARS = 8_000
const MAX_UNSYNCED_TOOLS_TOTAL_CHARS = 24_000

export const MAX_GEMINI_IMAGES_PER_TURN = 10

export const DEFAULT_IMAGE_REQUEST_TARGET: ImageRequestTarget = {
  width: 2048,
  height: 2048,
  maxImageBytes: 10 * 1024 * 1024,
  imageTargetBytes: 4 * 1024 * 1024,
}

export const FAKE_COMPACTION_SUMMARY =
  'Gemini Desktop manages conversation context natively in the existing chat session; history compaction is a no-op.'

const TURN_TRIGGER_SOURCE_KINDS = new Set([
  'user',
  'agent-message',
  'scheduled',
])

export interface GeminiReplayState {
  geminiChatId: string
  syncedCount: number
  sessionId?: string
  systemHash?: string
  lastSyncedAnchor?: string
  compactionHash?: string
}

export function isGeminiReplayState(v: unknown): v is GeminiReplayState {
  if (!v || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return (
    typeof r.geminiChatId === 'string'
    && r.geminiChatId.trim().length > 0
    && typeof r.syncedCount === 'number'
    && Number.isFinite(r.syncedCount)
    && r.syncedCount >= 0
  )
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
      const hostPath = attachments?.imageHostPath?.(ref)
      const label = ref.name ?? ref.attachmentId
      if (!block.offloaded && attachments) {
        try {
          const stored = typeof attachments.readImageRequest === 'function'
            ? await attachments.readImageRequest(ref, DEFAULT_IMAGE_REQUEST_TARGET, signal)
            : await attachments.readImage(ref, signal)
          out.push({
            type: 'image',
            data: Buffer.from(stored.data).toString('base64'),
            mimeType: stored.ref.mediaType,
          })
          if (hostPath) {
            out.push({
              type: 'text',
              text: `[图片附件已加载: ${label} (${stored.ref.mediaType}, ${stored.ref.width}x${stored.ref.height})，本地只读路径: ${hostPath}]`,
            })
          }
          continue
        } catch {
          // Fall through to descriptive text fallback if attachment bytes cannot be read.
        }
      }
      out.push({
        type: 'text',
        text: `[图片附件${block.offloaded ? '已卸载' : ''}: ${label} (${ref.mediaType}, ${ref.width}x${ref.height})${hostPath ? `，本地只读路径: ${hostPath}` : ''}]`,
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
    let sliceStart = Math.max(lcp, prev.length)
    if (sliceStart > 0 && sliceStart < next.length) {
      const beforeCode = next.charCodeAt(sliceStart - 1)
      if (beforeCode >= 0xd800 && beforeCode <= 0xdbff) {
        sliceStart--
      }
    }
    return {
      delta: next.slice(sliceStart),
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

function isSystemReminderBlock(msg: RequestMessage): boolean {
  const trimmed = extractTextFromMessage(msg)
  return trimmed.startsWith('<system-reminder>') && trimmed.endsWith('</system-reminder>')
}

function isTurnTrailingSystemReminder(msg: RequestMessage): boolean {
  if (msg.role !== 'user' || isCompactionCheckpointMessage(msg)) return false
  return isSystemReminderBlock(msg)
}

function isEphemeralTimeReminder(msg: RequestMessage): boolean {
  if (!isTurnTrailingSystemReminder(msg)) return false
  if (getMessageSourceKind(msg) === 'time-context') return true
  const trimmed = extractTextFromMessage(msg)
  return /^<system-reminder>\s*Time sampled while preparing turn \d+, step \d+:/i.test(trimmed)
}

function isPinnedWorkspaceReminder(msg: RequestMessage): boolean {
  if (!isTurnTrailingSystemReminder(msg) || isEphemeralTimeReminder(msg)) return false
  return true
}

function isEmptyRetryMarker(msg: RequestMessage): boolean {
  if (msg.role !== 'user' || getMessageSourceKind(msg) !== 'retry') return false
  return extractTextFromMessage(msg) === '' && extractImageRefs([msg]).length === 0
}

function isPrePromptStatusReminder(msg: RequestMessage): boolean {
  if (msg.role !== 'user' || isCompactionCheckpointMessage(msg) || isSystemReminderBlock(msg) || isEmptyRetryMarker(msg)) {
    return false
  }
  const kind = getMessageSourceKind(msg)
  if (kind === undefined) return false
  if (TURN_TRIGGER_SOURCE_KINDS.has(kind)) return false
  return getHumanRpcId(msg) === undefined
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

function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const headLen = Math.floor(maxChars * 0.45)
  const tailLen = Math.max(0, maxChars - headLen)
  return `${text.slice(0, headLen)}\n...[middle truncated]...\n${text.slice(text.length - tailLen)}`
}

function isEmptyAssistantPlaceholder(msg: RequestMessage): boolean {
  if (msg.role !== 'assistant') return false
  return summarizeHistoryMessage(msg) === undefined
}

/**
 * Returns true only when system/developer instructions changed mid-turn (e.g. Plan Mode
 * toggle). Mid-turn user steers, context injections, and background notifications do NOT
 * interrupt a parked Gemini turn — they are delivered smoothly alongside the MCP tool
 * result via `appendNewInput()` (`<dsh-new-input>` / `<dsh-runtime-context>`).
 */
export function hasStepInterruptingInput(
  prevSystemHash: string | undefined,
  currentSystemHash: string | undefined,
): boolean {
  return Boolean(prevSystemHash && currentSystemHash && prevSystemHash !== currentSystemHash)
}

/**
 * Determines where the current turn's trailing user messages start when building a fresh
 * Gemini chat prompt (`canReuse === false`) or recovering an empty retry turn.
 */
export function findCurrentTurnSplitIndex(
  messages: readonly RequestMessage[],
  deliveredCount: number,
): number {
  const clampedDelivered = (deliveredCount > 0 && deliveredCount < messages.length) ? deliveredCount : 0
  const hasAssistantOrToolOrCompact = messages.some(
    m => (m.role === 'assistant' && !isEmptyAssistantPlaceholder(m))
      || m.role === 'tool'
      || isCompactionCheckpointMessage(m),
  )

  let tailStart = messages.length
  let seenTurnPrompt = false
  let currentHumanRpcId: string | undefined

  while (tailStart > 0) {
    const prev = messages[tailStart - 1]
    if (prev && isEmptyAssistantPlaceholder(prev) && tailStart - 1 >= clampedDelivered) {
      tailStart--
      continue
    }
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
    m => m.role === 'user'
      || (m.role === 'assistant' && !isEmptyAssistantPlaceholder(m))
      || m.role === 'tool',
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

function extractTextFromMessage(msg: RequestMessage, attachments?: AttachmentStoreLike): string {
  const parts: string[] = []
  const content = msg.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let imageIndex = 0
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'file' && block.attachment?.name) {
      parts.push(`[附带文件] ${block.attachment.name}`)
    } else if (block.type === 'image' && block.attachment && 'attachmentId' in block.attachment) {
      imageIndex++
      const ref = block.attachment
      const label = ref.name ?? ref.attachmentId
      const hostPath = attachments?.imageHostPath?.(ref)
      if (block.offloaded) {
        parts.push(
          `[历史图片 #${imageIndex} 已卸载以释放上下文: ${label} (${ref.mediaType}, ${ref.width}x${ref.height})`
          + `${hostPath ? `；如需查看原图请调用 dsh 的 read_image 工具读取本地只读路径: ${hostPath}` : ''}]`,
        )
      } else if (hostPath) {
        parts.push(`[附带图片 #${imageIndex}: ${label}，宿主机本地只读路径: ${hostPath}]`)
      }
    }
  }
  return parts.join('\n').trim()
}

const DEFAULT_PERSONA_PREFIX_RE = /^You are a coding agent powered by the .+ model\.?$/i

export function extractSystemAndDeveloperInstructions(
  options: GenerateOptions,
): { text: string; fullText: string; paragraphs: string[]; hash: string } {
  const chunks: string[] = []
  if (typeof options.system === 'string' && options.system.trim()) {
    const clean = options.system.trim()
    if (!DEFAULT_PERSONA_PREFIX_RE.test(clean)) {
      chunks.push(clean)
    }
  }
  for (const m of options.messages) {
    if (!m || (m.role !== 'system' && m.role !== 'developer')) continue
    const raw = extractTextFromMessage(m).trim()
    if (!raw) continue
    // Strip the single-line generic persona header when no extra instructions accompany it,
    // while keeping Plan Mode, PTC SDK declarations, custom presets, and developer updates intact.
    const filteredLines = raw
      .split(/\r?\n/)
      .filter((line, idx, arr) => !(idx === 0 && arr.length === 1 && DEFAULT_PERSONA_PREFIX_RE.test(line.trim())))
    const body = filteredLines.join('\n').trim()
    if (!body) continue
    const tag = m.role === 'developer' ? '[developer]' : '[system]'
    chunks.push(`${tag}\n${body}`)
  }
  if (chunks.length === 0) {
    return { text: '', fullText: '', paragraphs: [], hash: '' }
  }
  const fullText = chunks.join('\n\n').trim()
  const paragraphs = chunks.flatMap(chunk =>
    chunk
      .split(/\n{2,}/)
      .map(p => p.trim())
      .filter(Boolean),
  )
  // Hash over fullText BEFORE any clipping so tail sections (Plan Mode, skills, developer notices)
  // beyond 16k chars always change the hash and trigger `<dsh-mode-update>`.
  const hash = createHash('sha256').update(fullText).digest('hex').slice(0, 16)
  const text = clipMiddle(fullText, MAX_SYSTEM_INSTRUCTIONS_CHARS)
  return { text, fullText, paragraphs, hash }
}

/**
 * Computes a deterministic anchor fingerprint for a conversation message so sync watermarks
 * can re-anchor accurately after DSH `compaction-basic` folds leading messages.
 */
export function computeMessageAnchor(msg: RequestMessage | undefined): string | undefined {
  if (!msg || msg.role === 'system' || msg.role === 'developer') return undefined
  if (isCompactionCheckpointMessage(msg) || isEphemeralTimeReminder(msg) || isEmptyRetryMarker(msg)) {
    return undefined
  }
  const rpcId = getHumanRpcId(msg) ?? ''
  const callId = msg.toolCallId ?? ''
  let body = ''
  if (typeof msg.content === 'string') {
    body = msg.content.trim()
  } else if (Array.isArray(msg.content)) {
    body = (msg.content as ContentBlock[])
      .map((b) => {
        if (!b || typeof b !== 'object') return ''
        if (b.type === 'text') return b.text.trim()
        if (b.type === 'tool-call') return `call:${b.id}:${b.name}:${b.arguments}`
        if (b.type === 'image') return `img:${b.attachment?.attachmentId ?? ''}`
        return ''
      })
      .filter(Boolean)
      .join('|')
  }
  if (!rpcId && !callId && !body) return undefined
  const digest = createHash('sha256')
    .update(`${msg.role}\u0000${rpcId}\u0000${callId}\u0000${body}`)
    .digest('hex')
    .slice(0, 20)
  return `${msg.role}:${digest}`
}

export function computeLastSyncedAnchor(
  messages: readonly RequestMessage[],
  uptoExclusive?: number,
): string | undefined {
  const end = Math.min(messages.length, uptoExclusive ?? messages.length)
  for (let i = end - 1; i >= 0; i--) {
    const anchor = computeMessageAnchor(messages[i])
    if (anchor) return anchor
  }
  return undefined
}

export function findAnchorIndexInMessages(
  messages: readonly RequestMessage[],
  anchor: string | undefined,
): number {
  if (!anchor) return -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (computeMessageAnchor(messages[i]) === anchor) {
      return i
    }
  }
  return -1
}

export function findLastCompactionIndex(messages: readonly RequestMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m && isCompactionCheckpointMessage(m)) return i
  }
  return -1
}

export function computeLatestCompactionHash(messages: readonly RequestMessage[]): string | undefined {
  const idx = findLastCompactionIndex(messages)
  if (idx < 0) return undefined
  const m = messages[idx]
  if (!m) return undefined
  const raw = extractTextFromMessage(m)
  if (!raw) return undefined
  return createHash('sha256').update(raw).digest('hex').slice(0, 16)
}

function isAmbientRuntimeReminder(msg: RequestMessage): boolean {
  if (getMessageSourceKind(msg) === 'runtime-context') return true
  return isSystemReminderBlock(msg)
}

function isDirectUserSteer(msg: RequestMessage): boolean {
  const kind = getMessageSourceKind(msg)
  return !kind || kind === 'user' || kind === 'human' || kind === 'steer'
}

export interface AppendNewInputResult {
  hasUserSteer: boolean
  firstUserSteerIndex?: number
}

/**
 * Appends `user` messages spliced into a multi-step turn while tools ran:
 * - ambient runtime reminders -> `<dsh-runtime-context>`
 * - direct human steers -> `<dsh-user-steer priority="high">`
 * - non-human notices (subagent relays, background-job completions) -> `<dsh-new-input>`
 */
export async function appendNewInput(
  result: McpToolResult,
  messages: readonly RequestMessage[],
  attachments?: AttachmentStoreLike,
  signal?: AbortSignal,
): Promise<AppendNewInputResult> {
  let start = messages.length
  while (start > 0 && messages[start - 1]?.role !== 'assistant') start--
  if (start === 0) return { hasUserSteer: false }
  const steerTexts: string[] = []
  const steerImages: McpToolContentBlock[] = []
  const noticeTexts: string[] = []
  const noticeImages: McpToolContentBlock[] = []
  const runtimeReminders: string[] = []
  let firstUserSteerIndex: number | undefined
  for (let i = start; i < messages.length; i++) {
    const m = messages[i]
    if (!m || m.role !== 'user' || isCompactionCheckpointMessage(m) || isEphemeralTimeReminder(m)) continue
    if (isAmbientRuntimeReminder(m)) {
      const reminderText = extractTextFromMessage(m, attachments)
      if (reminderText) runtimeReminders.push(reminderText)
      continue
    }
    const blocks = await convertToolContentToMcpBlocks(
      m.content as Parameters<typeof convertToolContentToMcpBlocks>[0],
      attachments,
      signal,
    )
    const isSteer = isDirectUserSteer(m)
    const targetImages = isSteer ? steerImages : noticeImages
    const targetTexts = isSteer ? steerTexts : noticeTexts
    const parts: string[] = []
    for (const b of blocks) {
      if (b.type === 'image') targetImages.push(b)
      else if (b.text !== '(empty output)') parts.push(b.text)
    }
    if (parts.length > 0) targetTexts.push(parts.join('\n'))
    if (isSteer && (parts.length > 0 || blocks.some(b => b.type === 'image'))) {
      if (firstUserSteerIndex === undefined) {
        firstUserSteerIndex = i
      }
    }
  }
  if (runtimeReminders.length > 0) {
    result.content.push({
      type: 'text',
      text: `<dsh-runtime-context>\n${runtimeReminders.join('\n\n')}\n</dsh-runtime-context>`,
    })
  }
  if (noticeTexts.length > 0 || noticeImages.length > 0) {
    const body = noticeTexts.length > 0 ? noticeTexts.join('\n\n') : '(见附带的图片)'
    result.content.push(
      {
        type: 'text',
        text: `<dsh-new-input>\n以下是执行工具期间新收到的用户插话、上下文注入或系统通知，请立即结合这些最新指示调整后续操作：\n${body}\n</dsh-new-input>`,
      },
      ...noticeImages,
    )
  }
  const hasUserSteer = steerTexts.length > 0 || steerImages.length > 0
  if (hasUserSteer) {
    const body = steerTexts.length > 0 ? steerTexts.join('\n\n') : '(见附带的图片)'
    result.content.push(
      {
        type: 'text',
        text: `<dsh-user-steer priority="high">\n以下是执行工具期间用户发出的最新插话/指示，请优先结合此要求调整后续操作，并在回复中明确回应用户的调整：\n${body}\n</dsh-user-steer>`,
      },
      ...steerImages,
    )
  }
  return { hasUserSteer, ...(firstUserSteerIndex !== undefined ? { firstUserSteerIndex } : {}) }
}

function summarizeHistoryMessage(msg: RequestMessage, attachments?: AttachmentStoreLike): string | undefined {
  if (msg.role === 'system' || msg.role === 'developer') return undefined
  if (msg.role === 'user') {
    const text = extractTextFromMessage(msg, attachments)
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
    const raw = extractTextFromMessage(msg, attachments)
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
    if ((m.role !== 'user' && m.role !== 'tool') || !Array.isArray(m.content)) continue
    for (const block of m.content) {
      if (block && typeof block === 'object' && block.type === 'image' && !block.offloaded && block.attachment) {
        refs.push(block.attachment)
      }
    }
  }
  return refs
}

function collectToolNamesByCallId(messages: readonly RequestMessage[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const m of messages) {
    if (!m || m.role !== 'assistant' || !Array.isArray(m.content)) continue
    for (const block of m.content as ContentBlock[]) {
      if (block && typeof block === 'object' && block.type === 'tool-call' && block.id && block.name) {
        out.set(block.id, block.name)
      }
    }
  }
  return out
}

function formatUnsyncedToolResults(
  allMessages: readonly RequestMessage[],
  deltaSlice: readonly RequestMessage[],
  attachments?: AttachmentStoreLike,
): { prefix: string; toolImageRefs: ImageAttachmentRef[] } {
  const toolMessages = deltaSlice.filter(m => m.role === 'tool')
  if (toolMessages.length === 0) {
    return { prefix: '', toolImageRefs: [] }
  }
  const namesById = collectToolNamesByCallId(allMessages)
  const rendered: string[] = []
  let remaining = MAX_UNSYNCED_TOOLS_TOTAL_CHARS
  for (const m of toolMessages) {
    if (remaining <= 0) break
    const sourceObj = (m.source && typeof m.source === 'object') ? m.source as Record<string, unknown> : undefined
    const callId = m.toolCallId ?? (typeof sourceObj?.callId === 'string' ? sourceObj.callId : undefined)
    const toolName = (callId ? namesById.get(callId) : undefined) ?? 'tool'
    const raw = extractTextFromMessage(m, attachments) || '(empty output)'
    const budget = Math.min(MAX_UNSYNCED_TOOL_CHARS, remaining)
    const body = clipMiddle(raw, budget)
    remaining -= body.length
    rendered.push(`[tool ${toolName}${m.isError ? ' (error)' : ''}]\n${body}`)
  }
  if (rendered.length === 0) {
    return { prefix: '', toolImageRefs: [] }
  }
  return {
    prefix:
      `<dsh-tool-results>\n`
      + `以下是上一轮被新输入打断前已在 DSH 执行完毕的工具结果（请直接基于这些结果继续，无需重复执行已生效的修改或命令）：\n`
      + `${rendered.join('\n\n')}\n`
      + `</dsh-tool-results>\n\n`,
    toolImageRefs: extractImageRefs(toolMessages),
  }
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
      const stored = typeof attachments.readImageRequest === 'function'
        ? await attachments.readImageRequest(ref, DEFAULT_IMAGE_REQUEST_TARGET, signal)
        : await attachments.readImage(ref, signal)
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
  attachments?: AttachmentStoreLike,
  prevSystemParagraphs?: ReadonlySet<string>,
): { text: string; imageRefs: ImageAttachmentRef[]; chatId?: string; systemHash: string; turnNonce: string } {
  const messages = options.messages
  const sysInfo = extractSystemAndDeveloperInstructions(options)
  const hasCompaction = messages.some(isCompactionCheckpointMessage)
  const hasDeltaSlice = replay !== undefined && replay.syncedCount > 0 && replay.syncedCount < messages.length
  const canReuse = replay !== undefined && (hasDeltaSlice || hasCompaction)

  let latestText = ''
  let imageRefs: ImageAttachmentRef[] = []
  let historyPrefix = ''
  let systemPrefix = ''
  let toolResultsPrefix = ''
  let activeUsers: RequestMessage[] = []

  const hasSubstantiveSystem = Boolean(
    sysInfo.text && (
      options.messages.some(m => m.role === 'developer')
      || Boolean(options.system && options.system.trim() && !DEFAULT_PERSONA_PREFIX_RE.test(options.system.trim()))
      || sysInfo.text.length > 48
    ),
  )

  if (canReuse) {
    if (hasSubstantiveSystem && replay.systemHash !== sysInfo.hash) {
      if (prevSystemParagraphs && prevSystemParagraphs.size > 0) {
        const added = sysInfo.paragraphs.filter(p => !prevSystemParagraphs.has(p))
        const deltaText = added.length > 0
          ? clipMiddle(added.join('\n\n'), MAX_SYSTEM_INSTRUCTIONS_CHARS)
          : sysInfo.text
        systemPrefix = `<dsh-mode-update>\n以下是当前会话最新新增或变更的宿主模式与系统约束，请严格遵守：\n${deltaText}\n</dsh-mode-update>\n\n`
      } else {
        systemPrefix = `<dsh-mode-update>\n以下是当前会话最新生效的宿主模式与系统约束更新，请严格遵守：\n${sysInfo.text}\n</dsh-mode-update>\n\n`
      }
    }
    let sliceStart = hasDeltaSlice
      ? ((deliveredCount > replay.syncedCount && deliveredCount < messages.length) ? deliveredCount : replay.syncedCount)
      : findCurrentTurnSplitIndex(messages, 0)
    let deltaSlice = messages.slice(sliceStart)
    let rawUsers = deltaSlice.filter(m => m.role === 'user' && !isCompactionCheckpointMessage(m))
    // When DSH's native Retry button appends an empty `source.kind = 'retry'` marker after a failed
    // turn on an existing chat, step back to `replay.syncedCount` so the retried prompt & images are recovered.
    if (
      hasDeltaSlice
      && !rawUsers.some(isTurnTriggerUserPrompt)
      && rawUsers.some(isEmptyRetryMarker)
      && sliceStart > replay.syncedCount
    ) {
      sliceStart = findCurrentTurnSplitIndex(messages, replay.syncedCount)
      deltaSlice = messages.slice(sliceStart)
      rawUsers = deltaSlice.filter(m => m.role === 'user' && !isCompactionCheckpointMessage(m))
    }
    const unsyncedTools = formatUnsyncedToolResults(messages, deltaSlice, attachments)
    toolResultsPrefix = unsyncedTools.prefix
    activeUsers = dedupeTailReminders(rawUsers)
    latestText = activeUsers.map(m => extractTextFromMessage(m, attachments)).filter(Boolean).join('\n\n').trim()
    imageRefs = [...unsyncedTools.toolImageRefs, ...extractImageRefs(activeUsers)]
  } else {
    if (hasSubstantiveSystem) {
      systemPrefix = `<dsh-system-instructions>\n${sysInfo.text}\n</dsh-system-instructions>\n\n`
    }

    const splitIdx = findCurrentTurnSplitIndex(messages, deliveredCount)
    if (splitIdx <= 0) {
      activeUsers = dedupeTailReminders(messages.filter(m => m.role === 'user'))
      latestText = activeUsers.map(m => extractTextFromMessage(m, attachments)).filter(Boolean).join('\n\n').trim()
      imageRefs = extractImageRefs(activeUsers)
    } else {
      const priorSlice = messages.slice(0, splitIdx)
      activeUsers = dedupeTailReminders(messages.slice(splitIdx).filter(m => m.role === 'user'))
      latestText = activeUsers.map(m => extractTextFromMessage(m, attachments)).filter(Boolean).join('\n\n').trim()
      imageRefs = extractImageRefs(activeUsers)

      const tailHasTimeReminder = activeUsers.some(isEphemeralTimeReminder)
      const tailHasRuntimeContext = activeUsers.some(m => getMessageSourceKind(m) === 'runtime-context')

      const renderedPrior: Array<{ pinned: boolean; text: string }> = []
      for (let idx = 0; idx < priorSlice.length; idx++) {
        const m = priorSlice[idx]
        if (!m || m.role === 'system' || m.role === 'developer') continue
        if (isEmptyRetryMarker(m)) continue
        if (isCompactionCheckpointMessage(m)) {
          const compactRaw = extractTextFromMessage(m, attachments)
          if (compactRaw && !compactRaw.includes(FAKE_COMPACTION_SUMMARY)) {
            renderedPrior.push({ pinned: true, text: compactRaw })
          }
          continue
        }
        if (isEphemeralTimeReminder(m) && tailHasTimeReminder) continue
        if (getMessageSourceKind(m) === 'runtime-context' && tailHasRuntimeContext) continue

        if (isTurnTrailingSystemReminder(m) || isPrePromptStatusReminder(m)) {
          const rawReminder = extractTextFromMessage(m, attachments)
          if (rawReminder) {
            renderedPrior.push({ pinned: isPinnedWorkspaceReminder(m), text: rawReminder })
          }
          continue
        }
        if (isTurnTriggerUserPrompt(m)) {
          const promptText = extractTextFromMessage(m, attachments)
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
            if (nextMsg.role === 'assistant' && summarizeHistoryMessage(nextMsg, attachments) !== undefined) {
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
        const summary = summarizeHistoryMessage(m, attachments)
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
      `调用 "${mcpServerName}" 工具时请传入 _dsh_sid="${sid}" 和 _dsh_turn="${nonce}"。` +
      `所有本地文件读写、搜索、终端命令及 git 操作都必须通过 "${mcpServerName}" MCP 工具执行（不要调用 Gemini 内置的 git MCP 或其他本地工具），不要凭空猜测文件内容。`,
    )
  } else {
    headerLines.push(`(调用 "${mcpServerName}" MCP 工具时请继续传入 _dsh_sid="${sid}"、_dsh_turn="${nonce}")`)
  }

  let promptBody = latestText
  if (!promptBody) {
    promptBody = imageRefs.length > 0 ? '请查看附带的图片并按要求处理。' : '继续。'
  } else if (!activeUsers.some(isTurnTriggerUserPrompt) && imageRefs.length === 0) {
    promptBody = `继续。\n\n${promptBody}`
  }

  return {
    text: `${headerLines.join('\n')}\n\n${systemPrefix}${historyPrefix}${toolResultsPrefix}${promptBody}`,
    imageRefs,
    chatId: canReuse ? replay.geminiChatId : undefined,
    systemHash: sysInfo.hash,
    turnNonce: nonce,
  }
}
