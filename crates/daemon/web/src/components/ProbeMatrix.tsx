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

      <div className="mon-probe-grid">
        {groups.map((g) => {
          const allOk = g.totalCount > 0 && g.okCount === g.totalCount
          const hasWarn = allOk && g.items.some(i => i.warn)
          const badgeCls = g.totalCount === 0
            ? 'neutral'
            : (allOk ? (hasWarn ? 'warn' : 'ok') : 'err')
          return (
            <div key={g.id} className="mon-probe-card">
              <div className="mon-probe-head">
                <div className="mon-probe-head-left">
                  <span className="mon-probe-icon">
                    <GroupIcon id={g.id} />
                  </span>
                  <div className="mon-probe-titles">
                    <div className="mon-probe-title">{g.title}</div>
                    <div className="mon-probe-sub">{g.subtitle}</div>
                  </div>
                </div>
                <span className={`pill ${badgeCls}`}>
                  {g.totalCount > 0 ? `${g.okCount}/${g.totalCount}` : '检查中'}
                </span>
              </div>

              {g.items.length === 0 ? (
                <div className="mon-probe-empty">等待巡检…</div>
              ) : (
                <div className="mon-probe-list">
                  {g.items.map((it) => {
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
        })}
      </div>
    </div>
  )
}
