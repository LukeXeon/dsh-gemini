import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  ImageAttachmentRef,
  ImageRequestTarget,
  LlmImageRequestPricing,
  LlmModelInfo,
  LlmResolvedModelInfo,
  LlmRetryPolicyLike,
} from './dsh-types.js'
import { DEFAULT_IMAGE_REQUEST_TARGET } from './adapter-prompt.js'
import { estimateImageVisualTokens } from './tokenizer.js'

/**
 * Canonical DSH `ResolvedNormalRetryPolicy` for Gemini Desktop routes.
 * Includes flat backoff fields (`initialDelayMs`, `maxDelayMs`, `jitterRatio`) required by
 * `@deepseek-ai/dsh-llm-retry` so retries are bounded and exponentially backed off.
 */
export const GEMINI_RETRY_POLICY: LlmRetryPolicyLike = Object.freeze({
  mode: 'normal',
  maxRetries: 2,
  initialDelayMs: 800,
  maxDelayMs: 8_000,
  jitterRatio: 0.1,
  retryableCodes: Object.freeze([
    'EMPTY_RESPONSE',
    'INVALID_TOOL_ARGUMENTS',
    'RATE_LIMIT',
    'SERVER',
    'STREAM_CLOSED',
    'TIMEOUT',
    'TRANSPORT',
  ]),
})

export interface PersistedModelCatalog {
  models: string[]
  currentModel: string | null
}

let catalogTmpSeq = 0

/** Loads the last known Gemini model catalog from disk so cold starts do not fall back to `['default']`. */
export function loadPersistedModelCatalog(catalogPath: string | undefined): PersistedModelCatalog {
  if (!catalogPath) return { models: [], currentModel: null }
  try {
    const raw = readFileSync(catalogPath, 'utf8')
    const parsed = JSON.parse(raw) as { models?: unknown; currentModel?: unknown }
    const models = Array.isArray(parsed.models)
      ? parsed.models.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      : []
    const currentModel = (typeof parsed.currentModel === 'string' && parsed.currentModel.trim().length > 0)
      ? parsed.currentModel
      : null
    return { models, currentModel }
  } catch {
    return { models: [], currentModel: null }
  }
}

/** Atomically persists the last known Gemini model catalog (`0600`) for cold-start hydration. */
export function persistModelCatalog(
  catalogPath: string | undefined,
  models: readonly string[],
  currentModel: string | null,
): void {
  if (!catalogPath || models.length === 0) return
  let tmp: string | undefined
  try {
    mkdirSync(dirname(catalogPath), { recursive: true, mode: 0o700 })
    const payload = JSON.stringify({
      models,
      ...(currentModel ? { currentModel } : {}),
      updatedAtMs: Date.now(),
    })
    tmp = `${catalogPath}.tmp.${process.pid}.${++catalogTmpSeq}.${randomBytes(4).toString('hex')}`
    writeFileSync(tmp, payload, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, catalogPath)
    tmp = undefined
  } catch {
    if (tmp) {
      try { unlinkSync(tmp) } catch {}
    }
    // Non-fatal persistence failure.
  }
}

/** Computes scaled target image dimensions bounded by Gemini Desktop's request budget. */
export function resolveGeminiImageRequestTarget(image: ImageAttachmentRef): ImageRequestTarget {
  const scale = Math.min(
    1,
    DEFAULT_IMAGE_REQUEST_TARGET.width / Math.max(1, image.width),
    DEFAULT_IMAGE_REQUEST_TARGET.height / Math.max(1, image.height),
  )
  return {
    width: Math.max(1, Math.round(image.width * scale)),
    height: Math.max(1, Math.round(image.height * scale)),
    maxImageBytes: DEFAULT_IMAGE_REQUEST_TARGET.maxImageBytes,
    imageTargetBytes: DEFAULT_IMAGE_REQUEST_TARGET.imageTargetBytes,
  }
}

export function buildGeminiModelList(provider: string, cachedModels: readonly string[]): readonly LlmModelInfo[] {
  const list = cachedModels.length > 0 ? cachedModels : ['default']
  return list.map(id => ({
    provider,
    id,
    name: id === 'default' ? 'Gemini Desktop (Default)' : id,
    description: 'Gemini.app Task Mode + Native MCP via DSH Tools',
    inputModalities: ['text', 'image'] as const,
  }))
}

export function resolveGeminiModelInfo(provider: string, model: string): LlmResolvedModelInfo {
  return {
    provider,
    id: model,
    name: model === 'default' ? 'Gemini Desktop (Default)' : model,
    inputModalities: ['text', 'image'],
    context: { contextWindow: 1_048_576 },
    defaultMaxTokens: 65_536,
  }
}

/** Creates synchronous route-level image pricing aligned with Gemini 768px tiling. */
export function createGeminiImageRequestPricing(
  resolveTarget: (image: ImageAttachmentRef) => ImageRequestTarget,
): LlmImageRequestPricing {
  return {
    priceImages: images => images.map((img) => {
      if (img.offloaded) {
        return { visualTokens: 0, text: '[offloaded image]' }
      }
      const target = resolveTarget(img.attachment)
      return {
        visualTokens: estimateImageVisualTokens(target.width, target.height, 0, 0),
        text: '',
      }
    }),
  }
}
