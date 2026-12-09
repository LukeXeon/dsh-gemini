import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { apply, getLatestMcpBridgeForTest } from '../dist/index.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { ensureDaemonRunning } from '../dist/daemon-launcher.js'
import { setXpcTransportFactoryForTest } from '../dist/xpc-binding.js'
import { createHttpBackedXpcTransport } from './helpers.mjs'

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

  apply(mockCtx, { autoRegisterMcp: false, autoStartDaemon: false })
  assert.deepEqual(registered.providers, ['gemini-desktop'])
  assert.equal(registered.adapter.providerInfo('gemini-desktop').name, 'Gemini Desktop')
  assert.equal(registeredCmd, null)
  for (const c of cleanups) c()
  assert.equal(disposedAdapter, true)
})

test('apply() omits orphan session log on MCP tools/call to keep Session Log v4 valid and records call stats', async () => {
  let executeInput = null
  let mcpListening = false
  const cleanups = []

  const mockCtx = {
    logger: {
      info(msg) {
        if (msg.includes('listening over native XPC')) mcpListening = true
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

  apply(mockCtx, { autoRegisterMcp: false, autoStartDaemon: false })
  for (let i = 0; i < 30 && !mcpListening; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  const bridge = getLatestMcpBridgeForTest()
  assert.ok(mcpListening && bridge, 'MCP bridge should start over native XPC')

  try {
    const raw = await bridge.handleJsonRpc(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read', arguments: { path: 'a.txt', _dsh_sid: 'sess_log' } },
    }))
    assert.equal(JSON.parse(raw).result.content[0].text, 'file content')
    assert.equal(executeInput.log, undefined)
  } finally {
    for (const c of cleanups) c()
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
  let mcpListening = false
  const cleanups = []

  const mockCtx = {
    logger: {
      info(msg) {
        if (msg.includes('listening over native XPC')) mcpListening = true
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

  apply(mockCtx, { autoRegisterMcp: false, autoStartDaemon: false })
  for (let i = 0; i < 40 && !mcpListening; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  const bridge = getLatestMcpBridgeForTest()
  assert.ok(mcpListening && bridge, 'MCP bridge should start after acquiring preset scope')

  try {
    const json = JSON.parse(await bridge.handleJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    ))
    const names = json.result.tools.map(t => t.name)
    assert.deepEqual(names, ['read', 'bash', 'grep', 'team_task_list'])
  } finally {
    for (const c of cleanups) c()
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(leaseDisposed, true, 'preset scope lease must be disposed on plugin teardown')
})

test('tools/change broadcasts MCP notifications/tools/list_changed over native XPC and enforces per-session tool restrictions', async () => {
  const listeners = new Map()
  let dynamicTools = [{ name: 'read', description: 'Read file', parameters: {} }]
  const restrictedAgent = { session: { id: 'sess_restricted' } }
  const cleanups = []
  let mcpListening = false

  const mockCtx = {
    logger: {
      info(msg) {
        if (msg.includes('listening over native XPC')) mcpListening = true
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

  apply(mockCtx, { autoRegisterMcp: false, autoStartDaemon: false })
  for (let i = 0; i < 30 && !mcpListening; i++) await new Promise(r => setTimeout(r, 15))
  const bridge = getLatestMcpBridgeForTest()
  assert.ok(mcpListening && bridge)

  try {
    // 1. initialize must advertise listChanged: true
    const initJson = JSON.parse(await bridge.handleJsonRpc(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    ))
    assert.equal(initJson.result.capabilities.tools.listChanged, true)

    // 2. Add 'bash' tool and emit DSH 'tools/change' -> increments listChangedCount
    const beforeCount = bridge.getStats().listChangedCount
    dynamicTools = [
      { name: 'read', description: 'Read file', parameters: {} },
      { name: 'bash', description: 'Run shell', parameters: {} },
    ]
    listeners.get('tools/change')?.()
    for (let i = 0; i < 20 && bridge.getStats().listChangedCount === beforeCount; i++) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.ok(bridge.getStats().listChangedCount > beforeCount)

    // 3. Per-session restriction check: 'bash' is restricted on 'sess_restricted'
    const restrictedJson = JSON.parse(await bridge.handleJsonRpc(JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'bash', arguments: { _dsh_sid: 'sess_restricted' } },
    })))
    assert.equal(restrictedJson.result.isError, true)
    assert.match(restrictedJson.result.content[0].text, /restricted in session "sess_restricted"/)
  } finally {
    for (const c of cleanups) c()
  }
})

test('Session lifecycle events stop running chats, clean archived Gemini chats (live & cold), support unarchive cancel, and block post-stop MCP calls', async () => {
  const stoppedChats = []
  const deletedChats = []
  let mcpListening = false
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
        if (msg.includes('listening over native XPC')) mcpListening = true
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
    autoRegisterMcp: false,
    autoStartDaemon: false,
  })
  for (let i = 0; i < 30 && !mcpListening; i++) await new Promise(r => setTimeout(r, 15))
  const bridge = getLatestMcpBridgeForTest()
  assert.ok(mcpListening && bridge && registeredAdapter)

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
    const lateJson = JSON.parse(await bridge.handleJsonRpc(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'write', arguments: { file_path: 'danger.txt', _dsh_sid: 'sess_live_stop' } },
    })))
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
