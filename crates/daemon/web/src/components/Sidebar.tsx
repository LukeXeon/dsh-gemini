import type { GeminiStatus, PhaseMeta, TopicId } from '../types'

interface SidebarProps {
  currentTopic: TopicId
  onSelectTopic: (topic: TopicId) => void
  status: GeminiStatus
  phaseMeta: PhaseMeta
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
  if (st.activeCard) return { text: '待确认', cls: 'warn' }
  if (activeSessions > 0) return { text: `${activeSessions} 进行中`, cls: '' }
  return { text: String(chatsCount), cls: '' }
}

function computeSettingsBadge(st: GeminiStatus): { text: string; cls: string } {
  const items = Array.isArray(st.selftest) ? st.selftest : []
  if (items.length === 0) return { text: '--', cls: '' }
  const regOk = st.mcpConfig ? Boolean(st.mcpConfig.registered) : true
  const allOk = items.every(i => i.ok) && regOk
  return { text: allOk ? '正常' : '需关注', cls: allOk ? '' : 'warn' }
}

export function Sidebar({ currentTopic, onSelectTopic, status, phaseMeta }: SidebarProps) {
  const quotaBadge = computeQuotaBadge(status)
  const sessionsBadge = computeSessionsBadge(status)
  const settingsBadge = computeSettingsBadge(status)

  const navItems: Array<{
    id: TopicId
    label: string
    badge: string
    badgeTitle?: string
    badgeCls?: string
  }> = [
    {
      id: 'quota',
      label: '额度与用量',
      badge: quotaBadge.text,
      badgeTitle: quotaBadge.title,
      badgeCls: quotaBadge.cls,
    },
    {
      id: 'sessions',
      label: '会话管理',
      badge: sessionsBadge.text,
      badgeCls: sessionsBadge.cls,
    },
    {
      id: 'settings',
      label: '设置与状态',
      badge: settingsBadge.text,
      badgeCls: settingsBadge.cls,
    },
  ]

  return (
    <aside className="sidebar" data-drag-area>
      <div className="brand">
        <div className="brand-icon">✦</div>
        <div>
          <div className="brand-title">DSH Gemini</div>
          <div className="brand-sub">Gemini 桌面助手</div>
        </div>
      </div>

      <div className="status-chip">
        <span
          className={`dot ${phaseMeta.tone || 'tone-muted'}${phaseMeta.pulse ? ' pulse' : ''}`}
        />
        <span>{phaseMeta.label}</span>
      </div>

      <div className="nav-section-label">功能</div>
      <nav className="nav">
        {navItems.map(item => (
          <button
            key={item.id}
            className={`nav-btn${currentTopic === item.id ? ' active' : ''}`}
            type="button"
            onClick={() => onSelectTopic(item.id)}
          >
            <span className="nav-label">{item.label}</span>
            <span
              className={`nav-badge${item.badgeCls ? ` ${item.badgeCls}` : ''}`}
              title={item.badgeTitle || undefined}
            >
              {item.badge}
            </span>
          </button>
        ))}
      </nav>

      <div className="sidebar-foot">
        <div>
          {status.installed ? `Gemini ${status.version || ''}`.trim() : '未安装 Gemini'}
        </div>
      </div>
    </aside>
  )
}
