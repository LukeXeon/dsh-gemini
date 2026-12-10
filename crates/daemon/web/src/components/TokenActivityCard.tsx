import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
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
} from '../utils/activity'
import { fmtExact, fmtNum } from '../utils/format'

interface TokenActivityCardProps {
  tokenUsage: TokenUsageTelemetry | undefined
  resetting: boolean
  onResetTokens: () => Promise<void>
  nowMs: number
}

interface ActiveTooltip {
  anchorRect: DOMRect
  title: string
  main: string
  sub?: string
}

const RANGE_OPTIONS: Array<{ id: ActivityRange; label: string }> = [
  { id: '24h', label: '24小时' },
  { id: '7d', label: '7天' },
  { id: '30d', label: '30天' },
  { id: 'all', label: '全部' },
]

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
  const [tooltip, setTooltip] = useState<ActiveTooltip | null>(null)
  const [tipPos, setTipPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 })
  const tipRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!confirmingReset) return undefined
    const timer = window.setTimeout(() => setConfirmingReset(false), 3200)
    return () => window.clearTimeout(timer)
  }, [confirmingReset])

  useEffect(() => {
    if (!tooltip) return undefined
    const dismiss = () => setTooltip(null)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [tooltip])

  useLayoutEffect(() => {
    if (!tooltip || !tipRef.current) return
    const tipEl = tipRef.current
    const tipW = tipEl.offsetWidth || 210
    const tipH = tipEl.offsetHeight || 56
    const margin = 10
    let left = tooltip.anchorRect.left + tooltip.anchorRect.width / 2 - tipW / 2
    left = Math.max(margin, Math.min(window.innerWidth - tipW - margin, left))
    let top = tooltip.anchorRect.top - tipH - 8
    if (top < margin) {
      top = tooltip.anchorRect.bottom + 8
    }
    setTipPos({ left: Math.round(left), top: Math.round(top) })
  }, [tooltip])

  const liveNow = new Date(nowMs)
  const todayKey = toLocalDateKey(liveNow)
  const currentHourSlot = `${todayKey}T${pad2(liveNow.getHours())}`

  const anchorDate = useMemo(() => {
    const d = parseLocalDateKey(todayKey)
    const hh = Number(currentHourSlot.slice(11, 13)) || 0
    d.setHours(hh, 30, 0, 0)
    return d
  }, [todayKey, currentHourSlot])

  const norm = useMemo(
    () => normalizeTokenUsage(tokenUsage, anchorDate),
    [tokenUsage, anchorDate],
  )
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

  const showTip = (el: HTMLElement, title: string, main: string, sub?: string) => {
    setTooltip({
      anchorRect: el.getBoundingClientRect(),
      title,
      main,
      sub,
    })
  }

  const handleResetClick = () => {
    if (!confirmingReset) {
      setConfirmingReset(true)
      return
    }
    setConfirmingReset(false)
    setPinnedDateKey(null)
    void onResetTokens()
  }

  const togglePinnedDay = (dayKey: string) => {
    setPinnedDateKey(prev => (prev === dayKey ? null : dayKey))
  }

  const maxTrendTotal = Math.max(0, ...trendBars.map(b => b.totalTokens))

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

        <div className="heatmap-scroll" onMouseLeave={() => setTooltip(null)}>
          <div className="heatmap-board">
            <div className="heatmap-months">
              {heatmap.months.map(m => (
                <span
                  key={`${m.col}-${m.text}`}
                  className="heatmap-month-label"
                  style={{ gridColumn: m.col }}
                >
                  {m.text}
                </span>
              ))}
            </div>
            <div className="heatmap-body">
              <div className="heatmap-weekdays" aria-hidden="true">
                <span className="heatmap-weekday">周一</span>
                <span className="heatmap-weekday" />
                <span className="heatmap-weekday">周三</span>
                <span className="heatmap-weekday" />
                <span className="heatmap-weekday">周五</span>
                <span className="heatmap-weekday" />
                <span className="heatmap-weekday">周日</span>
              </div>
              <div className="heatmap-cells">
                {heatmap.cells.map((cell) => {
                  if (cell.isFuture) {
                    return <span key={cell.key} className="heat-cell is-future" aria-hidden="true" />
                  }
                  const isSelected = pinnedDateKey === cell.key
                  const cls = [
                    'heat-cell',
                    `level-${cell.level}`,
                    cell.isToday ? 'is-today' : '',
                    isSelected ? 'is-selected' : '',
                  ].filter(Boolean).join(' ')
                  return (
                    <button
                      key={cell.key}
                      type="button"
                      className={cls}
                      data-day-key={cell.key}
                      aria-label={`${cell.tipTitle} ${cell.tipMain}`}
                      onClick={() => togglePinnedDay(cell.key)}
                      onMouseEnter={e => showTip(e.currentTarget, cell.tipTitle, cell.tipMain, cell.tipSub)}
                    />
                  )
                })}
              </div>
            </div>
          </div>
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
        <div className="analytics-box" onMouseLeave={() => setTooltip(null)}>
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
              <div className="chart-stage">
                <div className="chart-yaxis">
                  <span>{fmtNum(peakHours.max)}</span>
                  <span>{fmtNum(Math.round(peakHours.max / 2))}</span>
                  <span>0</span>
                </div>
                <div className="chart-plot-wrap">
                  <div className="chart-plot">
                    {norm.hourOfDay.map((val, h) => {
                      const pctHeight = val > 0 ? Math.max(5, Math.round((val / peakHours.max) * 100)) : 0
                      const share = peakHours.total > 0 ? ((val / peakHours.total) * 100).toFixed(1) : '0.0'
                      const isPeak = val >= peakHours.max * 0.78 && val > 0
                      const tipTitle = `每日 ${pad2(h)}:00 – ${pad2(h)}:59`
                      const tipMain = val > 0 ? `${fmtNum(val)} tokens（占比 ${share}%）` : '该时段暂无用量'
                      return (
                        <button
                          key={h}
                          type="button"
                          className="chart-col"
                          onMouseEnter={e => showTip(e.currentTarget, tipTitle, tipMain, '累计跨天时段汇总')}
                        >
                          <span className="chart-stack" style={{ height: `${pctHeight}%` }}>
                            <span
                              className={`chart-seg ${isPeak ? 'seg-hour-peak' : 'seg-hour'}`}
                              style={{ height: '100%' }}
                            />
                          </span>
                        </button>
                      )
                    })}
                  </div>
                  <div className="chart-xaxis">
                    {norm.hourOfDay.map((_, h) => (
                      <span key={h} className="chart-xlabel">
                        {h % 4 === 0 || h === 23 ? pad2(h) : ''}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            )
          ) : maxTrendTotal <= 0 ? (
            <div className="analytics-empty">当前时间范围内暂无用量记录</div>
          ) : (
            <div className="chart-stage">
              <div className="chart-yaxis">
                <span>{fmtNum(maxTrendTotal)}</span>
                <span>{fmtNum(Math.round(maxTrendTotal / 2))}</span>
                <span>0</span>
              </div>
              <div className="chart-plot-wrap">
                <div className="chart-plot">
                  {trendBars.map((b) => {
                    const tot = b.totalTokens
                    const pctHeight = tot > 0 ? Math.max(5, Math.round((tot / maxTrendTotal) * 100)) : 0
                    const denom = Math.max(1, b.inputTokens + b.cacheReadTokens + b.outputTokens)
                    const outPct = ((b.outputTokens / denom) * 100).toFixed(1)
                    const cachePct = ((b.cacheReadTokens / denom) * 100).toFixed(1)
                    const inPct = Math.max(0, 100 - Number(outPct) - Number(cachePct)).toFixed(1)
                    const tipMain = tot > 0 ? `${fmtNum(tot)} tokens · ${b.turns} 轮对话` : '无对话记录'
                    const tipSub = tot > 0
                      ? `输入 ${fmtNum(b.inputTokens)} · 复用 ${fmtNum(b.cacheReadTokens)} · 输出 ${fmtNum(b.outputTokens)}`
                      : undefined
                    const isSelected = Boolean(b.dayKey && b.dayKey === pinnedDateKey)
                    return (
                      <button
                        key={b.key}
                        type="button"
                        className={`chart-col${isSelected ? ' is-selected' : ''}`}
                        onClick={() => {
                          if (b.dayKey) togglePinnedDay(b.dayKey)
                        }}
                        onMouseEnter={e => showTip(e.currentTarget, b.tipTitle, tipMain, tipSub)}
                      >
                        <span className="chart-stack" style={{ height: `${pctHeight}%` }}>
                          {tot > 0 ? (
                            <>
                              <span className="chart-seg seg-out" style={{ height: `${outPct}%` }} />
                              <span className="chart-seg seg-cache" style={{ height: `${cachePct}%` }} />
                              <span className="chart-seg seg-in" style={{ height: `${inPct}%` }} />
                            </>
                          ) : null}
                        </span>
                      </button>
                    )
                  })}
                </div>
                <div className="chart-xaxis">
                  {trendBars.map(b => (
                    <span key={b.key} className="chart-xlabel">
                      {b.xLabel}
                    </span>
                  ))}
                </div>
              </div>
            </div>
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

      {tooltip && typeof document !== 'undefined'
        ? createPortal(
          <div
            ref={tipRef}
            className="activity-tooltip show"
            style={{ left: `${tipPos.left}px`, top: `${tipPos.top}px` }}
          >
            <div className="tip-title">{tooltip.title}</div>
            <div className="tip-main">{tooltip.main}</div>
            {tooltip.sub ? <div className="tip-sub">{tooltip.sub}</div> : null}
          </div>,
          document.body,
        )
        : null}
    </div>
  )
}
