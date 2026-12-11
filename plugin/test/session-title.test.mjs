import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir } from 'node:fs/promises'
import { apply, Config } from '../dist/index.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { GeminiDesktopAdapter, TurnBridgeRegistry, deriveFallbackSessionTitle, extractCleanGeminiSidebarTitle } from '../dist/adapter.js'
import { setXpcTransportFactoryForTest } from '../dist/xpc-binding.js'
import { createHttpBackedXpcTransport } from './helpers.mjs'

test('Native Gemini.app sidebar session-title sync: live SSE chatTitle, post-Done sidebar rename polling, late session backfill respecting user pins, and smart local fallback', async () => {
  // 0. Zero extra user Config knobs; busy-path compaction bundles exist in dist/ while titles stay sidebar-native
  const distFiles = await readdir(new URL('../dist/', import.meta.url))
  assert.ok(distFiles.includes('aux-llm.js'), 'aux-llm.js must be built for busy-path compaction')
  assert.ok(distFiles.includes('opencode-free.js'), 'opencode-free.js must be built for busy-path compaction')
  assert.ok(distFiles.includes('local-compactor.js'), 'local-compactor.js must be built for local compaction fallback')
  assert.deepEqual(
    Object.keys(Config.dict ?? {}).sort(),
    [],
    'Plugin Config must remain strictly free of extra user-config knobs',
  )

  // 1. Sidebar title cleaner rejects raw `<dsh-turn ...>` prompt headers & placeholders, keeps real Gemini titles
  assert.equal(extractCleanGeminiSidebarTitle('<dsh-turn sid="session-123" turn="abc" mcp="dsh" /> 你好'), undefined)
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
          chatTitle: '<dsh-turn sid="sess_sse" turn="1" mcp="dsh" /> 原始未改名标题',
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
        chatsState.set('chat_post_1', '<dsh-turn sid="sess_post" turn="1" mcp="dsh" /> 你好')
        send({ type: 'started', chatId: 'chat_post_1', turnId: payload.turnId ?? 2 })
        send({
          type: 'done',
          chatId: 'chat_post_1',
          turnId: payload.turnId ?? 2,
          chatTitle: '<dsh-turn sid="sess_post" turn="1" mcp="dsh" /> 你好',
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
        chatsState.set('chat_late_1', '<dsh-turn sid="sess_late" turn="1" mcp="dsh" /> 长耗时任务')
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
        titleTurnStartGraceMs: 120,
        titleMaxWaitMs: 250,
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
      sess_subagent: [
        { type: 'user/message', seq: 10, data: { role: 'user', content: '子代理委托任务', source: { kind: 'agent-message' } } },
        { type: 'user/message', seq: 11, data: { role: 'user', content: 'AGENTS.md', source: { kind: 'agent-instructions' } } },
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

      // Subagent sessions without any human `user/message` (`source.kind === 'user'`) must NEVER
      // receive a provider `session/title` citing non-human seqs (causes V4 SessionFormatError).
      for await (const _ of capturedAdapter.stream({
        provider: 'gemini-desktop',
        model: 'Carbon',
        sessionId: 'sess_subagent',
        messages: [{ role: 'user', content: '子代理委托任务' }],
      })) {
        // drain
      }
      const subagentTitles = sessionLogs.sess_subagent.filter(e => e.type === 'session/title')
      assert.equal(subagentTitles.length, 0)
    } finally {
      setXpcTransportFactoryForTest(null)
      effectCleanup?.()
    }

    // 3d. Unknown auxiliary purpose runs in an isolated ephemeral Gemini chat instead of failing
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
    assert.equal(unknownAux.at(-1).reason.kind, 'stop')
    assert.ok(unknownAux.some(ch => ch.type === 'text-delta' && ch.text.length > 0))
  } finally {
    await new Promise(resolve => mockDaemon.close(resolve))
  }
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
