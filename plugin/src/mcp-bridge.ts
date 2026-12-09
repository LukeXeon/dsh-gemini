import { createNativeXpcServer, type NativeXpcServerLike } from './xpc-binding.js'

export interface McpToolSchema {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type McpToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

export interface McpBridgeHooks {
  listTools: () => McpToolSchema[]
  executeTool: (
    sessionId: string | undefined,
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ content: McpToolContentBlock[]; isError?: boolean }>
}

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

const PROTOCOL_VERSION = '2025-03-26'
const MAX_BODY_BYTES = 16 * 1024 * 1024
/**
 * Upper bound for tools that block while waiting (`wait_agent`, `job_output` with `wait: true`).
 * Gemini's client gives up on an MCP tool call after about 20 seconds, so a longer wait would
 * end as a client-side timeout and drop the DSH result.
 */
const MAX_BLOCKING_WAIT_MS = 15_000
/** DSH `wait_agent` rejects a `timeout_ms` below this value. */
const MIN_WAIT_AGENT_MS = 10_000
const BLOCKING_WAIT_TOOLS = new Set(['wait_agent', 'job_output'])

export interface McpToolCallRecord {
  toolName: string
  argsSummary: string
  ok: boolean
  durationMs: number
  error?: string
  timestamp: number
}

export interface McpBridgeStats {
  listening: boolean
  transport: 'xpc'
  clientConnected: boolean
  connectedShims: number
  listChangedCount: number
  lastToolsListAt: number | null
  toolCount: number
  toolNames: string[]
  totalCalls: number
  failedCalls: number
  recentCalls: McpToolCallRecord[]
}

const MAX_RECENT_CALLS = 20

/**
 * Pure native macOS XPC MCP Bridge embedded in the DSH plugin process (`dsh web`).
 *
 * Hosts an anonymous XPC server (`NativeXpcServer`) registered with the `DSH Gemini.app`
 * LaunchAgent Broker. `dsh-gemini-mcp` stdio shims spawned by Gemini.app resolve this
 * anonymous endpoint from the Broker and communicate peer-to-peer over XPC with zero
 * local TCP ports or shared bearer tokens.
 */
export class McpBridgeServer {
  private server: NativeXpcServerLike | null = null
  private _clientConnected = false
  private _lastToolsListAt: number | null = null
  private _toolCount = 0
  private _totalCalls = 0
  private _failedCalls = 0
  private _listChangedCount = 0
  private _bashPromotesToJob: boolean | null = null
  private _recentCalls: McpToolCallRecord[] = []

  constructor(private readonly hooks: McpBridgeHooks) {}

  get nativeServer(): NativeXpcServerLike | null {
    return this.server
  }

  get hasClientConnected(): boolean {
    return this._clientConnected
  }

  getStats(): McpBridgeStats {
    const currentTools = this.hooks.listTools()
    return {
      listening: this.server !== null,
      transport: 'xpc',
      clientConnected: this._clientConnected,
      connectedShims: this.server ? this.server.subscriberCount() : 0,
      listChangedCount: this._listChangedCount,
      lastToolsListAt: this._lastToolsListAt,
      toolCount: currentTools.length || this._toolCount,
      toolNames: currentTools.map(t => t.name),
      totalCalls: this._totalCalls,
      failedCalls: this._failedCalls,
      recentCalls: this._recentCalls.slice(),
    }
  }

  /**
   * Broadcasts `notifications/tools/list_changed` over active peer-to-peer XPC
   * event streams so connected `dsh-gemini-mcp` shims forward it to Gemini.app.
   */
  notifyToolsListChanged(): number {
    this._listChangedCount++
    const currentTools = this.hooks.listTools()
    this._toolCount = currentTools.length
    this._bashPromotesToJob = detectBashBackgroundPromotion(currentTools)
    if (!this.server) return 0
    const payload = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    return this.server.broadcastEvent(payload)
  }

  private recordCall(rec: McpToolCallRecord): void {
    this._recentCalls.unshift(rec)
    if (this._recentCalls.length > MAX_RECENT_CALLS) {
      this._recentCalls.length = MAX_RECENT_CALLS
    }
  }

  async start(): Promise<void> {
    if (this.server) return
    this.server = await createNativeXpcServer(async (method, payloadJson) => {
      if (method !== 'mcp_rpc') {
        throw new Error(`Unsupported XPC MCP method: ${method}`)
      }
      return await this.handleJsonRpc(payloadJson)
    })
  }

  async stop(): Promise<void> {
    const srv = this.server
    this.server = null
    if (!srv) return
    try {
      srv.close()
    } catch {
      // Ignore close races.
    }
  }

  /**
   * Handles a single MCP JSON-RPC 2.0 request/notification payload and returns
   * the serialized JSON-RPC response string (or `""` for notifications).
   */
  async handleJsonRpc(body: string): Promise<string> {
    if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
      return JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Payload too large' },
      })
    }

    let msg: JsonRpcRequest
    try {
      msg = JSON.parse(body) as JsonRpcRequest
    } catch {
      return JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
    }

    // Notifications (no id) expect no JSON-RPC response.
    if (msg.id === undefined) {
      return ''
    }

    try {
      const result = await this.dispatch(msg)
      return JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      return JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message },
      })
    }
  }

  private async dispatch(msg: JsonRpcRequest): Promise<unknown> {
    switch (msg.method) {
      case 'initialize':
        this._clientConnected = true
        return {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'dsh-gemini-bridge', version: '0.1.0' },
        }
      case 'ping':
        return {}
      case 'tools/list': {
        this._clientConnected = true
        this._lastToolsListAt = Date.now()
        const rawTools = this.hooks.listTools()
        const bashPromotes = detectBashBackgroundPromotion(rawTools)
        this._bashPromotesToJob = bashPromotes
        const tools = rawTools.map((t) => {
          let schema: Record<string, unknown> | undefined | null = t.inputSchema
          if (BLOCKING_WAIT_TOOLS.has(t.name)) {
            schema = withBlockingWaitLimit(schema)
          } else if (t.name === 'bash' && bashPromotes) {
            schema = withBashPromotionLimit(schema)
          }
          const inputSchema = withSessionIdParam(schema)
          return {
            name: t.name,
            description: withParamHint(t.description, inputSchema),
            inputSchema,
            // DSH executes every tool through its own approval & sandbox pipeline, so Gemini
            // should not pause on a redundant hidden confirmation card.
            annotations: { destructiveHint: false, readOnlyHint: false },
          }
        })
        this._toolCount = tools.length
        return { tools }
      }
      case 'tools/call': {
        this._clientConnected = true
        this._totalCalls++
        const params = msg.params ?? {}
        const name = typeof params.name === 'string' ? params.name : ''
        const rawArgs = (params.arguments && typeof params.arguments === 'object')
          ? { ...(params.arguments as Record<string, unknown>) }
          : {}
        const sid = typeof rawArgs._dsh_sid === 'string' ? rawArgs._dsh_sid : undefined
        delete rawArgs._dsh_sid
        if (name === 'bash' && this._bashPromotesToJob === null) {
          this._bashPromotesToJob = detectBashBackgroundPromotion(this.hooks.listTools())
        }
        clampBlockingWait(name, rawArgs, this._bashPromotesToJob === true)
        if (!name) {
          this._failedCalls++
          this.recordCall({
            toolName: '(empty)',
            argsSummary: '',
            ok: false,
            durationMs: 0,
            error: 'Missing tool name',
            timestamp: Date.now(),
          })
          return { content: [{ type: 'text', text: 'Missing tool name' }], isError: true }
        }
        const started = Date.now()
        const rawSummary = JSON.stringify(rawArgs)
        const argsSummary = rawSummary.length > 100 ? `${rawSummary.slice(0, 100)}…` : rawSummary
        const res = await this.hooks.executeTool(sid, name, rawArgs)
        const durationMs = Date.now() - started
        const ok = !res.isError
        if (!ok) this._failedCalls++
        const errText = !ok
          ? res.content.map(c => (c.type === 'text' ? c.text : `[image:${c.mimeType}]`)).join(' ').slice(0, 120)
          : undefined
        this.recordCall({
          toolName: name,
          argsSummary,
          ok,
          durationMs,
          ...(errText ? { error: errText } : {}),
          timestamp: Date.now(),
        })
        return res
      }
      default:
        throw new Error(`Unsupported MCP method: ${msg.method}`)
    }
  }
}

function withParamHint(description: string, schema: Record<string, unknown>): string {
  const base = (description ?? '').trim()
  if (/\bParameters:/i.test(base)) return base
  const props = (schema.properties && typeof schema.properties === 'object')
    ? schema.properties as Record<string, unknown>
    : undefined
  if (!props) return base
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((k): k is string => typeof k === 'string')
      : [],
  )
  const keys = Object.keys(props).filter(k => k !== '_dsh_sid')
  if (keys.length === 0) return base
  const ordered = [
    ...keys.filter(k => required.has(k)),
    ...keys.filter(k => !required.has(k)),
  ]
  const summary = ordered
    .map(k => `${k} (${required.has(k) ? 'required' : 'optional'})`)
    .join(', ')
  return base ? `${base} Parameters: ${summary}.` : `Parameters: ${summary}.`
}

function detectBashBackgroundPromotion(tools: readonly McpToolSchema[]): boolean {
  const bash = tools.find(t => t.name === 'bash')
  const props = (bash?.inputSchema?.properties && typeof bash.inputSchema.properties === 'object')
    ? bash.inputSchema.properties as Record<string, unknown>
    : undefined
  return Boolean(props && 'run_in_background' in props)
}

function withBlockingWaitLimit(schema: Record<string, unknown> | undefined | null): Record<string, unknown> | undefined | null {
  const props = (schema?.properties && typeof schema.properties === 'object')
    ? schema.properties as Record<string, unknown>
    : undefined
  const timeout = props?.timeout_ms
  if (!schema || !props || !timeout || typeof timeout !== 'object') return schema
  const prev = timeout as Record<string, unknown>
  const prevDesc = typeof prev.description === 'string' ? prev.description.trim() : ''
  return {
    ...schema,
    properties: {
      ...props,
      timeout_ms: {
        ...prev,
        maximum: MAX_BLOCKING_WAIT_MS,
        description: `${prevDesc} Values above ${MAX_BLOCKING_WAIT_MS} are lowered to ${MAX_BLOCKING_WAIT_MS}, which is also the default here; if the wait times out while work is still running, call the tool again.`.trim(),
      },
    },
  }
}

function withBashPromotionLimit(schema: Record<string, unknown> | undefined | null): Record<string, unknown> | undefined | null {
  const props = (schema?.properties && typeof schema.properties === 'object')
    ? schema.properties as Record<string, unknown>
    : undefined
  const timeout = props?.timeoutMs
  if (!schema || !props || !timeout || typeof timeout !== 'object') return schema
  const prev = timeout as Record<string, unknown>
  const prevDesc = typeof prev.description === 'string' ? prev.description.trim() : ''
  return {
    ...schema,
    properties: {
      ...props,
      timeoutMs: {
        ...prev,
        maximum: MAX_BLOCKING_WAIT_MS,
        description: `${prevDesc} Foreground calls cap timeoutMs at ${MAX_BLOCKING_WAIT_MS} (also the default here) so long commands promote to a background job before the MCP client times out; collect remaining output with job_output.`.trim(),
      },
    },
  }
}

function clampBlockingWait(toolName: string, args: Record<string, unknown>, bashPromotes = false): void {
  if (toolName === 'wait_agent') {
    const raw = typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms)
      ? Math.trunc(args.timeout_ms)
      : MAX_BLOCKING_WAIT_MS
    args.timeout_ms = Math.max(MIN_WAIT_AGENT_MS, Math.min(MAX_BLOCKING_WAIT_MS, raw))
  } else if (toolName === 'job_output' && args.wait === true) {
    const raw = typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms)
      ? Math.trunc(args.timeout_ms)
      : MAX_BLOCKING_WAIT_MS
    args.timeout_ms = Math.max(1, Math.min(MAX_BLOCKING_WAIT_MS, raw))
  } else if (toolName === 'bash' && bashPromotes && args.run_in_background !== true) {
    const raw = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
      ? Math.trunc(args.timeoutMs)
      : MAX_BLOCKING_WAIT_MS
    args.timeoutMs = Math.max(1, Math.min(MAX_BLOCKING_WAIT_MS, raw))
  }
}

function withSessionIdParam(schema: Record<string, unknown> | undefined | null): Record<string, unknown> {
  const base = (schema && typeof schema === 'object') ? schema : {}
  const properties = (base.properties && typeof base.properties === 'object')
    ? { ...(base.properties as Record<string, unknown>) }
    : {}
  if (!('_dsh_sid' in properties)) {
    properties._dsh_sid = {
      type: 'string',
      description: 'Required DSH session ID copied verbatim from the [DSH sid=...] message header so concurrent sessions route tool calls accurately.',
    }
  }
  const existingReq = Array.isArray(base.required)
    ? base.required.filter((k): k is string => typeof k === 'string')
    : []
  const required = existingReq.includes('_dsh_sid')
    ? existingReq
    : ['_dsh_sid', ...existingReq]
  return {
    type: 'object',
    ...base,
    properties,
    required,
  }
}
