import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, readdir } from 'node:fs/promises'
import { defaultConnectorName } from '../dist/installation.js'
import { apply, Config } from '../dist/index.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { ensureDaemonRunning } from '../dist/daemon-launcher.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import { TokenUsageTracker } from '../dist/tokenizer.js'
import { DEFAULT_XPC_SERVICE_NAME, loadNativeXpcBinding, setXpcTransportFactoryForTest } from '../dist/xpc-binding.js'
import { createHttpBackedXpcTransport, createMcpCaptureXpcTransport } from './helpers.mjs'

test('Native macOS XPC N-API addon loads cleanly and completes real anonymous XPC RPC + stream round-trip', async () => {
  const binding = loadNativeXpcBinding()
  assert.equal(binding.defaultXpcServiceName(), DEFAULT_XPC_SERVICE_NAME)
  const ok = await binding.selfTestAnonymousXpc()
  assert.equal(ok, true)
})

test('DaemonClient XPC transport handles RPC, streaming events, and AbortSignal instant stream close', async () => {
  let streamClosed = false
  let resolveSecond = null
  const client = new DaemonClient({
    serviceName: 'io.deepgemini.daemon.xpc.unit',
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
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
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

test('Config exports zero-knob native Schemastery AST for cordis_inspect and Standard Schema v1 validation', () => {
  // 1. Native Schemastery AST protocol checked by @deepseek-ai/dsh-app-boot isNativeConfigSchema()
  // Strict zero-configuration contract: zero user-facing config fields in Config.dict.
  assert.equal(Config[Symbol.for('schemastery')], true)
  assert.equal(Config.type, 'object')
  assert.deepEqual(Config.dict, {})

  // 2. Standard Schema v1 runtime validation used by Cordis resolveConfig()
  assert.equal(Config['~standard'].version, 1)
  const defaults = Config['~standard'].validate(undefined)
  assert.equal(defaults.issues, undefined)
  assert.equal(defaults.value.provider, 'gemini-desktop')
  assert.equal(defaults.value.mcpServerName, defaultConnectorName())
  assert.equal(defaults.value.cleanupChatOnArchive, true)
  assert.equal(defaults.value.autoRegisterMcp, true)

  const badInput = Config['~standard'].validate('not-an-object')
  assert.ok(Array.isArray(badInput.issues) && badInput.issues.length === 1)
})

test('Plugin manifest declares darwin-only bundle platform and ships package README.md for Plugin Manager detail page', async () => {
  const pkgPath = new URL('../../package.json', import.meta.url)
  const readmePath = new URL('../../README.md', import.meta.url)
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  assert.equal(pkg.name, 'deepgemini')
  assert.notEqual(pkg.private, true)
  assert.equal(pkg.engines?.node, '>=24.9.0')
  assert.equal(pkg.scripts?.prepare, pkg.scripts.build)
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['./client'], './plugin/client.js')
  assert.ok(pkg.files.includes('plugin/native/deepgemini-daemon'))
  assert.deepEqual(pkg.dsh?.bundle?.platforms, ['darwin'])
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('README.md'))
  const readme = (await readFile(readmePath, 'utf8')).trim()
  assert.ok(readme.length > 100, 'README.md must contain non-empty documentation')
})

test('apply() negotiates ephemeral loopback port + in-memory token over XPC and auto-re-registers after daemon restart', async () => {
  let telemetryCalls = 0
  let simulateDaemonRestart = false
  const capture = createMcpCaptureXpcTransport({
    telemetry: (_payload, regs) => {
      telemetryCalls++
      if (simulateDaemonRestart) {
        simulateDaemonRestart = false
        return { ok: true, resetEpoch: 0, mcpPeerRegistered: false }
      }
      return { ok: true, resetEpoch: 0, mcpPeerRegistered: regs.length > 0 }
    },
  })

  const cleanups = []
  const mockCtx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    llm: { registerAdapter: () => () => {} },
    agents: { get: () => undefined },
    tools: {
      getAll: () => [
        { name: 'read', description: 'Read file', parameters: {} },
        { name: 'web_fetch', description: 'Fetch URL', parameters: {} },
        { name: 'web_search', description: 'DSH web search (must not be exposed to Gemini)', parameters: {} },
      ],
      execute: async () => ({ results: [{ result: { content: [{ type: 'text', text: 'ok' }] } }] }),
    },
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
      return () => c?.()
    },
    emit() {},
  }

  setXpcTransportFactoryForTest(() => capture.transport)
  apply(mockCtx, { autoStartDaemon: false, autoRegisterMcp: true })

  try {
    for (let i = 0; i < 40 && capture.registrations.length === 0; i++) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(capture.registrations.length, 1)
    const first = capture.registrations[0]
    assert.match(first.serverUrl, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    assert.equal(typeof first.token, 'string')
    assert.equal(first.token.length, 48, 'in-memory token should be 192-bit (48 hex chars)')

    // Verify the live bridge actually authenticates with the negotiated in-memory token
    const unauth = await fetch(first.serverUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal(unauth.status, 401)

    const toolsListRes = await fetch(first.serverUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${first.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }),
    })
    assert.equal(toolsListRes.status, 200)
    const toolsListJson = await toolsListRes.json()
    const listedToolNames = toolsListJson.result.tools.map(t => t.name)
    assert.ok(listedToolNames.includes('read'))
    assert.ok(listedToolNames.includes('web_fetch'))
    assert.ok(!listedToolNames.includes('web_search'), 'web_search must never be exposed to Gemini MCP')

    // Simulate daemon restart: next telemetry push returns mcpPeerRegistered: false -> plugin re-registers
    simulateDaemonRestart = true
    const authed = await fetch(first.serverUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${first.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read', arguments: { path: 'a.txt' } },
      }),
    })
    assert.equal(authed.status, 200)

    for (let i = 0; i < 40 && capture.registrations.length < 2; i++) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.ok(telemetryCalls >= 1)
    assert.equal(capture.registrations.length, 2, 'plugin must re-register MCP when daemon reports mcpPeerRegistered=false')
    assert.equal(capture.registrations[1].serverUrl, first.serverUrl)
    assert.equal(capture.registrations[1].token, first.token)
  } finally {
    setXpcTransportFactoryForTest(null)
    for (const c of cleanups) c()
    await new Promise(r => setTimeout(r, 20))
  }
})
