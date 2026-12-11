import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DaemonClient } from '../dist/daemon-client.js'
import { GeminiDesktopAdapter, TurnBridgeRegistry, classifyGeminiFailureCode } from '../dist/adapter.js'
import { createHttpBackedXpcTransport } from './helpers.mjs'

test('Aborted turn after daemon started reuses chatId and does not re-concatenate the aborted message', async () => {
  const requests = []
  let mode = 'hang-after-started'
  let onStartedWritten = null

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
        onStartedWritten?.()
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
    onStartedWritten = () => {
      onStartedWritten = null
      setTimeout(() => ac1.abort(), 25)
    }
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
    assert.equal(chunks1.at(-1).replayState?.response.geminiChatId, 'chat_abort_1')
    assert.equal(chunks1.at(-1).replayState?.response.syncedCount, 1)
    assert.equal(chunks1.at(-1).replayState?.response.sessionId, 'sess_abort')
    assert.match(chunks1.at(-1).replayState?.response.lastSyncedAnchor, /^user:[0-9a-f]{20}$/)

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

    // 3a. Bound session compaction (`purpose: 'compaction'`) injects a tool-free checkpoint turn
    // directly into the EXISTING `chat_gen_1` (zero background chats, zero chat deletions).
    const compactionCallChunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_parent',
      purpose: 'compaction',
      messages: [
        { role: 'user', content: '父会话初始问题' },
        { role: 'user', content: 'CONTEXT CHECKPOINT COMPACTION: Create a handoff summary.' },
      ],
    })) {
      compactionCallChunks.push(ch)
    }
    assert.equal(turnPayloads.length, 3, 'Bound-session compaction must run in-thread on the existing chat')
    assert.equal(turnPayloads[2].chatId, 'chat_gen_1', 'Compaction must inject into existing chat_gen_1 (never a new background chat)')
    assert.match(turnPayloads[2].text, /^\[DSH compact turn=[0-9a-f]+\]/)
    assert.equal(deletedChats.length, 0, 'Compaction request must not delete any Gemini chat')
    const summaryText = compactionCallChunks
      .filter(ch => ch.type === 'text-delta')
      .map(ch => ch.text)
      .join('')
    assert.match(summaryText, /^ok_3\b/, 'Compaction must stream Gemini real checkpoint summary back to DSH')
    assert.match(summaryText, /### 完整历史归档（按需回查）/, 'Compaction must include archive lookup hint')
    assert.equal(compactionCallChunks.at(-1).reason.kind, 'stop')

    // 3b. Next turn after DSH commits <compacted-summary> (shrinking `messages` and retaining tail):
    // Must keep reusing existing chat_gen_1, re-anchor past retained messages, and send ONLY the new prompt!
    const compactChunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_parent',
      messages: [
        { role: 'system', content: 'system instructions' },
        { role: 'user', content: '<compacted-summary>\nok_3\n</compacted-summary>' },
        // Retained assistant message from Turn 1 (`ok_1`) whose anchor matches `lastSyncedAnchor`:
        { role: 'assistant', content: [{ type: 'text', text: 'ok_1' }] },
        { role: 'user', content: '压缩后的下一步开发指令' },
      ],
    })) {
      compactChunks.push(ch)
    }
    await new Promise(r => setTimeout(r, 40))
    assert.equal(turnPayloads[3].chatId, 'chat_gen_1', 'Post-compaction turn must keep reusing existing Gemini chat')
    assert.doesNotMatch(turnPayloads[3].text, /<compacted-summary>/, 'Post-compaction reused turn must not resend summary')
    assert.doesNotMatch(turnPayloads[3].text, /ok_1/, 'Post-compaction reused turn must not resend retained tail')
    assert.match(turnPayloads[3].text, /压缩后的下一步开发指令/)
    assert.equal(deletedChats.length, 0, 'Pre-compaction Gemini chat must not be deleted')
    assert.equal(compactChunks.at(-1).replayState.response.geminiChatId, 'chat_gen_1')
    assert.equal(compactChunks.at(-1).replayState.response.syncedCount, 5)
    assert.ok(compactChunks.at(-1).replayState.response.compactionHash)

    // 3c. Unbound session compaction NEVER spins up a silent background chat; falls back in-memory.
    const countBeforeUnbound = turnPayloads.length
    const unboundCompactChunks = []
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_unbound_never_started',
      purpose: 'compaction',
      messages: [
        { role: 'user', content: '离线会话历史需求' },
        { role: 'assistant', content: [{ type: 'text', text: '已完成初步设计' }] },
      ],
    })) {
      unboundCompactChunks.push(ch)
    }
    assert.equal(turnPayloads.length, countBeforeUnbound, 'Unbound compaction must never open a background Gemini chat')
    const unboundSummary = unboundCompactChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.match(unboundSummary, /离线会话历史需求/)

    // 4. Canonical BuiltinLlmFailureCode classification
    assert.equal(classifyGeminiFailureCode('当前 5 小时额度已用完，请稍后重试'), 'QUOTA')
    assert.equal(classifyGeminiFailureCode('Gemini 已退出登录。请显示 Gemini 窗口重新登录。'), 'AUTH')
    assert.equal(classifyGeminiFailureCode('Too many requests (rate limit)'), 'RATE_LIMIT')
    assert.equal(classifyGeminiFailureCode('Context window exceeded'), 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(classifyGeminiFailureCode('等待响应超时'), 'TIMEOUT')
    assert.equal(classifyGeminiFailureCode('与守护进程 XPC 连接已断开'), 'TRANSPORT')
    assert.equal(classifyGeminiFailureCode('未知内部异常'), 'SERVER')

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
