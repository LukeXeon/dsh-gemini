import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  AssistantMessage,
  AttachmentStoreLike,
  GenerateOptions,
  ImageAttachmentRef,
  ImageRequestTarget,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  RequestMessage,
  StreamChunk,
} from './dsh-types.js'
import type { DaemonClient } from './daemon-client.js'

export interface ActiveSessionRegistry {
  enter(sessionId: string, signal?: AbortSignal): () => void
}

interface GeminiReplayState {
  geminiChatId: string
  syncedCount: number
}

function isGeminiReplayState(v: unknown): v is GeminiReplayState {
  if (!v || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return typeof r.geminiChatId === 'string' && typeof r.syncedCount === 'number'
}

/** Extract the latest replayState recorded by this adapter in the message history. */
function findLastReplayState(messages: readonly RequestMessage[]): GeminiReplayState | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'assistant') continue
    const assistant = m as AssistantMessage
    const replay = assistant.source?.replayState?.response
    if (isGeminiReplayState(replay)) {
      return replay
    }
  }
  return undefined
}

function extractTextFromMessage(msg: RequestMessage): string {
  const parts: string[] = []
  const content = msg.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'file' && block.attachment?.name) {
      parts.push(`[附带文件] ${block.attachment.name}`)
    }
  }
  return parts.join('\n').trim()
}

function extractImageRefs(messages: readonly RequestMessage[]): ImageAttachmentRef[] {
  const refs: ImageAttachmentRef[] = []
  for (const m of messages) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue
    for (const block of m.content) {
      if (block && typeof block === 'object' && block.type === 'image' && !block.offloaded && block.attachment) {
        refs.push(block.attachment)
      }
    }
  }
  return refs
}

function extForMediaType(mediaType: ImageAttachmentRef['mediaType']): string {
  switch (mediaType) {
    case 'image/png': return 'png'
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
  }
}

async function materializeImages(
  refs: readonly ImageAttachmentRef[],
  attachments: AttachmentStoreLike | undefined,
  signal?: AbortSignal,
): Promise<string[]> {
  if (refs.length === 0 || !attachments) return []
  const dir = join(homedir(), '.dsh-gemini', 'tmp-images')
  await mkdir(dir, { recursive: true })
  const paths: string[] = []
  for (const ref of refs) {
    const stored = await attachments.readImage(ref, signal)
    const safeId = ref.attachmentId.replace(/[^a-zA-Z0-9._-]/g, '_')
    const filePath = join(dir, `${safeId}.${extForMediaType(stored.ref.mediaType)}`)
    await writeFile(filePath, stored.data)
    paths.push(filePath)
  }
  return paths
}

function buildDeltaPrompt(
  options: GenerateOptions,
  replay: GeminiReplayState | undefined,
  mcpServerName: string,
): { text: string; imageRefs: ImageAttachmentRef[]; chatId?: string } {
  const isAuxiliary = options.purpose !== undefined
  const messages = options.messages

  // Auxiliary one-shot calls (title generation, compaction, etc.) always run in a fresh
  // temporary chat that gets deleted right after completion so the sidebar stays clean.
  if (isAuxiliary) {
    const chunks: string[] = []
    if (options.system) chunks.push(options.system.trim())
    for (const m of messages) {
      const t = extractTextFromMessage(m)
      if (!t) continue
      if (m.role === 'system') chunks.push(t)
      else chunks.push(`[${m.role}]\n${t}`)
    }
    return { text: chunks.join('\n\n'), imageRefs: [] }
  }

  // Main conversation: send only messages added since the last synced Gemini chat state.
  const canReuse = replay !== undefined && replay.syncedCount > 0 && replay.syncedCount < messages.length
  const slice = canReuse ? messages.slice(replay.syncedCount) : messages
  const userMessages = slice.filter(m => m.role === 'user')
  const latestText = userMessages.map(extractTextFromMessage).filter(Boolean).join('\n\n').trim()
  const imageRefs = extractImageRefs(userMessages)

  const sid = options.sessionId ? String(options.sessionId) : 'default'
  const headerLines: string[] = [`[DSH sid=${sid}]`]
  if (!canReuse) {
    headerLines.push(
      `你正在通过 DeepSeek Harness (DSH) 的本地 MCP 服务器 "${mcpServerName}" 为用户执行本地编码任务。` +
      `调用 "${mcpServerName}" 工具时请传入 _dsh_sid="${sid}"。所有本地文件读写、搜索和终端命令都必须通过该 MCP 工具执行，不要凭空猜测文件内容。`,
    )
  }

  const body = latestText || (imageRefs.length > 0 ? '请查看附带的图片并按要求处理。' : '继续。')
  return {
    text: `${headerLines.join('\n')}\n\n${body}`,
    imageRefs,
    chatId: canReuse ? replay.geminiChatId : undefined,
  }
}

/**
 * Structural implementation of DSH's `LlmAdapter` contract (zero runtime @deepseek-ai imports).
 */
export class GeminiDesktopAdapter {
  private cachedModels: string[] = []

  constructor(
    private readonly daemon: DaemonClient,
    private readonly activeRegistry: ActiveSessionRegistry,
    private readonly getAttachments: () => AttachmentStoreLike | undefined,
    private readonly mcpServerName: string,
  ) {}

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Gemini Desktop' }
  }

  providerRetryPolicy(_provider: string): undefined {
    return undefined
  }

  imageRequestPricing(_provider: string, _model: string): undefined {
    return undefined
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }

  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    try {
      const res = await this.daemon.listModels()
      if (res.models.length > 0) {
        this.cachedModels = res.models
      }
    } catch {
      // Keep last known catalog if daemon is still starting up.
    }
    const list = this.cachedModels.length > 0 ? this.cachedModels : ['default']
    return list.map(id => ({
      provider,
      id,
      name: id === 'default' ? 'Gemini Desktop (Default)' : id,
      description: 'Gemini.app Task Mode + Native MCP via DSH Tools',
      inputModalities: ['text', 'image'] as const,
      badge: { text: 'MCP', tone: 'info' as const },
    }))
  }

  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return {
      provider,
      id: model,
      name: model === 'default' ? 'Gemini Desktop (Default)' : model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: 1_000_000 },
      defaultMaxTokens: 65_536,
    }
  }

  async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model),
      stream: options => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.stop && options.stop.length > 0) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: 'Gemini Desktop does not support stop sequences', code: 'UNSUPPORTED_OPTION' },
        },
      }
      return
    }

    const isAuxiliary = options.purpose !== undefined
    const replay = isAuxiliary ? undefined : findLastReplayState(options.messages)
    const { text, imageRefs, chatId } = buildDeltaPrompt(options, replay, this.mcpServerName)
    const images = await materializeImages(imageRefs, this.getAttachments(), options.signal)
    const model = options.model === 'default' ? undefined : options.model
    const sid = options.sessionId ? String(options.sessionId) : undefined

    const leaveSession = (!isAuxiliary && sid)
      ? this.activeRegistry.enter(sid, options.signal)
      : undefined

    let activeChatId = chatId
    const onAbort = () => {
      if (activeChatId) {
        void this.daemon.stopChat(activeChatId)
      }
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    let reasoningBlockIndex: number | null = null
    let textBlockIndex: number | null = null
    let nextBlockIndex = 0
    let emittedReasoning = ''
    let emittedText = ''
    let finishedReason: 'stop' | 'aborted' | 'error' = 'stop'
    let errorMessage: string | undefined

    try {
      for await (const ev of this.daemon.sendTurnStream({ chatId, text, images, model }, options.signal)) {
        if (ev.type === 'started') {
          activeChatId = ev.chatId
          continue
        }
        if (ev.type === 'error') {
          finishedReason = 'error'
          errorMessage = ev.message
          break
        }
        if (ev.type === 'observation') {
          activeChatId = ev.chatId
          const reasoningText = [ev.heading, ev.summary, ...ev.steps].filter(Boolean).join('\n')
          if (reasoningText.length > emittedReasoning.length && reasoningText.startsWith(emittedReasoning)) {
            const delta = reasoningText.slice(emittedReasoning.length)
            emittedReasoning = reasoningText
            if (reasoningBlockIndex === null) {
              reasoningBlockIndex = nextBlockIndex++
              yield { type: 'block-start', index: reasoningBlockIndex, blockType: 'reasoning' }
            }
            yield { type: 'reasoning-delta', index: reasoningBlockIndex, text: delta }
          }

          if (ev.markdown.length > emittedText.length && ev.markdown.startsWith(emittedText)) {
            const delta = ev.markdown.slice(emittedText.length)
            emittedText = ev.markdown
            if (reasoningBlockIndex !== null && textBlockIndex === null) {
              yield {
                type: 'block-end',
                index: reasoningBlockIndex,
                block: { type: 'reasoning', text: emittedReasoning },
              }
            }
            if (textBlockIndex === null) {
              textBlockIndex = nextBlockIndex++
              yield { type: 'block-start', index: textBlockIndex, blockType: 'text' }
            }
            yield { type: 'text-delta', index: textBlockIndex, text: delta }
          }
          continue
        }
        if (ev.type === 'done') {
          activeChatId = ev.chatId
          if (ev.markdown.length > emittedText.length && ev.markdown.startsWith(emittedText)) {
            const delta = ev.markdown.slice(emittedText.length)
            emittedText = ev.markdown
            if (reasoningBlockIndex !== null && textBlockIndex === null) {
              yield {
                type: 'block-end',
                index: reasoningBlockIndex,
                block: { type: 'reasoning', text: emittedReasoning },
              }
            }
            if (textBlockIndex === null) {
              textBlockIndex = nextBlockIndex++
              yield { type: 'block-start', index: textBlockIndex, blockType: 'text' }
            }
            yield { type: 'text-delta', index: textBlockIndex, text: delta }
          } else if (!emittedText && ev.markdown) {
            emittedText = ev.markdown
            if (reasoningBlockIndex !== null && textBlockIndex === null) {
              yield {
                type: 'block-end',
                index: reasoningBlockIndex,
                block: { type: 'reasoning', text: emittedReasoning },
              }
            }
            textBlockIndex = nextBlockIndex++
            yield { type: 'block-start', index: textBlockIndex, blockType: 'text' }
            yield { type: 'text-delta', index: textBlockIndex, text: ev.markdown }
          }
          if (ev.reason === 'stopped') {
            finishedReason = 'aborted'
          }
          break
        }
      }

      if (reasoningBlockIndex !== null && textBlockIndex === null) {
        yield {
          type: 'block-end',
          index: reasoningBlockIndex,
          block: { type: 'reasoning', text: emittedReasoning },
        }
      }
      if (textBlockIndex !== null) {
        yield {
          type: 'block-end',
          index: textBlockIndex,
          block: { type: 'text', text: emittedText },
        }
      }

      if (finishedReason === 'error') {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { message: errorMessage ?? 'Gemini Desktop error', code: 'PROVIDER_ERROR' },
          },
        }
        return
      }

      if (finishedReason === 'aborted' || options.signal?.aborted) {
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: { message: 'Aborted by user', code: 'ABORTED' },
          },
        }
        return
      }

      const replayState = (!isAuxiliary && activeChatId)
        ? {
          response: {
            geminiChatId: activeChatId,
            // +1 accounts for the assistant message DSH is about to commit for this turn.
            syncedCount: options.messages.length + 1,
          } satisfies GeminiReplayState,
        }
        : undefined

      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        ...(replayState ? { replayState } : {}),
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      leaveSession?.()
      // Auto-clean temporary chats created for auxiliary requests (title/compaction).
      if (isAuxiliary && activeChatId) {
        void this.daemon.deleteChat(activeChatId)
      }
    }
  }
}
