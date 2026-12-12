import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import { isOwnMcpConfirmationCard, pickDenyCardButton, pickSafeAllowCardButton } from '../dist/adapter-classifiers.js'
import { dispatchConfirmationCard } from '../dist/adapter-cards.js'

const buttons = [
  { id: 'tab_stop_不允许', title: '不允许，键盘快捷键为 Escape' },
  { id: 'tab_stop_允许一次', title: '允许一次，键盘快捷键为 Command Return' },
  { id: 'tab_stop_始终允许', title: '始终允许，键盘快捷键为 Shift Command Return' },
]
const card = { key: 'TestConnector\x01sample read\x01', title: 'TestConnector', toolDisplay: 'sample read', details: '', buttons }
const known = new Set(['sample_read'])

test('native AX card uses the connector heading, disclosure and semantic part of tab_stop IDs', () => {
  const english = ["Don't allow", 'Allow once', 'Always allow'].map(title => ({
    id: 'tab_stop_' + title, title: title + '，键盘快捷键为 Command Return',
  }))
  assert.equal(pickSafeAllowCardButton(english), english[1])
  assert.equal(pickDenyCardButton(english), english[0])
  assert.equal(pickSafeAllowCardButton(buttons), buttons[1])
  assert.equal(pickDenyCardButton(buttons.slice(1)), undefined)
  assert.equal(pickDenyCardButton(buttons.toReversed()), buttons[0])
  assert.equal(pickSafeAllowCardButton([buttons[2], buttons[0]]), undefined)
  const own = c => isOwnMcpConfirmationCard(c, 'TestConnector', known, 'session', 'abc')
  assert.ok(own(card))
  assert.ok(own({ ...card, details: '• dsh sid: session\n• dsh turn: abc\n• Word: EXAMPLE' }))
  assert.equal(own({ ...card, title: 'Shell', details: 'TestConnector:sample_read' }), false)
  assert.equal(own({ ...card, details: '• dsh turn: stale' }), false)
  assert.equal(own({ ...card, toolDisplay: 'sample check' }), false)
})

test('consecutive identical approvals reset only after the card disappears', async () => {
  const pressed = []
  const args = {
    mcpServerName: 'TestConnector', knownToolNames: known,
    daemon: { async pressCard(...request) { pressed.push(request); return true } },
    turn: { turnId: 9, pressedCards: new Set() }, sid: 'session', chatId: 'chat',
  }
  for (const next of [card, card, null, card]) dispatchConfirmationCard({ ...args, card: next })
  assert.deepEqual(pressed, Array(2).fill(['chat', card.key, 'tab_stop_允许一次', 9]))
})

test('Gemini stdio clients can discover once, then invoke directly after a bridge port change', { timeout: 15000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-relay-test-'))
  const relay = join(temp, 'deepgemini-relay')
  const calls = []
  const bridges = []
  const clients = []
  const switchEndpoint = async token => {
    const bridge = new McpBridgeServer(token, {
      listTools: () => [{ name: 'sample_read', description: 'Return a fixture', inputSchema: { type: 'object' } }],
      async executeTool(sid, name, args, _signal, nonce) {
        calls.push([sid, name, args, nonce])
        return { content: [{ type: 'text', text: 'received' }] }
      },
    })
    bridges.push(bridge)
    await bridge.start()
    await writeFile(join(temp, 'endpoint.json'), JSON.stringify({ serverUrl: bridge.serverUrl, token }), { mode: 0o600 })
  }
  const initialize = async () => {
    const child = spawn(relay, [], { env: { PATH: '/usr/bin:/bin' } })
    clients.push(child)
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    const receive = async () => JSON.parse((await lines.next()).value).result
    send('init', 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'gemini-test-client', version: '1' } })
    assert.equal((await receive()).protocolVersion, '2025-11-25')
    send(undefined, 'notifications/initialized', {})
    return async (method, params = {}) => { send('req', method, params); return receive() }
  }
  try {
    await copyFile(new URL('../native/deepgemini-relay', import.meta.url), relay)
    await switchEndpoint('a'.repeat(48))
    const discover = await initialize()
    const [tool] = (await discover('tools/list')).tools
    assert.deepEqual(tool.inputSchema.required, ['_dsh_sid', '_dsh_turn'])
    const call = await initialize()
    await bridges[0].stop()
    await switchEndpoint('b'.repeat(48))
    const result = await call('tools/call', { name: 'sample_read', arguments: { word: 'EXAMPLE', _dsh_sid: 's', _dsh_turn: 't' } })
    assert.equal(result.content[0].text, 'received')
    assert.deepEqual(calls, [['s', 'sample_read', { word: 'EXAMPLE' }, 't']])
  } finally {
    for (const c of clients) c.stdin.end()
    for (const b of bridges) await b.stop()
    await rm(temp, { recursive: true, force: true })
  }
})
