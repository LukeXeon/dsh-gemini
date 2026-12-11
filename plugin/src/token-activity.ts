import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import writeFileAtomic from 'write-file-atomic'
import type {
  ContentBlock,
  RequestMessage,
  SessionEventLike,
  SessionPersistenceLike,
  TokenUsage,
} from './dsh-types.js'
import { estimateMessageTokens } from './tokenizer.js'

export const TOKEN_LEDGER_SCHEMA_VERSION = 1
const MAX_DAILY_BUCKETS = 400
const MAX_HOURLY_BUCKETS = 96

export interface DailyTokenBucket {
  turns: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
}

export interface HourlyTokenBucket {
  turns: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  totalTokens: number
}

export interface ModelTokenBucket {
  turns: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
}

export interface SessionBackfillWatermark {
  countedTurns: number
  eventCount?: number
}

export interface PersistedTokenLedger {
  schemaVersion: number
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
  sessionWatermarks: Record<string, SessionBackfillWatermark>
}

export interface ExtractedSessionTurnUsage {
  turn: number
  timestampMs: number
  model: string
  usage: TokenUsage
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** Format a Unix ms timestamp into the local calendar date `YYYY-MM-DD`. */
export function formatLocalDateKey(tsMs: number): string {
  const d = new Date(tsMs)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** Format a Unix ms timestamp into the local hour bucket `YYYY-MM-DDTHH`. */
export function formatLocalHourKey(tsMs: number): string {
  const d = new Date(tsMs)
  return `${formatLocalDateKey(tsMs)}T${pad2(d.getHours())}`
}

/** Return the local hour of day `0..23` for a Unix ms timestamp. */
export function getLocalHourOfDay(tsMs: number): number {
  const h = new Date(tsMs).getHours()
  return h >= 0 && h < 24 ? h : 0
}

export function normalizeModelLabel(model: string | undefined | null): string {
  const trimmed = typeof model === 'string' ? model.trim() : ''
  if (!trimmed || trimmed.toLowerCase() === 'default') return 'Gemini'
  return trimmed
}

export function createEmptyLedger(
  tokenizer = 'ai-tokenizer (gemini-3-pro)',
  resetEpoch = 0,
  resetAtMs = 0,
): PersistedTokenLedger {
  return {
    schemaVersion: TOKEN_LEDGER_SCHEMA_VERSION,
    tokenizer,
    turns: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalOutputTokens: 0,
    totalReasoningTokens: 0,
    totalTokens: 0,
    lastTurn: null,
    daily: {},
    hourly: {},
    hourOfDay: Array.from({ length: 24 }, () => 0),
    models: {},
    resetAtMs,
    resetEpoch,
    sessionWatermarks: {},
  }
}

function nonNegInt(val: unknown): number {
  const n = typeof val === 'number' ? val : Number(val)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

function sanitizeDailyBucket(raw: unknown): DailyTokenBucket | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const inputTokens = nonNegInt(r.inputTokens)
  const cacheReadTokens = nonNegInt(r.cacheReadTokens)
  const outputTokens = nonNegInt(r.outputTokens)
  const reasoningTokens = nonNegInt(r.reasoningTokens)
  const totalTokens = nonNegInt(r.totalTokens) || (inputTokens + cacheReadTokens + outputTokens)
  const turns = nonNegInt(r.turns)
  if (totalTokens === 0 && turns === 0) return null
  return { turns, inputTokens, cacheReadTokens, outputTokens, reasoningTokens, totalTokens }
}

function sanitizeHourlyBucket(raw: unknown): HourlyTokenBucket | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const inputTokens = nonNegInt(r.inputTokens)
  const cacheReadTokens = nonNegInt(r.cacheReadTokens)
  const outputTokens = nonNegInt(r.outputTokens)
  const totalTokens = nonNegInt(r.totalTokens) || (inputTokens + cacheReadTokens + outputTokens)
  const turns = nonNegInt(r.turns)
  if (totalTokens === 0 && turns === 0) return null
  return { turns, inputTokens, cacheReadTokens, outputTokens, totalTokens }
}

function pruneMapKeys<T>(record: Record<string, T>, maxKeys: number): Record<string, T> {
  const keys = Object.keys(record).sort()
  if (keys.length <= maxKeys) return record
  const keep = keys.slice(keys.length - maxKeys)
  const next: Record<string, T> = {}
  for (const k of keep) {
    const val = record[k]
    if (val !== undefined) next[k] = val
  }
  return next
}

export function pruneLedgerBuckets(ledger: PersistedTokenLedger): void {
  ledger.daily = pruneMapKeys(ledger.daily, MAX_DAILY_BUCKETS)
  ledger.hourly = pruneMapKeys(ledger.hourly, MAX_HOURLY_BUCKETS)
}

export function loadPersistedLedger(
  filePath: string | undefined,
  defaultTokenizer = 'ai-tokenizer (gemini-3-pro)',
): PersistedTokenLedger {
  if (!filePath) return createEmptyLedger(defaultTokenizer)
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    if (!raw || typeof raw !== 'object') return createEmptyLedger(defaultTokenizer)

    const ledger = createEmptyLedger(
      typeof raw.tokenizer === 'string' && raw.tokenizer ? raw.tokenizer : defaultTokenizer,
      nonNegInt(raw.resetEpoch),
      nonNegInt(raw.resetAtMs),
    )
    ledger.turns = nonNegInt(raw.turns)
    ledger.totalInputTokens = nonNegInt(raw.totalInputTokens)
    ledger.totalCacheReadTokens = nonNegInt(raw.totalCacheReadTokens)
    ledger.totalOutputTokens = nonNegInt(raw.totalOutputTokens)
    ledger.totalReasoningTokens = nonNegInt(raw.totalReasoningTokens)
    ledger.totalTokens = nonNegInt(raw.totalTokens)
      || (ledger.totalInputTokens + ledger.totalCacheReadTokens + ledger.totalOutputTokens)

    if (raw.lastTurn && typeof raw.lastTurn === 'object') {
      const lt = raw.lastTurn as Record<string, unknown>
      const inTok = nonNegInt(lt.inputTokens)
      const outTok = nonNegInt(lt.outputTokens)
      const cacheTok = nonNegInt(lt.cacheReadTokens)
      const reasonTok = nonNegInt(lt.reasoningTokens)
      const totTok = nonNegInt(lt.totalTokens) || (inTok + cacheTok + outTok)
      if (totTok > 0 || inTok > 0 || outTok > 0) {
        ledger.lastTurn = {
          inputTokens: inTok,
          outputTokens: outTok,
          totalTokens: totTok,
          ...(cacheTok > 0 ? { cacheReadTokens: cacheTok } : {}),
          ...(reasonTok > 0 ? { reasoningTokens: reasonTok } : {}),
        }
      }
    }

    if (raw.daily && typeof raw.daily === 'object') {
      for (const [k, v] of Object.entries(raw.daily as Record<string, unknown>)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue
        const b = sanitizeDailyBucket(v)
        if (b) ledger.daily[k] = b
      }
    }

    if (raw.hourly && typeof raw.hourly === 'object') {
      for (const [k, v] of Object.entries(raw.hourly as Record<string, unknown>)) {
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(k)) continue
        const b = sanitizeHourlyBucket(v)
        if (b) ledger.hourly[k] = b
      }
    }

    if (Array.isArray(raw.hourOfDay) && raw.hourOfDay.length === 24) {
      ledger.hourOfDay = raw.hourOfDay.map(v => nonNegInt(v))
    }

    if (raw.models && typeof raw.models === 'object') {
      for (const [k, v] of Object.entries(raw.models as Record<string, unknown>)) {
        const label = normalizeModelLabel(k)
        const b = sanitizeDailyBucket(v)
        if (b) ledger.models[label] = b
      }
    }

    if (raw.sessionWatermarks && typeof raw.sessionWatermarks === 'object') {
      for (const [sid, wm] of Object.entries(raw.sessionWatermarks as Record<string, unknown>)) {
        if (!sid || !wm || typeof wm !== 'object') continue
        const w = wm as Record<string, unknown>
        const countedTurns = nonNegInt(w.countedTurns)
        const eventCount = w.eventCount !== undefined ? nonNegInt(w.eventCount) : undefined
        ledger.sessionWatermarks[sid] = {
          countedTurns,
          ...(eventCount !== undefined ? { eventCount } : {}),
        }
      }
    }

    pruneLedgerBuckets(ledger)
    return ledger
  } catch {
    return createEmptyLedger(defaultTokenizer)
  }
}

export function savePersistedLedger(filePath: string | undefined, ledger: PersistedTokenLedger): void {
  if (!filePath) return
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    pruneLedgerBuckets(ledger)
    writeFileAtomic.sync(filePath, JSON.stringify(ledger, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    })
  } catch {
    // Best-effort ledger persistence; ignore transient disk errors.
  }
}

function hasGeminiReplayMarker(msgObj: Record<string, unknown> | undefined): boolean {
  if (!msgObj) return false
  const source = msgObj.source && typeof msgObj.source === 'object'
    ? msgObj.source as Record<string, unknown>
    : undefined
  const replay = source?.replayState && typeof source.replayState === 'object'
    ? source.replayState as Record<string, unknown>
    : undefined
  const resp = replay?.response && typeof replay.response === 'object'
    ? replay.response as Record<string, unknown>
    : undefined
  return typeof resp?.geminiChatId === 'string' && resp.geminiChatId.length > 0
}

function extractReasoningTokensFromBlocks(content: unknown): number {
  if (!Array.isArray(content)) return 0
  let reasoning = 0
  for (const b of content as ContentBlock[]) {
    if (b && typeof b === 'object' && b.type === 'reasoning' && typeof b.text === 'string' && b.text) {
      reasoning += estimateMessageTokens({ role: 'assistant', content: b.text })
    }
  }
  return reasoning
}

function extractUsageFromEventData(data: Record<string, unknown>): Record<string, unknown> | undefined {
  if (data.usage && typeof data.usage === 'object') {
    return data.usage as Record<string, unknown>
  }
  if (Array.isArray(data.stream)) {
    for (let i = data.stream.length - 1; i >= 0; i--) {
      const chunk = data.stream[i]
      if (chunk && typeof chunk === 'object') {
        const c = chunk as Record<string, unknown>
        if (c.type === 'usage' && c.usage && typeof c.usage === 'object') {
          return c.usage as Record<string, unknown>
        }
      }
    }
  }
  return undefined
}

/**
 * Extract completed Gemini turn token usage records from a single DSH session's own events
 * (caller passes the slice starting at `handle.inheritedEventCount` so forked sessions never
 * double-count parent history).
 */
export function extractGeminiTurnsFromSessionEvents(
  events: readonly SessionEventLike[],
  targetProvider = 'gemini-desktop',
): ExtractedSessionTurnUsage[] {
  let activeProvider: string | undefined
  let activeModel: string | undefined

  interface TurnAcc {
    turn: number
    timestampMs: number
    model: string
    reportedSteps: Map<number, DailyTokenBucket>
    nextImplicitStep: number
    fallbackInputTokens: number
    fallbackOutputTokens: number
    fallbackReasoningTokens: number
    sawGeminiAssistant: boolean
  }

  const turnsByNum = new Map<number, TurnAcc>()
  let currentTurnNum = 0

  const ensureTurnAcc = (turn: number, timeMs: number, model: string): TurnAcc => {
    let acc = turnsByNum.get(turn)
    if (!acc) {
      acc = {
        turn,
        timestampMs: timeMs,
        model,
        reportedSteps: new Map(),
        nextImplicitStep: 1,
        fallbackInputTokens: 0,
        fallbackOutputTokens: 0,
        fallbackReasoningTokens: 0,
        sawGeminiAssistant: false,
      }
      turnsByNum.set(turn, acc)
    } else {
      if (timeMs > acc.timestampMs) acc.timestampMs = timeMs
      if (model && model !== 'Gemini') acc.model = model
    }
    return acc
  }

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    const timeMs = typeof ev.time === 'number' && Number.isFinite(ev.time) && ev.time > 0 ? ev.time : 0
    const data = ev.data && typeof ev.data === 'object' ? ev.data as Record<string, unknown> : undefined

    if (ev.type === 'turn/start' && data && typeof data.turn === 'number') {
      currentTurnNum = data.turn
      continue
    }

    if (ev.type === 'request/header' && data) {
      const header = data.header && typeof data.header === 'object'
        ? data.header as Record<string, unknown>
        : undefined
      const cfg = header?.config && typeof header.config === 'object'
        ? header.config as Record<string, unknown>
        : undefined
      if (typeof cfg?.provider === 'string') activeProvider = cfg.provider
      if (typeof cfg?.model === 'string') activeModel = cfg.model
      continue
    }

    if (ev.type === 'request/context' && data) {
      if (typeof data.provider === 'string') activeProvider = data.provider
      if (typeof data.model === 'string') activeModel = data.model
      continue
    }

    if (ev.type === 'user/message' && data && activeProvider === targetProvider && currentTurnNum > 0 && timeMs > 0) {
      const acc = ensureTurnAcc(currentTurnNum, timeMs, normalizeModelLabel(activeModel))
      acc.fallbackInputTokens += estimateMessageTokens({
        role: 'user',
        content: (data.content as RequestMessage['content']) ?? '',
      })
      continue
    }

    if ((ev.type === 'assistant/message' || ev.type === 'assistant/attempt') && data) {
      const msgObj = data.message && typeof data.message === 'object'
        ? data.message as Record<string, unknown>
        : undefined
      const srcObj = msgObj?.source && typeof msgObj.source === 'object'
        ? msgObj.source as Record<string, unknown>
        : undefined
      const msgProvider = typeof srcObj?.provider === 'string' ? srcObj.provider : activeProvider
      const isGemini = msgProvider === targetProvider || hasGeminiReplayMarker(msgObj)
      if (!isGemini || timeMs <= 0) continue

      const turnNum = typeof data.turn === 'number' ? data.turn : (currentTurnNum || 1)
      const modelLabel = normalizeModelLabel(
        typeof srcObj?.model === 'string' ? srcObj.model : activeModel,
      )
      const acc = ensureTurnAcc(turnNum, timeMs, modelLabel)
      acc.sawGeminiAssistant = true

      const rawUsage = extractUsageFromEventData(data)
      if (rawUsage) {
        const inTok = nonNegInt(rawUsage.inputTokens)
        const cacheTok = nonNegInt(rawUsage.cacheReadTokens)
        const outTok = nonNegInt(rawUsage.outputTokens)
        const reasonTok = nonNegInt(rawUsage.reasoningTokens)
        const totTok = nonNegInt(rawUsage.totalTokens) || (inTok + cacheTok + outTok)
        // Skip synthetic 0-token auxiliary responses (e.g. compaction / title generation).
        if (totTok > 0 || inTok > 0 || outTok > 0) {
          // Each step in a multi-step tool-calling turn is an independent LLM forward pass;
          // deduplicate by step (attempt -> message replacement) and sum across steps.
          const stepKey = typeof data.step === 'number' && Number.isFinite(data.step)
            ? data.step
            : acc.nextImplicitStep++
          acc.reportedSteps.set(stepKey, {
            turns: 1,
            inputTokens: inTok,
            cacheReadTokens: cacheTok,
            outputTokens: outTok,
            reasoningTokens: reasonTok,
            totalTokens: totTok,
          })
        }
      } else if (ev.type === 'assistant/message' && msgObj && hasGeminiReplayMarker(msgObj)) {
        const msgEst = estimateMessageTokens({
          role: 'assistant',
          content: (msgObj.content as RequestMessage['content']) ?? [],
        })
        acc.fallbackOutputTokens += msgEst
        acc.fallbackReasoningTokens += extractReasoningTokensFromBlocks(msgObj.content)
      }
    }
  }

  const ordered = [...turnsByNum.values()].sort((a, b) => a.turn - b.turn || a.timestampMs - b.timestampMs)
  const results: ExtractedSessionTurnUsage[] = []
  for (const acc of ordered) {
    if (!acc.sawGeminiAssistant || acc.timestampMs <= 0) continue
    if (acc.reportedSteps.size > 0) {
      let inputTokens = 0
      let cacheReadTokens = 0
      let outputTokens = 0
      let reasoningTokens = 0
      let totalTokens = 0
      for (const s of acc.reportedSteps.values()) {
        inputTokens += s.inputTokens
        cacheReadTokens += s.cacheReadTokens
        outputTokens += s.outputTokens
        reasoningTokens += s.reasoningTokens
        totalTokens += s.totalTokens
      }
      if (totalTokens <= 0) continue
      results.push({
        turn: acc.turn,
        timestampMs: acc.timestampMs,
        model: acc.model,
        usage: {
          inputTokens,
          outputTokens,
          totalTokens,
          ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
        },
      })
    } else if (acc.fallbackOutputTokens > 0) {
      const inTok = Math.max(8, acc.fallbackInputTokens)
      const outTok = acc.fallbackOutputTokens
      const reasonTok = Math.min(outTok, acc.fallbackReasoningTokens)
      results.push({
        turn: acc.turn,
        timestampMs: acc.timestampMs,
        model: acc.model,
        usage: {
          inputTokens: inTok,
          outputTokens: outTok,
          totalTokens: inTok + outTok,
          ...(reasonTok > 0 ? { reasoningTokens: reasonTok } : {}),
        },
      })
    }
  }
  return results
}

export interface BackfillTargetTracker {
  readonly resetAtMs: number
  readonly resetEpoch: number
  getSessionWatermark(sessionId: string): SessionBackfillWatermark | undefined
  getLiveTurnsInProcess?(sessionId: string): number
  ingestBackfilledSession(
    sessionId: string,
    newTurns: readonly ExtractedSessionTurnUsage[],
    watermark: SessionBackfillWatermark,
  ): void
  flush(): void
}

/**
 * Scan stored DSH sessions via `ctx.sessionPersistence` and backfill any historical
 * Gemini turns that completed before `maxTimestampMs` and after `tracker.resetAtMs`.
 */
export async function backfillFromSessionPersistence(
  tracker: BackfillTargetTracker,
  persistence: SessionPersistenceLike | undefined,
  targetProvider: string,
  maxTimestampMs: number,
  isDisposed?: () => boolean,
): Promise<{ scannedSessions: number; importedTurns: number }> {
  if (!persistence || typeof persistence.list !== 'function' || typeof persistence.open !== 'function') {
    return { scannedSessions: 0, importedTurns: 0 }
  }

  const startEpoch = tracker.resetEpoch
  const isStaleEpoch = () => tracker.resetEpoch !== startEpoch

  let snapshots: readonly { header: { id: string }; eventCount?: number }[]
  try {
    snapshots = await persistence.list()
  } catch {
    return { scannedSessions: 0, importedTurns: 0 }
  }
  if (isDisposed?.() || isStaleEpoch()) {
    return { scannedSessions: 0, importedTurns: 0 }
  }

  let scannedSessions = 0
  let importedTurns = 0
  let dirty = false

  for (const snap of snapshots) {
    if (isDisposed?.() || isStaleEpoch()) break
    const sid = snap?.header?.id ? String(snap.header.id) : ''
    if (!sid) continue

    const prevWm = tracker.getSessionWatermark(sid)
    if (
      prevWm
      && typeof snap.eventCount === 'number'
      && prevWm.eventCount === snap.eventCount
    ) {
      continue
    }

    let handle: Awaited<ReturnType<SessionPersistenceLike['open']>> | undefined
    try {
      handle = await persistence.open(sid, 'read')
      if (isDisposed?.() || isStaleEpoch()) break
      const offset = typeof handle.inheritedEventCount === 'number' && handle.inheritedEventCount > 0
        ? handle.inheritedEventCount
        : 0
      const readRes = await handle.read(offset)
      if (isDisposed?.() || isStaleEpoch()) break
      const events = Array.isArray(readRes?.events) ? readRes.events : []
      scannedSessions += 1

      const allTurns = extractGeminiTurnsFromSessionEvents(events, targetProvider)
      const eligible = allTurns.filter(
        t => t.timestampMs > tracker.resetAtMs && t.timestampMs < maxTimestampMs,
      )
      const liveInProc = tracker.getLiveTurnsInProcess?.(sid) ?? 0
      const preProcessCounted = Math.max(0, (prevWm?.countedTurns ?? 0) - liveInProc)
      const missing = eligible.length > preProcessCounted ? eligible.slice(preProcessCounted) : []
      const nextCounted = Math.max(preProcessCounted, eligible.length) + liveInProc
      const totalLogicalEvents = offset + events.length
      const nextEventCount = typeof snap.eventCount === 'number' ? snap.eventCount : totalLogicalEvents

      if (missing.length > 0 || !prevWm || prevWm.eventCount !== nextEventCount || prevWm.countedTurns !== nextCounted) {
        if (isDisposed?.() || isStaleEpoch()) break
        tracker.ingestBackfilledSession(sid, missing, {
          countedTurns: nextCounted,
          eventCount: nextEventCount,
        })
        importedTurns += missing.length
        dirty = true
      }
    } catch {
      // Ignore corrupt, migrating, or concurrently deleted sessions fail-open.
    } finally {
      if (handle && typeof handle.close === 'function') {
        await handle.close().catch(() => undefined)
      }
    }
  }

  if (dirty && !isStaleEpoch()) {
    tracker.flush()
  }
  return { scannedSessions, importedTurns }
}
