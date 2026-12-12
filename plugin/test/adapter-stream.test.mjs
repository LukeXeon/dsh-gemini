import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { DaemonClient } from '../dist/daemon-client.js'
import { DeepGeminiAdapter, TurnBridgeRegistry, computeMarkdownDelta, pickMcpAllowCardButton } from '../dist/adapter.js'
import { createHttpBackedXpcTransport } from './helpers.mjs'

test('DeepGeminiAdapter streams reasoning+text, materializes images, persists replayState, and mirrors Gemini.app native sidebar titles', async () => {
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
    const adapter = new DeepGeminiAdapter(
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
    const models = await adapter.listModels('deepgemini')
    assert.deepEqual(models.map(m => m.id), ['Gemini 3.1 Pro', 'Gemini 3.1 Flash'])
    assert.deepEqual(models[0].inputModalities, ['text', 'image'])

    // 2. First turn with pasted image attachment
    const chunks1 = []
    for await (const ch of adapter.stream({
      provider: 'deepgemini',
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
    assert.match(requests[0].text, /^<dsh-turn sid="sess_1" turn="[0-9a-f]+" mcp="dsh" \/>/)
    assert.match(requests[0].text, /<dsh-user-message>\n[\s\S]*看看这张图[\s\S]*\n<\/dsh-user-message>$/)
    assert.equal(requests[0].images.length, 1)
    assert.ok(requests[0].images[0].endsWith('att_img_1.png'))
    assert.equal(capturedImages.length, 1)
    assert.deepEqual(capturedImages[0].bytes, pngBytes)
    // Temp image must be cleaned up after stream completes.
    await assert.rejects(() => readFile(requests[0].images[0]))

    const finish1 = chunks1.at(-1)
    assert.equal(finish1.type, 'finish')
    assert.equal(finish1.reason.kind, 'stop')
    assert.equal(finish1.replayState.response.geminiChatId, 'chat_1')
    assert.equal(finish1.replayState.response.syncedCount, 2)
    assert.equal(finish1.replayState.response.sessionId, 'sess_1')
    assert.match(finish1.replayState.response.lastSyncedAnchor, /^assistant:[0-9a-f]{20}$/)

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
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_1',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '旧消息' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: '你好，世界！' }],
          source: { provider: 'deepgemini', model: 'Gemini 3.1 Pro', replayState: finish1.replayState },
        },
        { role: 'user', content: [{ type: 'text', text: '第二轮新指令' }] },
      ],
    })) {
      chunks2.push(ch)
    }

    assert.equal(requests.length, 2)
    assert.equal(requests[1].chatId, 'chat_1')
    assert.match(requests[1].text, /^<dsh-turn sid="sess_1" turn="[0-9a-f]+" mcp="dsh" \/>/)
    assert.notEqual(requests[0].text.slice(0, 48), requests[1].text.slice(0, 48))
    assert.ok(!requests[1].text.includes('旧消息'))
    assert.match(requests[1].text, /<dsh-user-message>\n第二轮新指令\n<\/dsh-user-message>$/)

    // 4. `session-title` mirrors Gemini.app's native sidebar title for `chat_1` and NEVER creates
    // or deletes temporary DeepGemini chats.
    const auxTitleChunks = []
    for await (const ch of adapter.stream({
      provider: 'deepgemini',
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
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_1',
      purpose: 'session-title',
      messages: [{ role: 'user', content: 'Generate another title' }],
    })) {
      // drain
    }
    assert.equal(requests.length, 2, 'Auxiliary requests must never create DeepGemini chats')
    assert.deepEqual(deleted, [], 'Auxiliary requests must never delete DeepGemini chats')
    assert.deepEqual(activeEntered, ['sess_1', 'sess_1'])

    // 5. Unbound / offline session falls back cleanly to local word-boundary title extractor
    const offlineAdapter = new DeepGeminiAdapter(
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
      provider: 'deepgemini',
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
    const adapter = new DeepGeminiAdapter(client, { enter: () => () => {} }, () => undefined, 'dsh')

    // 1. CRLF + reasoning close guard + EOF flush
    const chunks = []
    for await (const ch of adapter.stream({
      provider: 'deepgemini',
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
      provider: 'deepgemini',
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
    const adapter = new DeepGeminiAdapter(client, bridge, () => undefined, 'dsh')

    // Step 1: start DSH stream
    const step1Chunks = []
    const step1Done = (async () => {
      for await (const ch of adapter.stream({
        provider: 'deepgemini',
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
    const mcpResultPromise = bridge.dispatchMcpToolCall('sess_bridge', 'read', { path: 'README.md' }, undefined, bridge.getTurn('sess_bridge').turnNonce)
    assert.ok(mcpResultPromise, 'active turn should intercept MCP tool call')

    await step1Done

    // Step 1 must emit a native tool-call block and finish with kind: 'tool-calls'
    const tcEnd = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.ok(tcEnd, 'Step 1 should yield a native tool-call block')
    assert.equal(tcEnd.block.name, 'read')
    assert.deepEqual(JSON.parse(tcEnd.block.arguments), { path: 'README.md' })
    const step1Finish = step1Chunks.at(-1)
    assert.equal(step1Finish.type, 'finish')
    assert.equal(step1Finish.reason.kind, 'tool-calls')
    assert.equal(step1Finish.replayState.response.geminiChatId, 'chat_bridge')
    assert.equal(step1Finish.replayState.response.syncedCount, 1)
    assert.equal(step1Finish.replayState.response.sessionId, 'sess_bridge')
    assert.match(step1Finish.replayState.response.lastSyncedAnchor, /^user:[0-9a-f]{20}$/)

    // Step 2: DSH executes the tool natively and calls adapter.stream() with role:'tool' result
    const step2Chunks = []
    const step2Done = (async () => {
      for await (const ch of adapter.stream({
        provider: 'deepgemini',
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
    assert.equal(finish2.replayState.response.geminiChatId, 'chat_bridge')
    assert.equal(finish2.replayState.response.syncedCount, 4)
    assert.equal(finish2.replayState.response.sessionId, 'sess_bridge')
    assert.match(finish2.replayState.response.lastSyncedAnchor, /^assistant:[0-9a-f]{20}$/)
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
    const adapter = new DeepGeminiAdapter(client, bridge, () => undefined, 'dsh')
    const turnAbort = new AbortController()
    const base = { provider: 'deepgemini', model: 'Gemini 3.1 Pro', sessionId: 'sess_lead', signal: turnAbort.signal }
    const drain = async (opts) => {
      const out = []
      for await (const ch of adapter.stream(opts)) out.push(ch)
      return out
    }

    const userMsg = { role: 'user', content: '启动子代理并等待结果', source: { kind: 'user', rpcId: 'rpc-1' } }
    const step1 = drain({ ...base, messages: [userMsg] })
    for (let i = 0; i < 30 && !sendSse; i++) await new Promise(r => setTimeout(r, 15))
    const waitPromise = bridge.dispatchMcpToolCall('sess_lead', 'wait_agent', { timeout_ms: 15000 }, undefined, bridge.getTurn('sess_lead').turnNonce)
    const step1Chunks = await step1
    const waitCall = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
    assert.equal(step1Chunks.at(-1).reason.kind, 'tool-calls')
    assert.equal(entered, 1)
    assert.equal(left, 0, 'session lease must stay active while parked between tool steps')

    // DSH splices a subagent relay notice and an ephemeral time reminder into step 2.
    const step2Messages = [
      userMsg,
      { role: 'assistant', content: [waitCall] },
      { role: 'tool', toolCallId: waitCall.id, content: [{ type: 'text', text: '{"timedOut":false}' }], isError: false },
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
    assert.equal(waitResult.content.length, 2)
    const appended = waitResult.content.at(-1).text
    assert.match(appended, /^<dsh-new-input>/)
    assert.match(appended, /Agent test-worker sent a message: \n顶层有 daemon、plugin 和 scripts\n<\/dsh-new-input>$/)
    assert.doesNotMatch(appended, /Time sampled/)

    // Gemini calls another tool; the step parks, then the user cancels the turn while it runs.
    const readPromise = bridge.dispatchMcpToolCall('sess_lead', 'read', { file_path: 'README.md' }, undefined, bridge.getTurn('sess_lead').turnNonce)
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
    const adapter = new DeepGeminiAdapter(client, registry, () => undefined, 'dsh')

    // 1. Partial tool result delivery resolves unmatched call with error instead of hanging.
    const step1Chunks = []
    const step1Promise = (async () => {
      for await (const ch of adapter.stream({
        provider: 'deepgemini',
        model: 'Neon',
        sessionId: 'sess_partial',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'run two tools' }] }],
      })) {
        step1Chunks.push(ch)
      }
    })()
    await new Promise(r => setTimeout(r, 30))
    // Verify first-turn prompt uses the structured <dsh-turn> header and <dsh-user-message> envelope.
    assert.match(requests[0].text, /^<dsh-turn sid="sess_partial" turn="[0-9a-f]+" mcp="dsh" \/>/)
    assert.match(requests[0].text, /<dsh-user-message>\nrun two tools\n<\/dsh-user-message>$/)

    const p1 = registry.dispatchMcpToolCall('sess_partial', 'read', { file_path: 'a.ts' }, undefined, registry.getTurn('sess_partial').turnNonce)
    const p2 = registry.dispatchMcpToolCall('sess_partial', 'read', { file_path: 'b.ts' }, undefined, registry.getTurn('sess_partial').turnNonce)
    await step1Promise

    const toolCalls = step1Chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
    assert.equal(toolCalls.length, 2)
    assert.equal(step1Chunks.at(-1).reason.kind, 'tool-calls')

    // Step 2 delivers ONLY the first tool result; the second call must resolve with isError=true immediately.
    const step2Done = (async () => {
      for await (const _ of adapter.stream({
        provider: 'deepgemini',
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

    // 2. Abort before the pending batch is emitted must NOT yield tool-calls and must stop Gemini.
    const ac = new AbortController()
    const abortChunks = []
    const abortPromise = (async () => {
      for await (const ch of adapter.stream({
        provider: 'deepgemini',
        model: 'Neon',
        sessionId: 'sess_abort_window',
        signal: ac.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'abort in window' }] }],
      })) {
        abortChunks.push(ch)
      }
    })()
    await new Promise(r => setTimeout(r, 30))
    const pAbort = registry.dispatchMcpToolCall('sess_abort_window', 'bash', { command: 'echo hi' }, undefined, registry.getTurn('sess_abort_window').turnNonce)
    queueMicrotask(() => ac.abort())
    await abortPromise
    const abortRes = await pAbort
    assert.equal(abortRes.isError, true)
    assert.equal(abortChunks.at(-1).reason.kind, 'aborted')
    assert.ok(!abortChunks.some(c => c.type === 'block-start' && c.blockType === 'tool-call'))
    await new Promise(r => setTimeout(r, 30))
    assert.ok(stoppedChats.includes('chat_tb_2'))

    // 3. Early consumer break() on stream must also call stopChat() on Gemini.
    const gen = adapter.stream({
      provider: 'deepgemini',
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

test('DSH picks a persistent grant independent of order, locale and shortcut suffixes', () => {
  const once = { id: 'card_allow_once', title: 'Allow once' }
  const deny = { id: 'tab_stop_不允许', title: '不允许' }
  for (const grant of [
    { id: 'card-always', title: 'Always allow' },
    { id: 'card_always_allow', title: '允许' },
    { id: 'tab_stop_始终允许', title: '始终允许，键盘快捷键为 Shift Command Return' },
    { id: 'tab_stop_始終允許', title: '始終允許' },
  ]) {
    for (const group of [[deny, once, grant], [grant, once], [grant, deny]]) {
      assert.equal(pickMcpAllowCardButton(group), grant)
    }
  }
  assert.equal(pickMcpAllowCardButton([deny, once]), once)
  assert.equal(pickMcpAllowCardButton([deny, { id: 'x', title: 'Always deny' },
    { id: 'y', title: 'Delete workspace' }, { id: 'tab_stop_Do not allow', title: 'Do not allow' }]), undefined)
})

test('Adapter calibrates 1M contextWindow without model badges, emits IMAGE_OFFLOAD_REQUIRED above 10 images, and gates confirmation card ownership', async () => {
  const turnRequests = []
  const cardPresses = []
  const mockDaemon = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c.toString('utf8')
    if (req.url === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        phase: 'ready',
        models: ['Gemini 3.1 Pro'],
        currentModel: 'Gemini 3.1 Pro',
      }))
      return
    }
    if (req.url?.endsWith('/card') && req.method === 'POST') {
      cardPresses.push(JSON.parse(body))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/turns' && req.method === 'POST') {
      const payload = JSON.parse(body)
      turnRequests.push(payload)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`)
      send({ type: 'started', chatId: 'chat_cards', turnId: 1 })
      send({
        type: 'observation',
        chatId: 'chat_cards',
        turnId: 1,
        steps: [],
        markdown: '',
        card: {
          key: 'ext_cmd_1',
          title: 'Run Command',
          toolDisplay: 'client:run_command',
          details: 'rm -rf /tmp/foo',
          buttons: [
            { id: 'ext_allow', title: 'Always allow' },
            { id: 'ext_cancel', title: 'Cancel' },
          ],
        },
      })
      send({
        type: 'observation',
        chatId: 'chat_cards',
        turnId: 1,
        steps: [],
        markdown: 'ok',
        card: {
          key: 'own_dsh_1',
          title: 'Dsh',
          toolDisplay: 'custom plugin read',
          buttons: [
            { id: 'dsh_once', title: 'Allow once' },
            { id: 'dsh_allow', title: 'Always allow' },
            { id: 'dsh_cancel', title: 'Cancel' },
          ],
        },
      })
      send({ type: 'done', chatId: 'chat_cards', turnId: 1, reason: 'completed', markdown: 'ok!' })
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
    const externalReviews = []
    const adapter = new DeepGeminiAdapter(
      client,
      new TurnBridgeRegistry(),
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      {
        async decideExternalCardApproval(info) {
          externalReviews.push(info.card.key)
          return 'deny'
        },
      },
    )

    // 1. resolveModel exposes calibrated 1M contextWindow and omits redundant [Task Mode] badges
    const listed = await adapter.listModels('deepgemini')
    assert.equal(listed[0].badge, undefined)
    const resolved = await adapter.resolveModel('deepgemini', 'Gemini 3.1 Pro')
    assert.equal(resolved.context.contextWindow, 1_048_576)
    assert.equal(resolved.defaultMaxTokens, 65_536)
    assert.equal(resolved.badge, undefined)
    assert.equal(resolved.reasoning, undefined)

    // 2. IMAGE_OFFLOAD_REQUIRED triggered when >10 images are sent in a single turn
    const elevenImages = Array.from({ length: 11 }, (_, idx) => ({
      type: 'image',
      attachment: {
        attachmentId: `img_${idx}`,
        mediaType: 'image/png',
        bytes: 16,
        width: 32,
        height: 32,
      },
    }))
    const offloadChunks = []
    for await (const ch of adapter.stream({
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_offload',
      messages: [{ role: 'user', content: elevenImages }],
    })) {
      offloadChunks.push(ch)
    }
    assert.equal(offloadChunks.at(-1).reason.kind, 'error')
    assert.equal(offloadChunks.at(-1).reason.failure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(offloadChunks.at(-1).reason.failure.offloadImages, 1)
    assert.equal(turnRequests.length, 0, 'IMAGE_OFFLOAD_REQUIRED must short-circuit before opening daemon turn')

    // 3. Primary turn enforces card ownership (external denied via callback, own dsh MCP allowed)
    for await (const _ of adapter.stream({
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_cards',
      tools: [{ name: 'custom_plugin_read' }],
      messages: [{ role: 'user', content: 'test card ownership' }],
    })) {
      // drain
    }
    await new Promise(r => setTimeout(r, 40))
    assert.equal(turnRequests.length, 1)
    assert.deepEqual(externalReviews, ['ext_cmd_1'])
    assert.ok(cardPresses.some(p => p.cardKey === 'ext_cmd_1' && p.buttonId === 'ext_cancel'))
    assert.ok(cardPresses.some(p => p.cardKey === 'own_dsh_1' && p.buttonId === 'dsh_allow'))
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('authoritative done markdown atomically replaces streamed plain text via block-end without duplication', async () => {
  const richMarkdown = '### 1. 先装入口\n\n- **dsh-market**（包名 `dshmarket`）：[Awesome DSH Plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)'
  const mockDaemon = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/turns') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`)
      send({ type: 'started', chatId: 'chat_auth_md', turnId: 1 })
      send({
        type: 'observation',
        chatId: 'chat_auth_md',
        turnId: 1,
        steps: [],
        markdown: '1. 先装入口\ndsh-market（包名 dshmarket）：Awesome DSH Plugin',
      })
      send({
        type: 'observation',
        chatId: 'chat_auth_md',
        turnId: 1,
        steps: [],
        markdown: richMarkdown,
        authoritative: true,
        finished: true,
      })
      send({
        type: 'done',
        chatId: 'chat_auth_md',
        turnId: 1,
        reason: 'completed',
        markdown: richMarkdown,
        authoritative: true,
      })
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
    const adapter = new DeepGeminiAdapter(client, new TurnBridgeRegistry(), () => undefined, 'dsh')
    const chunks = []
    for await (const ch of adapter.stream({
      provider: 'deepgemini',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_auth_md',
      messages: [{ role: 'user', content: '推荐几个 DSH 插件' }],
    })) {
      chunks.push(ch)
    }
    const deltas = chunks.filter(c => c.type === 'text-delta').map(c => c.text)
    assert.deepEqual(deltas, ['1. 先装入口\ndsh-market（包名 dshmarket）：Awesome DSH Plugin'])
    const blockEnd = chunks.find(c => c.type === 'block-end' && c.block?.type === 'text')
    assert.ok(blockEnd, 'expected text block-end chunk')
    assert.equal(blockEnd.block.text, richMarkdown)
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
})

test('coalesceIncomingToolCalls batches staggered parallel calls and stripGeminiGroundingSpanLinks cleans links', async () => {
  const { coalesceIncomingToolCalls, stripGeminiGroundingSpanLinks } = await import('../dist/adapter-cards.js')
  const queued = []
  const ac = new AbortController()
  const fakeTurn = {
    abortSignal: ac.signal,
    drainQueuedToolCalls: () => queued.splice(0, queued.length),
  }
  const c1 = { callId: 'c1', name: 'read', arguments: '{}', resolve: () => {}, reject: () => {} }
  const c2 = { callId: 'c2', name: 'grep', arguments: '{}', resolve: () => {}, reject: () => {} }
  setTimeout(() => queued.push(c2), 10)
  const batch = await coalesceIncomingToolCalls(fakeTurn, c1)
  assert.deepEqual(batch.map(c => c.callId), ['c1', 'c2'])

  assert.equal(
    stripGeminiGroundingSpanLinks('[span_0](start_span)正文[span_0](end_span) `[span_1](start_span)`', true),
    '正文 `[span_1](start_span)`',
  )
  assert.equal(
    stripGeminiGroundingSpanLinks('流式正文[span_2](start_sp', false),
    '流式正文',
  )
})
