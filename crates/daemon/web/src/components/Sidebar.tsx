import { isAutomatedCard } from '../utils/format'
import {
  Eye,
  EyeOff,
  Gauge,
  MessagesSquare,
  RotateCw,
  Sparkles,
  Stethoscope,
} from 'lucide-react'
import type { GeminiStatus, McpTelemetry, PhaseMeta, TopicId } from '../types'

interface SidebarProps {
  currentTopic: TopicId
  onSelectTopic: (topic: TopicId) => void
  status: GeminiStatus
  mcp?: McpTelemetry
  phaseMeta: PhaseMeta
  busyActions: ReadonlySet<string>
  pollDisconnected: boolean
  onToggleWindow: () => void
  onRestartGemini: () => void
}

function computeQuotaBadge(st: GeminiStatus): { text: string; title: string; cls: string } {
  const qd = st.quotaDetails
  const toneCls = st.quota === 'exhausted' ? 'err' : (st.quota === 'low' ? 'warn' : '')
  if (qd && Array.isArray(qd.pools) && qd.pools.length > 0) {
    const fh = qd.pools.find(p => p.kind === 'fiveHour') ?? qd.pools[0]!
    const fhRem = Math.min(
      100,
      Math.max(0, Number(fh.percentRemaining ?? (100 - Number(fh.percentUsed || 0)))),
    )
    return { text: `剩 ${fhRem}%`, title: `5 小时额度剩余 ${fhRem}%`, cls: toneCls }
  }
  const fallback = st.quota === 'ok'
    ? '正常'
    : (st.quota === 'low' ? '偏低' : (st.quota === 'exhausted' ? '用尽' : '--'))
  return { text: fallback, title: '', cls: toneCls }
}

function computeSessionsBadge(st: GeminiStatus): { text: string; cls: string } {
  const activeSessions = Number(st.scheduler?.activeSessions || 0)
  const chatsCount = Array.isArray(st.chats) ? st.chats.length : 0
  if (st.activeCard && !isAutomatedCard(st)) return { text: '待确认', cls: 'warn' }
  if (activeSessions > 0) return { text: `${activeSessions} 进行中`, cls: '' }
  return { text: String(chatsCount), cls: '' }
}

function computeHealthBadge(
  st: GeminiStatus,
  mcp: McpTelemetry | undefined,
  pollDisconnected: boolean,
): { text: string; cls: string } {
  if (pollDisconnected || st.phase === 'offline') {
    return { text: '离线', cls: 'err' }
  }
  const items = Array.isArray(st.selftest) ? st.selftest : []
  const regOk = st.mcpConfig ? Boolean(st.mcpConfig.registered) : true
  const failedItems = items.filter(i => !i.ok)
  if (failedItems.length > 0) {
    return { text: `${failedItems.length} 异常`, cls: 'err' }
  }
  if (!regOk || (mcp !== undefined && !mcp.listening)) {
    return { text: '需关注', cls: 'warn' }
  }
  if (items.length === 0) return { text: '--', cls: '' }
  const failedCalls = Number(mcp?.failedCalls ?? 0)
  if (failedCalls > 0) return { text: `${failedCalls} 失败`, cls: 'warn' }
  return { text: '正常', cls: '' }
}

export function Sidebar({
  currentTopic,
  onSelectTopic,
  status,
  mcp,
  phaseMeta,
  busyActions,
  pollDisconnected,
  onToggleWindow,
  onRestartGemini,
}: SidebarProps) {
  const quotaBadge = computeQuotaBadge(status)
  const sessionsBadge = computeSessionsBadge(status)
  const healthBadge = computeHealthBadge(status, mcp, pollDisconnected)

  const isOffline = pollDisconnected || status.phase === 'offline'
  const canToggleWindow = !isOffline && Boolean(status.installed) && Boolean(status.running)
  const toggleBusy = busyActions.has('toggleWindow')
  const restartBusy = busyActions.has('restartGemini')

  const navItems: Array<{
    id: TopicId
    label: string
    icon: typeof Gauge
    badge: string
    badgeTitle?: string
    badgeCls?: string
  }> = [
    {
      id: 'quota',
      label: '额度与用量',
      icon: Gauge,
      badge: quotaBadge.text,
      badgeTitle: quotaBadge.title,
      badgeCls: quotaBadge.cls,
    },
    {
      id: 'sessions',
      label: '会话管理',
      icon: MessagesSquare,
      badge: sessionsBadge.text,
      badgeCls: sessionsBadge.cls,
    },
    {
      id: 'settings',
      label: '健康与诊断',
      icon: Stethoscope,
      badge: healthBadge.text,
      badgeCls: healthBadge.cls,
    },
  ]

  const footMode = isOffline
    ? '后台未连接'
    : (status.running
        ? (status.showWindow ? '桌面可见' : '后台静默')
        : '未运行')

  return (
    <aside className="sidebar" data-drag-area>
      <div className="brand">
        <div className="brand-icon">
          <Sparkles size={14} aria-hidden="true" />
        </div>
        <div className="brand-copy">
          <div className="brand-title">DeepGemini</div>
          <div className="brand-sub">编码控制台</div>
        </div>
      </div>

      <div className="status-chip" title={status.message || phaseMeta.label}>
        <span
          className={`dot ${phaseMeta.tone || 'tone-muted'}${phaseMeta.pulse ? ' pulse' : ''}`}
        />
        <span>{phaseMeta.label}</span>
      </div>

      <nav className="nav" aria-label="主导航">
        {navItems.map((item) => {
          const Icon = item.icon
          return (
            <button
              key={item.id}
              className={`nav-btn${currentTopic === item.id ? ' active' : ''}`}
              type="button"
              onClick={() => onSelectTopic(item.id)}
            >
              <span className="nav-item-main">
                <Icon size={14} className="nav-icon" aria-hidden="true" />
                <span className="nav-label">{item.label}</span>
              </span>
              <span
                className={`nav-badge${item.badgeCls ? ` ${item.badgeCls}` : ''}`}
                title={item.badgeTitle || undefined}
              >
                {item.badge}
              </span>
            </button>
          )
        })}
      </nav>

      <div className="sidebar-quick" data-no-drag>
        <div className="sidebar-quick-label">快捷操作</div>
        <div className="sidebar-quick-actions">
          <button
            type="button"
            className="quick-btn"
            disabled={!canToggleWindow || toggleBusy}
            title={
              !canToggleWindow
                ? 'Gemini 未运行或后台离线'
                : (status.showWindow ? '将 Gemini 窗口隐藏回后台' : '将 Gemini 窗口显示到桌面')
            }
            onClick={onToggleWindow}
          >
            {status.showWindow
              ? <EyeOff size={13} aria-hidden="true" />
              : <Eye size={13} aria-hidden="true" />}
            <span>{status.showWindow ? '隐藏窗口' : '显示窗口'}</span>
          </button>
          <button
            type="button"
            className="quick-btn"
            disabled={isOffline || restartBusy}
            title="重启 Gemini 客户端以恢复卡顿或断连"
            onClick={onRestartGemini}
          >
            <RotateCw size={13} className={restartBusy ? 'spin' : undefined} aria-hidden="true" />
            <span>{restartBusy ? '重启中…' : '重启'}</span>
          </button>
        </div>
      </div>

      <div className="sidebar-foot">
        <div className="sidebar-foot-row">
          <span>{status.installed ? `Gemini ${status.version || ''}`.trim() : '未安装 Gemini'}</span>
          <span className="sidebar-foot-mode">{footMode}</span>
        </div>
      </div>
    </aside>
  )
}
