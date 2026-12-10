import { randomBytes } from 'node:crypto'
import type { ContentBlock, GenerateOptions, RequestMessage, StreamChunk } from './dsh-types.js'
import type { DaemonClient } from './daemon-client.js'
import {
  FAKE_COMPACTION_SUMMARY,
  classifyGeminiFailureCode,
  computeMarkdownDelta,
  findLastReplayState,
  isMissingChatError,
} from './adapter-prompt.js'
import type { SessionSyncStore } from './session-sync.js'
import type { SessionTitleTracker } from './title-tracker.js'
import { estimateTurnUsage, type TokenUsageTracker } from './tokenizer.js'
import {
  allocateClientTurnId,
  type SessionTurnQueue,
  type TurnConcurrencyGate,
} from './turn-bridge.js'

const COMPACTION_INSTRUCTION_MARKER = 'CONTEXT CHECKPOINT COMPACTION'
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'
const MAX_STRUCTURED_SUMMARY_CHARS = 7_500

function extractPlainText(msg: RequestMessage): string {
  if (typeof msg.content === 'string') return msg.content.trim()
  if (!Array.isArray(msg.content)) return ''
  const out: string[] = []
  for (const b of msg.content) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      out.push(b.text.trim())
    }
  }
  return out.join('\n').trim()
}

function stripReminders(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/^\[[A-Za-z0-9_-]+\s+(?:sid|compact|turn)=[^\]]*\]\s*/gim, '')
    .trim()
}

function extractCompactedBody(text: string): string | undefined {
  const start = text.indexOf(SUMMARY_OPEN_TAG)
  const end = text.lastIndexOf(SUMMARY_CLOSE_TAG)
  if (start === -1 || end === -1 || end <= start) return undefined
  return text.slice(start + SUMMARY_OPEN_TAG.length, end).trim()
}

/**
 * Builds the in-thread compaction prompt injected directly into the session's EXISTING Gemini
 * conversation (`chatId`).
 *
 * Uses `[DSH compact turn=<nonce>]` (starts with `"[DSH "` so the Rust AX transcript parser
 * recognizes the row as `Row::User`, while omitting `sid=` so the `<System>` MCP rule stays
 * dormant and Gemini outputs a pure text checkpoint without invoking any tools).
 */
export function buildInThreadCompactionPrompt(maxTokens?: number): string {
  const nonce = randomBytes(4).toString('hex')
  const lines = [
    `[DSH compact turn=${nonce}]`,
    '上下文压缩检查点（Context Checkpoint Compaction）：',
    '请立即对当前会话截至目前的全部工作生成一份完整、高信息密度的结构化交接总结（Markdown），以便紧接着在下一轮无缝继续执行。',
    '',
    '必须包含以下要素：',
    '1. 用户历次核心需求、最新目标与硬性约束偏好；',
    '2. 已检查、新建或修改的文件路径清单及具体改动要点；',
    '3. 已执行的构建/测试/命令验证结果与关键技术结论；',
    '4. 当前未完成事项与下一步紧接要执行的具体动作。',
    '',
    '硬性要求：本轮严禁调用任何工具（不要调用 MCP 工具，也不要调用任何内置工具），仅直接输出总结正文并在输出完毕后立即结束本轮。',
  ]
  if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0 && maxTokens < 65_536) {
    lines.push(`输出长度请控制在约 ${Math.round(maxTokens)} tokens 以内。`)
  }
  return lines.join('\n')
}

const MAX_AUXILIARY_PROMPT_CHARS = 96_000

/**
 * Builds a self-contained, tool-free prompt for arbitrary DSH auxiliary purposes
 * (e.g. `auto-review`, `timeline-report`, or future DSH features).
 *
 * Starts with `[DSH aux ...]` (without `sid=`) so the Rust AX transcript parser
 * classifies it as `Row::User` while keeping the `<System>` MCP routing rule dormant.
 */
export function buildAuxiliaryPrompt(options: GenerateOptions): string {
  const nonce = randomBytes(4).toString('hex')
  const purpose = (options.purpose ?? 'auxiliary').replace(/[^\w.-]/g, '_')
  const parts: string[] = [
    `[DSH aux purpose=${purpose} turn=${nonce}]`,
    'Do not call any tools (neither MCP tools nor built-in tools). Follow the instructions below and output ONLY the requested response.',
  ]
  if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0 && options.maxTokens < 65_536) {
    parts.push(`Keep your response within approximately ${Math.round(options.maxTokens)} tokens.`)
  }
  const systemText = typeof options.system === 'string' ? options.system.trim() : ''
  if (systemText) {
    parts.push(`<system-instructions>\n${systemText}\n</system-instructions>`)
  }
  const msgParts: string[] = []
  for (const m of options.messages) {
    if (!m) continue
    const text = extractPlainText(m)
    if (!text) continue
    if (m.role === 'system' || m.role === 'developer') {
      msgParts.push(`[${m.role}]\n${text}`)
    } else if (m.role === 'assistant') {
      msgParts.push(`[assistant]\n${text}`)
    } else if (m.role === 'tool') {
      msgParts.push(`[tool${m.toolCallId ? ` ${m.toolCallId}` : ''}]\n${text}`)
    } else {
      msgParts.push(text)
    }
  }
  if (msgParts.length > 0) {
    parts.push(msgParts.join('\n\n'))
  }
  const joined = parts.join('\n\n')
  if (joined.length <= MAX_AUXILIARY_PROMPT_CHARS) return joined
  return `${joined.slice(0, MAX_AUXILIARY_PROMPT_CHARS)}\n…[truncated]`
}

function collectGenericPathsFromArgs(args: Record<string, unknown>): string[] {
  const paths: string[] = []
  for (const [key, val] of Object.entries(args)) {
    if (typeof val === 'string' && val.trim()) {
      if (/(?:^|_)(?:path|file|dir|workdir|cwd)$/i.test(key) || key === 'file_path') {
        paths.push(val.trim())
      } else {
        for (const match of val.matchAll(/\*\*\* (?:Update|Add|Delete) File:\s*(.+)/g)) {
          if (match[1]?.trim()) paths.push(match[1].trim())
        }
      }
    } else if (Array.isArray(val) && /(?:paths|files)$/i.test(key)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) paths.push(item.trim())
      }
    }
  }
  return paths
}

/**
 * Pure in-process deterministic structured summary used ONLY as a zero-background-chat fallback
 * when `purpose: 'compaction'` runs on a session that has no live bound Gemini `chatId` yet
 * (or whose Gemini chat was manually deleted in the sidebar).
 *
 * Completely schema-agnostic: never hardcodes specific DSH or third-party plugin tool names.
 */
export function buildStructuredCompactionSummary(
  messages: readonly RequestMessage[],
  legacyFakeSummary?: string,
): string {
  const priorSummaries: string[] = []
  const userRequests: string[] = []
  const touchedFiles = new Map<string, Set<string>>()
  const recentToolActions: string[] = []
  const assistantNotes: string[] = []

  const recordFile = (filePath: string, action: string) => {
    const clean = filePath.trim()
    if (!clean) return
    let set = touchedFiles.get(clean)
    if (!set) {
      set = new Set()
      touchedFiles.set(clean, set)
    }
    set.add(action)
  }

  for (const m of messages) {
    if (!m || m.role === 'system' || m.role === 'developer') continue
    if (m.role === 'user') {
      const raw = extractPlainText(m)
      if (!raw || raw.includes(COMPACTION_INSTRUCTION_MARKER)) continue
      const prevSummary = extractCompactedBody(raw)
      if (prevSummary !== undefined) {
        if (prevSummary && prevSummary !== legacyFakeSummary) {
          priorSummaries.push(prevSummary)
        }
        continue
      }
      const cleaned = stripReminders(raw)
      if (cleaned) {
        const clipped = cleaned.length > 500 ? `${cleaned.slice(0, 500)}…` : cleaned
        userRequests.push(clipped)
      }
      continue
    }

    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content as ContentBlock[]) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'text' && b.text.trim()) {
          const note = b.text.trim()
          assistantNotes.push(note.length > 600 ? `${note.slice(0, 600)}…` : note)
        } else if (b.type === 'tool-call') {
          try {
            const parsed = JSON.parse(b.arguments) as unknown
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const args = parsed as Record<string, unknown>
              for (const fp of collectGenericPathsFromArgs(args)) {
                recordFile(fp, b.name)
              }
              const preview = JSON.stringify(args).replace(/\s+/g, ' ')
              const clipped = preview.length > 140 ? `${preview.slice(0, 140)}…` : preview
              recentToolActions.push(`${b.name}(${clipped})`)
            }
          } catch {
            recentToolActions.push(b.name)
          }
        }
      }
    }
  }

  const sections: string[] = []
  if (priorSummaries.length > 0) {
    const mergedPrior = priorSummaries[priorSummaries.length - 1]!
    sections.push(`### 既有检查点基线\n${mergedPrior.slice(0, 2_200)}`)
  }
  if (userRequests.length > 0) {
    const reqList = userRequests.slice(-8).map((r, idx) => `${idx + 1}. ${r.replace(/\n+/g, ' ')}`).join('\n')
    sections.push(`### 用户核心诉求时间线\n${reqList}`)
  }
  if (touchedFiles.size > 0) {
    const fileLines = [...touchedFiles.entries()]
      .slice(-30)
      .map(([fp, acts]) => `- \`${fp}\` (${[...acts].join(', ')})`)
      .join('\n')
    sections.push(`### 已触达的文件路径\n${fileLines}`)
  }
  if (recentToolActions.length > 0) {
    const actionLines = recentToolActions.slice(-10).map(a => `- \`${a}\``).join('\n')
    sections.push(`### 近期工具操作记录\n${actionLines}`)
  }
  if (assistantNotes.length > 0) {
    const recentNotes = assistantNotes.slice(-3).join('\n\n')
    sections.push(`### 近期进展与技术结论\n${recentNotes}`)
  }

  const assembled = sections.join('\n\n').trim() || '会话已完成上下文检查点归档，可按最新指令继续执行。'
  return assembled.length > MAX_STRUCTURED_SUMMARY_CHARS
    ? `${assembled.slice(0, MAX_STRUCTURED_SUMMARY_CHARS)}\n…`
    : assembled
}

export async function* emitStaticTextResponse(
  text: string,
  signal?: AbortSignal,
): AsyncIterable<StreamChunk> {
  if (signal?.aborted) {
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
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

export interface CompactionStreamDeps {
  daemon: DaemonClient
  syncStore: SessionSyncStore
  titleTracker: SessionTitleTracker
  sessionQueue: SessionTurnQueue
  concurrencyGate: TurnConcurrencyGate
  tokenTracker?: TokenUsageTracker
  lastKnownModel: string | null
  onTurnComplete?: () => void
  isSessionBusy?: (sid: string) => boolean
  streamIdleTimeoutMs?: number
}

/**
 * Handles DSH `purpose: 'compaction'` with **zero silent background chats**:
 * - If the session already has a live bound Gemini `chatId`, injects a tool-free checkpoint turn
 *   (`buildInThreadCompactionPrompt`) directly into that existing `chatId` so Gemini generates an
 *   authoritative summary in-place and continues seamlessly in the exact same conversation next turn.
 * - If no `chatId` is bound yet (or the sidebar chat was manually deleted), returns a deterministic
 *   in-process structured summary (`buildStructuredCompactionSummary`) without creating any chat.
 */
export async function* runCompactionStream(
  options: GenerateOptions,
  deps: CompactionStreamDeps,
): AsyncIterable<StreamChunk> {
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

  let boundChatId = compactSid ? deps.syncStore.getKnownChatId(compactSid) : undefined
  if (!boundChatId) {
    const persisted = findLastReplayState(options.messages, compactSid)
    if (persisted && !deps.syncStore.isDeletedChat(persisted.geminiChatId)) {
      boundChatId = persisted.geminiChatId
    }
  }

  if (!boundChatId) {
    const localSummary = buildStructuredCompactionSummary(options.messages, FAKE_COMPACTION_SUMMARY)
    yield* emitStaticTextResponse(localSummary, options.signal)
    return
  }

  const queueKey = `session:${compactSid ?? boundChatId}`
  if ((compactSid && deps.isSessionBusy?.(compactSid)) || deps.sessionQueue.isLocked(queueKey)) {
    const localSummary = buildStructuredCompactionSummary(options.messages, FAKE_COMPACTION_SUMMARY)
    yield* emitStaticTextResponse(localSummary, options.signal)
    return
  }

  const releaseSession = await deps.sessionQueue.acquireWithDeadline(queueKey, 1_500, options.signal)
  if (releaseSession === 'busy') {
    const localSummary = buildStructuredCompactionSummary(options.messages, FAKE_COMPACTION_SUMMARY)
    yield* emitStaticTextResponse(localSummary, options.signal)
    return
  }
  if (releaseSession === 'aborted') {
    yield {
      type: 'finish',
      reason: {
        kind: 'aborted',
        failure: { message: 'Aborted by user', code: 'ABORTED' },
      },
    }
    return
  }

  const lease = await deps.concurrencyGate.acquire(options.signal)
  if (lease === 'aborted') {
    releaseSession()
    yield {
      type: 'finish',
      reason: {
        kind: 'aborted',
        failure: { message: 'Aborted by user', code: 'ABORTED' },
      },
    }
    return
  }

  if (compactSid) {
    deps.syncStore.clearDelivered(compactSid)
  }

  const turnId = allocateClientTurnId()
  const sseAbort = new AbortController()
  const onCallerAbort = () => sseAbort.abort()
  options.signal?.addEventListener('abort', onCallerAbort, { once: true })

  const idleMs = deps.streamIdleTimeoutMs
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const resetIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    if (typeof idleMs === 'number' && Number.isFinite(idleMs) && idleMs > 0) {
      idleTimer = setTimeout(() => {
        timedOut = true
        sseAbort.abort()
      }, idleMs)
      idleTimer.unref?.()
    }
  }

  let emittedSummary = ''
  let blockOpened = false
  let completed = false
  let aborted = false
  const prompt = buildInThreadCompactionPrompt(options.maxTokens)
  const model = options.model === 'default' ? undefined : options.model

  try {
    resetIdleTimer()
    for await (const ev of deps.daemon.sendTurnStream(
      {
        turnId,
        chatId: boundChatId,
        text: prompt,
        images: [],
        model,
      },
      sseAbort.signal,
    )) {
      resetIdleTimer()
      if (options.signal?.aborted) {
        aborted = true
        break
      }
      if (ev.type === 'error') {
        if (isMissingChatError(ev.message)) {
          deps.syncStore.markChatMissing(boundChatId, compactSid)
        }
        break
      }
      if (ev.type === 'observation' || ev.type === 'done') {
        if (ev.chatTitle && compactSid) {
          deps.titleTracker.recordNativeTitle(compactSid, ev.chatTitle, options.model)
        }
        const { delta, nextBaseline } = computeMarkdownDelta(emittedSummary, ev.markdown, false)
        emittedSummary = nextBaseline
        if (delta) {
          if (!blockOpened) {
            blockOpened = true
            yield { type: 'block-start', index: 0, blockType: 'text' }
          }
          yield { type: 'text-delta', index: 0, text: delta }
        }
        if (ev.type === 'done') {
          if (ev.reason === 'stopped') {
            aborted = true
          } else {
            completed = true
          }
          break
        }
      }
    }
  } catch (err: unknown) {
    if (timedOut) {
      // Handled below as TIMEOUT error.
    } else if (options.signal?.aborted || sseAbort.signal.aborted) {
      aborted = true
    } else {
      const msg = err instanceof Error ? err.message : String(err)
      if (isMissingChatError(msg)) {
        deps.syncStore.markChatMissing(boundChatId, compactSid)
      }
    }
  } finally {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    options.signal?.removeEventListener('abort', onCallerAbort)
    sseAbort.abort()
    if (aborted || !completed) {
      await deps.daemon.stopTurn(turnId).catch(() => undefined)
    }
    lease.release()
    releaseSession()
  }

  if (timedOut) {
    if (blockOpened) {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: emittedSummary } }
    }
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          message: 'Gemini Desktop compaction timed out waiting for response',
          code: 'TIMEOUT',
        },
      },
    }
    return
  }

  if (aborted || options.signal?.aborted) {
    if (blockOpened) {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: emittedSummary } }
    }
    yield {
      type: 'finish',
      reason: {
        kind: 'aborted',
        failure: { message: 'Aborted by user', code: 'ABORTED' },
      },
    }
    return
  }

  if (!blockOpened || !emittedSummary.trim()) {
    const fallbackSummary = buildStructuredCompactionSummary(options.messages, FAKE_COMPACTION_SUMMARY)
    if (!blockOpened) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
    }
    yield { type: 'text-delta', index: 0, text: fallbackSummary }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: fallbackSummary } }
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return
  }

  yield { type: 'block-end', index: 0, block: { type: 'text', text: emittedSummary } }
  const usage = estimateTurnUsage({
    messages: [{ role: 'user', content: prompt }],
    syncedCount: 0,
    reasoningText: '',
    outputText: emittedSummary,
  })
  deps.tokenTracker?.record(usage, {
    model: model ?? (deps.lastKnownModel ?? undefined),
    sessionId: compactSid,
    timestampMs: Date.now(),
  })
  deps.onTurnComplete?.()
  yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

export interface EphemeralAuxiliaryDeps {
  daemon: DaemonClient
  concurrencyGate: TurnConcurrencyGate
  auxConcurrencyGate?: TurnConcurrencyGate
  tokenTracker?: TokenUsageTracker
  lastKnownModel: string | null
  onTurnComplete?: () => void
  streamIdleTimeoutMs?: number
}

/**
 * Executes any unfamiliar DSH `options.purpose` (e.g. `auto-review`, `timeline-report`)
 * in a fresh isolated Gemini chat without touching the session's active chat or mutex,
 * and deletes the ephemeral chat in `finally` so the Gemini sidebar stays clean.
 */
export async function* runEphemeralAuxiliaryStream(
  options: GenerateOptions,
  deps: EphemeralAuxiliaryDeps,
): AsyncIterable<StreamChunk> {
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

  const auxLease = deps.auxConcurrencyGate
    ? await deps.auxConcurrencyGate.acquire(options.signal)
    : undefined
  if (auxLease === 'aborted') {
    yield {
      type: 'finish',
      reason: {
        kind: 'aborted',
        failure: { message: 'Aborted by user', code: 'ABORTED' },
      },
    }
    return
  }

  const lease = await deps.concurrencyGate.acquire(options.signal)
  if (lease === 'aborted') {
    auxLease?.release()
    yield {
      type: 'finish',
      reason: {
        kind: 'aborted',
        failure: { message: 'Aborted by user', code: 'ABORTED' },
      },
    }
    return
  }

  const turnId = allocateClientTurnId()
  const sseAbort = new AbortController()
  const onCallerAbort = () => sseAbort.abort()
  options.signal?.addEventListener('abort', onCallerAbort, { once: true })

  const idleMs = deps.streamIdleTimeoutMs
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const resetIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    if (typeof idleMs === 'number' && Number.isFinite(idleMs) && idleMs > 0) {
      idleTimer = setTimeout(() => {
        timedOut = true
        sseAbort.abort()
      }, idleMs)
      idleTimer.unref?.()
    }
  }

  const prompt = buildAuxiliaryPrompt(options)
  const model = options.model === 'default' ? undefined : options.model
  let ephemeralChatId: string | undefined
  let emittedText = ''
  let blockOpened = false
  let completed = false
  let aborted = false
  let errorMessage: string | undefined

  try {
    resetIdleTimer()
    for await (const ev of deps.daemon.sendTurnStream(
      {
        turnId,
        text: prompt,
        images: [],
        model,
      },
      sseAbort.signal,
    )) {
      resetIdleTimer()
      if (options.signal?.aborted) {
        aborted = true
        break
      }
      if ('chatId' in ev && ev.chatId) {
        ephemeralChatId = ev.chatId
      }
      if (ev.type === 'error') {
        errorMessage = ev.message
        break
      }
      if (ev.type === 'observation' || ev.type === 'done') {
        const { delta, nextBaseline } = computeMarkdownDelta(emittedText, ev.markdown, false)
        emittedText = nextBaseline
        if (delta) {
          if (!blockOpened) {
            blockOpened = true
            yield { type: 'block-start', index: 0, blockType: 'text' }
          }
          yield { type: 'text-delta', index: 0, text: delta }
        }
        if (ev.type === 'done') {
          if (ev.reason === 'stopped') {
            aborted = true
          } else {
            completed = true
          }
          break
        }
      }
    }
  } catch (err: unknown) {
    if (timedOut) {
      errorMessage = 'Gemini Desktop auxiliary request timed out waiting for response'
    } else if (options.signal?.aborted || sseAbort.signal.aborted) {
      aborted = true
    } else {
      errorMessage = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    options.signal?.removeEventListener('abort', onCallerAbort)
    sseAbort.abort()
    if (aborted || !completed) {
      const outcome = await deps.daemon.stopTurn(turnId).catch(() => undefined)
      if (!ephemeralChatId && outcome?.chatId) {
        ephemeralChatId = outcome.chatId
      }
    }
    if (ephemeralChatId) {
      await deps.daemon.deleteChat(ephemeralChatId).catch(() => undefined)
    }
    lease.release()
    auxLease?.release()
  }

  if (blockOpened) {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: emittedText } }
  }

  if (timedOut) {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          message: errorMessage ?? 'Gemini Desktop auxiliary request timed out waiting for response',
          code: 'TIMEOUT',
        },
      },
    }
    return
  }

  if (aborted || options.signal?.aborted) {
    yield {
      type: 'finish',
      reason: {
        kind: 'aborted',
        failure: { message: 'Aborted by user', code: 'ABORTED' },
      },
    }
    return
  }

  if (errorMessage) {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: errorMessage, code: classifyGeminiFailureCode(errorMessage) },
      },
    }
    return
  }

  if (!emittedText.trim()) {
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

  const usage = estimateTurnUsage({
    messages: [{ role: 'user', content: prompt }],
    syncedCount: 0,
    reasoningText: '',
    outputText: emittedText,
  })
  deps.tokenTracker?.record(usage, {
    model: model ?? (deps.lastKnownModel ?? undefined),
    sessionId: options.sessionId ? String(options.sessionId) : undefined,
    timestampMs: Date.now(),
  })
  deps.onTurnComplete?.()
  yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
