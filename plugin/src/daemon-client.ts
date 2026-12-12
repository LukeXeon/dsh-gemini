import { setTimeout as delay } from 'node:timers/promises'
import {
  DEFAULT_XPC_SERVICE_NAME,
  createNativeXpcTransport,
  type XpcTransport,
} from './xpc-binding.js'

export interface QuotaPool {
  kind: 'fiveHour' | 'weekly' | 'other' | string
  title: string
  percentUsed: number
  percentRemaining: number
  resetText?: string | null
}

export interface QuotaDetails {
  pools: QuotaPool[]
  creditsRemaining?: number | null
  creditsText?: string | null
  sourceUpdatedText?: string | null
  syncedAtMs: number
  error?: string | null
}

export interface AxSchedulerStatus {
  mode: string
  sliceQuantumMs: number
  activeSessions: number
  activeChatIds: string[]
  currentSlice: string
  pendingCleanup: number
  completedSlices: number
}

export interface ChatSummary {
  chatId: string
  title: string
  badge?: string | null
  badgeText?: string | null
  selected?: boolean
  watched?: boolean
}

export interface ActiveCardSnapshot {
  chatId: string
  chatTitle?: string | null
  key: string
  title: string
  toolDisplay?: string | null
  details: string
  buttons: Array<{ id: string; title: string }>
}

export interface McpConfigHealth {
  configPath: string
  serverName: string
  registered: boolean
  configuredUrl?: string | null
  serverId?: string | null
  error?: string | null
}

export interface GeminiStatus {
  phase: string
  message: string | null
  installed: boolean
  running: boolean
  hidden: boolean
  showWindow: boolean
  keepHidden: boolean
  virtualDisplay: boolean
  axTrusted: boolean
  version: string | null
  uiLanguage: string | null
  taskModeAvailable: boolean | null
  models: string[]
  currentModel: string | null
  quota: string
  accountTier?: string | null
  quotaDetails?: QuotaDetails | null
  chats?: ChatSummary[]
  activeCard?: ActiveCardSnapshot | null
  mcpConfig?: McpConfigHealth | null
  scheduler?: AxSchedulerStatus
  modelsSyncedAtMs?: number | null
  chatsSyncedAtMs?: number | null
  healthSyncedAtMs?: number | null
  selftest?: Array<{ name: string; ok: boolean; detail: string }>
}

export interface ModelsResponse {
  phase: string
  models: string[]
  currentModel: string | null
  modelsSyncedAtMs?: number | null
}

export interface SendTurnPayload {
  turnId?: number
  chatId?: string
  text: string
  images?: string[]
  model?: string
}

export interface StopTurnResponse {
  ok: boolean
  submitted?: boolean
  chatId?: string | null
  stopped?: boolean
  timedOut?: boolean
}

export interface ConfirmCardEvent {
  key: string
  title: string
  toolDisplay?: string
  details: string
  buttons: Array<{ id: string; title: string }>
}

export type DaemonStreamEvent =
  | { type: 'submitted'; turnId: number; chatId?: string }
  | { type: 'started'; chatId: string; turnId: number }
  | {
    type: 'observation'
    chatId: string
    turnId: number
    chatTitle?: string | null
    running: boolean
    userSeen: boolean
    summary: string | null
    heading: string | null
    steps: string[]
    markdown: string
    authoritative?: boolean
    finished: boolean
    waitingInput: boolean
    stopped: boolean
    card: ConfirmCardEvent | null
  }
  | { type: 'done'; chatId: string; turnId: number; chatTitle?: string | null; reason: string; markdown: string; authoritative?: boolean }
  | { type: 'error'; message: string }

function createAbortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted')
  err.name = 'AbortError'
  return err
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(createAbortError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

export class DaemonClient {
  private readonly serviceName: string
  private transport: XpcTransport | null
  private expectedEndpoint?: () => string | undefined

  constructor(serviceNameOrTransport?: string | XpcTransport) {
    if (typeof serviceNameOrTransport === 'object' && serviceNameOrTransport !== null) {
      this.transport = serviceNameOrTransport
      this.serviceName = serviceNameOrTransport.serviceName ?? DEFAULT_XPC_SERVICE_NAME
    } else {
      this.transport = null
      this.serviceName = serviceNameOrTransport?.trim() || DEFAULT_XPC_SERVICE_NAME
    }
  }

  get xpcServiceName(): string {
    return this.serviceName
  }

  requireMcpEndpoint(endpoint: () => string | undefined): void {
    this.expectedEndpoint = endpoint
  }

  // registerMcp publishes the address before the native UI has verified it.
  // Only poll read-only health. Sending a turn twice can execute tools twice.
  private async waitForConnector(signal?: AbortSignal): Promise<void> {
    if (!this.expectedEndpoint) return
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      const endpoint = this.expectedEndpoint()
      if (endpoint) {
        const status = await this.health(signal, 2500)
        const config = status.mcpConfig
        if (config?.configuredUrl === endpoint) {
          if (config.registered) return
          if (config.error) throw new Error(config.error)
        }
        if (status.axTrusted === false) throw new Error('请先授予 DeepGemini 辅助功能权限')
      }
      await delay(250, undefined, { signal })
    }
    throw new Error('Gemini 连接器尚未就绪，请检查 DeepGemini 控制面板和当前 DSH 实例')
  }

  private getTransport(): XpcTransport {
    if (!this.transport) {
      this.transport = createNativeXpcTransport(this.serviceName)
    }
    return this.transport
  }

  close(): void {
    if (this.transport) {
      try {
        this.transport.close()
      } catch {
        // ignore close errors
      }
      this.transport = null
    }
  }

  private async callJson<T>(
    method: string,
    payload: unknown = {},
    signal?: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<T> {
    if (signal?.aborted) {
      throw createAbortError(signal)
    }
    const raw = await raceWithSignal(
      this.getTransport().request(method, JSON.stringify(payload), timeoutMs),
      signal,
    )
    return (raw ? JSON.parse(raw) : {}) as T
  }

  async health(signal?: AbortSignal, timeoutMs = 5_000): Promise<GeminiStatus> {
    return await this.callJson<GeminiStatus>('health', {}, signal, timeoutMs)
  }

  async dashboard(signal?: AbortSignal, timeoutMs = 5_000): Promise<{
    status: GeminiStatus
    telemetry: Record<string, unknown>
    resetEpoch?: number
    xpcService?: string
  }> {
    const data = await this.callJson<{
      status?: GeminiStatus
      telemetry?: Record<string, unknown>
      resetEpoch?: number
    }>('dashboard', {}, signal, timeoutMs)
    return {
      status: data.status ?? ({} as GeminiStatus),
      telemetry: data.telemetry ?? {},
      resetEpoch: data.resetEpoch,
      xpcService: this.serviceName,
    }
  }

  async repairMcpConfig(signal?: AbortSignal, timeoutMs = 15_000): Promise<{ changed: boolean; restarted: boolean }> {
    return await this.callJson<{ changed: boolean; restarted: boolean }>('mcp_repair', {}, signal, timeoutMs)
  }

  async listModels(signal?: AbortSignal): Promise<ModelsResponse> {
    return await this.callJson<ModelsResponse>('models', {}, signal, 5_000)
  }

  async listChats(signal?: AbortSignal): Promise<ChatSummary[]> {
    const data = await this.callJson<{ chats?: ChatSummary[] }>('chats_list', {}, signal, 15_000)
    return Array.isArray(data.chats) ? data.chats : []
  }

  async registerMcp(params: {
    serverName?: string
    serverUrl: string
    token: string
    description: string
    nodePath: string
  }): Promise<{ changed: boolean; restarted: boolean }> {
    return await this.callJson<{ changed: boolean; restarted: boolean }>('mcp_register', params, undefined, 15_000)
  }

  async stopChat(chatId: string): Promise<void> {
    await this.callJson('chat_stop', { chatId }, undefined, 10_000).catch(() => undefined)
  }

  async stopTurn(turnId: number): Promise<StopTurnResponse | undefined> {
    try {
      const data = await this.callJson<StopTurnResponse>('stop_turn', { turnId }, undefined, 8_000)
      if (data && typeof data.submitted === 'boolean') {
        return data
      }
      return undefined
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      // Do not trigger a serial 10s stopChat fallback after an 8s stopTurn timeout.
      if (/timed?\s*out|abort/i.test(msg)) {
        return { ok: false, stopped: false, submitted: false, timedOut: true }
      }
      return undefined
    }
  }

  async deleteChat(chatId: string): Promise<boolean> {
    try {
      await this.callJson('chat_delete', { chatId }, undefined, 15_000)
      return true
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      // Treat already-absent sidebar chat as idempotent deletion success.
      return /侧栏里找不到这个对话/.test(msg)
    }
  }

  async setWindow(show: boolean): Promise<void> {
    await this.callJson('window_set', { show }, undefined, 5_000)
  }

  async restartGemini(): Promise<void> {
    await this.callJson('restart_gemini', {}, undefined, 10_000)
  }

  async openAccessibility(): Promise<void> {
    await this.callJson('accessibility_open', {}, undefined, 5_000)
  }

  async refreshModels(): Promise<string[]> {
    const data = await this.callJson<{ models?: string[] }>('models_refresh', {}, undefined, 30_000)
    return Array.isArray(data.models) ? data.models : []
  }

  async selectModel(model: string): Promise<string> {
    const data = await this.callJson<{ currentModel?: string }>('models_select', { model }, undefined, 15_000)
    return data.currentModel ?? model
  }

  async cleanupChats(): Promise<number> {
    const data = await this.callJson<{ deleted?: number }>('chats_cleanup', {}, undefined, 30_000)
    return data.deleted ?? 0
  }

  async resetTelemetry(): Promise<number> {
    const data = await this.callJson<{ resetEpoch?: number }>('telemetry_reset', {}, undefined, 5_000)
    return data.resetEpoch ?? 0
  }

  async selftest(): Promise<Array<{ name: string; ok: boolean; detail: string }>> {
    const data = await this.callJson<{ items?: Array<{ name: string; ok: boolean; detail: string }> }>(
      'selftest',
      {},
      undefined,
      30_000,
    )
    return Array.isArray(data.items) ? data.items : []
  }

  async pressCard(chatId: string, cardKey: string, buttonId: string, turnId?: number): Promise<boolean> {
    try {
      await this.callJson('chat_press_card', { chatId, cardKey, buttonId, turnId }, undefined, 10_000)
      return true
    } catch {
      return false
    }
  }

  async pushTelemetry(payload: unknown): Promise<{
    resetEpoch?: number
    mcpPeerRegistered?: boolean
    mcpOwnerActive?: boolean
  } | undefined> {
    try {
      return await this.callJson<{
        resetEpoch?: number
        mcpPeerRegistered?: boolean
        mcpOwnerActive?: boolean
      }>('telemetry', payload, undefined, 5_000)
    } catch {
      return undefined
    }
  }

  async *sendTurnStream(payload: SendTurnPayload, signal?: AbortSignal): AsyncIterable<DaemonStreamEvent> {
    if (payload.text.startsWith('<dsh-turn sid=')) await this.waitForConnector(signal)
    if (signal?.aborted) {
      throw createAbortError(signal)
    }
    const openPromise = this.getTransport().openStream('send_turn', JSON.stringify(payload), 15_000)
    let stream: Awaited<typeof openPromise>
    try {
      stream = await raceWithSignal(openPromise, signal)
    } catch (err) {
      void openPromise.then(
        (lateStream) => {
          try {
            lateStream.close()
          } catch {
            // ignore close errors
          }
        },
        () => undefined,
      )
      throw err
    }

    const onAbort = () => {
      try {
        stream.close()
      } catch {
        // ignore close errors
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      while (true) {
        if (signal?.aborted) {
          throw createAbortError(signal)
        }
        const raw = await stream.nextEvent()
        if (signal?.aborted) {
          throw createAbortError(signal)
        }
        if (raw === null) break
        if (!raw) continue
        try {
          yield JSON.parse(raw) as DaemonStreamEvent
        } catch (err: unknown) {
          console.warn(
            `deepgemini ignored malformed daemon stream frame: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      try {
        stream.close()
      } catch {
        // ignore close errors
      }
    }
  }
}
