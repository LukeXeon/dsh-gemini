import { Cpu, Monitor, Plug } from 'lucide-react'
import type { ProbeGroup, ProbeSnapshot } from '../utils/monitor'
import { formatClockTime } from '../utils/monitor'

interface ProbeMatrixProps {
  groups: ProbeGroup[]
  history: ProbeSnapshot[]
}

const MAX_HEARTBEAT_TICKS = 24

function GroupIcon({ id }: { id: ProbeGroup['id'] }) {
  if (id === 'host') return <Monitor size={13} aria-hidden="true" />
  if (id === 'driver') return <Cpu size={13} aria-hidden="true" />
  return <Plug size={13} aria-hidden="true" />
}

function ProbeCard({ group, wide = false }: { group: ProbeGroup; wide?: boolean }) {
  const allOk = group.totalCount > 0 && group.okCount === group.totalCount
  const hasWarn = allOk && group.items.some(i => i.warn)
  const badgeCls = group.totalCount === 0
    ? 'neutral'
    : (allOk ? (hasWarn ? 'warn' : 'ok') : 'err')

  return (
    <div className={`mon-probe-card${wide ? ' is-wide' : ''}`}>
      <div className="mon-probe-head">
        <div className="mon-probe-head-left">
          <span className="mon-probe-icon">
            <GroupIcon id={group.id} />
          </span>
          <div className="mon-probe-titles">
            <div className="mon-probe-title">{group.title}</div>
            <div className="mon-probe-sub">{group.subtitle}</div>
          </div>
        </div>
        <span className={`pill ${badgeCls}`}>
          {group.totalCount > 0 ? `${group.okCount}/${group.totalCount}` : '检查中'}
        </span>
      </div>

      {group.items.length === 0 ? (
        <div className="mon-probe-empty">等待巡检…</div>
      ) : (
        <div className={`mon-probe-list${wide ? ' is-grid' : ''}`}>
          {group.items.map((it) => {
            const stateCls = !it.ok ? 'is-err' : (it.warn ? 'is-warn' : 'is-ok')
            return (
              <div key={it.id} className={`mon-probe-row ${stateCls}`}>
                <span className="mon-probe-dot" />
                <div className="mon-probe-row-body">
                  <div className="mon-probe-name">{it.name}</div>
                  <div className="mon-probe-detail" data-no-drag title={it.detail}>
                    {it.detail}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function ProbeMatrix({ groups, history }: ProbeMatrixProps) {
  const paddedHistory: Array<ProbeSnapshot | null> = Array.from(
    { length: MAX_HEARTBEAT_TICKS },
    (_, idx) => {
      const offset = idx - (MAX_HEARTBEAT_TICKS - history.length)
      return offset >= 0 ? (history[offset] ?? null) : null
    },
  )

  const okSnapshots = history.filter(h => h.overallOk).length
  const uptimePct = history.length > 0
    ? `${((okSnapshots / history.length) * 100).toFixed(0)}%`
    : '—'

  const compactGroups = groups.filter(g => g.id !== 'driver')
  const driverGroup = groups.find(g => g.id === 'driver')

  return (
    <div className="mon-section">
      <div className="mon-section-head">
        <div className="mon-section-title-group">
          <span className="mon-section-title">服务探针矩阵（Probes）</span>
          <span className="mon-section-meta">
            {history.length > 0 ? `近 ${history.length} 次巡检可用率 ${uptimePct}` : '等待巡检样本'}
          </span>
        </div>

        <div className="mon-uptime-strip" title="最近 24 次后台健康巡检心跳（左旧右新）">
          {paddedHistory.map((snap, idx) => {
            if (!snap) {
              return <span key={idx} className="mon-uptime-tick is-empty" />
            }
            const cls = !snap.overallOk
              ? 'is-err'
              : (snap.warn ? 'is-warn' : 'is-ok')
            const tip = snap.overallOk
              ? `${formatClockTime(snap.ts)} · ${snap.okCount}/${snap.totalCount} 探针正常${snap.warn ? '（MCP 待连接）' : ''}`
              : `${formatClockTime(snap.ts)} · 异常：${snap.failedNames.join('、')}`
            return <span key={idx} className={`mon-uptime-tick ${cls}`} title={tip} />
          })}
        </div>
      </div>

      <div className="mon-probe-layout">
        {compactGroups.length > 0 ? (
          <div className="mon-probe-top-grid">
            {compactGroups.map(g => (
              <ProbeCard key={g.id} group={g} />
            ))}
          </div>
        ) : null}
        {driverGroup ? <ProbeCard group={driverGroup} wide /> : null}
      </div>
    </div>
  )
}
