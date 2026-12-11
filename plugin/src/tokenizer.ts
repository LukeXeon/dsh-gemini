import Tokenizer, { models } from 'ai-tokenizer'
import * as o200kBase from 'ai-tokenizer/encoding/o200k_base'
import type { RequestMessage, TokenUsage } from './dsh-types.js'
import {
  createEmptyLedger,
  formatLocalDateKey,
  formatLocalHourKey,
  getLocalHourOfDay,
  loadPersistedLedger,
  normalizeModelLabel,
  savePersistedLedger,
  type BackfillTargetTracker,
  type DailyTokenBucket,
  type ExtractedSessionTurnUsage,
  type HourlyTokenBucket,
  type ModelTokenBucket,
  type PersistedTokenLedger,
  type SessionBackfillWatermark,
} from './token-activity.js'

const GEMINI_MODEL_SPEC = models['google/gemini-3-pro-preview']
const GEMINI_CONTENT_MULTIPLIER = GEMINI_MODEL_SPEC?.tokens?.contentMultiplier ?? 1.08
const tokenizer = new Tokenizer(o200kBase)

const TOKENIZER_ID = 'ai-tokenizer (gemini-3-pro)'

/** Approximate visual token budget per attached image (Gemini standard tile baseline). */
export const IMAGE_TOKENS_ESTIMATE = 258
const IMAGE_TILE_EDGE_PX = 768
const DEFAULT_IMAGE_MAX_EDGE_PX = 2048
const MESSAGE_OVERHEAD_TOKENS = 4

/**
 * Estimates Gemini visual tokens for an image using 768px tiling after optional
 * target downscaling (258 tokens per tile, minimum 1 tile).
 */
export function estimateImageVisualTokens(
  width: number | undefined,
  height: number | undefined,
  maxWidth = DEFAULT_IMAGE_MAX_EDGE_PX,
  maxHeight = DEFAULT_IMAGE_MAX_EDGE_PX,
): number {
  if (
    typeof width !== 'number'
    || typeof height !== 'number'
    || !Number.isFinite(width)
    || !Number.isFinite(height)
    || width <= 0
    || height <= 0
  ) {
    return IMAGE_TOKENS_ESTIMATE
  }
  const scale = (maxWidth > 0 && maxHeight > 0)
    ? Math.min(1, maxWidth / width, maxHeight / height)
    : 1
  const scaledW = Math.max(1, Math.round(width * scale))
  const scaledH = Math.max(1, Math.round(height * scale))
  const tiles = Math.ceil(scaledW / IMAGE_TILE_EDGE_PX) * Math.ceil(scaledH / IMAGE_TILE_EDGE_PX)
  return Math.max(1, tiles) * IMAGE_TOKENS_ESTIMATE
}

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
      tokens += estimateImageVisualTokens(block.attachment?.width, block.attachment?.height)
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

export interface TokenUsageRecordMeta {
  model?: string | null
  sessionId?: string
  timestampMs?: number
  affectsSessionWatermark?: boolean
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
  daily: Record<string, DailyTokenBucket>
  hourly: Record<string, HourlyTokenBucket>
  hourOfDay: number[]
  models: Record<string, ModelTokenBucket>
  resetAtMs: number
  resetEpoch: number
}

export class TokenUsageTracker implements BackfillTargetTracker {
  private readonly storagePath: string | undefined
  private readonly liveTurnsInProcess = new Map<string, number>()
  private ledger: PersistedTokenLedger

  constructor(options?: { storagePath?: string }) {
    this.storagePath = options?.storagePath
    this.ledger = loadPersistedLedger(this.storagePath, TOKENIZER_ID)
  }

  get resetEpoch(): number {
    return this.ledger.resetEpoch
  }

  get resetAtMs(): number {
    return this.ledger.resetAtMs
  }

  private accrueTurn(usage: TokenUsage, timestampMs: number, model?: string | null, updateLastTurn = true): void {
    const inTok = Math.max(0, Math.round(usage.inputTokens || 0))
    const cacheTok = Math.max(0, Math.round(usage.cacheReadTokens ?? 0))
    const outTok = Math.max(0, Math.round(usage.outputTokens || 0))
    const reasonTok = Math.max(0, Math.round(usage.reasoningTokens ?? 0))
    const totTok = Math.max(0, Math.round(usage.totalTokens ?? (inTok + cacheTok + outTok)))

    this.ledger.turns += 1
    this.ledger.totalInputTokens += inTok
    this.ledger.totalCacheReadTokens += cacheTok
    this.ledger.totalOutputTokens += outTok
    this.ledger.totalReasoningTokens += reasonTok
    this.ledger.totalTokens += totTok

    if (updateLastTurn) {
      this.ledger.lastTurn = {
        inputTokens: inTok,
        outputTokens: outTok,
        totalTokens: totTok,
        ...(cacheTok > 0 ? { cacheReadTokens: cacheTok } : {}),
        ...(reasonTok > 0 ? { reasoningTokens: reasonTok } : {}),
      }
    }

    const dayKey = formatLocalDateKey(timestampMs)
    const dayBucket = this.ledger.daily[dayKey] ?? {
      turns: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    }
    dayBucket.turns += 1
    dayBucket.inputTokens += inTok
    dayBucket.cacheReadTokens += cacheTok
    dayBucket.outputTokens += outTok
    dayBucket.reasoningTokens += reasonTok
    dayBucket.totalTokens += totTok
    this.ledger.daily[dayKey] = dayBucket

    const hourKey = formatLocalHourKey(timestampMs)
    const hourBucket = this.ledger.hourly[hourKey] ?? {
      turns: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    }
    hourBucket.turns += 1
    hourBucket.inputTokens += inTok
    hourBucket.cacheReadTokens += cacheTok
    hourBucket.outputTokens += outTok
    hourBucket.totalTokens += totTok
    this.ledger.hourly[hourKey] = hourBucket

    const hod = getLocalHourOfDay(timestampMs)
    this.ledger.hourOfDay[hod] = (this.ledger.hourOfDay[hod] ?? 0) + totTok

    const modelKey = normalizeModelLabel(model)
    const modelBucket = this.ledger.models[modelKey] ?? {
      turns: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    }
    modelBucket.turns += 1
    modelBucket.inputTokens += inTok
    modelBucket.cacheReadTokens += cacheTok
    modelBucket.outputTokens += outTok
    modelBucket.reasoningTokens += reasonTok
    modelBucket.totalTokens += totTok
    this.ledger.models[modelKey] = modelBucket
  }

  record(usage: TokenUsage, meta?: TokenUsageRecordMeta): void {
    const ts = typeof meta?.timestampMs === 'number' && Number.isFinite(meta.timestampMs) && meta.timestampMs > 0
      ? meta.timestampMs
      : Date.now()
    this.accrueTurn(usage, ts, meta?.model, true)
    if (meta?.sessionId && meta.affectsSessionWatermark !== false) {
      this.liveTurnsInProcess.set(
        meta.sessionId,
        (this.liveTurnsInProcess.get(meta.sessionId) ?? 0) + 1,
      )
      const prev = this.ledger.sessionWatermarks[meta.sessionId]
      this.ledger.sessionWatermarks[meta.sessionId] = {
        countedTurns: (prev?.countedTurns ?? 0) + 1,
        ...(prev?.eventCount !== undefined ? { eventCount: prev.eventCount } : {}),
      }
    }
    this.flush()
  }

  getSessionWatermark(sessionId: string): SessionBackfillWatermark | undefined {
    return this.ledger.sessionWatermarks[sessionId]
  }

  getLiveTurnsInProcess(sessionId: string): number {
    return this.liveTurnsInProcess.get(sessionId) ?? 0
  }

  ingestBackfilledSession(
    sessionId: string,
    newTurns: readonly ExtractedSessionTurnUsage[],
    watermark: SessionBackfillWatermark,
  ): void {
    const hadLiveLastTurn = this.ledger.lastTurn !== null
    for (let i = 0; i < newTurns.length; i++) {
      const item = newTurns[i]
      if (!item) continue
      const shouldSetLast = !hadLiveLastTurn && i === newTurns.length - 1
      this.accrueTurn(item.usage, item.timestampMs, item.model, shouldSetLast)
    }
    this.ledger.sessionWatermarks[sessionId] = { ...watermark }
  }

  flush(): void {
    savePersistedLedger(this.storagePath, this.ledger)
  }

  reset(nextEpoch?: number, resetAtMs = Date.now()): void {
    const epoch = typeof nextEpoch === 'number' && nextEpoch >= this.ledger.resetEpoch
      ? nextEpoch
      : this.ledger.resetEpoch
    this.liveTurnsInProcess.clear()
    this.ledger = createEmptyLedger(TOKENIZER_ID, epoch, resetAtMs)
    this.flush()
  }

  getTodayTokens(nowMs = Date.now()): number {
    const key = formatLocalDateKey(nowMs)
    return this.ledger.daily[key]?.totalTokens ?? 0
  }

  getStats(): TokenUsageStats {
    const dailyCopy: Record<string, DailyTokenBucket> = {}
    for (const [k, v] of Object.entries(this.ledger.daily)) {
      dailyCopy[k] = { ...v }
    }
    const hourlyCopy: Record<string, HourlyTokenBucket> = {}
    for (const [k, v] of Object.entries(this.ledger.hourly)) {
      hourlyCopy[k] = { ...v }
    }
    const modelsCopy: Record<string, ModelTokenBucket> = {}
    for (const [k, v] of Object.entries(this.ledger.models)) {
      modelsCopy[k] = { ...v }
    }
    return {
      tokenizer: this.ledger.tokenizer,
      turns: this.ledger.turns,
      totalInputTokens: this.ledger.totalInputTokens,
      totalCacheReadTokens: this.ledger.totalCacheReadTokens,
      totalOutputTokens: this.ledger.totalOutputTokens,
      totalReasoningTokens: this.ledger.totalReasoningTokens,
      totalTokens: this.ledger.totalTokens,
      lastTurn: this.ledger.lastTurn ? { ...this.ledger.lastTurn } : null,
      daily: dailyCopy,
      hourly: hourlyCopy,
      hourOfDay: [...this.ledger.hourOfDay],
      models: modelsCopy,
      resetAtMs: this.ledger.resetAtMs,
      resetEpoch: this.ledger.resetEpoch,
    }
  }
}
