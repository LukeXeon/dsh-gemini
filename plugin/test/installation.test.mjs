import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataDir, defaultConnectorName, launchAgentLabel } from '../dist/installation.js'
import { installPackagedDaemon } from '../dist/daemon-launcher.js'

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'deepgemini test '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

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
