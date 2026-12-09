import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { Config } from '../dist/index.js'
import { DaemonClient } from '../dist/daemon-client.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import { TokenUsageTracker } from '../dist/tokenizer.js'
import { loadNativeXpcBinding } from '../dist/xpc-binding.js'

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

test('TokenUsageTracker.reset clears counters and McpBridgeServer.getStats exposes toolNames', async () => {
  const tracker = new TokenUsageTracker()
  tracker.record({ inputTokens: 120, cacheReadTokens: 80, outputTokens: 50, reasoningTokens: 20, totalTokens: 250 })
  assert.equal(tracker.getStats().turns, 1)
  assert.equal(tracker.getStats().totalTokens, 250)
  tracker.reset()
  assert.equal(tracker.getStats().turns, 0)
  assert.equal(tracker.getStats().totalTokens, 0)
  assert.equal(tracker.getStats().lastTurn, null)

  const srv = new McpBridgeServer({
    listTools: () => [
      { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } },
      { name: 'edit', description: 'Edit file', inputSchema: { type: 'object', properties: {} } },
    ],
    executeTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  })
  assert.deepEqual(srv.getStats().toolNames, ['read', 'edit'])
})

test('Config exports both native Schemastery AST for cordis_inspect and Standard Schema v1 validation', () => {
  // 1. Native Schemastery AST protocol checked by @deepseek-ai/dsh-app-boot isNativeConfigSchema()
  assert.equal(Config[Symbol.for('schemastery')], true)
  assert.equal(Config.type, 'object')
  assert.ok(Config.dict)
  assert.equal(Config.dict.provider[Symbol.for('schemastery')], true)
  assert.equal(Config.dict.provider.type, 'string')
  assert.equal(Config.dict.cleanupChatOnArchive.meta.default, true)

  // 2. Standard Schema v1 runtime validation used by Cordis resolveConfig()
  assert.equal(Config['~standard'].version, 1)
  const defaults = Config['~standard'].validate(undefined)
  assert.equal(defaults.issues, undefined)
  assert.equal(defaults.value.provider, 'gemini-desktop')
  assert.equal(defaults.value.cleanupChatOnArchive, true)

  const badProvider = Config['~standard'].validate({ provider: '   ' })
  assert.ok(Array.isArray(badProvider.issues) && badProvider.issues.length === 1)
  assert.deepEqual(badProvider.issues[0].path, ['provider'])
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
