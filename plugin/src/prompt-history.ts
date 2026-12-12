import type { AttachmentStoreLike, ContentBlock, RequestMessage } from './dsh-types.js'

const MAX_REPLAY_HISTORY_CHARS = 24_000
const MAX_REPLAY_TOOL_CHARS = 1_500
const INLINE_SYSTEM_REMINDER_RE =
  /(?:^|\r?\n)[ \t]*<system-reminder>[\s\S]*?<\/system-reminder>[ \t]*(?=\r?\n|$)/gi

export interface HistoryRenderHelpers {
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

export interface UserReminderSplitHelpers {
  extractTextFromMessage: (msg: RequestMessage, attachments?: AttachmentStoreLike) => string
  isAmbientRuntimeReminder: (msg: RequestMessage) => boolean
  isEphemeralTimeReminder: (msg: RequestMessage) => boolean
  isPrePromptStatusReminder: (msg: RequestMessage) => boolean
  isTurnTrailingSystemReminder: (msg: RequestMessage) => boolean
}

export interface StructuredPromptParts {
  sid: string
  nonce: string
  mcpServerName: string
  teamMode?: boolean
  systemBlock?: string
  historyBlock?: string
  toolResultsBlock?: string
  reminders: readonly string[]
  userTexts: readonly string[]
  hasImages: boolean
  hasTurnTrigger: boolean
  interruptedPreviousTurn?: boolean
}

/**
 * Separates ambient `<system-reminder>` / runtime status blocks from genuine user prompt text
 * so the user's request body stays clean and unambiguously delimited inside `<dsh-user-message>`.
 */
export function splitUserMessagesAndReminders(
  activeUsers: readonly RequestMessage[],
  helpers: UserReminderSplitHelpers,
  attachments?: AttachmentStoreLike,
): { userTexts: string[]; reminders: string[] } {
  const userTexts: string[] = []
  const reminders: string[] = []
  for (const m of activeUsers) {
    const raw = helpers.extractTextFromMessage(m, attachments).trim()
    if (!raw) continue
    const isWholeReminder =
      helpers.isAmbientRuntimeReminder(m)
      || helpers.isTurnTrailingSystemReminder(m)
      || helpers.isPrePromptStatusReminder(m)
      || helpers.isEphemeralTimeReminder(m)
    if (isWholeReminder) {
      reminders.push(raw)
      continue
    }
    const inlineMatches = raw.match(INLINE_SYSTEM_REMINDER_RE)
    if (inlineMatches && inlineMatches.length > 0) {
      for (const block of inlineMatches) {
        const trimmed = block.trim()
        if (trimmed) reminders.push(trimmed)
      }
      const cleaned = raw.replace(INLINE_SYSTEM_REMINDER_RE, '\n').replace(/\n{3,}/g, '\n\n').trim()
      if (cleaned) userTexts.push(cleaned)
    } else {
      userTexts.push(raw)
    }
  }
  return { userTexts, reminders }
}

/**
 * Assembles a uniform, strictly partitioned XML prompt for Gemini:
 * `<dsh-turn sid="<sid>" turn="<nonce>" mcp="<server>" />` header, optional context blocks
 * (`<dsh-system>`, `<dsh-history>`, `<dsh-tool-results>`, `<dsh-runtime-reminders>`),
 * followed ALWAYS by a dedicated `<dsh-user-message>` body block at the end.
 */
export function formatStructuredPrompt(parts: StructuredPromptParts): string {
  const sections: string[] = [
    `<dsh-turn sid="${parts.sid}" turn="${parts.nonce}" mcp="${parts.mcpServerName}" />`,
  ]
  sections.push([
    '<dsh-tools>',
    'For this turn use only the connected ' + parts.mcpServerName + ' app for local commands, files, questions and agents.',
    'Use its named tools directly. Copy the latest header sid and turn into _dsh_sid and _dsh_turn on EVERY call.',
    'Do not substitute Shell, Computer or other local connectors. Public web search may use Gemini search.',
    ...(parts.teamMode ? [
      'Agent Team: use the connected app’s subagent and send_message tools. Each worker uses its own turn header.',
      'Check team_task_list for state and team_task_get for full details and the latest revision. If a response is missing, verify the board or list_agents before retrying or reporting failure. Never repeat a successful mutation.',
    ] : []),
    'Follow the final user message. Wrap the complete final Markdown answer in a single ~~~~dsh-md fence ending in ~~~~.',
    '</dsh-tools>',
  ].join('\n'))
  if (parts.systemBlock?.trim()) sections.push(parts.systemBlock.trim())
  if (parts.historyBlock?.trim()) sections.push(parts.historyBlock.trim())
  if (parts.toolResultsBlock?.trim()) sections.push(parts.toolResultsBlock.trim())
  const userBody = parts.userTexts.join('\n\n').trim()
  const needInterruptReminder = Boolean(parts.interruptedPreviousTurn && !parts.toolResultsBlock?.trim())
  const effectiveReminders = [...parts.reminders]
  if (needInterruptReminder && (userBody || parts.hasImages)) {
    effectiveReminders.push(
      '注意：上一轮因新上下文或新指令插入已被 DSH 中断并丢弃，你在上一轮被打断前或打断期间生成的任何正文回复均未展示给用户；请勿假设用户已看过上一轮正文，如需向用户呈现结论、方案或答复，请在本轮完整输出。',
    )
  }
  if (effectiveReminders.length > 0) {
    sections.push(`<dsh-runtime-reminders>\n${effectiveReminders.join('\n\n')}\n</dsh-runtime-reminders>`)
  }
  if (!userBody) {
    if (parts.hasImages) {
      sections.push('<dsh-user-message>\n请查看附带的图片并按要求处理。\n</dsh-user-message>')
    } else if (needInterruptReminder) {
      sections.push(
        '<dsh-user-message kind="continue">\n'
        + '上一轮因新上下文或新指令插入已被 DSH 中断并丢弃，你在上一轮生成的任何正文回复均未展示给用户。请结合最新上下文继续执行当前任务，并在需要向用户呈现结论、方案或答复时在本轮完整输出。\n'
        + '</dsh-user-message>',
      )
    } else {
      sections.push('<dsh-user-message kind="continue">\n继续执行当前任务。\n</dsh-user-message>')
    }
  } else if (!parts.hasTurnTrigger && !parts.hasImages) {
    sections.push(`<dsh-user-message kind="continue">\n${userBody}\n</dsh-user-message>`)
  } else {
    sections.push(`<dsh-user-message>\n${userBody}\n</dsh-user-message>`)
  }
  return sections.join('\n\n')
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
 * Renders the `<dsh-history>` block for fresh / non-reusable Gemini chats,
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
      if (compactRaw) {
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
  return combined ? `<dsh-history>\n${combined}\n</dsh-history>` : ''
}
