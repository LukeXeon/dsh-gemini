import Tokenizer, { models } from 'ai-tokenizer'
import * as o200kBase from 'ai-tokenizer/encoding/o200k_base'
import type { RequestMessage, TokenUsage } from './dsh-types.js'

const GEMINI_MODEL_SPEC = models['google/gemini-3-pro-preview']
const GEMINI_CONTENT_MULTIPLIER = GEMINI_MODEL_SPEC?.tokens?.contentMultiplier ?? 1.08
const tokenizer = new Tokenizer(o200kBase)

/** Approximate visual token budget per attached image (Gemini standard tile baseline). */
export const IMAGE_TOKENS_ESTIMATE = 258
const MESSAGE_OVERHEAD_TOKENS = 4

export function estimateTextTokens(text: string | undefined | null): number {
  if (!text) return 0
  try {
    const raw = tokenizer.count(text)
    return Math.max(1, Math.round(raw * GEMINI_CONTENT_MULTIPLIER))
  } catch {
    return Math.ceil(text.length / 3)
  }
}

export function estimateMessageTokens(msg: RequestMessage): number {
  let tokens = MESSAGE_OVERHEAD_TOKENS
  const content = msg.content
  if (typeof content === 'string') {
    return tokens + estimateTextTokens(content)
  }
  if (!Array.isArray(content)) return tokens
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' || block.type === 'reasoning') {
      tokens += estimateTextTokens(block.text)
    } else if (block.type === 'tool-call') {
      tokens += estimateTextTokens(block.name) + estimateTextTokens(block.arguments) + 4
    } else if (block.type === 'image' && !block.offloaded) {
      tokens += IMAGE_TOKENS_ESTIMATE
    } else if (block.type === 'file' && block.attachment?.name) {
      tokens += estimateTextTokens(block.attachment.name) + 4
    }
  }
  return tokens
}

export function estimateMessagesTokens(messages: readonly RequestMessage[]): number {
  let total = 0
  for (const m of messages) {
    total += estimateMessageTokens(m)
  }
  return total
}

export function estimateTurnUsage(params: {
  system?: string
  messages: readonly RequestMessage[]
  syncedCount?: number
  reasoningText: string
  outputText: string
}): TokenUsage {
  const { system, messages, syncedCount = 0, reasoningText, outputText } = params
  const systemTokens = estimateTextTokens(system)
  const canSplitCache = syncedCount > 0 && syncedCount < messages.length

  const cacheReadTokens = canSplitCache
    ? systemTokens + estimateMessagesTokens(messages.slice(0, syncedCount))
    : 0
  const inputTokens = canSplitCache
    ? estimateMessagesTokens(messages.slice(syncedCount))
    : systemTokens + estimateMessagesTokens(messages)

  const reasoningTokens = estimateTextTokens(reasoningText)
  const textTokens = estimateTextTokens(outputText)
  const outputTokens = reasoningTokens + textTokens
  const totalTokens = inputTokens + cacheReadTokens + outputTokens

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
}

export interface TokenUsageStats {
  tokenizer: string
  turns: number
  totalInputTokens: number
  totalCacheReadTokens: number
  totalOutputTokens: number
  totalReasoningTokens: number
  totalTokens: number
  lastTurn: TokenUsage | null
}

export class TokenUsageTracker {
  private _turns = 0
  private _totalInputTokens = 0
  private _totalCacheReadTokens = 0
  private _totalOutputTokens = 0
  private _totalReasoningTokens = 0
  private _totalTokens = 0
  private _lastTurn: TokenUsage | null = null

  record(usage: TokenUsage): void {
    this._turns++
    this._totalInputTokens += usage.inputTokens
    this._totalCacheReadTokens += usage.cacheReadTokens ?? 0
    this._totalOutputTokens += usage.outputTokens
    this._totalReasoningTokens += usage.reasoningTokens ?? 0
    this._totalTokens += usage.totalTokens ?? (usage.inputTokens + (usage.cacheReadTokens ?? 0) + usage.outputTokens)
    this._lastTurn = { ...usage }
  }

  reset(): void {
    this._turns = 0
    this._totalInputTokens = 0
    this._totalCacheReadTokens = 0
    this._totalOutputTokens = 0
    this._totalReasoningTokens = 0
    this._totalTokens = 0
    this._lastTurn = null
  }

  getStats(): TokenUsageStats {
    return {
      tokenizer: 'ai-tokenizer (gemini-3-pro)',
      turns: this._turns,
      totalInputTokens: this._totalInputTokens,
      totalCacheReadTokens: this._totalCacheReadTokens,
      totalOutputTokens: this._totalOutputTokens,
      totalReasoningTokens: this._totalReasoningTokens,
      totalTokens: this._totalTokens,
      lastTurn: this._lastTurn ? { ...this._lastTurn } : null,
    }
  }
}
