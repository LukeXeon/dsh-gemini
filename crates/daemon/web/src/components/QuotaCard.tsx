import type { GeminiStatus, QuotaPool } from '../types'
import { QUOTA_MAP, barClass, fmtAgo, fmtPoolTitle, fmtResetText } from '../utils/format'

interface QuotaCardProps {
  status: GeminiStatus
}

export function QuotaCard({ status }: QuotaCardProps) {
  const qMeta = (status.quota && Object.hasOwn(QUOTA_MAP, status.quota))
    ? QUOTA_MAP[status.quota]!
    : { label: '额度正常', cls: 'ok' }

  const qd = status.quotaDetails
  const pools = Array.isArray(qd?.pools) ? qd.pools : []

  let syncDesc = '空闲时自动更新'
  if (pools.length > 0) {
    const ago = fmtAgo(qd?.syncedAtMs)
    const parts: string[] = []
    if (ago) parts.push(`更新于 ${ago}`)
    if (qd?.sourceUpdatedText) parts.push(qd.sourceUpdatedText)
    if (parts.length > 0) syncDesc = parts.join(' · ')
  } else if (qd?.error) {
    const ago = fmtAgo(qd.syncedAtMs)
    syncDesc = `${ago ? `${ago}暂未获取到额度` : '暂未获取到额度'}，稍后会自动重试`
  }

  const ordered: Array<{ key: string; labelFallback: string; pool: QuotaPool }> = []
  if (pools.length > 0) {
    const fiveHour = pools.find(p => p.kind === 'fiveHour')
    const weekly = pools.find(p => p.kind === 'weekly')
    if (fiveHour) ordered.push({ key: 'fiveHour', labelFallback: '5 小时额度', pool: fiveHour })
    if (weekly) ordered.push({ key: 'weekly', labelFallback: '每周额度', pool: weekly })
    pools.forEach((p, idx) => {
      if (p !== fiveHour && p !== weekly) {
        ordered.push({ key: `other-${idx}`, labelFallback: p.title || '附加额度', pool: p })
      }
    })
  }

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <div className="card-title">Gemini 使用额度</div>
          <div className="card-sub">{syncDesc}</div>
        </div>
        <div className="card-head-badges">
          {status.accountTier ? <span className="pill info">{status.accountTier}</span> : null}
          <span className={`pill ${qMeta.cls}`}>{qMeta.label}</span>
        </div>
      </div>

      {ordered.length > 0 ? (
        <div className="quota-grid">
          {ordered.map(({ key, labelFallback, pool }) => {
            const used = Math.min(100, Math.max(0, Number(pool.percentUsed || 0)))
            const rem = Math.min(100, Math.max(0, Number(pool.percentRemaining ?? (100 - used))))
            const barWidth = rem > 0 ? Math.min(100, Math.max(2.6, rem)) : 0
            const cls = barClass(rem)
            return (
              <div key={key} className="quota-box">
                <div className="quota-top">
                  <span className="quota-name">{fmtPoolTitle(pool, labelFallback)}</span>
                  <span className="quota-pct">
                    <span className="quota-pct-unit">剩余</span>
                    <span>{` ${rem}%`}</span>
                  </span>
                </div>
                <div className="progress-track">
                  <svg
                    className="progress-svg"
                    width="100%"
                    height="6"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={rem}
                  >
                    <rect
                      className={`progress-bar ${cls}`}
                      x="0"
                      y="0"
                      width={barWidth === 0 ? '0' : `${barWidth}%`}
                      height="6"
                      rx="3"
                      ry="3"
                    />
                  </svg>
                </div>
                <div className="quota-foot">
                  <span className="quota-rem">
                    已用 <b>{`${used}%`}</b>
                  </span>
                  <span>{fmtResetText(pool.resetText)}</span>
                </div>
              </div>
            )
          })}
        </div>
      ) : qd?.error ? (
        <div className="empty">暂时无法获取剩余额度，空闲时会自动重试。</div>
      ) : (
        <div className="empty">空闲时会自动同步 5 小时额度与每周额度…</div>
      )}

      {qd && qd.creditsRemaining != null && qd.creditsRemaining > 0 ? (
        <div className="credits-strip">
          <span className="credits-label">附加 AI 点数</span>
          <span className="credits-val">{qd.creditsText || `剩余 ${qd.creditsRemaining}`}</span>
        </div>
      ) : null}
    </div>
  )
}
