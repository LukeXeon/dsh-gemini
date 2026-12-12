// Opt-in integration test. Uses a real, signed-in Gemini desktop session and
// the DSH Web RPC interface. Keep credentials out of argv, fixtures and logs.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

const actors = { alpha: '+', beta: '*' }
const names = Object.keys(actors)
const prompt = [
  '在当前测试项目完成 DSH Agent Team 测试。只用本轮指定的本地 MCP 应用和当前模型，禁止联网、Shell 和其他应用。',
  '你是 lead。用 team_task_create 创建两个独立任务，分别把 alpha.mjs 的减法修为加法、beta.mjs 的减法修为乘法。',
  '用 subagent 启动可继续的 alpha 和 beta 两位成员。两位都启动后再等待，不代替成员访问文件。',
  '告知每位成员自己的任务 ID 和文件。成员通过 team_task_update 认领任务，read 读取自己的文件，edit 只改运算符，保留首行。',
  '成员用 team_task_update 完成任务，send_message 将文件首行随机码发给 lead。不访问其他文件，不嵌套代理。',
  'lead 收齐后用 team_task_list 核实两个任务，最后回复负责人、状态和两个完整随机码。',
].join('\n')

async function connect() {
  let url
  try { url = new URL(process.env.DSH_WEB_URL) } catch { throw Error('Set DSH_WEB_URL to the local DSH Web sign-in link') }
  delete process.env.DSH_WEB_URL
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || !url.searchParams.has('token') || url.username || url.password) throw Error('Expected a loopback DSH Web sign-in link')
  const login = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) })
  const cookie = login.headers.getSetCookie()[0]?.split(';')[0]
  if (login.status !== 303 || !cookie) throw Error('DSH Web login failed')
  const origin = url.origin
  async function request(path, body) {
    const res = await fetch(origin + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { cookie, origin, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (!res.ok) throw Error(path + ' HTTP ' + res.status)
    return res.json()
  }
  const rpc = async (method, args) => {
    const { result } = await request('/api/' + method, {
      type: 'client-request', rpcId: randomUUID(), method, payload: { args },
    })
    if (!result.ok) throw Error(method + ' failed')
    return result.value
  }
  const events = async address => (await rpc('session/page', {
    request: { address, maxMessages: 500 },
  })).records.map(row => row.event).filter(Boolean)
  return { rpc, events, status: () => request('/deepgemini/status') }
}

function source(name, nonce, op) {
  return '// ' + name.toUpperCase() + '-' + nonce + '\nexport function ' + name + '(a,b) { return a ' + op + ' b }\n'
}

async function start(host) {
  const health = await host.status()
  assert.ok(health.online && health.axTrusted && health.defaultProvider === 'gemini-desktop',
    'Select DeepGemini as the default model and check Accessibility before running this test')
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'deepgemini-team-')))
  const cwd = join(dir, 'workspace')
  const nonces = {}
  await mkdir(cwd, { mode: 0o700 })
  for (const name of names) {
    nonces[name] = randomBytes(7).toString('hex')
    await writeFile(join(cwd, name + '.mjs'), source(name, nonces[name], '-'))
  }
  const { sessionId } = await host.rpc('session/create', { request: { cwd } })
  const state = { cwd, sessionId, nonces }
  const receipt = join(dir, 'run.json')
  await writeFile(receipt, JSON.stringify(state), { mode: 0o600 })
  console.log('Test run', receipt)
  await host.rpc('agentTeams/setEnabled', { agentId: sessionId, enabled: true })
  const result = await host.rpc('session/prompt', { request: {
    sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: prompt }],
  } })
  assert.ok(result.accepted)
  return state
}

const data = (events, type) => events.filter(e => e.type === type).map(e => e.data)
function checkLoop(events, name) {
  const calls = data(events, 'tool/call')
  const results = data(events, 'tool/result').map(row => row.message)
  assert.ok(data(events, 'request/context').some(row => row.provider === 'gemini-desktop'), name)
  assert.ok(data(events, 'turn/end').every(row => row.reason.kind === 'completed'), name + ' had a failed turn')
  assert.equal(new Set(calls.map(c => c.callId)).size, calls.length, name + ' duplicate tool call id')
  assert.deepEqual(results.map(r => r.toolCallId).sort(), calls.map(c => c.callId).sort(), name + ' missing tool results')
  assert.ok(results.every(r => !r.isError), name + ' had a tool error')
  console.log(name, calls.map(c => c.name).join(' → '))
  return calls
}

async function verify(host, state) {
  const { cwd, sessionId, nonces } = state
  let last
  for (let attempt = 0; attempt < 180; attempt++) {
    const lead = await host.events({ kind: 'session', sessionId })
    const tasks = data(lead, 'team/task').map(e => e.task)
    const roster = data(lead, 'subagent/catalog')
    const members = names.map(name => tasks.findLast(task => task.ownerName === name))
    const report = data(lead, 'assistant/message').at(-1)?.message.content
      ?.filter(block => block.type === 'text').map(block => block.text).join('') ?? ''
    const progress = JSON.stringify({ activated: roster.length, tasks: members.map(t => t?.status), lead: lead.at(-1)?.type })
    if (progress !== last) console.log(progress)
    last = progress
    if (members.every(t => t?.status === 'completed') && lead.at(-1)?.type === 'turn/end'
      && names.every(name => report.includes(name.toUpperCase() + '-' + nonces[name]))) {
      const calls = checkLoop(lead, 'lead')
      for (const tool of ['team_task_create', 'subagent']) assert.equal(calls.filter(c => c.name === tool).length, 2)
      assert.ok(calls.some(c => c.name === 'team_task_list'))
      assert.ok(!calls.some(c => ['read', 'edit', 'write', 'bash'].includes(c.name)))
      assert.equal(new Set(members.map(t => t.id)).size, 2)
      assert.equal(new Set(members.map(t => t.ownerId)).size, 2)
      for (const task of members) {
        const name = task.ownerName
        const member = roster.find(r => r.childId === task.ownerId)
        assert.equal(member?.name, name)
        assert.deepEqual(tasks.filter(t => t.id === task.id).map(t => t.revision), [1, 2, 3])
        const child = await host.events({ kind: 'subagent', parentSessionId: sessionId, childSessionId: member.childId, mode: member.mode })
        const actions = checkLoop(child, name)
        for (const tool of ['read', 'send_message']) assert.ok(actions.some(c => c.name === tool))
        assert.equal(actions.filter(c => c.name === 'edit').length, 1)
        assert.ok(actions.filter(c => ['read', 'edit'].includes(c.name)).every(c => c.arguments.includes(name + '.mjs')))
        assert.ok(!actions.some(c => ['subagent', 'bash', 'write'].includes(c.name)))
        const actual = await readFile(join(cwd, name + '.mjs'), 'utf8')
        assert.equal(actual, source(name, nonces[name], actors[name]))
      }
      console.log('Verified separate agents, revisions, edits, tool results and both nonces')
      return
    }
    if (process.argv[2] === '--verify') throw Error('This run is incomplete')
    await delay(5000)
  }
  throw Error('Timed out. Inspect the test session in DSH. No tool calls were retried.')
}

const host = await connect()
if (process.argv[2] && process.argv[2] !== '--verify') throw Error('Expected --verify <run.json> or no arguments')
const state = process.argv[2] ? JSON.parse(await readFile(process.argv[3], 'utf8')) : await start(host)
await verify(host, state)
