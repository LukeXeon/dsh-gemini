import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../dist/index.js'
import { GeminiDesktopAdapter, TurnBridgeRegistry } from '../dist/adapter.js'
import {
  appendNewInput,
  classifyMidTurnInterruptingUserMessage,
  classifyStepInterruptingInput,
  convertToolContentToMcpBlocks,
  hasMidTurnInterruptingUserMessage,
  hasStepInterruptingInput,
  materializeImages,
} from '../dist/adapter-prompt.js'
import { estimateImageVisualTokens } from '../dist/tokenizer.js'
import { syncNativeTitleToSession } from '../dist/title-backfill.js'
import { setXpcTransportFactoryForTest } from '../dist/xpc-binding.js'
import { createMcpCaptureXpcTransport } from './helpers.mjs'

function createMockDaemon(overrides = {}) {
  return {
    xpcServiceName: 'io.dsh.gemini-daemon.xpc.test',
    listModels: async () => ({ models: ['Carbon'], currentModel: 'Carbon' }),
    listChats: async () => [],
    stopTurn: async () => ({ stopped: true, submitted: false }),
    stopChat: async () => true,
    deleteChat: async () => true,
    pressCard: async () => true,
    sendTurnStream: async function* () {},
    ...overrides,
  }
}

test('P0-1: providerRetryPolicy returns a complete DSH ResolvedNormalRetryPolicy', () => {
  const daemon = createMockDaemon()
  const adapter = new GeminiDesktopAdapter(daemon, new TurnBridgeRegistry(), () => undefined, 'dsh')
  const policy = adapter.providerRetryPolicy('gemini-desktop')

  assert.equal(policy.mode, 'normal')
  assert.equal(policy.maxRetries, 2)
  assert.equal(policy.initialDelayMs, 800)
  assert.equal(policy.maxDelayMs, 8_000)
  assert.equal(policy.jitterRatio, 0.1)
  for (const code of [
    'EMPTY_RESPONSE',
    'INVALID_TOOL_ARGUMENTS',
    'RATE_LIMIT',
    'SERVER',
    'STREAM_CLOSED',
    'TIMEOUT',
    'TRANSPORT',
  ]) {
    assert.ok(policy.retryableCodes.includes(code), `retryableCodes must include ${code}`)
  }
})

test('P0-2 & P1-2: unknown purpose runs in an ephemeral isolated chat and auto-deletes it; stop sequences warn and continue', async () => {
  const sentPayloads = []
  const deletedChatIds = []
  const warnings = []

  const daemon = createMockDaemon({
    sendTurnStream: async function* (payload) {
      sentPayloads.push(payload)
      yield { type: 'started', chatId: 'ephemeral_chat_42' }
      yield { type: 'done', chatId: 'ephemeral_chat_42', markdown: '{"decision":"allow"}', reason: 'completed' }
    },
    deleteChat: async (chatId) => {
      deletedChatIds.push(chatId)
      return true
    },
  })

  const adapter = new GeminiDesktopAdapter(
    daemon,
    new TurnBridgeRegistry(),
    () => undefined,
    'dsh',
    undefined,
    undefined,
    undefined,
    { logger: { warn: msg => warnings.push(msg) } },
  )

  const auxChunks = []
  for await (const ch of adapter.stream({
    provider: 'gemini-desktop',
    model: 'Carbon',
    sessionId: 'sess_active',
    purpose: 'auto-review',
    maxTokens: 256,
    stop: ['END'],
    system: 'Return JSON decision.',
    messages: [{ role: 'user', content: 'Review bash ls' }],
  })) {
    auxChunks.push(ch)
  }

  assert.equal(auxChunks.at(-1).reason.kind, 'stop')
  assert.equal(sentPayloads.length, 1)
  assert.equal(sentPayloads[0].chatId, undefined, 'ephemeral auxiliary request must not reuse session chatId')
  assert.match(sentPayloads[0].text, /^<dsh-turn kind="aux" purpose="auto-review" turn="[0-9a-f]+" \/>/)
  assert.doesNotMatch(sentPayloads[0].text, /sid=/)
  assert.match(sentPayloads[0].text, /256 tokens/)
  assert.deepEqual(deletedChatIds, ['ephemeral_chat_42'])
  assert.ok(warnings.some(w => w.includes('stop sequences')))
})

test('P0-3: MCP tools/list projects only active turn options.tools while a turn is running', async () => {
  const presetKey = Symbol('default-preset')
  const extraPresetKey = Symbol('unused-extra-preset')
  const acquiredPresetIds = []
  let registeredMcpUrl = ''
  let registeredAdapter = null
  const cleanups = []

  let resolveHold
  const holdTurn = new Promise((resolve) => { resolveHold = resolve })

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
      get: () => undefined,
      list: () => [],
      turnBoundaryOf: () => ({ lastTurn: 1 }),
    },
    agentPresets: {
      list: () => [{ id: 'default' }, { id: 'extra-unused' }],
      async acquireScope(id) {
        acquiredPresetIds.push(id)
        return {
          key: id === 'extra-unused' ? extraPresetKey : presetKey,
          async [Symbol.asyncDispose]() {},
        }
      },
    },
    tools: {
      getAll(scope) {
        if (scope === presetKey) {
          return [
            { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } },
            { name: 'bash', description: 'Run bash', parameters: { type: 'object', properties: {} } },
          ]
        }
        if (scope === extraPresetKey) {
          return [
            { name: 'phantom_preset_tool', description: 'Should not be acquired', parameters: { type: 'object', properties: {} } },
          ]
        }
        return [
          { name: 'web_search', description: 'Excluded search', parameters: { type: 'object', properties: {} } },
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

  const baseCapture = createMcpCaptureXpcTransport()
  setXpcTransportFactoryForTest(() => ({
    ...baseCapture.transport,
    async openStream() {
      let step = 0
      let closed = false
      return {
        async nextEvent() {
          if (closed) return null
          if (step === 0) {
            step = 1
            return JSON.stringify({ type: 'started', chatId: 'chat_proj_1' })
          }
          if (step === 1) {
            step = 2
            await holdTurn
            if (closed) return null
            return JSON.stringify({ type: 'done', chatId: 'chat_proj_1', markdown: 'done', reason: 'completed' })
          }
          return null
        },
        close() {
          closed = true
        },
      }
    },
  }))

  apply(mockCtx, { autoRegisterMcp: true, autoStartDaemon: false })
  for (let i = 0; i < 40 && baseCapture.registrations.length === 0; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  assert.ok(registeredMcpUrl && registeredAdapter)
  assert.deepEqual(acquiredPresetIds, [undefined], 'must only acquire default preset scope, not all presets')

  const token = baseCapture.registrations[0].token
  const listTools = async () => {
    const res = await fetch(registeredMcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const json = await res.json()
    return json.result.tools.map(t => t.name)
  }

  try {
    // Idle catalog: default preset + built-in get_session_context (no phantom_preset_tool, no web_search)
    assert.deepEqual(await listTools(), ['read', 'bash', 'get_session_context'])

    // Start a restricted active turn declaring only `grep` (+ excluded `web_search`)
    const streamPromise = (async () => {
      const out = []
      for await (const ch of registeredAdapter.stream({
        provider: 'gemini-desktop',
        model: 'Carbon',
        sessionId: 'sess_restricted',
        tools: [
          { name: 'grep', description: 'Scoped grep', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
          { name: 'web_search', description: 'Should be excluded', parameters: { type: 'object', properties: {} } },
        ],
        messages: [{ role: 'user', content: 'search' }],
      })) {
        out.push(ch)
      }
      return out
    })()

    await new Promise(r => setTimeout(r, 30))
    assert.deepEqual(await listTools(), ['grep', 'get_session_context'], 'active turn must project only its declared tools plus built-in context recovery')

    resolveHold()
    const chunks = await streamPromise
    assert.equal(chunks.at(-1).reason.kind, 'stop')

    // After turn finishes, idle catalog is restored
    assert.deepEqual(await listTools(), ['read', 'bash', 'get_session_context'])
  } finally {
    setXpcTransportFactoryForTest(null)
    for (const c of cleanups) c()
    await new Promise(r => setTimeout(r, 20))
  }
})

test('P0-4: model catalog persists to disk and hydrates immediately on cold start when daemon is offline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gemini-models-'))
  const catalogPath = join(dir, 'models.json')
  try {
    const onlineDaemon = createMockDaemon({
      listModels: async () => ({ models: ['Gemini 3 Pro', 'Gemini 3 Flash'], currentModel: 'Gemini 3 Pro' }),
    })
    const adapter1 = new GeminiDesktopAdapter(
      onlineDaemon,
      new TurnBridgeRegistry(),
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      { modelCatalogPath: catalogPath },
    )
    const live = await adapter1.listModels('gemini-desktop')
    assert.deepEqual(live.map(m => m.id), ['Gemini 3 Pro', 'Gemini 3 Flash'])

    const offlineDaemon = createMockDaemon({
      listModels: async () => { throw new Error('daemon offline') },
    })
    const adapter2 = new GeminiDesktopAdapter(
      offlineDaemon,
      new TurnBridgeRegistry(),
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      { modelCatalogPath: catalogPath },
    )
    const cold = await adapter2.listModels('gemini-desktop')
    assert.deepEqual(cold.map(m => m.id), ['Gemini 3 Pro', 'Gemini 3 Flash'])

    // Corrupted JSON degrades safely to ['default']
    writeFileSync(catalogPath, '{not-json')
    const adapter3 = new GeminiDesktopAdapter(
      offlineDaemon,
      new TurnBridgeRegistry(),
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      { modelCatalogPath: catalogPath },
    )
    const fallback = await adapter3.listModels('gemini-desktop')
    assert.deepEqual(fallback.map(m => m.id), ['default'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0-5: mid-turn model switch disposes parked turn and dispatches next step with the new model', async () => {
  const registry = new TurnBridgeRegistry()
  const sentModels = []
  const stoppedTurns = []
  let callIndex = 0

  const daemon = createMockDaemon({
    sendTurnStream: async function* (payload, signal) {
      sentModels.push(payload.model)
      const idx = callIndex++
      if (idx === 0) {
        yield { type: 'started', chatId: 'chat_switch_1' }
        const turn = registry.getTurn('sess_switch')
        assert.ok(turn)
        void turn.enqueueToolCall('read', { file_path: 'a.txt' })
        await new Promise((resolve) => {
          signal?.addEventListener('abort', resolve, { once: true })
        })
        return
      }
      yield { type: 'started', chatId: 'chat_switch_1' }
      yield { type: 'done', chatId: 'chat_switch_1', markdown: 'answered by new model', reason: 'completed' }
    },
    stopTurn: async (turnId) => {
      stoppedTurns.push(turnId)
      return { stopped: true, submitted: true, chatId: 'chat_switch_1' }
    },
  })

  const warnings = []
  const adapter = new GeminiDesktopAdapter(
    daemon,
    registry,
    () => undefined,
    'dsh',
    undefined,
    undefined,
    undefined,
    { logger: { warn: msg => warnings.push(msg) } },
  )

  const step1 = []
  for await (const ch of adapter.stream({
    provider: 'gemini-desktop',
    model: 'Model-A',
    sessionId: 'sess_switch',
    messages: [{ role: 'user', content: 'read a.txt' }],
  })) {
    step1.push(ch)
  }
  assert.equal(step1.at(-1).reason.kind, 'tool-calls')
  const toolCallBlock = step1.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block

  const step2 = []
  for await (const ch of adapter.stream({
    provider: 'gemini-desktop',
    model: 'Model-B',
    sessionId: 'sess_switch',
    messages: [
      { role: 'user', content: 'read a.txt' },
      { role: 'assistant', content: [toolCallBlock], source: { replayState: step1.at(-1).replayState } },
      { role: 'tool', toolCallId: toolCallBlock.id, content: 'file contents' },
    ],
  })) {
    step2.push(ch)
  }

  assert.equal(step2.at(-1).reason.kind, 'stop')
  assert.deepEqual(sentModels, ['Model-A', 'Model-B'])
  assert.equal(stoppedTurns.length, 1)
  assert.ok(warnings.some(w => w.includes('Model-A -> Model-B')))
})

test('P1-1: imageRequestPricing computes 768px tile tokens consistently with tokenizer and handles offloaded images', () => {
  const daemon = createMockDaemon()
  const adapter = new GeminiDesktopAdapter(daemon, new TurnBridgeRegistry(), () => undefined, 'dsh')
  const pricing = adapter.imageRequestPricing('gemini-desktop', 'Carbon')
  assert.ok(pricing)

  const prices = pricing.priceImages([
    { type: 'image', attachment: { attachmentId: 'img1', mediaType: 'image/png', bytes: 1000, width: 500, height: 500 } },
    { type: 'image', attachment: { attachmentId: 'img2', mediaType: 'image/png', bytes: 5000, width: 1536, height: 1536 } },
    { type: 'image', attachment: { attachmentId: 'img3', mediaType: 'image/png', bytes: 9000, width: 4096, height: 4096 } },
    { type: 'image', attachment: { attachmentId: 'img4', mediaType: 'image/png', bytes: 1000, width: 800, height: 800 }, offloaded: true },
  ])

  assert.equal(prices.length, 4)
  assert.equal(prices[0].visualTokens, 258)
  assert.equal(prices[1].visualTokens, 4 * 258)
  // 4096x4096 downscales to 2048x2048 -> ceil(2048/768)=3 -> 3*3=9 tiles
  assert.equal(prices[2].visualTokens, 9 * 258)
  assert.equal(estimateImageVisualTokens(4096, 4096), 9 * 258)
  assert.equal(prices[3].visualTokens, 0)
  assert.ok(prices[3].text.length > 0)
})

test('P1-4: syncNativeTitleToSession deduplicates repeated calls and does not overwrite established provider titles', async () => {
  let refreshCount = 0
  const appended = []
  const session = {
    id: 'sess_title_dedup',
    snapshotEvents: () => [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' } } }],
    append: (type, data) => appended.push({ type, data }),
  }
  const titleService = {
    get: () => ({ title: 'Fallback title', source: { kind: 'fallback' } }),
    refresh: async () => {
      refreshCount += 1
      return undefined
    },
  }

  await syncNativeTitleToSession(session, titleService, 'Clean Native Title', 'dsh-gemini', 'gemini-desktop', 'Carbon', () => false)
  await syncNativeTitleToSession(session, titleService, 'Clean Native Title', 'dsh-gemini', 'gemini-desktop', 'Carbon', () => false)

  assert.equal(refreshCount, 1)
  assert.equal(appended.length, 1)
  assert.equal(appended[0].data.title, 'Clean Native Title')

  // When SessionTitleService already holds a non-fallback provider title, raw append must be skipped
  const session2 = {
    id: 'sess_title_provider',
    snapshotEvents: () => [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' } } }],
    append: (type, data) => appended.push({ type, data }),
  }
  const titleService2 = {
    get: () => ({ title: 'Existing Provider Title', source: { kind: 'provider' } }),
    refresh: async () => undefined,
  }
  await syncNativeTitleToSession(session2, titleService2, 'Different Native Title', 'dsh-gemini', 'gemini-desktop', 'Carbon', () => false)
  assert.equal(appended.length, 1)
})

test('P2-3: idle watchdog times out a stalled stream, stops the daemon turn, and emits TIMEOUT', async () => {
  const stoppedTurns = []
  const daemon = createMockDaemon({
    sendTurnStream: async function* (_payload, signal) {
      yield { type: 'started', chatId: 'chat_stall_1' }
      await new Promise((resolve) => {
        signal?.addEventListener('abort', resolve, { once: true })
      })
    },
    stopTurn: async (turnId) => {
      stoppedTurns.push(turnId)
      return { stopped: true, submitted: true, chatId: 'chat_stall_1' }
    },
  })

  const adapter = new GeminiDesktopAdapter(
    daemon,
    new TurnBridgeRegistry(),
    () => undefined,
    'dsh',
    undefined,
    undefined,
    undefined,
    { streamIdleTimeoutMs: 60 },
  )

  const keepAlive = setTimeout(() => {}, 2_000)
  const chunks = []
  try {
    for await (const ch of adapter.stream({
      provider: 'gemini-desktop',
      model: 'Carbon',
      sessionId: 'sess_stall',
      messages: [{ role: 'user', content: 'stall forever' }],
    })) {
      chunks.push(ch)
    }
  } finally {
    clearTimeout(keepAlive)
  }

  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'TIMEOUT')
  assert.equal(stoppedTurns.length, 1)
})

test('readImageRequest returning RequestImageAttachment (no .ref) works in materializeImages and mid-turn steer', async () => {
  const ref = {
    attachmentId: 'img_req_1',
    mediaType: 'image/webp',
    width: 640,
    height: 480,
    bytes: 12,
    name: 'screenshot.webp',
  }
  const attachments = {
    async readImage() {
      throw new Error('should prefer readImageRequest')
    },
    async readImageRequest() {
      // Matches DSH v0.2.x RequestImageAttachment shape: top-level mediaType/width/height, no .ref property
      return {
        variantId: 'var_1',
        attachment: ref,
        data: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
        mediaType: 'image/webp',
        bytes: 4,
        width: 320,
        height: 240,
      }
    },
    imageHostPath: () => '/tmp/readonly/screenshot.webp',
  }

  const paths = await materializeImages([ref], attachments)
  assert.equal(paths.length, 1)
  assert.ok(paths[0].endsWith('.webp'))
  rmSync(paths[0], { force: true })

  const blocks = await convertToolContentToMcpBlocks([{ type: 'image', attachment: ref }], attachments)
  assert.equal(blocks[0].type, 'image')
  assert.equal(blocks[0].mimeType, 'image/webp')
  assert.equal(blocks[1].type, 'text')
  assert.match(blocks[1].text, /320x240/)

  const toolResult = { content: [{ type: 'text', text: 'tool ok' }] }
  const appended = await appendNewInput(
    toolResult,
    [
      { role: 'assistant', content: 'working' },
      { role: 'user', content: [{ type: 'text', text: '看这张图' }, { type: 'image', attachment: ref }] },
    ],
    attachments,
  )
  assert.equal(appended.hasUserSteer, true)
  assert.ok(toolResult.content.some(b => b.type === 'image' && b.mimeType === 'image/webp'))
})

test('hasStepInterruptingInput interrupts on mid-turn user steers & context injections, but not background notices', () => {
  const base = [
    { role: 'user', content: 'start', source: { kind: 'user', rpcId: 'r1' } },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
  ]

  // Non-interrupting: no new user messages, background job notice, subagent relay, time reminder, compaction
  assert.equal(hasMidTurnInterruptingUserMessage(base), false)
  assert.equal(hasMidTurnInterruptingUserMessage([
    ...base,
    { role: 'user', content: 'background job bash-1 finished', source: { kind: 'tool-jobs', form: 'notice' } },
    { role: 'user', content: 'Agent worker sent a message: done', source: { kind: 'agent-message', form: 'relay' } },
    { role: 'user', content: '<system-reminder>\nTime sampled while preparing turn 1, step 2: 2026-12-11\n</system-reminder>', source: { kind: 'time-context' } },
    { role: 'user', content: '', source: { kind: 'retry' } },
    { role: 'user', content: '<compacted-summary>summary</compacted-summary>' },
  ]), false)

  // Interrupting: direct user steer, runtime-context, user-approval, agent-instructions, skill-catalog, raw system-reminder
  assert.equal(hasMidTurnInterruptingUserMessage([
    ...base,
    { role: 'user', content: '做完push reload', source: { kind: 'user', rpcId: 'r2' } },
  ]), true)
  assert.equal(hasMidTurnInterruptingUserMessage([
    ...base,
    { role: 'user', content: 'steer without source' },
  ]), true)
  assert.equal(hasMidTurnInterruptingUserMessage([
    ...base,
    { role: 'user', content: 'The user changed the approval policy to never ask.', source: { kind: 'user-approval' } },
  ]), true)
  assert.equal(hasMidTurnInterruptingUserMessage([
    ...base,
    { role: 'user', content: '<system-reminder>\nCurrent approval policy: never ask.\n</system-reminder>', source: { kind: 'runtime-context' } },
  ]), true)
  assert.equal(hasMidTurnInterruptingUserMessage([
    ...base,
    { role: 'user', content: '<system-reminder>\nInstructions from AGENTS.md\n</system-reminder>', source: { kind: 'agent-instructions' } },
  ]), true)
  assert.equal(hasMidTurnInterruptingUserMessage([
    ...base,
    { role: 'user', content: '<system-reminder>\nUpdated skills\n</system-reminder>', source: { kind: 'skill-catalog' } },
  ]), true)
  assert.equal(hasStepInterruptingInput('hash-a', 'hash-a', [
    ...base,
    { role: 'user', content: 'custom injected context', source: { kind: 'context-injection' } },
  ]), true)

  // Exact classification distinguishes user-steer from context-injection
  assert.equal(classifyMidTurnInterruptingUserMessage(base), undefined)
  assert.equal(classifyMidTurnInterruptingUserMessage([
    ...base,
    { role: 'user', content: '做完push reload', source: { kind: 'user', rpcId: 'r2' } },
  ]), 'user-steer')
  assert.equal(classifyMidTurnInterruptingUserMessage([
    ...base,
    { role: 'user', content: 'steer without source' },
  ]), 'user-steer')
  assert.equal(classifyMidTurnInterruptingUserMessage([
    ...base,
    { role: 'user', content: '<system-reminder>\nCurrent approval policy: never ask.\n</system-reminder>', source: { kind: 'runtime-context' } },
  ]), 'context-injection')
  assert.equal(classifyMidTurnInterruptingUserMessage([
    ...base,
    { role: 'user', content: 'The user changed the approval policy to never ask.', source: { kind: 'user-approval' } },
  ]), 'context-injection')
  assert.equal(classifyStepInterruptingInput('hash-a', 'hash-b', base), 'context-injection')
  // When both context injection and human steer arrive together, user-steer takes precedence.
  assert.equal(classifyStepInterruptingInput('hash-a', 'hash-b', [
    ...base,
    { role: 'user', content: '<system-reminder>\nInstructions from AGENTS.md\n</system-reminder>', source: { kind: 'agent-instructions' } },
    { role: 'user', content: '先停一下改这个', source: { kind: 'user', rpcId: 'r3' } },
  ]), 'user-steer')
})
