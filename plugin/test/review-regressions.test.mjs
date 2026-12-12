import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dist/index.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import {
  DeepGeminiAdapter,
  TurnBridgeRegistry,
  classifyGeminiFailureCode,
} from '../dist/adapter.js'
import { dispatchConfirmationCard } from '../dist/adapter-cards.js'
import { McpToolCatalog } from '../dist/mcp-tool-catalog.js'
import { GEMINI_RETRY_POLICY } from '../dist/model-catalog.js'
import { setXpcTransportFactoryForTest } from '../dist/xpc-binding.js'
import { createHttpBackedXpcTransport } from './helpers.mjs'

test('First-turn error rollback + DSH native retry + leading user-approval notice preserve prompt and attachments cleanly', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'deepgemini-retry-test-'))
  const syncStatePath = join(tempDir, 'session_sync.json')
  const turnPayloads = []
  let failFirstAttempt = true

  const mockDaemon = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c.toString('utf8')

    if (req.url === '/turns' && req.method === 'POST') {
      const payload = JSON.parse(body)
      turnPayloads.push(payload)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (failFirstAttempt) {
        failFirstAttempt = false
        // Simulate Turn-1 send clicked (`submitted` without chatId), followed by sidebar lookup failure!
        res.write(`data: ${JSON.stringify({ type: 'submitted', turnId: payload.turnId })}\n\n`)
        res.write(`data: ${JSON.stringify({ type: 'error', message: '未能创建新的 Gemini 对话' })}\n\n`)
        res.end()
        return
      }
      res.write(`data: ${JSON.stringify({ type: 'submitted', turnId: payload.turnId, chatId: 'chat_retry_ok' })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: 'chat_retry_ok', turnId: payload.turnId })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'done', chatId: 'chat_retry_ok', turnId: payload.turnId, reason: 'completed', markdown: '重试成功' })}\n\n`)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, submitted: false, stopped: true }))
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const attachments = {
      async readImage(ref) {
        return { ref, data: pngBytes }
      },
    }
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))
    const adapter = new DeepGeminiAdapter(
      client,
      new TurnBridgeRegistry(),
      () => attachments,
      'dsh',
      undefined,
      undefined,
      undefined,
      { syncStatePath },
    )

    const imgRef = {
      attachmentId: 'att_turn1',
      mediaType: 'image/png',
      width: 64,
      height: 64,
      bytes: pngBytes.length,
    }

    const turn1Messages = [
      { role: 'system', content: 'system' },
      {
        role: 'user',
        content: 'The user changed the approval policy from "ask" to "never".',
        source: { kind: 'user-approval' },
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '把整个项目 review 一遍' },
          { type: 'image', attachment: imgRef },
        ],
        source: { kind: 'user', rpcId: 'rpc-turn-1' },
      },
      {
        role: 'user',
        content: '<system-reminder>\nInstructions from: AGENTS.md\n</system-reminder>',
        source: { kind: 'agent-instructions' },
      },
      {
        role: 'user',
        content: '<system-reminder>\nTime sampled while preparing turn 1, step 1: 2026-12-10T00:00:00+08:00\n</system-reminder>',
        source: { kind: 'time-context' },
      },
    ]

    const errChunks = []
    for await (const ch of adapter.stream({
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_retry_1',
      messages: turn1Messages,
    })) {
      errChunks.push(ch)
    }

    // 1. Leading `user-approval` on Turn 1 must NOT split Turn 1 into `<dsh-history>`
    assert.doesNotMatch(turnPayloads[0].text, /<dsh-history>/)
    assert.match(turnPayloads[0].text, /<dsh-user-message>/)
    assert.equal(turnPayloads[0].images.length, 1)
    assert.equal(errChunks.at(-1).reason.kind, 'error')
    assert.equal(errChunks.at(-1).reason.failure.code, 'SERVER')

    // 2. DSH native Retry appends empty `{ source: { kind: 'retry' } }` + fresh `time-context`
    const retryMessages = [
      ...turn1Messages,
      { role: 'user', content: '', source: { kind: 'retry', rpcId: 'rpc-retry-1' } },
      {
        role: 'user',
        content: '<system-reminder>\nTime sampled while preparing turn 2, step 1: 2026-12-10T00:00:05+08:00\n</system-reminder>',
        source: { kind: 'time-context' },
      },
    ]
    const retryChunks = []
    for await (const ch of adapter.stream({
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_retry_1',
      messages: retryMessages,
    })) {
      retryChunks.push(ch)
    }

    assert.equal(retryChunks.at(-1).reason.kind, 'stop')
    assert.doesNotMatch(
      turnPayloads[1].text,
      /该条消息已被用户中断/,
      'Retried Turn 1 prompt must NOT be buried as an interrupted message',
    )
    assert.match(turnPayloads[1].text, /把整个项目 review 一遍/)
    assert.equal(turnPayloads[1].images.length, 1, 'Retried Turn 1 must preserve image attachments')
  } finally {
    mockDaemon.closeAllConnections?.()
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('Multi-step allowPostToolReplacement survives intermediate unchanged observation frames and pressCard retries on failure', async () => {
  let pressAttempts = 0
  let registry = null
  let resolveFirstCardPress = null
  const firstCardPressed = new Promise((r) => { resolveFirstCardPress = r })
  let resolveSecondCardPress = null
  const secondCardPressed = new Promise((r) => { resolveSecondCardPress = r })

  const mockDaemon = createServer(async (req, res) => {
    if (req.url?.endsWith('/card') && req.method === 'POST') {
      pressAttempts += 1
      const attempt = pressAttempts
      res.writeHead(attempt === 1 ? 500 : 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(attempt === 1 ? { error: 'transient ax error' } : { ok: true }))
      if (attempt === 1) resolveFirstCardPress?.()
      if (attempt === 2) resolveSecondCardPress?.()
      return
    }
    if (req.url === '/turns' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: 'chat_multi', turnId: 1 })}\n\n`)
      res.write(`data: ${JSON.stringify({
        type: 'observation',
        chatId: 'chat_multi',
        busy: true,
        steps: [],
        markdown: '我先读取一下文件内容。',
        card: null,
      })}\n\n`)
      setTimeout(() => {
        void registry.dispatchMcpToolCall('sess_multi', 'read', { file_path: 'a.ts' }, undefined, registry.getTurn('sess_multi').turnNonce).then(async () => {
          // Step 2 frame 1: unchanged pre-tool markdown + confirmation card (first press fails with 500)
          res.write(`data: ${JSON.stringify({
            type: 'observation',
            chatId: 'chat_multi',
            busy: true,
            steps: [],
            markdown: '我先读取一下文件内容。',
            card: { key: 'card_1', title: 'Dsh', toolDisplay: 'read', buttons: [{ id: 'allow_once', title: '允许一次' }] },
          })}\n\n`)
          await firstCardPressed
          await new Promise(r => setTimeout(r, 25))
          // Step 2 frame 2: card still present (must retry pressCard!), markdown completely replaced!
          res.write(`data: ${JSON.stringify({
            type: 'observation',
            chatId: 'chat_multi',
            busy: false,
            steps: [],
            markdown: '文件检查完毕，没有任何语法错误。',
            card: { key: 'card_1', title: 'Dsh', toolDisplay: 'read', buttons: [{ id: 'allow_once', title: '允许一次' }] },
          })}\n\n`)
          await secondCardPressed
          res.write(`data: ${JSON.stringify({
            type: 'done',
            chatId: 'chat_multi',
            turnId: 1,
            reason: 'completed',
            markdown: '文件检查完毕，没有任何语法错误。',
          })}\n\n`)
          res.end()
        })
      }, 20)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    registry = new TurnBridgeRegistry()
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))
    const adapter = new DeepGeminiAdapter(client, registry, () => undefined, 'dsh')

    let callId = ''
    for await (const ch of adapter.stream({
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_multi',
      tools: [{ name: 'read' }],
      messages: [{ role: 'user', content: '检查 a.ts' }],
    })) {
      if (ch.type === 'block-end' && ch.block.type === 'tool-call') {
        callId = ch.block.id
      }
    }
    assert.ok(callId)

    let step2Text = ''
    for await (const ch of adapter.stream({
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_multi',
      tools: [{ name: 'read' }],
      messages: [
        { role: 'user', content: '检查 a.ts' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '我先读取一下文件内容。' },
            { type: 'tool-call', id: callId, name: 'read', arguments: '{"file_path":"a.ts"}' },
          ],
        },
        { role: 'tool', toolCallId: callId, content: 'const x = 1' },
      ],
    })) {
      if (ch.type === 'text-delta') step2Text += ch.text
    }

    assert.match(step2Text, /文件检查完毕，没有任何语法错误。/)
    await new Promise(r => setTimeout(r, 30))
    assert.equal(pressAttempts, 2, 'Failed pressCard must clear pressedCards key and retry on next observation')
  } finally {
    mockDaemon.closeAllConnections?.()
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('Archive waits for in-flight stopTurn settlement, skips blacklisting when deleteChat fails, and MCP rejects ambiguous multi-turn calls & unknown methods (-32601)', async () => {
  const events = []
  let failDeleteOnce = true
  let holdTurn1 = null
  let registeredAdapter = null
  let mcpUrl = ''
  let mcpToken = ''
  const listeners = new Map()
  const cleanups = []

  const mockDaemon = createServer(async (req, res) => {
    if (req.url?.startsWith('/turns/') && req.url.endsWith('/cancel') && req.method === 'POST') {
      events.push('stop_start')
      await new Promise(r => setTimeout(r, 40))
      events.push('stop_done')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, submitted: true, chatId: 'chat_archive_1', stopped: true }))
      return
    }
    if (req.url?.startsWith('/chats/') && req.method === 'DELETE') {
      const cid = decodeURIComponent(req.url.slice('/chats/'.length))
      events.push(`delete:${cid}`)
      if (failDeleteOnce) {
        failDeleteOnce = false
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'sidebar busy' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/turns' && req.method === 'POST') {
      let body = ''
      for await (const c of req) body += c.toString('utf8')
      const p = JSON.parse(body)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const cid = p.text.includes('session_b') ? 'chat_b' : 'chat_archive_1'
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: cid, turnId: p.turnId })}\n\n`)
      holdTurn1 = res
      req.on('close', () => {
        try { res.end() } catch {}
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port
  const baseTransport = createHttpBackedXpcTransport(`http://127.0.0.1:${port}`)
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

  let fallbackExecutions = 0
  apply({
    logger: {
      info(m) {
        const hit = m.match(/listening on (http:\/\/[^\s]+)/)
        if (hit) mcpUrl = hit[1]
      },
      warn() {},
      error() {},
      debug() {},
    },
    llm: {
      registerAdapter(_p, a) {
        registeredAdapter = a
        return () => {}
      },
    },
    agents: { get: () => undefined },
    tools: {
      getAll: () => [{ name: 'read', description: 'Read', parameters: {} }],
      execute: async () => {
        fallbackExecutions += 1
        return { results: [{ result: { content: 'ok' } }] }
      },
    },
    on(ev, fn) {
      listeners.set(ev, fn)
      return () => listeners.delete(ev)
    },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
      return () => c?.()
    },
    emit() {},
  }, { autoStartDaemon: false, autoRegisterMcp: true })

  for (let i = 0; i < 30 && (!mcpUrl || !mcpToken); i++) await new Promise(r => setTimeout(r, 15))

  try {
    // Start two concurrent turns (`sess_a` and `sess_b`)
    const turnA = (async () => {
      for await (const _ of registeredAdapter.stream({
        provider: 'deepgemini',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_a',
        messages: [{ role: 'user', content: 'session_a' }],
      })) { /* drain */ }
    })()
    const turnB = (async () => {
      for await (const _ of registeredAdapter.stream({
        provider: 'deepgemini',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_b',
        messages: [{ role: 'user', content: 'session_b' }],
      })) { /* drain */ }
    })()
    await new Promise(r => setTimeout(r, 40))

    // 1. Ambiguous MCP call omitting `_dsh_sid` while 2 turns are active MUST be rejected without fallback execution
    const ambigRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'read', arguments: { file_path: 'x.ts' } },
      }),
    })
    const ambigJson = await ambigRes.json()
    assert.equal(ambigJson.result.isError, true)
    assert.equal(fallbackExecutions, 0)

    // 2. Archive `sess_a`: must wait for `stop_done` BEFORE `delete:chat_archive_1`, and since first delete fails (500),
    // `getKnownChatId('sess_a')` must NOT be prematurely blacklisted!
    listeners.get('workspace/session-archived')?.({ sessionId: 'sess_a' })
    await turnA
    await new Promise(r => setTimeout(r, 80))
    assert.deepEqual(events, ['stop_start', 'stop_done', 'delete:chat_archive_1'])
    assert.equal(registeredAdapter.getKnownChatId('sess_a'), 'chat_archive_1')

    // Second archive succeeds -> forgets `chat_archive_1`
    listeners.get('workspace/session-archived')?.({ sessionId: 'sess_a' })
    await new Promise(r => setTimeout(r, 40))
    assert.equal(registeredAdapter.getKnownChatId('sess_a'), undefined)

    listeners.get('workspace/session-stop')?.({ sessionId: 'sess_b' })
    await turnB

    // 3. Direct McpBridgeServer JSON-RPC 2.0 -32601 & batch handling
    const bridge = new McpBridgeServer('tok', {
      listTools: () => [],
      executeTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    })
    await bridge.start()
    try {
      const batchRes = await fetch(bridge.serverUrl, {
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'ping' },
          { jsonrpc: '2.0', id: 2, method: 'unknown/method' },
        ]),
      })
      const batchJson = await batchRes.json()
      assert.equal(batchJson.length, 2)
      assert.deepEqual(batchJson[0].result, {})
      assert.equal(batchJson[1].error.code, -32601)
    } finally {
      await bridge.stop()
    }
  } finally {
    setXpcTransportFactoryForTest(null)
    try { holdTurn1?.end() } catch {}
    for (const c of cleanups) c()
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('P1-2: McpToolCatalog token ownership prevents stale cleanup and preserves global tools across concurrent sessions', () => {
  let activeSids = ['sess_restricted', 'sess_unrestricted']
  const catalog = new McpToolCatalog({
    ctx: {
      tools: {
        getAll: () => [
          { name: 'read', description: 'Read', parameters: {} },
          { name: 'bash', description: 'Bash', parameters: {} },
        ],
      },
      agents: { list: () => [] },
    },
    getPresetLeases: () => [],
    getMcp: () => null,
    isDisposed: () => false,
    onCatalogChanged: () => {},
    getActiveSessionIds: () => activeSids,
  })

  const tok1 = Symbol('turn-1')
  const tok2 = Symbol('turn-2')
  catalog.setActiveTurnTools('sess_restricted', [{ name: 'grep', description: 'Grep', parameters: {} }], tok1)

  // With another unrestricted session active, global tools must NOT be hidden
  const mergedNames = catalog.collectTools().map(t => t.name)
  assert.ok(mergedNames.includes('grep'))
  assert.ok(mergedNames.includes('read'))
  assert.ok(mergedNames.includes('bash'))

  // When only restricted sessions are active, catalog narrows cleanly
  activeSids = ['sess_restricted']
  assert.deepEqual(catalog.collectTools().map(t => t.name), ['grep'])

  // Replacing entry with tok2: stale tok1 cleanup must NOT delete tok2's entry
  catalog.setActiveTurnTools('sess_restricted', [{ name: 'edit', description: 'Edit', parameters: {} }], tok2)
  catalog.setActiveTurnTools('sess_restricted', undefined, tok1)
  assert.deepEqual(catalog.collectTools().map(t => t.name), ['edit'])
  catalog.setActiveTurnTools('sess_restricted', undefined, tok2)
  assert.deepEqual(catalog.collectTools().map(t => t.name), ['read', 'bash'])
})

test('P1-3 & P1-4: dispatchMcpToolCall enforces isToolAllowedForTurn with sid, and client abort during deliverToolResults returns 0', async () => {
  const registry = new TurnBridgeRegistry()
  const mockDaemon = {
    async *sendTurnStream(payload, signal) {
      yield { type: 'started', chatId: 'chat_p13', turnId: payload.turnId }
      await new Promise(r => signal?.addEventListener('abort', r, { once: true }))
    },
    async stopTurn() { return { submitted: true, chatId: 'chat_p13' } },
    async stopChat() { return true },
    async pressCard() { return true },
  }
  const adapter = new DeepGeminiAdapter(mockDaemon, registry, () => undefined, 'dsh')
  const ac = new AbortController()
  const turnPromise = (async () => {
    const out = []
    for await (const ch of adapter.stream({
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_p13',
      signal: ac.signal,
      messages: [{ role: 'user', content: 'run' }],
    })) out.push(ch)
    return out
  })()
  for (let i = 0; i < 40 && !registry.getTurn('sess_p13'); i++) await new Promise(r => setTimeout(r, 10))
  const turn = registry.getTurn('sess_p13')
  assert.ok(turn)

  // P1-3: explicit sid branch must enforce isToolAllowedForTurn
  const denied = await registry.dispatchMcpToolCall(
    'sess_p13',
    'bash',
    { command: 'ls' },
    undefined,
    turn.turnNonce,
    (_sid, name) => name === 'read',
  )
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /not declared in the active DSH turn/)

  // P1-4: client abort during async deliverToolResults must yield delivered === 0 (never resume zombie turn)
  const callAbort = new AbortController()
  const callPromise = registry.dispatchMcpToolCall('sess_p13', 'read', { file_path: 'a.ts' }, callAbort.signal, registry.getTurn('sess_p13').turnNonce)
  const step1 = await turnPromise
  const tc = step1.find(c => c.type === 'block-end' && c.block.type === 'tool-call')?.block
  assert.ok(tc)

  const delivered = await turn.deliverToolResults(
    [
      { role: 'user', content: 'run' },
      { role: 'assistant', content: [tc] },
      {
        role: 'tool',
        toolCallId: tc.id,
        content: [{ type: 'image', attachment: { attachmentId: 'img1', mediaType: 'image/png', width: 10, height: 10, bytes: 4 } }],
      },
    ],
    {
      async readImage(ref) {
        callAbort.abort()
        await new Promise(r => setTimeout(r, 10))
        return { ref, data: Buffer.from([1, 2, 3, 4]) }
      },
    },
  )
  assert.equal(delivered, 0, 'Aborted tool call must not count as delivered')
  const callRes = await callPromise
  assert.equal(callRes.isError, true)
  ac.abort()
  await turn.disposeAndSettle(true, true)
})

test('P1-5 & P2-6: Reused-session EMPTY_RESPONSE rolls back syncedCount for Retry, skips title harvest, and classifies quota/precondition errors', async () => {
  const turnPayloads = []
  let attempt = 0
  let listChatsCalls = 0
  const mockDaemon = {
    async *sendTurnStream(payload) {
      turnPayloads.push(payload)
      attempt++
      yield { type: 'submitted', chatId: 'chat_reuse_1', turnId: payload.turnId }
      yield { type: 'started', chatId: 'chat_reuse_1', turnId: payload.turnId }
      if (attempt === 1) {
        yield { type: 'done', chatId: 'chat_reuse_1', turnId: payload.turnId, reason: 'completed', markdown: '第一轮完成' }
        return
      }
      if (attempt === 2) {
        // Turn 2 returns empty response after submitted/started on reused chat
        yield { type: 'done', chatId: 'chat_reuse_1', turnId: payload.turnId, reason: 'completed', markdown: '' }
        return
      }
      yield { type: 'done', chatId: 'chat_reuse_1', turnId: payload.turnId, reason: 'completed', markdown: '第二轮重试成功' }
    },
    async listChats() { listChatsCalls++; return [] },
    async stopTurn() { return { submitted: true, chatId: 'chat_reuse_1' } },
    async stopChat() { return true },
    async pressCard() { return true },
  }
  const adapter = new DeepGeminiAdapter(mockDaemon, new TurnBridgeRegistry(), () => undefined, 'dsh')
  const drain = async (opts) => {
    const out = []
    for await (const ch of adapter.stream(opts)) out.push(ch)
    return out
  }

  const t1 = await drain({
    provider: 'deepgemini',
    model: 'Gemini 3.1 Pro',
    sessionId: 'sess_empty_retry',
    messages: [{ role: 'user', content: '第一轮问题', source: { kind: 'user', rpcId: 'r1' } }],
  })
  assert.equal(t1.at(-1).reason.kind, 'stop')
  const listCallsAfterT1 = listChatsCalls

  const t2Messages = [
    { role: 'user', content: '第一轮问题', source: { kind: 'user', rpcId: 'r1' } },
    { role: 'assistant', content: [{ type: 'text', text: '第一轮完成' }], source: { replayState: t1.at(-1).replayState } },
    { role: 'user', content: '第二轮需要保留的原始提示词', source: { kind: 'user', rpcId: 'r2' } },
  ]
  const t2 = await drain({
    provider: 'deepgemini',
    model: 'Gemini 3.1 Pro',
    sessionId: 'sess_empty_retry',
    messages: t2Messages,
  })
  assert.equal(t2.at(-1).reason.kind, 'error')
  assert.equal(t2.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
  assert.equal(adapter.getKnownChatId('sess_empty_retry'), 'chat_reuse_1')
  assert.equal(listChatsCalls, listCallsAfterT1, 'EMPTY_RESPONSE must not trigger post-turn title harvest')

  // DSH Retry appends empty retry marker -> must reuse chat_reuse_1 and recover Turn 2 prompt!
  const t3 = await drain({
    provider: 'deepgemini',
    model: 'Gemini 3.1 Pro',
    sessionId: 'sess_empty_retry',
    messages: [...t2Messages, { role: 'user', content: '', source: { kind: 'retry', rpcId: 'r2-retry' } }],
  })
  assert.equal(t3.at(-1).reason.kind, 'stop')
  assert.equal(turnPayloads[2].chatId, 'chat_reuse_1')
  assert.match(turnPayloads[2].text, /第二轮需要保留的原始提示词/)

  // P2-6: failure classification + turn.abortSignal on dispatchConfirmationCard
  assert.equal(classifyGeminiFailureCode('Quota exceeded for today'), 'QUOTA')
  assert.equal(classifyGeminiFailureCode('Usage limit reached'), 'QUOTA')
  const axCode = classifyGeminiFailureCode('缺少辅助功能权限，请前往系统设置授权')
  const installCode = classifyGeminiFailureCode('Gemini.app is not installed')
  assert.equal(axCode, 'PRECONDITION_FAILED')
  assert.equal(installCode, 'PRECONDITION_FAILED')
  assert.equal(GEMINI_RETRY_POLICY.retryableCodes.includes(axCode), false)

  let pressed = 0
  const turnAc = new AbortController()
  turnAc.abort()
  dispatchConfirmationCard({
    daemon: { async pressCard() { pressed++; return true } },
    mcpServerName: 'dsh',
    knownToolNames: new Set(['read']),
    turn: { pressedCards: new Set(), abortSignal: turnAc.signal },
    sid: 'sess_card',
    chatId: 'chat_1',
    card: { key: 'k_abort', title: 'Confirm', toolDisplay: 'dsh:read', buttons: [{ id: 'ok', title: 'Allow once' }] },
  })
  await new Promise(r => setTimeout(r, 15))
  assert.equal(pressed, 0)
})

test('Mid-turn background notices piggyback on MCP tool results, while human steer and system-prompt mode updates cleanly interrupt with tool results & >16k tail delta', async () => {
  const turnPayloads = []
  const stopCalls = []
  let activeSseRes = null
  let turnAttempt = 0

  const mockDaemon = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c.toString('utf8')

    if (req.url === '/health') {
      res.end(JSON.stringify({ mcpConfig: { registered: true, configuredUrl: mcpUrl } }))
      return
    }
    if (req.url === '/turns' && req.method === 'POST') {
      const payload = JSON.parse(body)
      turnPayloads.push(payload)
      turnAttempt++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`)

      if (turnAttempt === 1) {
        // Scenario A: Gemini stays open across tool calls so background job notices piggyback on MCP results
        send({ type: 'started', chatId: 'chat_steer_live', turnId: payload.turnId })
        send({
          type: 'observation',
          chatId: 'chat_steer_live',
          turnId: payload.turnId,
          steps: ['Thinking about initial plan...'],
          markdown: '',
        })
        activeSseRes = res
        return
      }

      if (turnAttempt === 2) {
        // Scenario B: mid-turn direct user steer interrupts parked turn and opens a real user turn on the same chat
        send({ type: 'started', chatId: payload.chatId ?? 'chat_steer_live', turnId: payload.turnId })
        send({
          type: 'observation',
          chatId: payload.chatId ?? 'chat_steer_live',
          turnId: payload.turnId,
          steps: ['Received user steer via user turn...'],
          markdown: '',
        })
        activeSseRes = res
        return
      }

      // Scenario C: receives <dsh-mode-update> tail delta + <dsh-tool-results> after Plan Mode toggle
      send({ type: 'started', chatId: payload.chatId ?? 'chat_steer_live', turnId: payload.turnId })
      send({
        type: 'done',
        chatId: payload.chatId ?? 'chat_steer_live',
        turnId: payload.turnId,
        reason: 'completed',
        markdown: '已收到模式切换与工具结果并完成任务',
      })
      res.end()
      return
    }

    if (req.url?.startsWith('/turns/') && req.url?.endsWith('/cancel') && req.method === 'POST') {
      const turnId = Number(req.url.split('/')[2])
      stopCalls.push(turnId)
      try { activeSseRes?.end() } catch {}
      activeSseRes = null
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        submitted: true,
        stopped: true,
        chatId: 'chat_steer_live',
      }))
      return
    }

    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, phase: 'ready', models: ['Carbon'], currentModel: 'Carbon' }))
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port
  setXpcTransportFactoryForTest(() => createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))

  let registeredAdapter = null
  let mcpUrl = null
  let mcpToken = null
  const listeners = new Map()
  const cleanups = []
  const nextStepQueues = new Map()

  const origRegister = DaemonClient.prototype.registerMcp
  DaemonClient.prototype.registerMcp = async function (opts) {
    mcpUrl = opts.serverUrl
    mcpToken = opts.token
    return origRegister.call(this, opts)
  }

  apply({
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    llm: {
      registerAdapter(_providers, adapter) {
        registeredAdapter = adapter
        return () => {}
      },
    },
    agents: {
      get(sid) {
        return {
          session: { id: sid },
          inbox: { nextStep: nextStepQueues.get(sid) ?? [] },
        }
      },
    },
    tools: {
      getAll: () => [{ name: 'edit', description: 'edit file', parameters: { type: 'object', properties: {} } }],
      execute: async () => ({ results: [] }),
    },
    on(ev, fn) {
      listeners.set(ev, fn)
      return () => listeners.delete(ev)
    },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
      return () => c?.()
    },
    emit() {},
  }, { autoStartDaemon: false, autoRegisterMcp: true })

  for (let i = 0; i < 30 && (!mcpUrl || !mcpToken); i++) await new Promise(r => setTimeout(r, 15))

  const drain = async (opts) => {
    const chunks = []
    for await (const ch of registeredAdapter.stream(opts)) chunks.push(ch)
    return chunks
  }

  try {
    // >20KB base system prompt to verify tail mode updates past 16,000 chars are never truncated or hash-masked
    const largeBaseSystem = `Base instructions header.\n\n${'Static harness guideline paragraph. '.repeat(620)}`
    assert.ok(largeBaseSystem.length > 20_000)

    const msg1 = { role: 'user', content: '重构整个模块并跑全量构建', source: { kind: 'user', rpcId: 'rpc-a1' } }
    const step1Promise = drain({
      provider: 'deepgemini',
      model: 'Carbon',
      sessionId: 'sess_steer',
      system: largeBaseSystem,
      messages: [msg1],
    })

    for (let i = 0; i < 40 && turnPayloads.length < 1; i++) await new Promise(r => setTimeout(r, 15))
    await new Promise(r => setTimeout(r, 30))

    // Scenario A: Background job notice (`tool-jobs`) piggybacks smoothly on the MCP result without stopping Gemini.
    const steeredUserMsg = {
      role: 'user',
      content: '等一下，先把上下文改成 512k！',
      source: { kind: 'user', rpcId: 'rpc-a2' },
    }
    const injectedNotice = {
      role: 'user',
      content: '[background-job] lint finished with 0 warnings',
      source: { kind: 'tool-jobs', form: 'notice' },
    }
    listeners.get('session/event')?.(
      { id: 'sess_steer' },
      { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [steeredUserMsg] } },
    )
    assert.equal(stopCalls.length, 0, 'inbox splice must NOT interrupt/stop an active Gemini turn')

    const callMcp = (id, name, file_path) => fetch(mcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: { _dsh_sid: 'sess_steer', _dsh_turn: turnPayloads.at(-1).text.match(/turn="([a-f0-9]+)"/)[1], file_path } },
      }),
    }).then(r => r.json())

    const mcpCall1Promise = callMcp(201, 'edit', 'adapter.ts')

    const step1Chunks = await step1Promise
    assert.equal(step1Chunks.at(-1).reason.kind, 'tool-calls')
    const step1Usage = step1Chunks.find(c => c.type === 'usage')
    assert.ok(step1Usage && step1Usage.usage.inputTokens > 0, 'first tool-calls step must emit usage so DSH ContextMeter renders immediately')
    const editCallBlock = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block

    // Step 2 resumes the SAME parked turn without stopping Gemini when only a safe background notice arrives
    const step2Messages = [
      msg1,
      {
        role: 'assistant',
        content: [editCallBlock],
        source: { provider: 'deepgemini', model: 'Carbon', replayState: step1Chunks.at(-1).replayState },
      },
      {
        role: 'tool',
        toolCallId: editCallBlock.id,
        content: [{ type: 'text', text: 'Successfully updated adapter.ts (contextWindow = 512_000)' }],
        isError: false,
      },
      injectedNotice,
    ]
    const step2Promise = drain({
      provider: 'deepgemini',
      model: 'Carbon',
      sessionId: 'sess_steer',
      system: largeBaseSystem,
      messages: step2Messages,
    })

    const mcp1Json = await mcpCall1Promise
    assert.equal(mcp1Json.result.isError, false, 'parked MCP call must succeed without interruption')
    const mcp1Text = mcp1Json.result.content.map(b => b.text).join('\n')
    assert.match(mcp1Text, /Successfully updated adapter\.ts/)
    assert.match(mcp1Text, /<dsh-new-input>/)
    assert.match(mcp1Text, /\[background-job\] lint finished with 0 warnings/)
    assert.equal(stopCalls.length, 0, 'piggybacking background job notice on MCP result must not stop Gemini')
    assert.equal(turnPayloads.length, 1, 'no new Gemini turn should be opened for background job notice')

    // Scenario B: Direct human steer interrupts the parked turn and delivers <dsh-tool-results> + steer via a real user turn.
    const mcpCall2Promise = callMcp(202, 'read', 'adapter.ts')

    const step2Chunks = await step2Promise
    assert.equal(step2Chunks.at(-1).reason.kind, 'tool-calls')
    const readCallBlock = step2Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block

    const step3Messages = [
      ...step2Messages,
      {
        role: 'assistant',
        content: [readCallBlock],
        source: { provider: 'deepgemini', model: 'Carbon', replayState: step2Chunks.at(-1).replayState },
      },
      {
        role: 'tool',
        toolCallId: readCallBlock.id,
        content: [{ type: 'text', text: 'read adapter.ts ok' }],
        isError: false,
      },
      steeredUserMsg,
    ]

    const step3Promise = drain({
      provider: 'deepgemini',
      model: 'Carbon',
      sessionId: 'sess_steer',
      system: largeBaseSystem,
      messages: step3Messages,
    })
    const cancelledMcp2Json = await mcpCall2Promise
    assert.equal(cancelledMcp2Json.result.isError, true, 'parked MCP call is cleanly settled when human steer interrupts')
    assert.equal(cancelledMcp2Json.result.nonErrorCancelReason, undefined)
    assert.match(cancelledMcp2Json.result.content[0].text, /new user message interrupted/i)
    for (let i = 0; i < 40 && turnPayloads.length < 2; i++) await new Promise(r => setTimeout(r, 15))
    assert.equal(stopCalls.length, 1, 'parked Gemini turn must be stopped on direct user steer')
    assert.equal(turnPayloads.length, 2)
    assert.equal(turnPayloads[1].chatId, 'chat_steer_live')
    assert.match(turnPayloads[1].text, /<dsh-tool-results>/)
    assert.match(turnPayloads[1].text, /\[tool read\]\nread adapter\.ts ok/)
    assert.match(turnPayloads[1].text, /等一下，先把上下文改成 512k！/)

    // Scenario C: Plan Mode toggle (>20KB tail system prompt change) interrupts Turn 2 with <dsh-mode-update>.
    const mcpCall3Promise = callMcp(203, 'read', 'plan.md')

    const step3Chunks = await step3Promise
    assert.equal(step3Chunks.at(-1).reason.kind, 'tool-calls')
    const readPlanBlock = step3Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block

    const tailPlanSection = 'PLAN MODE ACTIVE: Do not mutate additional files until plan is approved.'
    const updatedSystem = `${largeBaseSystem}\n\n${tailPlanSection}`
    const step4Messages = [
      ...step3Messages,
      {
        role: 'assistant',
        content: [readPlanBlock],
        source: { provider: 'deepgemini', model: 'Carbon', replayState: step3Chunks.at(-1).replayState },
      },
      {
        role: 'tool',
        toolCallId: readPlanBlock.id,
        content: [{ type: 'text', text: 'read plan.md ok' }],
        isError: false,
      },
    ]

    const step4Chunks = await drain({
      provider: 'deepgemini',
      model: 'Carbon',
      sessionId: 'sess_steer',
      system: updatedSystem,
      messages: step4Messages,
    })
    const cancelledMcp3Json = await mcpCall3Promise
    assert.equal(cancelledMcp3Json.result.isError, true, 'parked MCP call is cleanly settled when systemHash changes')
    assert.equal(cancelledMcp3Json.result.nonErrorCancelReason, undefined)
    assert.match(cancelledMcp3Json.result.content[0].text, /updated session context interrupted/i)
    assert.equal(stopCalls.length, 2, 'parked Gemini turn must be stopped when system prompt mode changes')
    assert.equal(turnPayloads.length, 3)
    assert.equal(turnPayloads[2].chatId, 'chat_steer_live')
    assert.match(turnPayloads[2].text, /<dsh-system mode="delta">/)
    assert.match(turnPayloads[2].text, /PLAN MODE ACTIVE: Do not mutate additional files/)
    assert.doesNotMatch(turnPayloads[2].text, /Base instructions header\./, 'delta <dsh-system mode="delta"> must not re-dump unchanged 20KB base boilerplate')
    assert.match(turnPayloads[2].text, /<dsh-tool-results>/)
    assert.match(turnPayloads[2].text, /\[tool read\]\nread plan\.md ok/)
    assert.equal(step4Chunks.at(-1).reason.kind, 'stop')
  } finally {
    DaemonClient.prototype.registerMcp = origRegister
    setXpcTransportFactoryForTest(null)
    try { activeSseRes?.end() } catch {}
    for (const c of cleanups) c()
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})
