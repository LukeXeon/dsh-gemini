import { RefreshCw } from 'lucide-react'
import type { GeminiStatus, TelemetryPayload, TopicId } from '../types'
import { TOPICS, fmtAgo } from '../utils/format'

interface TopbarProps {
  currentTopic: TopicId
  status: GeminiStatus
  telemetry: TelemetryPayload
  pollDisconnected: boolean
  checking: boolean
  onRunSelftest: () => void
}

export function Topbar({
  currentTopic,
  status,
  telemetry,
  pollDisconnected,
  checking,
  onRunSelftest,
}: TopbarProps) {
  const topicMeta = TOPICS[currentTopic]
  let ts: number | null | undefined = null
  if (currentTopic === 'quota') ts = status.quotaDetails?.syncedAtMs || telemetry.updatedAt
  else if (currentTopic === 'sessions') ts = status.chatsSyncedAtMs || telemetry.updatedAt
  else if (currentTopic === 'settings') ts = status.healthSyncedAtMs || telemetry.updatedAt

  const ago = fmtAgo(ts)
  const activeCnt = Number(status.scheduler?.activeSessions || 0)
  const isOffline = pollDisconnected || status.phase === 'offline'

  const syncText = isOffline
    ? '后台连接中断'
    : (activeCnt > 0
        ? `${activeCnt} 个对话进行中${ago ? ` · ${ago}更新` : ''}`
        : (ago ? `${ago}更新` : '自动同步中'))

  return (
    <header className="topbar" data-drag-area>
      <div className="topbar-left">
        <div className="topbar-title">{topicMeta.title}</div>
        <div className="topbar-sub">{topicMeta.sub}</div>
      </div>
      <div className="topbar-right" data-no-drag>
        <span className={`sync-indicator${isOffline ? ' is-err' : ''}`}>{syncText}</span>
        <button
          type="button"
          className="btn btn-sm topbar-check-btn"
          disabled={checking}
          title="立即执行一次状态刷新与链路自检"
          onClick={onRunSelftest}
        >
          <RefreshCw size={12} className={checking ? 'spin' : undefined} aria-hidden="true" />
          <span>{checking ? '检查中…' : '重新检查'}</span>
        </button>
      </div>
    </header>
  )
}
