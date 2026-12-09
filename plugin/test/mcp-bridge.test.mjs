import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { DaemonClient } from '../dist/daemon-client.js'
import { GeminiDesktopAdapter, TurnBridgeRegistry, convertToolContentToMcpBlocks } from '../dist/adapter.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import { createHttpBackedXpcTransport } from './helpers.mjs'

test('McpBridgeServer serves JSON-RPC over real native XPC, injects _dsh_sid, and forwards tools/call', async () => {
  let lastCall = null
  const srv = new McpBridgeServer({
    listTools: () => [{
      name: 'bash',
      description: 'Run shell command',
      inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    }],
    executeTool: async (sid, name, args) => {
      lastCall = { sid, name, args }
      return { content: [{ type: 'text', text: `ran:${args.command}` }], isError: false }
    },
  })

  await srv.start()
  try {
    assert.ok(srv.nativeServer, 'McpBridgeServer must bind a real NativeXpcServer')
    assert.equal(srv.getStats().transport, 'xpc')
    assert.equal(srv.getStats().listening, true)

    const rpc = async (method, params) => {
      const raw = await srv.nativeServer.selfTestCall(
        'mcp_rpc',
        JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      )
      return JSON.parse(raw)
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
  const srv = new McpBridgeServer({
    listTools: () => [
      { name: 'wait_agent', description: 'Wait for input', inputSchema: { type: 'object', properties: { timeout_ms: { type: 'integer', description: 'Wait duration.' } } } },
      { name: 'job_output', description: 'Read job output', inputSchema: { type: 'object', properties: { id: { type: 'string' }, wait: { type: 'boolean' }, timeout_ms: { type: 'number' } } } },
      { name: 'bash', description: 'Run shell', inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeoutMs: { type: 'number', description: 'Timeout.' }, run_in_background: { type: 'boolean' } } } },
    ],
    executeTool: async (_sid, name, args) => {
      calls.push({ name, args })
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  })
  await srv.start()
  try {
    const rpc = async (method, params) => {
      const raw = await srv.handleJsonRpc(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))
      return JSON.parse(raw)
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

test('McpBridgeServer preserves multi-byte UTF-8 payloads over XPC and handles empty tool schemas', async () => {
  let receivedText = ''
  const srv = new McpBridgeServer({
    listTools: () => [{
      name: 'ping',
      description: 'No schema tool',
      inputSchema: undefined,
    }],
    executeTool: async (_sid, _name, args) => {
      receivedText = String(args.content ?? '')
      return { content: [{ type: 'text', text: 'ok' }], isError: false }
    },
  })

  await srv.start()
  try {
    // 1. tools/list with undefined schema
    const listJson = JSON.parse(await srv.nativeServer.selfTestCall(
      'mcp_rpc',
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    ))
    assert.equal(listJson.result.tools.length, 1)
    assert.ok(listJson.result.tools[0].inputSchema.properties._dsh_sid)

    // 2. Send a JSON-RPC payload containing multi-byte UTF-8 Chinese characters over real XPC
    const chinese = '中文内容测试_你好世界_不乱码'
    const callJson = JSON.parse(await srv.nativeServer.selfTestCall(
      'mcp_rpc',
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'ping', arguments: { content: chinese } },
      }),
    ))
    assert.equal(callJson.result.content[0].text, 'ok')
    assert.equal(receivedText, chinese)
  } finally {
    await srv.stop()
  }
})

test('McpBridgeServer appends required-first param hints, handles parse errors cleanly, and responds to ping', async () => {
  const srv = new McpBridgeServer({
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
  })

  await srv.start()
  try {
    // 1. tools/list appends required-first parameter hint to description.
    const listJson = JSON.parse(await srv.handleJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    ))
    assert.equal(
      listJson.result.tools[0].description,
      'Read a UTF-8 text file. Parameters: file_path (required), offset (optional).',
    )

    // 2. Malformed JSON returns JSON-RPC -32700 parse error without crashing.
    const badJson = JSON.parse(await srv.handleJsonRpc('{"jsonrpc":"2.0","id":2,"method":"ping"'))
    assert.equal(badJson.error.code, -32700)

    // 3. Subsequent ping succeeds cleanly.
    const pingJson = JSON.parse(await srv.handleJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    ))
    assert.deepEqual(pingJson.result, {})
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
