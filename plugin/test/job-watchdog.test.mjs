import test from 'node:test'
import assert from 'node:assert/strict'
import { JobStallWatchdog, detectInteractivePrompt } from '../dist/job-watchdog.js'

function createFakeHarness({ provider = 'dsh-gemini', initialStatus = 'idle' } = {}) {
  let now = 1_000_000
  const listeners = new Set()
  const jobsMap = new Map()
  const outputs = new Map()
  const followups = []
  const logs = []

  const agent = {
    status: initialStatus,
    session: {
      id: 'sess-1',
      requestHeader: () => ({ config: { provider, model: 'gemini-3-pro' } }),
    },
    inbox: { nextTurn: [], nextStep: [] },
    followup(msg) {
      followups.push(msg)
    },
  }

  const agents = new Map([['sess-1', agent]])

  const jobs = {
    events: {
      subscribe(_filter, listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    list(caller) {
      return Array.from(jobsMap.values()).filter(j => !caller || j.owner === caller)
    },
    get(id) {
      const job = jobsMap.get(id)
      if (!job) throw new Error(`unknown job ${id}`)
      return job
    },
    readAt(id, from) {
      const text = outputs.get(id) ?? ''
      const slice = text.slice(Math.max(0, from))
      return {
        chunks: slice.length > 0 ? [{ at: Math.max(0, from), text: slice, channel: 'stdout' }] : [],
        next: text.length,
        lossy: false,
      }
    },
  }

  const emit = (ev) => {
    for (const listener of listeners) listener(ev)
  }

  const startJob = ({ id = 'bash-1', kind = 'bash', label = 'npm test', owner = 'sess-1', initialOutput = '' } = {}) => {
    outputs.set(id, initialOutput)
    const job = {
      id,
      kind,
      label,
      owner,
      status: 'running',
      startedAt: now,
      output: { total: initialOutput.length, earliest: 0 },
    }
    jobsMap.set(id, job)
    emit({ type: 'registered', job })
    return job
  }

  const appendOutput = (id, chunk) => {
    const prev = outputs.get(id) ?? ''
    const next = prev + chunk
    outputs.set(id, next)
    const job = jobsMap.get(id)
    if (job) {
      job.output = { total: next.length, earliest: 0 }
      emit({ type: 'output', id, owner: job.owner, total: next.length })
    }
  }

  const settleJob = (id, status = 'completed') => {
    const job = jobsMap.get(id)
    if (!job) return
    job.status = status
    job.finishedAt = now
    emit({ type: 'settled', job, cause: 'producer', awaited: false })
  }

  const logger = {
    info: (m) => logs.push(m),
    warn: (m) => logs.push(m),
    error: (m) => logs.push(m),
    debug: (m) => logs.push(m),
  }

  const watchdog = new JobStallWatchdog({
    jobs,
    agents: {
      get: (id) => agents.get(id),
      list: () => Array.from(agents.values()),
    },
    providerId: 'dsh-gemini',
    logger,
    now: () => now,
    tickIntervalMs: 60_000,
  })
  watchdog.start()

  return {
    watchdog,
    agent,
    agents,
    jobsMap,
    followups,
    logs,
    advance(ms) {
      now += ms
      watchdog.tick()
    },
    setNow(ts) {
      now = ts
    },
    startJob,
    appendOutput,
    settleJob,
    emit,
  }
}

test('detectInteractivePrompt matches common interactive prompts and ignores normal logs', () => {
  assert.ok(detectInteractivePrompt('Proceed with installation? [y/N] '))
  assert.ok(detectInteractivePrompt('Are you sure you want to continue? (yes/no)'))
  assert.ok(detectInteractivePrompt('\u001b[33mEnter passphrase for key:\u001b[0m '))
  assert.ok(detectInteractivePrompt('Password: '))
  assert.ok(detectInteractivePrompt('Press any key to continue...'))
  assert.ok(detectInteractivePrompt('--More--'))
  assert.ok(detectInteractivePrompt('Overwrite existing file.txt?'))

  assert.equal(detectInteractivePrompt('   Compiling dsh-gemini-daemon v0.2.0'), null)
  assert.equal(detectInteractivePrompt('error[E0308]: mismatched types\n  --> src/main.rs:12:5'), null)
  assert.equal(detectInteractivePrompt('Downloading https://example.com/file.tar.gz'), null)
  assert.equal(detectInteractivePrompt(''), null)
})

test('JobStallWatchdog wakes idle Gemini early on interactive prompt and includes tail snapshot', () => {
  const h = createFakeHarness()
  try {
    h.startJob({ id: 'bash-prompt', label: 'rm -i foo.txt', initialOutput: 'remove foo.txt? [y/N] ' })

    // Before 20s: no wakeup.
    h.advance(15_000)
    assert.equal(h.followups.length, 0)

    // At 20s: fast-path interactive prompt wakeup fires.
    h.advance(5_000)
    assert.equal(h.followups.length, 1)
    const msg = h.followups[0]
    assert.equal(msg.role, 'user')
    assert.equal(msg.source.kind, 'dsh-gemini')
    assert.equal(msg.source.form, 'notice')
    assert.match(msg.content[0].text, /\[dsh-gemini watchdog\]/)
    assert.match(msg.content[0].text, /interactive yes\/no confirmation prompt/)
    assert.match(msg.content[0].text, /remove foo\.txt\? \[y\/N\]/)
    assert.match(msg.content[0].text, /job_kill/)
  } finally {
    h.watchdog.stop()
  }
})

test('JobStallWatchdog defers interactive wakeup while agent is busy and fires once idle', () => {
  const h = createFakeHarness({ initialStatus: 'running' })
  try {
    h.startJob({ id: 'bash-busy', label: 'ssh prod', initialOutput: 'Password: ' })

    h.advance(25_000)
    assert.equal(h.followups.length, 0)

    // Agent finishes turn and becomes idle; next tick immediately delivers the interactive wakeup.
    h.agent.status = 'idle'
    h.advance(5_000)
    assert.equal(h.followups.length, 1)
    assert.match(h.followups[0].content[0].text, /credential or authentication prompt/)
  } finally {
    h.watchdog.stop()
  }
})

test('JobStallWatchdog applies exponential silence backoff and stops after final nudge', () => {
  const h = createFakeHarness()
  try {
    h.startJob({ id: 'bash-hang', label: 'sleep 9999', initialOutput: 'starting...\n' })

    // 85s: still below 90s initial silence threshold.
    h.advance(85_000)
    assert.equal(h.followups.length, 0)

    // 90s: 1st nudge.
    h.advance(5_000)
    assert.equal(h.followups.length, 1)
    assert.match(h.followups[0].content[0].text, /no new output for 1m30s/)

    // +175s (below 180s backoff): no nudge.
    h.advance(175_000)
    assert.equal(h.followups.length, 1)

    // +5s (= 180s since 1st nudge): 2nd nudge.
    h.advance(5_000)
    assert.equal(h.followups.length, 2)

    // +360s: 3rd nudge.
    h.advance(360_000)
    assert.equal(h.followups.length, 3)

    // +720s: 4th (final) silence nudge.
    h.advance(720_000)
    assert.equal(h.followups.length, 4)
    assert.match(h.followups[3].content[0].text, /will now pause/)

    // After the final silence nudge, no further nudges (including wall-clock) fire while still silent.
    h.advance(30 * 60_000)
    assert.equal(h.followups.length, 4)
    h.advance(60 * 60_000)
    assert.equal(h.followups.length, 4)
  } finally {
    h.watchdog.stop()
  }
})

test('JobStallWatchdog resets silence backoff when new output arrives', () => {
  const h = createFakeHarness()
  try {
    h.startJob({ id: 'bash-build', label: 'cargo build --release', initialOutput: 'Compiling a\n' })

    // First silence nudge at 90s.
    h.advance(90_000)
    assert.equal(h.followups.length, 1)

    // New output arrives -> resets silence timer and backoff schedule.
    h.advance(30_000)
    h.appendOutput('bash-build', 'Compiling b\n')

    // 80s after new output: quiet.
    h.advance(80_000)
    assert.equal(h.followups.length, 1)

    // 90s after new output (reset back to 90s, not 180s): wakes again with latest tail.
    h.advance(10_000)
    assert.equal(h.followups.length, 2)
    assert.match(h.followups[1].content[0].text, /Compiling b/)
  } finally {
    h.watchdog.stop()
  }
})

test('JobStallWatchdog fires wall-clock check for continuously logging runaway jobs', () => {
  const h = createFakeHarness()
  try {
    h.startJob({ id: 'bash-loop', label: 'yes | head -c 100000000', initialOutput: 'tick 0\n' })

    // Keep emitting output every 30s so silence never triggers.
    for (let i = 1; i <= 19; i++) {
      h.advance(30_000)
      h.appendOutput('bash-loop', `tick ${i}\n`)
    }
    assert.equal(h.followups.length, 0)

    // At 10m (600s), wall-clock cap triggers even though output just arrived.
    h.advance(30_000)
    assert.equal(h.followups.length, 1)
    assert.match(h.followups[0].content[0].text, /has been running for 10m without exiting/)
  } finally {
    h.watchdog.stop()
  }
})

test('JobStallWatchdog ignores non-dsh-gemini sessions, non-empty inbox, and settled jobs', () => {
  // Non-dsh-gemini provider should never be woken.
  const other = createFakeHarness({ provider: 'deepseek-official' })
  try {
    other.startJob({ id: 'bash-other', label: 'sleep 999' })
    other.advance(120_000)
    assert.equal(other.followups.length, 0)
  } finally {
    other.watchdog.stop()
  }

  // Non-empty inbox suppresses wakeup until drained.
  const queued = createFakeHarness()
  try {
    queued.startJob({ id: 'bash-q', label: 'sleep 999' })
    queued.agent.inbox.nextTurn.push({ id: 'pending-1' })
    queued.advance(100_000)
    assert.equal(queued.followups.length, 0)

    queued.agent.inbox.nextTurn.length = 0
    queued.advance(5_000)
    assert.equal(queued.followups.length, 1)

    // Settled job is removed and never wakes again.
    queued.settleJob('bash-q', 'completed')
    assert.equal(queued.watchdog.trackedCount, 0)
    queued.advance(600_000)
    assert.equal(queued.followups.length, 1)
  } finally {
    queued.watchdog.stop()
  }
})
