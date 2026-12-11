import { useMemo, useState } from 'react'
import { Copy, Search, Shield, Sparkles, Square, Terminal, Trash2, X } from 'lucide-react'
import type { ChatSummary, DshSessionBinding, GeminiStatus, TelemetryPayload } from '../types'

interface SessionsViewProps {
  status: GeminiStatus
  telemetry: TelemetryPayload
  pressingCard: { key: string; buttonId: string } | null
  busyChats: Record<string, 'stopping' | 'deleting'>
  cleaningChats: boolean
  onPressCard: (chatId: string, cardKey: string, buttonId: string) => void
  onStopChat: (chatId: string, label: string) => void
  onDeleteChat: (chatId: string, label: string) => void
  onCleanupChats: () => void
  onToast: (msg: string) => void
}

type OriginFilter = 'all' | 'dsh' | 'native'

interface EnrichedChat {
  chat: ChatSummary
  isDsh: boolean
  binding?: DshSessionBinding
  displayTitle: string
  geminiTitle: string
  isRunning: boolean
  needsAttention: boolean
  cleanable: boolean
}

const BADGE_PILL: Record<string, { cls: string; text: string }> = {
  inProgress: { cls: 'info', text: '进行中' },
  needsAttention: { cls: 'warn', text: '待确认' },
  ready: { cls: 'ok', text: '已完成' },
}

const MAX_VISIBLE_PER_GROUP = 50

function formatShortSessionId(sid: string): string {
  const clean = sid.trim()
  if (clean.length <= 16) return clean
  return `${clean.slice(0, 15)}…`
}

function matchesChatFilter(item: EnrichedChat, onlyActive: boolean, normalizedQuery: string): boolean {
  if (onlyActive && !item.isRunning && !item.needsAttention) return false
  if (!normalizedQuery) return true
  const haystack = [
    item.displayTitle,
    item.geminiTitle,
    item.binding?.sessionId ?? '',
    item.binding?.model ?? '',
    item.chat.chatId,
  ].join(' ').toLowerCase()
  return haystack.includes(normalizedQuery)
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below.
  }
  return false
}

export function SessionsView({
  status,
  telemetry,
  pressingCard,
  busyChats,
  cleaningChats,
  onPressCard,
  onStopChat,
  onDeleteChat,
  onCleanupChats,
  onToast,
}: SessionsViewProps) {
  const [originFilter, setOriginFilter] = useState<OriginFilter>('all')
  const [onlyActive, setOnlyActive] = useState(false)
  const [query, setQuery] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const chats = useMemo(
    () => (Array.isArray(status.chats) ? status.chats : []),
    [status.chats],
  )
  const bindingsByChatId = useMemo(() => {
    const map = new Map<string, DshSessionBinding>()
    const list = Array.isArray(telemetry.dshSessions) ? telemetry.dshSessions : []
    for (const b of list) {
      if (b?.chatId) map.set(b.chatId, b)
    }
    return map
  }, [telemetry.dshSessions])

  const enriched = useMemo<EnrichedChat[]>(() => {
    return chats.map((c) => {
      const binding = bindingsByChatId.get(c.chatId)
      const isDsh = Boolean(c.managedByDsh || c.watched || binding)
      const geminiTitle = (c.title || '').trim() || '未命名对话'
      const boundTitle = binding?.title?.trim()
      const displayTitle = boundTitle || geminiTitle
      const isRunning = Boolean(c.watched || binding?.active || c.badge === 'inProgress')
      const needsAttention = c.badge === 'needsAttention'
      const cleanable = isDsh && !isRunning && !needsAttention
      return {
        chat: c,
        isDsh,
        binding,
        displayTitle,
        geminiTitle,
        isRunning,
        needsAttention,
        cleanable,
      }
    })
  }, [chats, bindingsByChatId])

  const titleById = useMemo(
    () => new Map(enriched.map(item => [item.chat.chatId, item.displayTitle])),
    [enriched],
  )

  const dshAll = useMemo(() => enriched.filter(x => x.isDsh), [enriched])
  const nativeAll = useMemo(() => enriched.filter(x => !x.isDsh), [enriched])

  const dshRunningCount = useMemo(() => dshAll.filter(x => x.isRunning).length, [dshAll])
  const totalRunningCount = useMemo(() => enriched.filter(x => x.isRunning).length, [enriched])
  const attnCount = useMemo(() => enriched.filter(x => x.needsAttention).length, [enriched])
  const cleanableDshCount = useMemo(() => dshAll.filter(x => x.cleanable).length, [dshAll])

  const normalizedQuery = query.trim().toLowerCase()
  const filteredDsh = useMemo(
    () => dshAll.filter(item => matchesChatFilter(item, onlyActive, normalizedQuery)),
    [dshAll, onlyActive, normalizedQuery],
  )
  const filteredNative = useMemo(
    () => nativeAll.filter(item => matchesChatFilter(item, onlyActive, normalizedQuery)),
    [nativeAll, onlyActive, normalizedQuery],
  )

  const sched = status.scheduler ?? {}
  const activeSessions = Number(sched.activeSessions || 0)
  const pendingCleanup = Number(sched.pendingCleanup || 0)
  const activeIds = Array.isArray(sched.activeChatIds) ? sched.activeChatIds : []
  const card = status.activeCard

  const handleCopySessionId = (sid: string) => {
    void copyText(sid).then((ok) => {
      onToast(ok ? `已复制会话 ID：${formatShortSessionId(sid)}` : `会话 ID：${sid}`)
    })
  }

  const renderRow = (item: EnrichedChat) => {
    const { chat: c, isDsh, binding, displayTitle, geminiTitle, isRunning } = item
    const bp = c.badge
      ? (Object.hasOwn(BADGE_PILL, c.badge)
        ? BADGE_PILL[c.badge]!
        : { cls: 'neutral', text: c.badgeText || c.badge })
      : (isRunning ? { cls: 'info', text: '进行中' } : null)
    const busyState = busyChats[c.chatId]
    const isConfirmingNative = !isDsh && confirmDeleteId === c.chatId
    const showGeminiSubTitle = Boolean(
      isDsh && binding?.title?.trim() && geminiTitle !== '未命名对话' && binding.title.trim() !== geminiTitle,
    )

    return (
      <div
        key={c.chatId}
        className={`sess-item${isDsh ? ' is-dsh' : ' is-native'}${isRunning ? ' is-active' : ''}`}
      >
        <div className="sess-item-main">
          <div className="sess-item-head">
            <span className={`sess-origin-badge ${isDsh ? 'is-dsh' : 'is-native'}`}>
              {isDsh ? <Terminal size={11} aria-hidden="true" /> : <Sparkles size={11} aria-hidden="true" />}
              {isDsh ? 'DSH' : 'Gemini 原生'}
            </span>
            <span className="sess-item-title" title={displayTitle}>
              {displayTitle}
            </span>
            {bp ? (
              <span className={`pill ${bp.cls}`}>
                {isRunning ? <span className="sess-live-dot" /> : null}
                {bp.text}
              </span>
            ) : null}
          </div>

          <div className="sess-item-meta">
            {isDsh ? (
              <>
                {binding?.sessionId ? (
                  <button
                    type="button"
                    className="sess-id-chip"
                    data-no-drag
                    title={`点击复制完整 DSH 会话 ID：${binding.sessionId}`}
                    onClick={() => handleCopySessionId(binding.sessionId)}
                  >
                    <span>{formatShortSessionId(binding.sessionId)}</span>
                    <Copy size={10} aria-hidden="true" />
                  </button>
                ) : (
                  <span className="sess-meta-note">DSH 托管对话</span>
                )}
                {binding?.model ? (
                  <span className="sess-model-chip">{binding.model}</span>
                ) : null}
                {showGeminiSubTitle ? (
                  <span className="sess-meta-note" title={geminiTitle}>
                    {`Gemini 标题：${geminiTitle}`}
                  </span>
                ) : null}
              </>
            ) : (
              <span className="sess-meta-note sess-protected-note">
                <Shield size={11} aria-hidden="true" />
                非 DSH 创建 · 批量清理时自动跳过保护
              </span>
            )}
          </div>
        </div>

        <div className="list-actions">
          {isRunning ? (
            <button
              className="btn btn-sm"
              type="button"
              disabled={Boolean(busyState)}
              onClick={() => onStopChat(c.chatId, displayTitle)}
            >
              <Square size={11} aria-hidden="true" />
              {busyState === 'stopping' ? '停止中…' : '停止'}
            </button>
          ) : null}

          {isConfirmingNative ? (
            <>
              <button
                className="btn btn-danger btn-sm"
                type="button"
                disabled={Boolean(busyState)}
                onClick={() => {
                  setConfirmDeleteId(null)
                  onDeleteChat(c.chatId, displayTitle)
                }}
              >
                确认删除
              </button>
              <button
                className="btn btn-sm"
                type="button"
                disabled={Boolean(busyState)}
                onClick={() => setConfirmDeleteId(null)}
              >
                取消
              </button>
            </>
          ) : (
            <button
              className={`btn btn-sm${isDsh ? ' btn-danger' : ''}`}
              type="button"
              disabled={Boolean(busyState)}
              title={isDsh ? '删除此 DSH 托管对话' : '删除此 Gemini 原生个人对话（需二次确认）'}
              onClick={() => {
                if (isDsh) {
                  onDeleteChat(c.chatId, displayTitle)
                } else {
                  setConfirmDeleteId(c.chatId)
                }
              }}
            >
              <Trash2 size={11} aria-hidden="true" />
              {busyState === 'deleting' ? '删除中…' : '删除'}
            </button>
          )}
        </div>
      </div>
    )
  }

  const renderGroupSection = (
    kind: 'dsh' | 'native',
    items: EnrichedChat[],
    totalInGroup: number,
  ) => {
    const visible = items.slice(0, MAX_VISIBLE_PER_GROUP)
    const isDshGroup = kind === 'dsh'
    return (
      <div className="sess-group">
        <div className="sess-group-head">
          <div className="sess-group-title-wrap">
            <span className={`sess-origin-badge ${isDshGroup ? 'is-dsh' : 'is-native'}`}>
              {isDshGroup ? <Terminal size={11} aria-hidden="true" /> : <Sparkles size={11} aria-hidden="true" />}
              {isDshGroup ? 'DSH 托管会话' : 'Gemini 原生会话'}
            </span>
            <span className="sess-group-count">
              {normalizedQuery || onlyActive ? `${items.length} / ${totalInGroup}` : `${totalInGroup} 个`}
            </span>
            <span className="sess-group-hint">
              {isDshGroup
                ? '由 DeepSeek Harness 自动创建与同步，可安全一键清理历史'
                : '你在 Gemini 客户端自行创建的个人对话，批量清理时不会删除'}
            </span>
          </div>
          {isDshGroup ? (
            <button
              className="btn btn-danger btn-sm"
              type="button"
              disabled={cleanableDshCount === 0 || pendingCleanup > 0 || cleaningChats}
              title="仅清理非运行中且非待确认的 DSH 托管历史对话，不会影响 Gemini 原生对话"
              onClick={onCleanupChats}
            >
              {pendingCleanup > 0
                ? `清理中（剩余 ${pendingCleanup}）…`
                : `清理 DSH 历史 (${cleanableDshCount})`}
            </button>
          ) : null}
        </div>

        {items.length === 0 ? (
          <div className="sess-group-empty">
            {totalInGroup === 0
              ? (isDshGroup ? '暂无 DSH 托管会话' : '暂无 Gemini 原生个人对话')
              : '没有符合当前筛选条件的会话'}
          </div>
        ) : (
          <div className="list">
            {visible.map(renderRow)}
            {items.length > MAX_VISIBLE_PER_GROUP ? (
              <div className="list-footnote">
                {`已显示最近 ${MAX_VISIBLE_PER_GROUP} 条（共 ${items.length} 条）`}
              </div>
            ) : null}
          </div>
        )}
      </div>
    )
  }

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
            <div className="banner-title">{`当前有 ${activeSessions} 个对话正在后台调度处理`}</div>
            {activeIds.length > 0 ? (
              <div className="ring-chips">
                {activeIds.map((id) => {
                  const label = titleById.get(id) || '正在处理的对话'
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

      {/* Summary KPI Strip */}
      <div className="metric-grid sess-kpi-grid">
        <div className="metric-tile">
          <div className="metric-label">DSH 托管会话</div>
          <div className="metric-val">{dshAll.length}</div>
          <div className="metric-sub">
            {dshRunningCount > 0 ? `${dshRunningCount} 个运行中` : '当前全部空闲'}
          </div>
        </div>
        <div className="metric-tile">
          <div className="metric-label">Gemini 原生会话</div>
          <div className="metric-val">{nativeAll.length}</div>
          <div className="metric-sub">一键清理时自动保护</div>
        </div>
        <div className="metric-tile">
          <div className="metric-label">运行中 / 待确认</div>
          <div className={`metric-val${attnCount > 0 ? ' tone-warn' : (totalRunningCount > 0 ? ' tone-ok' : '')}`}>
            {`${totalRunningCount} / ${attnCount}`}
          </div>
          <div className="metric-sub">
            {attnCount > 0 ? '存在待审批卡片' : (totalRunningCount > 0 ? '后台轮询正常' : '无活跃任务')}
          </div>
        </div>
        <div className="metric-tile">
          <div className="metric-label">可清理 DSH 历史</div>
          <div className="metric-val">{cleanableDshCount}</div>
          <div className="metric-sub">
            {pendingCleanup > 0 ? `正在清理（剩余 ${pendingCleanup}）…` : '仅含已完成 DSH 对话'}
          </div>
        </div>
      </div>

      {/* Main Session Manager Card */}
      <div className="card">
        <div className="sess-toolbar">
          <div className="seg-tabs" role="tablist" aria-label="会话来源筛选">
            <button
              type="button"
              role="tab"
              aria-selected={originFilter === 'all'}
              className={`seg-tab${originFilter === 'all' ? ' active' : ''}`}
              onClick={() => setOriginFilter('all')}
            >
              {`全部 (${enriched.length})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={originFilter === 'dsh'}
              className={`seg-tab${originFilter === 'dsh' ? ' active' : ''}`}
              onClick={() => setOriginFilter('dsh')}
            >
              {`DSH 会话 (${dshAll.length})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={originFilter === 'native'}
              className={`seg-tab${originFilter === 'native' ? ' active' : ''}`}
              onClick={() => setOriginFilter('native')}
            >
              {`Gemini 原生 (${nativeAll.length})`}
            </button>
          </div>

          <div className="sess-toolbar-right">
            <button
              type="button"
              className={`btn btn-sm${onlyActive ? ' btn-primary' : ''}`}
              onClick={() => setOnlyActive(v => !v)}
            >
              仅看运行中
            </button>
            <label className="mon-search-box sess-search-box">
              <Search size={12} className="mon-search-icon" aria-hidden="true" />
              <input
                type="text"
                className="mon-search-input"
                placeholder="搜索标题、会话 ID 或模型…"
                value={query}
                onChange={e => setQuery(e.target.value)}
              />
              {query ? (
                <button
                  type="button"
                  className="mon-search-clear"
                  aria-label="清空搜索"
                  onClick={() => setQuery('')}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              ) : null}
            </label>
          </div>
        </div>

        {chats.length === 0 ? (
          <div className="empty">暂无对话记录</div>
        ) : originFilter === 'all' ? (
          <div className="sess-groups-stack">
            {renderGroupSection('dsh', filteredDsh, dshAll.length)}
            {renderGroupSection('native', filteredNative, nativeAll.length)}
          </div>
        ) : originFilter === 'dsh' ? (
          renderGroupSection('dsh', filteredDsh, dshAll.length)
        ) : (
          renderGroupSection('native', filteredNative, nativeAll.length)
        )}
      </div>
    </section>
  )
}
