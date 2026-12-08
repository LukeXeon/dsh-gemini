// Pure compile-time structural types matching DeepSeek Harness (dsh) v0.2.x runtime contracts.
// The plugin intentionally has ZERO runtime third-party imports so it loads cleanly under any
// dsh installation (npx @deepseek-ai/dsh, global dsh, or local source checkout).

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface ImageAttachmentRef {
  attachmentId: string
  mediaType: ImageMediaType
  bytes: number
  width: number
  height: number
  name?: string
}

export interface StoredImageAttachment {
  ref: ImageAttachmentRef
  data: Uint8Array
}

export interface ImageRequestTarget {
  width: number
  height: number
  maxImageBytes: number
  imageTargetBytes: number
}

export interface AttachmentStoreLike {
  readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment>
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'image'; attachment: ImageAttachmentRef; offloaded?: true }
  | { type: 'file'; attachment?: { name?: string } }
  | { type: 'tool-call'; id: string; name: string; arguments: string }

export interface AssistantMessage {
  role: 'assistant'
  content: ContentBlock[]
  source?: {
    provider?: string
    model?: string
    replayState?: { response?: unknown; blocks?: readonly unknown[] }
  }
}

export interface RequestMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  content: string | ContentBlock[]
  source?: unknown
  toolCallId?: string
  isError?: boolean
}

export interface LlmProviderInfo {
  id: string
  name: string
}

export interface LlmModelInfo {
  provider: string
  id: string
  name: string
  description?: string
  inputModalities?: readonly ('text' | 'image')[]
  badge?: { text: string; tone: 'neutral' | 'info' | 'success' | 'warning' }
}

export interface LlmResolvedModelInfo extends LlmModelInfo {
  context?: { contextWindow: number }
  defaultMaxTokens?: number
}

export interface GenerateOptions {
  provider: string
  model: string
  messages: RequestMessage[]
  tools?: readonly DshToolDefinition[]
  system?: string
  stop?: string[]
  signal?: AbortSignal
  sessionId?: string
  purpose?: string
}

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

export type StreamChunk =
  | { type: 'block-start'; index: number; blockType: 'text' | 'reasoning' | 'tool-call' }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: ContentBlock }
  | { type: 'usage'; usage: TokenUsage }
  | {
    type: 'finish'
    reason:
      | { kind: 'stop' }
      | { kind: 'tool-calls' }
      | { kind: 'aborted'; failure: { message: string; code: string } }
      | { kind: 'error'; failure: { message: string; code: string } }
    replayState?: { response: unknown; blocks?: readonly unknown[] }
  }

export interface PreparedAdapterCall {
  model: LlmResolvedModelInfo
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

export interface DshToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ConnectionServiceLike {
  readonly fetch: {
    register(route: {
      readonly path: string
      readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
      readonly requestBody: 'buffered'
      readonly fetch: (request: Request) => Promise<Response>
    }): () => void | Promise<void>
  }
}

export interface AgentPresetScopeLease {
  readonly key: unknown
  [Symbol.asyncDispose]?: () => Promise<void>
}

export interface AgentPresetRegistryLike {
  acquireScope(id?: string): Promise<AgentPresetScopeLease>
}

export interface DshContext {
  logger: {
    info(message: string): void
    warn(message: string): void
    error(message: string): void
    debug(message: string): void
  }
  llm: {
    registerAdapter(providers: readonly string[], adapter: unknown): () => void
  }
  agents: {
    get(id: string): { session: unknown } | undefined
    list?(): readonly unknown[]
    turnBoundaryOf(session: unknown): {
      lastTurn: number
      openTurnStartSeq?: number | null
      lastStepStartSeq?: number | null
      lastStepBoundary?: string | null
    }
  }
  agentPresets?: AgentPresetRegistryLike
  tools: {
    getAll(scope?: unknown): readonly DshToolDefinition[]
    execute(input: {
      calls: Array<{ type: 'tool-call'; id: string; name: string; arguments: string }>
      signal: AbortSignal
      agent?: unknown
      log?: { turn: number; step: number }
    }): Promise<{
      results: Array<{
        callId: string
        result: {
          content: Array<{ type: string; text?: string; [key: string]: unknown }>
          isError?: boolean
        }
      }>
    }>
  }
  attachments?: AttachmentStoreLike
  connection?: ConnectionServiceLike
  get?(key: string): unknown
  inject?(deps: readonly string[], callback: (ctx: DshContext) => void): unknown
  effect(fn: () => (() => void) | void, label?: string): () => void
  emit(event: string, ...args: unknown[]): void
}
