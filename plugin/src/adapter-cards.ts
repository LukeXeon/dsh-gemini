import { setImmediate } from 'node:timers/promises'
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

export async function coalesceIncomingToolCalls(
  turn: ActiveTurnController,
  firstCall: PendingToolCall,
): Promise<PendingToolCall[]> {
  // Batch callbacks already queued for this session. A later callback stays
  // in the turn queue for the next step. Never sleep waiting for a sibling.
  await setImmediate()
  return [firstCall, ...turn.drainQueuedToolCalls()].filter(call => !call.aborted)
}
