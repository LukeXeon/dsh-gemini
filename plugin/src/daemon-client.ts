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
  selftest?: Array<{ name: string; ok: boolean; detail: string }>
}

export interface ModelsResponse {
  phase: string
  models: string[]
  currentModel: string | null
}

export interface SendTurnPayload {
  turnId?: number
  chatId?: string
  text: string
  images?: string[]
  model?: string
}

export interface ConfirmCardEvent {
  key: string
  title: string
  toolDisplay?: string
  details: string
  buttons: Array<{ id: string; title: string }>
}

export type DaemonStreamEvent =
  | { type: 'started'; chatId: string; turnId: number }
  | {
    type: 'observation'
    chatId: string
    turnId: number
    running: boolean
    userSeen: boolean
    summary: string | null
    heading: string | null
    steps: string[]
    markdown: string
    finished: boolean
    waitingInput: boolean
    stopped: boolean
    card: ConfirmCardEvent | null
  }
  | { type: 'done'; chatId: string; turnId: number; reason: string; markdown: string }
  | { type: 'error'; message: string }

export class DaemonClient {
  constructor(
    private readonly baseUrl: string,
    private readonly getAuthToken?: () => string | undefined,
  ) {}

  private headers(extra?: Record<string, string>): Record<string, string> {
    const tok = this.getAuthToken?.()?.trim()
    return {
      ...(tok ? { authorization: `Bearer ${tok}` } : {}),
      ...extra,
    }
  }

  async health(signal?: AbortSignal): Promise<GeminiStatus> {
    const res = await fetch(`${this.baseUrl}/health`, {
      headers: this.headers(),
      signal,
    })
    if (!res.ok) throw new Error(`daemon /health failed: HTTP ${res.status}`)
    return await res.json() as GeminiStatus
  }

  async listModels(signal?: AbortSignal): Promise<ModelsResponse> {
    const res = await fetch(`${this.baseUrl}/models`, {
      headers: this.headers(),
      signal,
    })
    if (!res.ok) throw new Error(`daemon /models failed: HTTP ${res.status}`)
    return await res.json() as ModelsResponse
  }

  async registerMcp(params: {
    serverName?: string
    serverUrl: string
    token: string
    description: string
    restartIfChanged?: boolean
  }): Promise<{ changed: boolean; restarted: boolean }> {
    const res = await fetch(`${this.baseUrl}/mcp/register`, {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(params),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`daemon /mcp/register failed: HTTP ${res.status} ${body}`)
    }
    return await res.json() as { changed: boolean; restarted: boolean }
  }

  async stopChat(chatId: string): Promise<void> {
    await fetch(`${this.baseUrl}/chats/${encodeURIComponent(chatId)}/stop`, {
      method: 'POST',
      headers: this.headers(),
    }).catch(() => undefined)
  }

  async deleteChat(chatId: string): Promise<void> {
    await fetch(`${this.baseUrl}/chats/${encodeURIComponent(chatId)}`, {
      method: 'DELETE',
      headers: this.headers(),
    }).catch(() => undefined)
  }

  async setWindow(show: boolean): Promise<void> {
    const res = await fetch(`${this.baseUrl}/window`, {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ show }),
    })
    if (!res.ok) throw new Error(`daemon /window failed: HTTP ${res.status}`)
  }

  async restartGemini(): Promise<void> {
    const res = await fetch(`${this.baseUrl}/restart`, {
      method: 'POST',
      headers: this.headers(),
    })
    if (!res.ok) throw new Error(`daemon /restart failed: HTTP ${res.status}`)
  }

  async openAccessibility(): Promise<void> {
    const res = await fetch(`${this.baseUrl}/accessibility/open`, {
      method: 'POST',
      headers: this.headers(),
    })
    if (!res.ok) throw new Error(`daemon /accessibility/open failed: HTTP ${res.status}`)
  }

  async refreshModels(): Promise<string[]> {
    const res = await fetch(`${this.baseUrl}/models/refresh`, {
      method: 'POST',
      headers: this.headers(),
    })
    if (!res.ok) throw new Error(`daemon /models/refresh failed: HTTP ${res.status}`)
    const data = await res.json() as { models?: string[] }
    return Array.isArray(data.models) ? data.models : []
  }

  async selftest(): Promise<Array<{ name: string; ok: boolean; detail: string }>> {
    const res = await fetch(`${this.baseUrl}/selftest`, {
      method: 'POST',
      headers: this.headers(),
    })
    if (!res.ok) throw new Error(`daemon /selftest failed: HTTP ${res.status}`)
    const data = await res.json() as { items?: Array<{ name: string; ok: boolean; detail: string }> }
    return Array.isArray(data.items) ? data.items : []
  }

  async pressCard(chatId: string, cardKey: string, buttonId: string): Promise<void> {
    await fetch(`${this.baseUrl}/chats/${encodeURIComponent(chatId)}/card`, {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ cardKey, buttonId }),
    }).catch(() => undefined)
  }

  async pushTelemetry(payload: unknown): Promise<void> {
    await fetch(`${this.baseUrl}/telemetry`, {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(payload),
    }).catch(() => undefined)
  }

  async *sendTurnStream(payload: SendTurnPayload, signal?: AbortSignal): AsyncIterable<DaemonStreamEvent> {
    const res = await fetch(`${this.baseUrl}/turns`, {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json', accept: 'text/event-stream' }),
      body: JSON.stringify(payload),
      signal,
    })
    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => '')
      throw new Error(`daemon /turns failed: HTTP ${res.status} ${body}`)
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    const parseFrame = (frame: string): DaemonStreamEvent | undefined => {
      const dataLines = frame
        .split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
      if (dataLines.length === 0) return undefined
      const raw = dataLines.join('\n')
      if (!raw) return undefined
      try {
        return JSON.parse(raw) as DaemonStreamEvent
      } catch {
        return undefined
      }
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
        let idx = buffer.indexOf('\n\n')
        while (idx !== -1) {
          const frame = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          idx = buffer.indexOf('\n\n')
          const ev = parseFrame(frame)
          if (ev) yield ev
        }
      }
      buffer += decoder.decode().replace(/\r\n/g, '\n')
      if (buffer.trim()) {
        const ev = parseFrame(buffer)
        if (ev) yield ev
      }
    } finally {
      reader.releaseLock()
    }
  }
}
