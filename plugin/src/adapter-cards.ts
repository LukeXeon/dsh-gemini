import type { ConfirmCardEvent, DaemonClient } from './daemon-client.js'
import {
  isOwnMcpConfirmationCard,
  pickDenyCardButton,
  pickSafeAllowCardButton,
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
  decideExternalCardApproval?: (ctx: ExternalCardApprovalContext) => Promise<'allow' | 'deny' | 'ignore'>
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
    const allowBtn = pickSafeAllowCardButton(card.buttons)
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
      if (decision === 'ignore') return
      const targetBtn = decision === 'allow'
        ? pickSafeAllowCardButton(card.buttons)
        : pickDenyCardButton(card.buttons)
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

export async function coalesceIncomingToolCalls(
  turn: ActiveTurnController,
  firstCall: PendingToolCall,
  getInFlightMcpCalls?: (sid?: string) => number,
  signal?: AbortSignal,
): Promise<PendingToolCall[]> {
  const batch: PendingToolCall[] = firstCall.aborted ? [] : [firstCall]
  const deadline = Date.now() + 220
  await new Promise(r => setTimeout(r, 35))
  batch.push(...turn.drainQueuedToolCalls())

  while (!signal?.aborted && Date.now() < deadline) {
    const liveCount = batch.reduce((acc, c) => acc + (c.aborted ? 0 : 1), 0)
    const inFlight = getInFlightMcpCalls?.(turn.sessionId) ?? 0
    const quietMs = Date.now() - turn.lastToolCallArrivedAt
    const awaitingMore = inFlight > (turn.awaitingResults.size + liveCount)
      || (liveCount > 1 && quietMs < 45)
    if (!awaitingMore) break
    await new Promise(r => setTimeout(r, 15))
    batch.push(...turn.drainQueuedToolCalls())
  }
  return batch.filter(c => !c.aborted)
}
