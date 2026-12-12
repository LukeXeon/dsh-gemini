import { createParser } from 'eventsource-parser'
import type { ContentBlock, RequestMessage } from './dsh-types.js'
import { extractPostThinkContent } from './opencode-free.js'

export interface FreeAuxEndpoint {
  readonly name: string
  readonly url: string
  readonly model: string
  readonly headers?: Readonly<Record<string, string>>
  readonly stream?: boolean
  readonly maxTokens?: number
}

export interface CandidateFailure {
  readonly status?: number
  readonly retryAfterMs?: number
  readonly message: string
}

export const DEFAULT_KILO_BASE_URL = 'https://ai-gateway.kilo.ai/api/v1'
export const DEFAULT_POLLINATIONS_URL = 'https://text.pollinations.ai/openai'

export const KILO_HEADERS: Readonly<Record<string, string>> = {
  'user-agent': 'deepgemini',
  'http-referer': 'https://kilo.ai/',
  'x-title': 'DeepGemini',
}

export const DEFAULT_KILO_FREE_MODELS: readonly string[] = [
  'kilo-auto/free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'nvidia/nemotron-3.5-super-vl:free',
]

export const DEFAULT_FREE_AUX_ENDPOINTS: readonly FreeAuxEndpoint[] = [
  ...DEFAULT_KILO_FREE_MODELS.map(model => ({
    name: `kilo:${model}`,
    url: `${DEFAULT_KILO_BASE_URL}/chat/completions`,
    model,
    headers: KILO_HEADERS,
    stream: true,
    maxTokens: 2_048,
  })),
  {
    name: 'pollinations-openai',
    url: DEFAULT_POLLINATIONS_URL,
    model: 'openai',
    stream: false,
    maxTokens: 1_024,
  },
]

export const COOLDOWN_RATE_LIMIT_MS = 45_000
export const COOLDOWN_TRANSIENT_MS = 30_000
export const COOLDOWN_PERMANENT_MS = 10 * 60 * 1_000
export const MAX_COOLDOWN_MS = 10 * 60 * 1_000

const MAX_COMPACTION_INPUT_CHARS = 28_000
const MAX_SINGLE_MSG_CHARS = 3_000
const MIN_COMPACTION_OUTPUT_CHARS = 24

const COMPACTION_SYSTEM_PROMPT = [
  'You are generating a high-density Markdown context checkpoint summary for a coding-agent session.',
  'Preserve: (1) all explicit user constraints, prohibitions, and preferences verbatim;',
  '(2) key objectives, technical decisions, and verified facts;',
  '(3) touched/edited file paths and their current state;',
  '(4) unresolved errors, failing commands, and concrete next steps.',
  'Write concisely in the primary language of the conversation. Do NOT call tools or wrap output in meta-commentary.',
].join(' ')

function stripSystemReminders(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<dsh-runtime-context>[\s\S]*?<\/dsh-runtime-context>/gi, '')
    .trim()
}

function summarizeMessageForCompaction(msg: RequestMessage): string {
  if (typeof msg.content === 'string') {
    const cleaned = stripSystemReminders(msg.content)
    return cleaned.length > MAX_SINGLE_MSG_CHARS ? `${cleaned.slice(0, MAX_SINGLE_MSG_CHARS)}…` : cleaned
  }
  if (!Array.isArray(msg.content)) return ''

  const parts: string[] = []
  for (const block of msg.content as ContentBlock[]) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const cleaned = stripSystemReminders(block.text)
      if (cleaned) parts.push(cleaned)
    } else if (block.type === 'tool-call') {
      const argsPreview = typeof block.arguments === 'string'
        ? block.arguments.replace(/\s+/g, ' ').slice(0, 180)
        : ''
      parts.push(`[tool-call: ${block.name}(${argsPreview})]`)
    }
  }
  const joined = parts.join('\n').trim()
  return joined.length > MAX_SINGLE_MSG_CHARS ? `${joined.slice(0, MAX_SINGLE_MSG_CHARS)}…` : joined
}

/**
 * Prepares a bounded, high-signal OpenAI chat message list suitable for free LLM endpoints
 * during busy-path compaction (avoiding context overflow on smaller free models while
 * preserving opening objectives, prior checkpoints, and recent turns).
 */
export function buildCompactionOpenAiMessages(
  system: string | undefined,
  messages: readonly RequestMessage[],
  maxInputChars = MAX_COMPACTION_INPUT_CHARS,
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const sysText = system && system.trim().length > 0
    ? `${COMPACTION_SYSTEM_PROMPT}\n\n${system.trim().slice(0, 2_000)}`
    : COMPACTION_SYSTEM_PROMPT

  const rawEntries: Array<{ role: 'user' | 'assistant'; content: string }> = []
  for (const m of messages) {
    if (!m || m.role === 'system' || m.role === 'developer') continue
    if (m.role === 'tool') {
      // Keep only brief error signals from tool results; skip bulky file dumps.
      const text = summarizeMessageForCompaction(m)
      if (m.isError || /\[exit code:\s*[1-9]\d*\]|error:|failed/i.test(text)) {
        rawEntries.push({
          role: 'user',
          content: `[tool-error] ${text.slice(0, 600)}`,
        })
      }
      continue
    }
    const text = summarizeMessageForCompaction(m)
    if (!text) continue
    rawEntries.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: text,
    })
  }

  if (rawEntries.length === 0) {
    return [
      { role: 'system', content: sysText },
      { role: 'user', content: 'Summarize the current coding session checkpoint.' },
    ]
  }

  const budget = Math.max(4_000, maxInputChars - sysText.length)
  const totalLen = rawEntries.reduce((acc, e) => acc + e.content.length, 0)
  if (totalLen <= budget) {
    return [{ role: 'system', content: sysText }, ...rawEntries]
  }

  // Keep head (initial goal & constraints) + tail (latest progress) within budget.
  const headBudget = Math.floor(budget * 0.25)
  const tailBudget = budget - headBudget
  const head: Array<{ role: 'user' | 'assistant'; content: string }> = []
  let headUsed = 0
  let headEnd = 0
  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i]!
    if (head.length > 0 && headUsed + entry.content.length > headBudget) break
    head.push(entry)
    headUsed += entry.content.length
    headEnd = i + 1
  }

  const tail: Array<{ role: 'user' | 'assistant'; content: string }> = []
  let tailUsed = 0
  for (let i = rawEntries.length - 1; i >= headEnd; i--) {
    const entry = rawEntries[i]!
    if (tail.length > 0 && tailUsed + entry.content.length > tailBudget) break
    tail.unshift(entry)
    tailUsed += entry.content.length
  }

  const omitted = rawEntries.length - head.length - tail.length
  const out: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: sysText },
    ...head,
  ]
  if (omitted > 0) {
    out.push({
      role: 'user',
      content: `[... ${omitted} earlier intermediate messages omitted for compaction budget ...]`,
    })
  }
  out.push(...tail)
  return out
}

/**
 * Normalizes and validates model output for compaction, stripping `<think>...</think>` blocks
 * and rejecting HTML error pages or trivially empty/truncated outputs.
 */
export function sanitizeCompactionOutput(
  rawText: string,
  minChars = MIN_COMPACTION_OUTPUT_CHARS,
): string | undefined {
  const postThink = extractPostThinkContent(rawText)
  if (postThink === null) return undefined
  const trimmed = postThink.trim()
  if (!trimmed) return undefined
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) return undefined
  if (trimmed.length < minChars) return undefined
  return trimmed
}

export function isEligibleKiloFreeModel(entry: {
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

export function cooldownDurationForFailure(failure: CandidateFailure): number {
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

function parseCompletionText(
  rawBody: string,
  contentType: string | null,
  minChars: number,
): string | undefined {
  const trimmed = rawBody.trim()
  if (!trimmed) return undefined
  if (contentType?.toLowerCase().includes('text/html') || /^<!doctype\s+html|^<html\b/i.test(trimmed)) {
    return undefined
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: unknown
      choices?: Array<{ message?: { content?: unknown }; text?: unknown }>
      content?: unknown
    }
    if (parsed.error) return undefined
    const msgContent = parsed.choices?.[0]?.message?.content
    if (typeof msgContent === 'string') {
      return sanitizeCompactionOutput(msgContent, minChars)
    }
    if (Array.isArray(msgContent)) {
      const joined = msgContent
        .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''))
        .join('')
      return sanitizeCompactionOutput(joined, minChars)
    }
    if (typeof parsed.choices?.[0]?.text === 'string') {
      return sanitizeCompactionOutput(parsed.choices[0].text, minChars)
    }
    if (typeof parsed.content === 'string') {
      return sanitizeCompactionOutput(parsed.content, minChars)
    }
    return undefined
  } catch {
    // Plain-text fallback (e.g. non-JSON text/plain completions).
    if (!contentType || contentType.toLowerCase().includes('text/plain')) {
      return sanitizeCompactionOutput(trimmed, minChars)
    }
    return undefined
  }
}

export async function readHttpCompletionStream(
  res: Response,
  minChars = MIN_COMPACTION_OUTPUT_CHARS,
): Promise<string | undefined> {
  const contentType = res.headers.get('content-type')
  if (!res.body) {
    const raw = await res.text()
    return parseCompletionText(raw, contentType, minChars)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let rawAll = ''
  let assembled = ''
  let sawSseFrame = false
  let doneEarly = false
  let failedEarly = false

  const parser = createParser({
    onEvent(event) {
      if (doneEarly || failedEarly) return
      sawSseFrame = true
      const payload = event.data.trim()
      if (!payload) return
      if (payload === '[DONE]') {
        doneEarly = true
        return
      }
      try {
        const parsed = JSON.parse(payload) as {
          error?: unknown
          choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>
        }
        if (parsed.error) {
          failedEarly = true
          return
        }
        const piece = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content
        if (typeof piece === 'string' && piece.length > 0) {
          assembled += piece
        }
      } catch {
        // Ignore partial or non-JSON SSE lines.
      }
    },
  })

  let streamCompleted = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        streamCompleted = true
        break
      }
      const chunkText = decoder.decode(value, { stream: true })
      rawAll += chunkText
      parser.feed(chunkText)
      if (failedEarly) return undefined
      if (doneEarly) return sanitizeCompactionOutput(assembled, minChars)
    }
    const tail = decoder.decode()
    if (tail) {
      rawAll += tail
      parser.feed(tail)
    }
    if (failedEarly) return undefined
    if (doneEarly) return sanitizeCompactionOutput(assembled, minChars)
  } finally {
    if (!streamCompleted) {
      await reader.cancel().catch(() => undefined)
    }
    try {
      reader.releaseLock()
    } catch {
      // Ignore already-released reader.
    }
  }

  if (sawSseFrame) {
    return sanitizeCompactionOutput(assembled, minChars)
  }
  return parseCompletionText(rawAll, contentType, minChars)
}
