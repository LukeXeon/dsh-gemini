import type { AttachmentStoreLike, ContentBlock, RequestMessage } from './dsh-types.js'

const MAX_REPLAY_HISTORY_CHARS = 24_000
const MAX_REPLAY_TOOL_CHARS = 1_500

export interface HistoryRenderHelpers {
  fakeCompactionSummary: string
  extractTextFromMessage: (msg: RequestMessage, attachments?: AttachmentStoreLike) => string
  getMessageSourceKind: (msg: RequestMessage) => string | undefined
  isCompactionCheckpointMessage: (msg: RequestMessage) => boolean
  isEmptyRetryMarker: (msg: RequestMessage) => boolean
  isEphemeralTimeReminder: (msg: RequestMessage) => boolean
  isPinnedWorkspaceReminder: (msg: RequestMessage) => boolean
  isPrePromptStatusReminder: (msg: RequestMessage) => boolean
  isTurnTrailingSystemReminder: (msg: RequestMessage) => boolean
  isTurnTriggerUserPrompt: (msg: RequestMessage) => boolean
}

export function summarizeHistoryMessage(
  msg: RequestMessage,
  extractText: (msg: RequestMessage, attachments?: AttachmentStoreLike) => string,
  attachments?: AttachmentStoreLike,
): string | undefined {
  if (msg.role === 'system' || msg.role === 'developer') return undefined
  if (msg.role === 'user') {
    const text = extractText(msg, attachments)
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
    const raw = extractText(msg, attachments)
    if (!raw) return undefined
    const clipped = raw.length > MAX_REPLAY_TOOL_CHARS
      ? `${raw.slice(0, MAX_REPLAY_TOOL_CHARS)}\n...[truncated]`
      : raw
    return `[tool${msg.isError ? ' error' : ''}]\n${clipped}`
  }
  return undefined
}

/**
 * Renders the `<conversation-history>` prefix for fresh / non-reusable Gemini chats,
 * keeping compaction checkpoints and pinned workspace reminders ahead of a bounded recent tail.
 */
export function renderReplayHistoryPrefix(
  priorSlice: readonly RequestMessage[],
  activeUsers: readonly RequestMessage[],
  helpers: HistoryRenderHelpers,
  attachments?: AttachmentStoreLike,
): string {
  const tailHasTimeReminder = activeUsers.some(helpers.isEphemeralTimeReminder)
  const tailHasRuntimeContext = activeUsers.some(m => helpers.getMessageSourceKind(m) === 'runtime-context')

  const renderedPrior: Array<{ pinned: boolean; text: string }> = []
  for (let idx = 0; idx < priorSlice.length; idx++) {
    const m = priorSlice[idx]
    if (!m || m.role === 'system' || m.role === 'developer') continue
    if (helpers.isEmptyRetryMarker(m)) continue
    if (helpers.isCompactionCheckpointMessage(m)) {
      const compactRaw = helpers.extractTextFromMessage(m, attachments)
      if (compactRaw && !compactRaw.includes(helpers.fakeCompactionSummary)) {
        renderedPrior.push({ pinned: true, text: compactRaw })
      }
      continue
    }
    if (helpers.isEphemeralTimeReminder(m) && tailHasTimeReminder) continue
    if (helpers.getMessageSourceKind(m) === 'runtime-context' && tailHasRuntimeContext) continue

    if (helpers.isTurnTrailingSystemReminder(m) || helpers.isPrePromptStatusReminder(m)) {
      const rawReminder = helpers.extractTextFromMessage(m, attachments)
      if (rawReminder) {
        renderedPrior.push({ pinned: helpers.isPinnedWorkspaceReminder(m), text: rawReminder })
      }
      continue
    }
    if (helpers.isTurnTriggerUserPrompt(m)) {
      const promptText = helpers.extractTextFromMessage(m, attachments)
      if (!promptText) continue
      let answered = false
      for (let j = idx + 1; j < priorSlice.length; j++) {
        const nextMsg = priorSlice[j]
        if (!nextMsg) continue
        if (helpers.isTurnTriggerUserPrompt(nextMsg)) break
        if (nextMsg.role === 'tool') {
          answered = true
          break
        }
        if (
          nextMsg.role === 'assistant'
          && summarizeHistoryMessage(nextMsg, helpers.extractTextFromMessage, attachments) !== undefined
        ) {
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
    const summary = summarizeHistoryMessage(m, helpers.extractTextFromMessage, attachments)
    if (summary) {
      renderedPrior.push({ pinned: false, text: summary })
    }
  }

  if (renderedPrior.length === 0) return ''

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
  return combined ? `<conversation-history>\n${combined}\n</conversation-history>\n\n` : ''
}
