import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../dist/index.js'
import { DeepGeminiAdapter, TurnBridgeRegistry } from '../dist/adapter.js'
import { SessionSyncStore } from '../dist/session-sync.js'
import { setXpcTransportFactoryForTest } from '../dist/xpc-binding.js'
import { createMcpCaptureXpcTransport } from './helpers.mjs'

function createMockDaemon(overrides = {}) {
  return {
    xpcServiceName: 'io.deepgemini.daemon.xpc.test',
    listModels: async () => ({ models: ['Carbon', 'Pro'], currentModel: 'Carbon' }),
    listChats: async () => [],
    stopTurn: async () => ({ stopped: true, submitted: false }),
    stopChat: async () => true,
    deleteChat: async () => true,
    pressCard: async () => true,
    sendTurnStream: async function* () {},
    ...overrides,
  }
}

async function drain(adapter, options) {
  const chunks = []
  for await (const c of adapter.stream(options)) chunks.push(c)
  return chunks
}

test('L0: pre-step compaction interrupts parked Gemini turn with non-error compaction reason and compacts in-thread', async () => {
  const registry = new TurnBridgeRegistry()
  let releaseStream
  let turnCount = 0
  const stoppedTurnIds = []
  const seenPayloads = []
  const daemon = createMockDaemon({
    stopTurn: async (turnId) => {
      stoppedTurnIds.push(turnId)
      return { submitted: true, chatId: 'chat_l0' }
    },
    sendTurnStream: async function* (payload, signal) {
      turnCount += 1
      seenPayloads.push(payload)
      if (turnCount === 1) {
        yield { type: 'started', chatId: 'chat_l0' }
        yield { type: 'observation', chatId: 'chat_l0', steps: [], markdown: '' }
        await new Promise((resolve) => {
          releaseStream = resolve
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        if (!signal?.aborted) {
          yield { type: 'done', chatId: 'chat_l0', markdown: 'finished', reason: 'completed' }
        }
        return
      }
      yield { type: 'started', chatId: 'chat_l0' }
      yield { type: 'done', chatId: 'chat_l0', markdown: 'In-thread Gemini compaction summary', reason: 'completed' }
    },
  })

  const adapter = new DeepGeminiAdapter(daemon, registry, () => undefined, 'dsh')
  const step1 = drain(adapter, {
    provider: 'deepgemini',
    model: 'Carbon',
    sessionId: 'sess_l0',
    messages: [{ role: 'user', content: 'run tool' }],
  })

  await new Promise(r => setTimeout(r, 25))
  const mcpPromise = registry.dispatchMcpToolCall('sess_l0', 'read', { file_path: 'a.ts' }, undefined, registry.getTurn('sess_l0').turnNonce)
  const step1Chunks = await step1
  assert.equal(step1Chunks.at(-1).reason.kind, 'tool-calls')
  assert.equal(registry.getTurn('sess_l0')?.isParked, true)

  // Now run compaction while the turn is parked and holding session:sess_l0 mutex:
  // it must interrupt the parked turn cleanly (non-error compaction cancel) and compact in-thread on chat_l0.
  const startedAt = Date.now()
  const compactChunks = await drain(adapter, {
    provider: 'deepgemini',
    model: 'Carbon',
    sessionId: 'sess_l0',
    purpose: 'compaction',
    messages: [
      { role: 'user', content: 'run tool' },
      { role: 'assistant', content: 'calling read' },
    ],
  })
  const elapsedMs = Date.now() - startedAt
  assert.ok(elapsedMs < 1000, `compaction must not deadlock on parked turn mutex (took ${elapsedMs}ms)`)
  assert.equal(compactChunks.at(-1).reason.kind, 'stop')
  const compactText = compactChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(compactText, /In-thread Gemini compaction summary/)
  assert.match(compactText, /### 完整历史归档（按需回查）/)
  assert.match(compactText, /deepgemini-compaction\/sess_l0\/compact-/)
  assert.equal(stoppedTurnIds.length, 1, 'parked Gemini turn must be stopped before compaction')
  assert.equal(seenPayloads.length, 2, 'compaction must run directly on Gemini after interrupting parked turn')
  assert.equal(seenPayloads[1].chatId, 'chat_l0')
  assert.equal(registry.getTurn('sess_l0'), undefined, 'parked turn must be cleared from registry')
  const mcpRes = await mcpPromise
  assert.equal(mcpRes.isError, true, 'wire MCP call is still settled with isError=true')
  assert.equal(mcpRes.nonErrorCancelReason, 'compaction', 'compaction interrupt must be tagged as non-error cancel')
  releaseStream?.()
})

test('L1: daemon stream ending without done emits TRANSPORT error; teardown during nextEvent emits aborted', async () => {
  // Sub-case A: daemon stream ends without `done`
  {
    const registry = new TurnBridgeRegistry()
    const daemon = createMockDaemon({
      sendTurnStream: async function* () {
        yield { type: 'started', chatId: 'chat_l1a' }
        yield { type: 'observation', chatId: 'chat_l1a', steps: [], markdown: 'partial truncated answer' }
        // Stream terminates without `done` (e.g. daemon crashed / XPC dropped)
      },
    })
    const adapter = new DeepGeminiAdapter(daemon, registry, () => undefined, 'dsh')
    const chunks = await drain(adapter, {
      provider: 'deepgemini',
      model: 'Carbon',
      sessionId: 'sess_l1a',
      messages: [{ role: 'user', content: 'hello' }],
    })
    const finish = chunks.at(-1)
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'TRANSPORT')
  }

  // Sub-case B: external teardown (`abortTurn`) while adapter is awaiting `nextEvent()`
  {
    const registry = new TurnBridgeRegistry()
    const daemon = createMockDaemon({
      sendTurnStream: async function* (_payload, signal) {
        yield { type: 'started', chatId: 'chat_l1b' }
        await new Promise((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    })
    const adapter = new DeepGeminiAdapter(daemon, registry, () => undefined, 'dsh')
    const streamPromise = drain(adapter, {
      provider: 'deepgemini',
      model: 'Carbon',
      sessionId: 'sess_l1b',
      messages: [{ role: 'user', content: 'wait forever' }],
    })
    await new Promise(r => setTimeout(r, 25))
    assert.ok(registry.getTurn('sess_l1b'))
    registry.abortTurn('sess_l1b')
    const chunks = await streamPromise
    const finish = chunks.at(-1)
    assert.equal(finish.reason.kind, 'aborted')
  }
})

test('L2: turn epoch (_dsh_turn) rejects stale MCP calls from previous turn while accepting current turn', async () => {
  const warns = []
  const debugs = []
  const registry = new TurnBridgeRegistry({
    warn: msg => warns.push(msg),
    debug: msg => debugs.push(msg),
  })
  const sentPrompts = []
  let turnSeq = 0
  const daemon = createMockDaemon({
    sendTurnStream: async function* (payload, signal) {
      sentPrompts.push(payload.text)
      const idx = ++turnSeq
      yield { type: 'started', chatId: 'chat_l2' }
      yield { type: 'observation', chatId: 'chat_l2', steps: [], markdown: '' }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, idx === 1 ? 5_000 : 120)
        signal?.addEventListener('abort', () => {
          clearTimeout(t)
          resolve()
        }, { once: true })
      })
      if (!signal?.aborted) {
        yield { type: 'done', chatId: 'chat_l2', markdown: 'turn 2 done', reason: 'completed' }
      }
    },
  })

  const adapter = new DeepGeminiAdapter(daemon, registry, () => undefined, 'dsh')

  // Turn 1 parks on a tool call.
  const step1 = drain(adapter, {
    provider: 'deepgemini',
    model: 'Carbon',
    sessionId: 'sess_l2',
    messages: [{ role: 'user', content: 'step 1' }],
  })
  await new Promise(r => setTimeout(r, 25))
  const oldNonce = registry.getTurn('sess_l2')?.turnNonce
  assert.ok(oldNonce && /^[0-9a-f]{24}$/.test(oldNonce), 'turn 1 must have a 96-bit turnNonce')
  assert.match(sentPrompts[0], new RegExp(`^<dsh-turn sid="sess_l2" turn="${oldNonce}" mcp="dsh" \\/>`))

  const call1Promise = registry.dispatchMcpToolCall('sess_l2', 'read', { file_path: 'a.ts' }, undefined, oldNonce)
  const step1Chunks = await step1
  assert.equal(step1Chunks.at(-1).reason.kind, 'tool-calls')

  // Mid-turn model switch disposes Turn 1 and opens Turn 2 with a new turnNonce.
  const step2 = drain(adapter, {
    provider: 'deepgemini',
    model: 'Pro',
    sessionId: 'sess_l2',
    messages: [
      { role: 'user', content: 'step 1' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }], isError: false },
    ],
  })
  await call1Promise
  await new Promise(r => setTimeout(r, 30))
  const newNonce = registry.getTurn('sess_l2')?.turnNonce
  assert.ok(newNonce && newNonce !== oldNonce, 'turn 2 must allocate a distinct turnNonce')

  // Late MCP call carrying Turn 1's stale nonce must be rejected immediately without entering Turn 2!
  const staleRes = await registry.dispatchMcpToolCall('sess_l2', 'bash', { command: 'rm -rf /tmp/x' }, undefined, oldNonce)
  assert.equal(staleRes.isError, true)
  assert.match(staleRes.content[0].text, /Stale turn token/)
  assert.match(staleRes.content[0].text, new RegExp(`expected _dsh_turn="${newNonce}"`))
  assert.equal(warns.length, 1, 'first nonce mismatch in a turn should log warn')
  assert.equal(debugs.length, 0)

  // Second stale call in the same turn logs debug instead of flooding warn.
  const staleRes2 = await registry.dispatchMcpToolCall('sess_l2', 'read', { file_path: 'b.ts' }, undefined, oldNonce)
  assert.equal(staleRes2.isError, true)
  assert.match(staleRes2.content[0].text, new RegExp(`expected _dsh_turn="${newNonce}"`))
  assert.equal(warns.length, 1)
  assert.equal(debugs.length, 1)

  // Turn 2 finishes normally without ever yielding the stale tool call.
  const step2Chunks = await step2
  assert.equal(step2Chunks.at(-1).reason.kind, 'stop')
  assert.equal(step2Chunks.some(c => c.type === 'tool-call-delta'), false)
})

test('L3: mid-turn human steer interrupts parked Gemini turn and delivers steer + tool output via a real user turn', async () => {
  const registry = new TurnBridgeRegistry()
  const sentPrompts = []
  const sentChatIds = []
  const stopCalls = []
  const daemon = createMockDaemon({
    stopTurn: async (turnId) => {
      stopCalls.push(turnId)
      return { stopped: true, submitted: true }
    },
    sendTurnStream: async function* (payload, signal) {
      sentPrompts.push(payload.text)
      sentChatIds.push(payload.chatId)
      yield { type: 'started', chatId: 'chat_l3' }
      yield { type: 'observation', chatId: 'chat_l3', steps: [], markdown: 'Working on original task...' }
      if (sentPrompts.length === 1) {
        await new Promise((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        yield { type: 'done', chatId: 'chat_l3', markdown: 'Working on original task...', reason: 'stopped' }
      } else {
        yield { type: 'done', chatId: 'chat_l3', markdown: 'Switched to plan B as requested.', reason: 'completed' }
      }
    },
  })

  const adapter = new DeepGeminiAdapter(daemon, registry, () => undefined, 'dsh')
  const msg1 = { role: 'user', content: 'Do plan A' }
  const step1 = drain(adapter, {
    provider: 'deepgemini',
    model: 'Carbon',
    sessionId: 'sess_l3',
    messages: [msg1],
  })
  await new Promise(r => setTimeout(r, 25))
  const call1Promise = registry.dispatchMcpToolCall('sess_l3', 'read', { file_path: 'a.ts' }, undefined, registry.getTurn('sess_l3').turnNonce)
  const step1Chunks = await step1
  const toolBlock = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block

  // User steers mid-turn while parked.
  const steerMsg = { role: 'user', content: 'Stop plan A and do plan B instead', source: { kind: 'user', rpcId: 'rpc-steer' } }
  const step2Messages = [
    msg1,
    { role: 'assistant', content: [toolBlock], source: { replayState: step1Chunks.at(-1).replayState } },
    { role: 'tool', toolCallId: toolBlock.id, content: [{ type: 'text', text: 'file contents' }], isError: false },
    steerMsg,
  ]
  const step2Chunks = await drain(adapter, {
    provider: 'deepgemini',
    model: 'Carbon',
    sessionId: 'sess_l3',
    messages: step2Messages,
  })

  const mcpRes = await call1Promise
  assert.equal(mcpRes.isError, true, 'parked MCP call must be cancelled rather than smuggling user steer into 3P tool output')
  assert.equal(stopCalls.length, 1, 'parked Gemini turn must be stopped on direct user steer')
  assert.equal(sentPrompts.length, 2, 'steer must open a real Gemini user turn')
  assert.equal(sentChatIds[1], 'chat_l3', 'interrupted steer turn must reuse the same Gemini chat')
  assert.match(sentPrompts[1], /<dsh-tool-results>/)
  assert.match(sentPrompts[1], /file contents/)
  assert.match(sentPrompts[1], /Stop plan A and do plan B instead/)

  const step2Finish = step2Chunks.at(-1)
  assert.equal(step2Finish.reason.kind, 'stop')
  assert.equal(step2Finish.replayState.response.syncedCount, step2Messages.length + 1)
})

test('L3b: mid-turn context injection (user-approval + runtime-context) interrupts parked turn instead of smuggling <system-reminder> into MCP output', async () => {
  const registry = new TurnBridgeRegistry()
  const sentPrompts = []
  const sentChatIds = []
  const stopCalls = []
  const daemon = createMockDaemon({
    stopTurn: async (turnId) => {
      stopCalls.push(turnId)
      return { stopped: true, submitted: true }
    },
    sendTurnStream: async function* (payload, signal) {
      sentPrompts.push(payload.text)
      sentChatIds.push(payload.chatId)
      yield { type: 'started', chatId: 'chat_l3b' }
      yield { type: 'observation', chatId: 'chat_l3b', steps: [], markdown: 'Running tests...' }
      if (sentPrompts.length === 1) {
        await new Promise((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        yield { type: 'done', chatId: 'chat_l3b', markdown: 'Running tests...', reason: 'stopped' }
      } else {
        yield { type: 'done', chatId: 'chat_l3b', markdown: 'Noted approval policy update and continuing.', reason: 'completed' }
      }
    },
  })

  const adapter = new DeepGeminiAdapter(daemon, registry, () => undefined, 'dsh')
  const msg1 = { role: 'user', content: 'Run full test suite', source: { kind: 'user', rpcId: 'rpc-1' } }
  const step1 = drain(adapter, {
    provider: 'deepgemini',
    model: 'Carbon',
    sessionId: 'sess_l3b',
    messages: [msg1],
  })
  await new Promise(r => setTimeout(r, 25))
  const call1Promise = registry.dispatchMcpToolCall('sess_l3b', 'job_output', { job_id: 'bash-1', wait: false }, undefined, registry.getTurn('sess_l3b').turnNonce)
  const step1Chunks = await step1
  const toolBlock = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block

  // Mid-turn policy change + runtime-context snapshot (exact pattern that previously triggered 3p_tool_sybill_policy).
  const step2Messages = [
    msg1,
    { role: 'assistant', content: [toolBlock], source: { replayState: step1Chunks.at(-1).replayState } },
    { role: 'tool', toolCallId: toolBlock.id, content: [{ type: 'text', text: 'all 104 tests passed' }], isError: false },
    {
      role: 'user',
      content: 'The user changed the approval policy from "ask the user for approval" to "never ask the user for approval".',
      source: { kind: 'user-approval' },
    },
    {
      role: 'user',
      content: '<system-reminder>\nThe following information describes your current session. Approval prompts are disabled.\n</system-reminder>',
      source: { kind: 'runtime-context' },
    },
  ]
  const step2Chunks = await drain(adapter, {
    provider: 'deepgemini',
    model: 'Carbon',
    sessionId: 'sess_l3b',
    messages: step2Messages,
  })

  const mcpRes = await call1Promise
  assert.equal(mcpRes.isError, true, 'parked MCP call must be cancelled so <system-reminder> is never sent in 3P tool output')
  assert.equal(stopCalls.length, 1)
  assert.equal(sentPrompts.length, 2)
  assert.equal(sentChatIds[1], 'chat_l3b')
  assert.match(sentPrompts[1], /<dsh-tool-results>/)
  assert.match(sentPrompts[1], /all 104 tests passed/)
  assert.match(sentPrompts[1], /never ask the user for approval/)
  assert.match(sentPrompts[1], /Approval prompts are disabled/)
  assert.equal(step2Chunks.at(-1).reason.kind, 'stop')
})

test('L4 & L5: model/selection and turn/end abort parked turns immediately; reaper reclaims stale parked turns', async () => {
  const { registrations, transport } = createMcpCaptureXpcTransport({
    stop_turn: () => ({ stopped: true, submitted: true, chatId: 'chat_l45' }),
  })
  let nonce
  transport.openStream = async (_, payload) => {
    nonce = JSON.parse(payload).text.match(/turn="([a-f0-9]+)"/)[1]
    let closed = false
    let wakeClose
    const initial = [
      JSON.stringify({ type: 'started', chatId: 'chat_l45' }),
      JSON.stringify({ type: 'observation', chatId: 'chat_l45', steps: [], markdown: '' }),
    ]
    return {
      async nextEvent() {
        if (initial.length > 0) return initial.shift()
        if (closed) return null
        await new Promise((resolve) => { wakeClose = resolve })
        return null
      },
      close() {
        closed = true
        wakeClose?.()
      },
    }
  }
  setXpcTransportFactoryForTest(() => transport)

  let registeredAdapter
  const listeners = new Map()
  const disposeCallbacks = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    llm: {
      registerAdapter(_providers, adapter) {
        registeredAdapter = adapter
        return () => {}
      },
    },
    agents: { get: () => undefined, list: () => [] },
    tools: {
      getAll: () => [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
      execute: async () => ({ results: [{ callId: 'x', result: { content: [{ type: 'text', text: 'ok' }] } }] }),
    },
    on(event, fn) {
      const arr = listeners.get(event) ?? []
      arr.push(fn)
      listeners.set(event, arr)
      return () => {}
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposeCallbacks.push(cleanup)
      return () => {}
    },
    emit() {},
  }

  try {
    apply(ctx, { autoStartDaemon: false, autoRegisterMcp: true })
    await new Promise(r => setTimeout(r, 80))
    const reg = registrations.at(-1)
    assert.ok(reg?.serverUrl)

    // Start a turn that parks on an MCP call.
    const step1 = drain(registeredAdapter, {
      provider: 'deepgemini',
      model: 'Carbon',
      sessionId: 'sess_l5',
      tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: 'start' }],
    })
    await new Promise(r => setTimeout(r, 40))

    // L6: missing _dsh_sid with undeclared tool must be rejected even with 1 active turn!
    const badRes = await fetch(reg.serverUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${reg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'bash', arguments: { command: 'whoami' } },
      }),
    }).then(r => r.json())
    assert.equal(badRes.result.isError, true)
    assert.match(badRes.result.content[0].text, /Missing _dsh_sid/)

    // Valid call parks the turn.
    const goodCallPromise = fetch(reg.serverUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${reg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read', arguments: { _dsh_sid: 'sess_l5', _dsh_turn: nonce } },
      }),
    }).then(r => r.json())

    const step1Chunks = await step1
    assert.equal(step1Chunks.at(-1).reason.kind, 'tool-calls')

    // Emit `model/selection` event -> parked turn must be aborted immediately (before pre-step compaction!).
    for (const fn of listeners.get('session/event') ?? []) {
      fn({ id: 'sess_l5' }, { type: 'model/selection', data: { provider: 'deepgemini', model: 'Pro' } })
    }
    const abortedCall = await goodCallPromise
    assert.equal(abortedCall.result.isError, true)
    assert.match(abortedCall.result.content[0].text, /turn ended/)

    // Also test `turn/end` reclaiming an orphaned parked turn (L4).
    const step2 = drain(registeredAdapter, {
      provider: 'deepgemini',
      model: 'Pro',
      sessionId: 'sess_l4_end',
      messages: [{ role: 'user', content: 'start 2' }],
    })
    await new Promise(r => setTimeout(r, 40))
    const call2Promise = fetch(reg.serverUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${reg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'read', arguments: { _dsh_sid: 'sess_l4_end', _dsh_turn: nonce } },
      }),
    }).then(r => r.json())
    await step2

    for (const fn of listeners.get('session/event') ?? []) {
      fn({ id: 'sess_l4_end' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'blocked' } } })
    }
    const call2Res = await call2Promise
    assert.equal(call2Res.result.isError, true)
    assert.match(call2Res.result.content[0].text, /turn ended/)
  } finally {
    for (const fn of disposeCallbacks) fn()
    setXpcTransportFactoryForTest(null)
  }

  // Unit test TurnBridgeRegistry.reapStaleParkedTurns directly.
  {
    const registry = new TurnBridgeRegistry()
    const daemon = createMockDaemon({
      sendTurnStream: async function* (_p, signal) {
        yield { type: 'started', chatId: 'chat_reap' }
        await new Promise(r => signal?.addEventListener('abort', () => r(), { once: true }))
      },
    })
    const adapter = new DeepGeminiAdapter(daemon, registry, () => undefined, 'dsh')
    const p = drain(adapter, {
      provider: 'deepgemini',
      model: 'Carbon',
      sessionId: 'sess_reap',
      messages: [{ role: 'user', content: 'park me' }],
    })
    await new Promise(r => setTimeout(r, 25))
    const callP = registry.dispatchMcpToolCall('sess_reap', 'read', {}, undefined, registry.getTurn('sess_reap').turnNonce)
    await p
    const turn = registry.getTurn('sess_reap')
    assert.ok(turn?.isParked && turn.parkedSince !== null)

    // Still running -> not reaped
    assert.deepEqual(
      registry.reapStaleParkedTurns(1000, () => true, turn.parkedSince + 5000),
      [],
    )
    // Not running + expired -> reaped!
    assert.deepEqual(
      registry.reapStaleParkedTurns(1000, () => false, turn.parkedSince + 5000),
      ['sess_reap'],
    )
    assert.equal(registry.getTurn('sess_reap'), undefined)
    await callP
  }
})

test('L7: SessionSyncStore debounces repeated mid-turn deliveries and flushes on demand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deepgemini-l7-'))
  const syncPath = join(dir, 'session_sync.json')
  try {
    const store = new SessionSyncStore(syncPath, 1_500)
    let persistCount = 0
    const origPersist = store.persist.bind(store)
    store.persist = () => {
      persistCount++
      origPersist()
    }

    // 100 identical observation deliveries should schedule at most 1 debounced write (0 immediate writes).
    for (let i = 0; i < 100; i++) {
      store.recordTurnDelivered('sess_l7', 'chat_l7', 3, { systemHash: 'abc' })
    }
    assert.equal(persistCount, 0, 'debounced recordTurnDelivered must not write synchronously on every observation')

    store.flush()
    assert.equal(persistCount, 1, 'flush must write exactly once')
    const saved = JSON.parse(readFileSync(syncPath, 'utf8'))
    assert.equal(saved.sync.sess_l7.geminiChatId, 'chat_l7')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('L9: compaction idle watchdog times out stalled stream with TIMEOUT and stops daemon turn', async () => {
  const stoppedTurns = []
  const daemon = createMockDaemon({
    stopTurn: async (turnId) => {
      stoppedTurns.push(turnId)
      return { stopped: true, submitted: true }
    },
    sendTurnStream: async function* (_payload, signal) {
      yield { type: 'started', chatId: 'chat_l9' }
      // Hang until aborted by idle watchdog
      await new Promise(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
    },
  })

  const adapter = new DeepGeminiAdapter(
    daemon,
    new TurnBridgeRegistry(),
    () => undefined,
    'dsh',
    undefined,
    undefined,
    undefined,
    { streamIdleTimeoutMs: 60 },
  )

  // Production idle watchdog calls `.unref()` so it never pins process exit; keep event loop alive in unit test.
  const keepAlive = setTimeout(() => {}, 2_000)
  let chunks
  try {
    chunks = await drain(adapter, {
      provider: 'deepgemini',
      model: 'Carbon',
      sessionId: 'sess_l9',
      purpose: 'compaction',
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: 'hello',
          source: { replayState: { response: { geminiChatId: 'chat_l9', syncedCount: 2, sessionId: 'sess_l9' } } },
        },
      ],
    })
  } finally {
    clearTimeout(keepAlive)
  }

  const finish = chunks.at(-1)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'TIMEOUT')
  assert.equal(stoppedTurns.length, 1)
})

test('L10: context-injection stops Gemini BEFORE settling parked MCP tool calls and warns Gemini previous reply was discarded', async () => {
  const events = []
  const sentPrompts = []
  let turnNum = 0

  const daemon = {
    async *sendTurnStream(payload, signal) {
      turnNum++
      sentPrompts.push(payload.text)
      yield { type: 'submitted', chatId: 'chat_l10', turnId: payload.turnId }
      yield { type: 'started', chatId: 'chat_l10', turnId: payload.turnId }
      if (turnNum === 1) {
        await new Promise((resolve) => {
          if (signal?.aborted) return resolve()
          signal?.addEventListener('abort', resolve, { once: true })
        })
        return
      }
      yield { type: 'done', chatId: 'chat_l10', turnId: payload.turnId, reason: 'completed', markdown: '完整方案已输出' }
    },
    async stopTurn() {
      events.push('stopTurn:start')
      await new Promise(r => setTimeout(r, 35))
      events.push('stopTurn:done')
      return { submitted: true, chatId: 'chat_l10' }
    },
    async stopChat() { return true },
    async pressCard() { return true },
  }

  const registry = new TurnBridgeRegistry()
  const adapter = new DeepGeminiAdapter(daemon, registry, () => undefined, 'dsh')

  const msg1 = { role: 'user', content: '分析 AsyncReply 并给出重构方案', source: { kind: 'user', rpcId: 'rpc-l10' } }
  const step1Promise = drain(adapter, {
    provider: 'deepgemini',
    model: 'Neon',
    sessionId: 'sess_l10',
    messages: [msg1],
  })
  await new Promise(r => setTimeout(r, 25))
  const mcpPromise = registry.dispatchMcpToolCall('sess_l10', 'read', { file_path: 'runtime/core/ExecSessionRef.kt' }, undefined, registry.getTurn('sess_l10').turnNonce)
    .then((res) => {
      events.push('mcp:resolved')
      return res
    })
  const step1Chunks = await step1Promise
  const toolBlock = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block

  const step2Messages = [
    msg1,
    { role: 'assistant', content: [toolBlock], source: { replayState: step1Chunks.at(-1).replayState } },
    { role: 'tool', toolCallId: toolBlock.id, content: [{ type: 'text', text: 'data class ExecSessionRef(val binder: IBinder)' }], isError: false },
    {
      role: 'user',
      content: '<system-reminder>\nThe user changed the approval policy to never ask.\n</system-reminder>',
      source: { kind: 'runtime-context' },
    },
  ]
  const step2Chunks = await drain(adapter, {
    provider: 'deepgemini',
    model: 'Neon',
    sessionId: 'sess_l10',
    messages: step2Messages,
  })

  const mcpRes = await mcpPromise
  assert.equal(mcpRes.isError, true)
  assert.equal(mcpRes.nonErrorCancelReason, 'context-injection')
  assert.deepEqual(
    events,
    ['stopTurn:start', 'stopTurn:done', 'mcp:resolved'],
    'daemon.stopTurn must finish BEFORE the parked MCP tool call resolves so Gemini never generates a phantom reply',
  )
  assert.equal(sentPrompts.length, 2)
  assert.match(sentPrompts[1], /<dsh-tool-results>/)
  assert.match(sentPrompts[1], /均未展示给用户/, 'follow-up prompt must explicitly tell Gemini that any reply from the interrupted turn was discarded')
  assert.equal(step2Chunks.at(-1).reason.kind, 'stop')
})

test('subdir Additional instructions from: reminder defers to next user turn instead of killing parked turn', async () => {
  const sentPrompts = []
  const stopTurnCalls = []
  let turnCounter = 0
  const daemon = {
    sendTurnStream(payload) {
      sentPrompts.push(payload.text)
      const myTurn = ++turnCounter
      return (async function* () {
        yield { type: 'started', chatId: 'chat_subdir', turnId: payload.turnId }
        if (myTurn === 1) {
          await new Promise(r => setTimeout(r, 90))
        }
        yield { type: 'done', chatId: 'chat_subdir', turnId: payload.turnId, reason: 'completed', markdown: `reply-${myTurn}` }
      })()
    },
    async stopTurn(turnId) {
      stopTurnCalls.push(turnId)
      return { ok: true, submitted: true, chatId: 'chat_subdir', stopped: true }
    },
    async stopChat() {},
  }

  const registry = new TurnBridgeRegistry()
  const adapter = new DeepGeminiAdapter(daemon, registry, () => undefined, 'dsh')
  const msg1 = { role: 'user', content: 'read runtime/core/ExecSessionRef.kt' }

  const step1Promise = drain(adapter, {
    provider: 'deepgemini',
    model: 'Neon',
    sessionId: 'sess_subdir',
    messages: [msg1],
  })
  await new Promise(r => setTimeout(r, 25))
  const mcpPromise = registry.dispatchMcpToolCall('sess_subdir', 'read', { file_path: 'runtime/core/ExecSessionRef.kt' }, undefined, registry.getTurn('sess_subdir').turnNonce)
  const step1Chunks = await step1Promise
  const toolBlock = step1Chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block

  const subdirReminder = '<system-reminder>\nAdditional instructions from: runtime/core/AGENTS.md\nUse binder safely.\n</system-reminder>'
  const step2Messages = [
    msg1,
    { role: 'assistant', content: [toolBlock], source: { replayState: step1Chunks.at(-1).replayState } },
    { role: 'tool', toolCallId: toolBlock.id, content: [{ type: 'text', text: 'data class ExecSessionRef(val binder: IBinder)' }], isError: false },
    { role: 'user', content: subdirReminder, source: { kind: 'agent-instructions' } },
  ]
  const step2Chunks = await drain(adapter, {
    provider: 'deepgemini',
    model: 'Neon',
    sessionId: 'sess_subdir',
    messages: step2Messages,
  })
  const mcpRes = await mcpPromise
  assert.equal(mcpRes.isError, false, 'parked turn must resume without aborting')
  assert.equal(stopTurnCalls.length, 0, 'subdir AGENTS.md reminder must not trigger stopTurn')
  assert.equal(sentPrompts.length, 1, 'must reuse parked turn without starting a new Gemini turn')
  assert.ok(
    !mcpRes.content.some(b => b.type === 'text' && b.text.includes('Additional instructions from:')),
    'subdir AGENTS.md reminder must not piggyback onto 3P MCP tool output',
  )
  assert.equal(step2Chunks.at(-1).reason.kind, 'stop')

  // Next real user turn must receive the deferred subdir AGENTS.md reminder in <dsh-runtime-reminders>.
  const step3Messages = [
    ...step2Messages,
    { role: 'assistant', content: [{ type: 'text', text: 'reply-1' }], source: { replayState: step2Chunks.at(-1).replayState } },
    { role: 'user', content: 'now summarize it' },
  ]
  await drain(adapter, {
    provider: 'deepgemini',
    model: 'Neon',
    sessionId: 'sess_subdir',
    messages: step3Messages,
  })
  assert.equal(sentPrompts.length, 2)
  assert.match(sentPrompts[1], /Additional instructions from: runtime\/core\/AGENTS\.md/)
})

test('TurnBridgeRegistry rejects prior normally-settled _dsh_turn nonce once active turn is delivered, and stopTurn timeout does not chain stopChat', async () => {
  let stopChatCalls = 0
  const daemon = {
    sendTurnStream(payload) {
      return (async function* () {
        yield { type: 'started', chatId: 'chat_nonce', turnId: payload.turnId }
        await new Promise(r => setTimeout(r, 80))
        yield { type: 'done', chatId: 'chat_nonce', turnId: payload.turnId, reason: 'completed', markdown: 'ok' }
      })()
    },
    async stopTurn() {
      return { ok: false, stopped: false, submitted: false, timedOut: true }
    },
    async stopChat() {
      stopChatCalls++
    },
  }

  const registry = new TurnBridgeRegistry()
  const adapter = new DeepGeminiAdapter(daemon, registry, () => undefined, 'dsh')
  const step1 = await drain(adapter, {
    provider: 'deepgemini',
    model: 'Neon',
    sessionId: 'sess_nonce',
    messages: [{ role: 'user', content: 'turn 1' }],
  })
  assert.equal(step1.at(-1).reason.kind, 'stop')

  const turn2 = new (await import('../dist/turn-bridge.js')).ActiveTurnController(
    200,
    'sess_nonce',
    daemon,
    [],
    'chat_nonce',
    1,
    { turnId: 200, chatId: 'chat_nonce', text: 't2', images: [] },
    undefined,
    undefined,
    undefined,
    undefined,
    'Neon',
    'aaaa1111',
  )
  turn2.deliveredToGemini = true
  registry.registerTurn('sess_nonce', turn2)
  registry.deleteTurn('sess_nonce', turn2)

  const turn3 = new (await import('../dist/turn-bridge.js')).ActiveTurnController(
    201,
    'sess_nonce',
    daemon,
    [],
    'chat_nonce',
    2,
    { turnId: 201, chatId: 'chat_nonce', text: 't3', images: [] },
    undefined,
    undefined,
    undefined,
    undefined,
    'Neon',
    'bbbb2222',
  )
  turn3.deliveredToGemini = true
  registry.registerTurn('sess_nonce', turn3)

  assert.equal(registry.dispatchMcpToolCall(undefined, 'read', {}, undefined, 'bbbb2222'), undefined)
  assert.equal(registry.dispatchMcpToolCall('sess_nonce', 'read', {}), undefined)
  const stale = await registry.dispatchMcpToolCall('sess_nonce', 'read', { path: 'a.ts' }, undefined, 'aaaa1111')
  assert.equal(stale.isError, true)
  assert.equal(turn3.drainQueuedToolCalls().length, 0)

  // Unknown nonce 'deadbeef' is still strictly rejected.
  const rejected = await registry.dispatchMcpToolCall('sess_nonce', 'read', { path: 'a.ts' }, undefined, 'deadbeef')
  assert.equal(rejected.isError, true)
  assert.match(rejected.content[0].text, /Stale turn token/)

  // stopTurn returning { timedOut: true, submitted: false } must NOT serially fall back to stopChat.
  await turn3.disposeAndSettle(true, true)
  assert.equal(stopChatCalls, 0)
})
