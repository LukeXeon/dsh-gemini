import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TokenUsageTracker } from '../dist/tokenizer.js'
import {
  backfillFromSessionPersistence,
  extractGeminiTurnsFromSessionEvents,
  formatLocalDateKey,
  formatLocalHourKey,
} from '../dist/token-activity.js'

test('TokenUsageTracker buckets by local calendar date, hour, and model and persists across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gemini-tok-test-'))
  const storagePath = join(dir, 'token_usage.json')
  try {
    // Construct explicit local timestamps at 23:45 and next-day 00:15 to guard against UTC date-shift bugs.
    const day1Late = new Date(2026, 11, 9, 23, 45, 0).getTime()
    const day2Early = new Date(2026, 11, 10, 0, 15, 0).getTime()
    const k1 = formatLocalDateKey(day1Late)
    const k2 = formatLocalDateKey(day2Early)
    assert.equal(k1, '2026-12-09')
    assert.equal(k2, '2026-12-10')
    assert.equal(formatLocalHourKey(day1Late), '2026-12-09T23')
    assert.equal(formatLocalHourKey(day2Early), '2026-12-10T00')

    const tracker1 = new TokenUsageTracker({ storagePath })
    tracker1.record(
      { inputTokens: 1200, cacheReadTokens: 4800, outputTokens: 900, reasoningTokens: 200, totalTokens: 6900 },
      { model: 'Gemini 3.1 Pro', sessionId: 'sess_a', timestampMs: day1Late },
    )
    tracker1.record(
      { inputTokens: 500, cacheReadTokens: 1500, outputTokens: 400, totalTokens: 2400 },
      { model: 'Neon', sessionId: 'sess_a', timestampMs: day2Early },
    )

    assert.equal(tracker1.getTodayTokens(day2Early), 2400)

    // Reload in a fresh tracker instance to verify durable persistence
    const tracker2 = new TokenUsageTracker({ storagePath })
    const stats = tracker2.getStats()
    assert.equal(stats.turns, 2)
    assert.equal(stats.totalTokens, 9300)
    assert.equal(stats.totalCacheReadTokens, 6300)
    assert.equal(stats.daily['2026-12-09'].totalTokens, 6900)
    assert.equal(stats.daily['2026-12-10'].totalTokens, 2400)
    assert.equal(stats.hourOfDay[23], 6900)
    assert.equal(stats.hourOfDay[0], 2400)
    assert.equal(stats.models['Gemini 3.1 Pro'].totalTokens, 6900)
    assert.equal(stats.models.Neon.totalTokens, 2400)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Historical sessionPersistence backfill handles fork offsets, non-Gemini filtering, race interleaving, and reset epochs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gemini-backfill-test-'))
  const storagePath = join(dir, 'token_usage.json')
  try {
    const tDay1 = new Date(2026, 11, 8, 14, 20, 0).getTime()
    const tDay2 = new Date(2026, 11, 9, 10, 5, 0).getTime()
    const tStartup = new Date(2026, 11, 10, 10, 0, 0).getTime()
    const tLiveAfterStartup = tStartup + 15_000

    const storedSessions = new Map([
      // Session 1: 2 historical Gemini turns + 1 post-startup live turn already written to disk
      ['sess_active', {
        inheritedEventCount: 0,
        events: [
          { seq: 0, time: tDay1 - 1000, type: 'request/header', data: { header: { config: { provider: 'gemini-desktop', model: 'Carbon' } } } },
          { seq: 1, time: tDay1 - 500, type: 'turn/start', data: { turn: 1 } },
          {
            seq: 2,
            time: tDay1,
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 4,
              usage: { inputTokens: 1000, cacheReadTokens: 3000, outputTokens: 500, reasoningTokens: 50, totalTokens: 4500 },
              message: { role: 'assistant', content: [{ type: 'text', text: 'done 1' }], source: { provider: 'gemini-desktop', model: 'Carbon' } },
            },
          },
          // Auxiliary 0-token title message must be ignored
          {
            seq: 3,
            time: tDay1 + 50,
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 5,
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
              message: { role: 'assistant', content: [{ type: 'text', text: 'Title' }], source: { provider: 'gemini-desktop', model: 'Carbon' } },
            },
          },
          { seq: 4, time: tDay2 - 500, type: 'turn/start', data: { turn: 2 } },
          {
            seq: 5,
            time: tDay2,
            type: 'assistant/message',
            data: {
              turn: 2,
              step: 1,
              usage: { inputTokens: 2000, cacheReadTokens: 4000, outputTokens: 800, totalTokens: 6800 },
              message: { role: 'assistant', content: [{ type: 'text', text: 'done 2' }], source: { provider: 'gemini-desktop', model: 'Carbon' } },
            },
          },
          // Turn 3 happened AFTER tStartup (handled by live record() in current process)
          { seq: 6, time: tLiveAfterStartup - 200, type: 'turn/start', data: { turn: 3 } },
          {
            seq: 7,
            time: tLiveAfterStartup,
            type: 'assistant/message',
            data: {
              turn: 3,
              step: 1,
              usage: { inputTokens: 600, cacheReadTokens: 1400, outputTokens: 300, totalTokens: 2300 },
              message: { role: 'assistant', content: [{ type: 'text', text: 'live 3' }], source: { provider: 'gemini-desktop', model: 'Carbon' } },
            },
          },
        ],
      }],
      // Session 2: Forked session inheriting first 6 events from sess_active, plus 1 new child turn
      ['sess_fork_child', {
        inheritedEventCount: 6,
        events: [
          // Simulated read(offset=6) slice starts from seq 6 only
          ...Array.from({ length: 6 }, (_, idx) => ({
            seq: idx,
            time: tDay1,
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 1,
              usage: { inputTokens: 99999, outputTokens: 99999, totalTokens: 199998 },
              message: { role: 'assistant', content: [], source: { provider: 'gemini-desktop', model: 'Carbon' } },
            },
          })),
          { seq: 6, time: tDay2 + 3600_000, type: 'turn/start', data: { turn: 3 } },
          {
            seq: 7,
            time: tDay2 + 3605_000,
            type: 'assistant/message',
            data: {
              turn: 3,
              step: 1,
              usage: { inputTokens: 400, outputTokens: 200, totalTokens: 600 },
              message: { role: 'assistant', content: [{ type: 'text', text: 'fork own turn' }], source: { provider: 'gemini-desktop', model: 'Neon' } },
            },
          },
        ],
      }],
      // Session 3: Non-Gemini provider session (must be ignored)
      ['sess_other_provider', {
        inheritedEventCount: 0,
        events: [
          { seq: 0, time: tDay1, type: 'request/header', data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } } } },
          {
            seq: 1,
            time: tDay1 + 100,
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 1,
              usage: { inputTokens: 50000, outputTokens: 10000, totalTokens: 60000 },
              message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], source: { provider: 'deepseek-official', model: 'deepseek-chat' } },
            },
          },
        ],
      }],
    ])

    const mockPersistence = {
      async list() {
        return [...storedSessions.entries()].map(([id, s]) => ({
          header: { id },
          eventCount: s.events.length,
        }))
      },
      async open(id) {
        const s = storedSessions.get(id)
        return {
          inheritedEventCount: s.inheritedEventCount,
          async read(offset = 0) {
            return { events: s.events.slice(offset) }
          },
          async close() {},
        }
      },
    }

    // Exercise Race B: live turn 3 records BEFORE startup backfill runs!
    const tracker = new TokenUsageTracker({ storagePath })
    tracker.record(
      { inputTokens: 600, cacheReadTokens: 1400, outputTokens: 300, totalTokens: 2300 },
      { model: 'Carbon', sessionId: 'sess_active', timestampMs: tLiveAfterStartup },
    )

    const res1 = await backfillFromSessionPersistence(tracker, mockPersistence, 'gemini-desktop', tStartup)
    assert.equal(res1.importedTurns, 3, 'Should import 2 historical turns from sess_active + 1 own turn from sess_fork_child')
    assert.equal(tracker.getStats().turns, 4)
    assert.equal(tracker.getStats().totalTokens, 2300 + 4500 + 6800 + 600)

    // Simulate dsh web restart later: all 4 turns are now < nextStartup, must import 0 duplicates!
    const trackerAfterRestart = new TokenUsageTracker({ storagePath })
    const res2 = await backfillFromSessionPersistence(
      trackerAfterRestart,
      mockPersistence,
      'gemini-desktop',
      tLiveAfterStartup + 60_000,
    )
    assert.equal(res2.importedTurns, 0, 'Restart must never double-count turns that were recorded live')
    assert.equal(trackerAfterRestart.getStats().turns, 4)
    assert.equal(trackerAfterRestart.getStats().totalTokens, 14200)

    // Simulate user clicking "清空统计" -> subsequent backfill must respect resetAtMs
    trackerAfterRestart.reset(2, tLiveAfterStartup + 1000)
    const res3 = await backfillFromSessionPersistence(
      trackerAfterRestart,
      mockPersistence,
      'gemini-desktop',
      tLiveAfterStartup + 120_000,
    )
    assert.equal(res3.importedTurns, 0, 'Turns older than resetAtMs must remain cleared')
    assert.equal(trackerAfterRestart.getStats().totalTokens, 0)
    assert.equal(trackerAfterRestart.resetEpoch, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('extractGeminiTurnsFromSessionEvents estimates fallback tokens for legacy pre-tokenizer Gemini turns', () => {
  const turns = extractGeminiTurnsFromSessionEvents([
    { seq: 0, time: 1796700000000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 1796700000100, type: 'user/message', data: { role: 'user', content: '帮我检查一下代码逻辑' } },
    {
      seq: 2,
      time: 1796700005000,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '检查完毕，未发现异常。' }],
          source: {
            replayState: { response: { geminiChatId: 'c_legacy_1', syncedCount: 2 } },
          },
        },
      },
    },
  ])
  assert.equal(turns.length, 1)
  assert.ok(turns[0].usage.totalTokens > 10)
})

test('Control panel activity.js renders 36-week GitHub heatmap, streaks, stacked trend chart, and model breakdown cleanly', async () => {
  const renderSrc = await readFile(new URL('../../crates/daemon/ui/render.js', import.meta.url), 'utf8')
  const activitySrc = await readFile(new URL('../../crates/daemon/ui/activity.js', import.meta.url), 'utf8')

  const elements = new Map()
  const makeEl = (id) => ({
    id,
    textContent: '',
    innerHTML: '',
    title: '',
    style: {},
    dataset: {},
    offsetWidth: 200,
    offsetHeight: 54,
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c) },
      remove(c) { this._set.delete(c) },
      toggle(c, on) { if (on) this._set.add(c); else this._set.delete(c) },
      contains(c) { return this._set.has(c) },
    },
    addEventListener(ev, fn) {
      this._listeners = this._listeners || {}
      this._listeners[ev] = fn
    },
    getBoundingClientRect: () => ({ left: 100, top: 200, bottom: 214, width: 13, height: 13 }),
  })
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id))
    return elements.get(id)
  }

  const rangeBtns = ['24h', '7d', '30d', 'all'].map((r) => {
    const b = makeEl(`range-${r}`)
    b.dataset.activityRange = r
    return b
  })
  const modeBtns = ['trend', 'hours'].map((m) => {
    const b = makeEl(`mode-${m}`)
    b.dataset.chartMode = m
    return b
  })

  const fakeDoc = {
    addEventListener() {},
    getElementById: getEl,
    querySelector: () => makeEl('content'),
    querySelectorAll(sel) {
      if (sel === '[data-activity-range]') return rangeBtns
      if (sel === '[data-chart-mode]') return modeBtns
      return []
    },
  }
  const fakeWin = {
    __TAURI__: { core: { invoke: async () => ({}) } },
    innerWidth: 920,
    innerHeight: 680,
  }

  const runUi = new Function(
    'window',
    'document',
    'CSS',
    `${renderSrc}\n${activitySrc}\nreturn { renderTokenActivity };`,
  )
  const { renderTokenActivity } = runUi(fakeWin, fakeDoc, { escape: s => s })

  const now = new Date()
  const todayKey = formatLocalDateKey(now.getTime())
  const yestKey = formatLocalDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime())
  const twoDaysAgoKey = formatLocalDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2).getTime())

  const telemetry = {
    tokenUsage: {
      turns: 9,
      totalInputTokens: 45_000,
      totalCacheReadTokens: 135_000,
      totalOutputTokens: 20_000,
      totalReasoningTokens: 4_000,
      totalTokens: 200_000,
      resetEpoch: 1,
      lastTurn: { inputTokens: 3000, outputTokens: 1800, totalTokens: 4800 },
      daily: {
        [twoDaysAgoKey]: { turns: 2, inputTokens: 10_000, cacheReadTokens: 20_000, outputTokens: 5_000, reasoningTokens: 1000, totalTokens: 35_000 },
        [yestKey]: { turns: 3, inputTokens: 15_000, cacheReadTokens: 45_000, outputTokens: 7_000, reasoningTokens: 1200, totalTokens: 67_000 },
        [todayKey]: { turns: 4, inputTokens: 20_000, cacheReadTokens: 70_000, outputTokens: 8_000, reasoningTokens: 1800, totalTokens: 98_000 },
      },
      hourly: {
        [formatLocalHourKey(now.getTime())]: { turns: 4, inputTokens: 20_000, cacheReadTokens: 70_000, outputTokens: 8_000, totalTokens: 98_000 },
      },
      hourOfDay: Array.from({ length: 24 }, (_, h) => (h === 10 ? 120_000 : (h === 11 ? 80_000 : 0))),
      models: {
        'Gemini 3.1 Pro': { turns: 6, inputTokens: 30_000, cacheReadTokens: 110_000, outputTokens: 14_000, reasoningTokens: 3000, totalTokens: 154_000 },
        Neon: { turns: 3, inputTokens: 15_000, cacheReadTokens: 25_000, outputTokens: 6_000, reasoningTokens: 1000, totalTokens: 46_000 },
      },
    },
  }

  renderTokenActivity(telemetry)

  assert.equal(getEl('tokTotal').textContent, '200.0k')
  assert.equal(getEl('tokCache').textContent, '75%')
  assert.equal(getEl('tokStreak').textContent, '连续 3 天')
  assert.match(getEl('activitySubDesc').textContent, /当前连续活跃 3 天/)

  const cellsHtml = getEl('heatmapCells').innerHTML
  const totalSquares = (cellsHtml.match(/heat-cell/g) || []).length
  assert.equal(totalSquares, 36 * 7, 'Heatmap must render exact 36x7 weekly grid')
  assert.ok(cellsHtml.includes(`data-day-key="${todayKey}"`), 'Heatmap must include today square in local timezone')
  assert.ok(cellsHtml.includes('is-today'), 'Today cell must carry is-today highlight')
  assert.ok(cellsHtml.includes('level-4'), 'Highest day must light up level-4 intensity')

  const chartHtml = getEl('chartStageSlot').innerHTML
  assert.ok(chartHtml.includes('seg-cache') && chartHtml.includes('seg-in') && chartHtml.includes('seg-out'))

  const modelsHtml = getEl('modelShareList').innerHTML
  assert.ok(modelsHtml.includes('Gemini 3.1 Pro') && modelsHtml.includes('主力') && modelsHtml.includes('77%'))

  // Simulate clicking a day square on the heatmap -> pins that day's stats, clicking again unpins
  const cardEl = getEl('tokenActivityCard')
  cardEl._listeners.click({
    target: {
      closest(sel) {
        if (sel === '[data-day-key]') return { getAttribute: () => yestKey }
        return null
      },
    },
  })
  assert.equal(getEl('tokTotal').textContent, '67.0k')
  assert.ok(getEl('heatmapPinSlot').innerHTML.includes('返回汇总'))

  // Switch chart mode to 'hours' (Peak Hours)
  cardEl._listeners.click({
    target: {
      closest(sel) {
        if (sel === '[data-chart-mode]') return { dataset: { chartMode: 'hours' } }
        return null
      },
    },
  })
  assert.ok(getEl('chartLegendSlot').innerHTML.includes('峰值时段 10:00–12:00'))
})
