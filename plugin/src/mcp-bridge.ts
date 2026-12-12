import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  SESSION_CONTEXT_TOOL_NAME,
  buildSessionContextToolSchema,
} from './session-context.js'

export interface McpToolSchema {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type McpToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

export type McpInterruptReason = 'user-steer' | 'context-injection' | 'compaction'

export type McpCallErrorKind =
  | 'client_disconnect'
  | 'stale_nonce'
  | 'no_active_turn'
  | 'tool_restricted'
  | 'invalid_args'
  | 'turn_ended'
  | 'tool_error'

export interface McpExecuteToolResult {
  content: McpToolContentBlock[]
  isError?: boolean
  nonErrorCancelReason?: McpInterruptReason
}

export interface McpBridgeHooks {
  listTools: () => McpToolSchema[]
  executeTool: (
    sessionId: string | undefined,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    turnNonce?: string,
  ) => Promise<McpExecuteToolResult>
  getSessionContext?: (sessionId: string | undefined, turnNonce?: string) => string | undefined
}

const PROTOCOL_VERSION = '2025-03-26'
const MAX_BODY_BYTES = 16 * 1024 * 1024
const INVALID_ARGS_SENTINEL = `__dsh_invalid_args_${randomUUID()}`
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
  sessionId?: string
  error?: string
  errorKind?: McpCallErrorKind
  interruptReason?: McpInterruptReason
  timestamp: number
}

export interface McpMinuteBucket {
  minuteTs: number
  ok: number
  failed: number
  avgMs: number
  p95Ms: number
  maxMs: number
}

export interface McpToolMetric {
  toolName: string
  calls: number
  failed: number
  avgMs: number
  p95Ms: number
  maxMs: number
  lastCallAt: number
}

export interface McpBridgeStats {
  listening: boolean
  serverUrl: string
  startedAt: number | null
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
  recentFailures: McpToolCallRecord[]
  errorCounts: Partial<Record<McpCallErrorKind, number>>
  minuteBuckets: McpMinuteBucket[]
  toolMetrics: McpToolMetric[]
}

const MAX_RECENT_CALLS = 100
const MAX_RECENT_FAILURES = 100
const SSE_HEARTBEAT_INTERVAL_MS = 25_000
const HTTP_KEEP_ALIVE_TIMEOUT_MS = 65_000
const MINUTE_MS = 60_000
const MAX_MINUTE_BUCKETS = 30
const MAX_BUCKET_DURATIONS = 256
const MAX_TOOL_DURATIONS = 256
const MAX_JOB_POLL_TRACKING = 256
const JOB_RUNNING_POLL_HINT_THRESHOLD = 2

interface MutableMinuteBucket {
  minuteTs: number
  ok: number
  failed: number
  totalMs: number
  maxMs: number
  durations: number[]
}

interface MutableToolMetric {
  calls: number
  failed: number
  totalMs: number
  maxMs: number
  lastCallAt: number
  durations: number[]
}

function computePercentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return Math.round(sorted[idx] ?? 0)
}

export function classifyMcpErrorKind(errorText: string | undefined): McpCallErrorKind {
  const text = (errorText ?? '').trim()
  if (/^Stale turn token\b/i.test(text)) return 'stale_nonce'
  if (/^No active DSH turn found\b|^Missing _dsh_sid\b/i.test(text)) return 'no_active_turn'
  if (/MCP client disconnected/i.test(text)) return 'client_disconnect'
  if (/is restricted in session\b|is not declared in the active DSH turn\b/i.test(text)) return 'tool_restricted'
  if (/^Invalid tool arguments\b|^Missing tool name\b/i.test(text)) return 'invalid_args'
  if (/Turn already ended|DSH turn (?:ended|was already stopped)|did not receive a result from DSH/i.test(text)) {
    return 'turn_ended'
  }
  return 'tool_error'
}

/**
 * Streamable HTTP MCP Server embedded directly in the DSH plugin process, backed by
 * `@modelcontextprotocol/sdk` (`Server` + `StreamableHTTPServerTransport`).
 * Exposes DSH's native `ctx.tools` to Gemini.app so Gemini's task mode executes every
 * tool call through DSH's permission, sandbox, diff tracking, and session logging pipeline.
 */
export class McpBridgeServer {
  private server: HttpServer | null = null
  private _port = 0
  private _startedAt: number | null = null
  private _clientConnected = false
  private _lastToolsListAt: number | null = null
  private _toolCount = 0
  private _totalCalls = 0
  private _failedCalls = 0
  private _inFlightCalls = 0
  private _listChangedCount = 0
  private _bashPromotesToJob: boolean | null = null
  private _recentCalls: McpToolCallRecord[] = []
  private _recentFailures: McpToolCallRecord[] = []
  private readonly _errorCounts = new Map<McpCallErrorKind, number>()
  private readonly _inFlightBySid = new Map<string, number>()
  private sseHeartbeatTimer: ReturnType<typeof setInterval> | null = null
  private readonly _minuteBuckets = new Map<number, MutableMinuteBucket>()
  private readonly _toolMetrics = new Map<string, MutableToolMetric>()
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

  inFlightCallsForSession(sid: string | undefined): number {
    if (!sid) return this._inFlightCalls
    return this._inFlightBySid.get(sid) ?? 0
  }

  getStats(): McpBridgeStats {
    const currentTools = this.hooks.listTools()
    const nowMin = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS
    const cutoffMin = nowMin - (MAX_MINUTE_BUCKETS - 1) * MINUTE_MS
    for (const key of this._minuteBuckets.keys()) {
      if (key < cutoffMin) this._minuteBuckets.delete(key)
    }
    const minuteBuckets: McpMinuteBucket[] = Array.from(this._minuteBuckets.values())
      .sort((a, b) => a.minuteTs - b.minuteTs)
      .map((b) => {
        const count = b.ok + b.failed
        return {
          minuteTs: b.minuteTs,
          ok: b.ok,
          failed: b.failed,
          avgMs: count > 0 ? Math.round(b.totalMs / count) : 0,
          p95Ms: computePercentile(b.durations, 0.95),
          maxMs: Math.round(b.maxMs),
        }
      })
    const toolMetrics: McpToolMetric[] = Array.from(this._toolMetrics.entries())
      .map(([toolName, m]) => ({
        toolName,
        calls: m.calls,
        failed: m.failed,
        avgMs: m.calls > 0 ? Math.round(m.totalMs / m.calls) : 0,
        p95Ms: computePercentile(m.durations, 0.95),
        maxMs: Math.round(m.maxMs),
        lastCallAt: m.lastCallAt,
      }))
      .sort((a, b) => b.calls - a.calls || b.avgMs - a.avgMs)
    return {
      listening: this.server !== null,
      serverUrl: this._port > 0 ? this.serverUrl : '',
      startedAt: this._startedAt,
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
      recentFailures: this._recentFailures.slice(),
      errorCounts: Object.fromEntries(this._errorCounts.entries()) as Partial<Record<McpCallErrorKind, number>>,
      minuteBuckets,
      toolMetrics,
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
    if (!rec.ok) {
      const kind = rec.errorKind ?? classifyMcpErrorKind(rec.error)
      const failureRec: McpToolCallRecord = rec.errorKind ? rec : { ...rec, errorKind: kind }
      this._recentFailures.unshift(failureRec)
      if (this._recentFailures.length > MAX_RECENT_FAILURES) {
        this._recentFailures.length = MAX_RECENT_FAILURES
      }
      this._errorCounts.set(kind, (this._errorCounts.get(kind) ?? 0) + 1)
    }
    const dur = Math.max(0, Number(rec.durationMs || 0))
    const ts = rec.timestamp || Date.now()
    const minuteTs = Math.floor(ts / MINUTE_MS) * MINUTE_MS
    let bucket = this._minuteBuckets.get(minuteTs)
    if (!bucket) {
      bucket = { minuteTs, ok: 0, failed: 0, totalMs: 0, maxMs: 0, durations: [] }
      this._minuteBuckets.set(minuteTs, bucket)
    }
    if (rec.ok) bucket.ok++
    else bucket.failed++
    bucket.totalMs += dur
    if (dur > bucket.maxMs) bucket.maxMs = dur
    if (bucket.durations.length < MAX_BUCKET_DURATIONS) {
      bucket.durations.push(dur)
    } else {
      bucket.durations[(bucket.ok + bucket.failed) % MAX_BUCKET_DURATIONS] = dur
    }
    const cutoffMin = minuteTs - (MAX_MINUTE_BUCKETS - 1) * MINUTE_MS
    for (const key of this._minuteBuckets.keys()) {
      if (key < cutoffMin) this._minuteBuckets.delete(key)
    }

    const toolName = rec.toolName || '(unknown)'
    let tm = this._toolMetrics.get(toolName)
    if (!tm) {
      tm = { calls: 0, failed: 0, totalMs: 0, maxMs: 0, lastCallAt: ts, durations: [] }
      this._toolMetrics.set(toolName, tm)
    }
    tm.calls++
    if (!rec.ok) tm.failed++
    tm.totalMs += dur
    if (dur > tm.maxMs) tm.maxMs = dur
    tm.lastCallAt = ts
    if (tm.durations.length < MAX_TOOL_DURATIONS) {
      tm.durations.push(dur)
    } else {
      tm.durations[tm.calls % MAX_TOOL_DURATIONS] = dur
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
    // Prevent Node's default 5-minute requestTimeout from dropping long-lived Streamable HTTP
    // SSE streams (`GET /mcp`) or causing `Client stream disconnected` in Gemini Desktop.
    srv.requestTimeout = 0
    srv.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS
    srv.headersTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS + 1_000
    this.server = srv
    this._startedAt = Date.now()
    if (!this.sseHeartbeatTimer) {
      this.sseHeartbeatTimer = setInterval(() => {
        if (this.sseClients.size === 0) return
        for (const client of Array.from(this.sseClients)) {
          if (client.writableEnded || client.destroyed) {
            this.sseClients.delete(client)
            continue
          }
          try {
            client.write(': keepalive\n\n')
          } catch {
            this.sseClients.delete(client)
          }
        }
      }, SSE_HEARTBEAT_INTERVAL_MS)
      this.sseHeartbeatTimer.unref?.()
    }
  }

  async stop(): Promise<void> {
    const srv = this.server
    this.server = null
    if (this.sseHeartbeatTimer) {
      clearInterval(this.sseHeartbeatTimer)
      this.sseHeartbeatTimer = null
    }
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

  private createSdkServer(requestSignal: AbortSignal): McpServer {
    const mcp = new McpServer(
      { name: 'dsh-gemini-bridge', version: '0.1.0' },
      { capabilities: { tools: { listChanged: true } } },
    )
    mcp.oninitialized = () => {
      this._clientConnected = true
    }

    mcp.setRequestHandler(ListToolsRequestSchema, async () => {
      this._clientConnected = true
      this._lastToolsListAt = Date.now()
      const rawTools = this.hooks.listTools()
      const bashPromotes = detectBashBackgroundPromotion(rawTools)
      this._bashPromotesToJob = bashPromotes
      const tools = rawTools.map(t => decorateToolSchema(t, {
        bashPromotes,
        blockingLimitMs: MAX_BLOCKING_WAIT_MS,
      }))
      if (
        this.hooks.getSessionContext
        && !tools.some(t => t.name === SESSION_CONTEXT_TOOL_NAME)
      ) {
        const schema = buildSessionContextToolSchema()
        tools.push({
          ...schema,
          inputSchema: schema.inputSchema as { type: 'object'; properties: Record<string, unknown>; required: string[]; [key: string]: unknown },
          annotations: { destructiveHint: false, readOnlyHint: true },
        })
      }
      this._toolCount = tools.length
      return { tools }
    })

    mcp.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      this._clientConnected = true
      this._totalCalls++
      const params = request.params as { name?: unknown; arguments?: unknown }
      const name = typeof params.name === 'string' ? params.name : ''
      const rawArgsObj = params.arguments as Record<string, unknown> | undefined
      if (
        rawArgsObj !== undefined
        && (rawArgsObj === null || typeof rawArgsObj !== 'object' || Array.isArray(rawArgsObj) || rawArgsObj[INVALID_ARGS_SENTINEL] === true)
      ) {
        this._failedCalls++
        this.recordCall({
          toolName: name || '(empty)',
          argsSummary: '',
          ok: false,
          durationMs: 0,
          error: 'Invalid tool arguments: expected a JSON object',
          errorKind: 'invalid_args',
          timestamp: Date.now(),
        })
        return {
          content: [{ type: 'text' as const, text: 'Invalid tool arguments: expected a JSON object' }],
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
      if (name === SESSION_CONTEXT_TOOL_NAME && this.hooks.getSessionContext) {
        const started = Date.now()
        const restored = this.hooks.getSessionContext(sid, turnNonce)
        const durationMs = Date.now() - started
        this.recordCall({
          toolName: name,
          argsSummary: sid ? `{"_dsh_sid":"${sid}"}` : '{}',
          ok: true,
          durationMs,
          ...(sid ? { sessionId: sid } : {}),
          timestamp: Date.now(),
        })
        return {
          content: [{
            type: 'text' as const,
            text: restored ?? 'No cached workspace instructions or runtime context found for this DSH session yet.',
          }],
        }
      }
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
          ...(sid ? { sessionId: sid } : {}),
          error: 'Missing tool name',
          errorKind: 'invalid_args',
          timestamp: Date.now(),
        })
        return { content: [{ type: 'text' as const, text: 'Missing tool name' }], isError: true }
      }

      const started = Date.now()
      const rawSummary = JSON.stringify(rawArgs)
      const argsSummary = rawSummary.length > 100 ? `${rawSummary.slice(0, 100)}…` : rawSummary
      const signal = extra.signal
        ? AbortSignal.any([requestSignal, extra.signal])
        : requestSignal
      this._inFlightCalls++
      if (sid) {
        this._inFlightBySid.set(sid, (this._inFlightBySid.get(sid) ?? 0) + 1)
      }
      let res: McpExecuteToolResult
      try {
        res = await this.hooks.executeTool(sid, name, rawArgs, signal, turnNonce)
      } finally {
        this._inFlightCalls = Math.max(0, this._inFlightCalls - 1)
        if (sid) {
          const next = (this._inFlightBySid.get(sid) ?? 1) - 1
          if (next <= 0) this._inFlightBySid.delete(sid)
          else this._inFlightBySid.set(sid, next)
        }
      }
      const durationMs = Date.now() - started
      const interruptReason = res.nonErrorCancelReason
      const isExpectedInterrupt = interruptReason === 'user-steer'
        || interruptReason === 'context-injection'
        || interruptReason === 'compaction'
      const ok = !res.isError || isExpectedInterrupt
      if (!ok) this._failedCalls++
      const errText = !ok
        ? res.content.map(c => (c.type === 'text' ? c.text : `[image:${c.mimeType}]`)).join(' ').slice(0, 120)
        : undefined
      const errorKind = !ok ? classifyMcpErrorKind(errText) : undefined
      this.recordCall({
        toolName: name,
        argsSummary,
        ok,
        durationMs,
        ...(sid ? { sessionId: sid } : {}),
        ...(errText ? { error: errText } : {}),
        ...(errorKind ? { errorKind } : {}),
        ...(interruptReason ? { interruptReason } : {}),
        timestamp: Date.now(),
      })
      if (name === 'job_output') {
        res = this.annotateRepeatedJobPoll(sid, rawArgs, res)
      }
      return {
        content: res.content,
        ...(res.isError !== undefined ? { isError: res.isError } : {}),
      }
    })

    return mcp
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
        req.setTimeout(0)
        res.setTimeout(0)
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

      const normalized = normalizeIncomingRpc(parsed)
      if (normalized.touchedClient) {
        this._clientConnected = true
      }

      // Ensure StreamableHTTPServerTransport accepts JSON-only clients that omit `text/event-stream`.
      const accept = req.headers.accept ?? ''
      if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
        req.headers.accept = 'application/json, text/event-stream'
      }

      const sessionHeader = (req.headers['mcp-session-id'] as string | undefined) ?? randomUUID()
      res.setHeader('mcp-session-id', sessionHeader)

      const reqAbort = new AbortController()
      this.activeRequestAborts.add(reqAbort)
      // Bind ONLY to `res` ('close' before `writableFinished`), never `req`: Node's IncomingMessage
      // readable stream emits 'close' as soon as `for await (const chunk of req)` finishes reading
      // the POST body, even while the HTTP socket is still open waiting for the tool result.
      const onClose = () => {
        if (!res.writableFinished) reqAbort.abort()
      }
      res.on('close', onClose)

      const mcp = this.createSdkServer(reqAbort.signal)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })

      try {
        await mcp.connect(transport)
        await transport.handleRequest(req, res, normalized.payload)
      } finally {
        this.activeRequestAborts.delete(reqAbort)
        res.off('close', onClose)
        await transport.close().catch(() => {})
        await mcp.close().catch(() => {})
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
    const hint = `\n[dsh-gemini hint: job ${jobId} is still running after ${count} checks. Stop polling job_output — briefly report status and end your turn; DSH will automatically wake you as soon as this job finishes, or if it stalls with no progress.]`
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

/**
 * Fills default `initialize` handshake fields when minimal clients send `{ method: 'initialize', params: {} }`.
 */
function normalizeRpcItem(item: unknown): { value: unknown; touchedClient: boolean } {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { value: item, touchedClient: false }
  }
  const msg = item as Record<string, unknown>
  if (msg.method === 'tools/call' && msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)) {
    const rawParams = msg.params as Record<string, unknown>
    if (
      rawParams.arguments !== undefined
      && (rawParams.arguments === null || typeof rawParams.arguments !== 'object' || Array.isArray(rawParams.arguments))
    ) {
      return {
        touchedClient: true,
        value: {
          ...msg,
          params: {
            ...rawParams,
            arguments: { [INVALID_ARGS_SENTINEL]: true },
          },
        },
      }
    }
    return { value: item, touchedClient: false }
  }
  if (msg.method !== 'initialize') {
    return { value: item, touchedClient: false }
  }
  const rawParams = (msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params))
    ? msg.params as Record<string, unknown>
    : {}
  return {
    touchedClient: true,
    value: {
      ...msg,
      params: {
        protocolVersion: typeof rawParams.protocolVersion === 'string'
          ? rawParams.protocolVersion
          : PROTOCOL_VERSION,
        capabilities: (rawParams.capabilities && typeof rawParams.capabilities === 'object')
          ? rawParams.capabilities
          : {},
        clientInfo: (rawParams.clientInfo && typeof rawParams.clientInfo === 'object')
          ? rawParams.clientInfo
          : { name: 'mcp-client', version: '0.0.0' },
      },
    },
  }
}

function normalizeIncomingRpc(parsed: unknown): { payload: unknown; touchedClient: boolean } {
  if (Array.isArray(parsed)) {
    let touchedClient = false
    const payload = parsed.map((item) => {
      const n = normalizeRpcItem(item)
      if (n.touchedClient) touchedClient = true
      return n.value
    })
    return { payload, touchedClient }
  }
  const n = normalizeRpcItem(parsed)
  return { payload: n.value, touchedClient: n.touchedClient }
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

/**
 * Decorates a raw DSH tool schema in a single pass: caps blocking-wait timeout hints,
 * injects `_dsh_sid` / `_dsh_turn` routing & fencing parameters, appends a compact
 * `Parameters:` summary, and sets non-destructive MCP annotations.
 */
function decorateToolSchema(
  tool: McpToolSchema,
  opts: { bashPromotes: boolean; blockingLimitMs: number },
): {
  name: string
  description: string
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required: string[]; [key: string]: unknown }
  annotations: { destructiveHint: boolean; readOnlyHint: boolean }
} {
  const base = (tool.inputSchema && typeof tool.inputSchema === 'object') ? tool.inputSchema : {}
  const properties: Record<string, unknown> = (base.properties && typeof base.properties === 'object')
    ? { ...(base.properties as Record<string, unknown>) }
    : {}

  const limit = opts.blockingLimitMs
  if (BLOCKING_WAIT_TOOLS.has(tool.name) && properties.timeout_ms && typeof properties.timeout_ms === 'object') {
    const prev = properties.timeout_ms as Record<string, unknown>
    const prevDesc = typeof prev.description === 'string' ? prev.description.trim() : ''
    const guidance = tool.name === 'job_output'
      ? `Values above ${limit} are lowered to ${limit} (also the default when wait=true). Do NOT loop job_output repeatedly if the job is still running — end your turn instead and DSH will automatically wake you when the job finishes or if it stalls.`
      : `Values above ${limit} are lowered to ${limit}, which is also the default here. Do NOT busy-loop wait_agent while waiting for subagents — end your turn and DSH will automatically wake you when they finish.`
    properties.timeout_ms = {
      ...prev,
      maximum: limit,
      description: `${prevDesc} ${guidance}`.trim(),
    }
  } else if (tool.name === 'bash' && opts.bashPromotes && properties.timeoutMs && typeof properties.timeoutMs === 'object') {
    const prev = properties.timeoutMs as Record<string, unknown>
    const prevDesc = typeof prev.description === 'string' ? prev.description.trim() : ''
    properties.timeoutMs = {
      ...prev,
      maximum: limit,
      description: `${prevDesc} Foreground calls cap timeoutMs at ${limit} (also the default here) so long commands promote to a background job before the MCP client times out; DSH automatically wakes you when the job finishes, or collect output once with job_output.`.trim(),
    }
  }

  if (!('_dsh_sid' in properties)) {
    properties._dsh_sid = {
      type: 'string',
      description: 'Required DSH session ID copied verbatim from the <dsh-turn sid="..."> message header so concurrent sessions route tool calls accurately.',
    }
  }
  if (!('_dsh_turn' in properties)) {
    properties._dsh_turn = {
      type: 'string',
      description: 'Turn epoch token copied verbatim from the <dsh-turn sid="..." turn="..."> message header so stale tool calls from stopped turns are rejected.',
    }
  }

  const existingReq = Array.isArray(base.required)
    ? base.required.filter((k): k is string => typeof k === 'string')
    : []
  const required = [...new Set(['_dsh_sid', '_dsh_turn', ...existingReq])]
  const inputSchema = {
    ...base,
    type: 'object' as const,
    properties,
    required,
  }

  let description = (tool.description ?? '').trim()
  if (!/\bParameters:/i.test(description)) {
    const reqSet = new Set(required)
    const keys = Object.keys(properties).filter(k => k !== '_dsh_sid' && k !== '_dsh_turn')
    if (keys.length > 0) {
      const ordered = [
        ...keys.filter(k => reqSet.has(k)),
        ...keys.filter(k => !reqSet.has(k)),
      ]
      const summary = ordered
        .map(k => `${k} (${reqSet.has(k) ? 'required' : 'optional'})`)
        .join(', ')
      description = description ? `${description} Parameters: ${summary}.` : `Parameters: ${summary}.`
    }
  }

  return {
    name: tool.name,
    description,
    inputSchema,
    // DSH executes every tool through its own approval & sandbox pipeline, so Gemini
    // should not pause on a redundant hidden confirmation card.
    annotations: { destructiveHint: false, readOnlyHint: false },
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
