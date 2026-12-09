import type { GenerateOptions, RequestMessage } from './dsh-types.js'

export interface FreeAuxEndpoint {
  readonly name: string
  readonly url: string
  readonly model: string
}

export interface FreeAuxClientOptions {
  readonly endpoints?: readonly FreeAuxEndpoint[]
  readonly endpointTimeoutMs?: number
}

/**
 * Keyless free OpenAI-compatible endpoints (Pollinations + g4f.dev public routes).
 * Tried in order with automatic promotion of the last working endpoint.
 */
export const DEFAULT_FREE_AUX_ENDPOINTS: readonly FreeAuxEndpoint[] = [
  {
    name: 'pollinations-openai',
    url: 'https://text.pollinations.ai/openai',
    model: 'openai',
  },
  {
    name: 'g4f-pollinations',
    url: 'https://g4f.space/api/pollinations/chat/completions',
    model: 'openai',
  },
  {
    name: 'g4f-groq',
    url: 'https://g4f.space/api/groq/chat/completions',
    model: 'llama-3.1-8b-instant',
  },
  {
    name: 'g4f-gemini',
    url: 'https://g4f.space/api/gemini/chat/completions',
    model: 'models/gemini-flash-latest',
  },
]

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

function parseCompletionText(rawBody: string, contentType: string | null): string | undefined {
  const trimmed = rawBody.trim()
  if (!trimmed) return undefined
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) return undefined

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
        return msgContent.trim()
      }
      if (typeof first?.text === 'string' && first.text.trim().length > 0) {
        return first.text.trim()
      }
      return undefined
    } catch {
      if (contentType?.includes('json')) return undefined
    }
  }

  return trimmed
}

/**
 * Local zero-latency title extractor used when all online keyless endpoints are
 * offline or rate-limited, ensuring `purpose: 'session-title'` never fails or blocks.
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
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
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
    return compact.length > 16 ? compact.slice(0, 16).trim() : compact
  }

  const words = clause.split(/\s+/).filter(Boolean).slice(0, 6).join(' ')
  return words.length > 48 ? words.slice(0, 48).trim() : (words || 'New Session')
}

export type AuxCompletionOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly aborted: boolean; readonly message: string }

/**
 * Lightweight keyless auxiliary LLM client with automatic endpoint rotation
 * and deterministic local fallback for `session-title`.
 */
export class FreeAuxClient {
  private readonly endpoints: FreeAuxEndpoint[]
  private readonly endpointTimeoutMs: number

  constructor(options: FreeAuxClientOptions = {}) {
    this.endpoints = [...(options.endpoints ?? DEFAULT_FREE_AUX_ENDPOINTS)]
    this.endpointTimeoutMs = options.endpointTimeoutMs ?? 3_500
  }

  async complete(options: GenerateOptions): Promise<AuxCompletionOutcome> {
    if (options.signal?.aborted) {
      return { ok: false, aborted: true, message: 'Aborted by user' }
    }

    const openAiMessages = buildOpenAiMessages(options.system, options.messages)
    const maxTokens = Math.min(Math.max(options.maxTokens ?? 128, 16), 1024)
    let lastError = 'All free auxiliary model endpoints failed'

    const snapshot = [...this.endpoints]
    for (const ep of snapshot) {
      if (options.signal?.aborted) {
        return { ok: false, aborted: true, message: 'Aborted by user' }
      }

      const timeoutSignal = AbortSignal.timeout(this.endpointTimeoutMs)
      const combinedSignal = options.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal

      try {
        const res = await fetch(ep.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: ep.model,
            messages: openAiMessages,
            max_tokens: maxTokens,
            ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
            stream: false,
          }),
          signal: combinedSignal,
        })

        const rawBody = await res.text()
        if (!res.ok) {
          lastError = `${ep.name} HTTP ${res.status}`
          continue
        }

        const text = parseCompletionText(rawBody, res.headers.get('content-type'))
        if (!text) {
          lastError = `${ep.name} returned empty completion`
          continue
        }

        const idx = this.endpoints.indexOf(ep)
        if (idx > 0) {
          this.endpoints.splice(idx, 1)
          this.endpoints.unshift(ep)
        }
        return { ok: true, text }
      } catch (err: unknown) {
        if (options.signal?.aborted) {
          return { ok: false, aborted: true, message: 'Aborted by user' }
        }
        lastError = `${ep.name}: ${err instanceof Error ? err.message : String(err)}`
      }
    }

    if (options.purpose === 'session-title') {
      return { ok: true, text: deriveFallbackSessionTitle(options.messages) }
    }

    return { ok: false, aborted: false, message: lastError }
  }
}
