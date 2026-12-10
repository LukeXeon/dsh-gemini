import type { GeminiStatus, TelemetryPayload, TopicId } from '../types'
import { TOPICS, fmtAgo } from '../utils/format'

interface TopbarProps {
  currentTopic: TopicId
  status: GeminiStatus
  telemetry: TelemetryPayload
}

export function Topbar({ currentTopic, status, telemetry }: TopbarProps) {
  const topicMeta = TOPICS[currentTopic]
  let ts: number | null | undefined = null
  if (currentTopic === 'quota') ts = status.quotaDetails?.syncedAtMs
  else if (currentTopic === 'sessions') ts = status.chatsSyncedAtMs
  else if (currentTopic === 'settings') ts = status.healthSyncedAtMs || telemetry.updatedAt

  const ago = fmtAgo(ts)
  const activeCnt = Number(status.scheduler?.activeSessions || 0)
  const syncText = activeCnt > 0
    ? `${activeCnt} 个对话进行中${ago ? ` · ${ago}更新` : ''}`
    : (ago ? `${ago}更新` : '自动同步中')

  return (
    <header className="topbar" data-drag-area>
      <div className="topbar-left">
        <div className="topbar-title">{topicMeta.title}</div>
        <div className="topbar-sub">{topicMeta.sub}</div>
      </div>
      <div className="sync-indicator">{syncText}</div>
    </header>
  )
}
