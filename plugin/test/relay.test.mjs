import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

async function fixture(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'deepgemini-relay-'))
  const exe = join(dir, 'deepgemini-relay')
  await copyFile(new URL('../native/deepgemini-relay', import.meta.url), exe)
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    handler(JSON.parse(Buffer.concat(chunks)), req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp'
  const setEndpoint = (token, serverUrl = url) => writeFile(join(dir, 'endpoint.json'),
    JSON.stringify({ serverUrl, token }), { mode: 0o600 })
  await setEndpoint('a'.repeat(48))
  const child = spawn(exe, [], { env: { HOME: dir, PATH: '', HTTP_PROXY: 'http://127.0.0.1:1' } })
  const exited = once(child, 'exit')
  t.after(async () => {
    child.stdin.end()
    server.closeAllConnections()
    server.close()
    await exited
    await rm(dir, { recursive: true, force: true })
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const send = (id, method = 'tools/call', params = {}) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  const read = async () => JSON.parse((await lines.next()).value)
  return { child, exited, send, read, setEndpoint }
}

test('Rust stdio carries MCP negotiation headers only for the matching endpoint and credential', { timeout: 10000 }, async t => {
  const requests = []
  const { send, read, setEndpoint } = await fixture(t, (msg, req, res) => {
    requests.push({ msg, headers: req.headers, url: req.url })
    if (msg.method === 'initialize') res.setHeader('Mcp-Session-Id', 'client-one')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.write('{"jsonrpc":"2.0",')
    res.end('"id":' + JSON.stringify(msg.id) + ',"result":{"protocolVersion":"2025-11-25"}}')
  })
  send(0, 'initialize')
  assert.equal((await read()).id, 0)
  send('first')
  assert.equal((await read()).id, 'first')
  await setEndpoint('b'.repeat(48))
  send('second')
  assert.equal((await read()).id, 'second')
  assert.equal(requests[1].url, '/mcp')
  assert.equal(requests[1].headers['mcp-session-id'], 'client-one')
  assert.equal(requests[1].headers['mcp-protocol-version'], '2025-11-25')
  assert.equal(requests[2].headers.authorization, 'Bearer ' + 'b'.repeat(48))
  assert.equal(requests[2].headers['mcp-session-id'], undefined)
  assert.equal(requests[2].headers['mcp-protocol-version'], undefined)
})

test('Concurrent stdio IDs stay distinct, cancellation closes the pending HTTP socket and permits ID reuse', { timeout: 10000 }, async t => {
  const pending = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const { send, read } = await fixture(t, (msg, _req, res) => {
    if (msg.params.hold) {
      res.on('close', closed.resolve)
      pending.resolve()
      return
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { actor: msg.params.actor } }))
  })
  send(1, 'tools/call', { hold: true })
  await pending.promise
  send(1)
  assert.equal((await read()).error.code, -32600)
  send('1', 'tools/call', { actor: '乙' })
  assert.deepEqual(await read(), { jsonrpc: '2.0', id: '1', result: { actor: '乙' } })
  send(undefined, 'notifications/cancelled', { requestId: 1 })
  await closed.promise
  send(1, 'tools/call', { actor: '甲' })
  assert.deepEqual(await read(), { jsonrpc: '2.0', id: 1, result: { actor: '甲' } })
})

test('No forwarding to arbitrary URLs, no redirects or automatic retries after an ambiguous write', { timeout: 10000 }, async t => {
  const calls = []
  const { child, send, read, setEndpoint } = await fixture(t, (msg, _req, res) => {
    calls.push(msg.id)
    if (msg.id === 'lost') { res.destroy(); return }
    if (msg.id === 'redirect') { res.writeHead(307, { location: '/other' }); res.end(); return }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 'wrong-id', result: {} }))
  })
  child.stdin.write('not-json\n')
  assert.equal((await read()).error.code, -32700)
  for (const id of ['lost', 'redirect', 'mismatch']) {
    send(id)
    const reply = await read()
    assert.equal(reply.id, id)
    assert.equal(reply.error.code, -32001)
  }
  await setEndpoint('a'.repeat(48), 'https://example.invalid/mcp')
  send(9)
  assert.equal((await read()).error.code, -32001)
  assert.deepEqual(calls, ['lost', 'redirect', 'mismatch'])
})

test('Closing Gemini stdin cancels pending calls and exits immediately', { timeout: 10000 }, async t => {
  const pending = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const { send, child, exited } = await fixture(t, (_msg, _req, res) => {
    res.on('close', closed.resolve)
    pending.resolve()
  })
  send('active')
  await pending.promise
  child.stdin.end()
  assert.deepEqual(await exited, [0, null])
  await closed.promise
})
