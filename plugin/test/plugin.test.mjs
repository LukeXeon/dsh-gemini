import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { apply } from '../dist/index.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { GeminiDesktopAdapter } from '../dist/adapter.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'

test('dist output has zero third-party runtime imports', async () => {
  const distDir = new URL('../dist/', import.meta.url)
  const files = (await readdir(distDir)).filter(f => f.endsWith('.js'))
  assert.ok(files.length >= 4)
  for (const file of files) {
    const code = await readFile(new URL(file, distDir), 'utf8')
    const imports = [...code.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1])
    for (const spec of imports) {
      assert.ok(
        spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'),
        `Unexpected external runtime import "${spec}" in ${file}`,
      )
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

    const res = await rpc('tools/call', { name: 'bash', arguments: { command: 'ls', _dsh_sid: 's_abc' } })
    assert.deepEqual(lastCall, { sid: 's_abc', name: 'bash', args: { command: 'ls' } })
    assert.equal(res.result.content[0].text, 'ran:ls')
  } finally {
    await srv.stop()
  }
})

test('GeminiDesktopAdapter streams reasoning+text, materializes images, persists replayState, and cleans auxiliary chats', async () => {
  const requests = []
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
    assert.match(requests[0].text, /\[DSH sid=sess_1\]/)
    assert.match(requests[0].text, /看看这张图/)
    assert.equal(requests[0].images.length, 1)
    assert.ok(requests[0].images[0].endsWith('att_img_1.png'))
    const written = await readFile(requests[0].images[0])
    assert.deepEqual(new Uint8Array(written), pngBytes)

    const finish1 = chunks1.at(-1)
    assert.equal(finish1.type, 'finish')
    assert.equal(finish1.reason.kind, 'stop')
    assert.deepEqual(finish1.replayState.response, { geminiChatId: 'chat_1', syncedCount: 2 })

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

test('apply() registers adapter, /gemini slash command, starts MCP bridge, and cleans up on dispose', async () => {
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
    agents: { get: () => undefined, turnBoundaryOf: () => ({ turn: 1, step: 1 }) },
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
  assert.equal(registeredCmd.name, 'gemini')
  const bad = await registeredCmd.handler({ rawInput: 'unknown', signal: new AbortController().signal })
  assert.equal(bad.kind, 'error')
  for (const c of cleanups) c()
  assert.equal(disposedAdapter, true)
})
