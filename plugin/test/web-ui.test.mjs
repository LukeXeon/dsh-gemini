import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DaemonClient } from '../dist/daemon-client.js'
import { registerWebUiRoutes } from '../dist/web-ui.js'

function createMockWebServer() {
  const routes = []
  const srv = {
    register(route) {
      routes.push(route)
      return () => {
        const idx = routes.indexOf(route)
        if (idx >= 0) routes.splice(idx, 1)
      }
    },
  }
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    // Mirror DSH host webserver prefix semantics: exact match, or prefix p matching p and p/<anything>.
    const matched = routes.find((r) => (
      r.kind === 'exact'
        ? pathname === r.path
        : (pathname === r.path || pathname.startsWith(`${r.path}/`))
    ))
    if (!matched) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    await matched.handler(req, res)
  })
  return { srv, server, routes }
}

test('registerWebUiRoutes serves static UI assets, blocks path traversal, and bridges invoke commands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deepgemini-webui-'))
  await mkdir(join(dir, 'assets'), { recursive: true })
  await writeFile(join(dir, 'index.html'), '<!doctype html><html><body>DeepGemini UI</body></html>', 'utf8')
  await writeFile(join(dir, 'assets', 'app.js'), 'console.log("ok")', 'utf8')

  const xpcCalls = []
  const fakeTransport = {
    serviceName: 'io.deepgemini.test',
    async request(method, payload) {
      xpcCalls.push({ method, payload: JSON.parse(payload) })
      if (method === 'dashboard') {
        return JSON.stringify({
          status: { phase: 'ready', running: true, installed: true, quota: 'ok' },
          telemetry: { tokenUsage: { totalTokens: 123 } },
          resetEpoch: 2,
        })
      }
      if (method === 'telemetry_reset') {
        return JSON.stringify({ ok: true, resetEpoch: 3 })
      }
      if (method === 'window_set') {
        return JSON.stringify({ ok: true })
      }
      return JSON.stringify({ ok: true })
    },
    close() {},
  }
  const daemon = new DaemonClient(fakeTransport)
  let resetEpochSeen = 0
  let mutateCount = 0
  let ensureDaemonCount = 0

  const { srv, server } = createMockWebServer()
  const dispose = registerWebUiRoutes(srv, {
    daemon,
    webUiDir: dir,
    onResetTokenUsage: (epoch) => { resetEpochSeen = epoch },
    onMutate: () => { mutateCount += 1 },
    ensureDaemon: async () => {
      ensureDaemonCount += 1
      return true
    },
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  try {
    // 1. Exact /deepgemini/ui redirects to /deepgemini/ui/ preserving query string
    const redir = await fetch(`${baseUrl}/deepgemini/ui?embed=1&theme=dark`, { redirect: 'manual' })
    assert.equal(redir.status, 302)
    assert.equal(redir.headers.get('location'), '/deepgemini/ui/?embed=1&theme=dark')

    // 2. Static index.html and asset serving
    const htmlRes = await fetch(`${baseUrl}/deepgemini/ui/?embed=1`)
    assert.equal(htmlRes.status, 200)
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/)
    assert.ok((await htmlRes.text()).includes('DeepGemini UI'))

    const jsRes = await fetch(`${baseUrl}/deepgemini/ui/assets/app.js`)
    assert.equal(jsRes.status, 200)
    assert.match(jsRes.headers.get('content-type') || '', /javascript/)
    assert.match(jsRes.headers.get('cache-control') || '', /immutable/)

    // 3. Path traversal is rejected (use raw http.request so WHATWG fetch does not normalize %2e%2e)
    const escapeStatus = await new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: server.address().port,
          path: '/deepgemini/ui/%2e%2e%2fpackage.json',
          method: 'GET',
        },
        (res) => {
          res.resume()
          resolve(res.statusCode)
        },
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(escapeStatus, 403)

    // 4. Invoke bridge forwards commands and updates hooks
    const dashRes = await fetch(`${baseUrl}/deepgemini/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'get_dashboard' }),
    })
    assert.equal(dashRes.status, 200)
    const dashJson = await dashRes.json()
    assert.equal(dashJson.ok, true)
    assert.equal(dashJson.result.status.phase, 'ready')
    assert.equal(dashJson.result.xpcService, 'io.deepgemini.test')

    const resetRes = await fetch(`${baseUrl}/deepgemini/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'reset_token_usage' }),
    })
    assert.equal(resetRes.status, 200)
    assert.equal((await resetRes.json()).result, 3)
    assert.equal(resetEpochSeen, 3)
    assert.equal(mutateCount, 1)

    const winRes = await fetch(`${baseUrl}/deepgemini/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'set_window', args: { show: true } }),
    })
    assert.equal(winRes.status, 200)
    assert.deepEqual(xpcCalls.at(-1), { method: 'window_set', payload: { show: true } })

    const ensureRes = await fetch(`${baseUrl}/deepgemini/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'ensure_daemon' }),
    })
    assert.equal(ensureRes.status, 200)
    assert.equal((await ensureRes.json()).result.online, true)
    assert.equal(ensureDaemonCount, 1)

    const badCmd = await fetch(`${baseUrl}/deepgemini/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'unknown_cmd' }),
    })
    assert.equal(badCmd.status, 500)
    assert.equal((await badCmd.json()).ok, false)
  } finally {
    dispose()
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
