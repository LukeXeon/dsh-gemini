import type { GenerateOptions, StreamChunk, TokenUsage } from './dsh-types.js'
import { classifyGeminiFailureCode } from './adapter-classifiers.js'
import { estimateTurnUsage, type ToolCallUsageItem } from './tokenizer.js'

export type FinishChunk = Extract<StreamChunk, { type: 'finish' }>

export const ABORTED_FINISH_CHUNK: FinishChunk = Object.freeze({
  type: 'finish',
  reason: Object.freeze({
    kind: 'aborted' as const,
    failure: Object.freeze({ message: 'Aborted by user', code: 'ABORTED' }),
  }),
})

export type TurnTerminationReason =
  | 'stop'
  | 'tool-calls'
  | 'turn-teardown'
  | 'aborted'
  | 'idle-timeout'
  | 'missing-done'
  | 'error'

export function finishError(
  message: string,
  code?: string,
  extra?: { offloadImages?: number },
): StreamChunk {
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        message,
        code: code ?? classifyGeminiFailureCode(message),
        ...(extra?.offloadImages !== undefined ? { offloadImages: extra.offloadImages } : {}),
      },
    },
  }
}

export function finishAborted(replayState?: { response: unknown }): StreamChunk {
  return replayState ? { ...ABORTED_FINISH_CHUNK, replayState } : ABORTED_FINISH_CHUNK
}

const FINISH_BY_REASON: {
  readonly [K in TurnTerminationReason]: (ctx: {
    message?: string
    replayState?: { response: unknown }
  }) => StreamChunk
} = {
  stop: ({ replayState }) => ({
    type: 'finish',
    reason: { kind: 'stop' },
    ...(replayState ? { replayState } : {}),
  }),
  'tool-calls': ({ replayState }) => ({
    type: 'finish',
    reason: { kind: 'tool-calls' },
    ...(replayState ? { replayState } : {}),
  }),
  'turn-teardown': ({ replayState }) => finishAborted(replayState),
  aborted: ({ replayState }) => finishAborted(replayState),
  'idle-timeout': ({ message }) =>
    finishError(message ?? 'Gemini Desktop stream timed out waiting for response', 'TIMEOUT'),
  'missing-done': ({ message }) =>
    finishError(message ?? 'Gemini daemon stream ended unexpectedly without done', 'TRANSPORT'),
  error: ({ message }) => finishError(message ?? 'Gemini Desktop error'),
}

/**
 * Exhaustively maps an internal turn termination reason onto a canonical DSH `finish` chunk.
 */
export function buildFinishChunk(
  reason: TurnTerminationReason,
  ctx: { message?: string; replayState?: { response: unknown } } = {},
): StreamChunk {
  switch (reason) {
    case 'stop':
    case 'tool-calls':
    case 'turn-teardown':
    case 'aborted':
    case 'idle-timeout':
    case 'missing-done':
    case 'error':
      return FINISH_BY_REASON[reason](ctx)
    default: {
      const exhaustive: never = reason
      return finishError(`Unexpected turn termination reason: ${String(exhaustive)}`)
    }
  }
}

export function isAbortedTermination(reason: TurnTerminationReason): boolean {
  return reason === 'aborted' || reason === 'turn-teardown'
}

export function isErrorTermination(reason: TurnTerminationReason): boolean {
  return reason === 'error' || reason === 'idle-timeout' || reason === 'missing-done'
}

export function usageOfStep(
  options: Pick<GenerateOptions, 'system' | 'messages' | 'tools'>,
  step: {
    reasoningText: string
    outputText: string
    toolCalls?: readonly ToolCallUsageItem[]
    syncedCount?: number
  },
): TokenUsage {
  return estimateTurnUsage({
    system: options.system,
    tools: options.tools,
    messages: options.messages,
    syncedCount: step.syncedCount,
    reasoningText: step.reasoningText,
    outputText: step.outputText,
    toolCalls: step.toolCalls,
  })
}
