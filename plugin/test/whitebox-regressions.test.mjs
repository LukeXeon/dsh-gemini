import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dist/index.js'
import {
  DeepGeminiAdapter,
  isGeminiReplayState,
  isOwnMcpConfirmationCard,
} from '../dist/adapter.js'
import { dispatchConfirmationCard } from '../dist/adapter-cards.js'
import { computeMarkdownDelta } from '../dist/adapter-prompt.js'
import { runCompactionStream } from '../dist/auxiliary-local.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { ensureDaemonRunning } from '../dist/daemon-launcher.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import { persistModelCatalog } from '../dist/model-catalog.js'
import { SessionSyncStore } from '../dist/session-sync.js'
import { SessionTitleTracker } from '../dist/title-tracker.js'
import { extractGeminiTurnsFromSessionEvents } from '../dist/token-activity.js'
import { SessionTurnQueue, TurnBridgeRegistry, TurnConcurrencyGate } from '../dist/turn-bridge.js'
import { setXpcTransportFactoryForTest } from '../dist/xpc-binding.js'
import { createHttpBackedXpcTransport } from './helpers.mjs'

async function drainStream(adapter, options) {
  const chunks = []
  for await (const chunk of adapter.stream(options)) {
    chunks.push(chunk)
  }
  return chunks
}

test('P0-1a: retryWithFreshChat releases session lock and concurrency slot on materializeImages failure or image overflow', async () => {
  let attempt = 0
  const mockDaemon = {
    async *sendTurnStream(payload) {
      attempt++
      if (attempt === 1) {
        assert.equal(payload.chatId, 'chat_missing_1')
        yield { type: 'error', message: '无法在 Gemini 中打开对话: chat_missing_1' }
        return
      }
      yield { type: 'started', chatId: 'chat_fresh_ok', turnId: payload.turnId }
      yield { type: 'done', chatId: 'chat_fresh_ok', turnId: payload.turnId, reason: 'completed', markdown: 'recovered' }
    },
    async stopTurn() { return { submitted: false } },
    async stopChat() { return true },
    async pressCard() { return true },
  }

  let failReads = true
  let readCalls = 0
  const attachments = {
    async readImage() {
      readCalls++
      if (failReads && readCalls >= 2) throw new Error('disk read failure during retry')
      return {
        data: Buffer.from('89504e470d0a1a0a', 'hex'),
        ref: { attachmentId: 'img_1', mediaType: 'image/png', width: 1, height: 1, bytes: 8 },
      }
    },
  }

  const registry = new TurnBridgeRegistry()
  const adapter = new DeepGeminiAdapter(mockDaemon, registry, () => attachments, 'dsh')
  const imgBlock = {
    type: 'image',
    attachment: { attachmentId: 'img_1', mediaType: 'image/png', width: 1, height: 1, bytes: 8 },
  }

  // Seed a stale chatId via replayState so first turn tries reusedChatId -> triggers retryWithFreshChat -> materializeImages throws
  await assert.rejects(
    () => drainStream(adapter, {
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_retry_lock',
      messages: [
        { role: 'user', content: 'initial question' },
        {
          role: 'assistant',
          content: 'ok',
          source: { replayState: { response: { geminiChatId: 'chat_missing_1', syncedCount: 1, sessionId: 'sess_retry_lock' } } },
        },
        { role: 'user', content: [{ type: 'text', text: 'follow up' }, imgBlock] },
      ],
    }),
    /disk read failure during retry/,
  )
  assert.equal(readCalls, 2)

  // Lock and concurrency slot must have been released: a subsequent turn on the exact same sessionId must succeed immediately
  failReads = false
  const okChunks = await drainStream(adapter, {
    provider: 'deepgemini',
    model: 'Gemini 3.1 Pro',
    sessionId: 'sess_retry_lock',
    messages: [{ role: 'user', content: 'next turn after failure' }],
  })
  assert.equal(okChunks.at(-1).reason.kind, 'stop')
  assert.ok(okChunks.some(c => c.type === 'text-delta' && c.text.includes('recovered')))
})

test('P0-1b: multi-step turn unconditionally clears activeTurnTools on completion even when step 2 omits options.tools', async () => {
  const registry = new TurnBridgeRegistry()
  const activeToolEvents = []
  let resolveStep2
  const step2Gate = new Promise((r) => { resolveStep2 = r })

  const mockDaemon = {
    async *sendTurnStream(payload) {
      yield { type: 'started', chatId: 'chat_tools_clean', turnId: payload.turnId }
      setTimeout(() => {
        void registry.dispatchMcpToolCall('sess_tools_clean', 'read', { file_path: 'a.ts' }, undefined, registry.getTurn('sess_tools_clean').turnNonce).then(() => {
          resolveStep2()
        })
      }, 15)
      await step2Gate
      yield { type: 'done', chatId: 'chat_tools_clean', turnId: payload.turnId, reason: 'completed', markdown: 'all done' }
    },
    async stopTurn() { return { submitted: false } },
    async stopChat() { return true },
    async pressCard() { return true },
  }

  const adapter = new DeepGeminiAdapter(
    mockDaemon,
    registry,
    () => undefined,
    'dsh',
    undefined,
    undefined,
    undefined,
    {
      onActiveToolsChange: (key, tools) => {
        activeToolEvents.push({ key, cleared: tools === undefined, count: tools?.length ?? 0 })
      },
    },
  )

  // Step 1 provides explicit options.tools
  const step1 = await drainStream(adapter, {
    provider: 'deepgemini',
    model: 'Gemini 3.1 Pro',
    sessionId: 'sess_tools_clean',
    tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: 'read a.ts' }],
  })
  const toolEnd = step1.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.ok(toolEnd)

  // Step 2 omits options.tools (hasExplicitTools === false)
  const step2 = await drainStream(adapter, {
    provider: 'deepgemini',
    model: 'Gemini 3.1 Pro',
    sessionId: 'sess_tools_clean',
    messages: [
      { role: 'user', content: 'read a.ts' },
      { role: 'assistant', content: [toolEnd.block] },
      { role: 'tool', toolCallId: toolEnd.block.id, content: 'file body' },
    ],
  })
  assert.equal(step2.at(-1).reason.kind, 'stop')
  assert.deepEqual(activeToolEvents.at(-1), { key: 'sess_tools_clean', cleared: true, count: 0 })
})

test('P0-2: runEphemeralAuxiliaryStream emits TIMEOUT error when idle timeout closes XPC stream cleanly', async () => {
  const scenarios = [
    { name: 'no output before timeout', emitPartial: false },
    { name: 'partial text before timeout', emitPartial: true },
  ]

  for (const sc of scenarios) {
    const mockDaemon = {
      async *sendTurnStream(payload, signal) {
        yield { type: 'started', chatId: 'chat_aux_timeout', turnId: payload.turnId }
        if (sc.emitPartial) {
          yield { type: 'observation', chatId: 'chat_aux_timeout', busy: true, steps: [], markdown: 'partial...', card: null }
        }
        // Simulate native XPC stream.close() causing nextEvent() -> null and normal loop exit without throwing
        await new Promise((resolve) => {
          if (signal?.aborted) resolve()
          else signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
      async stopTurn() { return { submitted: true, chatId: 'chat_aux_timeout' } },
      async deleteChat() { return true },
    }

    const adapter = new DeepGeminiAdapter(
      mockDaemon,
      new TurnBridgeRegistry(),
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      { streamIdleTimeoutMs: 40 },
    )

    const keepAlive = setTimeout(() => {}, 2_000)
    let chunks
    try {
      chunks = await drainStream(adapter, {
        provider: 'deepgemini',
        model: 'Gemini 3.1 Pro',
        purpose: 'title',
        messages: [{ role: 'user', content: 'summarize title' }],
      })
    } finally {
      clearTimeout(keepAlive)
    }
    const finish = chunks.at(-1)
    assert.equal(finish.type, 'finish', sc.name)
    assert.equal(finish.reason.kind, 'error', sc.name)
    assert.equal(finish.reason.failure.code, 'TIMEOUT', sc.name)
    if (sc.emitPartial) {
      assert.ok(chunks.some(c => c.type === 'block-end' && c.block.text === 'partial...'))
    }
  }
})

test('P0-3: isOwnMcpConfirmationCard fails closed on unknown external cards and matches explicit own MCP server', () => {
  // Unknown external actions with empty toolDisplay & details must return false (no fail-open)
  assert.equal(
    isOwnMcpConfirmationCard({ key: 'k1', title: 'Allow Contacts access?', buttons: [] }, 'dsh'),
    false,
  )
  assert.equal(
    isOwnMcpConfirmationCard({ key: 'k2', title: '确认执行', buttons: [] }, 'dsh'),
    false,
  )
  assert.equal(
    isOwnMcpConfirmationCard({ key: 'k3', title: 'Allow Contacts access?', buttons: [] }, ''),
    false,
  )

  // Free-form text cannot establish ownership of an external connector.
  assert.equal(
    isOwnMcpConfirmationCard({ key: 'k4', title: 'Allow tool from "dsh"?', buttons: [] }, 'dsh'),
    false,
  )
  assert.equal(
    isOwnMcpConfirmationCard({ key: 'k5', title: '确认执行', details: 'dsh:read {"file_path":"a.ts"}', buttons: [] }, 'dsh'),
    false,
  )
  assert.equal(
    isOwnMcpConfirmationCard({ key: 'k6', title: 'Run execute_mcp', buttons: [] }, 'dsh'),
    false,
  )
  assert.equal(
    isOwnMcpConfirmationCard({ key: 'k7', title: 'Confirm', toolDisplay: 'dsh:bash', buttons: [] }, 'dsh'),
    false,
  )
  assert.equal(isOwnMcpConfirmationCard({ title: 'Dsh', toolDisplay: 'job list' }, 'dsh', new Set(['job_list'])), true)
})

test('P1-4a: McpBridgeServer trims _dsh_sid, rejects non-object arguments, returns 413 cleanly, and stops with open connections', async () => {
  const receivedCalls = []
  const bridge = new McpBridgeServer('secret-tok', {
    listTools: () => [{ name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } }],
    executeTool: async (sid, name, args) => {
      receivedCalls.push({ sid, name, args })
      return { content: [{ type: 'text', text: `sid=${sid ?? 'none'}` }] }
    },
  })
  await bridge.start()

  const sseAbort = new AbortController()
  try {
    // 1. Trimmed _dsh_sid vs whitespace-only _dsh_sid
    const trimmedRes = await fetch(bridge.serverUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read', arguments: { _dsh_sid: '  sess_trim  ', path: 'x' } },
      }),
    }).then(r => r.json())
    assert.equal(trimmedRes.result.content[0].text, 'sid=sess_trim')

    const blankRes = await fetch(bridge.serverUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read', arguments: { _dsh_sid: '   \t\n  ', path: 'y' } },
      }),
    }).then(r => r.json())
    assert.equal(blankRes.result.content[0].text, 'sid=none')

    // 2. Array and null arguments must be rejected with isError: true
    for (const badArgs of [['a', 'b'], null, 'string-arg']) {
      const badRes = await fetch(bridge.serverUrl, {
        method: 'POST',
        headers: { authorization: 'Bearer secret-tok', 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'read', arguments: badArgs },
        }),
      }).then(r => r.json())
      assert.equal(badRes.result.isError, true)
      assert.match(badRes.result.content[0].text, /expected a JSON object/i)
    }
    assert.equal(receivedCalls.length, 2)

    // 3. Oversized payload (> 16 MiB) returns HTTP 413 JSON cleanly without immediate socket reset
    const hugeBody = 'a'.repeat(16 * 1024 * 1024 + 64)
    const tooLarge = await fetch(bridge.serverUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-tok', 'content-type': 'application/json' },
      body: hugeBody,
    })
    assert.equal(tooLarge.status, 413)
    const tooLargeJson = await tooLarge.json()
    assert.equal(tooLargeJson.error.code, -32600)

    // 4. Open an SSE listener and verify stop() completes promptly via closeAllConnections()
    const sseRes = await fetch(bridge.serverUrl, {
      method: 'GET',
      headers: { authorization: 'Bearer secret-tok', accept: 'text/event-stream' },
      signal: sseAbort.signal,
    })
    assert.equal(sseRes.status, 200)
    const stopStart = Date.now()
    await bridge.stop()
    await sseRes.body?.cancel().catch(() => {})
    assert.ok(Date.now() - stopStart < 2_000, 'stop() must not hang with open connections')
  } finally {
    sseAbort.abort()
    await bridge.stop()
  }
})

test('P1-4b: index.ts rejects unmatched _dsh_sid/_dsh_turn even when idle, and rejects bare calls while idle', async () => {
  let registeredAdapter = null
  let mcpUrl = ''
  let mcpToken = ''
  let fallbackCount = 0
  const cleanups = []
  let holdSse = null

  const mockDaemon = createServer((req, res) => {
    if (req.url === '/turns' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: 'chat_iso_1', turnId: 1 })}\n\n`)
      holdSse = res
      req.on('close', () => res.end())
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const daemonPort = mockDaemon.address().port

  const baseTransport = createHttpBackedXpcTransport(`http://127.0.0.1:${daemonPort}`)
  setXpcTransportFactoryForTest(() => ({
    ...baseTransport,
    async request(method, payloadJson, timeoutMs) {
      if (method === 'health') return JSON.stringify({ mcpConfig: { registered: true, configuredUrl: mcpUrl } })
      if (method === 'mcp_register') {
        mcpToken = JSON.parse(payloadJson).token
        return JSON.stringify({ changed: false, restarted: false })
      }
      return await baseTransport.request(method, payloadJson, timeoutMs)
    },
  }))

  apply({
    logger: {
      info(msg) {
        const m = msg.match(/listening on (http:\/\/[^\s]+)/)
        if (m) mcpUrl = m[1]
      },
      warn() {},
      error() {},
      debug() {},
    },
    llm: {
      registerAdapter(_p, adapter) {
        registeredAdapter = adapter
        return () => {}
      },
    },
    agents: { get: () => undefined },
    tools: {
      getAll: () => [{ name: 'read', description: 'Read file', parameters: {} }],
      execute: async () => {
        fallbackCount++
        return { results: [{ result: { content: 'fallback-ok', isError: false } }] }
      },
    },
    on() { return () => {} },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
      return () => c?.()
    },
    emit() {},
  }, { autoStartDaemon: false, autoRegisterMcp: true })

  for (let i = 0; i < 40 && (!mcpUrl || !mcpToken); i++) await new Promise(r => setTimeout(r, 15))
  assert.ok(mcpUrl && mcpToken && registeredAdapter)

  const turnAbort = new AbortController()
  try {
    // Bare calls may come from an ordinary Gemini chat and must never execute.
    const idleRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read', arguments: { path: 'a.txt' } },
      }),
    }).then(r => r.json())
    assert.equal(idleRes.result.isError, true)
    assert.equal(fallbackCount, 0)

    // 1b. With NO active turns, calls carrying _dsh_sid must be rejected without fallback
    const idleSidRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'read', arguments: { _dsh_sid: 'sess_idle_unit_test' } } }),
    }).then(r => r.json())
    assert.equal(idleSidRes.result.isError, true)
    assert.equal(fallbackCount, 0)

    // 2. Start an active turn on sess_active_1; call with unknown non-empty _dsh_sid must be rejected
    const activeTurn = drainStream(registeredAdapter, {
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_active_1',
      signal: turnAbort.signal,
      messages: [{ role: 'user', content: 'busy' }],
    })
    for (let i = 0; i < 60 && !holdSse; i++) await new Promise(r => setTimeout(r, 15))

    const rogueRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + mcpToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read', arguments: { _dsh_sid: 'sess_unknown_stale', _dsh_turn: '11002233' } },
      }),
    }).then(r => r.json())
    assert.equal(rogueRes.result.isError, true)
    assert.match(rogueRes.result.content[0].text, /No active DSH turn found/)
    assert.equal(fallbackCount, 0, 'Must NOT fall back to ctx.tools.execute when active turns exist')

    turnAbort.abort()
    await activeTurn
  } finally {
    setXpcTransportFactoryForTest(null)
    try { holdSse?.end() } catch {}
    for (const c of cleanups) c()
    mockDaemon.closeAllConnections?.()
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('P1-5: MCP tool call aborted inside coalescing window is skipped without emitting ghost tool-call', async () => {
  const registry = new TurnBridgeRegistry()
  const callAbort = new AbortController()
  let mcpResultPromise

  const mockDaemon = {
    async *sendTurnStream(payload) {
      yield { type: 'started', chatId: 'chat_ghost', turnId: payload.turnId }
      setTimeout(() => {
        mcpResultPromise = registry.dispatchMcpToolCall('sess_ghost', 'bash', { command: 'rm -rf /tmp/x' }, callAbort.signal, registry.getTurn('sess_ghost').turnNonce)
        // Abort before the queued batch is handed to DSH.
        queueMicrotask(() => callAbort.abort())
      }, 10)
      await new Promise(r => setTimeout(r, 120))
      yield { type: 'done', chatId: 'chat_ghost', turnId: payload.turnId, reason: 'completed', markdown: 'no ghost tool' }
    },
    async stopTurn() { return { submitted: false } },
    async stopChat() { return true },
    async pressCard() { return true },
  }

  const adapter = new DeepGeminiAdapter(mockDaemon, registry, () => undefined, 'dsh')
  const chunks = await drainStream(adapter, {
    provider: 'deepgemini',
    model: 'Gemini 3.1 Pro',
    sessionId: 'sess_ghost',
    messages: [{ role: 'user', content: 'test ghost' }],
  })

  const mcpRes = await mcpResultPromise
  assert.equal(mcpRes.isError, true)
  assert.equal(chunks.some(c => c.type === 'tool-call-delta'), false, 'Aborted MCP call must not be yielded to DSH')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text.includes('no ghost tool')))
})

test('P1-6: a failed background app launch reports async ENOENT without crashing DSH', async t => {
  const warnings = []
  const spawn = childProcess.spawn
  const dir = await mkdtemp(join(tmpdir(), 'deepgemini-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const app = join(dir, 'DeepGemini.app')
  await mkdir(app)
  t.mock.method(childProcess, 'spawn', (path, args, options) => {
    assert.equal(path, '/usr/bin/open')
    assert.deepEqual(args, ['-g', '-j', '-a', app, '--args', '--background'])
    return spawn(join(dir, 'missing-open'), [], options)
  })
  const result = await ensureDaemonRunning({
    daemon: { xpcServiceName: 'test.unavailable', async health() { throw Error('offline') } },
    daemonAppPath: app, timeoutMs: 200,
    logger: { info() {}, warn: msg => warnings.push(msg) },
  })
  assert.equal(result.online, false)
  assert.ok(warnings.some(w => w.includes('ENOENT')))
})

test('P1-7: DaemonClient.sendTurnStream closes late-resolving XPC stream when signal aborts during openStream', async () => {
  let closed = false
  let resolveOpen
  const transport = {
    async request() { return '{}' },
    openStream() {
      return new Promise((resolve) => {
        resolveOpen = resolve
      })
    },
  }
  const client = new DaemonClient(transport)
  const ac = new AbortController()

  const iter = client.sendTurnStream({ turnId: 1, text: 'hi', images: [] }, ac.signal)[Symbol.asyncIterator]()
  const nextPromise = iter.next()
  ac.abort()
  await assert.rejects(() => nextPromise, /abort/i)

  // Late resolution of native XPC stream must be auto-closed immediately
  resolveOpen({
    async nextEvent() { return null },
    close() { closed = true },
  })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(closed, true)
})

test('P2-8: isGeminiReplayState validates fields and SessionSyncStore checks compactionHash on sessionDelivered', () => {
  // isGeminiReplayState strict validation
  assert.equal(isGeminiReplayState({ geminiChatId: '', syncedCount: 1 }), false)
  assert.equal(isGeminiReplayState({ geminiChatId: '   ', syncedCount: 1 }), false)
  assert.equal(isGeminiReplayState({ geminiChatId: 'chat_1', syncedCount: -1 }), false)
  assert.equal(isGeminiReplayState({ geminiChatId: 'chat_1', syncedCount: Number.NaN }), false)
  assert.equal(isGeminiReplayState({ geminiChatId: 'chat_1', syncedCount: Number.POSITIVE_INFINITY }), false)
  assert.equal(isGeminiReplayState({ geminiChatId: 'chat_1', syncedCount: 0 }), true)
  assert.equal(isGeminiReplayState({ geminiChatId: 'chat_1', syncedCount: 4 }), true)

  // SessionSyncStore: old pre-compaction sessionDelivered watermark must not truncate post-compaction messages
  const store = new SessionSyncStore()
  store.recordTurnDelivered('sess_compact_wm', undefined, 5)
  const postCompactMessages = [
    { role: 'user', content: '<compacted-summary>Summary of earlier turns</compacted-summary>' },
    { role: 'user', content: 'new question 1' },
    { role: 'assistant', content: 'new answer 1' },
    { role: 'user', content: 'new question 2' },
    { role: 'assistant', content: 'new answer 2' },
    { role: 'user', content: 'new question 3' },
  ]
  const resolved = store.resolveReplayState('sess_compact_wm', postCompactMessages)
  assert.equal(resolved.deliveredCount, 0, 'Pre-compaction sessionDelivered watermark must be ignored after compaction')
})

test('P2-9: extractGeminiTurnsFromSessionEvents sums per-step usage on multi-step tool-calling turns and deduplicates attempts', () => {
  const base = 1796700000000
  const src = { provider: 'deepgemini', model: 'Gemini 3.1 Pro' }
  const turns = extractGeminiTurnsFromSessionEvents([
    { seq: 0, time: base, type: 'request/header', data: { header: { config: src } } },
    { seq: 1, time: base + 100, type: 'turn/start', data: { turn: 1 } },
    // Step 1 attempt (replaced by step 1 settled assistant/message, not double-counted)
    { seq: 2, time: base + 900, type: 'assistant/attempt', data: { turn: 1, step: 1, stream: [{ type: 'usage', usage: { inputTokens: 800, cacheReadTokens: 1200, outputTokens: 80, reasoningTokens: 30, totalTokens: 2080 } }] } },
    // Step 1: settled intermediate tool-calls step
    { seq: 3, time: base + 1000, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 800, cacheReadTokens: 1200, outputTokens: 100, reasoningTokens: 40, totalTokens: 2100 }, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'read' }], source: src } } },
    // Step 2: final stop step (usage delivered via v2/v4 stream chunk)
    { seq: 4, time: base + 3000, type: 'assistant/message', data: { turn: 1, step: 2, stream: [{ type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 1500, outputTokens: 350, reasoningTokens: 90, totalTokens: 2850 } }], message: { role: 'assistant', content: [{ type: 'text', text: 'Done!' }], source: src } } },
    // Synthetic 0-token auxiliary message must not affect step totals
    { seq: 5, time: base + 3100, type: 'assistant/message', data: { turn: 1, step: 3, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, message: { role: 'assistant', content: [{ type: 'text', text: 'Title' }], source: src } } },
  ])
  assert.equal(turns.length, 1)
  assert.deepEqual(turns[0].usage, { inputTokens: 1800, cacheReadTokens: 2700, outputTokens: 450, reasoningTokens: 130, totalTokens: 4950 })
})

test('P2-10: computeMarkdownDelta fallback slice protects UTF-16 surrogate pair boundaries', () => {
  // Diverge early so anchor match fails, and align prev.length inside the surrogate pair of 😀 (\uD83D\uDE00)
  const prev = 'abX123456' // length 9
  const next = 'abY12345😀tail' // index 8 is \uD83D (high surrogate), index 9 is \uDE00 (low surrogate)
  assert.equal(prev.length, 9)
  assert.equal(next.charCodeAt(8), 0xd83d)
  assert.equal(next.charCodeAt(9), 0xde00)

  const { delta, nextBaseline } = computeMarkdownDelta(prev, next, false)
  assert.equal(nextBaseline, next)
  const firstCode = delta.charCodeAt(0)
  assert.equal(firstCode >= 0xdc00 && firstCode <= 0xdfff, false, 'delta must not start with a lone low surrogate')
  assert.equal(delta, '😀tail')
})

test('P2-11: dispatchConfirmationCard skips daemon.pressCard if signal aborts while decideExternalCardApproval is pending', async () => {
  let pressCalls = 0
  let resolveDecision
  const ac = new AbortController()
  const turn = { pressedCards: new Set() }
  const daemon = {
    async pressCard() {
      pressCalls++
      return true
    },
  }
  dispatchConfirmationCard({
    daemon,
    mcpServerName: 'dsh',
    knownToolNames: new Set(['read']),
    decideExternalCardApproval: () => new Promise((resolve) => { resolveDecision = resolve }),
    turn,
    sid: 'sess_card_abort',
    chatId: 'chat_card_1',
    card: { key: 'ext_card_1', title: 'Allow Calendar access?', buttons: [{ id: 'btn_allow', title: 'Allow' }] },
    signal: ac.signal,
  })
  ac.abort()
  resolveDecision('deny')
  await new Promise(r => setTimeout(r, 20))
  assert.equal(pressCalls, 0)
  assert.equal(turn.pressedCards.has('ext_card_1'), false)
})

test('P2-12: runCompactionStream defers syncStore.clearDelivered until lock acquisition succeeds', async () => {
  const syncStore = new SessionSyncStore()
  syncStore.recordTurnDelivered('sess_cmp', 'chat_cmp_1', 6)
  assert.equal(syncStore.getDelivered('sess_cmp'), 6)

  const queue = new SessionTurnQueue()
  const gate = new TurnConcurrencyGate(1)
  const mockDaemon = {
    async *sendTurnStream() {
      yield { type: 'done', chatId: 'chat_cmp_1', turnId: 1, reason: 'completed', markdown: 'summary' }
    },
    async stopTurn() { return { submitted: false } },
  }
  const titleTracker = new SessionTitleTracker(mockDaemon, syncStore, { getTurn: () => undefined })

  // 1. Busy session -> returns local structured summary without clearing delivered watermark
  const busyChunks = []
  for await (const c of runCompactionStream(
    { provider: 'deepgemini', model: 'Gemini 3.1 Pro', sessionId: 'sess_cmp', messages: [{ role: 'user', content: 'hi' }] },
    { daemon: mockDaemon, syncStore, sessionQueue: queue, concurrencyGate: gate, titleTracker, isSessionBusy: () => true },
  )) {
    busyChunks.push(c)
  }
  assert.equal(busyChunks.at(-1).reason.kind, 'stop')
  assert.equal(syncStore.getDelivered('sess_cmp'), 6, 'Busy compaction fallback must not drop delivered watermark')

  // 2. Aborted while waiting on concurrency gate -> must not clear delivered watermark
  const heldLease = await gate.acquire()
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 15)
  const abortedChunks = []
  for await (const c of runCompactionStream(
    { provider: 'deepgemini', model: 'Gemini 3.1 Pro', sessionId: 'sess_cmp', signal: ac.signal, messages: [{ role: 'user', content: 'hi' }] },
    { daemon: mockDaemon, syncStore, sessionQueue: queue, concurrencyGate: gate, titleTracker, isSessionBusy: () => false },
  )) {
    abortedChunks.push(c)
  }
  heldLease.release()
  assert.equal(abortedChunks.at(-1).reason.kind, 'aborted')
  assert.equal(syncStore.getDelivered('sess_cmp'), 6, 'Aborted compaction must not drop delivered watermark')

  // 3. Normal compaction execution -> clears delivered watermark
  const okChunks = []
  for await (const c of runCompactionStream(
    { provider: 'deepgemini', model: 'Gemini 3.1 Pro', sessionId: 'sess_cmp', messages: [{ role: 'user', content: 'hi' }] },
    { daemon: mockDaemon, syncStore, sessionQueue: queue, concurrencyGate: gate, titleTracker, isSessionBusy: () => false },
  )) {
    okChunks.push(c)
  }
  assert.equal(okChunks.at(-1).reason.kind, 'stop')
  assert.equal(syncStore.getDelivered('sess_cmp'), undefined)
})

test('P2-13: SessionTitleTracker.dispose stops post-turn polling and session-unarchiving still forgets actually-deleted chat', async () => {
  // Part A: SessionTitleTracker.dispose() halts harvestPostTurnTitle immediately
  let listCalls = 0
  const titled = []
  const tracker = new SessionTitleTracker(
    {
      async listChats() {
        listCalls++
        return [{ chatId: 'chat_t1', title: 'New Chat' }]
      },
      async health() { return { phase: 'ready', chats: [] } },
    },
    new SessionSyncStore(),
    { getTurn: () => undefined },
    {
      titlePostTurnPollIntervalMs: 30,
      titlePostTurnMaxPolls: 20,
      onSessionTitle: (sid, title) => titled.push({ sid, title }),
    },
  )
  tracker.harvestPostTurnTitle('sess_t1', 'chat_t1', 'Gemini 3.1 Pro')
  await new Promise(r => setTimeout(r, 15))
  const callsBeforeDispose = listCalls
  tracker.dispose()
  await new Promise(r => setTimeout(r, 90))
  assert.ok(listCalls <= callsBeforeDispose + 1, 'Polling must stop immediately after dispose()')
  assert.equal(titled.length, 0)

  // Part B: in-flight deleteChat returning true while session-unarchiving cancels attempt must still forgetSessionChat
  let resolveDelete
  const deleteStarted = new Promise((resolve) => {
    resolveDelete = resolve
  })
  let finishDelete
  const deleteGate = new Promise((resolve) => { finishDelete = resolve })

  const fakeDaemon = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    res.setHeader('content-type', 'application/json')
    if (req.method === 'POST' && req.url === '/turns') {
      res.setHeader('content-type', 'text/event-stream')
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: 'chat_unarchive_race', turnId: body.turnId })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'done', chatId: 'chat_unarchive_race', turnId: body.turnId, reason: 'completed', markdown: 'ok' })}\n\n`)
      res.end()
      return
    }
    if (req.method === 'DELETE' && req.url?.startsWith('/chats/')) {
      resolveDelete()
      await deleteGate
      res.end(JSON.stringify({ ok: true, deleted: true }))
      return
    }
    res.end(JSON.stringify({ ok: true, phase: 'ready', models: ['Gemini 3.1 Pro'], chats: [] }))
  })
  await new Promise(r => fakeDaemon.listen(0, '127.0.0.1', r))
  const port = fakeDaemon.address().port
  setXpcTransportFactoryForTest(() => createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))

  const listeners = new Map()
  let registeredAdapter = null
  let effectDispose = null
  try {
    apply({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      tools: { list: () => [], get: () => undefined, execute: async () => ({ content: '' }) },
      agents: { get: () => undefined },
      llm: {
        registerAdapter(_providers, adapter) {
          registeredAdapter = adapter
          return () => {}
        },
      },
      on(event, fn) {
        listeners.set(event, fn)
        return () => listeners.delete(event)
      },
      effect(fn) {
        effectDispose = fn()
      },
    }, {
      provider: 'deepgemini',
      autoStartDaemon: false,
      autoRegisterMcp: false,
      cleanupChatOnArchive: true,
    })

    await drainStream(registeredAdapter, {
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_unarch',
      messages: [{ role: 'user', content: 'hello' }],
    })
    assert.equal(registeredAdapter.getKnownChatId('sess_unarch'), 'chat_unarchive_race')

    listeners.get('workspace/session-archived')?.({ sessionId: 'sess_unarch' })
    await deleteStarted
    // Unarchive arrives while deleteChat is already in flight
    const unarchPromise = listeners.get('workspace/session-unarchiving')?.({ sessionId: 'sess_unarch' })
    finishDelete()
    await unarchPromise
    assert.equal(
      registeredAdapter.getKnownChatId('sess_unarch'),
      undefined,
      'Actually-deleted chatId must still be forgotten even when session-unarchiving cancelled the attempt',
    )
  } finally {
    effectDispose?.()
    setXpcTransportFactoryForTest(null)
    await new Promise(r => fakeDaemon.close(r))
  }
})

test('P2-14: SessionSyncStore and persistModelCatalog clean up orphan .tmp files on rename failure and enforce 0700/0600 modes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deepgemini-atomic-'))
  try {
    // Create directories at the target file paths so renameSync(tmp, target) throws EISDIR
    const syncTargetDir = join(dir, 'sync-as-dir.json')
    const catalogTargetDir = join(dir, 'catalog-as-dir.json')
    await mkdir(syncTargetDir)
    await mkdir(catalogTargetDir)

    const store = new SessionSyncStore(syncTargetDir, 0)
    store.recordTurnDelivered('sess_atomic', 'chat_atomic', 2)
    store.persist()

    persistModelCatalog(catalogTargetDir, ['Gemini 3.1 Pro'], 'Gemini 3.1 Pro')

    const entries = await readdir(dir)
    assert.deepEqual(
      entries.filter(name => name.includes('.tmp.')),
      [],
      'Orphan .tmp files must be removed when renameSync fails',
    )

    // Verify 0700 dir + 0600 file on successful persistModelCatalog
    const nestedDir = join(dir, 'secure-sub')
    const okCatalog = join(nestedDir, 'models.json')
    persistModelCatalog(okCatalog, ['Gemini 3.1 Pro'], 'Gemini 3.1 Pro')
    const dirStat = await stat(nestedDir)
    const fileStat = await stat(okCatalog)
    assert.equal(dirStat.mode & 0o777, 0o700)
    assert.equal(fileStat.mode & 0o777, 0o600)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P2-15: client.js keeps SSE alive across provider switches and ignores slow fetchOnce after newer SSE snapshot', async () => {
  const clientSrc = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let loadedModule = null
  const prevWindow = globalThis.window
  const prevFetch = globalThis.fetch
  const prevEventSource = globalThis.EventSource
  let esCreated = 0
  let esClosed = 0
  const esInstances = []
  let resolveSlowFetch
  const slowFetchPromise = new Promise((resolve) => { resolveSlowFetch = resolve })

  try {
    globalThis.window = {
      __ModuleLoader__: { load(def) { loadedModule = def } },
    }
    globalThis.EventSource = class MockEventSource {
      constructor(url) {
        this.url = url
        esCreated++
        esInstances.push(this)
      }
      close() {
        esClosed++
      }
    }
    globalThis.fetch = () => slowFetchPromise

    new Function(clientSrc)()
    assert.ok(loadedModule)

    // Minimal React hook runner that honors dependency arrays for useEffect
    const stateValues = []
    const effectRecords = []
    let stateIdx = 0
    let effectIdx = 0
    const mockReact = {
      createElement(type, props, ...children) { return { type, props, children } },
      useSyncExternalStore(_sub, getSnap) { return getSnap() },
      useState(init) {
        const i = stateIdx++
        if (!(i in stateValues)) stateValues[i] = init
        return [stateValues[i], (v) => { stateValues[i] = typeof v === 'function' ? v(stateValues[i]) : v }]
      },
      useRef(init) { return { current: init } },
      useEffect(fn, deps) {
        const i = effectIdx++
        const prev = effectRecords[i]
        const changed = !prev || !deps || !prev.deps
          || deps.length !== prev.deps.length
          || deps.some((d, k) => !Object.is(d, prev.deps[k]))
        if (changed) {
          prev?.cleanup?.()
          const cleanup = fn()
          effectRecords[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
        }
      },
    }

    const pluginDef = loadedModule.factory((mod) => {
      if (mod === 'react') return mockReact
      throw new Error(`unexpected require: ${mod}`)
    })
    let composerComp = null
    let pluginCleanup = null
    pluginDef.apply({
      get: () => undefined,
      effect(fn) { pluginCleanup = fn() },
      slots: {
        inject: (_s, fn) => fn(),
        register(meta, comp) {
          if (meta?.name === 'conversation.composer.dock') composerComp = comp
          return () => {}
        },
      },
    })
    assert.ok(composerComp)

    const renderWithProvider = (prov) => {
      stateIdx = 0
      effectIdx = 0
      composerComp({ modelSelection: { next: { provider: prov } } })
    }

    renderWithProvider('deepgemini')
    assert.equal(esCreated, 1)
    assert.equal(esClosed, 0)

    // Switching provider must NOT disconnect/recreate EventSource
    renderWithProvider('deepseek-official')
    renderWithProvider('deepgemini')
    assert.equal(esCreated, 1, 'Switching selectedProvider must not reconnect EventSource')
    assert.equal(esClosed, 0)

    // Newer SSE snapshot arrives while initial fetchOnce is still in flight
    esInstances[0].onmessage({
      data: JSON.stringify({ provider: 'deepgemini', online: true, phase: 'ready', quota: 'ok', version: 'sse-new' }),
    })
    assert.equal(stateValues[0]?.version, 'sse-new')

    // Slow fetchOnce now resolves with stale data -> must NOT overwrite SSE snapshot
    resolveSlowFetch({
      ok: true,
      async json() {
        return { provider: 'deepgemini', online: true, phase: 'ready', quota: 'ok', version: 'fetch-stale' }
      },
    })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(stateValues[0]?.version, 'sse-new', 'Stale fetchOnce response must not overwrite newer SSE snapshot')

    for (const rec of effectRecords) rec?.cleanup?.()
    pluginCleanup?.()
  } finally {
    globalThis.window = prevWindow
    globalThis.fetch = prevFetch
    globalThis.EventSource = prevEventSource
  }
})

test('P2-16: scripts/build-app.sh registers PLIST_TMP in cleanup_stage EXIT trap', async () => {
  const scriptSrc = await readFile(new URL('../../scripts/build-app.sh', import.meta.url), 'utf8')
  const declIdx = scriptSrc.indexOf('PLIST_TMP="${PLIST_PATH}.tmp.$$"')
  const trapIdx = scriptSrc.indexOf('cleanup_stage()')
  assert.ok(declIdx !== -1 && trapIdx !== -1 && declIdx < trapIdx, 'PLIST_TMP must be declared before cleanup_stage()')
  assert.match(scriptSrc, /cleanup_stage\(\)\s*\{\s*rm -rf "\$STAGE_APP" "\$OLD_APP" "\$PLIST_TMP"/)
})
