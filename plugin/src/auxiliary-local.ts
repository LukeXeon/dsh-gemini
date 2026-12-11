import { randomBytes } from 'node:crypto'
import type { GenerateOptions, RequestMessage, StreamChunk } from './dsh-types.js'
import type { DaemonClient } from './daemon-client.js'
import {
  FAKE_COMPACTION_SUMMARY,
  computeMarkdownDelta,
  findLastReplayState,
  isMissingChatError,
} from './adapter-prompt.js'
import { ABORTED_FINISH_CHUNK, finishError, usageOfStep } from './adapter-failure.js'
import type { FreeAuxClient } from './aux-llm.js'
import {
  archiveCompactionTranscript,
  formatCompactionArchiveHint,
  type CompactionArchiveInfo,
} from './compaction-archive.js'
import { buildAdvancedLocalCompactionSummary } from './local-compactor.js'
import type { SessionSyncStore } from './session-sync.js'
import type { SessionTitleTracker } from './title-tracker.js'
import type { TokenUsageTracker } from './tokenizer.js'
import {
  allocateClientTurnId,
  type ActiveSessionRegistry,
  type SessionTurnQueue,
  type TurnConcurrencyGate,
} from './turn-bridge.js'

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

/**
 * Deterministic local compaction fallback powered by `local-compactor.ts`
 * (ConPACT side-constraint extraction + `Intl.Segmenter` + `minisearch` BM25+
 *  + `graphology` weighted PageRank + Lin & Bilmes budget-constrained submodular selection).
 */
export function buildStructuredCompactionSummary(
  messages: readonly RequestMessage[],
  legacyFakeSummary?: string,
  archiveInfo?: CompactionArchiveInfo,
): string {
  return buildAdvancedLocalCompactionSummary(messages, { legacyFakeSummary, archiveInfo })
}

export async function* emitStaticTextResponse(
  text: string,
  signal?: AbortSignal,
): AsyncIterable<StreamChunk> {
  if (signal?.aborted) {
    yield ABORTED_FINISH_CHUNK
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
  activeRegistry?: ActiveSessionRegistry
  isSessionBusy?: (sid: string) => boolean
  freeAuxClient?: FreeAuxClient
  streamIdleTimeoutMs?: number
  logger?: { debug?(message: string): void }
}

async function* runBusyOrUnboundCompactionFallback(
  options: GenerateOptions,
  deps: CompactionStreamDeps,
  reason: string,
  sessionLabel: string,
  archiveInfo?: CompactionArchiveInfo,
): AsyncIterable<StreamChunk> {
  if (deps.freeAuxClient) {
    deps.logger?.debug?.(
      `dsh-gemini compaction routing to free auxiliary cascade for session ${sessionLabel} (reason=${reason})`,
    )
    const outcome = await deps.freeAuxClient.completeCompaction(options)
    if (outcome.ok) {
      deps.logger?.debug?.(
        `dsh-gemini compaction succeeded via free auxiliary model (${outcome.source}) for session ${sessionLabel}`,
      )
      const finalText = archiveInfo
        ? `${outcome.text}\n\n${formatCompactionArchiveHint(archiveInfo)}`
        : outcome.text
      yield* emitStaticTextResponse(finalText, options.signal)
      return
    }
    if (outcome.aborted || options.signal?.aborted) {
      yield ABORTED_FINISH_CHUNK
      return
    }
    deps.logger?.debug?.(
      `dsh-gemini free auxiliary cascade unavailable (${outcome.message}); falling back to local compactor for session ${sessionLabel}`,
    )
  } else {
    deps.logger?.debug?.(
      `dsh-gemini compaction falling back to local compactor for session ${sessionLabel} (reason=${reason})`,
    )
  }
  const localSummary = buildStructuredCompactionSummary(
    options.messages,
    FAKE_COMPACTION_SUMMARY,
    archiveInfo,
  )
  yield* emitStaticTextResponse(localSummary, options.signal)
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
    yield ABORTED_FINISH_CHUNK
    return
  }

  const compactSid = options.sessionId ? String(options.sessionId) : undefined
  const archiveInfo = archiveCompactionTranscript(options.messages, compactSid)

  // If the session currently has an active/parked Gemini turn (e.g. awaiting MCP tool results
  // before pre-step compaction), interrupt it cleanly with `'compaction'` (non-error cancel)
  // so Gemini can perform native in-thread compaction on the existing chat immediately.
  if (compactSid && deps.activeRegistry?.getTurn) {
    const existing = deps.activeRegistry.getTurn(compactSid)
    if (existing) {
      deps.activeRegistry.markAborted?.(compactSid, 'compaction')
      deps.activeRegistry.deleteTurn?.(compactSid, existing)
      await existing.disposeAndSettle(true, true, 'compaction')
      if (options.signal?.aborted) {
        yield ABORTED_FINISH_CHUNK
        return
      }
    }
  }

  let boundChatId = compactSid ? deps.syncStore.getKnownChatId(compactSid) : undefined
  if (!boundChatId) {
    const persisted = findLastReplayState(options.messages, compactSid)
    if (persisted && !deps.syncStore.isDeletedChat(persisted.geminiChatId)) {
      boundChatId = persisted.geminiChatId
    }
  }

  if (!boundChatId) {
    yield* runBusyOrUnboundCompactionFallback(options, deps, 'unbound', compactSid ?? 'unknown', archiveInfo)
    return
  }

  const queueKey = `session:${compactSid ?? boundChatId}`
  const sessionBusy = Boolean(compactSid && deps.isSessionBusy?.(compactSid))
  const queueLocked = deps.sessionQueue.isLocked(queueKey)
  if (sessionBusy || queueLocked) {
    yield* runBusyOrUnboundCompactionFallback(
      options,
      deps,
      sessionBusy ? 'busy' : 'locked',
      compactSid ?? boundChatId,
      archiveInfo,
    )
    return
  }

  const releaseSession = await deps.sessionQueue.acquireWithDeadline(queueKey, 1_500, options.signal)
  if (releaseSession === 'busy') {
    yield* runBusyOrUnboundCompactionFallback(options, deps, 'deadline', compactSid ?? boundChatId, archiveInfo)
    return
  }
  if (releaseSession === 'aborted') {
    yield ABORTED_FINISH_CHUNK
    return
  }

  const lease = await deps.concurrencyGate.acquire(options.signal)
  if (lease === 'aborted') {
    releaseSession()
    yield ABORTED_FINISH_CHUNK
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
  let errorMessage: string | undefined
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
        errorMessage = ev.message || 'Gemini Desktop compaction stream error'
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
      errorMessage = msg || 'Gemini Desktop compaction stream failed'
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
    yield finishError('Gemini Desktop compaction timed out waiting for response', 'TIMEOUT')
    return
  }

  if (aborted || options.signal?.aborted) {
    if (blockOpened) {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: emittedSummary } }
    }
    yield ABORTED_FINISH_CHUNK
    return
  }

  if (blockOpened && (!completed || errorMessage)) {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: emittedSummary } }
    yield finishError(errorMessage ?? 'Gemini Desktop compaction stream ended unexpectedly')
    return
  }

  if (!blockOpened || !emittedSummary.trim()) {
    const fallbackSummary = buildStructuredCompactionSummary(
      options.messages,
      FAKE_COMPACTION_SUMMARY,
      archiveInfo,
    )
    if (!blockOpened) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
    }
    yield { type: 'text-delta', index: 0, text: fallbackSummary }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: fallbackSummary } }
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return
  }

  if (archiveInfo) {
    const hintDelta = `\n\n${formatCompactionArchiveHint(archiveInfo)}`
    emittedSummary += hintDelta
    yield { type: 'text-delta', index: 0, text: hintDelta }
  }

  yield { type: 'block-end', index: 0, block: { type: 'text', text: emittedSummary } }
  const usage = usageOfStep(
    { messages: [{ role: 'user', content: prompt }] },
    { syncedCount: 0, reasoningText: '', outputText: emittedSummary },
  )
  deps.tokenTracker?.record(usage, {
    model: model ?? (deps.lastKnownModel ?? undefined),
    sessionId: compactSid,
    timestampMs: Date.now(),
    affectsSessionWatermark: false,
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
    yield ABORTED_FINISH_CHUNK
    return
  }

  const auxLease = deps.auxConcurrencyGate
    ? await deps.auxConcurrencyGate.acquire(options.signal)
    : undefined
  if (auxLease === 'aborted') {
    yield ABORTED_FINISH_CHUNK
    return
  }

  const lease = await deps.concurrencyGate.acquire(options.signal)
  if (lease === 'aborted') {
    auxLease?.release()
    yield ABORTED_FINISH_CHUNK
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
    yield finishError(
      errorMessage ?? 'Gemini Desktop auxiliary request timed out waiting for response',
      'TIMEOUT',
    )
    return
  }

  if (aborted || options.signal?.aborted) {
    yield ABORTED_FINISH_CHUNK
    return
  }

  if (errorMessage) {
    yield finishError(errorMessage)
    return
  }

  if (!emittedText.trim()) {
    yield finishError('Gemini Desktop returned an empty response', 'EMPTY_RESPONSE')
    return
  }

  const usage = usageOfStep(
    { messages: [{ role: 'user', content: prompt }] },
    { syncedCount: 0, reasoningText: '', outputText: emittedText },
  )
  deps.tokenTracker?.record(usage, {
    model: model ?? (deps.lastKnownModel ?? undefined),
    sessionId: options.sessionId ? String(options.sessionId) : undefined,
    timestampMs: Date.now(),
    affectsSessionWatermark: false,
  })
  deps.onTurnComplete?.()
  yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
