import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { apply } from '../dist/index.js'
import {
  GeminiDesktopAdapter,
  isGeminiReplayState,
  isOwnMcpConfirmationCard,
} from '../dist/adapter.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { spawnTarget } from '../dist/daemon-launcher.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import { SessionSyncStore } from '../dist/session-sync.js'
import { TurnBridgeRegistry } from '../dist/turn-bridge.js'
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
  const adapter = new GeminiDesktopAdapter(mockDaemon, registry, () => attachments, 'dsh')
  const imgBlock = {
    type: 'image',
    attachment: { attachmentId: 'img_1', mediaType: 'image/png', width: 1, height: 1, bytes: 8 },
  }

  // Seed a stale chatId via replayState so first turn tries reusedChatId -> triggers retryWithFreshChat -> materializeImages throws
  await assert.rejects(
    () => drainStream(adapter, {
      provider: 'gemini-desktop',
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
    provider: 'gemini-desktop',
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
        void registry.dispatchMcpToolCall('sess_tools_clean', 'read', { file_path: 'a.ts' }).then(() => {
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

  const adapter = new GeminiDesktopAdapter(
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
    provider: 'gemini-desktop',
    model: 'Gemini 3.1 Pro',
    sessionId: 'sess_tools_clean',
    tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: 'read a.ts' }],
  })
  const toolEnd = step1.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.ok(toolEnd)

  // Step 2 omits options.tools (hasExplicitTools === false)
  const step2 = await drainStream(adapter, {
    provider: 'gemini-desktop',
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

    const adapter = new GeminiDesktopAdapter(
      mockDaemon,
      new TurnBridgeRegistry(),
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      { streamIdleTimeoutMs: 40 },
    )

    const chunks = await drainStream(adapter, {
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      purpose: 'title',
      messages: [{ role: 'user', content: 'summarize title' }],
    })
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

  // Explicit own MCP server references in title/details/toolDisplay must return true
  assert.equal(
    isOwnMcpConfirmationCard({ key: 'k4', title: 'Allow tool from "dsh"?', buttons: [] }, 'dsh'),
    true,
  )
  assert.equal(
    isOwnMcpConfirmationCard({ key: 'k5', title: '确认执行', details: 'dsh:read {"file_path":"a.ts"}', buttons: [] }, 'dsh'),
    true,
  )
  assert.equal(
    isOwnMcpConfirmationCard({ key: 'k6', title: 'Run execute_mcp', buttons: [] }, 'dsh'),
    true,
  )
  assert.equal(
    isOwnMcpConfirmationCard({ key: 'k7', title: 'Confirm', toolDisplay: 'dsh:bash', buttons: [] }, 'dsh'),
    true,
  )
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

test('P1-4b: index.ts rejects unmatched non-empty _dsh_sid when active turns exist, but allows fallback when idle', async () => {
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
    // 1. With NO active turns, fallback to ctx.tools.execute is allowed
    const idleRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read', arguments: { _dsh_sid: 'sess_idle_unit_test' } },
      }),
    }).then(r => r.json())
    assert.equal(idleRes.result.isError, false)
    assert.equal(fallbackCount, 1)

    // 2. Start an active turn on sess_active_1; call with unknown non-empty _dsh_sid must be rejected
    const activeTurn = drainStream(registeredAdapter, {
      provider: 'gemini-desktop',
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
        params: { name: 'read', arguments: { _dsh_sid: 'sess_unknown_stale' } },
      }),
    }).then(r => r.json())
    assert.equal(rogueRes.result.isError, true)
    assert.match(rogueRes.result.content[0].text, /No active DSH turn found/)
    assert.equal(fallbackCount, 1, 'Must NOT fall back to ctx.tools.execute when active turns exist')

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
        mcpResultPromise = registry.dispatchMcpToolCall('sess_ghost', 'bash', { command: 'rm -rf /tmp/x' }, callAbort.signal)
        // Abort inside the 35ms coalescing window
        setTimeout(() => callAbort.abort(), 10)
      }, 10)
      await new Promise(r => setTimeout(r, 120))
      yield { type: 'done', chatId: 'chat_ghost', turnId: payload.turnId, reason: 'completed', markdown: 'no ghost tool' }
    },
    async stopTurn() { return { submitted: false } },
    async stopChat() { return true },
    async pressCard() { return true },
  }

  const adapter = new GeminiDesktopAdapter(mockDaemon, registry, () => undefined, 'dsh')
  const chunks = await drainStream(adapter, {
    provider: 'gemini-desktop',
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

test('P1-6: spawnTarget attaches error listener so async ENOENT never crashes host process', async () => {
  const warnings = []
  spawnTarget(
    { kind: 'bin', path: '/nonexistent/dsh-gemini-whitebox-test-binary-404' },
    { warn: (msg) => warnings.push(msg) },
  )
  for (let i = 0; i < 40 && warnings.length === 0; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  assert.ok(warnings.length >= 1)
  assert.match(warnings[0], /ENOENT|failed to spawn daemon/i)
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
