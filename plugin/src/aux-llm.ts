import type { DshLlmServiceLike, GenerateOptions } from './dsh-types.js'
import {
  COOLDOWN_TRANSIENT_MS,
  DEFAULT_FREE_AUX_ENDPOINTS,
  DEFAULT_KILO_BASE_URL,
  DEFAULT_KILO_FREE_MODELS,
  DEFAULT_POLLINATIONS_URL,
  KILO_HEADERS,
  buildCompactionOpenAiMessages,
  cooldownDurationForFailure,
  isEligibleKiloFreeModel,
  readHttpCompletionStream,
  sanitizeCompactionOutput,
  type CandidateFailure,
  type FreeAuxEndpoint,
} from './aux-llm-http.js'
import {
  DEFAULT_OPENCODE_FREE_MODELS,
  fetchOpenCodeFreeCatalog,
  findLocalBunExecutable,
  runOpenCodeBunCompletion,
} from './opencode-free.js'

export { DEFAULT_FREE_AUX_ENDPOINTS, buildCompactionOpenAiMessages, sanitizeCompactionOutput, type FreeAuxEndpoint }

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
  readonly minOutputChars?: number
  readonly hostLlm?: DshLlmServiceLike
  readonly selfProvider?: string
  readonly kiloBaseUrl?: string
  readonly pollinationsUrl?: string
  readonly openCodeRunner?: OpenCodeRunnerOverride
}

export type AuxCompletionOutcome =
  | { readonly ok: true; readonly text: string; readonly source: string }
  | { readonly ok: false; readonly aborted: boolean; readonly message: string }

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
const CATALOG_REFRESH_FAILURE_BACKOFF_MS = 3 * 60 * 1_000

function parseRetryAfterMs(headerValue: string | null, nowMs = Date.now()): number | undefined {
  if (!headerValue) return undefined
  const trimmed = headerValue.trim()
  if (!trimmed) return undefined
  const asSeconds = Number(trimmed)
  if (Number.isFinite(asSeconds) && asSeconds > 0) {
    return Math.trunc(asSeconds * 1_000)
  }
  const parsedDateMs = Date.parse(trimmed)
  if (Number.isFinite(parsedDateMs)) {
    const deltaMs = parsedDateMs - nowMs
    if (deltaMs > 0) return Math.trunc(deltaMs)
  }
  return undefined
}

/**
 * Fully automatic zero-config multi-tier free LLM cascade used for busy-path compaction:
 *   Tier 1: Mounted zero-key free DSH provider (`our-free-model` via `ctx.llm`)
 *   Tier 2: OpenCode v2 keyless free lane (via local `bun` TLS transport)
 *   Tier 3: Kilo AI public keyless free pool (`ai-gateway.kilo.ai`, dynamic catalog + streaming)
 *   Tier 4: Pollinations keyless OpenAI endpoint (with 45s rate-limit cooldown)
 *
 * Includes health promotion, per-candidate cooldowns, and staggered cross-upstream
 * hedging so one slow or rate-limited upstream never stalls compaction.
 */
export class FreeAuxClient {
  private readonly customEndpoints: FreeAuxEndpoint[] | undefined
  private readonly endpointTimeoutMs: number
  private readonly hedgeDelayMs: number
  private readonly minOutputChars: number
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
  private kiloCatalogNextAttemptAt = 0
  private kiloCatalogInFlight: Promise<void> | null = null

  private openCodeModels: string[] = [...DEFAULT_OPENCODE_FREE_MODELS]
  private openCodeCatalogFetchedAt = 0
  private openCodeCatalogNextAttemptAt = 0
  private openCodeCatalogInFlight: Promise<void> | null = null

  private hostModelsCache: { provider: string; models: string[]; at: number } | null = null

  constructor(options: FreeAuxClientOptions = {}) {
    this.customEndpoints = options.endpoints ? [...options.endpoints] : undefined
    this.endpointTimeoutMs = options.endpointTimeoutMs ?? (options.endpoints ? 4_000 : 15_000)
    this.hedgeDelayMs = options.hedgeDelayMs ?? (options.endpoints ? 0 : 3_000)
    this.minOutputChars = options.minOutputChars ?? 24
    this.hostLlm = options.hostLlm
    this.selfProvider = options.selfProvider ?? 'gemini-desktop'
    this.kiloBaseUrl = (options.kiloBaseUrl ?? DEFAULT_KILO_BASE_URL).replace(/\/+$/, '')
    this.pollinationsUrl = options.pollinationsUrl ?? DEFAULT_POLLINATIONS_URL
    this.openCodeRunner = options.openCodeRunner
  }

  async completeCompaction(options: GenerateOptions): Promise<AuxCompletionOutcome> {
    if (options.signal?.aborted) {
      return { ok: false, aborted: true, message: 'Aborted by user' }
    }

    // Tier 1: Borrow an already-mounted zero-key free provider plugin on `ctx.llm`.
    const hostResult = await this.tryHostFreePlugin(options)
    if (hostResult) {
      return { ok: true, text: hostResult.text, source: hostResult.source }
    }
    if (options.signal?.aborted) {
      return { ok: false, aborted: true, message: 'Aborted by user' }
    }

    const openAiMessages = buildCompactionOpenAiMessages(options.system, options.messages)

    // Explicit endpoint override mode (used by deterministic offline unit tests).
    if (this.customEndpoints !== undefined) {
      return this.completeWithCustomEndpoints(options, openAiMessages)
    }

    this.maybeRefreshCatalogsInBackground()
    const candidates = this.buildProductionCandidates()
    return this.runHedgedCandidates(candidates, options, openAiMessages)
  }

  private async tryHostFreePlugin(
    options: GenerateOptions,
  ): Promise<{ text: string; source: string } | undefined> {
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
    if ((this.cooldownUntil.get(`host:${freeProvider}`) ?? 0) > now) return undefined

    let modelIds: string[] = []
    if (
      this.hostModelsCache
      && this.hostModelsCache.provider === freeProvider
      && now - this.hostModelsCache.at < 60_000
    ) {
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

    for (const model of ordered.slice(0, 2)) {
      const key = `host:${freeProvider}:${model}`
      if ((this.cooldownUntil.get(key) ?? 0) > Date.now()) continue

      const timeoutSig = AbortSignal.timeout(this.endpointTimeoutMs)
      const combinedSig = options.signal
        ? AbortSignal.any([options.signal, timeoutSig])
        : timeoutSig

      let assembled = ''
      let failed = false
      try {
        const stream = llm.stream({
          provider: freeProvider,
          model,
          messages: options.messages,
          ...(options.system !== undefined ? { system: options.system } : {}),
          ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
          maxTokens: Math.min(Math.max(options.maxTokens ?? 2_048, 256), 4_096),
          ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
          purpose: 'compaction',
          signal: combinedSig,
        })

        for await (const chunk of stream) {
          if (chunk.type === 'text-delta') {
            assembled += chunk.text
          } else if (
            chunk.type === 'finish'
            && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')
          ) {
            failed = true
            break
          }
        }
      } catch {
        failed = true
      }

      if (options.signal?.aborted) return undefined
      if (!failed) {
        const cleaned = sanitizeCompactionOutput(assembled, this.minOutputChars)
        if (cleaned) {
          this.cooldownUntil.delete(key)
          return { text: cleaned, source: key }
        }
      }
      this.cooldownUntil.set(key, Date.now() + COOLDOWN_TRANSIENT_MS)
    }

    return undefined
  }

  private async completeWithCustomEndpoints(
    options: GenerateOptions,
    openAiMessages: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>,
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
      return this.runHedgedCandidates(candidates, options, openAiMessages)
    }

    const snapshot = [...endpoints]
    for (const ep of snapshot) {
      if (options.signal?.aborted) {
        return { ok: false, aborted: true, message: 'Aborted by user' }
      }
      const res = await this.executeHttpEndpoint(ep, options, openAiMessages, options.signal)
      if (res.ok) {
        const idx = endpoints.indexOf(ep)
        if (idx > 0) {
          endpoints.splice(idx, 1)
          endpoints.unshift(ep)
        }
        return { ok: true, text: res.text, source: ep.name }
      }
      if (options.signal?.aborted) {
        return { ok: false, aborted: true, message: 'Aborted by user' }
      }
      lastError = res.failure.message
    }

    return { ok: false, aborted: false, message: lastError }
  }

  private maybeRefreshCatalogsInBackground(): void {
    const now = Date.now()
    if (
      now - this.kiloCatalogFetchedAt >= CATALOG_REFRESH_TTL_MS
      && now >= this.kiloCatalogNextAttemptAt
      && !this.kiloCatalogInFlight
    ) {
      this.kiloCatalogInFlight = this.refreshKiloCatalog()
        .catch(() => {
          this.kiloCatalogNextAttemptAt = Date.now() + CATALOG_REFRESH_FAILURE_BACKOFF_MS
        })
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
      && now >= this.openCodeCatalogNextAttemptAt
      && !this.openCodeCatalogInFlight
    ) {
      this.openCodeCatalogInFlight = fetchOpenCodeFreeCatalog()
        .then((models) => {
          if (models.length > 0) {
            this.openCodeModels = models
            this.openCodeCatalogFetchedAt = Date.now()
            this.openCodeCatalogNextAttemptAt = 0
          } else {
            this.openCodeCatalogNextAttemptAt = Date.now() + CATALOG_REFRESH_FAILURE_BACKOFF_MS
          }
        })
        .catch(() => {
          this.openCodeCatalogNextAttemptAt = Date.now() + CATALOG_REFRESH_FAILURE_BACKOFF_MS
        })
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
      this.kiloCatalogNextAttemptAt = 0
      return
    }
    if (!res.ok) {
      this.kiloCatalogNextAttemptAt = Date.now() + CATALOG_REFRESH_FAILURE_BACKOFF_MS
      return
    }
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
      this.kiloCatalogNextAttemptAt = 0
    } else {
      this.kiloCatalogNextAttemptAt = Date.now() + CATALOG_REFRESH_FAILURE_BACKOFF_MS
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
        maxTokens: 2_048,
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
        maxTokens: 1_024,
      },
    }

    // Interleave OpenCode and Kilo candidates so hedging diversifies across independent upstreams.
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

    const cooling = interleaved
      .filter(c => (this.cooldownUntil.get(c.key) ?? 0) > now)
      .sort((a, b) => (this.cooldownUntil.get(a.key) ?? 0) - (this.cooldownUntil.get(b.key) ?? 0))
    return [...ready, ...cooling].slice(0, 5)
  }

  private async runHedgedCandidates(
    candidates: readonly AuxCandidate[],
    options: GenerateOptions,
    openAiMessages: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>,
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
        if (settled || nextIndex >= candidates.length || this.hedgeDelayMs <= 0) return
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

        void this.executeCandidate(candidate, options, openAiMessages, ctrl.signal)
          .then((result) => {
            controllers.delete(ctrl)
            inFlight -= 1
            if (settled) return

            if (result.ok) {
              this.cooldownUntil.delete(candidate.key)
              this.promotedKey = candidate.key
              finish({ ok: true, text: result.text, source: candidate.key })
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

            if (inFlight < 3 && nextIndex < candidates.length) {
              launchNext()
            } else if (inFlight === 0) {
              finish({
                ok: false,
                aborted: Boolean(options.signal?.aborted),
                message: options.signal?.aborted ? 'Aborted by user' : lastError,
              })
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
    parentSignal: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; failure: CandidateFailure }> {
    if (candidate.lane === 'opencode') {
      return this.executeOpenCodeCandidate(candidate.model, options, openAiMessages, parentSignal)
    }
    return this.executeHttpEndpoint(candidate.endpoint, options, openAiMessages, parentSignal)
  }

  private async executeOpenCodeCandidate(
    model: string,
    options: GenerateOptions,
    openAiMessages: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    parentSignal: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; failure: CandidateFailure }> {
    const timeoutSig = AbortSignal.timeout(this.endpointTimeoutMs)
    const signals = [timeoutSig, parentSignal, ...(options.signal ? [options.signal] : [])]
    const combinedSignal = AbortSignal.any(signals)
    const sessionSeed = options.sessionId ? `compact:${String(options.sessionId)}` : 'compact:global'
    const maxTokens = Math.min(Math.max(options.maxTokens ?? 2_048, 256), 4_096)

    try {
      const resp = this.openCodeRunner
        ? await this.openCodeRunner.complete({
          model,
          messages: openAiMessages,
          maxTokens,
          temperature: options.temperature,
          sessionSeed,
          singleLineStop: false,
          signal: combinedSignal,
        })
        : await runOpenCodeBunCompletion({
          model,
          messages: openAiMessages,
          maxTokens,
          temperature: options.temperature,
          sessionSeed,
          singleLineStop: false,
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

      const cleaned = sanitizeCompactionOutput(resp.text ?? '', this.minOutputChars)
      if (!cleaned) {
        return {
          ok: false,
          failure: {
            message: `opencode:${model} returned empty or invalid compaction output`,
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
    parentSignal?: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; failure: CandidateFailure }> {
    const timeoutSignal = AbortSignal.timeout(this.endpointTimeoutMs)
    const signals = [
      timeoutSignal,
      ...(parentSignal ? [parentSignal] : []),
      ...(options.signal ? [options.signal] : []),
    ]
    const combinedSignal = AbortSignal.any(signals)

    const maxTokens = ep.maxTokens !== undefined
      ? ep.maxTokens
      : Math.min(Math.max(options.maxTokens ?? 2_048, 256), 4_096)
    const useStream = ep.stream ?? false

    try {
      const res = await fetch(ep.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(useStream ? { accept: 'text/event-stream' } : {}),
          ...ep.headers,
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

      const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'))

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

      const text = await readHttpCompletionStream(res, this.minOutputChars)
      if (!text) {
        return {
          ok: false,
          failure: {
            message: `${ep.name} returned empty or invalid compaction output`,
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
