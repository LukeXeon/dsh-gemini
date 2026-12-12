import { useCallback, useEffect, useMemo, useState } from 'react'
import { Copy, Search, Sparkles, Square, Terminal, Trash2, X } from 'lucide-react'
import type { ChatSummary, DshSessionBinding, GeminiStatus, TelemetryPayload } from '../types'

interface SessionsViewProps {
  status: GeminiStatus
  telemetry: TelemetryPayload
  busyChats: Record<string, 'stopping' | 'deleting'>
  cleaningChats: boolean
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

function sortByPriority(list: EnrichedChat[]): EnrichedChat[] {
  return [...list].sort((a, b) => {
    const score = (x: EnrichedChat) => (x.needsAttention ? 2 : (x.isRunning ? 1 : 0))
    return score(b) - score(a)
  })
}

export function SessionsView({
  status,
  telemetry,
  busyChats,
  cleaningChats,
  onStopChat,
  onDeleteChat,
  onCleanupChats,
  onToast,
}: SessionsViewProps) {
  const [originFilter, setOriginFilter] = useState<OriginFilter>('all')
  const [onlyActive, setOnlyActive] = useState(false)
  const [query, setQuery] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [confirmingCleanup, setConfirmingCleanup] = useState(false)

  useEffect(() => {
    if (!confirmingCleanup) return undefined
    const timer = window.setTimeout(() => setConfirmingCleanup(false), 3200)
    return () => window.clearTimeout(timer)
  }, [confirmingCleanup])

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
      const geminiTitle = /<dsh-turn\b/.test(c.title || '') ? '正在生成标题' : (c.title || '').trim() || '未命名对话'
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

  const dshAll = useMemo(() => sortByPriority(enriched.filter(x => x.isDsh)), [enriched])
  const nativeAll = useMemo(() => sortByPriority(enriched.filter(x => !x.isDsh)), [enriched])
  const cleanableDshCount = useMemo(() => dshAll.filter(x => x.cleanable).length, [dshAll])
  const activeCount = useMemo(() => enriched.filter(x => x.isRunning || x.needsAttention).length, [enriched])

  const normalizedQuery = query.trim().toLowerCase()
  const matchesFilter = useCallback((item: EnrichedChat): boolean => {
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
  }, [onlyActive, normalizedQuery])

  const filteredDsh = useMemo(() => dshAll.filter(matchesFilter), [dshAll, matchesFilter])
  const filteredNative = useMemo(() => nativeAll.filter(matchesFilter), [nativeAll, matchesFilter])

  const pendingCleanup = Number(status.scheduler?.pendingCleanup || 0)

  const handleCopySessionId = (sid: string) => {
    void copyText(sid).then((ok) => {
      onToast(ok ? `已复制会话 ID：${formatShortSessionId(sid)}` : `会话 ID：${sid}`)
    })
  }

  const handleCleanupClick = () => {
    if (!confirmingCleanup) {
      setConfirmingCleanup(true)
      return
    }
    setConfirmingCleanup(false)
    onCleanupChats()
  }

  const renderRow = (item: EnrichedChat) => {
    const { chat: c, isDsh, binding, displayTitle, geminiTitle, isRunning } = item
    const bp = c.watched && c.badge === 'needsAttention' ? { cls: 'info', text: '处理工具请求' } : c.badge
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
              {isDsh ? 'DSH' : '原生'}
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

          {isDsh ? (
            <div className="sess-item-meta">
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
            </div>
          ) : null}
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
              title={isDsh ? '删除此 DSH 托管对话' : '删除此 Gemini 原生对话（需二次确认）'}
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
                ? '由 DSH 自动创建与同步，可安全一键清理已完成历史'
                : '在 Gemini 客户端创建的个人对话，批量清理时自动跳过'}
            </span>
          </div>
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
              {activeCount > 0 ? `仅看活跃 (${activeCount})` : '仅看活跃'}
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
            <button
              className={`btn btn-sm${confirmingCleanup ? ' btn-danger' : ''}`}
              type="button"
              disabled={cleanableDshCount === 0 || pendingCleanup > 0 || cleaningChats}
              title="仅清理非运行中且非待确认的 DSH 托管历史对话，不会影响 Gemini 原生对话"
              onClick={handleCleanupClick}
            >
              <Trash2 size={11} aria-hidden="true" />
              {pendingCleanup > 0
                ? `清理中 (${pendingCleanup})…`
                : (confirmingCleanup ? `确认清理 ${cleanableDshCount} 条` : `清理历史 (${cleanableDshCount})`)}
            </button>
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
