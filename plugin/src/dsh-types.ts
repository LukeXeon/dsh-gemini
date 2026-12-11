// Pure compile-time structural types matching DeepSeek Harness (dsh) v0.2.x runtime contracts.
// The plugin intentionally has ZERO runtime @deepseek-ai/* imports so it loads cleanly under any
// dsh installation (npx @deepseek-ai/dsh, global dsh, or local source checkout).

import type { IncomingMessage, ServerResponse } from 'node:http'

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

export interface RequestImageAttachment {
  variantId?: string
  attachment?: ImageAttachmentRef
  data: Uint8Array
  mediaType: ImageMediaType
  bytes?: number
  width: number
  height: number
}

export interface ImageRequestTarget {
  width: number
  height: number
  maxImageBytes: number
  imageTargetBytes: number
}

export interface ImageBlock {
  type: 'image'
  attachment: ImageAttachmentRef
  offloaded?: true
}

export interface LlmImageRequestPrice {
  visualTokens: number
  text: string
}

export interface LlmImageRequestPricing {
  priceImages(images: readonly ImageBlock[]): readonly LlmImageRequestPrice[]
}

export interface AttachmentStoreLike {
  readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment>
  readImageRequest?(
    ref: ImageAttachmentRef,
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<RequestImageAttachment | StoredImageAttachment>
  imageHostPath?(ref: ImageAttachmentRef): string | undefined
}

export interface ResolvedRetryBackoff {
  readonly initialDelayMs: number
  readonly maxDelayMs: number
  readonly jitterRatio: number
}

export interface ResolvedNormalRetryPolicy extends ResolvedRetryBackoff {
  readonly mode: 'normal'
  readonly maxRetries: number
  readonly retryableCodes: readonly string[]
}

export interface ResolvedAlwaysRetryPolicy extends ResolvedRetryBackoff {
  readonly mode: 'always'
}

export type LlmRetryPolicyLike = ResolvedNormalRetryPolicy | ResolvedAlwaysRetryPolicy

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
  maxTokens?: number
  temperature?: number
  reasoningEffort?: string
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
      | { kind: 'error'; failure: { message: string; code: string; offloadImages?: number } }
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

export interface AgentPresetScopeLease {
  readonly key: unknown
  [Symbol.asyncDispose]?: () => Promise<void>
}

export interface AgentPresetRegistryLike {
  acquireScope(id?: string): Promise<AgentPresetScopeLease>
  list?(): ReadonlyArray<{ readonly id: string }>
}

export interface ApprovalServiceLike {
  overrideOf?(session: SessionLike): 'ask' | 'never' | null
  effectivePolicy?(session: SessionLike): 'ask' | 'never'
  request?(req: {
    agent: unknown
    toolName: string
    summary?: string
    reason?: string
    signal?: AbortSignal
  }): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>
}

export interface SessionEventLike {
  readonly type: string
  readonly seq?: number
  readonly time?: number
  readonly data?: unknown
}

export interface SessionPersistenceReadHandleLike {
  readonly inheritedEventCount?: number
  read(offset?: number, length?: number): Promise<{ readonly events: readonly SessionEventLike[] }>
  close(): Promise<void>
}

export interface SessionPersistenceSnapshotLike {
  readonly header: { readonly id: string; readonly createdAt?: number; readonly cwd?: string }
  readonly eventCount?: number
}

export interface SessionPersistenceLike {
  list(): Promise<readonly SessionPersistenceSnapshotLike[]>
  open(id: string, access: 'read'): Promise<SessionPersistenceReadHandleLike>
}

export interface SessionLike {
  readonly id?: string
  snapshotEvents?(): readonly SessionEventLike[]
  append?(type: string, data: unknown): unknown
  requestHeader?(): { config?: { provider?: string; model?: string } } | undefined
}

export interface SessionTitleSnapshotLike {
  readonly title: string
  readonly source?: {
    readonly kind?: string
    readonly provider?: string
  }
}

export interface SessionTitleServiceLike {
  get?(session: SessionLike): SessionTitleSnapshotLike | undefined
  refresh?(session: SessionLike, signal?: AbortSignal): Promise<SessionTitleSnapshotLike | undefined>
}

export interface SessionsRegistryLike {
  get?(id: string): SessionLike | undefined
}

export interface AgentDefaultModelLike {
  currentSelection?(): { provider?: string; model?: string } | undefined
}

export interface WebRouteLike {
  kind: 'exact' | 'prefix'
  path: string
  auth?: 'required' | 'anonymous'
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

export interface WebServerLike {
  register(route: WebRouteLike): () => void
}

export interface SessionActivityEventPayload {
  readonly sessionId: string
}

export interface DshLlmServiceLike {
  registerAdapter(providers: readonly string[], adapter: unknown): () => void
  listProviders?(): readonly LlmProviderInfo[]
  listModels?(provider: string): Promise<readonly LlmModelInfo[]>
  stream?(options: GenerateOptions): AsyncIterable<StreamChunk>
}

export interface UserNoticeMessageLike {
  readonly id: string
  readonly role: 'user'
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>
  readonly source: {
    readonly kind: string
    readonly form: 'notice'
    readonly summary: string
  }
}

export interface AgentLike {
  readonly status?: 'idle' | 'running' | string
  readonly session: SessionLike
  readonly inbox?: {
    readonly nextStep?: readonly unknown[]
    readonly nextTurn?: readonly unknown[]
  }
  readonly ctx?: { tools?: DshContext['tools'] }
  followup?(message: UserNoticeMessageLike): void
}

export interface JobViewLike {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly owner?: string
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed' | string
  readonly startedAt: number
  readonly finishedAt?: number
  readonly output?: { readonly total: number; readonly earliest: number }
}

export interface JobChunkLike {
  readonly at: number
  readonly text: string
  readonly channel?: string
}

export interface JobOutputReadLike {
  readonly chunks: readonly JobChunkLike[]
  readonly next: number
  readonly lossy: boolean
}

export type JobEventLike =
  | { readonly type: 'registered' | 'progress' | 'stopping' | 'removed'; readonly job: JobViewLike }
  | { readonly type: 'settled'; readonly job: JobViewLike; readonly cause?: string; readonly awaited?: boolean }
  | { readonly type: 'output'; readonly id: string; readonly owner?: string; readonly total: number }

export interface JobRegistryLike {
  readonly events: {
    subscribe(
      filter: { readonly owner: string } | { readonly owners: 'all' | 'scope' },
      listener: (event: JobEventLike) => void,
    ): () => void
  }
  list(caller?: string): readonly JobViewLike[]
  get(id: string, caller?: string): JobViewLike
  readAt?(id: string, from: number, caller?: string): JobOutputReadLike
}

export interface DshContext {
  logger: {
    info(message: string): void
    warn(message: string): void
    error(message: string): void
    debug(message: string): void
  }
  llm: DshLlmServiceLike
  agents: {
    get(id: string): AgentLike | undefined
    list?(): readonly unknown[]
    turnBoundaryOf?(session: unknown): {
      lastTurn: number
      openTurnStartSeq?: number | null
      lastStepStartSeq?: number | null
      lastStepBoundary?: string | null
    }
  }
  jobs?: JobRegistryLike
  sessions?: SessionsRegistryLike
  sessionPersistence?: SessionPersistenceLike
  sessionTitle?: SessionTitleServiceLike
  agentPresets?: AgentPresetRegistryLike
  agentDefaultModel?: AgentDefaultModelLike
  webServer?: WebServerLike
  approval?: ApprovalServiceLike
  tools: {
    get?(name: string, scope?: unknown): DshToolDefinition | undefined
    getAll(scope?: unknown): readonly DshToolDefinition[]
    execute(input: {
      calls: Array<{ type: 'tool-call'; id: string; name: string; arguments: string }>
      signal: AbortSignal
      agent?: unknown
      toolStep?: unknown
      log?: { turn: number; step: number }
    }): Promise<{
      results: Array<{
        callId: string
        result: {
          content: Array<{
            type: string
            text?: string
            attachment?: ImageAttachmentRef
            offloaded?: true
            [key: string]: unknown
          }>
          isError?: boolean
        }
      }>
    }>
  }
  attachments?: AttachmentStoreLike
  get?(key: string): unknown
  inject?(deps: readonly string[], callback: (ctx: DshContext) => void): unknown
  on?(event: string, listener: (...args: any[]) => unknown): () => void
  effect(fn: () => (() => Promise<void> | void) | void, label?: string): () => void
  emit(event: string, ...args: unknown[]): void
}
