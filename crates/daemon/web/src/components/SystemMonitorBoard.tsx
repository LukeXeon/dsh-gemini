import { useEffect, useMemo, useState } from 'react'
import { Activity, Clock, Gauge, ShieldCheck } from 'lucide-react'
import type { GeminiStatus, TelemetryPayload } from '../types'
import { fmtAgo, fmtExact } from '../utils/format'
import {
  buildMinuteTimeline,
  buildProbeGroups,
  buildToolRankings,
  computeLatencyStats,
  formatDurationMs,
  formatUptime,
  type ProbeSnapshot,
} from '../utils/monitor'
import { readChartPalette, type ChartPalette } from './EChartView'
import { KpiSparkline, ThroughputLatencyChart, TopToolsChart } from './MonitorCharts'
import { ProbeMatrix } from './ProbeMatrix'
import { TraceTable } from './TraceTable'

interface SystemMonitorBoardProps {
  status: GeminiStatus
  telemetry: TelemetryPayload
  nowMs: number
  probeHistory: ProbeSnapshot[]
}

function formatSuccessRate(total: number, failed: number): string {
  if (total <= 0) return '—'
  const ok = Math.max(0, total - failed)
  if (ok === total) return '100%'
  return `${((ok / total) * 100).toFixed(1)}%`
}

export function SystemMonitorBoard({
  status,
  telemetry,
  nowMs,
  probeHistory,
}: SystemMonitorBoardProps) {
  const [toolSortBy, setToolSortBy] = useState<'calls' | 'p95'>('calls')
  const [palette, setPalette] = useState<ChartPalette>(() => readChartPalette())

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const syncPalette = () => setPalette(readChartPalette())
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', syncPalette)
    const obs = new MutationObserver(syncPalette)
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => {
      mq.removeEventListener('change', syncPalette)
      obs.disconnect()
    }
  }, [])

  const mcp = telemetry.mcp
  const regOk = status.mcpConfig ? Boolean(status.mcpConfig.registered) : true
  const items = Array.isArray(status.selftest) ? status.selftest : []
  const failedItems = items.filter(i => !i.ok)
  const allSelfTestOk = items.length > 0 && failedItems.length === 0 && regOk

  const totalCalls = Number(mcp?.totalCalls ?? 0)
  const failedCalls = Number(mcp?.failedCalls ?? 0)
  const successCalls = Math.max(0, totalCalls - failedCalls)
  const inFlightCalls = Math.max(0, Number(mcp?.inFlightCalls ?? 0))
  const successRate = totalCalls > 0 ? (successCalls / totalCalls) * 100 : null

  const recentCalls = useMemo(
    () => (Array.isArray(mcp?.recentCalls) ? mcp.recentCalls : []),
    [mcp],
  )

  const latency = useMemo(() => computeLatencyStats(recentCalls), [recentCalls])
  const timeline = useMemo(
    () => buildMinuteTimeline(mcp?.minuteBuckets, recentCalls, nowMs),
    [mcp, recentCalls, nowMs],
  )
  const toolRankings = useMemo(
    () => buildToolRankings(mcp?.toolMetrics, recentCalls, toolSortBy),
    [mcp, recentCalls, toolSortBy],
  )
  const probeGroups = useMemo(() => buildProbeGroups(status, mcp), [status, mcp])

  const totalProbeCount = probeGroups.reduce((acc, g) => acc + g.totalCount, 0)
  const okProbeCount = probeGroups.reduce((acc, g) => acc + g.okCount, 0)
  const failedProbeCount = Math.max(0, totalProbeCount - okProbeCount)

  const healthAgo = fmtAgo(status.healthSyncedAtMs)
  const uptimeText = formatUptime(mcp?.startedAt, nowMs)
  const headSubParts = [
    healthAgo ? `巡检 ${healthAgo}更新` : '后台自动巡检',
    uptimeText !== '—' ? `桥接运行时长 ${uptimeText}` : '',
    mcp?.toolCount ? `${mcp.toolCount} 个就绪工具` : '',
  ].filter(Boolean)

  const boardPillCls = failedItems.length > 0
    ? 'err'
    : (!regOk || (mcp && !mcp.clientConnected) || failedCalls > 0
        ? 'warn'
        : (items.length > 0 ? 'ok' : 'neutral'))
  const boardPillText = failedItems.length > 0
    ? `${failedItems.length} 项异常`
    : (!regOk
        ? '连接待修复'
        : (failedCalls > 0
            ? `${failedCalls} 次失败`
            : (mcp?.clientConnected && allSelfTestOk ? '健康运行' : (items.length === 0 ? '检查中' : '正常'))))

  const rateTone = successRate === null
    ? ''
    : (successRate >= 98 ? ' tone-ok' : (successRate >= 90 ? ' tone-warn' : ' tone-err'))
  const latTone = latency.count === 0
    ? ''
    : (latency.p95Ms >= 3000 ? ' tone-err' : (latency.p95Ms >= 1500 ? ' tone-warn' : ' tone-ok'))
  const probeTone = totalProbeCount === 0
    ? ''
    : (failedProbeCount > 0 ? ' tone-err' : ' tone-ok')

  const rpmSparkValues = useMemo(
    () => timeline.points.slice(-16).map(p => p.total),
    [timeline.points],
  )
  const errorSparkValues = useMemo(
    () => timeline.points.slice(-16).map(p => (p.total > 0 ? Math.round((p.ok / p.total) * 100) : 100)),
    [timeline.points],
  )

  const activeSessions = Number(status.scheduler?.activeSessions ?? 0)
  const completedSlices = Number(status.scheduler?.completedSlices ?? 0)

  return (
    <div className="card mon-board">
      <div className="card-head">
        <div>
          <div className="card-title mon-title-row">
            <span>系统与工具看板</span>
            {inFlightCalls > 0 ? (
              <span className="mon-live-chip">
                <span className="mon-live-dot" />
                {`${inFlightCalls} 执行中`}
              </span>
            ) : null}
          </div>
          <div className="card-sub">{headSubParts.join(' · ')}</div>
        </div>
        <span className={`pill ${boardPillCls}`}>{boardPillText}</span>
      </div>

      {/* Layer 1: RED Golden Signals + Sparklines */}
      <div className="mon-kpi-grid">
        <div className="mon-kpi-card">
          <div className="mon-kpi-head">
            <span className="mon-kpi-label">
              <Activity size={12} aria-hidden="true" />
              吞吐与并发
            </span>
            <span className="mon-kpi-badge">
              {inFlightCalls > 0 ? `${inFlightCalls} 并发` : '空闲'}
            </span>
          </div>
          <div className="mon-kpi-val">
            {`${timeline.currentRpm}`}
            <span className="mon-kpi-unit">次/分</span>
          </div>
          <div className="mon-kpi-sub">
            {`累计 ${fmtExact(totalCalls)} · 近 30m ${fmtExact(timeline.windowCalls)}`}
          </div>
          <KpiSparkline
            values={rpmSparkValues}
            color={palette.accent}
            kind="bar"
            ariaLabel="throughput"
          />
        </div>

        <div className="mon-kpi-card">
          <div className="mon-kpi-head">
            <span className="mon-kpi-label">
              <ShieldCheck size={12} aria-hidden="true" />
              调用成功率
            </span>
            <span className={`mon-kpi-badge${failedCalls > 0 ? ' is-err' : ''}`}>
              {`${failedCalls} 失败`}
            </span>
          </div>
          <div className={`mon-kpi-val${rateTone}`}>
            {formatSuccessRate(totalCalls, failedCalls)}
          </div>
          <div className="mon-kpi-sub">
            {totalCalls > 0
              ? `成功 ${fmtExact(successCalls)} / 总计 ${fmtExact(totalCalls)}`
              : '暂无调用记录'}
          </div>
          <KpiSparkline
            values={errorSparkValues}
            color={failedCalls > 0 ? palette.stateWarn : palette.stateOk}
            kind="line"
            ariaLabel="availability"
          />
        </div>

        <div className="mon-kpi-card">
          <div className="mon-kpi-head">
            <span className="mon-kpi-label">
              <Clock size={12} aria-hidden="true" />
              响应延迟 P95
            </span>
            <span className="mon-kpi-badge">
              {latency.count > 0 ? `P50 ${formatDurationMs(latency.p50Ms)}` : '—'}
            </span>
          </div>
          <div className={`mon-kpi-val${latTone}`}>
            {latency.count > 0 ? formatDurationMs(latency.p95Ms) : '—'}
          </div>
          <div className="mon-kpi-sub">
            {latency.count > 0
              ? `均值 ${formatDurationMs(latency.avgMs)} · 峰值 ${formatDurationMs(latency.maxMs)}`
              : '等待耗时采样'}
          </div>
          <KpiSparkline
            values={latency.sparkSeries}
            color={latency.p95Ms >= 1500 ? palette.stateWarn : palette.segOut}
            kind="line"
            ariaLabel="latency"
          />
        </div>

        <div className="mon-kpi-card">
          <div className="mon-kpi-head">
            <span className="mon-kpi-label">
              <Gauge size={12} aria-hidden="true" />
              服务探针 & 调度
            </span>
            <span className="mon-kpi-badge">
              {status.scheduler ? `${activeSessions} 活跃` : '巡检'}
            </span>
          </div>
          <div className={`mon-kpi-val${probeTone}`}>
            {totalProbeCount > 0 ? `${okProbeCount} / ${totalProbeCount}` : '检查中'}
          </div>
          <div className="mon-kpi-sub">
            {status.scheduler
              ? `AX 调度 ${fmtExact(completedSlices)} 片 · ${failedProbeCount > 0 ? `${failedProbeCount} 项异常` : '探针正常'}`
              : (failedProbeCount > 0 ? `${failedProbeCount} 项探针异常` : '全部探针正常')}
          </div>
          <KpiSparkline
            values={probeHistory.slice(-16).map(h => (h.totalCount > 0 ? Math.round((h.okCount / h.totalCount) * 100) : 100))}
            color={failedProbeCount > 0 ? palette.stateErr : palette.stateOk}
            kind="line"
            ariaLabel="probes"
          />
        </div>
      </div>

      {/* Layer 2: Throughput & Latency Dual-Axis + Top Tools Ranking */}
      <div className="mon-charts-split">
        <div className="mon-chart-box">
          <div className="mon-chart-head">
            <div>
              <div className="mon-chart-title">调用吞吐与 P95 延迟（近 30 分钟）</div>
            </div>
            <div className="chart-legend">
              <span className="chart-legend-item">
                <span className="legend-dot mon-dot-ok" />
                成功
              </span>
              <span className="chart-legend-item">
                <span className="legend-dot mon-dot-err" />
                失败
              </span>
              <span className="chart-legend-item">
                <span className="legend-dot mon-dot-lat" />
                P95 延迟
              </span>
            </div>
          </div>

          {timeline.windowCalls === 0 ? (
            <div className="mon-chart-empty">过去 30 分钟内暂无工具调用记录</div>
          ) : (
            <ThroughputLatencyChart points={timeline.points} palette={palette} />
          )}
        </div>

        <div className="mon-chart-box">
          <div className="mon-chart-head">
            <div className="mon-chart-title">工具热点排行</div>
            <div className="seg-tabs" role="tablist" aria-label="工具排行排序">
              <button
                type="button"
                className={`seg-tab${toolSortBy === 'calls' ? ' active' : ''}`}
                onClick={() => setToolSortBy('calls')}
              >
                调用量
              </button>
              <button
                type="button"
                className={`seg-tab${toolSortBy === 'p95' ? ' active' : ''}`}
                onClick={() => setToolSortBy('p95')}
              >
                慢耗时
              </button>
            </div>
          </div>

          {toolRankings.length === 0 ? (
            <div className="mon-chart-empty">调用工具后自动统计各工具热点与耗时</div>
          ) : (
            <TopToolsChart items={toolRankings} sortBy={toolSortBy} palette={palette} />
          )}
        </div>
      </div>

      {/* Layer 3: Live Tool Traces Table (@tanstack/react-table) */}
      <TraceTable
        recentCalls={recentCalls}
        totalCalls={totalCalls}
        failedCalls={failedCalls}
      />

      {/* Layer 4: Layered Service Probes & Uptime Heartbeat */}
      <ProbeMatrix groups={probeGroups} history={probeHistory} />
    </div>
  )
}
