import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'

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
    signal?: AbortSignal,
    turnNonce?: string,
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

/**
 * Lightweight Streamable HTTP MCP Server embedded directly in the DSH plugin process.
 * Exposes DSH's native `ctx.tools` to Gemini.app so Gemini's task mode executes every
 * tool call through DSH's permission, sandbox, diff tracking, and session logging pipeline.
 */
export interface McpToolCallRecord {
  toolName: string
  argsSummary: string
  ok: boolean
  durationMs: number
  error?: string
  timestamp: number
}

class JsonRpcMethodNotFoundError extends Error {
  constructor(method: string) {
    super(`Unsupported MCP method: ${method}`)
    this.name = 'JsonRpcMethodNotFoundError'
  }
}

export interface McpBridgeStats {
  listening: boolean
  serverUrl: string
  clientConnected: boolean
  sseListeners: number
  listChangedCount: number
  lastToolsListAt: number | null
  toolCount: number
  toolNames: string[]
  totalCalls: number
  failedCalls: number
  inFlightCalls: number
  recentCalls: McpToolCallRecord[]
}

const MAX_RECENT_CALLS = 20
const MAX_JOB_POLL_TRACKING = 256
const JOB_RUNNING_POLL_HINT_THRESHOLD = 2

export class McpBridgeServer {
  private server: Server | null = null
  private _port = 0
  private _clientConnected = false
  private _lastToolsListAt: number | null = null
  private _toolCount = 0
  private _totalCalls = 0
  private _failedCalls = 0
  private _inFlightCalls = 0
  private _listChangedCount = 0
  private _bashPromotesToJob: boolean | null = null
  private _recentCalls: McpToolCallRecord[] = []
  private readonly sseClients = new Set<ServerResponse>()
  private readonly activeRequestAborts = new Set<AbortController>()
  private readonly jobRunningPolls = new Map<string, number>()

  constructor(
    private readonly token: string,
    private readonly hooks: McpBridgeHooks,
    private readonly desiredPort = 0,
  ) {}

  get port(): number {
    return this._port
  }

  get serverUrl(): string {
    return `http://127.0.0.1:${this._port}/mcp`
  }

  get hasClientConnected(): boolean {
    return this._clientConnected
  }

  get inFlightCalls(): number {
    return this._inFlightCalls
  }

  getStats(): McpBridgeStats {
    const currentTools = this.hooks.listTools()
    return {
      listening: this.server !== null,
      serverUrl: this._port > 0 ? this.serverUrl : '',
      clientConnected: this._clientConnected,
      sseListeners: this.sseClients.size,
      listChangedCount: this._listChangedCount,
      lastToolsListAt: this._lastToolsListAt,
      toolCount: currentTools.length || this._toolCount,
      toolNames: currentTools.map(t => t.name),
      totalCalls: this._totalCalls,
      failedCalls: this._failedCalls,
      inFlightCalls: this._inFlightCalls,
      recentCalls: this._recentCalls.slice(),
    }
  }

  /**
   * Broadcasts `notifications/tools/list_changed` across any open Streamable HTTP
   * SSE notification channels (`GET /mcp`) so connected MCP clients refresh `tools/list`.
   */
  notifyToolsListChanged(): number {
    this._listChangedCount++
    const currentTools = this.hooks.listTools()
    this._toolCount = currentTools.length
    this._bashPromotesToJob = detectBashBackgroundPromotion(currentTools)
    if (this.sseClients.size === 0) return 0
    const frame = `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`
    let sent = 0
    for (const res of Array.from(this.sseClients)) {
      if (res.writableEnded || res.destroyed) {
        this.sseClients.delete(res)
        continue
      }
      try {
        res.write(frame)
        sent++
      } catch {
        this.sseClients.delete(res)
      }
    }
    return sent
  }

  private recordCall(rec: McpToolCallRecord): void {
    this._recentCalls.unshift(rec)
    if (this._recentCalls.length > MAX_RECENT_CALLS) {
      this._recentCalls.length = MAX_RECENT_CALLS
    }
  }

  async start(): Promise<void> {
    if (this.server) return
    const srv = createServer((req, res) => {
      this.handleHttp(req, res).catch(() => {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'internal error' }))
          } catch {
            // Connection already closed.
          }
        }
      })
    })
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(this.desiredPort, '127.0.0.1', () => {
        srv.off('error', reject)
        const addr = srv.address() as AddressInfo
        this._port = addr.port
        resolve()
      })
    })
    this.server = srv
  }

  async stop(): Promise<void> {
    const srv = this.server
    this.server = null
    for (const ac of this.activeRequestAborts) {
      ac.abort()
    }
    this.activeRequestAborts.clear()
    for (const client of this.sseClients) {
      try {
        if (!client.writableEnded && !client.destroyed) client.end()
      } catch {
        // Ignore socket close races.
      }
    }
    this.sseClients.clear()
    if (!srv) return
    const closePromise = new Promise<void>(resolve => srv.close(() => resolve()))
    srv.closeIdleConnections?.()
    srv.closeAllConnections?.()
    await closePromise
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const auth = req.headers.authorization ?? ''
      if (auth !== `Bearer ${this.token}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }

      let pathname: string
      try {
        pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid url' }))
        return
      }
      if (pathname !== '/mcp') {
        res.writeHead(404)
        res.end()
        return
      }

      if (req.method === 'DELETE') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      // Streamable HTTP server-to-client SSE channel for notifications (e.g. tools/list_changed).
      // Per MCP 2025-03-26 Streamable HTTP spec, clients opening an SSE stream MUST send
      // `Accept: text/event-stream`; plain GET probes without it receive 405 Method Not Allowed.
      if (req.method === 'GET' && (req.headers.accept ?? '').includes('text/event-stream')) {
        const sessionHeader = (req.headers['mcp-session-id'] as string | undefined) ?? randomUUID()
        this._clientConnected = true
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'mcp-session-id': sessionHeader,
        })
        res.write(': connected\n\n')
        this.sseClients.add(res)
        const cleanup = () => {
          this.sseClients.delete(res)
        }
        req.on('close', cleanup)
        res.on('close', cleanup)
        return
      }

      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'GET, POST, DELETE' })
        res.end()
        return
      }

      const chunks: Buffer[] = []
      let totalBytes = 0
      try {
        for await (const chunk of req) {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
          totalBytes += buf.byteLength
          if (totalBytes > MAX_BODY_BYTES) {
            res.writeHead(413, { 'content-type': 'application/json', connection: 'close' })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload too large' } }))
            return
          }
          chunks.push(buf)
        }
      } catch {
        // Client disconnected mid-request (e.g. Gemini MCP timeout / ECONNRESET / aborted).
        if (!res.writableEnded && !res.destroyed) {
          res.end()
        }
        return
      }
      const body = Buffer.concat(chunks).toString('utf8')

      let parsed: unknown
      try {
        parsed = JSON.parse(body)
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
        return
      }

      const reqAbort = new AbortController()
      this.activeRequestAborts.add(reqAbort)
      // Bind ONLY to `res` ('close' before `writableFinished`), never `req`: Node's IncomingMessage
      // readable stream emits 'close' as soon as `for await (const chunk of req)` finishes reading
      // the POST body, even while the HTTP socket is still open waiting for the tool result.
      const onClose = () => {
        if (!res.writableFinished) reqAbort.abort()
      }
      res.on('close', onClose)

      try {
        if (Array.isArray(parsed)) {
          if (parsed.length === 0) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }))
            return
          }
          const sessionHeader = (req.headers['mcp-session-id'] as string | undefined) ?? randomUUID()
          const responses: unknown[] = []
          for (const item of parsed) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
              responses.push({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })
              continue
            }
            const itemReq = item as JsonRpcRequest
            if (itemReq.id === undefined) {
              try { await this.dispatch(itemReq, reqAbort.signal) } catch {}
              continue
            }
            try {
              const result = await this.dispatch(itemReq, reqAbort.signal)
              responses.push({ jsonrpc: '2.0', id: itemReq.id, result })
            } catch (err: unknown) {
              const code = err instanceof JsonRpcMethodNotFoundError ? -32601 : -32603
              const message = err instanceof Error ? err.message : String(err)
              responses.push({ jsonrpc: '2.0', id: itemReq.id, error: { code, message } })
            }
          }
          if (!res.writableEnded && !res.destroyed) {
            if (responses.length === 0) {
              res.writeHead(202)
              res.end()
            } else {
              res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sessionHeader })
              res.end(JSON.stringify(responses))
            }
          }
          return
        }

        if (!parsed || typeof parsed !== 'object') {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }))
          return
        }
        const msg = parsed as JsonRpcRequest

        // Notifications (no id) require HTTP 202 with empty body.
        if (msg.id === undefined) {
          res.writeHead(202)
          res.end()
          return
        }

        const sessionHeader = (req.headers['mcp-session-id'] as string | undefined) ?? randomUUID()
        try {
          const result = await this.dispatch(msg, reqAbort.signal)
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, {
              'content-type': 'application/json',
              'mcp-session-id': sessionHeader,
            })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
          }
        } catch (err: unknown) {
          const code = err instanceof JsonRpcMethodNotFoundError ? -32601 : -32603
          const message = err instanceof Error ? err.message : String(err)
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, {
              'content-type': 'application/json',
              'mcp-session-id': sessionHeader,
            })
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code, message },
            }))
          }
        }
      } finally {
        this.activeRequestAborts.delete(reqAbort)
        res.off('close', onClose)
      }
    } catch {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal server error' } }))
        } catch {
          // Ignore socket write errors after disconnect.
        }
      }
    }
  }

  private async dispatch(msg: JsonRpcRequest, signal?: AbortSignal): Promise<unknown> {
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
            schema = withBlockingWaitLimit(t.name, schema)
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
        if (
          params.arguments !== undefined
          && (params.arguments === null || typeof params.arguments !== 'object' || Array.isArray(params.arguments))
        ) {
          this._failedCalls++
          this.recordCall({
            toolName: name || '(empty)',
            argsSummary: '',
            ok: false,
            durationMs: 0,
            error: 'Invalid tool arguments: expected a JSON object',
            timestamp: Date.now(),
          })
          return {
            content: [{ type: 'text', text: 'Invalid tool arguments: expected a JSON object' }],
            isError: true,
          }
        }
        const rawArgs = params.arguments
          ? { ...(params.arguments as Record<string, unknown>) }
          : {}
        const rawSid = typeof rawArgs._dsh_sid === 'string' ? rawArgs._dsh_sid.trim() : ''
        const sid = rawSid.length > 0 ? rawSid : undefined
        delete rawArgs._dsh_sid
        const turnNonce = typeof rawArgs._dsh_turn === 'string' && rawArgs._dsh_turn.trim().length > 0
          ? rawArgs._dsh_turn.trim()
          : undefined
        delete rawArgs._dsh_turn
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
        this._inFlightCalls++
        let res: { content: McpToolContentBlock[]; isError?: boolean }
        try {
          res = await this.hooks.executeTool(sid, name, rawArgs, signal, turnNonce)
        } finally {
          this._inFlightCalls = Math.max(0, this._inFlightCalls - 1)
        }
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
        if (name === 'job_output') {
          res = this.annotateRepeatedJobPoll(sid, rawArgs, res)
        }
        return res
      }
      default:
        throw new JsonRpcMethodNotFoundError(String(msg.method))
    }
  }

  private annotateRepeatedJobPoll(
    sid: string | undefined,
    args: Record<string, unknown>,
    res: { content: McpToolContentBlock[]; isError?: boolean },
  ): { content: McpToolContentBlock[]; isError?: boolean } {
    const jobId = typeof args.job_id === 'string'
      ? args.job_id
      : (typeof args.id === 'string' ? args.id : '')
    if (!jobId) return res
    const key = `${sid ?? ''}:${jobId}`
    const fullText = res.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    const stillRunning = !res.isError && /\[status:\s*running\b/.test(fullText)
    if (!stillRunning) {
      this.jobRunningPolls.delete(key)
      return res
    }
    const count = (this.jobRunningPolls.get(key) ?? 0) + 1
    if (!this.jobRunningPolls.has(key) && this.jobRunningPolls.size >= MAX_JOB_POLL_TRACKING) {
      const oldest = this.jobRunningPolls.keys().next().value
      if (oldest !== undefined) this.jobRunningPolls.delete(oldest)
    }
    this.jobRunningPolls.set(key, count)
    if (count < JOB_RUNNING_POLL_HINT_THRESHOLD) return res
    const hint = `\n[dsh-gemini hint: job ${jobId} is still running after ${count} checks. Stop polling job_output — briefly report status and end your turn; DSH will automatically wake you with a completion notice as soon as this job finishes.]`
    const content = res.content.map(b => ({ ...b }))
    for (let i = content.length - 1; i >= 0; i--) {
      const blk = content[i]
      if (blk && blk.type === 'text') {
        content[i] = { type: 'text', text: `${blk.text}${hint}` }
        return { ...res, content }
      }
    }
    content.push({ type: 'text', text: hint.trimStart() })
    return { ...res, content }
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
  const keys = Object.keys(props).filter(k => k !== '_dsh_sid' && k !== '_dsh_turn')
  if (keys.length === 0) return base
  // List required parameters first so truncated previews still show mandatory keys.
  const ordered = [
    ...keys.filter(k => required.has(k)),
    ...keys.filter(k => !required.has(k)),
  ]
  const summary = ordered
    .map(k => `${k} (${required.has(k) ? 'required' : 'optional'})`)
    .join(', ')
  return base ? `${base} Parameters: ${summary}.` : `Parameters: ${summary}.`
}

/**
 * True when DSH's `bash` tool is backed by `tool-jobs` (`run_in_background` is exposed), meaning
 * an expired `timeoutMs` promotes the command to a background job instead of killing it.
 */
function detectBashBackgroundPromotion(tools: readonly McpToolSchema[]): boolean {
  const bash = tools.find(t => t.name === 'bash')
  const props = (bash?.inputSchema?.properties && typeof bash.inputSchema.properties === 'object')
    ? bash.inputSchema.properties as Record<string, unknown>
    : undefined
  return Boolean(props && 'run_in_background' in props)
}

/** Advertises `MAX_BLOCKING_WAIT_MS` on the `timeout_ms` parameter of a blocking wait tool. */
function withBlockingWaitLimit(
  toolName: string,
  schema: Record<string, unknown> | undefined | null,
): Record<string, unknown> | undefined | null {
  const props = (schema?.properties && typeof schema.properties === 'object')
    ? schema.properties as Record<string, unknown>
    : undefined
  const timeout = props?.timeout_ms
  if (!schema || !props || !timeout || typeof timeout !== 'object') return schema
  const prev = timeout as Record<string, unknown>
  const prevDesc = typeof prev.description === 'string' ? prev.description.trim() : ''
  const guidance = toolName === 'job_output'
    ? `Values above ${MAX_BLOCKING_WAIT_MS} are lowered to ${MAX_BLOCKING_WAIT_MS} (also the default when wait=true). Do NOT loop job_output repeatedly if the job is still running — end your turn instead and DSH will automatically wake you with a completion notice when the job finishes.`
    : `Values above ${MAX_BLOCKING_WAIT_MS} are lowered to ${MAX_BLOCKING_WAIT_MS}, which is also the default here. Do NOT busy-loop wait_agent while waiting for subagents — end your turn and DSH will automatically wake you when they finish.`
  return {
    ...schema,
    properties: {
      ...props,
      timeout_ms: {
        ...prev,
        maximum: MAX_BLOCKING_WAIT_MS,
        description: `${prevDesc} ${guidance}`.trim(),
      },
    },
  }
}

/** Advertises `MAX_BLOCKING_WAIT_MS` on foreground `bash.timeoutMs` when expiry promotes to a background job. */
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
        description: `${prevDesc} Foreground calls cap timeoutMs at ${MAX_BLOCKING_WAIT_MS} (also the default here) so long commands promote to a background job before the MCP client times out; DSH automatically wakes you when the job finishes, or collect output once with job_output.`.trim(),
      },
    },
  }
}

/** Keeps blocking waits below Gemini's MCP client timeout (see `MAX_BLOCKING_WAIT_MS`). */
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
  if (!('_dsh_turn' in properties)) {
    properties._dsh_turn = {
      type: 'string',
      description: 'Turn epoch token copied verbatim from the [DSH sid=... turn=...] message header so stale tool calls from stopped turns are rejected.',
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
