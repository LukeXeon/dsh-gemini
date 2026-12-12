import type { ConfirmCardEvent, DaemonClient } from './daemon-client.js'
import {
  isOwnMcpConfirmationCard,
  pickDenyCardButton,
  pickMcpAllowCardButton,
} from './adapter-prompt.js'
import type { ActiveTurnController, PendingToolCall } from './turn-bridge.js'

export interface ExternalCardApprovalContext {
  sessionId?: string
  chatId: string
  card: ConfirmCardEvent
  signal?: AbortSignal
}

export function dispatchConfirmationCard(params: {
  daemon: DaemonClient
  mcpServerName: string
  knownToolNames: ReadonlySet<string>
  decideExternalCardApproval?: (ctx: ExternalCardApprovalContext) => Promise<'deny' | 'ignore'>
  turn: ActiveTurnController
  sid: string | undefined
  chatId: string
  card: ConfirmCardEvent | null | undefined
  signal?: AbortSignal
}): void {
  const {
    daemon,
    mcpServerName,
    knownToolNames,
    decideExternalCardApproval,
    turn,
    sid,
    chatId,
    card,
    signal,
  } = params
  if (!card) {
    // The card is gone: identical cards later in the turn must be handled again.
    if (turn.pressedCards.size > 0) {
      turn.pressedCards.clear()
    }
    return
  }
  if (card.buttons.length === 0 || turn.pressedCards.has(card.key)) {
    return
  }
  const isAborted = () => Boolean(signal?.aborted || turn.abortSignal?.aborted)
  if (isAborted()) {
    return
  }
  const cardKey = card.key
  if (isOwnMcpConfirmationCard(card, mcpServerName, knownToolNames, sid, turn.turnNonce)) {
    const allowBtn = pickMcpAllowCardButton(card.buttons)
    if (!allowBtn || isAborted()) return
    turn.pressedCards.add(cardKey)
    void daemon.pressCard(chatId, cardKey, allowBtn.id, turn.turnId).then((ok) => {
      if (!ok) turn.pressedCards.delete(cardKey)
    })
    return
  }

  if (!decideExternalCardApproval) {
    return
  }

  turn.pressedCards.add(cardKey)
  void (async () => {
    try {
      const decision = await decideExternalCardApproval({
        sessionId: sid,
        chatId,
        card,
        signal,
      })
      if (isAborted()) {
        turn.pressedCards.delete(cardKey)
        return
      }
      if (decision !== 'deny') return
      const targetBtn = pickDenyCardButton(card.buttons)
      if (!targetBtn) return
      if (isAborted()) {
        turn.pressedCards.delete(cardKey)
        return
      }
      const ok = await daemon.pressCard(chatId, cardKey, targetBtn.id, turn.turnId)
      if (!ok) turn.pressedCards.delete(cardKey)
    } catch {
      turn.pressedCards.delete(cardKey)
    }
  })()
}

const INITIAL_COALESCE_MS = 25
const EXTEND_COALESCE_MS = 15
const MAX_COALESCE_MS = 120

function sleepAbortable(ms: number, signals: Array<AbortSignal | undefined>): Promise<void> {
  const activeSignals = signals.filter((s): s is AbortSignal => Boolean(s))
  if (activeSignals.some(s => s.aborted)) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const s of activeSignals) s.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    for (const s of activeSignals) s.addEventListener('abort', done, { once: true })
  })
}

/**
 * Short adaptive micro-batching window for parallel MCP tool calls arriving
 * over separate loopback sockets via `deepgemini-relay` (typically 5–40ms apart).
 * Immediately exits on abort so cancellation never stalls.
 */
export async function coalesceIncomingToolCalls(
  turn: ActiveTurnController,
  firstCall: PendingToolCall,
  signal?: AbortSignal,
): Promise<PendingToolCall[]> {
  const batch: PendingToolCall[] = [firstCall, ...turn.drainQueuedToolCalls()]
  const startedAt = Date.now()
  let waitMs = INITIAL_COALESCE_MS

  while (true) {
    if (signal?.aborted || turn.abortSignal?.aborted) break
    const remaining = MAX_COALESCE_MS - (Date.now() - startedAt)
    if (remaining <= 0) break
    await sleepAbortable(Math.min(waitMs, remaining), [signal, turn.abortSignal])
    if (signal?.aborted || turn.abortSignal?.aborted) break
    const more = turn.drainQueuedToolCalls()
    if (more.length === 0) break
    batch.push(...more)
    waitMs = EXTEND_COALESCE_MS
  }

  return batch.filter(call => !call.aborted)
}

/**
 * Defense-in-depth sanitizer removing Gemini web-search grounding Markdown links
 * (`[span_N](start_span)` / `[span_N](end_span)`) outside fenced code blocks and inline code.
 */
export function stripGeminiGroundingSpanLinks(text: string | undefined, finished: boolean): string {
  if (!text) return ''
  if (!text.includes('span_') && !text.includes('_span)') && (finished || !text.includes('['))) {
    return text
  }
  let out = ''
  let i = 0
  let lineStart = true
  let fenceChar = ''
  let fenceLen = 0
  let inlineTicks = 0

  while (i < text.length) {
    if (lineStart && inlineTicks === 0) {
      let k = i
      while (k < text.length && text[k] === ' ' && k - i < 3) k++
      const ch = text[k]
      if (ch === '`' || ch === '~') {
        let endRun = k
        while (endRun < text.length && text[endRun] === ch) endRun++
        const runLen = endRun - k
        if (runLen >= 3) {
          let nl = text.indexOf('\n', endRun)
          if (nl === -1) nl = text.length
          const rest = text.slice(endRun, nl)
          if (fenceLen > 0) {
            if (ch === fenceChar && runLen >= fenceLen && rest.trim().length === 0) {
              fenceLen = 0
              fenceChar = ''
            }
          } else if (!(ch === '`' && rest.includes('`'))) {
            fenceChar = ch
            fenceLen = runLen
          }
          const next = nl < text.length ? nl + 1 : nl
          out += text.slice(i, next)
          i = next
          lineStart = true
          continue
        }
      }
    }

    if (fenceLen > 0) {
      let nl = text.indexOf('\n', i)
      if (nl === -1) nl = text.length
      const next = nl < text.length ? nl + 1 : nl
      out += text.slice(i, next)
      i = next
      lineStart = true
      continue
    }

    if (text[i] === '`') {
      let endRun = i
      while (endRun < text.length && text[endRun] === '`') endRun++
      const runLen = endRun - i
      if (inlineTicks === 0) inlineTicks = runLen
      else if (runLen === inlineTicks) inlineTicks = 0
      out += text.slice(i, endRun)
      i = endRun
      lineStart = false
      continue
    }

    if (inlineTicks === 0 && text[i] === '[') {
      const slice = text.slice(i)
      const match = /^\[(?:span_\d{1,5})?\]\((?:start_span|end_span)\)/.exec(slice)
      if (match) {
        i += match[0].length
        continue
      }
      if (!finished && /^\[(?:s(?:p(?:a(?:n(?:_(?:\d{1,5}(?:\](?:\((?:s(?:t(?:a(?:r(?:t(?:_(?:s(?:p(?:a(?:n)?)?)?)?)?)?)?)?)?)?|e(?:n(?:d(?:_(?:s(?:p(?:a(?:n)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/.test(slice)) {
        break
      }
    }

    const ch = text[i]
    out += ch
    lineStart = ch === '\n'
    if (ch === '\n') inlineTicks = 0
    i++
  }
  return out
}
