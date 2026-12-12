import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { apply } from '../dist/index.js'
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
  assert.equal(registered.adapter.providerInfo('gemini-desktop').name, 'DeepGemini')
  assert.equal(registeredCmd, null)
  for (const c of cleanups) c()
  assert.equal(disposedAdapter, true)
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

  let negotiatedToken = null
  const baseTransport = createHttpBackedXpcTransport(`http://127.0.0.1:${daemonPort}`)
  setXpcTransportFactoryForTest(() => ({
    ...baseTransport,
    async request(method, payloadJson, timeoutMs) {
      if (method === 'health') return JSON.stringify({ mcpConfig: { registered: true, configuredUrl: registeredMcpUrl } })
      if (method === 'mcp_register') {
        const parsed = payloadJson ? JSON.parse(payloadJson) : {}
        negotiatedToken = parsed.token
        return JSON.stringify({ changed: false, restarted: false })
      }
      return await baseTransport.request(method, payloadJson, timeoutMs)
    },
  }))
  apply(mockCtx, {
    autoRegisterMcp: true,
    autoStartDaemon: false,
  })
  for (let i = 0; i < 30 && (!registeredMcpUrl || !negotiatedToken); i++) await new Promise(r => setTimeout(r, 15))
  assert.ok(registeredMcpUrl && registeredAdapter && negotiatedToken)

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
    for (let i = 0; i < 100 && (!holdSse || registeredAdapter.getKnownChatId('sess_live_stop') !== 'chat_live_stop'); i++) {
      await new Promise(r => setTimeout(r, 15))
    }
    listeners.get('workspace/session-stop')?.({ sessionId: 'sess_live_stop' })
    await liveTurn
    await new Promise(r => setTimeout(r, 30))
    assert.ok(stoppedChats.includes('chat_live_stop'))

    // Late cloud MCP call arriving for stopped session must be rejected without touching ctx.tools.execute
    const lateRes = await fetch(registeredMcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${negotiatedToken}`, 'content-type': 'application/json' },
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

test('WebServer /deepgemini/status route and client.js composer dock slot integrate cleanly without leaking secrets', async () => {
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
        if (route.path === '/deepgemini/status') registeredRoute = route
        return () => {
          if (registeredRoute === route) registeredRoute = null
        }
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

  let statusNegotiatedToken = null
  const statusTransport = createHttpBackedXpcTransport(`http://127.0.0.1:${daemonPort}`)
  setXpcTransportFactoryForTest(() => ({
    ...statusTransport,
    async request(method, payloadJson, timeoutMs) {
      if (method === 'mcp_register') {
        const parsed = payloadJson ? JSON.parse(payloadJson) : {}
        statusNegotiatedToken = parsed.token
        return JSON.stringify({ changed: false, restarted: false })
      }
      return await statusTransport.request(method, payloadJson, timeoutMs)
    },
  }))
  apply(mockCtx, {
    autoRegisterMcp: true,
    autoStartDaemon: false,
  })
  for (let i = 0; i < 30 && !statusNegotiatedToken; i++) await new Promise(r => setTimeout(r, 15))

  try {
    assert.ok(registeredRoute, '/deepgemini/status route must be registered on webServer')
    assert.equal(registeredRoute.auth, 'required')
    assert.equal(registeredRoute.path, '/deepgemini/status')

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
    assert.ok(statusNegotiatedToken && !bodyStr.includes(statusNegotiatedToken), 'Status route must never leak MCP bearer token')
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
    assert.equal(loadedModule.id, 'deepgemini')

    const clientPlugin = loadedModule.factory((id) => {
      assert.equal(id, 'react')
      return fakeReact
    })
    const slotRegs = new Map()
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
          assert.ok(
            target === 'conversation.composer.dock' || target === 'shell.quota-notice',
            `Unexpected slot target: ${target}`,
          )
          cb()
        },
        register(spec, component) {
          slotRegs.set(spec.name, { spec, component })
        },
      },
    })
    assert.equal(slotRegs.get('conversation.composer.dock')?.spec.id, 'deepgemini-status')
    assert.equal(slotRegs.get('shell.quota-notice')?.spec.id, 'deepgemini-quota-notice')
    assert.equal(typeof slotRegs.get('shell.quota-notice')?.spec.select, 'function')
    assert.deepEqual(localeRegs, ['deepgemini:en', 'deepgemini:zh'])

    // Verify SSE negotiation on `/deepgemini/status` when Accept: text/event-stream is sent
    let sseCode = 0
    let sseChunks = ''
    let sseCloseCb = null
    await registeredRoute.handler(
      { method: 'GET', headers: { accept: 'text/event-stream' } },
      {
        writableEnded: false,
        destroyed: false,
        writeHead(code) { sseCode = code },
        write(chunk) { sseChunks += String(chunk ?? '') },
        end() {},
        on(ev, cb) { if (ev === 'close') sseCloseCb = cb },
      },
    )
    sseCloseCb?.()
    assert.equal(sseCode, 200)
    assert.match(sseChunks, /^data: \{/)
    assert.ok(!sseChunks.includes(statusNegotiatedToken))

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
    assert.ok(loadedModule && loadedModule.id === 'deepgemini')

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
      useCallback(fn) {
        currentHooks.push('useCallback')
        return fn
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
    class MockLocaleRuntime {
      constructor() {
        this._snap = { locale: 'zh-CN' }
      }
      subscribe(_listener) {
        assert.ok(this instanceof MockLocaleRuntime, 'locale.subscribe must preserve class receiver binding')
        return () => {}
      }
      snapshot() {
        assert.ok(this instanceof MockLocaleRuntime, 'locale.snapshot must preserve class receiver binding')
        return this._snap
      }
    }
    const localeInstance = new MockLocaleRuntime()
    pluginDef.apply({
      get: k => (k === 'locale' ? localeInstance : undefined),
      effect: fn => fn(),
      slots: {
        inject(_slot, fn) {
          return fn()
        },
        register(meta, comp) {
          if (meta && meta.name === 'conversation.composer.dock') {
            registeredComp = comp
          }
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

    // Render 2: after `/deepgemini/status` resolves (`status !== null` -> renders pill)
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

    // Render 3: open popover and verify native DSH styling, CSS anchor positioning, expand button, and clean copy
    stateValues[0] = {
      provider: 'gemini-desktop',
      defaultProvider: 'gemini-desktop',
      online: true,
      phase: 'ready',
      accountTier: 'Ultra',
      currentModel: 'Gemini 3.1 Pro',
      mcpConnected: true,
      toolCount: 18,
      totalCalls: 42,
      activeSessions: 2,
      quotaPools: [{ kind: 'fiveHour', percentRemaining: 85, resetText: 'Resets in 3h' }],
    }
    stateValues[1] = 'popover'
    const opened = renderWithProps()
    const serialize = (node) => {
      if (node == null || typeof node === 'boolean') return ''
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) return node.map(serialize).join(' ')
      return serialize(node.children)
    }
    const findNode = (node, pred) => {
      if (!node || typeof node !== 'object') return null
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findNode(item, pred)
          if (hit) return hit
        }
        return null
      }
      if (pred(node)) return node
      return findNode(node.children, pred)
    }
    const styleNode = opened.tree.children.find(c => c && c.type === 'style')
    const cssText = styleNode ? serialize(styleNode) : ''
    assert.ok(cssText.includes('anchor-name:--deepgemini-status'), 'Should anchor pill via CSS Anchor Positioning')
    assert.ok(cssText.includes('position-anchor:--deepgemini-status'), 'Popover should bind to pill anchor without frame-1 jump')
    assert.ok(cssText.includes('var(--dsw-specific-menu)'), 'Popover should match DSH native menu surface token')
    assert.ok(cssText.includes('var(--dsw-elevation-prominent)'), 'Popover should match DSH native prominent elevation shadow')

    const portalNode = opened.tree.children[opened.tree.children.length - 1]
    const dialogNode = portalNode && portalNode.children ? portalNode.children[0] : portalNode
    assert.equal(dialogNode.props.role, 'dialog')
    assert.equal(dialogNode.props.style, undefined, 'Should not set stale left:16px inline coordinates before measurement')
    const expandBtn = findNode(dialogNode, n => n.type === 'button' && n.props?.['data-deepgemini-expand'] === 'true')
    assert.ok(expandBtn, 'Popover header should render an expand button next to Gemini title')
    const dialogText = serialize(dialogNode)
    assert.ok(dialogText.includes('85%'), 'Popover should display quota percentage')
    assert.ok(dialogText.includes('Gemini 3.1 Pro'), 'Popover should display active model')
    assert.ok(!dialogText.includes('MCP'), 'Popover should not expose confusing internal MCP bridge jargon')
    assert.ok(!dialogText.includes('驱动状态'), 'Popover should not expose internal driver phase jargon')
    assert.ok(!dialogText.includes('并发活跃会话'), 'Popover should not expose internal AX slice jargon')

    // Render 4: expand into in-tab framed iframe modal and verify collapse/close controls
    stateValues[1] = 'expanded'
    stateValues[2] = 'open'
    stateValues[4] = '/deepgemini/ui/?embed=1&theme=dark'
    const expandedRender = renderWithProps()
    const modalPortal = expandedRender.tree.children[expandedRender.tree.children.length - 1]
    const modalRoot = modalPortal && modalPortal.children ? modalPortal.children[0] : modalPortal
    assert.equal(modalRoot.props['data-deepgemini-modal'], 'true')
    const iframeNode = findNode(modalRoot, n => n.type === 'iframe')
    assert.ok(iframeNode, 'Expanded modal should render an iframe')
    assert.equal(iframeNode.props.src, '/deepgemini/ui/?embed=1&theme=dark')
    assert.ok(
      findNode(modalRoot, n => n.type === 'button' && n.props?.['data-deepgemini-collapse'] === 'true'),
      'Expanded modal outer frame should provide a collapse button',
    )
    assert.ok(
      findNode(modalRoot, n => n.type === 'button' && n.props?.['data-deepgemini-close'] === 'true'),
      'Expanded modal outer frame should provide a close button',
    )
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('apply() registers /deepgemini/status inside webServer inject scope effect and disposes when that scope unloads', () => {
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
    assert.equal(registered, 3, 'Status + Web UI routes should be registered via webCtx.effect')
    assert.equal(disposed, 0)
    webScopeEffectCleanup?.()
    assert.equal(disposed, 3, 'Disposing webServer inject scope must dispose all registered routes')
  } finally {
    rootEffectCleanup?.()
  }
})
