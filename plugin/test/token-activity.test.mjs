import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TokenUsageTracker, estimateTurnUsage } from '../dist/tokenizer.js'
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

test('React + TypeScript TokenActivityCard renders 36-week ECharts heatmap, streaks, stacked trend chart, and model breakdown', async () => {
  const webRoot = new URL('../../crates/daemon/web/', import.meta.url)
  const activityCss = await readFile(new URL('src/styles/activity.css', webRoot), 'utf8')

  assert.match(
    activityCss,
    /\.heatmap-echart\s*\{[^}]*min-width:\s*478px;/,
    '.heatmap-echart must preserve minimum horizontal width inside .heatmap-scroll',
  )

  const viteRequire = createRequire(new URL('node_modules/vite/package.json', webRoot))
  const { build, stop } = viteRequire('esbuild')
  const tmpDir = await mkdtemp(join(tmpdir(), 'dsh-gemini-web-ssr-'))
  const bundleFile = join(tmpDir, 'ssr-bundle.cjs')
  let renderCard, renderApp, buildHeatmapModel, computePeakHoursWindow, normalizeTokenUsage, summarizeRange
  try {
    const bundled = await build({
      stdin: {
        contents: `
          import { createElement } from 'react'
          import { renderToStaticMarkup } from 'react-dom/server'
          import { App } from './src/App'
          import { TokenActivityCard } from './src/components/TokenActivityCard'
          import {
            buildHeatmapModel,
            computePeakHoursWindow,
            normalizeTokenUsage,
            summarizeRange,
          } from './src/utils/activity'
          export function renderCard(props) {
            return renderToStaticMarkup(createElement(TokenActivityCard, props))
          }
          export function renderApp() {
            return renderToStaticMarkup(createElement(App))
          }
          export { buildHeatmapModel, computePeakHoursWindow, normalizeTokenUsage, summarizeRange }
        `,
        resolveDir: webRoot.pathname,
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'node',
      jsx: 'automatic',
    })
    await writeFile(bundleFile, bundled.outputFiles[0].text, 'utf8')
    ;({
      renderCard,
      renderApp,
      buildHeatmapModel,
      computePeakHoursWindow,
      normalizeTokenUsage,
      summarizeRange,
    } = viteRequire(bundleFile))
  } finally {
    await stop()
    await rm(tmpDir, { recursive: true, force: true })
  }

  const appHtml = renderApp()
  assert.ok(appHtml.includes('额度与用量') && appHtml.includes('会话管理') && appHtml.includes('健康与诊断'))
  assert.ok(appHtml.includes('快捷操作') && appHtml.includes('重新检查'))
  assert.ok(!appHtml.includes('默认模型'), 'Control panel must omit redundant 默认模型 tab')

  const now = new Date()
  const nowMs = now.getTime()
  const todayKey = formatLocalDateKey(nowMs)
  const yestKey = formatLocalDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime())
  const twoDaysAgoKey = formatLocalDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2).getTime())

  const tokenUsage = {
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
      [formatLocalHourKey(nowMs)]: { turns: 4, inputTokens: 20_000, cacheReadTokens: 70_000, outputTokens: 8_000, totalTokens: 98_000 },
    },
    hourOfDay: Array.from({ length: 24 }, (_, h) => (h === 10 ? 120_000 : (h === 11 ? 80_000 : 0))),
    models: {
      'Gemini 3.1 Pro': { turns: 6, inputTokens: 30_000, cacheReadTokens: 110_000, outputTokens: 14_000, reasoningTokens: 3000, totalTokens: 154_000 },
      Neon: { turns: 3, inputTokens: 15_000, cacheReadTokens: 25_000, outputTokens: 6_000, reasoningTokens: 1000, totalTokens: 46_000 },
    },
  }

  const html = renderCard({
    tokenUsage,
    resetting: false,
    onResetTokens: async () => {},
    nowMs,
  })

  assert.ok(html.includes('200.0k'), '30-day total tokens KPI must render 200.0k')
  assert.ok(html.includes('75%'), 'Context cache hit rate must render 75%')
  assert.ok(html.includes('连续 3 天'), 'Streak KPI must render 连续 3 天')
  assert.match(html, /当前连续活跃 3 天/)

  assert.ok(html.includes('data-chart="heatmap"'), 'Heatmap must mount ECharts container')
  assert.ok(html.includes('data-chart="trend"'), 'Trend bar chart must mount ECharts container')
  assert.ok(html.includes('seg-cache') && html.includes('seg-in') && html.includes('seg-out'))
  assert.ok(html.includes('Gemini 3.1 Pro') && html.includes('主力') && html.includes('77%'))

  // Verify typed activity utilities for 36x7 heatmap, range summarization & peak-hour window
  const norm = normalizeTokenUsage(tokenUsage, now)
  const hm = buildHeatmapModel(norm, now)
  assert.equal(hm.cells.length, 36 * 7, 'Heatmap model must build exact 36x7 weekly grid')
  const todayCell = hm.cells.find(c => c.key === todayKey)
  assert.ok(todayCell && todayCell.isToday && todayCell.level === 4, 'Today cell must be marked isToday and level 4')
  const sum7d = summarizeRange(norm, '7d', now)
  assert.equal(sum7d.totalTokens, 200_000)
  const peak = computePeakHoursWindow(norm.hourOfDay)
  assert.equal(peak.startHour, 10)
  assert.equal(peak.endHour, 12)
  assert.equal(peak.peakPct, 100)
})

test('TokenUsageTracker: auxiliary turns with affectsSessionWatermark=false do not inflate countedTurns watermark', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gemini-aux-wm-'))
  const storagePath = join(dir, 'token_usage.json')
  try {
    const t1 = new Date(2026, 11, 10, 9, 0, 0).getTime()
    const t2 = new Date(2026, 11, 10, 9, 5, 0).getTime()
    const t3 = new Date(2026, 11, 10, 9, 10, 0).getTime()

    const tracker = new TokenUsageTracker({ storagePath })
    // 1 real conversation turn (default affectsSessionWatermark = true)
    tracker.record(
      { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      { model: 'Gemini 3.1 Pro', sessionId: 'sess_aux', timestampMs: t1 },
    )
    // 2 auxiliary turns (compaction / ephemeral) must still accrue totals without bumping session watermark
    tracker.record(
      { inputTokens: 80, outputTokens: 40, totalTokens: 120 },
      { model: 'Gemini 3.1 Pro', sessionId: 'sess_aux', timestampMs: t2, affectsSessionWatermark: false },
    )
    tracker.record(
      { inputTokens: 60, outputTokens: 30, totalTokens: 90 },
      { model: 'Gemini 3.1 Pro', sessionId: 'sess_aux', timestampMs: t3, affectsSessionWatermark: false },
    )

    assert.equal(tracker.getStats().turns, 3)
    assert.equal(tracker.getStats().totalTokens, 360)
    assert.equal(tracker.getLiveTurnsInProcess('sess_aux'), 1)
    assert.equal(tracker.getSessionWatermark('sess_aux')?.countedTurns, 1)

    // After restart, a 2nd real turn persisted on disk must still be imported by backfill
    const reloaded = new TokenUsageTracker({ storagePath })
    assert.equal(reloaded.getSessionWatermark('sess_aux')?.countedTurns, 1)

    const persistence = {
      async list() {
        return [{ header: { id: 'sess_aux' }, eventCount: 4 }]
      },
      async open() {
        return {
          inheritedEventCount: 0,
          async read() {
            return {
              events: [
                { seq: 0, time: t1 - 100, type: 'turn/start', data: { turn: 1 } },
                {
                  seq: 1,
                  time: t1,
                  type: 'assistant/message',
                  data: {
                    turn: 1,
                    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
                    message: { role: 'assistant', content: [{ type: 'text', text: 'turn 1' }], source: { provider: 'gemini-desktop', model: 'Gemini 3.1 Pro' } },
                  },
                },
                { seq: 2, time: t3 + 1000, type: 'turn/start', data: { turn: 2 } },
                {
                  seq: 3,
                  time: t3 + 2000,
                  type: 'assistant/message',
                  data: {
                    turn: 2,
                    usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
                    message: { role: 'assistant', content: [{ type: 'text', text: 'turn 2' }], source: { provider: 'gemini-desktop', model: 'Gemini 3.1 Pro' } },
                  },
                },
              ],
            }
          },
          async close() {},
        }
      },
    }

    const res = await backfillFromSessionPersistence(reloaded, persistence, 'gemini-desktop', t3 + 60_000)
    assert.equal(res.importedTurns, 1, 'Second real turn must be imported rather than skipped due to auxiliary turns')
    assert.equal(reloaded.getStats().turns, 4)
    assert.equal(reloaded.getStats().totalTokens, 660)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('backfillFromSessionPersistence aborts without ingesting or flushing when resetEpoch changes mid-flight', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gemini-epoch-race-'))
  const storagePath = join(dir, 'token_usage.json')
  try {
    const tHist = new Date(2026, 11, 9, 12, 0, 0).getTime()
    const tNow = new Date(2026, 11, 10, 12, 0, 0).getTime()
    const tracker = new TokenUsageTracker({ storagePath })
    let flushCount = 0
    const origFlush = tracker.flush.bind(tracker)
    tracker.flush = () => {
      flushCount += 1
      origFlush()
    }

    const persistence = {
      async list() {
        return [{ header: { id: 'sess_race' }, eventCount: 2 }]
      },
      async open() {
        return {
          inheritedEventCount: 0,
          async read() {
            // Simulate concurrent user "清空统计" arriving while session events are being read.
            tracker.reset(tracker.resetEpoch + 1, tNow)
            return {
              events: [
                { seq: 0, time: tHist - 100, type: 'turn/start', data: { turn: 1 } },
                {
                  seq: 1,
                  time: tHist,
                  type: 'assistant/message',
                  data: {
                    turn: 1,
                    usage: { inputTokens: 500, outputTokens: 200, totalTokens: 700 },
                    message: { role: 'assistant', content: [{ type: 'text', text: 'stale' }], source: { provider: 'gemini-desktop', model: 'Carbon' } },
                  },
                },
              ],
            }
          },
          async close() {},
        }
      },
    }

    const flushBefore = flushCount
    const res = await backfillFromSessionPersistence(tracker, persistence, 'gemini-desktop', tNow + 60_000)
    assert.equal(res.importedTurns, 0)
    assert.equal(tracker.getStats().turns, 0)
    assert.equal(tracker.getStats().totalTokens, 0)
    assert.equal(tracker.getSessionWatermark('sess_race'), undefined)
    // Only the reset() call itself should have flushed (1 flush), not backfillFromSessionPersistence.
    assert.equal(flushCount - flushBefore, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('estimateTurnUsage includes tools schema and tool-call arguments, and TokenUsageTracker supports countTurn=false', async () => {
  const tools = [
    {
      name: 'apply_patch',
      description: 'Apply a multi-file unified patch to workspace files.',
      parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
    },
  ]
  const messages = [
    { role: 'user', content: 'Fix token estimation' },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"a.ts"}' }] },
    { role: 'tool', content: 'export const x = 1' },
  ]

  const baseNoTools = estimateTurnUsage({
    system: 'sys',
    messages,
    syncedCount: 0,
    reasoningText: '',
    outputText: '',
  })
  const withToolsAndCalls = estimateTurnUsage({
    system: 'sys',
    tools,
    messages,
    syncedCount: 0,
    reasoningText: 'plan',
    outputText: '',
    toolCalls: [{ name: 'apply_patch', arguments: JSON.stringify({ input: '*** Begin Patch\n+hello world\n*** End Patch' }) }],
  })
  assert.ok(withToolsAndCalls.inputTokens > baseNoTools.inputTokens, 'tools schema must contribute to inputTokens on first step')
  assert.ok(withToolsAndCalls.outputTokens > (withToolsAndCalls.reasoningTokens ?? 0), 'tool-call arguments must contribute to outputTokens')

  const cachedStep = estimateTurnUsage({
    system: 'sys',
    tools,
    messages,
    syncedCount: 2,
    reasoningText: '',
    outputText: 'done',
  })
  assert.ok((cachedStep.cacheReadTokens ?? 0) > baseNoTools.inputTokens * 0.5, 'cached step must include tools schema in cacheReadTokens')
  assert.ok(cachedStep.inputTokens < (cachedStep.cacheReadTokens ?? 0), 'only unsynced delta messages belong in inputTokens')

  const dir = await mkdtemp(join(tmpdir(), 'dsh-gemini-v2-upgrade-'))
  const storagePath = join(dir, 'token_usage.json')
  try {
    const tracker = new TokenUsageTracker({ storagePath })
    // Intermediate tool-calls step accrues tokens without bumping logical turn counters or session watermark.
    tracker.record({ inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 300, totalTokens: 3300 }, {
      model: 'Gemini 3.1 Pro',
      sessionId: 's_live',
      timestampMs: 1796800000000,
      countTurn: false,
    })
    assert.equal(tracker.getStats().turns, 0)
    assert.equal(tracker.getStats().totalTokens, 3300)
    assert.equal(tracker.getSessionWatermark('s_live'), undefined)

    // Final stop step increments logical turn counter and session watermark.
    tracker.record({ inputTokens: 400, cacheReadTokens: 3300, outputTokens: 200, totalTokens: 3900 }, {
      model: 'Gemini 3.1 Pro',
      sessionId: 's_live',
      timestampMs: 1796800005000,
      countTurn: true,
    })
    assert.equal(tracker.getStats().turns, 1)
    assert.equal(tracker.getStats().totalTokens, 7200)
    assert.equal(tracker.getSessionWatermark('s_live')?.countedTurns, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
