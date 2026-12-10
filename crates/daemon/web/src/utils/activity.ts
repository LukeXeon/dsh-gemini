import type { LastTurnTokens, TokenBucket, TokenUsageTelemetry } from '../types'
import { fmtNum } from './format'

export const HEATMAP_WEEKS = 36
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

export type ActivityRange = '24h' | '7d' | '30d' | 'all'
export type ChartMode = 'trend' | 'hours'

export interface NormalizedTokenUsage {
  turns: number
  totalInputTokens: number
  totalCacheReadTokens: number
  totalOutputTokens: number
  totalReasoningTokens: number
  totalTokens: number
  lastTurn: LastTurnTokens | null
  resetEpoch: number
  daily: Record<string, TokenBucket>
  hourly: Record<string, TokenBucket>
  hourOfDay: number[]
  models: Record<string, TokenBucket>
}

export interface ActivityStreaks {
  activeDays: number
  currentStreak: number
  longestStreak: number
  peakKey: string | null
  peakTokens: number
}

export interface HeatmapCellItem {
  key: string
  isFuture: boolean
  isToday: boolean
  level: 0 | 1 | 2 | 3 | 4
  totalTokens: number
  turns: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  tipTitle: string
  tipMain: string
  tipSub: string
}

export interface HeatmapMonthLabel {
  col: number
  text: string
}

export interface HeatmapModel {
  startLabel: string
  endLabel: string
  months: HeatmapMonthLabel[]
  cells: HeatmapCellItem[]
}

export interface TrendBarItem extends TokenBucket {
  key: string
  dayKey: string | null
  xLabel: string
  tipTitle: string
}

export interface ModelShareItem {
  name: string
  isPrimary: boolean
  totalTokens: number
  turns: number
  sharePct: number
  barWidthPct: number
  cacheRatePct: number
}

export const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n))

export function toLocalDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function toLocalHourKey(d: Date): string {
  return `${toLocalDateKey(d)}T${pad2(d.getHours())}`
}

export function parseLocalDateKey(key: string): Date {
  const [y, m, d] = String(key).split('-').map(Number)
  return new Date(y || 2026, (m || 1) - 1, d || 1)
}

export function addLocalDays(d: Date, delta: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta)
}

export function formatZhDateFull(key: string): string {
  const d = parseLocalDateKey(key)
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAY_NAMES[d.getDay()]}`
}

export function formatShortMd(key: string): string {
  const d = parseLocalDateKey(key)
  return `${d.getMonth() + 1}/${pad2(d.getDate())}`
}

export function emptyBucket(): TokenBucket {
  return {
    turns: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  }
}

export function addIntoBucket(dst: TokenBucket, src: Partial<TokenBucket> | undefined): TokenBucket {
  if (!src) return dst
  const inTok = Number(src.inputTokens || 0)
  const cacheTok = Number(src.cacheReadTokens || 0)
  const outTok = Number(src.outputTokens || 0)
  const reasonTok = Number(src.reasoningTokens || 0)
  const totTok = Number(src.totalTokens || (inTok + cacheTok + outTok))
  dst.turns += Number(src.turns || 0)
  dst.inputTokens += inTok
  dst.cacheReadTokens += cacheTok
  dst.outputTokens += outTok
  dst.reasoningTokens += reasonTok
  dst.totalTokens += totTok
  return dst
}

export function normalizeTokenUsage(
  rawTok: TokenUsageTelemetry | undefined,
  nowDate: Date,
): NormalizedTokenUsage {
  const tok = rawTok ?? {}
  const todayKey = toLocalDateKey(nowDate)
  const hourKey = toLocalHourKey(nowDate)

  const daily: Record<string, TokenBucket> = {}
  if (tok.daily && typeof tok.daily === 'object') {
    for (const [k, v] of Object.entries(tok.daily)) {
      if (v && ((v.totalTokens ?? 0) > 0 || (v.turns ?? 0) > 0)) {
        daily[k] = addIntoBucket(emptyBucket(), v)
      }
    }
  }

  const totalTokens = Number(tok.totalTokens || 0)
  const turns = Number(tok.turns || 0)
  if (Object.keys(daily).length === 0 && (totalTokens > 0 || turns > 0)) {
    daily[todayKey] = {
      turns,
      inputTokens: Number(tok.totalInputTokens || 0),
      cacheReadTokens: Number(tok.totalCacheReadTokens || 0),
      outputTokens: Number(tok.totalOutputTokens || 0),
      reasoningTokens: Number(tok.totalReasoningTokens || 0),
      totalTokens,
    }
  }

  const hourly: Record<string, TokenBucket> = {}
  if (tok.hourly && typeof tok.hourly === 'object') {
    for (const [k, v] of Object.entries(tok.hourly)) {
      if (v && ((v.totalTokens ?? 0) > 0 || (v.turns ?? 0) > 0)) {
        hourly[k] = addIntoBucket(emptyBucket(), v)
      }
    }
  }
  if (Object.keys(hourly).length === 0 && daily[todayKey]) {
    hourly[hourKey] = { ...daily[todayKey] }
  }

  const hourOfDay: number[] = Array.isArray(tok.hourOfDay) && tok.hourOfDay.length === 24
    ? tok.hourOfDay.map(v => Number(v || 0))
    : Array.from({ length: 24 }, () => 0)
  const hasHourTotals = hourOfDay.some(v => v > 0)
  if (!hasHourTotals && Object.keys(hourly).length > 0) {
    for (const [hk, hv] of Object.entries(hourly)) {
      const hh = Number(hk.slice(11, 13))
      if (hh >= 0 && hh < 24) {
        hourOfDay[hh] = (hourOfDay[hh] ?? 0) + hv.totalTokens
      }
    }
  }

  const models: Record<string, TokenBucket> = {}
  if (tok.models && typeof tok.models === 'object') {
    for (const [m, v] of Object.entries(tok.models)) {
      if (v && ((v.totalTokens ?? 0) > 0 || (v.turns ?? 0) > 0)) {
        models[m] = addIntoBucket(emptyBucket(), v)
      }
    }
  }

  return {
    turns,
    totalInputTokens: Number(tok.totalInputTokens || 0),
    totalCacheReadTokens: Number(tok.totalCacheReadTokens || 0),
    totalOutputTokens: Number(tok.totalOutputTokens || 0),
    totalReasoningTokens: Number(tok.totalReasoningTokens || 0),
    totalTokens,
    lastTurn: tok.lastTurn ?? null,
    resetEpoch: Number(tok.resetEpoch || 0),
    daily,
    hourly,
    hourOfDay,
    models,
  }
}

export function computeActivityStreaks(
  dailyMap: Record<string, TokenBucket>,
  todayDate: Date,
): ActivityStreaks {
  const activeKeys = Object.keys(dailyMap)
    .filter(k => (dailyMap[k]?.totalTokens || 0) > 0 || (dailyMap[k]?.turns || 0) > 0)
    .sort()
  if (activeKeys.length === 0) {
    return { activeDays: 0, currentStreak: 0, longestStreak: 0, peakKey: null, peakTokens: 0 }
  }

  let longestStreak = 1
  let run = 1
  let peakKey = activeKeys[0]!
  let peakTokens = dailyMap[peakKey]?.totalTokens || 0

  for (let i = 1; i < activeKeys.length; i++) {
    const k = activeKeys[i]!
    const t = dailyMap[k]?.totalTokens || 0
    if (t >= peakTokens) {
      peakTokens = t
      peakKey = k
    }
    const expectedNext = toLocalDateKey(addLocalDays(parseLocalDateKey(activeKeys[i - 1]!), 1))
    if (k === expectedNext) {
      run += 1
      if (run > longestStreak) longestStreak = run
    } else {
      run = 1
    }
  }

  const activeSet = new Set(activeKeys)
  const todayKey = toLocalDateKey(todayDate)
  const yesterdayKey = toLocalDateKey(addLocalDays(todayDate, -1))
  let cursor: Date | null = activeSet.has(todayKey)
    ? todayDate
    : (activeSet.has(yesterdayKey) ? addLocalDays(todayDate, -1) : null)

  let currentStreak = 0
  while (cursor && activeSet.has(toLocalDateKey(cursor))) {
    currentStreak += 1
    cursor = addLocalDays(cursor, -1)
  }

  return {
    activeDays: activeKeys.length,
    currentStreak,
    longestStreak,
    peakKey,
    peakTokens,
  }
}

export function buildHeatLevelFn(dailyMap: Record<string, TokenBucket>): (val: number) => 0 | 1 | 2 | 3 | 4 {
  const nonZero = Object.values(dailyMap)
    .map(b => Number(b.totalTokens || 0))
    .filter(v => v > 0)
    .sort((a, b) => a - b)

  if (nonZero.length === 0) return () => 0

  if (nonZero.length < 4) {
    const refMax = Math.max(nonZero[nonZero.length - 1]!, 30_000)
    return (val: number) => {
      if (val <= 0) return 0
      const r = val / refMax
      if (r <= 0.25) return 1
      if (r <= 0.5) return 2
      if (r <= 0.78) return 3
      return 4
    }
  }

  const pickQ = (p: number) => nonZero[Math.min(nonZero.length - 1, Math.floor((nonZero.length - 1) * p))]!
  const q1 = pickQ(0.25)
  const q2 = Math.max(q1 + 1, pickQ(0.5))
  const q3 = Math.max(q2 + 1, pickQ(0.75))
  return (val: number) => {
    if (val <= 0) return 0
    if (val <= q1) return 1
    if (val <= q2) return 2
    if (val <= q3) return 3
    return 4
  }
}

export function summarizeRange(
  norm: NormalizedTokenUsage,
  range: ActivityRange,
  nowDate: Date,
): TokenBucket & { label: string } {
  if (range === 'all') {
    return {
      label: '累计总用量',
      turns: norm.turns,
      inputTokens: norm.totalInputTokens,
      cacheReadTokens: norm.totalCacheReadTokens,
      outputTokens: norm.totalOutputTokens,
      reasoningTokens: norm.totalReasoningTokens,
      totalTokens: norm.totalTokens,
    }
  }

  if (range === '24h') {
    const acc = emptyBucket()
    let matchedHourly = false
    for (let i = 23; i >= 0; i--) {
      const slot = new Date(nowDate.getTime() - i * 3600_000)
      const hk = toLocalHourKey(slot)
      if (norm.hourly[hk]) {
        addIntoBucket(acc, norm.hourly[hk])
        matchedHourly = true
      }
    }
    if (!matchedHourly) {
      const tk = toLocalDateKey(nowDate)
      if (norm.daily[tk]) addIntoBucket(acc, norm.daily[tk])
    }
    return { label: '近 24 小时用量', ...acc }
  }

  const days = range === '7d' ? 7 : 30
  const acc = emptyBucket()
  for (let i = days - 1; i >= 0; i--) {
    const dk = toLocalDateKey(addLocalDays(nowDate, -i))
    if (norm.daily[dk]) addIntoBucket(acc, norm.daily[dk])
  }
  return { label: range === '7d' ? '近 7 天用量' : '近 30 天用量', ...acc }
}

export function buildHeatmapModel(norm: NormalizedTokenUsage, nowDate: Date): HeatmapModel {
  const today = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate())
  const todayKey = toLocalDateKey(today)
  const dowMon0 = (today.getDay() + 6) % 7
  const currentWeekMon = addLocalDays(today, -dowMon0)
  const startMon = addLocalDays(currentWeekMon, -(HEATMAP_WEEKS - 1) * 7)
  const levelOf = buildHeatLevelFn(norm.daily)

  const months: HeatmapMonthLabel[] = []
  let prevMonth = -1
  for (let col = 0; col < HEATMAP_WEEKS; col++) {
    const weekMon = addLocalDays(startMon, col * 7)
    let labelMonth: number | null = null
    if (col === 0) {
      const nextWeekMonth = addLocalDays(startMon, 14).getMonth()
      if (weekMon.getMonth() === nextWeekMonth) {
        labelMonth = weekMon.getMonth()
      }
      prevMonth = weekMon.getMonth()
    } else {
      for (let r = 0; r < 7; r++) {
        const d = addLocalDays(weekMon, r)
        if (d > today) break
        if (d.getMonth() !== prevMonth) {
          labelMonth = d.getMonth()
          prevMonth = d.getMonth()
          break
        }
      }
    }
    if (labelMonth !== null) {
      months.push({ col: col + 1, text: `${labelMonth + 1}月` })
    }
  }

  const cells: HeatmapCellItem[] = []
  for (let col = 0; col < HEATMAP_WEEKS; col++) {
    const weekMon = addLocalDays(startMon, col * 7)
    for (let row = 0; row < 7; row++) {
      const cellDate = addLocalDays(weekMon, row)
      const key = toLocalDateKey(cellDate)
      if (cellDate > today) {
        cells.push({
          key: `future-${key}`,
          isFuture: true,
          isToday: false,
          level: 0,
          totalTokens: 0,
          turns: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          tipTitle: '',
          tipMain: '',
          tipSub: '',
        })
        continue
      }
      const b = norm.daily[key]
      const tot = b ? b.totalTokens : 0
      const turns = b ? b.turns : 0
      const inTok = b ? b.inputTokens : 0
      const cacheTok = b ? b.cacheReadTokens : 0
      const outTok = b ? b.outputTokens : 0
      const isToday = key === todayKey
      const tipTitle = formatZhDateFull(key) + (isToday ? '（今日）' : '')
      const tipMain = tot > 0 ? `${fmtNum(tot)} tokens · ${turns} 轮对话` : '当日无对话记录'
      const tipSub = tot > 0
        ? `新增输入 ${fmtNum(inTok)} · 复用 ${fmtNum(cacheTok)} · 输出 ${fmtNum(outTok)}`
        : '点击可查看当日状态'

      cells.push({
        key,
        isFuture: false,
        isToday,
        level: levelOf(tot),
        totalTokens: tot,
        turns,
        inputTokens: inTok,
        cacheReadTokens: cacheTok,
        outputTokens: outTok,
        tipTitle,
        tipMain,
        tipSub,
      })
    }
  }

  return {
    startLabel: formatShortMd(toLocalDateKey(startMon)),
    endLabel: formatShortMd(todayKey),
    months,
    cells,
  }
}

export function buildTrendSeries(
  norm: NormalizedTokenUsage,
  range: ActivityRange,
  nowDate: Date,
): TrendBarItem[] {
  const today = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate())
  const todayKey = toLocalDateKey(today)

  if (range === '24h') {
    const bars: TrendBarItem[] = []
    for (let i = 23; i >= 0; i--) {
      const slot = new Date(nowDate.getTime() - i * 3600_000)
      const hk = toLocalHourKey(slot)
      const hh = slot.getHours()
      const b = norm.hourly[hk] ?? emptyBucket()
      const showLabel = i === 0 || i % 4 === 0
      bars.push({
        key: hk,
        dayKey: null,
        xLabel: showLabel ? (i === 0 ? '当前' : `${pad2(hh)}:00`) : '',
        tipTitle: `${slot.getMonth() + 1}月${slot.getDate()}日 ${pad2(hh)}:00 – ${pad2(hh)}:59`,
        ...b,
      })
    }
    return bars
  }

  if (range === '7d' || range === '30d') {
    const count = range === '7d' ? 7 : 30
    const bars: TrendBarItem[] = []
    for (let i = count - 1; i >= 0; i--) {
      const d = addLocalDays(today, -i)
      const dk = toLocalDateKey(d)
      const b = norm.daily[dk] ?? emptyBucket()
      const showLabel = range === '7d' || i === 0 || i % 6 === 0
      bars.push({
        key: dk,
        dayKey: dk,
        xLabel: showLabel ? (dk === todayKey ? '今日' : formatShortMd(dk)) : '',
        tipTitle: formatZhDateFull(dk) + (dk === todayKey ? '（今日）' : ''),
        ...b,
      })
    }
    return bars
  }

  const WEEKS_BARS = 16
  const dowMon0 = (today.getDay() + 6) % 7
  const currentWeekMon = addLocalDays(today, -dowMon0)
  const bars: TrendBarItem[] = []
  for (let w = WEEKS_BARS - 1; w >= 0; w--) {
    const wMon = addLocalDays(currentWeekMon, -w * 7)
    const wSun = addLocalDays(wMon, 6)
    const acc = emptyBucket()
    for (let r = 0; r < 7; r++) {
      const d = addLocalDays(wMon, r)
      if (d > today) break
      const dk = toLocalDateKey(d)
      if (norm.daily[dk]) addIntoBucket(acc, norm.daily[dk])
    }
    const showLabel = w === 0 || w % 3 === 0
    const startMd = formatShortMd(toLocalDateKey(wMon))
    const endMd = formatShortMd(toLocalDateKey(wSun > today ? today : wSun))
    bars.push({
      key: `wk-${toLocalDateKey(wMon)}`,
      dayKey: null,
      xLabel: showLabel ? (w === 0 ? '本周' : startMd) : '',
      tipTitle: `${startMd} – ${endMd}（周汇总）`,
      ...acc,
    })
  }
  return bars
}

export function computePeakHoursWindow(hod: readonly number[]): {
  total: number
  max: number
  startHour: number
  endHour: number
  peakPct: number
} {
  const total = hod.reduce((s, v) => s + v, 0)
  const max = Math.max(0, ...hod)
  let bestStart = 0
  let bestPairSum = 0
  for (let h = 0; h < 24; h++) {
    const pair = (hod[h] ?? 0) + (hod[(h + 1) % 24] ?? 0)
    if (pair > bestPairSum) {
      bestPairSum = pair
      bestStart = h
    }
  }
  return {
    total,
    max,
    startHour: bestStart,
    endHour: (bestStart + 2) % 24,
    peakPct: total > 0 ? Math.round((bestPairSum / total) * 100) : 0,
  }
}

export function buildModelShares(models: Record<string, TokenBucket>): {
  totalModelCount: number
  items: ModelShareItem[]
} {
  const entries = Object.entries(models)
    .filter(([, b]) => b.totalTokens > 0)
    .sort((a, b) => b[1].totalTokens - a[1].totalTokens)
  if (entries.length === 0) {
    return { totalModelCount: 0, items: [] }
  }
  const grandTotal = Math.max(1, entries.reduce((s, [, b]) => s + b.totalTokens, 0))
  const topVisible: Array<[string, TokenBucket]> = entries.slice(0, 4)
  if (entries.length > 4) {
    const rest = emptyBucket()
    for (let i = 4; i < entries.length; i++) {
      addIntoBucket(rest, entries[i]![1])
    }
    topVisible.push([`其他 (${entries.length - 4})`, rest])
  }

  return {
    totalModelCount: entries.length,
    items: topVisible.map(([name, b], idx) => {
      const promptTok = b.inputTokens + b.cacheReadTokens
      return {
        name,
        isPrimary: idx === 0,
        totalTokens: b.totalTokens,
        turns: b.turns,
        sharePct: Math.round((b.totalTokens / grandTotal) * 100),
        barWidthPct: Math.max(3, Math.min(100, (b.totalTokens / grandTotal) * 100)),
        cacheRatePct: promptTok > 0 ? Math.round((b.cacheReadTokens / promptTok) * 100) : 0,
      }
    }),
  }
}
