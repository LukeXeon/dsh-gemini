import type {
  GeminiStatus,
  McpTelemetry,
  SelfTestItem,
} from '../types'
import { fmtAgo } from './format'

export const SLOW_CALL_THRESHOLD_MS = 2000

export type ProbeActionKind = 'openAx' | 'repairMcp' | 'restartGemini'

export interface ProbeCheckItem {
  id: string
  name: string
  ok: boolean
  warn?: boolean
  detail: string
  action?: ProbeActionKind
  actionLabel?: string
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

const HOST_PROBE_KEYWORDS = ['辅助功能', '桌面会话', '锁屏', '虚拟显示器']
const MCP_PROBE_KEYWORDS = ['MCP', 'mcp', '本地连接', '桥接', '工具']

function classifySelfTest(item: SelfTestItem): 'host' | 'driver' | 'mcp' {
  if (HOST_PROBE_KEYWORDS.some(k => item.name.includes(k))) return 'host'
  if (MCP_PROBE_KEYWORDS.some(k => item.name.includes(k))) return 'mcp'
  return 'driver'
}

function inferProbeAction(item: SelfTestItem): { action?: ProbeActionKind; actionLabel?: string } {
  if (item.ok) return {}
  if (item.name.includes('辅助功能')) {
    return { action: 'openAx', actionLabel: '前往授权' }
  }
  if (item.name.includes('MCP') || item.name.includes('本地连接') || item.name.includes('注册')) {
    return { action: 'repairMcp', actionLabel: '一键修复' }
  }
  if (
    item.name.includes('运行')
    || item.name.includes('输入框')
    || item.name.includes('模型选择器')
    || item.name.includes('发送/停止')
  ) {
    return { action: 'restartGemini', actionLabel: '重启 Gemini' }
  }
  return {}
}

export function buildProbeGroups(status: GeminiStatus, mcp?: McpTelemetry): ProbeGroup[] {
  const items = Array.isArray(status.selftest) ? status.selftest : []
  const hostItems: ProbeCheckItem[] = []
  const driverItems: ProbeCheckItem[] = []
  const mcpItems: ProbeCheckItem[] = []

  for (const it of items) {
    const recovery = inferProbeAction(it)
    const check: ProbeCheckItem = {
      id: `st:${it.name}`,
      name: it.name,
      ok: Boolean(it.ok),
      detail: it.detail || (it.ok ? '正常' : '异常'),
      ...recovery,
    }
    const bucket = classifySelfTest(it)
    if (bucket === 'host') hostItems.push(check)
    else if (bucket === 'mcp') mcpItems.push(check)
    else driverItems.push(check)
  }

  if (status.scheduler) {
    const active = Number(status.scheduler.activeSessions ?? 0)
    const cleanup = Number(status.scheduler.pendingCleanup ?? 0)
    const parts = [
      active > 0 ? `${active} 个对话进行中` : '当前空闲',
      cleanup > 0 ? `待清理 ${cleanup} 条历史` : '',
    ].filter(Boolean)
    driverItems.push({
      id: 'meta:scheduler',
      name: '对话调度状态',
      ok: true,
      detail: parts.join(' · '),
    })
  }

  const regOk = status.mcpConfig ? Boolean(status.mcpConfig.registered) : true
  if (!mcpItems.some(i => i.name.includes('注册') || i.name.includes('MCP'))) {
    mcpItems.push({
      id: 'meta:mcp-reg',
      name: '本地工具配置注册',
      ok: regOk,
      detail: regOk
        ? (status.mcpConfig?.serverName ? `已注册 (${status.mcpConfig.serverName})` : '已注册')
        : status.mcpConfig?.error || '等待关联应用就绪',
      ...(regOk ? {} : { action: 'repairMcp' as const, actionLabel: '一键修复' }),
    })
  }

  const connected = Boolean(mcp?.clientConnected)
  const listening = mcp?.listening ?? Boolean(mcp)
  const toolCount = Number(mcp?.toolCount ?? 0)
  const syncedAgo = fmtAgo(mcp?.lastToolsListAt ?? undefined)
  const bridgeDown = mcp !== undefined && !listening

  mcpItems.push({
    id: 'meta:mcp-link',
    name: '本地工具通道 (MCP)',
    ok: !bridgeDown,
    warn: false,
    detail: !mcp
      ? '等待插件上报状态'
      : (bridgeDown
          ? '本地工具服务未在监听'
          : (connected
              ? `已连接 · ${toolCount} 个工具就绪`
              : `监听就绪（待首次对话连接） · ${toolCount} 个工具`)),
  })

  if (mcp) {
    mcpItems.push({
      id: 'meta:mcp-tools',
      name: '工具目录同步',
      ok: toolCount > 0 || !connected,
      warn: connected && toolCount === 0,
      detail: toolCount > 0
        ? `已就绪 ${toolCount} 项${syncedAgo ? ` · ${syncedAgo}同步` : ''}`
        : (connected ? '尚未拉取工具列表' : '待首次对话按需同步'),
    })
  }

  const makeGroup = (
    id: ProbeGroup['id'],
    title: string,
    subtitle: string,
    list: ProbeCheckItem[],
  ): ProbeGroup => {
    const sorted = [...list.filter(x => !x.ok), ...list.filter(x => x.ok && x.warn), ...list.filter(x => x.ok && !x.warn)]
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
    makeGroup('host', 'macOS 宿主环境', '权限 · 锁屏 · 虚拟显示器', hostItems),
    makeGroup('driver', 'Gemini 客户端', '进程 · 窗口 · 输入控件', driverItems),
    makeGroup('mcp', '本地工具通道', '配置注册 · 连接 · 工具目录', mcpItems),
  ]
}

export function buildProbeSnapshot(
  status: GeminiStatus,
  mcp: McpTelemetry | undefined,
  ts: number,
): ProbeSnapshot | null {
  const items = Array.isArray(status.selftest) ? status.selftest : []
  if (items.length === 0) return null
  const regOk = status.mcpConfig ? Boolean(status.mcpConfig.registered) : true
  const failedNames = items.filter(i => !i.ok).map(i => i.name)
  if (!regOk) failedNames.push('本地工具配置注册')
  if (mcp !== undefined && !mcp.listening) failedNames.push('本地工具通道 (MCP)')
  const totalCount = items.length + 1 + (mcp !== undefined ? 1 : 0)
  const okCount = Math.max(0, totalCount - failedNames.length)
  const warn = false
  return {
    ts,
    overallOk: failedNames.length === 0,
    warn,
    okCount,
    totalCount,
    failedNames,
  }
}
