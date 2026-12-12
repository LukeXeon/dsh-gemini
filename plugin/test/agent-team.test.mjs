import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setImmediate as tick } from 'node:timers/promises'
import { DeepGeminiAdapter, TurnBridgeRegistry } from '../dist/adapter.js'
import { buildDeltaPrompt } from '../dist/adapter-prompt.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import { McpToolCatalog } from '../dist/mcp-tool-catalog.js'
import { projectTeamReceipt } from '../dist/team-receipts.js'
import { ActiveTurnController, MAX_CONCURRENT_GEMINI_TURNS, TurnConcurrencyGate } from '../dist/turn-bridge.js'
import { coalesceIncomingToolCalls, dispatchConfirmationCard } from '../dist/adapter-cards.js'

const task = {
  id: 'task-1', subject: 'Fix arithmetic', description: 'Instructions for a different worker',
  revision: 2, status: 'in_progress', owner: 'alpha', blockedBy: ['task-0'],
  ready: false, writeScopes: ['alpha.js'], writeScopeWarnings: [{ taskId: 'task-3' }],
}
const wrap = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], isError: false })
const decode = result => JSON.parse(result.content[0].text)

test('Single calls, queued siblings, and staggered parallel calls coalesce cleanly and filter aborted calls', async () => {
  for (const siblings of [[], [{ callId: 'second' }, { callId: 'cancelled', aborted: true }]]) {
    const first = { callId: 'first' }
    const queue = [...siblings]
    const turn = { drainQueuedToolCalls: () => queue.splice(0, queue.length) }
    const batch = await coalesceIncomingToolCalls(turn, first)
    assert.deepEqual(batch, [first, ...siblings.filter(call => !call.aborted)])
  }
  // Abort exits the coalescing window immediately without waiting for the timer.
  const ac = new AbortController()
  const first = { callId: 'first' }
  const turn = { abortSignal: ac.signal, drainQueuedToolCalls: () => [] }
  ac.abort()
  const batch = await Promise.race([coalesceIncomingToolCalls(turn, first, ac.signal), tick('late')])
  assert.deepEqual(batch, [first])
})

test('Back-to-back AX approvals each have a deadline, even when consecutive task updates look identical', () => {
  const pressed = []
  const daemon = {
    async *sendTurnStream() { yield { type: 'done', chatId: 'a', reason: 'completed' } },
    async pressCard(...args) { pressed.push(args); return true },
  }
  const turn = new ActiveTurnController(42, 'alpha', daemon, [], 'a', 0, { text: 'test' })
  const card = {
    title: 'DeepGemini', key: 'update', toolDisplay: 'team task update', details: '',
    buttons: [{ id: 'allow_once', title: 'Allow once' }, { id: 'always_allow', title: 'Always allow' }],
  }
  const press = () => dispatchConfirmationCard({
    turn, daemon, mcpServerName: 'DeepGemini', sid: 'alpha', chatId: 'a', card,
    knownToolNames: new Set(['team_task_update']),
  })
  assert.equal(turn.checkApprovalTimeout(true, undefined, 0), false)
  assert.equal(turn.checkApprovalTimeout(true, 'read', 29000), false)
  assert.equal(turn.checkApprovalTimeout(true, 'update', 50000), false)
  press()
  press()
  assert.equal(pressed.length, 1)
  turn.parkUntilNextStep(undefined, () => {})
  turn.resumeStep()
  assert.equal(turn.checkApprovalTimeout(true, 'update', 125000), false)
  press()
  assert.deepEqual(pressed, Array(2).fill(['a', 'update', 'always_allow', 42]))
  assert.equal(turn.checkApprovalTimeout(true, 'update', 154999), false)
  assert.equal(turn.checkApprovalTimeout(true, 'update', 155000), true)
  assert.equal(turn.checkApprovalTimeout(false, undefined, 155001), false)
  turn.dispose(false)
})

test('Team receipts preserve revisions, owners, dependencies, warnings and pagination without duplicating work orders', () => {
  const original = wrap(task)
  const expected = { ...task }
  delete expected.description
  for (const name of ['team_task_create', 'team_task_update']) {
    assert.deepEqual(decode(projectTeamReceipt(name, original)), expected)
  }
  const board = wrap({ tasks: [task], nextCursor: 50 })
  assert.deepEqual(decode(projectTeamReceipt('team_task_list', board)), { tasks: [expected], nextCursor: 50 })
  assert.deepEqual(decode(original), task)
  assert.deepEqual(decode(board).tasks, [task])
  for (const name of ['team_task_get', 'read', 'subagent']) {
    assert.equal(projectTeamReceipt(name, original), original)
  }
  for (const unexpected of [
    { ...original, isError: true },
    { content: [...original.content, { type: 'image', data: 'abc', mimeType: 'image/png' }] },
    { content: [{ type: 'text', text: 'revision conflict' }] },
    wrap({ ...task, revision: 'v3' }),
    wrap({ tasks: [task, { error: 'missing' }] }),
  ]) {
    for (const name of ['team_task_list', 'team_task_update']) assert.equal(projectTeamReceipt(name, unexpected), unexpected)
  }
})

test('Team coordination guidance only appears in a turn with a task board', () => {
  const prompt = names => buildDeltaPrompt({
    sessionId: 'lead', messages: [{ role: 'user', content: 'test' }], tools: names.map(name => ({ name })),
  }, undefined, 'DeepGemini').text
  assert.doesNotMatch(prompt(['read']), /team_task_get/)
  assert.match(prompt(['team_task_list', 'team_task_get']), /team_task_get.*latest revision/)
})

test('A 48-turn burst fills 12 native slots, drops queued cancellations, then drains in FIFO order', { timeout: 3000 }, async () => {
  const gate = new TurnConcurrencyGate()
  assert.equal(MAX_CONCURRENT_GEMINI_TURNS, 12)
  const signals = Array.from({ length: 48 }, () => new AbortController())
  const grants = []
  const jobs = signals.map(async (signal, id) => {
    const lease = await gate.acquire(signal.signal)
    if (lease !== 'aborted') grants.push(id)
    return lease
  })
  await tick()
  assert.deepEqual(grants, Array.from({ length: 12 }, (_, i) => i))
  const cancelled = [12, 17, 28, 31, 47]
  for (const id of cancelled) signals[id].abort()
  for (const id of cancelled) assert.equal(await jobs[id], 'aborted')
  for (const [id, job] of jobs.entries()) {
    if (cancelled.includes(id)) continue
    const lease = await job
    const before = grants.length
    lease.release()
    lease.release()
    await tick()
    assert.equal(grants.length, Math.min(before + 1, jobs.length - cancelled.length))
  }
  assert.deepEqual(grants, jobs.map((_, i) => i).filter(i => !cancelled.includes(i)))
  const next = await Promise.all(Array.from({ length: 12 }, () => gate.acquire()))
  next.forEach(lease => lease.release())
})

test('Agent Team over HTTP MCP: parked lead, out-of-order workers, stale nonce, scoped tools, inbox and cancellation', { timeout: 15000 }, async t => {
  const registry = new TurnBridgeRegistry()
  const token = randomBytes(24).toString('hex')
  const active = new Map()
  const catalog = new McpToolCatalog({
    ctx: { agents: {}, tools: { getAll: () => [] } }, getPresetLeases: () => [],
    getMcp: () => bridge, isDisposed: () => false, onCatalogChanged() {},
  })
  const bridge = new McpBridgeServer(token, {
    listTools: () => catalog.collectTools(),
    executeTool: (sid, name, args, signal, nonce) => registry.dispatchMcpToolCall(
      sid, name, args, signal, nonce, (id, tool) => catalog.isToolAllowedForTurn(id, tool),
    ),
  })
  const daemon = {
    async *sendTurnStream(payload, signal) {
      const [, sid, nonce] = payload.text.match(/^<dsh-turn sid="([^"]+)" turn="([^"]+)"/)
      assert.ok(!active.has(sid), 'resume should reuse the original Gemini turn')
      const done = Promise.withResolvers()
      active.set(sid, { nonce, finish: done.resolve })
      signal.addEventListener('abort', done.resolve, { once: true })
      yield { type: 'started', chatId: 'chat_' + sid }
      await done.promise
      if (!signal.aborted) yield { type: 'done', chatId: 'chat_' + sid, reason: 'completed', markdown: sid + ' finished' }
    },
    stopTurn: async () => ({ stopped: true, submitted: true }),
    listChats: async () => [],
  }
  const adapter = new DeepGeminiAdapter(daemon, registry, () => undefined, 'DeepGemini', undefined, undefined, undefined, {
    onActiveToolsChange: (...args) => catalog.setActiveTurnTools(...args),
  })
  await bridge.start()
  t.after(async () => {
    registry.disposeAll()
    adapter.dispose()
    catalog.dispose()
    await bridge.stop()
  })
  const roles = ['lead', 'alpha', 'beta', 'cancelled']
  const session = id => ({
    provider: 'deepgemini', model: 'Neon', sessionId: id,
    messages: [{ role: 'user', content: 'work ' + id }],
    tools: (id === 'lead' ? ['team_task_list', 'subagent'] : ['team_task_update', 'edit'])
      .map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } })),
  })
  const requests = new Map(roles.map(sid => [sid, session(sid)]))
  const steps = new Map(roles.map(sid => [sid, Array.fromAsync(adapter.stream(requests.get(sid)))]))
  for (let i = 0; i < 500 && active.size < roles.length; i++) await tick()
  assert.equal(active.size, roles.length)
  assert.equal(new Set([...active.values()].map(x => x.nonce)).size, roles.length)
  let id = 0
  async function call(sid, name, nonce = active.get(sid).nonce) {
    const response = await fetch(bridge.serverUrl, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: ++id,
        params: { name, arguments: { _dsh_sid: sid, _dsh_turn: nonce, actor: sid } } }),
    })
    assert.equal(response.status, 200)
    return (await response.json()).result
  }
  assert.ok((await call('beta', 'team_task_update', active.get('alpha').nonce)).isError)
  assert.ok((await call('alpha', 'subagent')).isError)
  const replies = new Map(roles.map(sid => [sid, call(sid, sid === 'lead' ? 'team_task_list' : 'team_task_update')]))
  const blocks = new Map()
  for (const [sid, pending] of steps) {
    const chunks = await pending
    assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
    const block = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
    assert.deepEqual(JSON.parse(block.arguments), { actor: sid })
    blocks.set(sid, block)
    assert.ok(registry.getTurn(sid).isParked)
  }
  assert.equal(new Set([...blocks.values()].map(x => x.id)).size, roles.length)
  const cancelled = registry.getTurn('cancelled')
  registry.deleteTurn('cancelled', cancelled)
  await cancelled.disposeAndSettle(true, true)
  assert.ok((await replies.get('cancelled')).isError)
  const tasks = ['alpha', 'beta'].map((owner, i) => ({ ...task, id: 'task-' + (i + 1), owner }))
  for (const sid of ['beta', 'alpha', 'lead']) {
    const block = blocks.get(sid)
    const req = requests.get(sid)
    const body = sid === 'lead' ? { tasks } : tasks.find(x => x.owner === sid)
    req.messages.push({ role: 'assistant', content: [block] },
      { role: 'tool', toolCallId: block.id, ...wrap(body) })
    if (sid === 'lead') req.messages.push({ role: 'user', source: { kind: 'agent-message' }, content: 'alpha delivered 175' })
    const final = Array.fromAsync(adapter.stream(req))
    const response = await replies.get(sid)
    assert.ok(!response.isError)
    assert.deepEqual(decode(response), decode(projectTeamReceipt(block.name, wrap(body))))
    assert.equal(JSON.stringify(response).includes('alpha delivered 175'), sid === 'lead')
    active.get(sid).finish()
    assert.equal((await final).at(-1).reason.kind, 'stop')
    assert.equal(registry.getTurn(sid), undefined)
  }
  assert.equal(bridge.inFlightCalls, 0)
  assert.deepEqual(catalog.collectTools(), [])
})
