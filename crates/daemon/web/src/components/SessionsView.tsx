import type { GeminiStatus } from '../types'

interface SessionsViewProps {
  status: GeminiStatus
  pressingCard: { key: string; buttonId: string } | null
  busyChats: Record<string, 'stopping' | 'deleting'>
  cleaningChats: boolean
  onPressCard: (chatId: string, cardKey: string, buttonId: string) => void
  onStopChat: (chatId: string, label: string) => void
  onDeleteChat: (chatId: string, label: string) => void
  onCleanupChats: () => void
}

const BADGE_PILL: Record<string, { cls: string; text: string }> = {
  inProgress: { cls: 'info', text: '进行中' },
  needsAttention: { cls: 'warn', text: '待确认' },
  ready: { cls: 'ok', text: '已完成' },
}

const MAX_VISIBLE_CHATS = 50

export function SessionsView({
  status,
  pressingCard,
  busyChats,
  cleaningChats,
  onPressCard,
  onStopChat,
  onDeleteChat,
  onCleanupChats,
}: SessionsViewProps) {
  const chats = Array.isArray(status.chats) ? status.chats : []
  const chatTitleById = new Map(chats.map(c => [c.chatId, c.title || '未命名对话']))
  const sched = status.scheduler ?? {}
  const activeSessions = Number(sched.activeSessions || 0)
  const pendingCleanup = Number(sched.pendingCleanup || 0)
  const card = status.activeCard

  const inProgCount = chats.filter(c => c.watched || c.badge === 'inProgress').length
  const attnCount = chats.filter(c => c.badge === 'needsAttention').length
  const cleanableCount = chats.filter(
    c => !c.watched && c.badge !== 'inProgress' && c.badge !== 'needsAttention',
  ).length

  const summaryParts = [`共 ${chats.length} 个对话`]
  if (inProgCount > 0) summaryParts.push(`${inProgCount} 个进行中`)
  if (attnCount > 0) summaryParts.push(`${attnCount} 个待处理`)
  if (pendingCleanup > 0) summaryParts.push(`正在清理（剩余 ${pendingCleanup} 个）…`)

  const activeIds = Array.isArray(sched.activeChatIds) ? sched.activeChatIds : []
  const visibleChats = chats.slice(0, MAX_VISIBLE_CHATS)

  return (
    <section className="view active">
      {card && Array.isArray(card.buttons) && card.buttons.length > 0 ? (
        <div className="banner warn">
          <div>
            <div className="banner-title">
              {`需要你的确认：${card.title}${card.chatTitle ? `（${card.chatTitle}）` : ''}`}
            </div>
            {card.toolDisplay ? <div className="banner-tool">{card.toolDisplay}</div> : null}
            <div className="banner-desc">
              {card.details || 'Gemini 正在等待确认，可直接在此处理。'}
            </div>
          </div>
          <div className="banner-actions">
            {card.buttons.map((b, idx) => {
              const isPressing = Boolean(pressingCard && pressingCard.key === card.key)
              return (
                <button
                  key={b.id}
                  className={`btn ${idx === 0 ? 'btn-primary ' : ''}btn-sm`}
                  type="button"
                  disabled={isPressing}
                  onClick={() => onPressCard(card.chatId, card.key, b.id)}
                >
                  {isPressing && pressingCard?.buttonId === b.id ? '处理中…' : b.title}
                </button>
              )
            })}
          </div>
        </div>
      ) : null}

      {activeSessions > 0 ? (
        <div className="banner info">
          <div>
            <div className="banner-title">{`当前有 ${activeSessions} 个对话正在后台处理`}</div>
            {activeIds.length > 0 ? (
              <div className="ring-chips">
                {activeIds.map((id) => {
                  const label = chatTitleById.get(id) || '正在处理的对话'
                  return (
                    <span key={id} className="ring-chip current" title={label}>
                      {label}
                    </span>
                  )
                })}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="card">
        <div className="card-head">
          <div>
            <div className="card-title">对话记录</div>
            <div className="card-sub">{summaryParts.join(' · ')}</div>
          </div>
          <button
            className="btn btn-danger btn-sm"
            type="button"
            disabled={cleanableCount === 0 || pendingCleanup > 0 || cleaningChats}
            onClick={onCleanupChats}
          >
            {pendingCleanup > 0
              ? `清理中（剩余 ${pendingCleanup}）…`
              : `清理历史记录 (${cleanableCount})`}
          </button>
        </div>

        {chats.length === 0 ? (
          <div className="empty">暂无对话记录</div>
        ) : (
          <div className="list">
            {visibleChats.map((c) => {
              const bp = c.badge
                ? (Object.hasOwn(BADGE_PILL, c.badge)
                  ? BADGE_PILL[c.badge]!
                  : { cls: 'neutral', text: c.badgeText || c.badge })
                : (c.watched ? { cls: 'info', text: '进行中' } : null)
              const canStop = Boolean(c.watched || c.badge === 'inProgress')
              const busyState = busyChats[c.chatId]
              const displayTitle = c.title || '未命名对话'
              return (
                <div key={c.chatId} className="list-item">
                  <div className="list-main">
                    <div className="list-title">
                      <span className="list-title-text" title={displayTitle}>
                        {displayTitle}
                      </span>
                      {bp ? <span className={`pill ${bp.cls}`}>{bp.text}</span> : null}
                    </div>
                  </div>
                  <div className="list-actions">
                    {canStop ? (
                      <button
                        className="btn btn-sm"
                        type="button"
                        disabled={Boolean(busyState)}
                        onClick={() => onStopChat(c.chatId, displayTitle)}
                      >
                        {busyState === 'stopping' ? '停止中…' : '停止'}
                      </button>
                    ) : null}
                    <button
                      className="btn btn-danger btn-sm"
                      type="button"
                      disabled={Boolean(busyState)}
                      onClick={() => onDeleteChat(c.chatId, displayTitle)}
                    >
                      {busyState === 'deleting' ? '删除中…' : '删除'}
                    </button>
                  </div>
                </div>
              )
            })}
            {chats.length > MAX_VISIBLE_CHATS ? (
              <div className="list-footnote">
                {`已显示最近 ${MAX_VISIBLE_CHATS} 条对话（共 ${chats.length} 条）`}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </section>
  )
}
