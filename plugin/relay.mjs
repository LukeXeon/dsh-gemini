// Gemini starts a fresh stdio client for each approval. Its execution client can
// go from initialize directly to tools/call, independently of discovery.
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'

const requests = new Map()
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = packet => process.stdout.write(JSON.stringify(packet) + '\n')
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })
let session
let version

async function forward(line) {
  let message
  try { message = JSON.parse(line) } catch { return fail(null, -32700, 'Invalid JSON') }
  const { id, method, params } = message ?? {}
  if (method === 'notifications/cancelled') {
    requests.get(params?.requestId)?.abort()
    return
  }
  if (id == null && method !== 'notifications/initialized') return
  if (id != null && requests.has(id)) return fail(id, -32600, 'Duplicate request id')
  const controller = new AbortController()
  if (id != null) requests.set(id, controller)
  try {
    const { serverUrl, token } = JSON.parse(readFileSync(new URL('endpoint.json', import.meta.url), 'utf8'))
    if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(serverUrl) || !/^[a-f0-9]{48}$/.test(token)) {
      throw new Error('Invalid endpoint')
    }
    // Never retry a tool invocation, including after a lost HTTP response.
    const response = await fetch(serverUrl, {
      method: 'POST', body: line, redirect: 'error',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token,
        ...(session && version ? { 'Mcp-Session-Id': session, 'MCP-Protocol-Version': version } : {}),
      },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(method === 'tools/call' ? 300000 : 10000)]),
    })
    if (!response.ok) throw new Error('Bridge unavailable')
    if (id == null) return
    const packet = await response.json()
    if (packet.id !== id || packet.jsonrpc !== '2.0') throw new Error('Mismatched MCP response')
    if (method === 'initialize') {
      session = response.headers.get('mcp-session-id')
      version = packet.result?.protocolVersion
    }
    if (!controller.signal.aborted) send(packet)
  } catch {
    if (id != null && !controller.signal.aborted) fail(id, -32001, 'DSH bridge unavailable. Check DSH Gemini connection before retrying.')
  } finally {
    if (id != null) requests.delete(id)
  }
}

input.on('line', line => { if (line.trim()) void forward(line) })
input.on('close', () => { for (const req of requests.values()) req.abort() })
process.stdout.on('error', () => input.close())
