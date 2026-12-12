import { useCallback, useEffect, useRef, useState } from 'react'
import { BannerSlot } from './components/BannerSlot'
import { QuotaCard } from './components/QuotaCard'
import { SessionsView } from './components/SessionsView'
import { SettingsView } from './components/SettingsView'
import { Sidebar } from './components/Sidebar'
import { TokenActivityCard } from './components/TokenActivityCard'
import { Topbar } from './components/Topbar'
import { invokeCommand, isTauriRuntime, startWindowDragIfEligible } from './tauri'
import type { DashboardPayload, GeminiStatus, SelfTestItem, TelemetryPayload, TopicId } from './types'
import { resolvePhaseMeta } from './utils/format'
import { buildProbeSnapshot, type ProbeSnapshot } from './utils/monitor'

const POLL_INTERVAL_MS = 1500
const MAX_PROBE_HISTORY = 24
const POLL_DISCONNECT_THRESHOLD = 2

function parseTopicParam(raw: string | null): TopicId | null {
  if (raw === 'quota' || raw === 'sessions' || raw === 'settings') return raw
  return null
}

function readInitialTopic(): TopicId {
  if (typeof window === 'undefined') return 'quota'
  try {
    const params = new URLSearchParams(window.location.search)
    return parseTopicParam(params.get('topic')) ?? 'quota'
  } catch {
    return 'quota'
  }
}

export function App() {
  const [currentTopic, setCurrentTopic] = useState<TopicId>(readInitialTopic)
  const [status, setStatus] = useState<GeminiStatus>({})
  const [telemetry, setTelemetry] = useState<TelemetryPayload>({})
  const [probeHistory, setProbeHistory] = useState<ProbeSnapshot[]>([])
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const [pollDisconnected, setPollDisconnected] = useState<boolean>(false)
  const [toastMsg, setToastMsg] = useState<string>('')
  const [toastVisible, setToastVisible] = useState<boolean>(false)

  const [busyActions, setBusyActions] = useState<ReadonlySet<string>>(() => new Set())
  const [pressingCard, setPressingCard] = useState<{ key: string; buttonId: string } | null>(null)
  const [busyChats, setBusyChats] = useState<Record<string, 'stopping' | 'deleting'>>({})

  const pollSeqRef = useRef(0)
  const pollInFlightRef = useRef(false)
  const pollFailCountRef = useRef(0)
  const busyActionsRef = useRef<Set<string>>(new Set())
  const toastTimerRef = useRef<number | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg)
    setToastVisible(true)
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastVisible(false)
    }, 2600)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current)
      }
    }
  }, [])

  const poll = useCallback(async (force = false) => {
    if (!force && pollInFlightRef.current) return
    const seq = ++pollSeqRef.current
    pollInFlightRef.current = true
    try {
      const data = await invokeCommand<DashboardPayload>('get_dashboard')
      if (seq === pollSeqRef.current && data) {
        pollFailCountRef.current = 0
        setPollDisconnected(false)
        const nextStatus = data.status ?? {}
        const nextTelemetry = data.telemetry ?? {}
        const ts = Date.now()
        setStatus(nextStatus)
        setTelemetry(nextTelemetry)
        setNowMs(ts)
        const snap = buildProbeSnapshot(nextStatus, nextTelemetry.mcp, ts)
        if (snap) {
          setProbeHistory((prev) => {
            const next = [...prev, snap]
            return next.length > MAX_PROBE_HISTORY ? next.slice(next.length - MAX_PROBE_HISTORY) : next
          })
        }
      }
    } catch (err) {
      console.error('[dsh-gemini] get_dashboard failed:', err)
      if (seq === pollSeqRef.current) {
        pollFailCountRef.current += 1
        if (pollFailCountRef.current >= POLL_DISCONNECT_THRESHOLD) {
          setPollDisconnected(true)
        }
      }
    } finally {
      if (seq === pollSeqRef.current) {
        pollInFlightRef.current = false
      }
    }
  }, [])

  useEffect(() => {
    const initTimer = window.setTimeout(() => {
      void poll()
    }, 0)
    const timer = window.setInterval(() => {
      void poll()
    }, POLL_INTERVAL_MS)
    return () => {
      pollSeqRef.current += 1
      pollInFlightRef.current = false
      window.clearTimeout(initTimer)
      window.clearInterval(timer)
    }
  }, [poll])

  const handleSelectTopic = useCallback((topic: TopicId) => {
    setCurrentTopic((prev) => {
      if (prev !== topic && contentRef.current) {
        contentRef.current.scrollTop = 0
      }
      return topic
    })
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
    const root = document.documentElement
    const params = new URLSearchParams(window.location.search)
    const embedded = params.get('embed') === '1' || !isTauriRuntime()
    if (embedded) {
      root.dataset.embed = 'true'
    }
    const initialTheme = params.get('theme')
    if (initialTheme === 'dark' || initialTheme === 'light') {
      root.dataset.theme = initialTheme
    }

    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return
      const data = ev.data as { type?: string; theme?: string; topic?: string } | null
      if (!data || typeof data !== 'object') return
      if (data.type === 'dsh-gemini:theme' && (data.theme === 'dark' || data.theme === 'light')) {
        root.dataset.theme = data.theme
      } else if (data.type === 'dsh-gemini:topic') {
        const nextTopic = parseTopicParam(data.topic ?? null)
        if (nextTopic) handleSelectTopic(nextTopic)
      }
    }

    const onKeyDown = (ev: KeyboardEvent) => {
      if (!embedded || ev.key !== 'Escape' || ev.defaultPrevented) return
      window.parent?.postMessage({ type: 'dsh-gemini:close' }, window.location.origin)
    }

    window.addEventListener('message', onMessage)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [handleSelectTopic])

  const runAction = useCallback(
    async <T,>(
      actionKey: string | null,
      fn: () => Promise<T>,
      okMsg?: string | ((res: T) => string),
    ): Promise<T | undefined> => {
      if (actionKey) {
        if (busyActionsRef.current.has(actionKey)) return undefined
        busyActionsRef.current.add(actionKey)
        setBusyActions(new Set(busyActionsRef.current))
      }
      try {
        const res = await fn()
        if (okMsg) {
          showToast(typeof okMsg === 'function' ? okMsg(res) : okMsg)
        }
        await poll(true)
        return res
      } catch (err) {
        showToast(`操作失败：${String(err)}`)
        return undefined
      } finally {
        if (actionKey) {
          busyActionsRef.current.delete(actionKey)
          setBusyActions(new Set(busyActionsRef.current))
        }
      }
    },
    [poll, showToast],
  )

  const handleOpenAccessibility = useCallback(() => {
    void runAction('openAx', () => invokeCommand('open_accessibility'), '已打开辅助功能设置')
  }, [runAction])

  const handleShowLoginWindow = useCallback(() => {
    void runAction('showLogin', () => invokeCommand('set_window', { show: true }), '已显示 Gemini 窗口')
  }, [runAction])

  const handleFinishLogin = useCallback(() => {
    void runAction(
      'finishLogin',
      async () => {
        await invokeCommand('set_window', { show: false })
        await invokeCommand('restart_gemini')
      },
      '已隐藏到后台并重新连接 Gemini…',
    )
  }, [runAction])

  const handleRepairMcp = useCallback(() => {
    void runAction('repairMcp', () => invokeCommand('repair_mcp_config'), '已安排后台核验本地工具连接')
  }, [runAction])

  const handleToggleWindow = useCallback(() => {
    const next = !status.showWindow
    void runAction(
      'toggleWindow',
      () => invokeCommand('set_window', { show: next }),
      next ? '已显示 Gemini 窗口' : '已将 Gemini 隐藏回后台',
    )
  }, [runAction, status.showWindow])

  const handleRestartGemini = useCallback(() => {
    void runAction('restartGemini', () => invokeCommand('restart_gemini'), '正在重启 Gemini…')
  }, [runAction])

  const handleRunSelftest = useCallback(() => {
    if (pollDisconnected || status.phase === 'offline') {
      void runAction('selftest', () => poll(true), '已尝试重新连接')
      return
    }
    void runAction<SelfTestItem[]>(
      'selftest',
      () => invokeCommand<SelfTestItem[]>('run_selftest'),
      (items) => {
        const list = Array.isArray(items) ? items : []
        const failed = list.filter(i => !i.ok).length
        return failed > 0 ? `自检完成：发现 ${failed} 项异常` : '自检完成：所有链路正常'
      },
    )
  }, [poll, pollDisconnected, runAction, status.phase])

  const handleEnsureDaemon = useCallback(() => {
    void runAction('ensureDaemon', () => invokeCommand('ensure_daemon'), '后台服务已启动')
  }, [runAction])

  const handleRetryPoll = useCallback(() => {
    void runAction('retryPoll', () => poll(true), '已刷新连接状态')
  }, [poll, runAction])

  const handleResetTokens = useCallback(async () => {
    await runAction('resetTokens', () => invokeCommand('reset_token_usage'), '已清空用量统计')
  }, [runAction])

  const handlePressCard = useCallback(
    async (chatId: string, cardKey: string, buttonId: string) => {
      if (!chatId || !buttonId) return
      const guardKey = `card:${cardKey || '__pressing__'}`
      if (busyActionsRef.current.has(guardKey)) return
      busyActionsRef.current.add(guardKey)
      setPressingCard({ key: cardKey || '__pressing__', buttonId })
      try {
        await runAction(
          null,
          () => invokeCommand('press_card', { chatId, cardKey, buttonId }),
          '已确认操作',
        )
      } finally {
        busyActionsRef.current.delete(guardKey)
        setPressingCard(null)
      }
    },
    [runAction],
  )

  const handleStopChat = useCallback(
    async (chatId: string, label: string) => {
      if (!chatId) return
      const guardKey = `chat:${chatId}`
      if (busyActionsRef.current.has(guardKey)) return
      busyActionsRef.current.add(guardKey)
      setBusyChats(prev => ({ ...prev, [chatId]: 'stopping' }))
      try {
        await runAction(null, () => invokeCommand('stop_chat', { chatId }), `已停止「${label}」`)
      } finally {
        busyActionsRef.current.delete(guardKey)
        setBusyChats((prev) => {
          const next = { ...prev }
          delete next[chatId]
          return next
        })
      }
    },
    [runAction],
  )

  const handleDeleteChat = useCallback(
    async (chatId: string, label: string) => {
      if (!chatId) return
      const guardKey = `chat:${chatId}`
      if (busyActionsRef.current.has(guardKey)) return
      busyActionsRef.current.add(guardKey)
      setBusyChats(prev => ({ ...prev, [chatId]: 'deleting' }))
      try {
        await runAction(null, () => invokeCommand('delete_chat', { chatId }), `已删除「${label}」`)
      } finally {
        busyActionsRef.current.delete(guardKey)
        setBusyChats((prev) => {
          const next = { ...prev }
          delete next[chatId]
          return next
        })
      }
    },
    [runAction],
  )

  const handleCleanupChats = useCallback(() => {
    void runAction<number>(
      'cleanupChats',
      () => invokeCommand<number>('cleanup_chats'),
      cnt => (cnt > 0 ? `已清理 ${cnt} 条 DSH 历史记录` : '没有需要清理的 DSH 历史记录'),
    )
  }, [runAction])

  const phaseMeta = resolvePhaseMeta(status, pollDisconnected)

  return (
    <div className="app" onMouseDown={startWindowDragIfEligible}>
      <Sidebar
        currentTopic={currentTopic}
        onSelectTopic={handleSelectTopic}
        status={status}
        mcp={telemetry.mcp}
        phaseMeta={phaseMeta}
        busyActions={busyActions}
        pollDisconnected={pollDisconnected}
        onToggleWindow={handleToggleWindow}
        onRestartGemini={handleRestartGemini}
      />

      <div className="main">
        <Topbar
          currentTopic={currentTopic}
          status={status}
          telemetry={telemetry}
          pollDisconnected={pollDisconnected}
          checking={busyActions.has('selftest') || busyActions.has('retryPoll')}
          onRunSelftest={handleRunSelftest}
        />

        <div ref={contentRef} className="content">
          <BannerSlot
            status={status}
            mcp={telemetry.mcp}
            pollDisconnected={pollDisconnected}
            busyActions={busyActions}
            pressingCard={pressingCard}
            onPressCard={(cid, key, bid) => void handlePressCard(cid, key, bid)}
            onOpenAccessibility={handleOpenAccessibility}
            onShowLoginWindow={handleShowLoginWindow}
            onFinishLogin={handleFinishLogin}
            onRepairMcp={handleRepairMcp}
            onRestartGemini={handleRestartGemini}
            onEnsureDaemon={handleEnsureDaemon}
            onRetryPoll={handleRetryPoll}
          />

          {currentTopic === 'quota' ? (
            <section className="view active">
              <QuotaCard status={status} />
              <TokenActivityCard
                tokenUsage={telemetry.tokenUsage}
                resetting={busyActions.has('resetTokens')}
                onResetTokens={handleResetTokens}
                nowMs={nowMs}
              />
            </section>
          ) : null}

          {currentTopic === 'sessions' ? (
            <SessionsView
              status={status}
              telemetry={telemetry}
              busyChats={busyChats}
              cleaningChats={busyActions.has('cleanupChats')}
              onStopChat={(cid, label) => void handleStopChat(cid, label)}
              onDeleteChat={(cid, label) => void handleDeleteChat(cid, label)}
              onCleanupChats={handleCleanupChats}
              onToast={showToast}
            />
          ) : null}

          {currentTopic === 'settings' ? (
            <SettingsView
              status={status}
              telemetry={telemetry}
              phaseMeta={phaseMeta}
              nowMs={nowMs}
              probeHistory={probeHistory}
              busyActions={busyActions}
              pollDisconnected={pollDisconnected}
              onToggleWindow={handleToggleWindow}
              onRestartGemini={handleRestartGemini}
              onRunSelftest={handleRunSelftest}
              onOpenAccessibility={handleOpenAccessibility}
              onRepairMcp={handleRepairMcp}
              onToast={showToast}
            />
          ) : null}
        </div>
      </div>

      <div className={`toast${toastVisible ? ' show' : ''}`}>{toastMsg}</div>
    </div>
  )
}
