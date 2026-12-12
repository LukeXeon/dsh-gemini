import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataDir, defaultConnectorName, launchAgentLabel } from '../dist/installation.js'
import { installPackagedDaemon } from '../dist/daemon-launcher.js'
import { DaemonClient } from '../dist/daemon-client.js'

test('First send waits through a stale lease and pending enrollment, then submits exactly once', async () => {
  const url = 'http://127.0.0.1:41720/mcp'
  const probes = [
    { registered: true, configuredUrl: 'http://127.0.0.1:42000/mcp' },
    { registered: false, configuredUrl: url },
    { registered: true, configuredUrl: url },
  ]
  let submissions = 0
  const daemon = new DaemonClient({
    async request(method) {
      assert.equal(method, 'health')
      return JSON.stringify({ mcpConfig: probes.shift() })
    },
    async openStream(method) {
      assert.equal(method, 'send_turn')
      assert.equal(probes.length, 0)
      submissions++
      return { nextEvent: async () => null, close() {} }
    },
  })
  daemon.requireMcpEndpoint(() => url)
  await Array.fromAsync(daemon.sendTurnStream({ text: '<dsh-turn sid="alpha" />' }))
  assert.equal(submissions, 1)
})

test('Cancellation and connector errors during setup never open a turn stream', async () => {
  const url = 'http://127.0.0.1:41720/mcp'
  let error
  let submissions = 0
  const daemon = new DaemonClient({
    async request() {
      return JSON.stringify({ mcpConfig: { registered: false, configuredUrl: url, error } })
    },
    async openStream() { submissions++; throw Error('unexpected submission') },
  })
  daemon.requireMcpEndpoint(() => url)
  const payload = { text: '<dsh-turn sid="beta" />' }
  const abort = new AbortController()
  const first = Array.fromAsync(daemon.sendTurnStream(payload, abort.signal))
  abort.abort()
  await assert.rejects(first, { name: 'AbortError' })
  error = 'enrollment failed'
  await assert.rejects(Array.fromAsync(daemon.sendTurnStream(payload)), /enrollment failed/)
  assert.equal(submissions, 0)
})

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'deepgemini test '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

test('Native reload waits for launchd to release the old label, then probes XPC without forcing a second restart', t => {
  const home = tempHome(t)
  const script = fileURLToPath(new URL('../../scripts/reload-agent.sh', import.meta.url))
  const stub = (name, body) => {
    const path = join(home, name)
    writeFileSync(path, '#!/bin/bash\n' + body + '\n', { mode: 0o700 })
    return path
  }
  stub('sleep', 'exit 0')
  stub('launchctl', `
echo "$*" >> "$HOME/calls"
case "$1" in
  print|bootout) exit 0 ;;
  bootstrap)
    [[ -e "$HOME/fail" ]] && exit 1
    [[ -e "$HOME/exited" ]] && exit 0
    touch "$HOME/exited"
    exit 1 ;;
  kickstart) [[ "$2" != "-k" ]] ;;
esac`)
  const plist = join(home, 'test.plist')
  writeFileSync(plist, '')
  const bin = stub('daemon', 'echo "$*" >> "$HOME/calls"')
  const run = () => execFileSync('/bin/bash', [script, 'gui/123', 'test', plist, bin], {
    env: { HOME: home, PATH: home + ':/usr/bin:/bin' }, stdio: 'pipe',
  })
  assert.match(run().toString(), /XPC ready/)
  assert.deepEqual(readFileSync(join(home, 'calls'), 'utf8').trim().split('\n'), [
    'print gui/123/test', 'bootout gui/123/test', 'bootstrap gui/123 ' + plist,
    'bootstrap gui/123 ' + plist, 'kickstart gui/123/test', 'ctl health',
  ])
  writeFileSync(join(home, 'fail'), '')
  assert.throws(run, /Could not register/)
})

test('Fresh and upgraded profiles agree on XPC identity across shell, TypeScript and the native binding', t => {
  const home = tempHome(t)
  const agents = join(home, 'Library', 'LaunchAgents')
  mkdirSync(agents, { recursive: true })
  const script = fileURLToPath(new URL('../../scripts/identity.sh', import.meta.url))
  const native = fileURLToPath(new URL('../native/deepgemini-xpc.node', import.meta.url))
  function check(label) {
    assert.equal(launchAgentLabel(home), label)
    const env = { ...process.env, HOME: home }
    const shell = execFileSync('/bin/bash', ['-c', 'source "$1" && printf %s "$LABEL"', '_', script], { env })
    assert.equal(shell.toString(), label)
    const binding = execFileSync(process.execPath, ['-e', 'process.stdout.write(require(process.argv[1]).defaultXpcServiceName())', native], { env })
    assert.equal(binding.toString(), label + '.xpc')
  }
  check('io.deepgemini.daemon')
  writeFileSync(join(agents, 'io.dsh.gemini-daemon.plist'), '')
  check('io.dsh.gemini-daemon')
  writeFileSync(join(agents, 'io.deepgemini.daemon.plist'), '')
  check('io.deepgemini.daemon')
})

test('An upgrade keeps the enrollment and previous data together, without guessing an unrelated connector name', t => {
  const home = tempHome(t)
  const legacy = join(home, '.dsh-gemini')
  const current = join(home, '.deepgemini')
  assert.equal(dataDir(home), current)
  assert.equal(defaultConnectorName(home), 'DeepGemini')
  mkdirSync(legacy)
  writeFileSync(join(legacy, 'connector-id'), 'dsh-abc123\n')
  assert.equal(dataDir(home), legacy)
  assert.equal(defaultConnectorName(home), 'dsh')
  mkdirSync(current)
  assert.equal(dataDir(home), current)
  writeFileSync(join(current, 'connector-id'), 'other-123456')
  assert.equal(defaultConnectorName(home), 'DeepGemini')
})

test('The package patch resolves by name, and UI and native payloads ship with the same version', () => {
  const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
  const pkg = JSON.parse(read('package.json'))
  const patch = read(pkg.dsh.bundle.patch)
  assert.match(patch, /- id: deepgemini\s+name: deepgemini\s*$/)
  assert.doesNotMatch(patch, /dist\/|\/Users\/|\.\.\//)
  assert.equal(pkg.version, JSON.parse(read('crates/daemon/tauri.conf.json')).version)
  assert.equal(pkg.version, JSON.parse(read('crates/daemon/web/package.json')).version)
  assert.ok(read('scripts/build-app.sh').includes('<string>' + pkg.version + '</string>'))
  assert.ok(read('Cargo.toml').includes('version = "' + pkg.version + '"'))
  for (const file of ['scripts/identity.sh', 'scripts/build-app.sh', 'plugin/native/deepgemini-xpc.node', 'plugin/native/deepgemini-daemon']) {
    assert.ok(pkg.files.includes(file), file)
  }
})

test('An incomplete distribution fails before attempting a LaunchAgent installation', async t => {
  const home = tempHome(t)
  await assert.rejects(installPackagedDaemon(home, join(home, 'Applications')), /package is incomplete/)
})
