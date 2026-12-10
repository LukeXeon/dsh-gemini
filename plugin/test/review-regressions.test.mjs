import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dist/index.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import { GeminiDesktopAdapter, TurnBridgeRegistry } from '../dist/adapter.js'
import { setXpcTransportFactoryForTest } from '../dist/xpc-binding.js'
import { createHttpBackedXpcTransport } from './helpers.mjs'

test('First-turn error rollback + DSH native retry + leading user-approval notice preserve prompt and attachments cleanly', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-gemini-retry-test-'))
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
    const adapter = new GeminiDesktopAdapter(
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
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_retry_1',
      messages: turn1Messages,
    })) {
      errChunks.push(ch)
    }

    // 1. Leading `user-approval` on Turn 1 must NOT split Turn 1 into `<conversation-history>`
    assert.doesNotMatch(turnPayloads[0].text, /<conversation-history>/)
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
      provider: 'gemini-desktop',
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
        void registry.dispatchMcpToolCall('sess_multi', 'read', { file_path: 'a.ts' }).then(async () => {
          // Step 2 frame 1: unchanged pre-tool markdown + confirmation card (first press fails with 500)
          res.write(`data: ${JSON.stringify({
            type: 'observation',
            chatId: 'chat_multi',
            busy: true,
            steps: [],
            markdown: '我先读取一下文件内容。',
            card: { key: 'card_1', title: '确认执行', toolDisplay: 'dsh:read', buttons: [{ id: 'allow_once', title: '允许一次' }] },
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
            card: { key: 'card_1', title: '确认执行', toolDisplay: 'dsh:read', buttons: [{ id: 'allow_once', title: '允许一次' }] },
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
    const adapter = new GeminiDesktopAdapter(client, registry, () => undefined, 'dsh')

    let callId = ''
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_multi',
      messages: [{ role: 'user', content: '检查 a.ts' }],
    })) {
      if (ch.type === 'block-end' && ch.block.type === 'tool-call') {
        callId = ch.block.id
      }
    }
    assert.ok(callId)

    let step2Text = ''
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_multi',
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
        provider: 'gemini-desktop',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_a',
        messages: [{ role: 'user', content: 'session_a' }],
      })) { /* drain */ }
    })()
    const turnB = (async () => {
      for await (const _ of registeredAdapter.stream({
        provider: 'gemini-desktop',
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

test('Mid-turn ⬆️ steer and context injection piggyback on MCP tool results without interrupting Gemini, while system-prompt mode updates cleanly interrupt with >16k tail delta', async () => {
  const turnPayloads = []
  const stopCalls = []
  let activeSseRes = null
  let turnAttempt = 0

  const mockDaemon = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c.toString('utf8')

    if (req.url === '/turns' && req.method === 'POST') {
      const payload = JSON.parse(body)
      turnPayloads.push(payload)
      turnAttempt++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`)

      if (turnAttempt === 1) {
        // Scenario A: Gemini stays open across tool calls so steer & context injection piggyback on MCP results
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

      // Scenario B: receives <dsh-mode-update> tail delta + <dsh-tool-results> after Plan Mode toggle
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
      provider: 'gemini-desktop',
      model: 'Carbon',
      sessionId: 'sess_steer',
      system: largeBaseSystem,
      messages: [msg1],
    })

    for (let i = 0; i < 40 && turnPayloads.length < 1; i++) await new Promise(r => setTimeout(r, 15))
    await new Promise(r => setTimeout(r, 30))

    // Scenario A: Even if `agent/inbox/spliced` fires while Gemini is thinking, we do NOT preempt/stop Gemini;
    // Gemini calls `edit` via MCP, and the steer + context injection piggyback seamlessly on the MCP result!
    const steeredUserMsg = {
      role: 'user',
      content: '等一下，先把上下文改成 512k！',
      source: { kind: 'user', rpcId: 'rpc-a2' },
    }
    const injectedNotice = {
      role: 'user',
      content: '[background-job] lint finished with 0 warnings',
      source: { kind: 'tool-bash' },
    }
    listeners.get('session/event')?.(
      { id: 'sess_steer' },
      { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [steeredUserMsg] } },
    )
    assert.equal(stopCalls.length, 0, 'inbox splice must NOT interrupt/stop an active Gemini turn')

    const mcpCall1Promise = fetch(mcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: {
          name: 'edit',
          arguments: { _dsh_sid: 'sess_steer', file_path: 'adapter.ts' },
        },
      }),
    }).then(r => r.json())

    const step1Chunks = await step1Promise
    assert.equal(step1Chunks.at(-1).reason.kind, 'tool-calls')
    const step1Usage = step1Chunks.find(c => c.type === 'usage')
    assert.ok(step1Usage && step1Usage.usage.inputTokens > 0, 'first tool-calls step must emit usage so DSH ContextMeter renders immediately')
    const editCallBlock = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block

    // Step 2 resumes the SAME parked turn without stopping Gemini, delivering tool output + <dsh-new-input> together
    const step2Messages = [
      msg1,
      {
        role: 'assistant',
        content: [editCallBlock],
        source: { provider: 'gemini-desktop', model: 'Carbon', replayState: step1Chunks.at(-1).replayState },
      },
      {
        role: 'tool',
        toolCallId: editCallBlock.id,
        content: [{ type: 'text', text: 'Successfully updated adapter.ts (contextWindow = 512_000)' }],
        isError: false,
      },
      steeredUserMsg,
      injectedNotice,
    ]
    const step2Promise = drain({
      provider: 'gemini-desktop',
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
    assert.match(mcp1Text, /先把上下文改成 512k/)
    assert.match(mcp1Text, /\[background-job\] lint finished with 0 warnings/)
    assert.equal(stopCalls.length, 0, 'piggybacking steer/context on MCP result must not stop Gemini')
    assert.equal(turnPayloads.length, 1, 'no new Gemini turn should be opened for steer/context injection')

    // Scenario B: Next MCP call occurs, then Plan Mode toggles (>20KB tail system prompt change) ->
    // systemHash change DOES interrupt the parked turn and delivers <dsh-mode-update> tail delta cleanly.
    const mcpCall2Promise = fetch(mcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 202,
        method: 'tools/call',
        params: {
          name: 'read',
          arguments: { _dsh_sid: 'sess_steer', file_path: 'adapter.ts' },
        },
      }),
    }).then(r => r.json())

    const step2Chunks = await step2Promise
    assert.equal(step2Chunks.at(-1).reason.kind, 'tool-calls')
    const readCallBlock = step2Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block

    const tailPlanSection = 'PLAN MODE ACTIVE: Do not mutate additional files until plan is approved.'
    const updatedSystem = `${largeBaseSystem}\n\n${tailPlanSection}`
    const step3Messages = [
      ...step2Messages,
      {
        role: 'assistant',
        content: [readCallBlock],
        source: { provider: 'gemini-desktop', model: 'Carbon', replayState: step2Chunks.at(-1).replayState },
      },
      {
        role: 'tool',
        toolCallId: readCallBlock.id,
        content: [{ type: 'text', text: 'read adapter.ts ok' }],
        isError: false,
      },
    ]

    const step3Chunks = await drain({
      provider: 'gemini-desktop',
      model: 'Carbon',
      sessionId: 'sess_steer',
      system: updatedSystem,
      messages: step3Messages,
    })
    const cancelledMcp2Json = await mcpCall2Promise
    assert.equal(cancelledMcp2Json.result.isError, true, 'parked MCP call is cleanly settled when systemHash changes')
    assert.equal(stopCalls.length, 1, 'parked Gemini turn must be stopped when system prompt mode changes')
    assert.equal(turnPayloads.length, 2)
    assert.equal(turnPayloads[1].chatId, 'chat_steer_live')
    assert.match(turnPayloads[1].text, /<dsh-mode-update>/)
    assert.match(turnPayloads[1].text, /PLAN MODE ACTIVE: Do not mutate additional files/)
    assert.doesNotMatch(turnPayloads[1].text, /Base instructions header\./, 'delta <dsh-mode-update> must not re-dump unchanged 20KB base boilerplate')
    assert.match(turnPayloads[1].text, /<dsh-tool-results>/)
    assert.match(turnPayloads[1].text, /\[tool read\]\nread adapter\.ts ok/)
    assert.equal(step3Chunks.at(-1).reason.kind, 'stop')
  } finally {
    DaemonClient.prototype.registerMcp = origRegister
    setXpcTransportFactoryForTest(null)
    try { activeSseRes?.end() } catch {}
    for (const c of cleanups) c()
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})
