import type {
  GeminiStatus,
  McpCallRecord,
  McpMinuteBucket,
  McpTelemetry,
  McpToolMetric,
  SelfTestItem,
} from '../types'
import { fmtAgo } from './format'

export const TIMELINE_MINUTES = 30
export const SLOW_CALL_THRESHOLD_MS = 2000
const MINUTE_MS = 60_000

export interface LatencySummary {
  count: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  maxMs: number
  sparkSeries: number[]
}

export interface TimelinePoint {
  minuteTs: number
  label: string
  ok: number
  failed: number
  total: number
  avgMs: number
  p95Ms: number
}

export interface TimelineSummary {
  points: TimelinePoint[]
  currentRpm: number
  windowCalls: number
  windowFailed: number
  maxCallsPerMin: number
  maxLatencyMs: number
}

export interface ToolRankItem {
  toolName: string
  calls: number
  failed: number
  errorRatePct: number
  avgMs: number
  p95Ms: number
  maxMs: number
  lastCallAt: number
}

export interface ProbeCheckItem {
  id: string
  name: string
  ok: boolean
  warn?: boolean
  detail: string
}

export interface ProbeGroup {
  id: 'host' | 'driver' | 'mcp'
  title: string
  subtitle: string
  items: ProbeCheckItem[]
  okCount: number
  totalCount: number
}

export interface ProbeSnapshot {
  ts: number
  overallOk: boolean
  warn: boolean
  okCount: number
  totalCount: number
  failedNames: string[]
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

export function formatClockTime(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts)) return '--:--:--'
  const d = new Date(ts)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function formatMinuteLabel(ts: number): string {
  const d = new Date(ts)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function formatDurationMs(ms?: number | null): string {
  const n = Math.max(0, Number(ms || 0))
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}s`
  if (n >= 1000) return `${(n / 1000).toFixed(2)}s`
  return `${Math.round(n)}ms`
}

export function formatUptime(startedAt?: number | null, nowMs = Date.now()): string {
  if (!startedAt || startedAt <= 0) return '—'
  const sec = Math.max(0, Math.floor((nowMs - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  if (hr < 24) return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`
  const days = Math.floor(hr / 24)
  const remHr = hr % 24
  return remHr > 0 ? `${days}d ${remHr}h` : `${days}d`
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return Math.round(sorted[idx] ?? 0)
}

export function computeLatencyStats(calls: McpCallRecord[]): LatencySummary {
  const durations = calls
    .map(c => Number(c.durationMs ?? 0))
    .filter(d => Number.isFinite(d) && d >= 0)
  if (durations.length === 0) {
    return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, sparkSeries: [] }
  }
  const sum = durations.reduce((acc, v) => acc + v, 0)
  const maxMs = Math.round(Math.max(...durations))
  // Reverse so sparkline reads left-to-right chronologically (oldest -> newest)
  const sparkSeries = calls
    .slice(0, 24)
    .reverse()
    .map(c => Math.max(0, Math.round(Number(c.durationMs ?? 0))))
  return {
    count: durations.length,
    avgMs: Math.round(sum / durations.length),
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    maxMs,
    sparkSeries,
  }
}

export function buildMinuteTimeline(
  buckets: McpMinuteBucket[] | undefined,
  recentCalls: McpCallRecord[],
  nowMs: number,
): TimelineSummary {
  const endMin = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS
  const startMin = endMin - (TIMELINE_MINUTES - 1) * MINUTE_MS
  const map = new Map<number, McpMinuteBucket>()

  if (Array.isArray(buckets) && buckets.length > 0) {
    for (const b of buckets) {
      if (b && Number.isFinite(b.minuteTs)) {
        map.set(Math.floor(b.minuteTs / MINUTE_MS) * MINUTE_MS, b)
      }
    }
  } else if (recentCalls.length > 0) {
    const temp = new Map<number, { ok: number; failed: number; durs: number[] }>()
    for (const c of recentCalls) {
      if (!c.timestamp) continue
      const m = Math.floor(c.timestamp / MINUTE_MS) * MINUTE_MS
      if (m < startMin || m > endMin) continue
      let entry = temp.get(m)
      if (!entry) {
        entry = { ok: 0, failed: 0, durs: [] }
        temp.set(m, entry)
      }
      if (c.ok === false) entry.failed++
      else entry.ok++
      entry.durs.push(Math.max(0, Number(c.durationMs ?? 0)))
    }
    for (const [m, e] of temp.entries()) {
      const count = e.ok + e.failed
      const sum = e.durs.reduce((a, v) => a + v, 0)
      map.set(m, {
        minuteTs: m,
        ok: e.ok,
        failed: e.failed,
        avgMs: count > 0 ? Math.round(sum / count) : 0,
        p95Ms: percentile(e.durs, 0.95),
        maxMs: e.durs.length > 0 ? Math.round(Math.max(...e.durs)) : 0,
      })
    }
  }

  const points: TimelinePoint[] = []
  let windowCalls = 0
  let windowFailed = 0
  let maxCallsPerMin = 0
  let maxLatencyMs = 0

  for (let i = 0; i < TIMELINE_MINUTES; i++) {
    const minuteTs = startMin + i * MINUTE_MS
    const b = map.get(minuteTs)
    const ok = Math.max(0, Number(b?.ok ?? 0))
    const failed = Math.max(0, Number(b?.failed ?? 0))
    const total = ok + failed
    const avgMs = Math.max(0, Number(b?.avgMs ?? 0))
    const p95Ms = Math.max(0, Number(b?.p95Ms ?? 0))
    windowCalls += total
    windowFailed += failed
    if (total > maxCallsPerMin) maxCallsPerMin = total
    if (p95Ms > maxLatencyMs) maxLatencyMs = p95Ms
    points.push({
      minuteTs,
      label: formatMinuteLabel(minuteTs),
      ok,
      failed,
      total,
      avgMs,
      p95Ms,
    })
  }

  // Rolling 60-second RPM from recentCalls for crisp responsiveness, falling back to latest bucket
  const oneMinAgo = nowMs - MINUTE_MS
  const recentMinuteCount = recentCalls.filter(c => (c.timestamp ?? 0) >= oneMinAgo).length
  const lastBucketCount = points[points.length - 1]?.total ?? 0
  const currentRpm = Math.max(recentMinuteCount, lastBucketCount)

  return {
    points,
    currentRpm,
    windowCalls,
    windowFailed,
    maxCallsPerMin,
    maxLatencyMs,
  }
}

export function buildToolRankings(
  toolMetrics: McpToolMetric[] | undefined,
  recentCalls: McpCallRecord[],
  sortBy: 'calls' | 'p95',
): ToolRankItem[] {
  let raw: ToolRankItem[] = []

  if (Array.isArray(toolMetrics) && toolMetrics.length > 0) {
    raw = toolMetrics.map(m => ({
      toolName: m.toolName,
      calls: m.calls,
      failed: m.failed,
      errorRatePct: m.calls > 0 ? Number(((m.failed / m.calls) * 100).toFixed(1)) : 0,
      avgMs: Math.round(m.avgMs),
      p95Ms: Math.round(m.p95Ms),
      maxMs: Math.round(m.maxMs),
      lastCallAt: m.lastCallAt,
    }))
  } else if (recentCalls.length > 0) {
    const agg = new Map<string, { calls: number; failed: number; durs: number[]; lastCallAt: number }>()
    for (const c of recentCalls) {
      const name = c.toolName || '(unknown)'
      let entry = agg.get(name)
      if (!entry) {
        entry = { calls: 0, failed: 0, durs: [], lastCallAt: 0 }
        agg.set(name, entry)
      }
      entry.calls++
      if (c.ok === false) entry.failed++
      entry.durs.push(Math.max(0, Number(c.durationMs ?? 0)))
      if ((c.timestamp ?? 0) > entry.lastCallAt) entry.lastCallAt = c.timestamp ?? 0
    }
    raw = Array.from(agg.entries()).map(([toolName, e]) => {
      const sum = e.durs.reduce((a, v) => a + v, 0)
      return {
        toolName,
        calls: e.calls,
        failed: e.failed,
        errorRatePct: e.calls > 0 ? Number(((e.failed / e.calls) * 100).toFixed(1)) : 0,
        avgMs: e.calls > 0 ? Math.round(sum / e.calls) : 0,
        p95Ms: percentile(e.durs, 0.95),
        maxMs: e.durs.length > 0 ? Math.round(Math.max(...e.durs)) : 0,
        lastCallAt: e.lastCallAt,
      }
    })
  }

  return raw
    .sort((a, b) => (sortBy === 'p95'
      ? (b.p95Ms - a.p95Ms || b.calls - a.calls)
      : (b.calls - a.calls || b.p95Ms - a.p95Ms)))
    .slice(0, 8)
}

const HOST_PROBE_KEYWORDS = ['辅助功能', '桌面会话', '锁屏', '虚拟显示器']
const MCP_PROBE_KEYWORDS = ['MCP', 'mcp', '本地连接', '桥接']

function classifySelfTest(item: SelfTestItem): 'host' | 'driver' | 'mcp' {
  if (HOST_PROBE_KEYWORDS.some(k => item.name.includes(k))) return 'host'
  if (MCP_PROBE_KEYWORDS.some(k => item.name.includes(k))) return 'mcp'
  return 'driver'
}

export function buildProbeGroups(status: GeminiStatus, mcp?: McpTelemetry): ProbeGroup[] {
  const items = Array.isArray(status.selftest) ? status.selftest : []
  const hostItems: ProbeCheckItem[] = []
  const driverItems: ProbeCheckItem[] = []
  const mcpItems: ProbeCheckItem[] = []

  for (const it of items) {
    const check: ProbeCheckItem = {
      id: `st:${it.name}`,
      name: it.name,
      ok: Boolean(it.ok),
      detail: it.detail || (it.ok ? '正常' : '异常'),
    }
    const bucket = classifySelfTest(it)
    if (bucket === 'host') hostItems.push(check)
    else if (bucket === 'mcp') mcpItems.push(check)
    else driverItems.push(check)
  }

  if (status.scheduler) {
    const sch = status.scheduler
    const active = Number(sch.activeSessions ?? 0)
    const slices = Number(sch.completedSlices ?? 0)
    const cleanup = Number(sch.pendingCleanup ?? 0)
    const quantum = Number(sch.sliceQuantumMs ?? 0)
    const parts = [
      `活跃会话 ${active}`,
      `已完成 ${slices} 片`,
      quantum > 0 ? `${quantum}ms/片` : '',
      cleanup > 0 ? `待清理 ${cleanup}` : '',
    ].filter(Boolean)
    driverItems.push({
      id: 'meta:scheduler',
      name: 'AX 时间片调度器',
      ok: true,
      detail: parts.join(' · '),
    })
  }

  const regOk = status.mcpConfig ? Boolean(status.mcpConfig.registered) : true
  if (!mcpItems.some(i => i.name.includes('注册') || i.name.includes('MCP'))) {
    mcpItems.push({
      id: 'meta:mcp-reg',
      name: 'MCP 配置注册',
      ok: regOk,
      detail: regOk
        ? (status.mcpConfig?.serverName ? `已注册 (${status.mcpConfig.serverName})` : '已注册')
        : '未注册或地址失效',
    })
  }

  const connected = Boolean(mcp?.clientConnected)
  const listening = mcp?.listening ?? Boolean(mcp)
  const toolCount = Number(mcp?.toolCount ?? 0)
  const sseCount = Number(mcp?.sseListeners ?? 0)
  const syncedAgo = fmtAgo(mcp?.lastToolsListAt ?? undefined)

  mcpItems.push({
    id: 'meta:mcp-link',
    name: 'Streamable HTTP 桥接',
    ok: listening && connected,
    warn: listening && !connected,
    detail: !mcp
      ? '等待插件上报遥测'
      : (connected
          ? `已连接 · ${toolCount} 工具 · ${sseCount} SSE`
          : `监听中，等待 Gemini 连接 · ${toolCount} 工具`),
  })

  if (mcp) {
    mcpItems.push({
      id: 'meta:mcp-tools',
      name: '工具目录同步',
      ok: toolCount > 0,
      warn: toolCount === 0,
      detail: toolCount > 0
        ? `已就绪 ${toolCount} 项${syncedAgo ? ` · ${syncedAgo}同步` : ''}`
        : '尚未拉取工具列表',
    })
  }

  const makeGroup = (
    id: ProbeGroup['id'],
    title: string,
    subtitle: string,
    list: ProbeCheckItem[],
  ): ProbeGroup => {
    const sorted = [...list.filter(x => !x.ok), ...list.filter(x => x.ok)]
    const okCount = list.filter(x => x.ok).length
    return {
      id,
      title,
      subtitle,
      items: sorted,
      okCount,
      totalCount: list.length,
    }
  }

  return [
    makeGroup('host', '宿主机环境', 'macOS 权限 · 显示 · 会话', hostItems),
    makeGroup('driver', 'Gemini 驱动层', '进程 · UI 探针 · AX 调度', driverItems),
    makeGroup('mcp', 'MCP 桥接层', '注册 · 通道 · 工具目录', mcpItems),
  ]
}

export function buildProbeSnapshot(status: GeminiStatus, mcp: McpTelemetry | undefined, ts: number): ProbeSnapshot | null {
  const items = Array.isArray(status.selftest) ? status.selftest : []
  if (items.length === 0) return null
  const regOk = status.mcpConfig ? Boolean(status.mcpConfig.registered) : true
  const failedNames = items.filter(i => !i.ok).map(i => i.name)
  if (!regOk) failedNames.push('MCP 配置注册')
  const totalCount = items.length + 1
  const okCount = totalCount - failedNames.length
  const warn = failedNames.length === 0 && Boolean(mcp && !mcp.clientConnected)
  return {
    ts,
    overallOk: failedNames.length === 0,
    warn,
    okCount,
    totalCount,
    failedNames,
  }
}
