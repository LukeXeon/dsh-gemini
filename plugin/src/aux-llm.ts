import type { DshLlmServiceLike, GenerateOptions, RequestMessage } from './dsh-types.js'
import {
  DEFAULT_OPENCODE_FREE_MODELS,
  extractPostThinkContent,
  fetchOpenCodeFreeCatalog,
  findLocalBunExecutable,
  runOpenCodeBunCompletion,
} from './opencode-free.js'

export interface FreeAuxEndpoint {
  readonly name: string
  readonly url: string
  readonly model: string
  readonly headers?: Readonly<Record<string, string>>
  readonly stream?: boolean
  readonly maxTokens?: number
}

export interface OpenCodeRunnerOverride {
  isAvailable(): boolean
  getModels(): readonly string[]
  complete(input: {
    model: string
    messages: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>
    maxTokens: number
    temperature?: number
    sessionSeed: string
    singleLineStop: boolean
    signal: AbortSignal
  }): Promise<{
    status: number
    retryAfterMs?: number
    text?: string
    rawErrorBody?: string
  }>
}

export interface FreeAuxClientOptions {
  /** Explicit endpoint override (used by deterministic offline unit tests). */
  readonly endpoints?: readonly FreeAuxEndpoint[]
  readonly endpointTimeoutMs?: number
  readonly hedgeDelayMs?: number
  readonly hostLlm?: DshLlmServiceLike
  readonly selfProvider?: string
  readonly kiloBaseUrl?: string
  readonly pollinationsUrl?: string
  readonly openCodeRunner?: OpenCodeRunnerOverride
}

const DEFAULT_KILO_BASE_URL = 'https://ai-gateway.kilo.ai/api/v1'
const DEFAULT_POLLINATIONS_URL = 'https://text.pollinations.ai/openai'

const KILO_HEADERS: Readonly<Record<string, string>> = {
  'user-agent': 'dsh-gemini',
  'http-referer': 'https://kilo.ai/',
  'x-title': 'DSH Gemini',
}

const DEFAULT_KILO_FREE_MODELS: readonly string[] = [
  'kilo-auto/free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'nvidia/nemotron-3.5-super-vl:free',
]

/**
 * Direct keyless HTTP endpoints (Kilo AI public free pool + Pollinations).
 * Dead `g4f.space` 402 endpoints are permanently excluded.
 */
export const DEFAULT_FREE_AUX_ENDPOINTS: readonly FreeAuxEndpoint[] = [
  ...DEFAULT_KILO_FREE_MODELS.map(model => ({
    name: `kilo:${model}`,
    url: `${DEFAULT_KILO_BASE_URL}/chat/completions`,
    model,
    headers: KILO_HEADERS,
    stream: true,
    maxTokens: 1_500,
  })),
  {
    name: 'pollinations-openai',
    url: DEFAULT_POLLINATIONS_URL,
    model: 'openai',
    stream: false,
    maxTokens: 256,
  },
]

const HOST_FREE_PROVIDER_IDS = ['our-free-model'] as const
const HOST_PREFERRED_MODEL_SUBSTRINGS = [
  'deepseek-v4.1-flash-free',
  'mimo-v2.6-flash-free',
  'hy4-flash-free',
  'nemotron-3.5-lightning',
  'kilo-auto/free',
  'big-pickle',
  'flash',
] as const

const CATALOG_REFRESH_TTL_MS = 15 * 60 * 1_000
const COOLDOWN_RATE_LIMIT_MS = 45_000
const COOLDOWN_TRANSIENT_MS = 30_000
const COOLDOWN_PERMANENT_MS = 10 * 60 * 1_000
const MAX_COOLDOWN_MS = 10 * 60 * 1_000

function extractPlainText(msg: RequestMessage): string {
  if (typeof msg.content === 'string') return msg.content.trim()
  if (!Array.isArray(msg.content)) return ''
  const parts: string[] = []
  for (const block of msg.content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

function buildOpenAiMessages(
  system: string | undefined,
  messages: readonly RequestMessage[],
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const out: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = []
  if (system && system.trim().length > 0) {
    out.push({ role: 'system', content: system.trim() })
  }
  for (const m of messages) {
    if (!m) continue
    const text = extractPlainText(m)
    if (!text) continue
    if (m.role === 'system' || m.role === 'developer') {
      out.push({ role: 'system', content: text })
    } else if (m.role === 'assistant') {
      out.push({ role: 'assistant', content: text })
    } else if (m.role === 'user') {
      out.push({ role: 'user', content: text })
    }
  }
  return out
}

/**
 * Normalize and validate model completion output, stripping `<think>...</think>`
 * blocks and title wrappers/quotes so raw chain-of-thought or HTML error pages
 * never leak into DSH session titles.
 */
export function sanitizeAuxiliaryOutput(rawText: string, purpose: string | undefined): string | undefined {
  const postThink = extractPostThinkContent(rawText)
  if (postThink === null) return undefined
  const trimmed = postThink.trim()
  if (!trimmed) return undefined
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) return undefined

  if (purpose !== 'session-title') {
    return trimmed
  }

  const firstLine = trimmed
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0) ?? ''
  if (!firstLine) return undefined

  let cleaned = firstLine
    .replace(/^(?:session\s+title|title|会话标题|标题)\s*[:：\-—]\s*/i, '')
    .trim()

  for (let pass = 0; pass < 3; pass++) {
    const prev = cleaned
    cleaned = cleaned
      .replace(/^\*{1,3}(.+?)\*{1,3}$/u, '$1')
      .replace(/^`+([^`]+)`+$/u, '$1')
      .replace(/^["'“”‘’「」『』《》【】]+(.+?)["'“”‘’「」『』《》【】]+$/u, '$1')
      .trim()
    if (cleaned === prev) break
  }

  cleaned = cleaned.replace(/[。.;；]+$/u, '').replace(/\s+/g, ' ').trim()
  if (!cleaned || /^<!doctype|^<html/i.test(cleaned)) return undefined
  return cleaned
}

function parseCompletionText(rawBody: string, contentType: string | null, purpose: string | undefined): string | undefined {
  const trimmed = rawBody.trim()
  if (!trimmed) return undefined
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) return undefined

  // Handle SSE payload even if server returned a non-SSE content-type.
  if (contentType?.includes('text/event-stream') || /^data:\s*/m.test(trimmed)) {
    let assembled = ''
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const parsed = JSON.parse(payload) as {
          error?: unknown
          choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>
        }
        if (parsed.error) return undefined
        const piece = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content
        if (typeof piece === 'string') assembled += piece
      } catch {
        // Ignore partial line.
      }
    }
    return sanitizeAuxiliaryOutput(assembled, purpose)
  }

  if (!contentType || contentType.includes('json') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        choices?: Array<{ message?: { content?: unknown }; text?: unknown }>
        error?: unknown
      }
      if (parsed.error) return undefined
      const first = parsed.choices?.[0]
      const msgContent = first?.message?.content
      if (typeof msgContent === 'string' && msgContent.trim().length > 0) {
        return sanitizeAuxiliaryOutput(msgContent, purpose)
      }
      if (typeof first?.text === 'string' && first.text.trim().length > 0) {
        return sanitizeAuxiliaryOutput(first.text, purpose)
      }
      return undefined
    } catch {
      if (contentType?.includes('json')) return undefined
    }
  }

  return sanitizeAuxiliaryOutput(trimmed, purpose)
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_.-]/.test(ch))
}

function truncateAtWordBoundary(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input
  if (!isAsciiWordChar(input[maxLen - 1]) || !isAsciiWordChar(input[maxLen])) {
    return input.slice(0, maxLen).trim()
  }
  let wordStart = maxLen - 1
  while (wordStart > 0 && isAsciiWordChar(input[wordStart - 1])) {
    wordStart--
  }
  let wordEnd = maxLen
  while (wordEnd < input.length && isAsciiWordChar(input[wordEnd])) {
    wordEnd++
  }
  if (wordEnd <= maxLen + 6) {
    return input.slice(0, wordEnd).trim()
  }
  if (wordStart > 0) {
    return input.slice(0, wordStart).trim()
  }
  return input.slice(0, maxLen).trim()
}

/**
 * Smart zero-latency local title extractor used as the final guarantee when all
 * online free lanes are unreachable, ensuring `session-title` never fails or
 * chops English identifiers / git hashes mid-token.
 */
export function deriveFallbackSessionTitle(messages: readonly RequestMessage[]): string {
  let candidate = ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const raw = extractPlainText(m)
    if (!raw) continue

    const jsonIdx = raw.indexOf('[{')
    if (jsonIdx >= 0) {
      try {
        const arr = JSON.parse(raw.slice(jsonIdx)) as Array<{ text?: unknown }>
        if (Array.isArray(arr)) {
          for (let j = arr.length - 1; j >= 0; j--) {
            const t = arr[j]?.text
            if (typeof t === 'string' && t.trim().length > 0) {
              candidate = t.trim()
              break
            }
          }
        }
      } catch {
        // Fall back to raw message text below.
      }
    }
    if (!candidate) {
      candidate = raw
    }
    if (candidate) break
  }

  const cleaned = candidate
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/^\[(?:DSH|GCode)\s+sid=[^\]]*\]\s*/gim, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    // Compress 12..40-char hexadecimal commit SHAs into readable 7-char short SHAs.
    .replace(/(?<![0-9A-Za-z])([0-9a-fA-F]{7})[0-9a-fA-F]{5,33}(?![0-9A-Za-z])/g, '$1')
    // Compress deep POSIX paths (/a/b/c/foo.ts) into their basename (foo.ts).
    .replace(/(?:\/[\w.-]+){2,}\/([\w.-]+)/g, '$1')
    .replace(/^[#>*\-\d.\s]+/gm, ' ')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0) ?? ''

  const clause = (cleaned.split(/[。！？!?；;\n]/)[0] ?? cleaned)
    .replace(/[\s"'“”‘’【】[\]()（）]+/g, ' ')
    .trim()

  if (!clause) return 'New Session'

  const hasCjk = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(clause)
  if (hasCjk) {
    const compact = clause.replace(/\s+/g, ' ').trim()
    return truncateAtWordBoundary(compact, 24) || 'New Session'
  }

  const words = clause.split(/\s+/).filter(Boolean).slice(0, 7).join(' ')
  return truncateAtWordBoundary(words, 48) || 'New Session'
}

export type AuxCompletionOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly aborted: boolean; readonly message: string }

interface CandidateFailure {
  readonly status?: number
  readonly retryAfterMs?: number
  readonly message: string
}

type AuxCandidate =
  | {
    readonly key: string
    readonly lane: 'opencode'
    readonly model: string
  }
  | {
    readonly key: string
    readonly lane: 'http'
    readonly upstream: 'kilo' | 'pollinations' | 'custom'
    readonly endpoint: FreeAuxEndpoint
  }

function isEligibleKiloFreeModel(entry: {
  id?: unknown
  isFree?: unknown
  architecture?: { modality?: unknown; output_modalities?: unknown }
}): string | null {
  const id = typeof entry.id === 'string' ? entry.id.trim() : ''
  if (!id || entry.isFree !== true) return null
  const lower = id.toLowerCase()
  if (
    lower.includes('toolcall')
    || lower.includes('lyria')
    || lower.includes('embed')
    || lower.includes('whisper')
    || lower.includes('tts')
    || lower.includes('diffusion')
  ) {
    return null
  }
  if (Array.isArray(entry.architecture?.output_modalities)) {
    const outs = entry.architecture.output_modalities
    if (outs.length > 0 && !outs.includes('text')) return null
  }
  return id
}

function cooldownDurationForFailure(failure: CandidateFailure): number {
  if (typeof failure.retryAfterMs === 'number' && failure.retryAfterMs > 0) {
    return Math.min(Math.max(failure.retryAfterMs, 5_000), MAX_COOLDOWN_MS)
  }
  const st = failure.status
  if (st === 402 || st === 429) return COOLDOWN_RATE_LIMIT_MS
  if (st === 400 || st === 401 || st === 403 || st === 404 || st === 410 || st === 422) {
    return COOLDOWN_PERMANENT_MS
  }
  return COOLDOWN_TRANSIENT_MS
}

async function readHttpCompletionStream(
  res: Response,
  purpose: string | undefined,
  singleLineStop: boolean,
  abortFetch: () => void,
): Promise<string | undefined> {
  const contentType = res.headers.get('content-type')
  if (!res.body) {
    const raw = await res.text()
    return parseCompletionText(raw, contentType, purpose)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let rawAll = ''
  let sseBuffer = ''
  let assembled = ''
  let sawSseFrame = false

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const chunkText = decoder.decode(value, { stream: true })
      rawAll += chunkText
      sseBuffer += chunkText

      let nlIdx: number
      while ((nlIdx = sseBuffer.indexOf('\n')) >= 0) {
        const line = sseBuffer.slice(0, nlIdx).trim()
        sseBuffer = sseBuffer.slice(nlIdx + 1)
        if (!line || line.startsWith(':')) continue
        if (!line.startsWith('data:')) continue
        sawSseFrame = true
        const payload = line.slice(5).trim()
        if (!payload) continue
        if (payload === '[DONE]') {
          return sanitizeAuxiliaryOutput(assembled, purpose)
        }
        try {
          const parsed = JSON.parse(payload) as {
            error?: unknown
            choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>
          }
          if (parsed.error) return undefined
          const piece = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content
          if (typeof piece === 'string' && piece.length > 0) {
            assembled += piece
            if (singleLineStop) {
              const postThink = extractPostThinkContent(assembled)
              if (postThink !== null) {
                const br = postThink.search(/\r?\n/)
                if (br > 0) {
                  const early = sanitizeAuxiliaryOutput(postThink.slice(0, br), purpose)
                  if (early) {
                    abortFetch()
                    return early
                  }
                }
              }
            }
          }
        } catch {
          // Ignore partial or non-JSON line.
        }
      }
    }
    rawAll += decoder.decode()
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Ignore already-released reader.
    }
  }

  if (sawSseFrame) {
    return sanitizeAuxiliaryOutput(assembled, purpose)
  }
  return parseCompletionText(rawAll, contentType, purpose)
}

/**
 * Fully automatic zero-config multi-tier auxiliary LLM router:
 *   L1: Mounted zero-key free DSH provider (`our-free-model` via `ctx.llm`)
 *   L2: OpenCode v2 keyless free lane (via local `bun` TLS transport)
 *   L3: Kilo AI public keyless free pool (`ai-gateway.kilo.ai`, dynamic catalog + streaming)
 *   L4: Pollinations keyless endpoint (with 45s rate-limit cooldown)
 *   L5: Smart word-boundary local fallback for `session-title`
 *
 * Includes health promotion, per-candidate cooldowns, and staggered cross-upstream
 * hedging so one slow or rate-limited upstream never stalls title generation.
 */
export class FreeAuxClient {
  private readonly customEndpoints: FreeAuxEndpoint[] | undefined
  private readonly endpointTimeoutMs: number
  private readonly hedgeDelayMs: number
  private readonly hostLlm: DshLlmServiceLike | undefined
  private readonly selfProvider: string
  private readonly kiloBaseUrl: string
  private readonly pollinationsUrl: string
  private readonly openCodeRunner: OpenCodeRunnerOverride | undefined

  private readonly cooldownUntil = new Map<string, number>()
  private promotedKey: string | null = null

  private kiloModels: string[] = [...DEFAULT_KILO_FREE_MODELS]
  private kiloCatalogETag: string | null = null
  private kiloCatalogFetchedAt = 0
  private kiloCatalogInFlight: Promise<void> | null = null

  private openCodeModels: string[] = [...DEFAULT_OPENCODE_FREE_MODELS]
  private openCodeCatalogFetchedAt = 0
  private openCodeCatalogInFlight: Promise<void> | null = null

  private hostModelsCache: { provider: string; models: string[]; at: number } | null = null

  constructor(options: FreeAuxClientOptions = {}) {
    this.customEndpoints = options.endpoints ? [...options.endpoints] : undefined
    this.endpointTimeoutMs = options.endpointTimeoutMs ?? (options.endpoints ? 3_500 : 8_000)
    this.hedgeDelayMs = options.hedgeDelayMs ?? (options.endpoints ? 0 : 2_400)
    this.hostLlm = options.hostLlm
    this.selfProvider = options.selfProvider ?? 'gemini-desktop'
    this.kiloBaseUrl = (options.kiloBaseUrl ?? DEFAULT_KILO_BASE_URL).replace(/\/+$/, '')
    this.pollinationsUrl = options.pollinationsUrl ?? DEFAULT_POLLINATIONS_URL
    this.openCodeRunner = options.openCodeRunner
  }

  async complete(options: GenerateOptions): Promise<AuxCompletionOutcome> {
    if (options.signal?.aborted) {
      return { ok: false, aborted: true, message: 'Aborted by user' }
    }

    // Tier 1: Borrow an already-mounted zero-key free provider plugin on `ctx.llm` (e.g. `our-free-model`).
    const hostResult = await this.tryHostFreePlugin(options)
    if (hostResult) {
      return { ok: true, text: hostResult }
    }
    if (options.signal?.aborted) {
      return { ok: false, aborted: true, message: 'Aborted by user' }
    }

    const openAiMessages = buildOpenAiMessages(options.system, options.messages)
    const singleLineStop = options.purpose === 'session-title'

    // Explicit endpoint override mode (used by deterministic offline unit tests).
    if (this.customEndpoints !== undefined) {
      return this.completeWithCustomEndpoints(options, openAiMessages, singleLineStop)
    }

    // Trigger non-blocking catalog refreshes in background when stale.
    this.maybeRefreshCatalogsInBackground()

    const candidates = this.buildProductionCandidates()
    const raceOutcome = await this.runHedgedCandidates(
      candidates,
      options,
      openAiMessages,
      singleLineStop,
    )
    if (raceOutcome.ok) {
      return raceOutcome
    }
    if (raceOutcome.aborted || options.signal?.aborted) {
      return { ok: false, aborted: true, message: 'Aborted by user' }
    }

    // Tier 5: Deterministic zero-latency local fallback when all online free tiers fail.
    if (options.purpose === 'session-title') {
      return { ok: true, text: deriveFallbackSessionTitle(options.messages) }
    }

    return raceOutcome
  }

  private async tryHostFreePlugin(options: GenerateOptions): Promise<string | undefined> {
    const llm = this.hostLlm
    if (!llm?.listProviders || !llm.listModels || !llm.stream) return undefined

    let providers: readonly { id: string }[]
    try {
      providers = llm.listProviders()
    } catch {
      return undefined
    }

    const freeProvider = providers.find(
      p => p.id !== this.selfProvider && (HOST_FREE_PROVIDER_IDS as readonly string[]).includes(p.id),
    )?.id
    if (!freeProvider) return undefined

    const now = Date.now()
    const providerCooldown = this.cooldownUntil.get(`host:${freeProvider}`) ?? 0
    if (providerCooldown > now) return undefined

    let modelIds: string[] = []
    if (this.hostModelsCache && this.hostModelsCache.provider === freeProvider && now - this.hostModelsCache.at < 60_000) {
      modelIds = this.hostModelsCache.models
    } else {
      try {
        const listed = await llm.listModels(freeProvider)
        modelIds = listed.map(m => m.id).filter(Boolean)
        this.hostModelsCache = { provider: freeProvider, models: modelIds, at: now }
      } catch {
        this.cooldownUntil.set(`host:${freeProvider}`, now + COOLDOWN_TRANSIENT_MS)
        return undefined
      }
    }
    if (modelIds.length === 0) return undefined

    const ordered = [...modelIds].sort((a, b) => {
      const rank = (id: string) => {
        const lower = id.toLowerCase()
        const idx = HOST_PREFERRED_MODEL_SUBSTRINGS.findIndex(sub => lower.includes(sub))
        return idx >= 0 ? idx : HOST_PREFERRED_MODEL_SUBSTRINGS.length
      }
      return rank(a) - rank(b)
    })

    const singleLineStop = options.purpose === 'session-title'
    for (const model of ordered.slice(0, 2)) {
      const key = `host:${freeProvider}:${model}`
      if ((this.cooldownUntil.get(key) ?? 0) > Date.now()) continue

      const attemptAbort = new AbortController()
      const timeoutSig = AbortSignal.timeout(this.endpointTimeoutMs)
      const combinedSig = options.signal
        ? AbortSignal.any([options.signal, timeoutSig, attemptAbort.signal])
        : AbortSignal.any([timeoutSig, attemptAbort.signal])

      let assembled = ''
      let failed = false
      try {
        const stream = llm.stream({
          provider: freeProvider,
          model,
          messages: options.messages,
          ...(options.system !== undefined ? { system: options.system } : {}),
          ...(options.tools !== undefined ? { tools: options.tools } : {}),
          ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
          maxTokens: singleLineStop ? 512 : Math.min(Math.max(options.maxTokens ?? 512, 64), 2_048),
          ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
          ...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
          signal: combinedSig,
        })

        for await (const chunk of stream) {
          if (chunk.type === 'text-delta') {
            assembled += chunk.text
            if (singleLineStop) {
              const postThink = extractPostThinkContent(assembled)
              if (postThink !== null) {
                const br = postThink.search(/\r?\n/)
                if (br > 0) {
                  const early = sanitizeAuxiliaryOutput(postThink.slice(0, br), options.purpose)
                  if (early) {
                    attemptAbort.abort()
                    return early
                  }
                }
              }
            }
          } else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
            failed = true
            break
          }
        }
      } catch {
        failed = true
      }

      if (options.signal?.aborted) return undefined
      if (!failed) {
        const cleaned = sanitizeAuxiliaryOutput(assembled, options.purpose)
        if (cleaned) {
          this.cooldownUntil.delete(key)
          return cleaned
        }
      }
      this.cooldownUntil.set(key, Date.now() + COOLDOWN_TRANSIENT_MS)
    }

    return undefined
  }

  private async completeWithCustomEndpoints(
    options: GenerateOptions,
    openAiMessages: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    singleLineStop: boolean,
  ): Promise<AuxCompletionOutcome> {
    const endpoints = this.customEndpoints!
    let lastError = 'All free auxiliary model endpoints failed'

    if (endpoints.length > 0 && this.hedgeDelayMs > 0) {
      const candidates: AuxCandidate[] = endpoints.map(ep => ({
        key: `custom:${ep.name}:${ep.url}:${ep.model}`,
        lane: 'http',
        upstream: 'custom',
        endpoint: ep,
      }))
      const hedged = await this.runHedgedCandidates(candidates, options, openAiMessages, singleLineStop)
      if (hedged.ok) return hedged
      if (hedged.aborted || options.signal?.aborted) {
        return { ok: false, aborted: true, message: 'Aborted by user' }
      }
      lastError = hedged.message
    } else {
      const snapshot = [...endpoints]
      for (const ep of snapshot) {
        if (options.signal?.aborted) {
          return { ok: false, aborted: true, message: 'Aborted by user' }
        }
        const res = await this.executeHttpEndpoint(ep, options, openAiMessages, singleLineStop, options.signal)
        if (res.ok) {
          const idx = endpoints.indexOf(ep)
          if (idx > 0) {
            endpoints.splice(idx, 1)
            endpoints.unshift(ep)
          }
          return { ok: true, text: res.text }
        }
        if (options.signal?.aborted) {
          return { ok: false, aborted: true, message: 'Aborted by user' }
        }
        lastError = res.failure.message
      }
    }

    if (options.purpose === 'session-title') {
      return { ok: true, text: deriveFallbackSessionTitle(options.messages) }
    }
    return { ok: false, aborted: false, message: lastError }
  }

  private maybeRefreshCatalogsInBackground(): void {
    const now = Date.now()
    if (now - this.kiloCatalogFetchedAt >= CATALOG_REFRESH_TTL_MS && !this.kiloCatalogInFlight) {
      this.kiloCatalogInFlight = this.refreshKiloCatalog()
        .catch(() => undefined)
        .finally(() => {
          this.kiloCatalogInFlight = null
        })
    }

    const openCodeAvailable = this.openCodeRunner
      ? this.openCodeRunner.isAvailable()
      : findLocalBunExecutable() !== null
    if (
      openCodeAvailable
      && !this.openCodeRunner
      && now - this.openCodeCatalogFetchedAt >= CATALOG_REFRESH_TTL_MS
      && !this.openCodeCatalogInFlight
    ) {
      this.openCodeCatalogInFlight = fetchOpenCodeFreeCatalog()
        .then((models) => {
          if (models.length > 0) {
            this.openCodeModels = models
            this.openCodeCatalogFetchedAt = Date.now()
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.openCodeCatalogInFlight = null
        })
    }
  }

  private async refreshKiloCatalog(): Promise<void> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...KILO_HEADERS,
      ...(this.kiloCatalogETag ? { 'if-none-match': this.kiloCatalogETag } : {}),
    }
    const res = await fetch(`${this.kiloBaseUrl}/models`, {
      headers,
      signal: AbortSignal.timeout(6_000),
    })
    if (res.status === 304) {
      this.kiloCatalogFetchedAt = Date.now()
      return
    }
    if (!res.ok) return
    const etag = res.headers.get('etag')
    const payload = (await res.json()) as {
      data?: Array<{
        id?: unknown
        isFree?: unknown
        architecture?: { modality?: unknown; output_modalities?: unknown }
      }>
    }
    const merged = new Set<string>(DEFAULT_KILO_FREE_MODELS)
    for (const row of payload.data ?? []) {
      const id = isEligibleKiloFreeModel(row)
      if (id) merged.add(id)
    }
    if (merged.size > 0) {
      this.kiloModels = [...merged]
      if (etag) this.kiloCatalogETag = etag
      this.kiloCatalogFetchedAt = Date.now()
    }
  }

  private buildProductionCandidates(): AuxCandidate[] {
    const openCodeAvailable = this.openCodeRunner
      ? this.openCodeRunner.isAvailable()
      : findLocalBunExecutable() !== null
    const openCodeModels = this.openCodeRunner
      ? [...this.openCodeRunner.getModels()]
      : this.openCodeModels

    const openCodeList: AuxCandidate[] = openCodeAvailable
      ? openCodeModels.map(model => ({
        key: `opencode:${model}`,
        lane: 'opencode' as const,
        model,
      }))
      : []

    const kiloList: AuxCandidate[] = this.kiloModels.map(model => ({
      key: `kilo:${model}`,
      lane: 'http' as const,
      upstream: 'kilo' as const,
      endpoint: {
        name: `kilo:${model}`,
        url: `${this.kiloBaseUrl}/chat/completions`,
        model,
        headers: KILO_HEADERS,
        stream: true,
        maxTokens: 1_500,
      },
    }))

    const pollinationsCandidate: AuxCandidate = {
      key: 'pollinations:openai',
      lane: 'http',
      upstream: 'pollinations',
      endpoint: {
        name: 'pollinations-openai',
        url: this.pollinationsUrl,
        model: 'openai',
        stream: false,
        maxTokens: 256,
      },
    }

    // Interleave OpenCode and Kilo candidates so hedging immediately diversifies across independent upstreams.
    const interleaved: AuxCandidate[] = []
    const maxLen = Math.max(openCodeList.length, kiloList.length)
    for (let i = 0; i < maxLen; i++) {
      if (i < openCodeList.length) interleaved.push(openCodeList[i]!)
      if (i < kiloList.length) interleaved.push(kiloList[i]!)
      if (i === 1) interleaved.push(pollinationsCandidate)
    }
    if (maxLen <= 1) {
      interleaved.push(pollinationsCandidate)
    }

    if (this.promotedKey) {
      const idx = interleaved.findIndex(c => c.key === this.promotedKey)
      if (idx > 0) {
        const [promoted] = interleaved.splice(idx, 1)
        interleaved.unshift(promoted!)
      }
    }

    const now = Date.now()
    const ready = interleaved.filter(c => (this.cooldownUntil.get(c.key) ?? 0) <= now)
    if (ready.length >= 2) {
      return ready.slice(0, 6)
    }

    // If nearly everything is in cooldown, append the soonest-expiring cooled-down candidates as last resort.
    const cooling = interleaved
      .filter(c => (this.cooldownUntil.get(c.key) ?? 0) > now)
      .sort((a, b) => (this.cooldownUntil.get(a.key) ?? 0) - (this.cooldownUntil.get(b.key) ?? 0))
    return [...ready, ...cooling].slice(0, 5)
  }

  private async runHedgedCandidates(
    candidates: readonly AuxCandidate[],
    options: GenerateOptions,
    openAiMessages: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    singleLineStop: boolean,
  ): Promise<AuxCompletionOutcome> {
    if (candidates.length === 0) {
      return { ok: false, aborted: false, message: 'No free auxiliary candidates available' }
    }

    return new Promise<AuxCompletionOutcome>((resolve) => {
      let nextIndex = 0
      let inFlight = 0
      let settled = false
      let lastError = 'All free auxiliary model endpoints failed'
      const controllers = new Set<AbortController>()
      let hedgeTimer: ReturnType<typeof setTimeout> | null = null

      const clearHedgeTimer = () => {
        if (hedgeTimer) {
          clearTimeout(hedgeTimer)
          hedgeTimer = null
        }
      }

      const cleanupAll = () => {
        clearHedgeTimer()
        if (options.signal) {
          options.signal.removeEventListener('abort', onCallerAbort)
        }
        for (const ctrl of controllers) {
          ctrl.abort()
        }
        controllers.clear()
      }

      const finish = (outcome: AuxCompletionOutcome) => {
        if (settled) return
        settled = true
        cleanupAll()
        resolve(outcome)
      }

      const onCallerAbort = () => {
        finish({ ok: false, aborted: true, message: 'Aborted by user' })
      }
      if (options.signal) {
        if (options.signal.aborted) {
          onCallerAbort()
          return
        }
        options.signal.addEventListener('abort', onCallerAbort, { once: true })
      }

      const scheduleNextHedge = () => {
        clearHedgeTimer()
        if (settled || nextIndex >= candidates.length) return
        if (this.hedgeDelayMs <= 0) return
        hedgeTimer = setTimeout(() => {
          hedgeTimer = null
          if (!settled && nextIndex < candidates.length && inFlight < 3) {
            launchNext()
          }
        }, this.hedgeDelayMs)
        hedgeTimer.unref?.()
      }

      const launchNext = () => {
        if (settled) return
        if (nextIndex >= candidates.length) {
          if (inFlight === 0) {
            finish({ ok: false, aborted: Boolean(options.signal?.aborted), message: lastError })
          }
          return
        }

        const candidate = candidates[nextIndex++]!
        const ctrl = new AbortController()
        controllers.add(ctrl)
        inFlight += 1

        scheduleNextHedge()

        void this.executeCandidate(candidate, options, openAiMessages, singleLineStop, ctrl.signal)
          .then((result) => {
            controllers.delete(ctrl)
            inFlight -= 1
            if (settled) return

            if (result.ok) {
              this.cooldownUntil.delete(candidate.key)
              this.promotedKey = candidate.key
              finish({ ok: true, text: result.text })
              return
            }

            if (!options.signal?.aborted) {
              const cd = cooldownDurationForFailure(result.failure)
              this.cooldownUntil.set(candidate.key, Date.now() + cd)
              if (this.promotedKey === candidate.key) {
                this.promotedKey = null
              }
              lastError = result.failure.message
            }

            if (inFlight === 0 || nextIndex < candidates.length) {
              if (inFlight < 3 && nextIndex < candidates.length) {
                launchNext()
              } else if (inFlight === 0) {
                finish({
                  ok: false,
                  aborted: Boolean(options.signal?.aborted),
                  message: options.signal?.aborted ? 'Aborted by user' : lastError,
                })
              }
            }
          })
      }

      launchNext()
    })
  }

  private async executeCandidate(
    candidate: AuxCandidate,
    options: GenerateOptions,
    openAiMessages: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    singleLineStop: boolean,
    parentSignal: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; failure: CandidateFailure }> {
    if (candidate.lane === 'opencode') {
      return this.executeOpenCodeCandidate(candidate.model, options, openAiMessages, singleLineStop, parentSignal)
    }
    return this.executeHttpEndpoint(candidate.endpoint, options, openAiMessages, singleLineStop, parentSignal)
  }

  private async executeOpenCodeCandidate(
    model: string,
    options: GenerateOptions,
    openAiMessages: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    singleLineStop: boolean,
    parentSignal: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; failure: CandidateFailure }> {
    const timeoutSig = AbortSignal.timeout(this.endpointTimeoutMs)
    const signals = [timeoutSig, parentSignal, ...(options.signal ? [options.signal] : [])]
    const combinedSignal = AbortSignal.any(signals)
    const sessionSeed = options.sessionId ? `aux:${String(options.sessionId)}` : 'aux:global'
    const maxTokens = singleLineStop ? 512 : Math.min(Math.max(options.maxTokens ?? 512, 64), 2_048)

    try {
      const resp = this.openCodeRunner
        ? await this.openCodeRunner.complete({
          model,
          messages: openAiMessages,
          maxTokens,
          temperature: options.temperature,
          sessionSeed,
          singleLineStop,
          signal: combinedSignal,
        })
        : await runOpenCodeBunCompletion({
          model,
          messages: openAiMessages,
          maxTokens,
          temperature: options.temperature,
          sessionSeed,
          singleLineStop,
          signal: combinedSignal,
        })

      if (resp.status < 200 || resp.status >= 300) {
        return {
          ok: false,
          failure: {
            status: resp.status,
            retryAfterMs: resp.retryAfterMs,
            message: `opencode:${model} HTTP ${resp.status}`,
          },
        }
      }

      const cleaned = sanitizeAuxiliaryOutput(resp.text ?? '', options.purpose)
      if (!cleaned) {
        return {
          ok: false,
          failure: {
            message: `opencode:${model} returned empty completion`,
          },
        }
      }

      return { ok: true, text: cleaned }
    } catch (err: unknown) {
      return {
        ok: false,
        failure: {
          message: `opencode:${model}: ${err instanceof Error ? err.message : String(err)}`,
        },
      }
    }
  }

  private async executeHttpEndpoint(
    ep: FreeAuxEndpoint,
    options: GenerateOptions,
    openAiMessages: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    singleLineStop: boolean,
    parentSignal?: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; failure: CandidateFailure }> {
    const earlyAbort = new AbortController()
    const timeoutSignal = AbortSignal.timeout(this.endpointTimeoutMs)
    const signals = [
      timeoutSignal,
      earlyAbort.signal,
      ...(parentSignal ? [parentSignal] : []),
      ...(options.signal ? [options.signal] : []),
    ]
    const combinedSignal = AbortSignal.any(signals)

    const defaultCap = ep.maxTokens ?? 256
    const maxTokens = ep.maxTokens !== undefined
      ? ep.maxTokens
      : Math.min(Math.max(options.maxTokens ?? defaultCap, 16), 1_500)
    const useStream = ep.stream ?? false

    try {
      const res = await fetch(ep.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(useStream ? { accept: 'text/event-stream' } : {}),
          ...(ep.headers ?? {}),
        },
        body: JSON.stringify({
          model: ep.model,
          messages: openAiMessages,
          max_tokens: maxTokens,
          ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
          stream: useStream,
        }),
        signal: combinedSignal,
      })

      const retrySec = Number(res.headers.get('retry-after'))
      const retryAfterMs = Number.isFinite(retrySec) && retrySec > 0
        ? Math.trunc(retrySec * 1_000)
        : undefined

      if (!res.ok) {
        let statusHint = ''
        try {
          const errText = await res.text()
          if (errText.includes('FREE_LIMIT')) {
            const match = /Retry after (\d+)s/i.exec(errText)
            const parsedSec = match ? Number(match[1]) : NaN
            if (Number.isFinite(parsedSec) && parsedSec > 0) {
              return {
                ok: false,
                failure: {
                  status: res.status,
                  retryAfterMs: parsedSec * 1_000,
                  message: `${ep.name} HTTP ${res.status} (retry after ${parsedSec}s)`,
                },
              }
            }
          }
          statusHint = errText.slice(0, 80)
        } catch {
          // Ignore body read error on non-2xx.
        }
        return {
          ok: false,
          failure: {
            status: res.status,
            retryAfterMs,
            message: `${ep.name} HTTP ${res.status}${statusHint ? `: ${statusHint}` : ''}`,
          },
        }
      }

      const text = await readHttpCompletionStream(
        res,
        options.purpose,
        singleLineStop && useStream,
        () => earlyAbort.abort(),
      )
      if (!text) {
        return {
          ok: false,
          failure: {
            message: `${ep.name} returned empty completion`,
          },
        }
      }

      return { ok: true, text }
    } catch (err: unknown) {
      return {
        ok: false,
        failure: {
          message: `${ep.name}: ${err instanceof Error ? err.message : String(err)}`,
        },
      }
    }
  }
}
