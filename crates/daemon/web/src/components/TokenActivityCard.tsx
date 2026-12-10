import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ECElementEvent, EChartsCoreOption } from 'echarts/core'
import type { TokenUsageTelemetry } from '../types'
import {
  HEATMAP_WEEKS,
  buildHeatmapModel,
  buildModelShares,
  buildTrendSeries,
  computeActivityStreaks,
  computePeakHoursWindow,
  emptyBucket,
  formatShortMd,
  formatZhDateFull,
  normalizeTokenUsage,
  pad2,
  parseLocalDateKey,
  summarizeRange,
  toLocalDateKey,
  type ActivityRange,
  type ChartMode,
  type HeatmapCellItem,
} from '../utils/activity'
import { fmtExact, fmtNum } from '../utils/format'
import { EChartView, readChartPalette, type ChartPalette } from './EChartView'

interface TokenActivityCardProps {
  tokenUsage: TokenUsageTelemetry | undefined
  resetting: boolean
  onResetTokens: () => Promise<void>
  nowMs: number
}

const RANGE_OPTIONS: Array<{ id: ActivityRange; label: string }> = [
  { id: '24h', label: '24小时' },
  { id: '7d', label: '7天' },
  { id: '30d', label: '30天' },
  { id: 'all', label: '全部' },
]

const WEEKDAY_Y_LABELS = ['周一', '', '周三', '', '周五', '', '周日']
const HEATMAP_CELL_GAP = 3

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function buildTooltipHtml(
  palette: ChartPalette,
  title: string,
  main: string,
  sub?: string,
): string {
  const subHtml = sub
    ? `<div style="margin-top:2px;font-size:11px;line-height:16px;color:${palette.tooltipSub}">${escapeHtml(sub)}</div>`
    : ''
  return [
    `<div style="font-variant-numeric:tabular-nums;line-height:18px;max-width:260px">`,
    `<div style="font-weight:500;color:${palette.tooltipText};margin-bottom:1px">${escapeHtml(title)}</div>`,
    `<div style="font-weight:500;color:${palette.tooltipMain}">${escapeHtml(main)}</div>`,
    subHtml,
    `</div>`,
  ].join('')
}

function baseTooltipStyle(palette: ChartPalette) {
  return {
    appendToBody: true,
    confine: true,
    enterable: false,
    transitionDuration: 0,
    backgroundColor: palette.tooltipBg,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    borderWidth: 0.5,
    padding: [8, 10],
    textStyle: {
      color: palette.tooltipText,
      fontSize: 12,
    },
    extraCssText: 'border-radius: 8px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.24); pointer-events: none; z-index: 1100;',
  }
}

function segmentRadius(isTop: boolean, isBottom: boolean): [number, number, number, number] {
  return [isTop ? 3.5 : 0, isTop ? 3.5 : 0, isBottom ? 1 : 0, isBottom ? 1 : 0]
}

export function TokenActivityCard({
  tokenUsage,
  resetting,
  onResetTokens,
  nowMs,
}: TokenActivityCardProps) {
  const [range, setRange] = useState<ActivityRange>('30d')
  const [chartMode, setChartMode] = useState<ChartMode>('trend')
  const [pinnedDateKey, setPinnedDateKey] = useState<string | null>(null)
  const [confirmingReset, setConfirmingReset] = useState(false)
  const [palette, setPalette] = useState<ChartPalette>(() => readChartPalette())

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const syncPalette = () => setPalette(readChartPalette())
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', syncPalette)
    return () => mq.removeEventListener('change', syncPalette)
  }, [])

  useEffect(() => {
    if (!confirmingReset) return undefined
    const timer = window.setTimeout(() => setConfirmingReset(false), 3200)
    return () => window.clearTimeout(timer)
  }, [confirmingReset])

  const liveNow = new Date(nowMs)
  const todayKey = toLocalDateKey(liveNow)
  const currentHourSlot = `${todayKey}T${pad2(liveNow.getHours())}`

  const anchorDate = useMemo(() => {
    const d = parseLocalDateKey(todayKey)
    const hh = Number(currentHourSlot.slice(11, 13)) || 0
    d.setHours(hh, 30, 0, 0)
    return d
  }, [todayKey, currentHourSlot])

  // Stabilize tokenUsage by value so 1.5s dashboard polling never triggers redundant chart redraws.
  const tokenUsageKey = useMemo(() => JSON.stringify(tokenUsage ?? null), [tokenUsage])
  const norm = useMemo(() => {
    const parsed = tokenUsageKey && tokenUsageKey !== 'null'
      ? (JSON.parse(tokenUsageKey) as TokenUsageTelemetry)
      : undefined
    return normalizeTokenUsage(parsed, anchorDate)
  }, [tokenUsageKey, anchorDate])

  const streaks = useMemo(
    () => computeActivityStreaks(norm.daily, anchorDate),
    [norm.daily, anchorDate],
  )
  const heatmap = useMemo(
    () => buildHeatmapModel(norm, anchorDate),
    [norm, anchorDate],
  )
  const trendBars = useMemo(
    () => buildTrendSeries(norm, range, anchorDate),
    [norm, range, anchorDate],
  )
  const peakHours = useMemo(
    () => computePeakHoursWindow(norm.hourOfDay),
    [norm.hourOfDay],
  )
  const modelShares = useMemo(
    () => buildModelShares(norm.models),
    [norm.models],
  )

  const subDesc = streaks.activeDays > 0
    ? `${
      streaks.currentStreak > 0
        ? `当前连续活跃 ${streaks.currentStreak} 天（最长 ${streaks.longestStreak} 天）`
        : `累计活跃 ${streaks.activeDays} 天（最长连续 ${streaks.longestStreak} 天）`
    } · 本地估算`
    : '自动记录每日对话消耗、上下文复用与活跃时段'

  const todayTokens = norm.daily[todayKey]?.totalTokens || 0
  const viewSummary = pinnedDateKey
    ? {
      label: `${formatShortMd(pinnedDateKey)} 单日用量`,
      ...(norm.daily[pinnedDateKey] ?? emptyBucket()),
    }
    : summarizeRange(norm, range, anchorDate)

  const promptTokens = viewSummary.inputTokens + viewSummary.cacheReadTokens
  const cacheRatePct = promptTokens > 0
    ? `${((viewSummary.cacheReadTokens / promptTokens) * 100).toFixed(1).replace(/\.0$/, '')}%`
    : '0%'
  const dailyAvg = streaks.activeDays > 0 ? Math.round(norm.totalTokens / streaks.activeDays) : 0
  const lastOutText = norm.lastTurn ? `最近 ${fmtNum(norm.lastTurn.outputTokens)}` : '最近 --'

  const pinnedDayShare = pinnedDateKey && norm.totalTokens > 0
    ? `${((viewSummary.totalTokens / norm.totalTokens) * 100).toFixed(1).replace(/\.0$/, '')}%`
    : null

  const handleResetClick = () => {
    if (!confirmingReset) {
      setConfirmingReset(true)
      return
    }
    setConfirmingReset(false)
    setPinnedDateKey(null)
    void onResetTokens()
  }

  const togglePinnedDay = useCallback((dayKey: string) => {
    setPinnedDateKey(prev => (prev === dayKey ? null : dayKey))
  }, [])

  const maxTrendTotal = Math.max(0, ...trendBars.map(b => b.totalTokens))

  const heatmapOption = useMemo<EChartsCoreOption>(() => {
    const monthByWeek = new Map<number, string>()
    for (const m of heatmap.months) {
      monthByWeek.set(m.col - 1, m.text)
    }
    const weekLabels = Array.from({ length: HEATMAP_WEEKS }, (_, w) => monthByWeek.get(w) ?? '')

    const cellLookup = new Map<string, HeatmapCellItem>()
    // Tuple: [weekIdx, weekdayIdx, level, isTodayFlag, isSelectedFlag]
    const data: Array<{
      value: [number, number, number, number, number]
      dayKey: string
    }> = []

    heatmap.cells.forEach((cell, idx) => {
      if (cell.isFuture) return
      const week = Math.floor(idx / 7)
      const dow = idx % 7
      cellLookup.set(`${week}:${dow}`, cell)
      const isSelected = pinnedDateKey === cell.key ? 1 : 0
      data.push({
        value: [week, dow, cell.level, cell.isToday ? 1 : 0, isSelected],
        dayKey: cell.key,
      })
    })

    return {
      animation: false,
      grid: { top: 20, right: 5, bottom: 5, left: 30 },
      xAxis: {
        type: 'category',
        position: 'top',
        data: weekLabels,
        axisLine: { show: false },
        axisTick: { show: false },
        splitArea: { show: false },
        axisLabel: {
          interval: 0,
          color: palette.labelTertiary,
          fontSize: 10.5,
          margin: 5,
        },
      },
      yAxis: {
        type: 'category',
        inverse: true,
        data: WEEKDAY_Y_LABELS,
        axisLine: { show: false },
        axisTick: { show: false },
        splitArea: { show: false },
        axisLabel: {
          interval: 0,
          color: palette.labelTertiary,
          fontSize: 10,
          margin: 6,
        },
      },
      tooltip: {
        ...baseTooltipStyle(palette),
        trigger: 'item',
        formatter: (params: unknown) => {
          const val = (params as { value?: [number, number] }).value
          if (!val) return ''
          const cell = cellLookup.get(`${val[0]}:${val[1]}`)
          if (!cell) return ''
          return buildTooltipHtml(palette, cell.tipTitle, cell.tipMain, cell.tipSub)
        },
      },
      series: [
        {
          type: 'custom',
          coordinateSystem: 'cartesian2d',
          renderItem: (_params: unknown, api: {
            value: (idx: number) => number
            coord: (val: [number, number]) => [number, number]
            size: (val: [number, number]) => [number, number]
          }) => {
            const week = api.value(0)
            const dow = api.value(1)
            const level = api.value(2) as 0 | 1 | 2 | 3 | 4
            const isToday = api.value(3) === 1
            const isSelected = api.value(4) === 1
            const [cx, cy] = api.coord([week, dow])
            const [cellW, cellH] = api.size([1, 1])
            const size = Math.max(4, Math.floor(Math.min(cellW, cellH) - HEATMAP_CELL_GAP))
            const x = Math.round(cx - size / 2) + 0.5
            const y = Math.round(cy - size / 2) + 0.5
            const stroke = isSelected || isToday
              ? palette.accent
              : (level === 0 ? palette.heatBorder : palette.borderL1)
            const lineWidth = isSelected ? 2 : (isToday ? 1.5 : 0.6)
            return {
              type: 'rect',
              shape: { x, y, width: size, height: size, r: 3 },
              style: {
                fill: palette.heat[level],
                stroke,
                lineWidth,
              },
              emphasis: {
                style: {
                  stroke: isSelected ? palette.accent : palette.labelSecondary,
                  lineWidth: isSelected ? 2 : 1.5,
                },
              },
            }
          },
          data,
        },
      ],
    }
  }, [heatmap, pinnedDateKey, palette])

  const handleHeatmapClick = useCallback((params: ECElementEvent) => {
    const dayKey = (params.data as { dayKey?: string } | undefined)?.dayKey
    if (dayKey) togglePinnedDay(dayKey)
  }, [togglePinnedDay])

  const trendOption = useMemo<EChartsCoreOption>(() => {
    const xLabels = trendBars.map(b => b.xLabel)
    const yMax = maxTrendTotal > 0 ? maxTrendTotal : 1
    return {
      animation: false,
      grid: { top: 8, right: 4, bottom: 20, left: 42 },
      tooltip: {
        ...baseTooltipStyle(palette),
        trigger: 'axis',
        axisPointer: {
          type: 'shadow',
          shadowStyle: { color: palette.hoverBg },
        },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params]
          const idx = (list[0] as { dataIndex?: number } | undefined)?.dataIndex
          if (typeof idx !== 'number') return ''
          const b = trendBars[idx]
          if (!b) return ''
          const tot = b.totalTokens
          const main = tot > 0 ? `${fmtNum(tot)} tokens · ${b.turns} 轮对话` : '无对话记录'
          const sub = tot > 0
            ? `输入 ${fmtNum(b.inputTokens)} · 复用 ${fmtNum(b.cacheReadTokens)} · 输出 ${fmtNum(b.outputTokens)}`
            : undefined
          return buildTooltipHtml(palette, b.tipTitle, main, sub)
        },
      },
      xAxis: {
        type: 'category',
        data: xLabels,
        axisLine: { lineStyle: { color: palette.borderL3, width: 0.5 } },
        axisTick: { show: false },
        axisLabel: {
          interval: 0,
          color: palette.labelTertiary,
          fontSize: 10,
          margin: 5,
        },
      },
      yAxis: {
        type: 'value',
        min: 0,
        max: yMax,
        interval: yMax / 2,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: {
          lineStyle: { color: palette.borderL2, type: 'dashed' },
        },
        axisLabel: {
          color: palette.labelTertiary,
          fontSize: 10,
          margin: 6,
          formatter: (v: number) => (v <= 0 ? '0' : fmtNum(Math.round(v))),
        },
      },
      series: [
        {
          name: '新增输入',
          type: 'bar',
          stack: 'tokens',
          barMaxWidth: 24,
          data: trendBars.map((b) => {
            const hasIn = b.inputTokens > 0
            const hasCache = b.cacheReadTokens > 0
            const hasOut = b.outputTokens > 0
            const isSelected = Boolean(b.dayKey && b.dayKey === pinnedDateKey)
            return {
              value: b.inputTokens,
              dayKey: b.dayKey,
              itemStyle: {
                color: palette.segIn,
                borderRadius: hasIn ? segmentRadius(!hasCache && !hasOut, true) : 0,
                ...(isSelected && hasIn ? { borderColor: palette.accent, borderWidth: 1.5 } : {}),
              },
            }
          }),
        },
        {
          name: '复用',
          type: 'bar',
          stack: 'tokens',
          barMaxWidth: 24,
          data: trendBars.map((b) => {
            const hasIn = b.inputTokens > 0
            const hasCache = b.cacheReadTokens > 0
            const hasOut = b.outputTokens > 0
            const isSelected = Boolean(b.dayKey && b.dayKey === pinnedDateKey)
            return {
              value: b.cacheReadTokens,
              dayKey: b.dayKey,
              itemStyle: {
                color: palette.segCache,
                borderRadius: hasCache ? segmentRadius(!hasOut, !hasIn) : 0,
                ...(isSelected && hasCache ? { borderColor: palette.accent, borderWidth: 1.5 } : {}),
              },
            }
          }),
        },
        {
          name: '输出',
          type: 'bar',
          stack: 'tokens',
          barMaxWidth: 24,
          data: trendBars.map((b) => {
            const hasIn = b.inputTokens > 0
            const hasCache = b.cacheReadTokens > 0
            const hasOut = b.outputTokens > 0
            const isSelected = Boolean(b.dayKey && b.dayKey === pinnedDateKey)
            return {
              value: b.outputTokens,
              dayKey: b.dayKey,
              itemStyle: {
                color: palette.segOut,
                borderRadius: hasOut ? segmentRadius(true, !hasIn && !hasCache) : 0,
                ...(isSelected && hasOut ? { borderColor: palette.accent, borderWidth: 1.5 } : {}),
              },
            }
          }),
        },
      ],
    }
  }, [trendBars, maxTrendTotal, pinnedDateKey, palette])

  const handleTrendClick = useCallback((params: ECElementEvent) => {
    const idx = params.dataIndex
    if (typeof idx !== 'number') return
    const bar = trendBars[idx]
    if (bar?.dayKey) togglePinnedDay(bar.dayKey)
  }, [trendBars, togglePinnedDay])

  const hoursOption = useMemo<EChartsCoreOption>(() => {
    const xLabels = norm.hourOfDay.map((_, h) => (h % 4 === 0 || h === 23 ? pad2(h) : ''))
    const yMax = peakHours.max > 0 ? peakHours.max : 1
    return {
      animation: false,
      grid: { top: 8, right: 4, bottom: 20, left: 42 },
      tooltip: {
        ...baseTooltipStyle(palette),
        trigger: 'axis',
        axisPointer: {
          type: 'shadow',
          shadowStyle: { color: palette.hoverBg },
        },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params]
          const h = (list[0] as { dataIndex?: number } | undefined)?.dataIndex
          if (typeof h !== 'number') return ''
          const val = norm.hourOfDay[h] ?? 0
          const share = peakHours.total > 0 ? ((val / peakHours.total) * 100).toFixed(1) : '0.0'
          const title = `每日 ${pad2(h)}:00 – ${pad2(h)}:59`
          const main = val > 0 ? `${fmtNum(val)} tokens（占比 ${share}%）` : '该时段暂无用量'
          return buildTooltipHtml(palette, title, main, '累计跨天时段汇总')
        },
      },
      xAxis: {
        type: 'category',
        data: xLabels,
        axisLine: { lineStyle: { color: palette.borderL3, width: 0.5 } },
        axisTick: { show: false },
        axisLabel: {
          interval: 0,
          color: palette.labelTertiary,
          fontSize: 10,
          margin: 5,
        },
      },
      yAxis: {
        type: 'value',
        min: 0,
        max: yMax,
        interval: yMax / 2,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: {
          lineStyle: { color: palette.borderL2, type: 'dashed' },
        },
        axisLabel: {
          color: palette.labelTertiary,
          fontSize: 10,
          margin: 6,
          formatter: (v: number) => (v <= 0 ? '0' : fmtNum(Math.round(v))),
        },
      },
      series: [
        {
          name: '活跃时段',
          type: 'bar',
          barMaxWidth: 24,
          data: norm.hourOfDay.map((val) => {
            const isPeak = val >= peakHours.max * 0.78 && val > 0
            return {
              value: val,
              itemStyle: {
                color: isPeak ? palette.segHourPeak : palette.segHour,
                opacity: isPeak ? 1 : 0.78,
                borderRadius: [3.5, 3.5, 1, 1],
              },
            }
          }),
        },
      ],
    }
  }, [norm.hourOfDay, peakHours, palette])

  let footNoteText = '在 DSH 中使用 Gemini 对话后，每日小格子将自动点亮'
  if (pinnedDateKey) {
    const pb = norm.daily[pinnedDateKey]
    footNoteText = pb && pb.totalTokens > 0
      ? `已选日期精确消耗 ${fmtExact(pb.totalTokens)} tokens（点击同一小格子可取消筛选）`
      : '已选日期暂无对话消耗（点击同一小格子可取消筛选）'
  } else if (streaks.peakKey && streaks.peakTokens > 0) {
    footNoteText = `单日最高 ${streaks.peakKey}（${fmtNum(streaks.peakTokens)}）· 点击任意小格子可查看单日明细`
  }

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <div className="card-title">Token 活动</div>
          <div className="card-sub">{subDesc}</div>
        </div>
        <div className="activity-head-actions">
          <div className="seg-tabs" role="tablist" aria-label="时间范围">
            {RANGE_OPTIONS.map(opt => (
              <button
                key={opt.id}
                className={`seg-tab${range === opt.id ? ' active' : ''}`}
                type="button"
                onClick={() => {
                  setRange(opt.id)
                  setPinnedDateKey(null)
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            className={`btn btn-sm${confirmingReset ? ' btn-danger' : ''}`}
            type="button"
            disabled={resetting}
            onClick={handleResetClick}
          >
            {confirmingReset ? '确认清空' : '清空统计'}
          </button>
        </div>
      </div>

      <div className="metric-grid">
        <div
          className="metric-tile"
          title={`${viewSummary.label}: ${fmtExact(viewSummary.totalTokens)} tokens（累计总量 ${fmtExact(norm.totalTokens)}）`}
        >
          <div className="metric-label">{viewSummary.label}</div>
          <div className="metric-val">{fmtNum(viewSummary.totalTokens)}</div>
          <div className="metric-sub">
            {pinnedDateKey
              ? `${viewSummary.turns} 轮对话`
              : `今日 ${fmtNum(todayTokens)} · ${viewSummary.turns} 轮`}
          </div>
        </div>

        <div
          className="metric-tile"
          title={`已复用上下文: ${fmtExact(viewSummary.cacheReadTokens)} tokens / 新增输入: ${fmtExact(viewSummary.inputTokens)} tokens`}
        >
          <div className="metric-label">上下文复用率</div>
          <div className="metric-val">{cacheRatePct}</div>
          <div className="metric-sub">
            {`复用 ${fmtNum(viewSummary.cacheReadTokens)} · 输入 ${fmtNum(viewSummary.inputTokens)}`}
          </div>
        </div>

        <div
          className="metric-tile"
          title={`回复输出: ${fmtExact(viewSummary.outputTokens)} tokens（含思考 ${fmtExact(viewSummary.reasoningTokens)}）`}
        >
          <div className="metric-label">回复与思考</div>
          <div className="metric-val">{fmtNum(viewSummary.outputTokens)}</div>
          <div className="metric-sub">
            {`思考 ${fmtNum(viewSummary.reasoningTokens)} · ${lastOutText}`}
          </div>
        </div>

        <div
          className="metric-tile"
          title={`累计活跃 ${streaks.activeDays} 天，最长连续 ${streaks.longestStreak} 天，活跃日均 ${fmtExact(dailyAvg)} tokens`}
        >
          <div className="metric-label">
            {pinnedDayShare !== null ? '占累计总量' : '活跃与日均'}
          </div>
          <div className="metric-val">
            {pinnedDayShare !== null
              ? pinnedDayShare
              : (streaks.currentStreak > 0 ? `连续 ${streaks.currentStreak} 天` : `活跃 ${streaks.activeDays} 天`)}
          </div>
          <div className="metric-sub">
            {pinnedDayShare !== null
              ? `活跃 ${streaks.activeDays} 天 · 日均 ${fmtNum(dailyAvg)}`
              : (streaks.activeDays > 0
                ? `日均 ${fmtNum(dailyAvg)} · 峰值 ${fmtNum(streaks.peakTokens)}`
                : '暂无活跃记录')}
          </div>
        </div>
      </div>

      <div className="heatmap-panel">
        <div className="heatmap-top">
          <div className="heatmap-title-row">
            <span className="heatmap-title">每日活动热力图</span>
            <span className="heatmap-range-note">
              {`过去 ${HEATMAP_WEEKS} 周（${heatmap.startLabel} – ${heatmap.endLabel}）`}
            </span>
          </div>
          {pinnedDateKey ? (
            <span className="heatmap-pin-chip">
              {formatZhDateFull(pinnedDateKey)}
              <button
                type="button"
                className="heatmap-pin-clear"
                onClick={() => setPinnedDateKey(null)}
              >
                返回汇总 ×
              </button>
            </span>
          ) : null}
        </div>

        <div className="heatmap-scroll">
          <EChartView
            className="heatmap-echart"
            chartId="heatmap"
            ariaLabel={`过去 ${HEATMAP_WEEKS} 周每日活动热力图`}
            option={heatmapOption}
            onClick={handleHeatmapClick}
          />
        </div>

        <div className="heatmap-foot">
          <span className="heatmap-foot-note">{footNoteText}</span>
          <div className="heatmap-legend" aria-label="热力等级图例">
            <span>少</span>
            <span className="legend-swatch level-0" />
            <span className="legend-swatch level-1" />
            <span className="legend-swatch level-2" />
            <span className="legend-swatch level-3" />
            <span className="legend-swatch level-4" />
            <span>多</span>
          </div>
        </div>
      </div>

      <div className="analytics-split">
        <div className="analytics-box">
          <div className="analytics-head">
            <div className="seg-tabs" role="tablist" aria-label="图表视图">
              <button
                className={`seg-tab${chartMode === 'trend' ? ' active' : ''}`}
                type="button"
                onClick={() => setChartMode('trend')}
              >
                用量趋势
              </button>
              <button
                className={`seg-tab${chartMode === 'hours' ? ' active' : ''}`}
                type="button"
                onClick={() => setChartMode('hours')}
              >
                活跃时段
              </button>
            </div>

            <div className="chart-legend">
              {chartMode === 'hours' ? (
                peakHours.total > 0 ? (
                  <span className="chart-legend-item">
                    <span className="legend-dot seg-peak" />
                    {`峰值时段 ${pad2(peakHours.startHour)}:00–${pad2(peakHours.endHour)}:00（${peakHours.peakPct}%）`}
                  </span>
                ) : (
                  <span className="chart-legend-item">按本地 24 小时统计活跃分布</span>
                )
              ) : (
                <>
                  <span className="chart-legend-item">
                    <span className="legend-dot seg-in" />
                    新增输入
                  </span>
                  <span className="chart-legend-item">
                    <span className="legend-dot seg-cache" />
                    复用
                  </span>
                  <span className="chart-legend-item">
                    <span className="legend-dot seg-out" />
                    输出
                  </span>
                </>
              )}
            </div>
          </div>

          {chartMode === 'hours' ? (
            peakHours.max <= 0 ? (
              <div className="analytics-empty">暂无时段分布记录</div>
            ) : (
              <EChartView
                key="hours"
                className="analytics-echart"
                chartId="hours"
                ariaLabel="24 小时活跃时段分布"
                option={hoursOption}
              />
            )
          ) : maxTrendTotal <= 0 ? (
            <div className="analytics-empty">当前时间范围内暂无用量记录</div>
          ) : (
            <EChartView
              key="trend"
              className="analytics-echart"
              chartId="trend"
              ariaLabel="Token 用量趋势"
              option={trendOption}
              onClick={handleTrendClick}
            />
          )}
        </div>

        <div className="analytics-box">
          <div className="analytics-head">
            <span className="analytics-title">模型用量分布</span>
            <span className="pill neutral">
              {modelShares.totalModelCount > 0 ? `${modelShares.totalModelCount} 个模型` : '暂无数据'}
            </span>
          </div>

          {modelShares.items.length === 0 ? (
            <div className="analytics-empty">对话完成后自动统计各模型用量占比</div>
          ) : (
            <div className="model-share-list">
              {modelShares.items.map(item => (
                <div
                  key={item.name}
                  className="model-share-item"
                  title={`${item.name}: ${fmtExact(item.totalTokens)} tokens (${item.turns} 轮)`}
                >
                  <div className="model-share-top">
                    <span className="model-share-name-wrap">
                      <span className="model-share-name">{item.name}</span>
                      {item.isPrimary ? <span className="model-top-tag">主力</span> : null}
                    </span>
                    <span className="model-share-nums">
                      <b>{fmtNum(item.totalTokens)}</b>
                      {` · ${item.sharePct}%`}
                    </span>
                  </div>
                  <div className="model-share-track">
                    <div className="model-share-fill" style={{ width: `${item.barWidthPct.toFixed(1)}%` }} />
                  </div>
                  <div className="model-share-sub">
                    {`${item.turns} 轮对话 · 复用率 ${item.cacheRatePct}%`}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
