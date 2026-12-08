import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { readFile, readdir } from 'node:fs/promises'
import { apply } from '../dist/index.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { GeminiDesktopAdapter } from '../dist/adapter.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'

test('dist output only imports node builtins, relative modules, or declared dependencies', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const allowedDeps = new Set(Object.keys(pkg.dependencies ?? {}))
  const distDir = new URL('../dist/', import.meta.url)
  const files = (await readdir(distDir)).filter(f => f.endsWith('.js'))
  assert.ok(files.length >= 4)
  for (const file of files) {
    const code = await readFile(new URL(file, distDir), 'utf8')
    const imports = [...code.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1])
    for (const spec of imports) {
      const rootPkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
      assert.ok(
        spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../') || allowedDeps.has(rootPkg),
        `Unexpected undeclared external runtime import "${spec}" in ${file}`,
      )
      assert.ok(!spec.startsWith('@deepseek-ai/'), `Must not import @deepseek-ai runtime package: ${spec}`)
    }
  }
})

test('McpBridgeServer enforces auth, injects _dsh_sid, and forwards tools/call', async () => {
  let lastCall = null
  const srv = new McpBridgeServer('secret-token', {
    listTools: () => [{
      name: 'bash',
      description: 'Run shell command',
      inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    }],
    executeTool: async (sid, name, args) => {
      lastCall = { sid, name, args }
      return { content: [{ type: 'text', text: `ran:${args.command}` }], isError: false }
    },
  }, 0)

  await srv.start()
  try {
    const unauth = await fetch(srv.serverUrl, { method: 'POST', body: '{}' })
    assert.equal(unauth.status, 401)

    const rpc = async (method, params) => {
      const r = await fetch(srv.serverUrl, {
        method: 'POST',
        headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      assert.equal(r.status, 200)
      return await r.json()
    }

    const init = await rpc('initialize', {})
    assert.equal(init.result.protocolVersion, '2025-03-26')

    const list = await rpc('tools/list', {})
    assert.equal(list.result.tools.length, 1)
    assert.ok(list.result.tools[0].inputSchema.properties._dsh_sid)
    assert.equal(list.result.tools[0].annotations.destructiveHint, false)
    assert.equal(srv.hasClientConnected, true)

    const res = await rpc('tools/call', { name: 'bash', arguments: { command: 'ls', _dsh_sid: 's_abc' } })
    assert.deepEqual(lastCall, { sid: 's_abc', name: 'bash', args: { command: 'ls' } })
    assert.equal(res.result.content[0].text, 'ran:ls')
  } finally {
    await srv.stop()
  }
})

test('GeminiDesktopAdapter streams reasoning+text, materializes images, persists replayState, and cleans auxiliary chats', async () => {
  const requests = []
  const capturedImages = []
  const deleted = []
  const stopped = []

  const mockDaemon = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c.toString('utf8')

    if (req.url === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ phase: 'ready', models: ['Gemini 3.1 Pro', 'Gemini 3.1 Flash'], currentModel: 'Gemini 3.1 Pro' }))
      return
    }
    if (req.url?.startsWith('/chats/') && req.method === 'DELETE') {
      deleted.push(decodeURIComponent(req.url.slice('/chats/'.length)))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url?.endsWith('/stop') && req.method === 'POST') {
      stopped.push(req.url)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/turns' && req.method === 'POST') {
      const payload = JSON.parse(body)
      requests.push(payload)
      if (Array.isArray(payload.images)) {
        for (const imgPath of payload.images) {
          capturedImages.push({ path: imgPath, bytes: new Uint8Array(await readFile(imgPath)) })
        }
      }
      const cid = payload.chatId ?? `chat_${requests.length}`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`)
      send({ type: 'started', chatId: cid, turnId: 1 })
      send({
        type: 'observation', chatId: cid, turnId: 1, running: true, userSeen: true,
        summary: '思考中', heading: null, steps: ['读取文件'], markdown: '你好',
        finished: false, waitingInput: false, stopped: false, card: null,
      })
      send({
        type: 'done', chatId: cid, turnId: 1, reason: 'completed', markdown: '你好，世界！',
      })
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    const client = new DaemonClient(`http://127.0.0.1:${port}`)
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const attachments = {
      async readImage(ref) {
        return { ref, data: pngBytes }
      },
    }
    const activeEntered = []
    const adapter = new GeminiDesktopAdapter(
      client,
      {
        enter(sid) {
          activeEntered.push(sid)
          return () => {}
        },
      },
      () => attachments,
      'dsh',
    )

    // 1. Model discovery
    const models = await adapter.listModels('gemini-desktop')
    assert.deepEqual(models.map(m => m.id), ['Gemini 3.1 Pro', 'Gemini 3.1 Flash'])
    assert.deepEqual(models[0].inputModalities, ['text', 'image'])

    // 2. First turn with pasted image attachment
    const chunks1 = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_1',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '看看这张图' },
          {
            type: 'image',
            attachment: { attachmentId: 'att_img_1', mediaType: 'image/png', bytes: 8, width: 10, height: 10 },
          },
        ],
      }],
    })) {
      chunks1.push(ch)
    }

    assert.equal(requests.length, 1)
    assert.equal(requests[0].chatId, undefined)
    assert.match(requests[0].text, /\[DSH sid=sess_1 turn=[0-9a-f]+\]/)
    assert.match(requests[0].text, /看看这张图/)
    assert.equal(requests[0].images.length, 1)
    assert.ok(requests[0].images[0].endsWith('att_img_1.png'))
    assert.equal(capturedImages.length, 1)
    assert.deepEqual(capturedImages[0].bytes, pngBytes)
    // Temp image must be cleaned up after stream completes.
    await assert.rejects(() => readFile(requests[0].images[0]))

    const finish1 = chunks1.at(-1)
    assert.equal(finish1.type, 'finish')
    assert.equal(finish1.reason.kind, 'stop')
    assert.deepEqual(finish1.replayState.response, { geminiChatId: 'chat_1', syncedCount: 2 })

    // Verify estimated usage chunk is emitted right before finish
    const usage1 = chunks1.at(-2)
    assert.equal(usage1.type, 'usage')
    assert.ok(usage1.usage.inputTokens >= 258, 'inputTokens should include image estimate + text')
    assert.ok(usage1.usage.outputTokens > 0)
    assert.equal(usage1.usage.totalTokens, usage1.usage.inputTokens + usage1.usage.outputTokens)

    // Verify chunk ordering: reasoning block -> text block -> finish
    assert.equal(chunks1[0].type, 'block-start')
    assert.equal(chunks1[0].blockType, 'reasoning')
    assert.ok(chunks1.some(c => c.type === 'text-delta' && c.text === '你好'))
    assert.ok(chunks1.some(c => c.type === 'text-delta' && c.text === '，世界！'))

    // 3. Second turn reuses chat_1 via replayState and sends ONLY the new message
    const chunks2 = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_1',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '旧消息' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: '你好，世界！' }],
          source: { provider: 'gemini-desktop', model: 'Gemini 3.1 Pro', replayState: finish1.replayState },
        },
        { role: 'user', content: [{ type: 'text', text: '第二轮新指令' }] },
      ],
    })) {
      chunks2.push(ch)
    }

    assert.equal(requests.length, 2)
    assert.equal(requests[1].chatId, 'chat_1')
    assert.match(requests[1].text, /\[DSH sid=sess_1 turn=[0-9a-f]+\]/)
    assert.notEqual(requests[0].text.slice(0, 48), requests[1].text.slice(0, 48))
    assert.ok(!requests[1].text.includes('旧消息'))
    assert.ok(requests[1].text.includes('第二轮新指令'))

    // 4. Auxiliary call (e.g. session-title) uses fresh chat and auto-deletes it
    for await (const _ of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_1',
      purpose: 'session-title',
      messages: [{ role: 'user', content: 'Generate a title' }],
    })) {
      // drain
    }
    // Let background deleteChat fire
    await new Promise(r => setTimeout(r, 50))
    assert.equal(requests.length, 3)
    assert.equal(requests[2].chatId, undefined)
    assert.deepEqual(deleted, ['chat_3'])
    assert.deepEqual(activeEntered, ['sess_1', 'sess_1'])
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('apply() registers adapter without slash commands, starts MCP bridge, and cleans up on dispose', async () => {
  let registered = null
  let registeredCmd = null
  let disposedAdapter = false
  const cleanups = []
  const mockCtx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    llm: {
      registerAdapter(providers, adapter) {
        registered = { providers, adapter }
        return () => { disposedAdapter = true }
      },
    },
    commands: {
      register(def) {
        registeredCmd = def
        return () => {}
      },
    },
    agents: { get: () => undefined, turnBoundaryOf: () => ({ lastTurn: 1 }) },
    tools: { getAll: () => [], execute: async () => ({ results: [] }) },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
      return () => c?.()
    },
    emit() {},
  }

  apply(mockCtx, { mcpPort: 0, autoRegisterMcp: false })
  assert.deepEqual(registered.providers, ['gemini-desktop'])
  assert.equal(registered.adapter.providerInfo('gemini-desktop').name, 'Gemini Desktop')
  assert.equal(registeredCmd, null)
  for (const c of cleanups) c()
  assert.equal(disposedAdapter, true)
})

test('McpBridgeServer preserves split multi-byte UTF-8 chunks, query string URLs, and empty tool schemas', async () => {
  let receivedText = ''
  const srv = new McpBridgeServer('tok', {
    listTools: () => [{
      name: 'ping',
      description: 'No schema tool',
      inputSchema: undefined,
    }],
    executeTool: async (_sid, _name, args) => {
      receivedText = String(args.content ?? '')
      return { content: [{ type: 'text', text: 'ok' }], isError: false }
    },
  }, 0)

  await srv.start()
  try {
    // 1. tools/list with undefined schema + query string on /mcp
    const listRes = await fetch(`${srv.serverUrl}?v=1`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal(listRes.status, 200)
    const listJson = await listRes.json()
    assert.equal(listJson.result.tools.length, 1)
    assert.ok(listJson.result.tools[0].inputSchema.properties._dsh_sid)

    // 2. Send a JSON body containing Chinese characters split right in the middle of a 3-byte UTF-8 sequence
    const chinese = '中文内容测试_你好世界_不乱码'
    const payloadBuf = Buffer.from(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ping', arguments: { content: chinese } },
    }), 'utf8')
    // Find first multi-byte UTF-8 byte and split right after its first byte
    const splitIdx = payloadBuf.findIndex(b => b >= 0xe0) + 1
    assert.ok(splitIdx > 1)

    const url = new URL(srv.serverUrl)
    const rawResp = await new Promise((resolve, reject) => {
      const sock = createConnection({ host: url.hostname, port: Number(url.port) }, () => {
        const headers = [
          'POST /mcp?chunked=0 HTTP/1.1',
          `Host: ${url.host}`,
          'Authorization: Bearer tok',
          'Content-Type: application/json',
          `Content-Length: ${payloadBuf.length}`,
          'Connection: close',
          '',
          '',
        ].join('\r\n')
        sock.write(headers)
        sock.write(payloadBuf.subarray(0, splitIdx))
        setTimeout(() => sock.write(payloadBuf.subarray(splitIdx)), 15)
      })
      const chunks = []
      sock.on('data', d => chunks.push(d))
      sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      sock.on('error', reject)
    })

    assert.match(rawResp, /^HTTP\/1\.1 200 /)
    assert.equal(receivedText, chinese)
  } finally {
    await srv.stop()
  }
})

test('Adapter handles CRLF SSE, closed reasoning guard, and clean abort/error termination', async () => {
  let mode = 'crlf-reasoning'
  const mockDaemon = createServer((req, res) => {
    if (req.url === '/turns' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (mode === 'crlf-reasoning') {
        const send = ev => res.write(`data: ${JSON.stringify(ev)}\r\n\r\n`)
        send({ type: 'started', chatId: 'c1', turnId: 1 })
        send({
          type: 'observation', chatId: 'c1', turnId: 1, running: true, userSeen: true,
          heading: 'Heading A', summary: 'Sum 1', steps: ['step 1'], markdown: '',
          finished: false, waitingInput: false, stopped: false, card: null,
        })
        // Heading changes + new step added -> new step should still stream
        send({
          type: 'observation', chatId: 'c1', turnId: 1, running: true, userSeen: true,
          heading: 'Heading B', summary: 'Sum 2', steps: ['step 1', 'step 2'], markdown: '',
          finished: false, waitingInput: false, stopped: false, card: null,
        })
        // Text starts -> closes reasoning block
        send({
          type: 'observation', chatId: 'c1', turnId: 1, running: true, userSeen: true,
          heading: 'Heading B', summary: 'Sum 2', steps: ['step 1', 'step 2'], markdown: 'Hello',
          finished: false, waitingInput: false, stopped: false, card: null,
        })
        // Late reasoning step after text started -> must NOT emit reasoning-delta on closed block
        send({
          type: 'observation', chatId: 'c1', turnId: 1, running: true, userSeen: true,
          heading: 'Heading B', summary: 'Sum 2', steps: ['step 1', 'step 2', 'late step'], markdown: 'Hello world',
          finished: false, waitingInput: false, stopped: false, card: null,
        })
        // Final frame without trailing \r\n\r\n to test EOF buffer flush
        res.end(`data: ${JSON.stringify({ type: 'done', chatId: 'c1', turnId: 1, reason: 'completed', markdown: 'Hello world!' })}`)
        return
      }
      if (mode === 'abort') {
        res.write(`data: ${JSON.stringify({ type: 'started', chatId: 'c2', turnId: 2 })}\n\n`)
        res.write(`data: ${JSON.stringify({
          type: 'observation', chatId: 'c2', turnId: 2, running: true, userSeen: true,
          heading: null, summary: null, steps: [], markdown: 'partial',
          finished: false, waitingInput: false, stopped: false, card: null,
        })}\n\n`)
        // Keep stream open until client aborts
        req.on('close', () => res.end())
        return
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    const client = new DaemonClient(`http://127.0.0.1:${port}`)
    const adapter = new GeminiDesktopAdapter(client, { enter: () => () => {} }, () => undefined, 'dsh')

    // 1. CRLF + reasoning close guard + EOF flush
    const chunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      chunks.push(ch)
    }
    const reasoningDeltas = chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
    assert.ok(reasoningDeltas.includes('step 1'))
    assert.ok(reasoningDeltas.includes('step 2'))
    assert.ok(!reasoningDeltas.includes('late step'))

    const reasoningEndIdx = chunks.findIndex(c => c.type === 'block-end' && c.block.type === 'reasoning')
    assert.ok(reasoningEndIdx >= 0)
    assert.ok(!chunks.slice(reasoningEndIdx + 1).some(c => c.type === 'reasoning-delta'))

    const finalText = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(finalText, 'Hello world!')
    assert.equal(chunks.at(-1).type, 'finish')
    assert.equal(chunks.at(-1).reason.kind, 'stop')

    // 2. Abort mid-stream yields clean block-end + finish(aborted) instead of throwing
    mode = 'abort'
    const ac = new AbortController()
    const abortChunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      signal: ac.signal,
      messages: [{ role: 'user', content: 'abort me' }],
    })) {
      abortChunks.push(ch)
      if (ch.type === 'text-delta') ac.abort()
    }
    assert.ok(abortChunks.some(c => c.type === 'block-end' && c.block.type === 'text'))
    assert.equal(abortChunks.at(-1).type, 'finish')
    assert.equal(abortChunks.at(-1).reason.kind, 'aborted')
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('apply() omits orphan session log on MCP tools/call to keep Session Log v4 valid and records call stats', async () => {
  let executeInput = null
  let registeredMcpUrl = ''
  const cleanups = []

  const mockCtx = {
    logger: {
      info(msg) {
        const m = msg.match(/listening on (http:\/\/[^\s]+)/)
        if (m) registeredMcpUrl = m[1]
      },
      warn() {},
      error() {},
      debug() {},
    },
    llm: { registerAdapter: () => () => {} },
    agents: {
      get: (id) => (id === 'sess_log' ? { session: { id } } : undefined),
      turnBoundaryOf: () => ({ lastTurn: 3, openTurnStartSeq: 10, lastStepStartSeq: 10, lastStepBoundary: null }),
    },
    tools: {
      getAll: () => [{ name: 'read', description: 'Read file', parameters: undefined }],
      execute: async (input) => {
        executeInput = input
        return { results: [{ callId: input.calls[0].id, result: { content: [{ type: 'text', text: 'file content' }] } }] }
      },
    },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
      return () => c?.()
    },
    emit() {},
  }

  apply(mockCtx, { mcpPort: 0, mcpToken: 'test-tok', autoRegisterMcp: false })
  for (let i = 0; i < 30 && !registeredMcpUrl; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  assert.ok(registeredMcpUrl, 'MCP bridge should start')

  try {
    const res = await fetch(registeredMcpUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer test-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read', arguments: { path: 'a.txt', _dsh_sid: 'sess_log' } },
      }),
    })
    assert.equal(res.status, 200)
    assert.equal(executeInput.log, undefined)
  } finally {
    for (const c of cleanups) c()
  }
})

test('apply() registers web permission routes (/api/dsh-gemini.*) and client.js registers shell.overlay gate', async () => {
  const routes = new Map()
  const cleanups = []
  let openedAccessibility = false
  let windowShown = null
  let restarted = false
  let daemonStatus = {
    phase: 'needsAccessibility',
    message: '需要辅助功能权限',
    installed: true,
    running: false,
    hidden: false,
    showWindow: false,
    axTrusted: false,
    version: null,
    uiLanguage: null,
    taskModeAvailable: null,
    models: [],
    currentModel: null,
    quota: 'unknown',
  }

  const mockDaemon = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c.toString('utf8')
    if (req.url === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(daemonStatus))
      return
    }
    if (req.url === '/accessibility/open' && req.method === 'POST') {
      openedAccessibility = true
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/window' && req.method === 'POST') {
      windowShown = JSON.parse(body).show
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/restart' && req.method === 'POST') {
      restarted = true
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/models/refresh' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ models: ['Neon', 'Carbon'] }))
      return
    }
    if (req.url === '/selftest' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ items: [{ name: '辅助功能权限', ok: true, detail: '已授权' }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  const mockCtx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    llm: { registerAdapter: () => () => {} },
    agents: { get: () => undefined, turnBoundaryOf: () => ({ lastTurn: 0 }) },
    tools: { getAll: () => [], execute: async () => ({ results: [] }) },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => { routes.delete(route.path) }
        },
      },
    },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
      return () => c?.()
    },
    emit() {},
  }

  try {
    apply(mockCtx, { daemonUrl: `http://127.0.0.1:${port}`, mcpPort: 0, autoRegisterMcp: false })
    assert.ok(routes.has('/api/dsh-gemini.status'))
    assert.ok(routes.has('/api/dsh-gemini.accessibility.open'))
    assert.ok(routes.has('/api/dsh-gemini.window'))
    assert.ok(routes.has('/api/dsh-gemini.restart'))
    assert.ok(routes.has('/api/dsh-gemini.models.refresh'))
    assert.ok(routes.has('/api/dsh-gemini.selftest'))

    const stRes = await routes.get('/api/dsh-gemini.status').fetch(new Request('http://127.0.0.1/api/dsh-gemini.status'))
    assert.equal(stRes.status, 200)
    const stJson = await stRes.json()
    assert.equal(stJson.phase, 'needsAccessibility')
    assert.equal(typeof stJson.mcp.clientConnected, 'boolean')
    assert.match(stJson.tokenUsage.tokenizer, /ai-tokenizer/)

    const refRes = await routes.get('/api/dsh-gemini.models.refresh').fetch(
      new Request('http://127.0.0.1/api/dsh-gemini.models.refresh', { method: 'POST' }),
    )
    assert.deepEqual((await refRes.json()).models, ['Neon', 'Carbon'])

    const selfRes = await routes.get('/api/dsh-gemini.selftest').fetch(
      new Request('http://127.0.0.1/api/dsh-gemini.selftest', { method: 'POST' }),
    )
    assert.equal((await selfRes.json()).items[0].ok, true)

    const openRes = await routes.get('/api/dsh-gemini.accessibility.open').fetch(
      new Request('http://127.0.0.1/api/dsh-gemini.accessibility.open', { method: 'POST' }),
    )
    assert.equal(openRes.status, 200)
    assert.equal(openedAccessibility, true)

    await routes.get('/api/dsh-gemini.window').fetch(
      new Request('http://127.0.0.1/api/dsh-gemini.window', { method: 'POST', body: JSON.stringify({ show: true }) }),
    )
    assert.equal(windowShown, true)

    await routes.get('/api/dsh-gemini.restart').fetch(
      new Request('http://127.0.0.1/api/dsh-gemini.restart', { method: 'POST' }),
    )
    assert.equal(restarted, true)

    // Verify client.js syntax and shell.overlay registration via mock __ModuleLoader__
    const clientCode = await readFile(new URL('../client.js', import.meta.url), 'utf8')
    let loadedModule = null
    const fakeWindow = {
      __ModuleLoader__: {
        load(mod) { loadedModule = mod },
      },
    }
    new Function('window', clientCode)(fakeWindow)
    assert.equal(loadedModule.id, '@dsh-gemini/plugin')
    const pluginDef = loadedModule.factory(() => ({
      useEffect() {},
      useState: (v) => [v, () => {}],
      useCallback: (fn) => fn,
      useRef: (v) => ({ current: v }),
      createElement: () => null,
    }))
    assert.deepEqual(pluginDef.inject, ['slots'])
    let registeredSlot = null
    pluginDef.apply({
      slots: {
        inject(name, cb) { if (name === 'shell.overlay') cb() },
        register(opts, comp) { registeredSlot = { opts, comp } },
      },
    })
    assert.equal(registeredSlot.opts.name, 'shell.overlay')
    assert.equal(registeredSlot.opts.id, 'dsh-gemini-gate')
    assert.equal(typeof registeredSlot.comp, 'function')
  } finally {
    for (const c of cleanups) c()
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})
