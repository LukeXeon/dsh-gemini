import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, Config } from '../dist/index.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { ensureDaemonRunning } from '../dist/daemon-launcher.js'
import {
  GeminiDesktopAdapter,
  TurnBridgeRegistry,
  classifyGeminiFailureCode,
  computeMarkdownDelta,
  convertToolContentToMcpBlocks,
  deriveFallbackSessionTitle,
  extractCleanGeminiSidebarTitle,
  pickSafeAllowCardButton,
} from '../dist/adapter.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import { TokenUsageTracker } from '../dist/tokenizer.js'
import { loadNativeXpcBinding, setXpcTransportFactoryForTest } from '../dist/xpc-binding.js'

/**
 * Test-only XPC transport shim that adapts existing in-process mock daemon handlers
 * to `XpcTransport` so the full adapter/lifecycle regression suite runs without touching
 * the live system LaunchAgent.
 */
function createHttpBackedXpcTransport(baseUrl, getAuthToken) {
  const headers = (extra) => {
    const tok = getAuthToken?.()?.trim()
    return { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...extra }
  }
  const route = (method, payload) => {
    switch (method) {
      case 'health': return { method: 'GET', path: '/health' }
      case 'models': return { method: 'GET', path: '/models' }
      case 'models_refresh': return { method: 'POST', path: '/models/refresh' }
      case 'models_select': return { method: 'POST', path: '/models/select', body: payload }
      case 'chats_list': return { method: 'GET', path: '/chats' }
      case 'chats_cleanup': return { method: 'POST', path: '/chats/cleanup' }
      case 'chat_stop': return { method: 'POST', path: `/chats/${encodeURIComponent(payload.chatId)}/stop` }
      case 'chat_delete': return { method: 'DELETE', path: `/chats/${encodeURIComponent(payload.chatId)}` }
      case 'chat_press_card': return { method: 'POST', path: `/chats/${encodeURIComponent(payload.chatId)}/card`, body: { cardKey: payload.cardKey, buttonId: payload.buttonId } }
      case 'stop_turn': return { method: 'POST', path: `/turns/${encodeURIComponent(String(payload.turnId))}/cancel` }
      case 'mcp_register': return { method: 'POST', path: '/mcp/register', body: payload }
      case 'window_set': return { method: 'POST', path: '/window', body: payload }
      case 'restart_gemini': return { method: 'POST', path: '/restart' }
      case 'accessibility_open': return { method: 'POST', path: '/accessibility/open' }
      case 'telemetry': return { method: 'POST', path: '/telemetry', body: payload }
      case 'telemetry_reset': return { method: 'POST', path: '/telemetry/reset' }
      case 'selftest': return { method: 'POST', path: '/selftest' }
      default: throw new Error(`unknown test XPC method: ${method}`)
    }
  }
  return {
    serviceName: 'io.dsh.gemini-daemon.xpc.test',
    async request(method, payloadJson, timeoutMs) {
      const payload = payloadJson ? JSON.parse(payloadJson) : {}
      const r = route(method, payload)
      const res = await fetch(`${baseUrl}${r.path}`, {
        method: r.method,
        headers: headers(r.body !== undefined ? { 'content-type': 'application/json' } : undefined),
        ...(r.body !== undefined ? { body: JSON.stringify(r.body) } : {}),
        ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      })
      if (!res.ok) throw new Error(`XPC ${method} failed: HTTP ${res.status}`)
      return await res.text()
    },
    async openStream(method, payloadJson, timeoutMs) {
      if (method !== 'send_turn') throw new Error(`unexpected stream method: ${method}`)
      const ac = new AbortController()
      const res = await fetch(`${baseUrl}/turns`, {
        method: 'POST',
        headers: headers({ 'content-type': 'application/json', accept: 'text/event-stream' }),
        body: payloadJson,
        signal: timeoutMs ? AbortSignal.any([ac.signal, AbortSignal.timeout(timeoutMs)]) : ac.signal,
      })
      if (!res.ok || !res.body) throw new Error(`XPC send_turn failed: HTTP ${res.status}`)
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const queue = []
      let closed = false
      const parseFrame = (frame) => {
        const dataLines = frame
          .split('\n')
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart())
        return dataLines.length > 0 ? dataLines.join('\n') : null
      }
      return {
        initialReply: JSON.stringify({ ok: true }),
        async nextEvent() {
          while (queue.length === 0) {
            if (closed) return null
            let chunk
            try {
              chunk = await reader.read()
            } catch (err) {
              if (closed || err?.name === 'AbortError') return null
              throw err
            }
            const { done, value } = chunk
            if (done) {
              buffer += decoder.decode().replace(/\r\n/g, '\n')
              if (buffer.trim()) {
                const ev = parseFrame(buffer)
                buffer = ''
                if (ev) return ev
              }
              return null
            }
            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
            let idx = buffer.indexOf('\n\n')
            while (idx !== -1) {
              const frame = buffer.slice(0, idx)
              buffer = buffer.slice(idx + 2)
              idx = buffer.indexOf('\n\n')
              const ev = parseFrame(frame)
              if (ev) queue.push(ev)
            }
          }
          return queue.shift() ?? null
        },
        close() {
          if (closed) return
          closed = true
          try { Promise.resolve(reader.cancel()).catch(() => {}) } catch {}
          try { ac.abort() } catch {}
        },
      }
    },
    close() {},
  }
}

test('Native macOS XPC N-API addon loads cleanly and completes real anonymous XPC RPC + stream round-trip', async () => {
  const binding = loadNativeXpcBinding()
  assert.equal(binding.defaultXpcServiceName(), 'io.dsh.gemini-daemon.xpc')
  const ok = await binding.selfTestAnonymousXpc()
  assert.equal(ok, true)
})

test('DaemonClient XPC transport handles RPC, streaming events, and AbortSignal instant stream close', async () => {
  let streamClosed = false
  let resolveSecond = null
  const client = new DaemonClient({
    serviceName: 'io.dsh.gemini-daemon.xpc.unit',
    async request(method, payloadJson) {
      if (method === 'health') return JSON.stringify({ phase: 'ready', models: ['Gemini 3.1 Pro'] })
      if (method === 'stop_turn') {
        const { turnId } = JSON.parse(payloadJson)
        return JSON.stringify({ ok: true, submitted: true, chatId: `c_${turnId}`, stopped: true })
      }
      return JSON.stringify({ ok: true })
    },
    async openStream() {
      let step = 0
      return {
        initialReply: JSON.stringify({ ok: true, turnId: 42 }),
        async nextEvent() {
          step++
          if (step === 1) {
            return JSON.stringify({ type: 'started', chatId: 'c_42', turnId: 42 })
          }
          return await new Promise((resolve) => {
            resolveSecond = resolve
          })
        },
        close() {
          streamClosed = true
          resolveSecond?.(null)
        },
      }
    },
    close() {},
  })

  const st = await client.health()
  assert.equal(st.phase, 'ready')
  const stopRes = await client.stopTurn(42)
  assert.equal(stopRes?.chatId, 'c_42')

  const ac = new AbortController()
  const received = []
  await assert.rejects(async () => {
    for await (const ev of client.sendTurnStream({ turnId: 42, text: 'hi' }, ac.signal)) {
      received.push(ev.type)
      ac.abort()
    }
  }, { name: 'AbortError' })
  assert.deepEqual(received, ['started'])
  assert.equal(streamClosed, true)
})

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

test('McpBridgeServer keeps wait_agent, blocking job_output, and job-promoting foreground bash under the Gemini MCP client timeout', async () => {
  const calls = []
  const srv = new McpBridgeServer('t', {
    listTools: () => [
      { name: 'wait_agent', description: 'Wait for input', inputSchema: { type: 'object', properties: { timeout_ms: { type: 'integer', description: 'Wait duration.' } } } },
      { name: 'job_output', description: 'Read job output', inputSchema: { type: 'object', properties: { id: { type: 'string' }, wait: { type: 'boolean' }, timeout_ms: { type: 'number' } } } },
      { name: 'bash', description: 'Run shell', inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeoutMs: { type: 'number', description: 'Timeout.' }, run_in_background: { type: 'boolean' } } } },
    ],
    executeTool: async (_sid, name, args) => {
      calls.push({ name, args })
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  }, 0)
  await srv.start()
  try {
    const rpc = async (method, params) => {
      const r = await fetch(srv.serverUrl, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      return await r.json()
    }
    const list = await rpc('tools/list', {})
    const waitSchema = list.result.tools.find(t => t.name === 'wait_agent').inputSchema
    assert.equal(waitSchema.properties.timeout_ms.maximum, 15000)
    assert.match(waitSchema.properties.timeout_ms.description, /^Wait duration\. Values above 15000/)
    const bashSchema = list.result.tools.find(t => t.name === 'bash').inputSchema
    assert.equal(bashSchema.properties.timeoutMs.maximum, 15000)
    assert.match(bashSchema.properties.timeoutMs.description, /^Timeout\. Foreground calls cap timeoutMs at 15000/)

    await rpc('tools/call', { name: 'wait_agent', arguments: { _dsh_sid: 's', timeout_ms: 600000 } })
    await rpc('tools/call', { name: 'wait_agent', arguments: { _dsh_sid: 's' } })
    await rpc('tools/call', { name: 'wait_agent', arguments: { _dsh_sid: 's', timeout_ms: 2000 } })
    await rpc('tools/call', { name: 'job_output', arguments: { _dsh_sid: 's', id: 'j1', wait: true } })
    await rpc('tools/call', { name: 'job_output', arguments: { _dsh_sid: 's', id: 'j1' } })
    await rpc('tools/call', { name: 'bash', arguments: { _dsh_sid: 's', command: 'cargo test', timeoutMs: 120000 } })
    await rpc('tools/call', { name: 'bash', arguments: { _dsh_sid: 's', command: 'cargo test' } })
    await rpc('tools/call', { name: 'bash', arguments: { _dsh_sid: 's', command: 'pnpm dev', run_in_background: true } })
    assert.deepEqual(calls.map(c => c.args), [
      { timeout_ms: 15000 },
      { timeout_ms: 15000 },
      { timeout_ms: 10000 },
      { id: 'j1', wait: true, timeout_ms: 15000 },
      { id: 'j1' },
      { command: 'cargo test', timeoutMs: 15000 },
      { command: 'cargo test', timeoutMs: 15000 },
      { command: 'pnpm dev', run_in_background: true },
    ])
  } finally {
    await srv.stop()
  }
})

test('GeminiDesktopAdapter streams reasoning+text, materializes images, persists replayState, and mirrors Gemini.app native sidebar titles', async () => {
  const requests = []
  const capturedImages = []
  const deleted = []
  const stopped = []
  const sidebarTitles = new Map([['chat_1', '查看图片与问候']])

  const mockDaemon = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c.toString('utf8')

    if (req.url === '/chats' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        chats: [...sidebarTitles.entries()].map(([chatId, title]) => ({ chatId, title })),
      }))
      return
    }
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
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))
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
    assert.deepEqual(finish1.replayState.response, { geminiChatId: 'chat_1', syncedCount: 2, sessionId: 'sess_1' })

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

    // 4. `session-title` mirrors Gemini.app's native sidebar title for `chat_1` and NEVER creates
    // or deletes temporary Gemini Desktop chats.
    const auxTitleChunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_1',
      purpose: 'session-title',
      messages: [{ role: 'user', content: 'Generate a title' }],
    })) {
      auxTitleChunks.push(ch)
    }
    assert.equal(
      auxTitleChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
      '查看图片与问候',
    )
    for await (const _ of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_1',
      purpose: 'session-title',
      messages: [{ role: 'user', content: 'Generate another title' }],
    })) {
      // drain
    }
    assert.equal(requests.length, 2, 'Auxiliary requests must never create Gemini Desktop chats')
    assert.deepEqual(deleted, [], 'Auxiliary requests must never delete Gemini Desktop chats')
    assert.deepEqual(activeEntered, ['sess_1', 'sess_1'])

    // 5. Unbound / offline session falls back cleanly to local word-boundary title extractor
    const offlineAdapter = new GeminiDesktopAdapter(
      client,
      {},
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      { titleTurnStartGraceMs: 10 },
    )
    const fallbackChunks = []
    for await (const ch of offlineAdapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_unbound',
      purpose: 'session-title',
      messages: [{
        role: 'user',
        content: 'Generate the session title from this JSON array of human messages:\n[{"seq":2,"text":"简化压缩实现，不用搞那么麻烦"}]',
      }],
    })) {
      fallbackChunks.push(ch)
    }
    assert.equal(
      fallbackChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
      '简化压缩实现，不用搞那么麻烦',
    )
    assert.equal(fallbackChunks.at(-1).reason.kind, 'stop')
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

  apply(mockCtx, { mcpPort: 0, autoRegisterMcp: false, autoStartDaemon: false })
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
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))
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

  apply(mockCtx, { mcpPort: 0, mcpToken: 'test-tok', autoRegisterMcp: false, autoStartDaemon: false })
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

test('Step-Yielding Bridge surfaces MCP tool calls as native DSH tool-call blocks and resumes across steps', async () => {
  let sendSse = null
  let endSse = null
  let turnRequests = 0

  const mockDaemon = createServer((req, res) => {
    if (req.url === '/turns' && req.method === 'POST') {
      turnRequests++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      sendSse = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`)
      endSse = () => res.end()
      sendSse({ type: 'started', chatId: 'chat_bridge', turnId: 1 })
      sendSse({
        type: 'observation', chatId: 'chat_bridge', turnId: 1, running: true, userSeen: true,
        heading: 'Thinking', summary: 'Reading file', steps: ['准备读取文件'], markdown: '',
        finished: false, waitingInput: false, stopped: false, card: null,
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))
    const bridge = new TurnBridgeRegistry()
    const adapter = new GeminiDesktopAdapter(client, bridge, () => undefined, 'dsh')

    // Step 1: start DSH stream
    const step1Chunks = []
    const step1Done = (async () => {
      for await (const ch of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_bridge',
        messages: [{ role: 'user', content: '读取 README.md' }],
      })) {
        step1Chunks.push(ch)
      }
    })()

    // Wait for SSE to connect, then simulate Gemini invoking an MCP tool call mid-turn
    for (let i = 0; i < 30 && !sendSse; i++) await new Promise(r => setTimeout(r, 15))
    assert.ok(sendSse)
    const mcpResultPromise = bridge.dispatchMcpToolCall('sess_bridge', 'read', { path: 'README.md' })
    assert.ok(mcpResultPromise, 'active turn should intercept MCP tool call')

    await step1Done

    // Step 1 must emit a native tool-call block and finish with kind: 'tool-calls'
    const tcEnd = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.ok(tcEnd, 'Step 1 should yield a native tool-call block')
    assert.equal(tcEnd.block.name, 'read')
    assert.deepEqual(JSON.parse(tcEnd.block.arguments), { path: 'README.md' })
    assert.deepEqual(step1Chunks.at(-1), {
      type: 'finish',
      reason: { kind: 'tool-calls' },
      replayState: {
        response: {
          geminiChatId: 'chat_bridge',
          syncedCount: 1,
          sessionId: 'sess_bridge',
        },
      },
    })

    // Step 2: DSH executes the tool natively and calls adapter.stream() with role:'tool' result
    const step2Chunks = []
    const step2Done = (async () => {
      for await (const ch of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_bridge',
        messages: [
          { role: 'user', content: '读取 README.md' },
          { role: 'assistant', content: [tcEnd.block] },
          {
            role: 'tool',
            toolCallId: tcEnd.block.id,
            content: [{ type: 'text', text: '# Hello from README' }],
            isError: false,
          },
        ],
      })) {
        step2Chunks.push(ch)
      }
    })()

    // Pending MCP Promise must resolve with the DSH tool result
    const mcpResult = await mcpResultPromise
    assert.equal(mcpResult.isError, false)
    assert.equal(mcpResult.content[0].text, '# Hello from README')

    // Now Gemini finishes on the SAME daemon SSE stream (no second /turns request!)
    sendSse({
      type: 'done', chatId: 'chat_bridge', turnId: 1, reason: 'completed',
      markdown: 'README 内容是 Hello from README。',
    })
    endSse()
    await step2Done

    assert.equal(turnRequests, 1, 'Must reuse the single live daemon SSE stream across steps')
    const finalText = step2Chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(finalText, 'README 内容是 Hello from README。')
    const finish2 = step2Chunks.at(-1)
    assert.equal(finish2.type, 'finish')
    assert.equal(finish2.reason.kind, 'stop')
    assert.deepEqual(finish2.replayState.response, { geminiChatId: 'chat_bridge', syncedCount: 4, sessionId: 'sess_bridge' })
  } finally {
    try { endSse?.() } catch {}
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('Mid-turn agent messages reach Gemini through the tool result, and a turn cancelled while tools run stops Gemini', async () => {
  let sendSse = null
  let endSse = null
  const cancelled = []

  const mockDaemon = createServer((req, res) => {
    if (req.url === '/turns' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      sendSse = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`)
      endSse = () => res.end()
      sendSse({ type: 'started', chatId: 'chat_lead', turnId: 1 })
      return
    }
    const m = /^\/turns\/([^/]+)\/cancel$/.exec(req.url ?? '')
    if (m && req.method === 'POST') {
      cancelled.push(m[1])
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ submitted: true, chatId: 'chat_lead', stopped: true }))
      try { endSse?.() } catch {}
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))
    const bridge = new TurnBridgeRegistry()
    let entered = 0
    let left = 0
    bridge.enter = () => {
      entered++
      return () => { left++ }
    }
    const adapter = new GeminiDesktopAdapter(client, bridge, () => undefined, 'dsh')
    const turnAbort = new AbortController()
    const base = { provider: 'gemini-desktop', model: 'Gemini 3.1 Pro', sessionId: 'sess_lead', signal: turnAbort.signal }
    const drain = async (opts) => {
      const out = []
      for await (const ch of adapter.stream(opts)) out.push(ch)
      return out
    }

    const userMsg = { role: 'user', content: '启动子代理并等待结果', source: { kind: 'user', rpcId: 'rpc-1' } }
    const step1 = drain({ ...base, messages: [userMsg] })
    for (let i = 0; i < 30 && !sendSse; i++) await new Promise(r => setTimeout(r, 15))
    const waitPromise = bridge.dispatchMcpToolCall('sess_lead', 'wait_agent', { timeout_ms: 15000 })
    const step1Chunks = await step1
    const waitCall = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
    assert.equal(step1Chunks.at(-1).reason.kind, 'tool-calls')
    assert.equal(entered, 1)
    assert.equal(left, 0, 'session lease must stay active while parked between tool steps')

    // DSH splices the subagent message, a runtime-context snapshot, and a time reminder into step 2.
    const step2Messages = [
      userMsg,
      { role: 'assistant', content: [waitCall] },
      { role: 'tool', toolCallId: waitCall.id, content: [{ type: 'text', text: '{"timedOut":false}' }], isError: false },
      {
        role: 'user',
        content: '<system-reminder>\nCurrent approval policy: never ask.\n</system-reminder>',
        source: { kind: 'runtime-context' },
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'Agent test-worker sent a message: ' }, { type: 'text', text: '顶层有 daemon、plugin 和 scripts' }],
        source: { kind: 'agent-message', form: 'relay' },
      },
      {
        role: 'user',
        content: '<system-reminder>\nTime sampled while preparing turn 1, step 2: 2026-12-09T13:15:28+08:00\n</system-reminder>',
        source: { kind: 'time-context' },
      },
    ]
    const step2 = drain({ ...base, messages: step2Messages })
    const waitResult = await waitPromise
    assert.equal(waitResult.isError, false)
    assert.equal(waitResult.content[0].text, '{"timedOut":false}')
    assert.equal(waitResult.content.length, 3)
    assert.match(waitResult.content[1].text, /^<dsh-runtime-context>\n<system-reminder>\nCurrent approval policy: never ask\./)
    const appended = waitResult.content.at(-1).text
    assert.match(appended, /^<dsh-new-input>/)
    assert.match(appended, /Agent test-worker sent a message: \n顶层有 daemon、plugin 和 scripts\n<\/dsh-new-input>$/)
    assert.doesNotMatch(appended, /Time sampled/)
    assert.doesNotMatch(appended, /Current approval policy/)

    // Gemini calls another tool; the step parks, then the user cancels the turn while it runs.
    const readPromise = bridge.dispatchMcpToolCall('sess_lead', 'read', { file_path: 'README.md' })
    const step2Chunks = await step2
    const step2Finish = step2Chunks.at(-1)
    assert.equal(step2Finish.reason.kind, 'tool-calls')
    assert.equal(step2Finish.replayState.response.syncedCount, step2Messages.length)

    turnAbort.abort()
    const readResult = await readPromise
    assert.equal(readResult.isError, true)
    for (let i = 0; i < 30 && cancelled.length === 0; i++) await new Promise(r => setTimeout(r, 15))
    assert.equal(cancelled.length, 1, 'cancelling a parked turn must stop the Gemini task')
    assert.equal(left, 1, 'cancelling a parked turn must release the active session lease')
    assert.equal(bridge.getTurn('sess_lead'), undefined)
    assert.equal(bridge.wasRecentlyAborted('sess_lead'), true)
  } finally {
    try { endSse?.() } catch {}
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('ensureDaemonRunning returns immediately when daemon /health is already online', async () => {
  const mockDaemon = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ phase: 'ready' }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port
  try {
    const res = await ensureDaemonRunning({ daemon: new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`)) })
    assert.equal(res.online, true)
    assert.equal(res.started, false)
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('apply() exposes scoped Agent Preset tools, active Agent tools, and global tools via MCP tools/list', async () => {
  const presetKey = Symbol('default-preset-scope')
  const activeAgent = { session: { id: 'sess_active' } }
  let leaseDisposed = false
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
      get: () => undefined,
      list: () => [activeAgent],
      turnBoundaryOf: () => ({ lastTurn: 1 }),
    },
    agentPresets: {
      async acquireScope() {
        return {
          key: presetKey,
          async [Symbol.asyncDispose]() {
            leaseDisposed = true
          },
        }
      },
    },
    tools: {
      getAll(scope) {
        if (scope === presetKey) {
          return [
            { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
            { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
          ]
        }
        if (scope === activeAgent) {
          return [
            { name: 'read', description: 'Duplicate read', parameters: { type: 'object', properties: {} } },
            { name: 'grep', description: 'Search files', parameters: { type: 'object', properties: {} } },
          ]
        }
        return [
          { name: 'team_task_list', description: 'List tasks', parameters: { type: 'object', properties: {} } },
        ]
      },
      execute: async () => ({ results: [] }),
    },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
      return () => c?.()
    },
    emit() {},
  }

  apply(mockCtx, { mcpPort: 0, mcpToken: 'preset-tok', autoRegisterMcp: false, autoStartDaemon: false })
  for (let i = 0; i < 40 && !registeredMcpUrl; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  assert.ok(registeredMcpUrl, 'MCP bridge should start after acquiring preset scope')

  try {
    const res = await fetch(registeredMcpUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer preset-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal(res.status, 200)
    const json = await res.json()
    const names = json.result.tools.map(t => t.name)
    assert.deepEqual(names, ['read', 'bash', 'grep', 'team_task_list'])
  } finally {
    for (const c of cleanups) c()
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(leaseDisposed, true, 'preset scope lease must be disposed on plugin teardown')
})

test('Aborted turn after daemon started reuses chatId and does not re-concatenate the aborted message', async () => {
  const requests = []
  let mode = 'hang-after-started'

  const mockDaemon = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c.toString('utf8')

    if (req.url === '/turns' && req.method === 'POST') {
      const payload = JSON.parse(body)
      requests.push(payload)
      const cid = payload.chatId ?? `chat_abort_${requests.length}`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (mode === 'hang-after-started') {
        res.write(`data: ${JSON.stringify({ type: 'started', chatId: cid, turnId: requests.length })}\n\n`)
        req.on('close', () => res.end())
        return
      }
      if (mode === 'hang-before-started') {
        req.on('close', () => res.end())
        return
      }
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: cid, turnId: requests.length })}\n\n`)
      res.write(`data: ${JSON.stringify({
        type: 'done', chatId: cid, turnId: requests.length, reason: 'completed', markdown: `reply_${requests.length}`,
      })}\n\n`)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))
    const adapter = new GeminiDesktopAdapter(client, new TurnBridgeRegistry(), () => undefined, 'dsh')

    // Case 1: First turn delivered to Gemini (`started` received), then aborted before any output.
    const ac1 = new AbortController()
    const chunks1 = []
    setTimeout(() => ac1.abort(), 50)
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Hydrogen',
      sessionId: 'sess_abort',
      signal: ac1.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: '第一条被中断的消息A' }] }],
    })) {
      chunks1.push(ch)
    }
    assert.equal(chunks1.at(-1).reason.kind, 'aborted')
    assert.deepEqual(chunks1.at(-1).replayState?.response, { geminiChatId: 'chat_abort_1', syncedCount: 1, sessionId: 'sess_abort' })

    // Turn 2: DSH history has [user(A), user(B)] with NO persisted replayState.
    // Must reuse chat_abort_1 and send ONLY B (never concatenate A).
    mode = 'complete'
    const chunks2 = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Hydrogen',
      sessionId: 'sess_abort',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '第一条被中断的消息A' }] },
        { role: 'user', content: [{ type: 'text', text: '第二条新消息B' }] },
      ],
    })) {
      chunks2.push(ch)
    }
    assert.equal(requests.length, 2)
    assert.equal(requests[1].chatId, 'chat_abort_1')
    assert.ok(requests[1].text.includes('第二条新消息B'))
    assert.ok(!requests[1].text.includes('第一条被中断的消息A'), 'Must not re-concatenate aborted message A')

    const finish2 = chunks2.at(-1)
    assert.equal(finish2.reason.kind, 'stop')

    // Case 2: Subsequent turn delivered message C to chat_abort_1 and aborted mid-thinking.
    mode = 'hang-after-started'
    const ac3 = new AbortController()
    setTimeout(() => ac3.abort(), 50)
    for await (const _ of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Hydrogen',
      sessionId: 'sess_abort',
      signal: ac3.signal,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '第一条被中断的消息A' }] },
        { role: 'user', content: [{ type: 'text', text: '第二条新消息B' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'reply_2' }],
          source: { provider: 'gemini-desktop', model: 'Hydrogen', replayState: finish2.replayState },
        },
        { role: 'user', content: [{ type: 'text', text: '第三条被中断的消息C' }] },
      ],
    })) {
      // drain
    }

    // Turn 4: Even though persisted replayState is still from Turn 2, must NOT re-send C.
    mode = 'complete'
    for await (const _ of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Hydrogen',
      sessionId: 'sess_abort',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '第一条被中断的消息A' }] },
        { role: 'user', content: [{ type: 'text', text: '第二条新消息B' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'reply_2' }],
          source: { provider: 'gemini-desktop', model: 'Hydrogen', replayState: finish2.replayState },
        },
        { role: 'user', content: [{ type: 'text', text: '第三条被中断的消息C' }] },
        { role: 'user', content: [{ type: 'text', text: '第四条新消息D' }] },
      ],
    })) {
      // drain
    }
    assert.equal(requests.length, 4)
    assert.equal(requests[3].chatId, 'chat_abort_1')
    assert.ok(requests[3].text.includes('第四条新消息D'))
    assert.ok(!requests[3].text.includes('第三条被中断的消息C'), 'Must not re-concatenate aborted message C')

    // Case 3: Aborted BEFORE daemon emitted `started` -> message was never delivered, so next turn still sends it.
    mode = 'hang-before-started'
    const ac5 = new AbortController()
    setTimeout(() => ac5.abort(), 50)
    for await (const _ of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Hydrogen',
      sessionId: 'sess_never_started',
      signal: ac5.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: '尚未送达的消息X' }] }],
    })) {
      // drain
    }
    mode = 'complete'
    for await (const _ of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Hydrogen',
      sessionId: 'sess_never_started',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '尚未送达的消息X' }] },
        { role: 'user', content: [{ type: 'text', text: '补充消息Y' }] },
      ],
    })) {
      // drain
    }
    assert.equal(requests[5].chatId, undefined)
    assert.ok(requests[5].text.includes('尚未送达的消息X'))
    assert.ok(requests[5].text.includes('补充消息Y'))
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('McpBridgeServer returns 405 on GET /mcp, appends param hints, and survives client disconnect', async () => {
  const srv = new McpBridgeServer('tok-hardening', {
    listTools: () => [{
      name: 'read',
      description: 'Read a UTF-8 text file.',
      inputSchema: {
        type: 'object',
        properties: {
          offset: { type: 'number' },
          file_path: { type: 'string' },
        },
        required: ['file_path'],
      },
    }],
    executeTool: async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false }),
  }, 0)

  await srv.start()
  try {
    // 1. GET /mcp must return 405 Method Not Allowed; DELETE returns 200.
    const getRes = await fetch(srv.serverUrl, {
      method: 'GET',
      headers: { authorization: 'Bearer tok-hardening' },
    })
    assert.equal(getRes.status, 405)
    assert.match(getRes.headers.get('allow') ?? '', /POST/)

    const delRes = await fetch(srv.serverUrl, {
      method: 'DELETE',
      headers: { authorization: 'Bearer tok-hardening' },
    })
    assert.equal(delRes.status, 200)

    // 2. tools/list appends required-first parameter hint to description.
    const listRes = await fetch(srv.serverUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-hardening', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const listJson = await listRes.json()
    assert.equal(
      listJson.result.tools[0].description,
      'Read a UTF-8 text file. Parameters: file_path (required), offset (optional).',
    )

    // 3. Abrupt TCP disconnect mid-body must NOT crash process or break subsequent requests.
    const url = new URL(srv.serverUrl)
    await new Promise((resolve) => {
      const sock = createConnection({ host: url.hostname, port: Number(url.port) }, () => {
        sock.write([
          'POST /mcp HTTP/1.1',
          `Host: ${url.host}`,
          'Authorization: Bearer tok-hardening',
          'Content-Type: application/json',
          'Content-Length: 500',
          '',
          '{"jsonrpc":"2.0","id":2,"method":"ping"',
        ].join('\r\n'))
        setTimeout(() => {
          sock.destroy()
          resolve()
        }, 15)
      })
      sock.on('error', () => resolve())
    })
    await new Promise(r => setTimeout(r, 30))

    const pingRes = await fetch(srv.serverUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-hardening', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    })
    assert.equal(pingRes.status, 200)
    assert.deepEqual((await pingRes.json()).result, {})
  } finally {
    await srv.stop()
  }
})

test('TurnBridge resolves unmatched parallel tool calls, respects abort in 35ms window, and stops Gemini on early consumer break', async () => {
  const stoppedChats = []
  const requests = []
  const sseHolders = []

  const mockDaemon = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c.toString('utf8')
    if (req.url?.endsWith('/stop') && req.method === 'POST') {
      const cid = decodeURIComponent(req.url.slice('/chats/'.length, -'/stop'.length))
      stoppedChats.push(cid)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/turns' && req.method === 'POST') {
      const payload = JSON.parse(body)
      requests.push(payload)
      const cid = `chat_tb_${requests.length}`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: cid, turnId: requests.length })}\n\n`)
      sseHolders.push(res)
      req.on('close', () => res.end())
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))
    const registry = new TurnBridgeRegistry()
    const adapter = new GeminiDesktopAdapter(client, registry, () => undefined, 'dsh')

    // 1. Partial tool result delivery resolves unmatched call with error instead of hanging.
    const step1Chunks = []
    const step1Promise = (async () => {
      for await (const ch of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Neon',
        sessionId: 'sess_partial',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'run two tools' }] }],
      })) {
        step1Chunks.push(ch)
      }
    })()
    await new Promise(r => setTimeout(r, 30))
    // Verify first-turn prompt instructs using dsh MCP for git as well.
    assert.ok(requests[0].text.includes('不要调用 Gemini 内置的 git MCP'))

    const p1 = registry.dispatchMcpToolCall('sess_partial', 'read', { file_path: 'a.ts' })
    const p2 = registry.dispatchMcpToolCall('sess_partial', 'read', { file_path: 'b.ts' })
    await step1Promise

    const toolCalls = step1Chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
    assert.equal(toolCalls.length, 2)
    assert.equal(step1Chunks.at(-1).reason.kind, 'tool-calls')

    // Step 2 delivers ONLY the first tool result; the second call must resolve with isError=true immediately.
    const step2Done = (async () => {
      for await (const _ of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Neon',
        sessionId: 'sess_partial',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'run two tools' }] },
          { role: 'tool', toolCallId: toolCalls[0].id, content: [{ type: 'text', text: 'ok-a' }] },
        ],
      })) {
        // drain
      }
    })()
    const [res1, res2] = await Promise.all([p1, p2])
    assert.equal(res1.isError, false)
    assert.equal(res1.content[0].text, 'ok-a')
    assert.equal(res2.isError, true)
    assert.match(res2.content[0].text, /did not receive a result/i)
    sseHolders[0].write(`data: ${JSON.stringify({ type: 'done', chatId: 'chat_tb_1', turnId: 1, reason: 'completed', markdown: 'done' })}\n\n`)
    sseHolders[0].end()
    await step2Done

    // 2. Abort during 35ms coalescing window must NOT yield tool-calls and must stop Gemini.
    const ac = new AbortController()
    const abortChunks = []
    const abortPromise = (async () => {
      for await (const ch of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Neon',
        sessionId: 'sess_abort_window',
        signal: ac.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'abort in window' }] }],
      })) {
        abortChunks.push(ch)
      }
    })()
    await new Promise(r => setTimeout(r, 30))
    const pAbort = registry.dispatchMcpToolCall('sess_abort_window', 'bash', { command: 'echo hi' })
    setTimeout(() => ac.abort(), 10)
    await abortPromise
    const abortRes = await pAbort
    assert.equal(abortRes.isError, true)
    assert.equal(abortChunks.at(-1).reason.kind, 'aborted')
    assert.ok(!abortChunks.some(c => c.type === 'block-start' && c.blockType === 'tool-call'))
    await new Promise(r => setTimeout(r, 30))
    assert.ok(stoppedChats.includes('chat_tb_2'))

    // 3. Early consumer break() on stream must also call stopChat() on Gemini.
    const gen = adapter.stream({
      provider: 'gemini-desktop',
      model: 'Neon',
      sessionId: 'sess_early_break',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'early break' }] }],
    })
    const firstStep = gen.next()
    await new Promise(r => setTimeout(r, 30))
    sseHolders[2].write(`data: ${JSON.stringify({
      type: 'observation', chatId: 'chat_tb_3', turnId: 3, running: true, userSeen: true,
      heading: null, summary: null, steps: [], markdown: 'streaming...',
      finished: false, waitingInput: false, stopped: false, card: null,
    })}\n\n`)
    await firstStep
    await gen.return(undefined)
    await new Promise(r => setTimeout(r, 30))
    assert.ok(stoppedChats.includes('chat_tb_3'))
  } finally {
    for (const r of sseHolders) {
      try { r.end() } catch {}
    }
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('computeMarkdownDelta handles AX code-widget fence reflows and post-tool bubble replacement without corruption', () => {
  // 1. Mid-stream AX reflow: code fence markers stripped when AX upgrades to code-widget while new lines append.
  const prev = 'Here is code:\n```rust\nfn main() {'
  const next = 'Here is code:\nfn main() {\n    println!("hi");\n}'
  const r1 = computeMarkdownDelta(prev, next, false)
  assert.equal(r1.delta, '\n    println!("hi");\n}')
  assert.equal(r1.nextBaseline, next)

  // 2. Post-tool bubble replacement: shorter post-tool final answer replaces pre-tool status text.
  const preTool = '我先帮你读取并检查项目中的所有配置文件与脚本。'
  const postTool = '检查完毕，一切正常。'
  const r2 = computeMarkdownDelta(preTool, postTool, true)
  assert.equal(r2.delta, `\n\n${postTool}`)
  assert.equal(r2.nextBaseline, postTool)
})

test('SessionTurnQueue allows concurrent sessions A + B and auxiliary turns via time-sliced daemon, isolates _dsh_sid, and recovers from deleted chats', async () => {
  const eventsOrder = []
  const seenAuthHeaders = []
  let mainASse = null
  let mainBSse = null
  let deletedChatAttempted = false

  const mockDaemon = createServer(async (req, res) => {
    seenAuthHeaders.push(req.headers.authorization)
    let body = ''
    for await (const c of req) body += c.toString('utf8')

    if (req.url?.startsWith('/chats/') && req.method === 'DELETE') {
      const cid = decodeURIComponent(req.url.slice('/chats/'.length))
      eventsOrder.push(`delete:${cid}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (req.url === '/turns' && req.method === 'POST') {
      const payload = JSON.parse(body)
      if (payload.chatId === 'chat_deleted_by_user') {
        deletedChatAttempted = true
        eventsOrder.push('turn:deleted_chat_error')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ type: 'error', message: '无法在 Gemini 中打开对话 chat_deleted_by_user' })}\n\n`)
        res.end()
        return
      }
      if (deletedChatAttempted) {
        eventsOrder.push('turn:recovered_fresh_chat')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ type: 'started', chatId: 'chat_recovered', turnId: 4 })}\n\n`)
        res.write(`data: ${JSON.stringify({ type: 'done', chatId: 'chat_recovered', turnId: 4, reason: 'completed', markdown: '已自动恢复新对话' })}\n\n`)
        res.end()
        return
      }
      if (payload.text.includes('sid=sess_b ')) {
        eventsOrder.push('turn:sess_b_start')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ type: 'started', chatId: 'chat_b', turnId: 3 })}\n\n`)
        mainBSse = res
        return
      }
      eventsOrder.push('turn:sess_a_start')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: 'chat_a', turnId: 1 })}\n\n`)
      mainASse = res
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`, () => 'daemon-secret-123'))
    const registry = new TurnBridgeRegistry()
    const adapter = new GeminiDesktopAdapter(
      client,
      registry,
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      { titleMaxWaitMs: 40, titleTurnStartGraceMs: 10 },
    )

    // 1. Start Session A Step 1 (long-running task)
    const step1AChunks = []
    const step1ADone = (async () => {
      for await (const ch of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Hydrogen',
        sessionId: 'sess_a',
        messages: [{ role: 'user', content: '执行会话A长任务' }],
      })) {
        step1AChunks.push(ch)
      }
    })()

    for (let i = 0; i < 30 && !mainASse; i++) await new Promise(r => setTimeout(r, 15))
    assert.ok(mainASse)

    // 2. While Session A is actively working, start Session B AND an auxiliary title turn!
    // Neither Session B nor auxiliary turn may hang behind Session A.
    const sessBChunks = []
    const sessBDone = (async () => {
      for await (const ch of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Hydrogen',
        sessionId: 'sess_b',
        messages: [{ role: 'user', content: '执行会话B并发任务' }],
      })) {
        sessBChunks.push(ch)
      }
    })()

    const auxChunks = []
    const auxDone = (async () => {
      for await (const ch of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Hydrogen',
        sessionId: 'sess_b',
        purpose: 'session-title',
        messages: [{ role: 'user', content: '生成标题' }],
      })) {
        auxChunks.push(ch)
      }
    })()

    for (let i = 0; i < 30 && !mainBSse; i++) await new Promise(r => setTimeout(r, 15))
    assert.ok(mainBSse, 'Session B must start immediately without waiting for Session A to finish')
    await auxDone
    assert.ok(eventsOrder.includes('turn:sess_b_start'))
    assert.equal(
      auxChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
      '生成标题',
      'Auxiliary session-title must resolve locally without touching Gemini daemon',
    )

    // 3. When 2 sessions are concurrently active, _dsh_sid strictly isolates MCP tool calls
    assert.equal(registry.dispatchMcpToolCall('sess_other_stale', 'read', { file_path: 'x' }), undefined)
    assert.equal(registry.dispatchMcpToolCall(undefined, 'read', { file_path: 'ambiguous' }), undefined)

    // Session B completes completely while Session A is STILL running!
    mainBSse.write(`data: ${JSON.stringify({ type: 'done', chatId: 'chat_b', turnId: 3, reason: 'completed', markdown: '会话B率先完成' })}\n\n`)
    mainBSse.end()
    await sessBDone
    const textB = sessBChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(textB, '会话B率先完成')

    // Now Session A dispatches a tool call and finishes Step 1 -> Step 2 cleanly
    const toolPromiseA = registry.dispatchMcpToolCall('sess_a', 'read', { file_path: 'ok.txt' })
    assert.ok(toolPromiseA)

    await step1ADone
    const tc = step1AChunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block

    const step2ADone = (async () => {
      for await (const _ of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Hydrogen',
        sessionId: 'sess_a',
        messages: [
          { role: 'user', content: '执行会话A长任务' },
          { role: 'assistant', content: [tc] },
          { role: 'tool', toolCallId: tc.id, content: [{ type: 'text', text: 'done-read' }] },
        ],
      })) {
        // drain
      }
    })()
    await toolPromiseA
    mainASse.write(`data: ${JSON.stringify({ type: 'done', chatId: 'chat_a', turnId: 1, reason: 'completed', markdown: '会话A完成' })}\n\n`)
    mainASse.end()
    await step2ADone

    assert.ok(seenAuthHeaders.every(h => h === 'Bearer daemon-secret-123'))

    // 4. Deleted chat auto-recovery
    const recChunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Hydrogen',
      sessionId: 'sess_deleted',
      messages: [
        { role: 'user', content: '历史消息' },
        {
          role: 'assistant',
          content: [{ type: 'text', text: '历史回复' }],
          source: {
            provider: 'gemini-desktop',
            model: 'Hydrogen',
            replayState: { response: { geminiChatId: 'chat_deleted_by_user', syncedCount: 2 } },
          },
        },
        { role: 'user', content: '继续提问' },
      ],
    })) {
      recChunks.push(ch)
    }
    const recText = recChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(recText, '已自动恢复新对话')
    assert.equal(recChunks.at(-1).replayState.response.geminiChatId, 'chat_recovered')
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('TokenUsageTracker.reset clears counters and McpBridgeServer.getStats exposes toolNames', async () => {
  const tracker = new TokenUsageTracker()
  tracker.record({ inputTokens: 120, cacheReadTokens: 80, outputTokens: 50, reasoningTokens: 20, totalTokens: 250 })
  assert.equal(tracker.getStats().turns, 1)
  assert.equal(tracker.getStats().totalTokens, 250)
  tracker.reset()
  assert.equal(tracker.getStats().turns, 0)
  assert.equal(tracker.getStats().totalTokens, 0)
  assert.equal(tracker.getStats().lastTurn, null)

  const srv = new McpBridgeServer('tok', {
    listTools: () => [
      { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } },
      { name: 'edit', description: 'Edit file', inputSchema: { type: 'object', properties: {} } },
    ],
    executeTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  }, 0)
  assert.deepEqual(srv.getStats().toolNames, ['read', 'edit'])
})

test('Config exports both native Schemastery AST for cordis_inspect and Standard Schema v1 validation', () => {
  // 1. Native Schemastery AST protocol checked by @deepseek-ai/dsh-app-boot isNativeConfigSchema()
  assert.equal(Config[Symbol.for('schemastery')], true)
  assert.equal(Config.type, 'object')
  assert.ok(Config.dict)
  assert.equal(Config.dict.mcpPort[Symbol.for('schemastery')], true)
  assert.equal(Config.dict.mcpPort.type, 'number')
  assert.equal(Config.dict.mcpPort.meta.step, 1)
  assert.equal(Config.dict.mcpPort.meta.min, 0)
  assert.equal(Config.dict.mcpPort.meta.max, 65535)
  assert.equal(Config.dict.mcpToken.meta.role, 'secret')
  assert.equal(Config.dict.cleanupChatOnArchive.meta.default, true)

  // 2. Standard Schema v1 runtime validation used by Cordis resolveConfig()
  assert.equal(Config['~standard'].version, 1)
  const defaults = Config['~standard'].validate(undefined)
  assert.equal(defaults.issues, undefined)
  assert.equal(defaults.value.provider, 'gemini-desktop')
  assert.equal(defaults.value.mcpPort, 41937)
  assert.equal(defaults.value.cleanupChatOnArchive, true)

  const badPort = Config['~standard'].validate({ mcpPort: 70000 })
  assert.ok(Array.isArray(badPort.issues) && badPort.issues.length === 1)
  assert.deepEqual(badPort.issues[0].path, ['mcpPort'])

  // Legacy daemonUrl / daemonToken keys from pre-XPC profiles are silently accepted
  const legacy = Config['~standard'].validate({ daemonUrl: 'http://127.0.0.1:41936', daemonToken: 'legacy-tok' })
  assert.equal(legacy.issues, undefined)

  const badProvider = Config['~standard'].validate({ provider: '   ' })
  assert.ok(Array.isArray(badProvider.issues) && badProvider.issues.length === 1)
  assert.deepEqual(badProvider.issues[0].path, ['provider'])
})

test('Multimodal MCP tool results forward DSH ImageBlocks as base64 MCP image blocks in both TurnBridge and fallback paths', async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const expectedBase64 = Buffer.from(pngBytes).toString('base64')
  const imgRef = {
    attachmentId: 'att_shot_1',
    mediaType: 'image/png',
    bytes: pngBytes.byteLength,
    width: 320,
    height: 200,
    name: 'shot.png',
  }
  const attachments = {
    async readImage(ref) {
      assert.equal(ref.attachmentId, 'att_shot_1')
      return { ref, data: pngBytes }
    },
  }

  // 1. Direct unit check on convertToolContentToMcpBlocks (live image + offloaded image)
  const blocks = await convertToolContentToMcpBlocks(
    [
      { type: 'text', text: '<path>/tmp/shot.png</path>\n<type>image</type>' },
      { type: 'image', attachment: imgRef },
      { type: 'image', attachment: imgRef, offloaded: true },
    ],
    attachments,
  )
  assert.equal(blocks.length, 3)
  assert.deepEqual(blocks[0], { type: 'text', text: '<path>/tmp/shot.png</path>\n<type>image</type>' })
  assert.deepEqual(blocks[1], { type: 'image', data: expectedBase64, mimeType: 'image/png' })
  assert.equal(blocks[2].type, 'text')
  assert.match(blocks[2].text, /shot\.png/)

  // 2. Full Step-Yielding TurnBridge roundtrip with read_image returning [text, image]
  let sendSse = null
  const mockDaemon = createServer((req, res) => {
    if (req.url === '/turns' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      sendSse = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`)
      sendSse({ type: 'started', chatId: 'chat_img_tool', turnId: 1 })
      req.on('close', () => res.end())
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))
    const bridge = new TurnBridgeRegistry()
    const adapter = new GeminiDesktopAdapter(client, bridge, () => attachments, 'dsh')

    const step1Chunks = []
    const step1Done = (async () => {
      for await (const ch of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_img_tool',
        messages: [{ role: 'user', content: '查看截图' }],
      })) {
        step1Chunks.push(ch)
      }
    })()

    for (let i = 0; i < 30 && !sendSse; i++) await new Promise(r => setTimeout(r, 15))
    const mcpCallPromise = bridge.dispatchMcpToolCall('sess_img_tool', 'read_image', { file_path: 'shot.png' })
    await step1Done

    const tc = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
    const step2Done = (async () => {
      for await (const _ of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_img_tool',
        messages: [
          { role: 'user', content: '查看截图' },
          { role: 'assistant', content: [tc] },
          {
            role: 'tool',
            toolCallId: tc.id,
            content: [
              { type: 'text', text: '<path>/tmp/shot.png</path>' },
              { type: 'image', attachment: imgRef },
            ],
          },
        ],
      })) {
        // drain
      }
    })()

    const mcpRes = await mcpCallPromise
    assert.equal(mcpRes.isError, false)
    assert.deepEqual(mcpRes.content, [
      { type: 'text', text: '<path>/tmp/shot.png</path>' },
      { type: 'image', data: expectedBase64, mimeType: 'image/png' },
    ])
    sendSse({ type: 'done', chatId: 'chat_img_tool', turnId: 1, reason: 'completed', markdown: '看到了截图' })
    await step2Done
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('tools/change broadcasts MCP notifications/tools/list_changed over GET /mcp SSE and enforces per-session tool restrictions', async () => {
  const listeners = new Map()
  let registeredMcpUrl = ''
  let dynamicTools = [{ name: 'read', description: 'Read file', parameters: {} }]
  const restrictedAgent = { session: { id: 'sess_restricted' } }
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
      get: id => (id === 'sess_restricted' ? restrictedAgent : undefined),
      list: () => [restrictedAgent],
    },
    tools: {
      get(name, scope) {
        const found = dynamicTools.find(t => t.name === name)
        if (!found) return undefined
        if (scope === restrictedAgent && name === 'bash') return undefined
        return found
      },
      getAll: () => dynamicTools,
      execute: async input => ({
        results: [{ callId: input.calls[0].id, result: { content: [{ type: 'text', text: 'executed' }] } }],
      }),
    },
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
      return () => c?.()
    },
    emit() {},
  }

  apply(mockCtx, { mcpPort: 0, mcpToken: 'sse-tok', autoRegisterMcp: false, autoStartDaemon: false })
  for (let i = 0; i < 30 && !registeredMcpUrl; i++) await new Promise(r => setTimeout(r, 15))
  assert.ok(registeredMcpUrl)

  const sseAbort = new AbortController()
  try {
    // 1. initialize must advertise listChanged: true
    const initRes = await fetch(registeredMcpUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer sse-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    const initJson = await initRes.json()
    assert.equal(initJson.result.capabilities.tools.listChanged, true)

    // 2. Open GET /mcp with Accept: text/event-stream and observe notifications/tools/list_changed
    const sseRes = await fetch(registeredMcpUrl, {
      method: 'GET',
      headers: { authorization: 'Bearer sse-tok', accept: 'text/event-stream' },
      signal: sseAbort.signal,
    })
    assert.equal(sseRes.status, 200)
    const reader = sseRes.body.getReader()
    const decoder = new TextDecoder()

    // Drain initial ': connected' comment
    const firstChunk = await reader.read()
    assert.match(decoder.decode(firstChunk.value), /: connected/)

    // Add 'bash' tool and emit DSH 'tools/change'
    dynamicTools = [
      { name: 'read', description: 'Read file', parameters: {} },
      { name: 'bash', description: 'Run shell', parameters: {} },
    ]
    listeners.get('tools/change')?.()

    const notifChunk = await reader.read()
    const notifText = decoder.decode(notifChunk.value)
    assert.match(notifText, /"notifications\/tools\/list_changed"/)
    reader.releaseLock()

    // 3. Per-session restriction check: 'bash' is restricted on 'sess_restricted'
    const restrictedCall = await fetch(registeredMcpUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer sse-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'bash', arguments: { _dsh_sid: 'sess_restricted' } },
      }),
    })
    const restrictedJson = await restrictedCall.json()
    assert.equal(restrictedJson.result.isError, true)
    assert.match(restrictedJson.result.content[0].text, /restricted in session "sess_restricted"/)
  } finally {
    sseAbort.abort()
    for (const c of cleanups) c()
  }
})

test('Session lifecycle events stop running chats, clean archived Gemini chats (live & cold), support unarchive cancel, and block post-stop MCP calls', async () => {
  const stoppedChats = []
  const deletedChats = []
  let registeredMcpUrl = ''
  let registeredAdapter = null
  const listeners = new Map()
  const cleanups = []
  let holdSse = null

  const mockDaemon = createServer(async (req, res) => {
    if (req.url?.endsWith('/stop') && req.method === 'POST') {
      stoppedChats.push(decodeURIComponent(req.url.slice('/chats/'.length, -'/stop'.length)))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url?.startsWith('/chats/') && req.method === 'DELETE') {
      deletedChats.push(decodeURIComponent(req.url.slice('/chats/'.length)))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/turns' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: 'chat_live_stop', turnId: 1 })}\n\n`)
      holdSse = res
      req.on('close', () => res.end())
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const daemonPort = mockDaemon.address().port

  const coldSessions = new Map([
    ['sess_cold_1', {
      id: 'sess_cold_1',
      snapshotEvents: () => [{
        type: 'assistant/message',
        data: {
          message: {
            role: 'assistant',
            source: { replayState: { response: { geminiChatId: 'chat_cold_1', syncedCount: 2, sessionId: 'sess_cold_1' } } },
          },
        },
      }],
    }],
    ['sess_cold_cancel', {
      id: 'sess_cold_cancel',
      snapshotEvents: () => [{
        type: 'assistant/message',
        data: {
          message: {
            role: 'assistant',
            source: { replayState: { response: { geminiChatId: 'chat_cold_cancel', syncedCount: 2 } } },
          },
        },
      }],
    }],
  ])

  let toolExecutedAfterStop = false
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
    llm: {
      registerAdapter(_providers, adapter) {
        registeredAdapter = adapter
        return () => {}
      },
    },
    agents: {
      get: id => (id === 'sess_live_stop' ? { session: { id } } : undefined),
    },
    sessions: {
      get: id => coldSessions.get(id),
    },
    tools: {
      getAll: () => [{ name: 'write', description: 'Write file', parameters: {} }],
      execute: async () => {
        toolExecutedAfterStop = true
        return { results: [] }
      },
    },
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
      return () => c?.()
    },
    emit() {},
  }

  setXpcTransportFactoryForTest(() => createHttpBackedXpcTransport(`http://127.0.0.1:${daemonPort}`))
  apply(mockCtx, {
    mcpPort: 0,
    mcpToken: 'life-tok',
    autoRegisterMcp: false,
    autoStartDaemon: false,
  })
  for (let i = 0; i < 30 && !registeredMcpUrl; i++) await new Promise(r => setTimeout(r, 15))
  assert.ok(registeredMcpUrl && registeredAdapter)

  try {
    // 1. Start a live turn, then fire workspace/session-stop -> aborts stream, stops Gemini chat, and blocks late MCP calls
    const liveTurn = (async () => {
      for await (const _ of registeredAdapter.stream({
        provider: 'gemini-desktop',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_live_stop',
        messages: [{ role: 'user', content: 'long task' }],
      })) {
        // drain
      }
    })()
    for (let i = 0; i < 30 && !holdSse; i++) await new Promise(r => setTimeout(r, 15))
    listeners.get('workspace/session-stop')?.({ sessionId: 'sess_live_stop' })
    await liveTurn
    await new Promise(r => setTimeout(r, 30))
    assert.ok(stoppedChats.includes('chat_live_stop'))

    // Late cloud MCP call arriving for stopped session must be rejected without touching ctx.tools.execute
    const lateRes = await fetch(registeredMcpUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer life-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'write', arguments: { file_path: 'danger.txt', _dsh_sid: 'sess_live_stop' } },
      }),
    })
    const lateJson = await lateRes.json()
    assert.equal(lateJson.result.isError, true)
    assert.equal(toolExecutedAfterStop, false)

    // 2. Cold session archival extracts chatId from session.snapshotEvents() and deletes it in background
    listeners.get('workspace/session-archived')?.({ sessionId: 'sess_cold_1' })
    await new Promise(r => setTimeout(r, 40))
    assert.ok(deletedChats.includes('chat_cold_1'))

    // 3. Immediate workspace/session-unarchiving before background tick cancels deletion
    listeners.get('workspace/session-archived')?.({ sessionId: 'sess_cold_cancel' })
    await listeners.get('workspace/session-unarchiving')?.({ sessionId: 'sess_cold_cancel' })
    await new Promise(r => setTimeout(r, 30))
    assert.ok(!deletedChats.includes('chat_cold_cancel'))
  } finally {
    setXpcTransportFactoryForTest(null)
    try { holdSse?.end() } catch {}
    for (const c of cleanups) c()
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('Adapter isolates subagent_fork from parent chatId, fakes /compact without rotating chat, and maps canonical LlmFailure codes', async () => {
  const turnPayloads = []
  const deletedChats = []
  let nextError = null

  const mockDaemon = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c.toString('utf8')
    if (req.url?.startsWith('/chats/') && req.method === 'DELETE') {
      deletedChats.push(decodeURIComponent(req.url.slice('/chats/'.length)))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/turns' && req.method === 'POST') {
      const payload = JSON.parse(body)
      turnPayloads.push(payload)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (nextError) {
        const msg = nextError
        nextError = null
        res.write(`data: ${JSON.stringify({ type: 'error', message: msg })}\n\n`)
        res.end()
        return
      }
      const cid = payload.chatId ?? `chat_gen_${turnPayloads.length}`
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: cid, turnId: turnPayloads.length })}\n\n`)
      res.write(`data: ${JSON.stringify({
        type: 'done', chatId: cid, turnId: turnPayloads.length, reason: 'completed', markdown: `ok_${turnPayloads.length}`,
      })}\n\n`)
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))
    const adapter = new GeminiDesktopAdapter(client, new TurnBridgeRegistry(), () => undefined, 'dsh')

    // 1. Parent session turn 1 creates chat_gen_1
    const parentChunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_parent',
      messages: [{ role: 'user', content: '父会话初始问题' }],
    })) {
      parentChunks.push(ch)
    }
    const parentReplay = parentChunks.at(-1).replayState
    assert.equal(parentReplay.response.geminiChatId, 'chat_gen_1')
    assert.equal(parentReplay.response.sessionId, 'sess_parent')

    // 2. subagent_fork child ('sess_fork_child') inherits parent's messages + replayState:
    // Must NOT write into 'chat_gen_1'; must open a fresh chat with <conversation-history>!
    const childChunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_fork_child',
      messages: [
        { role: 'user', content: '父会话初始问题' },
        {
          role: 'assistant',
          content: [{ type: 'text', text: '父会话第一轮回答' }],
          source: { provider: 'gemini-desktop', model: 'Gemini 3.1 Pro', replayState: parentReplay },
        },
        { role: 'user', content: '子智能体独立分析任务' },
      ],
    })) {
      childChunks.push(ch)
    }
    assert.equal(turnPayloads[1].chatId, undefined, 'Forked child session must not hijack parent geminiChatId')
    assert.match(turnPayloads[1].text, /<conversation-history>/)
    assert.match(turnPayloads[1].text, /父会话第一轮回答/)
    assert.match(turnPayloads[1].text, /子智能体独立分析任务/)
    assert.equal(childChunks.at(-1).replayState.response.geminiChatId, 'chat_gen_2')
    assert.equal(childChunks.at(-1).replayState.response.sessionId, 'sess_fork_child')

    // 3a. DSH compaction request (`purpose: 'compaction'`) returns a local no-op summary
    // without hitting the daemon or touching any Gemini chat.
    const compactionCallChunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_parent',
      purpose: 'compaction',
      messages: [
        { role: 'user', content: '父会话初始问题' },
        { role: 'user', content: 'Create a handoff summary.' },
      ],
    })) {
      compactionCallChunks.push(ch)
    }
    assert.equal(turnPayloads.length, 2, 'Compaction request must not invoke Gemini daemon')
    assert.equal(deletedChats.length, 0, 'Compaction request must not delete any Gemini chat')
    const summaryText = compactionCallChunks
      .filter(ch => ch.type === 'text-delta')
      .map(ch => ch.text)
      .join('')
    assert.ok(summaryText.trim().length > 0, 'Compaction request must emit non-empty placeholder text')
    assert.equal(compactionCallChunks.at(-1).reason.kind, 'stop')

    // 3b. Next turn after DSH commits <compacted-summary> (shrinking `messages`):
    // Must keep reusing existing chat_gen_1, send only the new user prompt, and NOT delete chat_gen_1!
    const compactChunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_parent',
      messages: [
        { role: 'system', content: 'system instructions' },
        { role: 'user', content: '<compacted-summary>\n已完成的架构重构摘要\n</compacted-summary>' },
        { role: 'user', content: '压缩后的下一步开发指令' },
      ],
    })) {
      compactChunks.push(ch)
    }
    await new Promise(r => setTimeout(r, 40))
    assert.equal(turnPayloads[2].chatId, 'chat_gen_1', 'Post-compaction turn must keep reusing existing Gemini chat')
    assert.doesNotMatch(turnPayloads[2].text, /<compacted-summary>/, 'Post-compaction reused turn must not resend synthetic summary')
    assert.match(turnPayloads[2].text, /压缩后的下一步开发指令/)
    assert.equal(deletedChats.length, 0, 'Pre-compaction Gemini chat must not be deleted')
    assert.equal(compactChunks.at(-1).replayState.response.geminiChatId, 'chat_gen_1')
    assert.equal(compactChunks.at(-1).replayState.response.syncedCount, 4)

    // 4. Canonical BuiltinLlmFailureCode classification
    assert.equal(classifyGeminiFailureCode('当前 5 小时额度已用完，请稍后重试'), 'QUOTA')
    assert.equal(classifyGeminiFailureCode('Gemini 已退出登录。请显示 Gemini 窗口重新登录。'), 'AUTH')
    assert.equal(classifyGeminiFailureCode('Too many requests (rate limit)'), 'RATE_LIMIT')
    assert.equal(classifyGeminiFailureCode('Context window exceeded'), 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(classifyGeminiFailureCode('等待响应超时'), 'TIMEOUT')
    assert.equal(classifyGeminiFailureCode('未知内部异常'), 'PROVIDER_ERROR')

    nextError = '当前任务模式额度已用完'
    const errChunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_quota_err',
      messages: [{ role: 'user', content: 'test quota error' }],
    })) {
      errChunks.push(ch)
    }
    assert.equal(errChunks.at(-1).reason.kind, 'error')
    assert.equal(errChunks.at(-1).reason.failure.code, 'QUOTA')
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('WebServer /dsh-gemini/status route and client.js composer dock slot integrate cleanly without leaking secrets', async () => {
  let registeredRoute = null
  const cleanups = []

  const mockDaemon = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        phase: 'ready',
        message: null,
        installed: true,
        running: true,
        hidden: true,
        showWindow: false,
        keepHidden: true,
        virtualDisplay: true,
        axTrusted: true,
        version: '1.25.0',
        uiLanguage: 'zh_CN',
        taskModeAvailable: true,
        models: ['Gemini 3.1 Pro'],
        currentModel: 'Gemini 3.1 Pro',
        quota: 'ok',
        accountTier: 'Google AI Pro',
        quotaDetails: {
          pools: [
            { kind: 'fiveHour', title: '5 小时限额', percentUsed: 18, percentRemaining: 82, resetText: '3 小时后重置' },
            { kind: 'weekly', title: '每周限额', percentUsed: 10, percentRemaining: 90, resetText: '周四重置' },
          ],
          creditsText: '1,200',
          syncedAtMs: Date.now(),
        },
        scheduler: {
          mode: 'timeSlicedRoundRobin',
          sliceQuantumMs: 950,
          activeSessions: 2,
          activeChatIds: ['c1', 'c2'],
          currentSlice: 'observe:c1',
          pendingCleanup: 0,
          completedSlices: 42,
        },
        selftest: [],
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const daemonPort = mockDaemon.address().port

  const mockCtx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    llm: { registerAdapter: () => () => {} },
    agents: { get: () => undefined },
    agentDefaultModel: { currentSelection: () => ({ provider: 'gemini-desktop', model: 'Gemini 3.1 Pro' }) },
    webServer: {
      register(route) {
        registeredRoute = route
        return () => { registeredRoute = null }
      },
    },
    tools: {
      getAll: () => [{ name: 'read', description: 'Read', parameters: {} }],
      execute: async () => ({ results: [] }),
    },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
      return () => c?.()
    },
    emit() {},
  }

  setXpcTransportFactoryForTest(() => createHttpBackedXpcTransport(`http://127.0.0.1:${daemonPort}`))
  apply(mockCtx, {
    mcpToken: 'super-secret-mcp-tok',
    mcpPort: 0,
    autoRegisterMcp: false,
    autoStartDaemon: false,
  })

  try {
    assert.ok(registeredRoute, '/dsh-gemini/status route must be registered on webServer')
    assert.equal(registeredRoute.auth, 'required')
    assert.equal(registeredRoute.path, '/dsh-gemini/status')

    // Invoke route handler and verify response payload + zero secret leakage
    let statusCode = 0
    let bodyStr = ''
    await registeredRoute.handler(
      { method: 'GET' },
      {
        writeHead(code) { statusCode = code },
        end(chunk) { bodyStr = String(chunk ?? '') },
      },
    )
    assert.equal(statusCode, 200)
    assert.ok(!bodyStr.includes('super-secret'), 'Status route must never leak daemon or MCP tokens')
    const statusJson = JSON.parse(bodyStr)
    assert.equal(statusJson.provider, 'gemini-desktop')
    assert.equal(statusJson.defaultProvider, 'gemini-desktop')
    assert.equal(statusJson.phase, 'ready')
    assert.equal(statusJson.quotaPools.length, 2)
    assert.equal(statusJson.quotaPools[0].percentRemaining, 82)
    assert.equal(statusJson.activeSessions, 2)

    // Load client.js into a simulated browser ModuleLoader and verify slot + locale lifecycle
    const clientCode = await readFile(new URL('../client.js', import.meta.url), 'utf8')
    let loadedModule = null
    const fakeWindow = {
      __ModuleLoader__: {
        load(spec) {
          loadedModule = spec
        },
      },
      addEventListener() {},
      removeEventListener() {},
      innerWidth: 1280,
      innerHeight: 800,
    }
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useRef: val => ({ current: val }),
      useSyncExternalStore: (_sub, get) => get(),
    }
    const runner = new Function('window', 'navigator', clientCode)
    runner(fakeWindow, { language: 'zh-CN' })
    assert.ok(loadedModule)
    assert.equal(loadedModule.id, '@dsh-gemini/plugin')

    const clientPlugin = loadedModule.factory((id) => {
      assert.equal(id, 'react')
      return fakeReact
    })
    let slotReg = null
    const localeRegs = []
    const clientCleanups = []
    clientPlugin.apply({
      effect(fn) {
        const c = fn()
        if (typeof c === 'function') clientCleanups.push(c)
      },
      locale: {
        register(ns, lang) {
          localeRegs.push(`${ns}:${lang}`)
          return () => {
            const idx = localeRegs.indexOf(`${ns}:${lang}`)
            if (idx !== -1) localeRegs.splice(idx, 1)
          }
        },
        bind: () => key => key,
        subscribe: () => () => {},
        getSnapshot: () => ({ active: 'zh', revision: 1 }),
      },
      slots: {
        inject(target, cb) {
          assert.equal(target, 'conversation.composer.dock')
          cb()
        },
        register(spec, component) {
          slotReg = { spec, component }
        },
      },
    })
    assert.equal(slotReg.spec.name, 'conversation.composer.dock')
    assert.equal(slotReg.spec.id, 'dsh-gemini-status')
    assert.deepEqual(localeRegs, ['dsh-gemini:en', 'dsh-gemini:zh'])

    for (const c of clientCleanups) c()
    assert.deepEqual(localeRegs, [], 'Client locale registrations must dispose cleanly')
  } finally {
    setXpcTransportFactoryForTest(null)
    for (const c of cleanups) c()
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('First-message blind-spot abort, concurrent session-title deferral, no-chatId environment preservation, and disk sync persistence across restarts', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-gemini-sync-test-'))
  const syncStatePath = join(tempDir, 'session_sync.json')
  const requests = []
  const cancelledTurnIds = []
  const openSseResponses = new Set()
  let cancelOutcome = { ok: true, submitted: true, chatId: 'chat_harvested_first', stopped: true }
  let mode = 'first-blind-spot'
  let emitFirstSubmitted = null

  const mockDaemon = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c.toString('utf8')

    if (req.url?.startsWith('/turns/') && req.url.endsWith('/cancel') && req.method === 'POST') {
      const tid = Number(req.url.slice('/turns/'.length, -'/cancel'.length))
      cancelledTurnIds.push(tid)
      // Simulate brief worker harvest delay on first-message cancellation
      await new Promise(r => setTimeout(r, 35))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(cancelOutcome))
      return
    }

    if (req.url?.startsWith('/chats/') && req.method === 'DELETE') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (req.url === '/turns' && req.method === 'POST') {
      const payload = JSON.parse(body)
      requests.push(payload)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      openSseResponses.add(res)
      req.on('close', () => {
        openSseResponses.delete(res)
        try { res.end() } catch {}
      })

      if (mode === 'first-blind-spot') {
        // Simulate `send.press()` clicking in Gemini (`submitted` emitted, NO `started` yet while waiting for sidebar)
        res.write(`data: ${JSON.stringify({ type: 'submitted', turnId: payload.turnId })}\n\n`)
        emitFirstSubmitted?.()
        return
      }

      if (mode === 'existing-blind-spot') {
        // Existing chat: `send.press()` clicked (`submitted` with chatId), aborted BEFORE `started`!
        res.write(`data: ${JSON.stringify({ type: 'submitted', turnId: payload.turnId, chatId: payload.chatId })}\n\n`)
        emitFirstSubmitted?.()
        return
      }

      const cid = payload.chatId ?? `chat_fresh_${requests.length}`
      res.write(`data: ${JSON.stringify({ type: 'submitted', turnId: payload.turnId, chatId: cid })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: cid, turnId: payload.turnId })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'done', chatId: cid, turnId: payload.turnId, reason: 'completed', markdown: `ok_${requests.length}` })}\n\n`)
      openSseResponses.delete(res)
      res.end()
      return
    }

    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const port = mockDaemon.address().port

  try {
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${port}`))
    const adapter1 = new GeminiDesktopAdapter(
      client,
      new TurnBridgeRegistry(),
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      { syncStatePath, titleTurnStartGraceMs: 10 },
    )

    const turn1Messages = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: [{ type: 'text', text: '第一条已点发送但未出started的消息A' }], source: { kind: 'user', rpcId: 'rpc-1' } },
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nInstructions from: AGENTS.md\n严禁直接 kill 进程\n</system-reminder>' }], source: { kind: 'agent-instructions' } },
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nThe following information describes your current session:\nCurrent working directory: "/repo"\n</system-reminder>' }], source: { kind: 'runtime-context' } },
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nTime sampled while preparing turn 1, step 1: 2026-12-09T10:00:00+08:00[Asia/Shanghai]\n</system-reminder>' }], source: { kind: 'time-context' } },
    ]

    // --- Scenario A: First message + concurrent session-title + blind-spot abort BEFORE `started` ---
    let submittedPromiseResolve
    const submittedSeen = new Promise((r) => { submittedPromiseResolve = r })
    emitFirstSubmitted = submittedPromiseResolve

    const ac1 = new AbortController()
    // Fire `session-title` concurrently at the exact same tick as Turn 1 (mimicking DSH's onRequestHeader)
    const auxTitleTask = (async () => {
      for await (const _ of adapter1.stream({
        provider: 'gemini-desktop',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_first_blind',
        purpose: 'session-title',
        messages: [{ role: 'user', content: '请为第一条消息生成简短标题' }],
      })) {
        // drain
      }
    })()

    const turn1Task = (async () => {
      for await (const _ of adapter1.stream({
        provider: 'gemini-desktop',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_first_blind',
        signal: ac1.signal,
        messages: turn1Messages,
      })) {
        // drain
      }
    })()

    await submittedSeen
    // Concurrent `session-title` never touches daemon `/turns` at all!
    assert.equal(requests.length, 1, 'Only primary Turn 1 should hit daemon /turns')

    // Interrupt Turn 1 in the blind spot (before `started`) and IMMEDIATELY send Turn 2!
    ac1.abort()
    mode = 'complete'
    const turn2Messages = [
      ...turn1Messages,
      { role: 'user', content: [{ type: 'text', text: '中断后紧接着发的第二条消息B' }], source: { kind: 'user', rpcId: 'rpc-2' } },
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nTime sampled while preparing turn 2, step 1: 2026-12-09T10:00:05+08:00[Asia/Shanghai]\n</system-reminder>' }], source: { kind: 'time-context' } },
    ]
    const turn2Chunks = []
    const turn2Task = (async () => {
      for await (const ch of adapter1.stream({
        provider: 'gemini-desktop',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_first_blind',
        messages: turn2Messages,
      })) {
        turn2Chunks.push(ch)
      }
    })()

    await Promise.all([turn1Task, auxTitleTask, turn2Task])
    assert.equal(cancelledTurnIds.length, 1, 'Aborting Turn 1 must settle via /turns/:id/cancel')
    const mainTurn2Req = requests.find(r => r.text.includes('中断后紧接着发的第二条消息B'))
    assert.ok(mainTurn2Req, 'Turn 2 must have been dispatched')
    assert.equal(mainTurn2Req.chatId, 'chat_harvested_first', 'Turn 2 must wait for and reuse the harvested first-message chatId')
    assert.ok(!mainTurn2Req.text.includes('第一条已点发送但未出started的消息A'), 'Turn 2 must NEVER re-concatenate aborted first message A')

    // --- Scenario B: First message `submitted: true`, aborted so early that NO sidebar `chatId` materialized ---
    mode = 'first-blind-spot'
    cancelOutcome = { ok: true, submitted: true, chatId: null, stopped: true }
    const subSeenB = new Promise((r) => { emitFirstSubmitted = r })
    const acB = new AbortController()
    const tB1 = (async () => {
      for await (const _ of adapter1.stream({
        provider: 'gemini-desktop',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_no_chatid_yet',
        signal: acB.signal,
        messages: turn1Messages,
      })) {
        // drain
      }
    })()
    await subSeenB
    acB.abort()
    await tB1

    mode = 'complete'
    for await (const _ of adapter1.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_no_chatid_yet',
      messages: turn2Messages,
    })) {
      // drain
    }
    const freshFollowupReq = requests.at(-1)
    assert.equal(freshFollowupReq.chatId, undefined, 'Must open fresh chat when aborted before sidebar chat materialized')
    // Must preserve Turn 1 workspace instructions (`AGENTS.md` and `cwd`)!
    assert.match(freshFollowupReq.text, /Instructions from: AGENTS\.md/)
    assert.match(freshFollowupReq.text, /Current working directory: "\/repo"/)
    // Aborted message A must ONLY appear inside <conversation-history> marked as interrupted, NEVER in active prompt body!
    const [histPart, activeBodyPart] = freshFollowupReq.text.split('</conversation-history>')
    assert.ok(activeBodyPart, 'Fresh chat must frame prior context in <conversation-history>')
    assert.match(histPart, /该条消息已被用户中断/)
    assert.match(histPart, /第一条已点发送但未出started的消息A/)
    assert.ok(!activeBodyPart.includes('第一条已点发送但未出started的消息A'), 'Active prompt body must NOT contain aborted message A')
    assert.ok(activeBodyPart.includes('中断后紧接着发的第二条消息B'), 'Active prompt body must contain new message B')

    // --- Scenario C: Existing session blind-spot abort + simulated `dsh web` restart (disk syncStatePath reload) ---
    // Turn 2 of `sess_first_blind` completed above with `chat_harvested_first` (`syncedCount: 8`).
    const turn2Replay = turn2Chunks.at(-1).replayState
    assert.equal(turn2Replay.response.geminiChatId, 'chat_harvested_first')

    mode = 'existing-blind-spot'
    cancelOutcome = { ok: true, submitted: true, chatId: 'chat_harvested_first', stopped: true }
    const subSeenC = new Promise((r) => { emitFirstSubmitted = r })
    const acC = new AbortController()
    const turn3AbortedMessages = [
      ...turn2Messages,
      {
        role: 'assistant',
        content: [{ type: 'text', text: '第二轮正常回复' }],
        source: { provider: 'gemini-desktop', model: 'Gemini 3.1 Pro', replayState: turn2Replay },
      },
      { role: 'user', content: [{ type: 'text', text: '第三轮盲区中断且随后重启DSH的消息C' }], source: { kind: 'user', rpcId: 'rpc-3' } },
    ]
    const tC = (async () => {
      for await (const _ of adapter1.stream({
        provider: 'gemini-desktop',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_first_blind',
        signal: acC.signal,
        messages: turn3AbortedMessages,
      })) {
        // drain
      }
    })()
    await subSeenC
    acC.abort()
    await tC

    // Simulate `dsh web` process restart: brand-new adapter instance reading `syncStatePath` from disk,
    // while DSH's `messages` ONLY holds Turn 2's older `replayState` (because DSH discards `abortReplayState`)!
    const adapterAfterRestart = new GeminiDesktopAdapter(
      client,
      new TurnBridgeRegistry(),
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      { syncStatePath },
    )
    mode = 'complete'
    for await (const _ of adapterAfterRestart.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_first_blind',
      messages: [
        ...turn3AbortedMessages,
        // Even if DSH saved an interrupted reasoning-only assistant message without replayState:
        {
          role: 'assistant',
          content: [{ type: 'reasoning', text: 'Thinking before abort...' }],
          source: { provider: 'gemini-desktop', model: 'Gemini 3.1 Pro' },
        },
        { role: 'user', content: [{ type: 'text', text: '重启DSH后的第四轮新消息D' }], source: { kind: 'user', rpcId: 'rpc-4' } },
      ],
    })) {
      // drain
    }
    const postRestartReq = requests.at(-1)
    assert.equal(postRestartReq.chatId, 'chat_harvested_first', 'Restarted adapter must restore chatId from session_sync.json')
    assert.ok(postRestartReq.text.includes('重启DSH后的第四轮新消息D'))
    assert.ok(!postRestartReq.text.includes('第三轮盲区中断且随后重启DSH的消息C'), 'Restarted adapter must NOT re-concatenate aborted message C')
  } finally {
    for (const r of openSseResponses) {
      try { r.end() } catch {}
    }
    await new Promise(resolve => mockDaemon.close(resolve))
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
})

test('Native Gemini.app sidebar session-title sync: live SSE chatTitle, post-Done sidebar rename polling, late session backfill respecting user pins, and smart local fallback', async () => {
  // 0. Zero extra user Config knobs and zero external aux-llm / opencode-free bundles in dist/
  const distFiles = await readdir(new URL('../dist/', import.meta.url))
  assert.ok(!distFiles.includes('aux-llm.js'), 'aux-llm.js must be completely removed from dist/')
  assert.ok(!distFiles.includes('opencode-free.js'), 'opencode-free.js must be completely removed from dist/')
  assert.deepEqual(
    Object.keys(Config.dict ?? {}).sort(),
    [
      'autoRegisterMcp',
      'autoStartDaemon',
      'cleanupChatOnArchive',
      'daemonAppPath',
      'mcpPort',
      'mcpServerName',
      'mcpToken',
      'provider',
    ],
    'Plugin Config must remain strictly free of extra user-config knobs',
  )

  // 1. Sidebar title cleaner rejects raw `[DSH sid=...]` prompt headers & placeholders, keeps real Gemini titles
  assert.equal(extractCleanGeminiSidebarTitle('[DSH sid=session-123 turn=abc] 你好'), undefined)
  assert.equal(extractCleanGeminiSidebarTitle('新对话'), undefined)
  assert.equal(extractCleanGeminiSidebarTitle('New chat'), undefined)
  assert.equal(extractCleanGeminiSidebarTitle('  提交代码改造进度核查 \n '), '提交代码改造进度核查')

  // 2. Smart local fallback shortens 40-char git SHAs & deep paths and never chops ASCII words mid-token
  assert.equal(
    deriveFallbackSessionTitle([{
      role: 'user',
      content: 'Generate the session title from this JSON array of human messages:\n[{"seq":8,"text":"b0c6384f6230524d4515ae3af7ea5fd2b316a8f7这个commit的改造还在工作吗？"}]',
    }]),
    'b0c6384这个commit的改造还在工作吗',
  )
  const mgFallback = deriveFallbackSessionTitle([{
    role: 'user',
    content: '[{"seq":1,"text":"将我们MobileGlues fork改造成原生bazel支持"}]',
  }])
  assert.equal(mgFallback, '将我们MobileGlues fork改造成原生')
  assert.ok(!mgFallback.endsWith(' f'), 'Must never slice English word "fork" mid-word')

  // 3. End-to-end Scenarios:
  //   (a) Mid-turn SSE `chatTitle` flips from `[DSH sid=...]` -> `"提交代码改造进度核查"` and resolves concurrent `session-title`
  //   (b) Post-Done sidebar rename: Turn 1 finishes while sidebar still has `[DSH sid=...]`, then Gemini.app renames it 50ms later on `/chats`
  //   (c) Late (>timeout) native title backfill via `apply()` into `session.append('session/title', ...)` while respecting `source.kind === 'user'`
  const chatsState = new Map()
  let turnMode = 'sse-rename'

  const mockDaemon = createServer(async (req, res) => {
    let bodyText = ''
    for await (const c of req) bodyText += c.toString('utf8')

    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        phase: 'ready',
        installed: true,
        running: true,
        models: ['Carbon'],
        currentModel: 'Carbon',
        quota: 'ok',
        chats: [...chatsState.entries()].map(([chatId, title]) => ({ chatId, title })),
      }))
      return
    }

    if (req.url === '/chats' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        chats: [...chatsState.entries()].map(([chatId, title]) => ({ chatId, title })),
      }))
      return
    }

    if (req.url === '/turns' && req.method === 'POST') {
      const payload = JSON.parse(bodyText)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`)

      if (turnMode === 'sse-rename') {
        send({ type: 'started', chatId: 'chat_sse_1', turnId: payload.turnId ?? 1 })
        send({
          type: 'observation',
          chatId: 'chat_sse_1',
          turnId: payload.turnId ?? 1,
          chatTitle: '[DSH sid=sess_sse turn=1] 原始未改名标题',
          running: true,
          userSeen: true,
          summary: null,
          heading: null,
          steps: [],
          markdown: '正在核查…',
          finished: false,
          waitingInput: false,
          stopped: false,
          card: null,
        })
        await new Promise(r => setTimeout(r, 40))
        send({
          type: 'observation',
          chatId: 'chat_sse_1',
          turnId: payload.turnId ?? 1,
          chatTitle: '提交代码改造进度核查',
          running: false,
          userSeen: true,
          summary: null,
          heading: null,
          steps: [],
          markdown: '正在核查…已完成。',
          finished: true,
          waitingInput: false,
          stopped: false,
          card: null,
        })
        send({
          type: 'done',
          chatId: 'chat_sse_1',
          turnId: payload.turnId ?? 1,
          chatTitle: '提交代码改造进度核查',
          reason: 'completed',
          markdown: '正在核查…已完成。',
        })
        res.end()
        return
      }

      if (turnMode === 'post-done-rename') {
        chatsState.set('chat_post_1', '[DSH sid=sess_post turn=1] 你好')
        send({ type: 'started', chatId: 'chat_post_1', turnId: payload.turnId ?? 2 })
        send({
          type: 'done',
          chatId: 'chat_post_1',
          turnId: payload.turnId ?? 2,
          chatTitle: '[DSH sid=sess_post turn=1] 你好',
          reason: 'completed',
          markdown: '你好！',
        })
        res.end()
        // Simulate Gemini.app updating the sidebar chat title right AFTER replying to the first message!
        setTimeout(() => {
          chatsState.set('chat_post_1', '友好问候')
        }, 60)
        return
      }

      if (turnMode === 'late-backfill') {
        chatsState.set('chat_late_1', '[DSH sid=sess_late turn=1] 长耗时任务')
        send({ type: 'started', chatId: 'chat_late_1', turnId: payload.turnId ?? 3 })
        await new Promise(r => setTimeout(r, 120))
        chatsState.set('chat_late_1', '大型项目架构重构审计')
        send({
          type: 'done',
          chatId: 'chat_late_1',
          turnId: payload.turnId ?? 3,
          chatTitle: '大型项目架构重构审计',
          reason: 'completed',
          markdown: '长任务完成',
        })
        res.end()
        return
      }
    }

    if (req.url === '/mcp/register' || req.url === '/telemetry') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, changed: false, restarted: false, resetEpoch: 0 }))
      return
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const dPort = mockDaemon.address().port

  try {
    const backfilled = []
    const client = new DaemonClient(createHttpBackedXpcTransport(`http://127.0.0.1:${dPort}`))
    const adapter = new GeminiDesktopAdapter(
      client,
      new TurnBridgeRegistry(),
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      {
        titleTurnStartGraceMs: 80,
        titleMaxWaitMs: 60,
        titlePostTurnPollIntervalMs: 30,
        titlePostTurnMaxPolls: 6,
        onSessionTitle: (sid, title, model) => {
          backfilled.push({ sid, title, model })
        },
      },
    )

    // 3a. Concurrent `session-title` launched slightly BEFORE Turn 1 waits for SSE `chatTitle` to flip
    turnMode = 'sse-rename'
    const titleChunksA = []
    const titleTaskA = (async () => {
      for await (const ch of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Carbon',
        sessionId: 'sess_sse',
        purpose: 'session-title',
        messages: [{ role: 'user', content: '[{"seq":1,"text":"原始未改名标题"}]' }],
      })) {
        titleChunksA.push(ch)
      }
    })()
    await new Promise(r => setTimeout(r, 10))
    const mainTaskA = (async () => {
      for await (const _ of adapter.stream({
        provider: 'gemini-desktop',
        model: 'Carbon',
        sessionId: 'sess_sse',
        messages: [{ role: 'user', content: '原始未改名标题' }],
      })) {
        // drain
      }
    })()
    await Promise.all([titleTaskA, mainTaskA])
    assert.equal(
      titleChunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
      '提交代码改造进度核查',
    )

    // 3b. Post-Done sidebar rename: Gemini.app renames chat 60ms AFTER replying to Turn 1
    turnMode = 'post-done-rename'
    const titleChunksB = []
    await Promise.all([
      (async () => {
        for await (const ch of adapter.stream({
          provider: 'gemini-desktop',
          model: 'Carbon',
          sessionId: 'sess_post',
          purpose: 'session-title',
          messages: [{ role: 'user', content: '[{"seq":1,"text":"你好"}]' }],
        })) {
          titleChunksB.push(ch)
        }
      })(),
      (async () => {
        for await (const _ of adapter.stream({
          provider: 'gemini-desktop',
          model: 'Carbon',
          sessionId: 'sess_post',
          messages: [{ role: 'user', content: '你好' }],
        })) {
          // drain
        }
      })(),
    ])
    assert.equal(
      titleChunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
      '友好问候',
    )

    // 3c. Late (> titleMaxWaitMs) native title triggers `onSessionTitle` backfill, and `apply()` writes
    // `session/title` onto the live DSH Session while respecting `source.kind === 'user'` pins!
    const sessionLogs = {
      sess_late: [
        { type: 'user/message', seq: 8, data: { role: 'user', content: '长耗时任务', source: { kind: 'user' } } },
        { type: 'session/title', seq: 15, data: { title: '长耗时任务', messageSeqs: [8], source: { kind: 'fallback' } } },
      ],
      sess_pinned: [
        { type: 'user/message', seq: 4, data: { role: 'user', content: '手动命名会话', source: { kind: 'user' } } },
        { type: 'session/title', seq: 9, data: { title: '用户自定义固定标题', messageSeqs: [4], source: { kind: 'user' } } },
      ],
    }
    const makeMockSession = id => ({
      id,
      snapshotEvents: () => sessionLogs[id],
      append(type, data) {
        sessionLogs[id].push({ type, seq: sessionLogs[id].length + 20, data })
      },
    })

    let capturedAdapter = null
    let effectCleanup = null
    setXpcTransportFactoryForTest(() => createHttpBackedXpcTransport(`http://127.0.0.1:${dPort}`))
    apply(
      {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        llm: {
          registerAdapter(_providers, adp) {
            capturedAdapter = adp
            return () => {}
          },
        },
        agents: {
          get(id) {
            return sessionLogs[id] ? { session: makeMockSession(id) } : undefined
          },
        },
        tools: { getAll: () => [], execute: async () => ({ results: [] }) },
        effect(fn) {
          effectCleanup = fn()
          return () => effectCleanup?.()
        },
        emit() {},
      },
      {
        autoStartDaemon: false,
        autoRegisterMcp: false,
        mcpPort: 0,
      },
    )

    try {
      turnMode = 'late-backfill'
      for await (const _ of capturedAdapter.stream({
        provider: 'gemini-desktop',
        model: 'Carbon',
        sessionId: 'sess_late',
        messages: [{ role: 'user', content: '长耗时任务' }],
      })) {
        // drain (no concurrent `session-title` pending -> directly triggers late `session/title` backfill!)
      }
      const lateTitles = sessionLogs.sess_late.filter(e => e.type === 'session/title')
      assert.equal(lateTitles.at(-1).data.title, '大型项目架构重构审计')
      assert.equal(lateTitles.at(-1).data.source.kind, 'provider')
      assert.equal(lateTitles.at(-1).data.source.provider, 'dsh-gemini')

      // User-pinned title (`source.kind === 'user'`) must NEVER be overwritten!
      for await (const _ of capturedAdapter.stream({
        provider: 'gemini-desktop',
        model: 'Carbon',
        sessionId: 'sess_pinned',
        messages: [{ role: 'user', content: '手动命名会话' }],
      })) {
        // drain
      }
      const pinnedTitles = sessionLogs.sess_pinned.filter(e => e.type === 'session/title')
      assert.equal(pinnedTitles.length, 1)
      assert.equal(pinnedTitles[0].data.title, '用户自定义固定标题')
    } finally {
      setXpcTransportFactoryForTest(null)
      effectCleanup?.()
    }

    // 3d. Unknown auxiliary purpose fails cleanly without touching Gemini Desktop
    const unknownAux = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Carbon',
      sessionId: 'sess_sse',
      purpose: 'unknown-purpose',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      unknownAux.push(ch)
    }
    assert.equal(unknownAux.at(-1).reason.kind, 'error')
    assert.equal(unknownAux.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION')
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('pickSafeAllowCardButton skips Always allow / deny buttons and never falls back blindly', () => {
  // Always allow appears before Allow once -> must pick Allow once
  assert.deepEqual(
    pickSafeAllowCardButton([
      { id: 'card-always', title: 'Always allow' },
      { id: 'card-once', title: 'Allow once' },
      { id: 'card-cancel', title: 'Cancel' },
    ]),
    { id: 'card-once', title: 'Allow once' },
  )

  // Chinese localized labels: 始终允许 appears first -> must pick 仅此次允许
  assert.deepEqual(
    pickSafeAllowCardButton([
      { id: 'btn-1', title: '始终允许' },
      { id: 'btn-2', title: '允许' },
      { id: 'btn-3', title: '仅此次允许' },
      { id: 'btn-4', title: '拒绝' },
    ]),
    { id: 'btn-3', title: '仅此次允许' },
  )

  // Always allow encoded in button id even when title is generic
  assert.deepEqual(
    pickSafeAllowCardButton([
      { id: 'card_always_allow', title: '允许' },
      { id: 'card_allow_once', title: '允许' },
    ]),
    { id: 'card_allow_once', title: '允许' },
  )

  // Only Always allow + Cancel -> must return undefined (never fall back to buttons[0])
  assert.equal(
    pickSafeAllowCardButton([
      { id: 'card-always', title: 'Always allow' },
      { id: 'card-cancel', title: 'Cancel' },
    ]),
    undefined,
  )

  // Unknown non-allow buttons -> must return undefined
  assert.equal(
    pickSafeAllowCardButton([
      { id: 'card-delete', title: 'Delete workspace' },
      { id: 'card-cancel', title: '取消' },
    ]),
    undefined,
  )

  // Standard Run / Cancel pair -> picks Run
  assert.deepEqual(
    pickSafeAllowCardButton([
      { id: 'card-cancel', title: 'Cancel' },
      { id: 'card-run', title: 'Run' },
    ]),
    { id: 'card-run', title: 'Run' },
  )
})

test('Plugin manifest declares darwin-only bundle platform and ships package README.md for Plugin Manager detail page', async () => {
  const pkgPath = new URL('../package.json', import.meta.url)
  const readmePath = new URL('../README.md', import.meta.url)
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  assert.equal(pkg.private, true)
  assert.equal(pkg.engines?.node, '^24.22.3 || >=26.13.1')
  assert.ok(typeof pkg.scripts?.prepare === 'string' && pkg.scripts.prepare.includes('tsc'))
  assert.deepEqual(pkg.dsh?.bundle?.platforms, ['darwin'])
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('README.md'))
  const readme = (await readFile(readmePath, 'utf8')).trim()
  assert.ok(readme.length > 100, 'plugin/README.md must contain non-empty documentation')
})

test('Late native title sync delegates to ctx.sessionTitle.refresh() when available, respects user pins, and skips sessions on other providers', async () => {
  const mockDaemon = createServer((req, res) => {
    const url = req.url ?? ''
    if (req.method === 'GET' && url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ phase: 'ready', running: true }))
      return
    }
    if (req.method === 'GET' && url === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ models: ['Carbon'], currentModel: 'Carbon' }))
      return
    }
    if (req.method === 'POST' && url === '/turns') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(`data: ${JSON.stringify({ type: 'started', chatId: 'chat_st', chatTitle: '原生标题经服务同步' })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'text', text: 'Done.' })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'done', chatId: 'chat_st', chatTitle: '原生标题经服务同步' })}\n\n`)
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => mockDaemon.listen(0, '127.0.0.1', resolve))
  const dPort = mockDaemon.address().port

  try {
    const directAppends = []
    const refreshCalls = []
    const titlesBySession = new Map([
      ['sess_svc', { title: '原始回退标题', source: { kind: 'fallback' } }],
      ['sess_user_pin', { title: '用户手动标题', source: { kind: 'user' } }],
      ['sess_other_provider', { title: '其他模型会话', source: { kind: 'fallback' } }],
    ])
    const routeBySession = new Map([
      ['sess_svc', { provider: 'gemini-desktop', model: 'Carbon' }],
      ['sess_user_pin', { provider: 'gemini-desktop', model: 'Carbon' }],
      ['sess_other_provider', { provider: 'deepseek', model: 'deepseek-chat' }],
    ])
    const makeSession = id => ({
      id,
      requestHeader: () => ({ config: routeBySession.get(id) }),
      snapshotEvents: () => [
        { type: 'user/message', seq: 1, data: { role: 'user', content: '测试', source: { kind: 'user' } } },
      ],
      append(type, data) {
        directAppends.push({ id, type, data })
      },
    })

    let capturedAdapter = null
    let effectCleanup = null
    const sessionTitleService = {
      get(session) {
        return titlesBySession.get(session.id)
      },
      async refresh(session) {
        refreshCalls.push(session.id)
        // Simulate DSH's registered session-title provider calling `adapter.stream({ purpose: 'session-title' })`
        const chunks = []
        for await (const ch of capturedAdapter.stream({
          provider: 'gemini-desktop',
          model: 'Carbon',
          sessionId: session.id,
          purpose: 'session-title',
          messages: [{ role: 'user', content: '测试' }],
        })) {
          chunks.push(ch)
        }
        const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
        const next = { title: text, source: { kind: 'provider', provider: 'session-title-first-prompt-llm' } }
        titlesBySession.set(session.id, next)
        return next
      },
    }

    setXpcTransportFactoryForTest(() => createHttpBackedXpcTransport(`http://127.0.0.1:${dPort}`))
    apply(
      {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        llm: {
          registerAdapter(_providers, adp) {
            capturedAdapter = adp
            return () => {}
          },
        },
        agents: {
          get(id) {
            return titlesBySession.has(id) ? { session: makeSession(id) } : undefined
          },
        },
        tools: { getAll: () => [], execute: async () => ({ results: [] }) },
        inject(deps, cb) {
          if (deps.includes('sessionTitle')) {
            cb({ sessionTitle: sessionTitleService })
          }
        },
        effect(fn) {
          effectCleanup = fn()
          return () => effectCleanup?.()
        },
        emit() {},
      },
      {
        autoStartDaemon: false,
        autoRegisterMcp: false,
        mcpPort: 0,
      },
    )

    try {
      for (const sid of ['sess_svc', 'sess_user_pin', 'sess_other_provider']) {
        for await (const _ of capturedAdapter.stream({
          provider: 'gemini-desktop',
          model: 'Carbon',
          sessionId: sid,
          messages: [{ role: 'user', content: '测试' }],
        })) {
          // drain
        }
      }
      // Allow async `sessionTitle.refresh()` microtasks to settle
      await new Promise(resolve => setTimeout(resolve, 30))

      assert.deepEqual(refreshCalls, ['sess_svc'])
      assert.equal(titlesBySession.get('sess_svc')?.title, '原生标题经服务同步')
      assert.equal(titlesBySession.get('sess_user_pin')?.title, '用户手动标题')
      assert.equal(titlesBySession.get('sess_other_provider')?.title, '其他模型会话')
      assert.deepEqual(directAppends, [], 'Must not bypass ctx.sessionTitle with direct session.append')
    } finally {
      setXpcTransportFactoryForTest(null)
      effectCleanup?.()
    }
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('client.js GeminiComposerPill preserves identical React hook order across null and loaded renders (no useDocumentPortal hook crash)', async () => {
  const clientSrc = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let loadedModule = null
  const prevWindow = globalThis.window
  try {
    globalThis.window = {
      __ModuleLoader__: {
        load(def) {
          loadedModule = def
        },
      },
    }
    // Evaluate client.js in-process against the mock __ModuleLoader__
    new Function(clientSrc)()
    assert.ok(loadedModule && loadedModule.id === '@dsh-gemini/plugin')

    let currentHooks = []
    let stateValues = []
    let stateIndex = 0
    const mockReact = {
      createElement(type, props, ...children) {
        return { type, props, children }
      },
      useSyncExternalStore(sub, getSnap) {
        currentHooks.push('useSyncExternalStore')
        return getSnap()
      },
      useState(initial) {
        currentHooks.push('useState')
        const idx = stateIndex++
        if (!(idx in stateValues)) stateValues[idx] = initial
        return [stateValues[idx], (val) => { stateValues[idx] = typeof val === 'function' ? val(stateValues[idx]) : val }]
      },
      useRef(initial) {
        currentHooks.push('useRef')
        return { current: initial }
      },
      useEffect() {
        currentHooks.push('useEffect')
      },
    }

    const pluginDef = loadedModule.factory(mod => {
      if (mod === 'react') return mockReact
      throw new Error(`unexpected require: ${mod}`)
    })

    let registeredComp = null
    pluginDef.apply({
      get: () => undefined,
      effect: fn => fn(),
      slots: {
        inject(_slot, fn) {
          return fn()
        },
        register(_meta, comp) {
          registeredComp = comp
          return () => {}
        },
      },
    })
    assert.equal(typeof registeredComp, 'function')

    const renderWithProps = () => {
      currentHooks = []
      stateIndex = 0
      const tree = registeredComp({
        useProjection(key) {
          currentHooks.push(`useProjection:${key}`)
          return { next: { provider: 'gemini-desktop' } }
        },
        useDocumentPortal() {
          currentHooks.push('useDocumentPortal')
          return ({ children }) => children
        },
      })
      return { tree, hooks: [...currentHooks] }
    }

    // Render 1: initial mount (`status === null` -> returns null early)
    const first = renderWithProps()
    assert.equal(first.tree, null)

    // Render 2: after `/dsh-gemini/status` resolves (`status !== null` -> renders pill)
    stateValues[0] = {
      provider: 'gemini-desktop',
      defaultProvider: 'gemini-desktop',
      online: true,
      phase: 'ready',
      mcpConnected: true,
      quotaPools: [{ kind: 'fiveHour', percentRemaining: 85 }],
    }
    const second = renderWithProps()
    assert.ok(second.tree !== null, 'Pill should render once status is loaded')

    assert.deepEqual(
      second.hooks,
      first.hooks,
      'Hook call sequence must be identical across null and loaded renders to satisfy React Rules of Hooks',
    )
    assert.ok(first.hooks.includes('useDocumentPortal'))
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('apply() registers /dsh-gemini/status inside webServer inject scope effect and disposes when that scope unloads', () => {
  let registered = 0
  let disposed = 0
  let webScopeEffectCleanup = null
  let rootEffectCleanup = null

  apply(
    {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      llm: { registerAdapter: () => () => {} },
      agents: { get: () => undefined },
      tools: { getAll: () => [], execute: async () => ({ results: [] }) },
      inject(deps, cb) {
        if (deps.includes('webServer')) {
          cb({
            webServer: {
              register() {
                registered += 1
                return () => {
                  disposed += 1
                }
              },
            },
            effect(fn) {
              webScopeEffectCleanup = fn()
              return () => webScopeEffectCleanup?.()
            },
          })
        }
      },
      effect(fn) {
        rootEffectCleanup = fn()
        return () => rootEffectCleanup?.()
      },
      emit() {},
    },
    {
      autoStartDaemon: false,
      autoRegisterMcp: false,
      mcpPort: 0,
    },
  )

  try {
    assert.equal(registered, 1, 'Route should be registered exactly once via webCtx.effect')
    assert.equal(disposed, 0)
    webScopeEffectCleanup?.()
    assert.equal(disposed, 1, 'Disposing webServer inject scope must dispose the route')
  } finally {
    rootEffectCleanup?.()
  }
})
