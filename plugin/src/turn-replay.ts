import type { RequestMessage } from './dsh-types.js'
import {
  computeLastSyncedAnchor,
  computeMessageAnchor,
  type GeminiReplayState,
} from './adapter-prompt.js'

export interface ReplayEnvelopeContext {
  sessionId?: string
  systemHash?: string
  lastAnchor?: string
  compactionHash?: string
}

export function buildReplayEnvelope(
  chatId: string,
  syncedCount: number,
  ctx: ReplayEnvelopeContext,
  anchorOverride?: string,
): { response: GeminiReplayState } {
  const anchor = anchorOverride ?? ctx.lastAnchor
  return {
    response: {
      geminiChatId: chatId,
      syncedCount,
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      ...(ctx.systemHash ? { systemHash: ctx.systemHash } : {}),
      ...(anchor ? { lastSyncedAnchor: anchor } : {}),
      ...(ctx.compactionHash ? { compactionHash: ctx.compactionHash } : {}),
    },
  }
}

/**
 * Computes the final turn `replayState` envelope, rolling the synced watermark back to
 * `pendingSteerFromIndex` when a mid-turn human steer was delivered via MCP without a
 * subsequent visible assistant reply so the next turn replays the unacknowledged steer.
 */
export function resolveFinalReplayState(params: {
  chatId: string | undefined
  messages: readonly RequestMessage[]
  pendingSteerFromIndex: number | null
  finalStepEmittedText: string
  ctx: ReplayEnvelopeContext
}): {
  replayState: { response: GeminiReplayState } | undefined
  steerAcknowledged: boolean
} {
  const { chatId, messages, pendingSteerFromIndex, finalStepEmittedText, ctx } = params
  const steerUnacknowledged = pendingSteerFromIndex !== null && !finalStepEmittedText.trim()
  if (steerUnacknowledged) {
    const unackSynced = pendingSteerFromIndex
    const unackAnchor = unackSynced > 0
      ? computeLastSyncedAnchor(messages.slice(0, unackSynced))
      : undefined
    return {
      replayState: chatId ? buildReplayEnvelope(chatId, unackSynced, ctx, unackAnchor) : undefined,
      steerAcknowledged: false,
    }
  }
  const finalAssistantAnchor = finalStepEmittedText.trim()
    ? computeMessageAnchor({
      role: 'assistant',
      content: [{ type: 'text', text: finalStepEmittedText }],
    })
    : ctx.lastAnchor
  return {
    replayState: chatId ? buildReplayEnvelope(chatId, messages.length + 1, ctx, finalAssistantAnchor) : undefined,
    steerAcknowledged: true,
  }
}
