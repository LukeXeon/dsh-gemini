import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { apply } from '../dist/index.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { DeepGeminiAdapter, TurnBridgeRegistry, convertToolContentToMcpBlocks } from '../dist/adapter.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import { setXpcTransportFactoryForTest } from '../dist/xpc-binding.js'
import { createHttpBackedXpcTransport, createMcpCaptureXpcTransport } from './helpers.mjs'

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
    assert.match(waitSchema.properties.timeout_ms.description, /Do NOT busy-loop wait_agent/)
    const jobSchema = list.result.tools.find(t => t.name === 'job_output').inputSchema
    assert.equal(jobSchema.properties.timeout_ms.maximum, 15000)
    assert.match(jobSchema.properties.timeout_ms.description, /Do NOT loop job_output repeatedly/)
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

test('McpBridgeServer appends passive-wait wakeup hint on repeated still-running job_output polls and resets on completion', async () => {
  let step = 0
  const srv = new McpBridgeServer('t', {
    listTools: () => [
      { name: 'job_output', description: 'Read job output', inputSchema: { type: 'object', properties: { job_id: { type: 'string' }, wait: { type: 'boolean' }, timeout_ms: { type: 'number' } } } },
    ],
    executeTool: async () => {
      step++
      if (step <= 2) {
        return { content: [{ type: 'text', text: '(no new output)\n[status: running]' }] }
      }
      return { content: [{ type: 'text', text: 'build ok\n[status: completed, exit code: 0]' }] }
    },
  }, 0)
  await srv.start()
  try {
    const poll = async () => {
      const r = await fetch(srv.serverUrl, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: step + 1,
          method: 'tools/call',
          params: { name: 'job_output', arguments: { _dsh_sid: 's1', job_id: 'bash-abc', wait: true } },
        }),
      })
      const j = await r.json()
      return j.result.content[0].text
    }
    const first = await poll()
    assert.equal(first, '(no new output)\n[status: running]')
    const second = await poll()
    assert.match(second, /\[deepgemini hint: job bash-abc is still running after 2 checks\. Stop polling job_output/)
    const third = await poll()
    assert.equal(third, 'build ok\n[status: completed, exit code: 0]')
  } finally {
    await srv.stop()
  }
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

test('apply() blocks unbound MCP calls before host execution', async () => {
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

  const capture = createMcpCaptureXpcTransport()
  setXpcTransportFactoryForTest(() => capture.transport)
  apply(mockCtx, { autoRegisterMcp: true, autoStartDaemon: false })
  for (let i = 0; i < 30 && capture.registrations.length === 0; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  assert.ok(registeredMcpUrl && capture.registrations.length > 0, 'MCP bridge should start')
  const mcpToken = capture.registrations[0].token

  try {
    const res = await fetch(registeredMcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read', arguments: { path: 'a.txt' } },
      }),
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).result.isError, true)
    assert.equal(executeInput, null)
  } finally {
    setXpcTransportFactoryForTest(null)
    for (const c of cleanups) c()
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

  const capture = createMcpCaptureXpcTransport()
  setXpcTransportFactoryForTest(() => capture.transport)
  apply(mockCtx, { autoRegisterMcp: true, autoStartDaemon: false })
  for (let i = 0; i < 40 && capture.registrations.length === 0; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  assert.ok(registeredMcpUrl && capture.registrations.length > 0, 'MCP bridge should start after acquiring preset scope')
  const presetToken = capture.registrations[0].token

  try {
    const res = await fetch(registeredMcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${presetToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal(res.status, 200)
    const json = await res.json()
    const names = json.result.tools.map(t => t.name)
    assert.deepEqual(names, ['read', 'bash', 'grep', 'team_task_list', 'get_session_context'])
  } finally {
    setXpcTransportFactoryForTest(null)
    for (const c of cleanups) c()
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(leaseDisposed, true, 'preset scope lease must be disposed on plugin teardown')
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
    const adapter = new DeepGeminiAdapter(client, bridge, () => attachments, 'dsh')

    const step1Chunks = []
    const step1Done = (async () => {
      for await (const ch of adapter.stream({
        provider: 'deepgemini',
        model: 'Gemini 3.1 Pro',
        sessionId: 'sess_img_tool',
        messages: [{ role: 'user', content: '查看截图' }],
      })) {
        step1Chunks.push(ch)
      }
    })()

    for (let i = 0; i < 30 && !sendSse; i++) await new Promise(r => setTimeout(r, 15))
    const mcpCallPromise = bridge.dispatchMcpToolCall('sess_img_tool', 'read_image', { file_path: 'shot.png' }, undefined, bridge.getTurn('sess_img_tool').turnNonce)
    await step1Done

    const tc = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
    const step2Done = (async () => {
      for await (const _ of adapter.stream({
        provider: 'deepgemini',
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

  const capture = createMcpCaptureXpcTransport()
  setXpcTransportFactoryForTest(() => capture.transport)
  apply(mockCtx, { autoRegisterMcp: true, autoStartDaemon: false })
  for (let i = 0; i < 30 && capture.registrations.length === 0; i++) await new Promise(r => setTimeout(r, 15))
  assert.ok(registeredMcpUrl && capture.registrations.length > 0)
  const sseToken = capture.registrations[0].token

  const sseAbort = new AbortController()
  try {
    // 1. initialize must advertise listChanged: true
    const initRes = await fetch(registeredMcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${sseToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    const initJson = await initRes.json()
    assert.equal(initJson.result.capabilities.tools.listChanged, true)

    // 2. Open GET /mcp with Accept: text/event-stream and observe notifications/tools/list_changed
    const sseRes = await fetch(registeredMcpUrl, {
      method: 'GET',
      headers: { authorization: `Bearer ${sseToken}`, accept: 'text/event-stream' },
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
      headers: { authorization: `Bearer ${sseToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'bash', arguments: { _dsh_sid: 'sess_restricted', _dsh_turn: '99001122' } },
      }),
    })
    const restrictedJson = await restrictedCall.json()
    assert.equal(restrictedJson.result.isError, true)
    assert.match(restrictedJson.result.content[0].text, /restricted in session "sess_restricted"/)
  } finally {
    setXpcTransportFactoryForTest(null)
    sseAbort.abort()
    for (const c of cleanups) c()
  }
})

test('McpBridgeServer does not count user-steer, context-injection, or compaction cancellations as failed calls', async () => {
  let mode = 'user-steer'
  const bridge = new McpBridgeServer('interrupt-test-token', {
    listTools: () => [
      { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } },
    ],
    executeTool: async () => {
      if (mode === 'user-steer') {
        return {
          content: [{ type: 'text', text: 'Tool call cancelled because a new user message interrupted the turn' }],
          isError: true,
          nonErrorCancelReason: 'user-steer',
        }
      }
      if (mode === 'context-injection') {
        return {
          content: [{ type: 'text', text: 'Tool call cancelled because updated session context interrupted the turn' }],
          isError: true,
          nonErrorCancelReason: 'context-injection',
        }
      }
      if (mode === 'compaction') {
        return {
          content: [{ type: 'text', text: 'Tool call cancelled because context compaction interrupted the turn' }],
          isError: true,
          nonErrorCancelReason: 'compaction',
        }
      }
      return {
        content: [{ type: 'text', text: 'Tool failed genuinely' }],
        isError: true,
      }
    },
  }, 0)
  await bridge.start()
  try {
    const callTool = async (id) => {
      const res = await fetch(bridge.serverUrl, {
        method: 'POST',
        headers: {
          authorization: 'Bearer interrupt-test-token',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'read', arguments: {} },
        }),
      })
      return await res.json()
    }

    mode = 'user-steer'
    const steerJson = await callTool(1)
    assert.equal(steerJson.result.isError, true, 'wire MCP response keeps isError=true')
    assert.equal(steerJson.result.nonErrorCancelReason, undefined, 'internal hint is stripped from wire response')

    mode = 'context-injection'
    const ctxJson = await callTool(2)
    assert.equal(ctxJson.result.isError, true, 'wire MCP response keeps isError=true')
    assert.equal(ctxJson.result.nonErrorCancelReason, undefined, 'internal hint is stripped from wire response')

    mode = 'compaction'
    const compactJson = await callTool(3)
    assert.equal(compactJson.result.isError, true, 'wire MCP response keeps isError=true')
    assert.equal(compactJson.result.nonErrorCancelReason, undefined, 'internal hint is stripped from wire response')

    let stats = bridge.getStats()
    assert.equal(stats.totalCalls, 3)
    assert.equal(stats.failedCalls, 0, 'steer, context-injection, and compaction cancellations must not increment failedCalls')
    assert.equal(stats.minuteBuckets[0].failed, 0)
    assert.equal(stats.minuteBuckets[0].ok, 3)
    assert.equal(stats.toolMetrics[0].failed, 0)
    assert.equal(stats.recentCalls[0].ok, true)
    assert.equal(stats.recentCalls[0].interruptReason, 'compaction')
    assert.equal(stats.recentCalls[1].ok, true)
    assert.equal(stats.recentCalls[1].interruptReason, 'context-injection')
    assert.equal(stats.recentCalls[2].ok, true)
    assert.equal(stats.recentCalls[2].interruptReason, 'user-steer')

    mode = 'real-error'
    const errJson = await callTool(4)
    assert.equal(errJson.result.isError, true)
    stats = bridge.getStats()
    assert.equal(stats.totalCalls, 4)
    assert.equal(stats.failedCalls, 1, 'genuine tool errors still increment failedCalls')
    assert.equal(stats.recentCalls[0].ok, false)
    assert.equal(stats.recentCalls[0].interruptReason, undefined)
    assert.equal(stats.recentFailures.length, 1)
    assert.equal(stats.recentFailures[0].errorKind, 'tool_error')
    assert.equal(stats.errorCounts.tool_error, 1)
  } finally {
    await bridge.stop()
  }
})

test('McpBridgeServer tracks per-session inFlightCallsForSession and classifies recentFailures by errorKind', async () => {
  let releaseA
  const startedA = new Promise(r => { releaseA = r })
  let finishA
  const gateA = new Promise(r => { finishA = r })

  const bridge = new McpBridgeServer(
    'inflight-test-token',
    {
      listTools: () => [{ name: 'read', description: 'Read', inputSchema: { type: 'object', properties: {} } }],
      executeTool: async (sid) => {
        if (sid === 'sess-a') {
          releaseA()
          await gateA
          return { content: [{ type: 'text', text: 'ok' }] }
        }
        return {
          content: [{ type: 'text', text: 'Stale turn token: _dsh_turn="aaaa" does not match active turn "bbbb"' }],
          isError: true,
        }
      },
    },
    0,
  )
  await bridge.start()
  try {
    const callA = fetch(bridge.serverUrl, {
      method: 'POST',
      headers: {
        authorization: 'Bearer inflight-test-token',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'read', arguments: { _dsh_sid: 'sess-a' } },
      }),
    })
    await startedA
    assert.equal(bridge.inFlightCalls, 1)
    assert.equal(bridge.inFlightCallsForSession('sess-a'), 1)
    assert.equal(bridge.inFlightCallsForSession('sess-b'), 0)
    finishA()
    await callA
    assert.equal(bridge.inFlightCallsForSession('sess-a'), 0)

    await fetch(bridge.serverUrl, {
      method: 'POST',
      headers: {
        authorization: 'Bearer inflight-test-token',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'read', arguments: { _dsh_sid: 'sess-b' } },
      }),
    })
    const stats = bridge.getStats()
    assert.equal(stats.recentFailures.length, 1)
    assert.equal(stats.recentFailures[0].sessionId, 'sess-b')
    assert.equal(stats.recentFailures[0].errorKind, 'stale_nonce')
    assert.equal(stats.errorCounts.stale_nonce, 1)
  } finally {
    finishA()
    await bridge.stop()
  }
})
