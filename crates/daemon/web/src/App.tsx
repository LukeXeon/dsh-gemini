import { useCallback, useEffect, useRef, useState } from 'react'
import { BannerSlot } from './components/BannerSlot'
import { QuotaCard } from './components/QuotaCard'
import { SessionsView } from './components/SessionsView'
import { SettingsView } from './components/SettingsView'
import { Sidebar } from './components/Sidebar'
import { TokenActivityCard } from './components/TokenActivityCard'
import { Topbar } from './components/Topbar'
import { invokeCommand, startWindowDragIfEligible } from './tauri'
import type { DashboardPayload, GeminiStatus, TelemetryPayload, TopicId } from './types'
import { resolvePhaseMeta } from './utils/format'

const POLL_INTERVAL_MS = 1500

export function App() {
  const [currentTopic, setCurrentTopic] = useState<TopicId>('quota')
  const [status, setStatus] = useState<GeminiStatus>({})
  const [telemetry, setTelemetry] = useState<TelemetryPayload>({})
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const [toastMsg, setToastMsg] = useState<string>('')
  const [toastVisible, setToastVisible] = useState<boolean>(false)

  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [pressingCard, setPressingCard] = useState<{ key: string; buttonId: string } | null>(null)
  const [busyChats, setBusyChats] = useState<Record<string, 'stopping' | 'deleting'>>({})

  const pollSeqRef = useRef(0)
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

  const poll = useCallback(async () => {
    const seq = ++pollSeqRef.current
    try {
      const data = await invokeCommand<DashboardPayload>('get_dashboard')
      if (seq === pollSeqRef.current && data) {
        setStatus(data.status ?? {})
        setTelemetry(data.telemetry ?? {})
        setNowMs(Date.now())
      }
    } catch (err) {
      console.error('[dsh-gemini] get_dashboard failed:', err)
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

  const runAction = useCallback(
    async <T,>(
      actionKey: string | null,
      fn: () => Promise<T>,
      okMsg?: string | ((res: T) => string),
    ): Promise<T | undefined> => {
      if (actionKey) {
        if (busyAction === actionKey) return undefined
        setBusyAction(actionKey)
      }
      try {
        const res = await fn()
        if (okMsg) {
          showToast(typeof okMsg === 'function' ? okMsg(res) : okMsg)
        }
        await poll()
        return res
      } catch (err) {
        showToast(`操作失败：${String(err)}`)
        return undefined
      } finally {
        if (actionKey) {
          setBusyAction(prev => (prev === actionKey ? null : prev))
        }
      }
    },
    [busyAction, poll, showToast],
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
    void runAction('repairMcp', () => invokeCommand('repair_mcp_config'), '已修复本地连接配置')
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

  const handleResetTokens = useCallback(async () => {
    await runAction('resetTokens', () => invokeCommand('reset_token_usage'), '已清空用量统计')
  }, [runAction])

  const handlePressCard = useCallback(
    async (chatId: string, cardKey: string, buttonId: string) => {
      if (!chatId || !buttonId || (pressingCard && pressingCard.key === cardKey)) return
      setPressingCard({ key: cardKey || '__pressing__', buttonId })
      try {
        await runAction(
          null,
          () => invokeCommand('press_card', { chatId, cardKey, buttonId }),
          '已确认操作',
        )
      } finally {
        setPressingCard(null)
      }
    },
    [pressingCard, runAction],
  )

  const handleStopChat = useCallback(
    async (chatId: string, label: string) => {
      if (!chatId || busyChats[chatId]) return
      setBusyChats(prev => ({ ...prev, [chatId]: 'stopping' }))
      try {
        await runAction(null, () => invokeCommand('stop_chat', { chatId }), `已停止「${label}」`)
      } finally {
        setBusyChats((prev) => {
          const next = { ...prev }
          delete next[chatId]
          return next
        })
      }
    },
    [busyChats, runAction],
  )

  const handleDeleteChat = useCallback(
    async (chatId: string, label: string) => {
      if (!chatId || busyChats[chatId]) return
      setBusyChats(prev => ({ ...prev, [chatId]: 'deleting' }))
      try {
        await runAction(null, () => invokeCommand('delete_chat', { chatId }), `已删除「${label}」`)
      } finally {
        setBusyChats((prev) => {
          const next = { ...prev }
          delete next[chatId]
          return next
        })
      }
    },
    [busyChats, runAction],
  )

  const handleCleanupChats = useCallback(() => {
    void runAction<number>(
      'cleanupChats',
      () => invokeCommand<number>('cleanup_chats'),
      cnt => (cnt > 0 ? `已清理 ${cnt} 条历史记录` : '没有需要清理的历史记录'),
    )
  }, [runAction])

  const phaseMeta = resolvePhaseMeta(status)

  return (
    <div className="app" onMouseDown={startWindowDragIfEligible}>
      <Sidebar
        currentTopic={currentTopic}
        onSelectTopic={handleSelectTopic}
        status={status}
        phaseMeta={phaseMeta}
      />

      <div className="main">
        <Topbar currentTopic={currentTopic} status={status} telemetry={telemetry} />

        <div ref={contentRef} className="content">
          <BannerSlot
            status={status}
            onOpenAccessibility={handleOpenAccessibility}
            onShowLoginWindow={handleShowLoginWindow}
            onFinishLogin={handleFinishLogin}
            onRepairMcp={handleRepairMcp}
          />

          {currentTopic === 'quota' ? (
            <section className="view active">
              <QuotaCard status={status} />
              <TokenActivityCard
                tokenUsage={telemetry.tokenUsage}
                resetting={busyAction === 'resetTokens'}
                onResetTokens={handleResetTokens}
                nowMs={nowMs}
              />
            </section>
          ) : null}

          {currentTopic === 'sessions' ? (
            <SessionsView
              status={status}
              pressingCard={pressingCard}
              busyChats={busyChats}
              cleaningChats={busyAction === 'cleanupChats'}
              onPressCard={(cid, key, bid) => void handlePressCard(cid, key, bid)}
              onStopChat={(cid, label) => void handleStopChat(cid, label)}
              onDeleteChat={(cid, label) => void handleDeleteChat(cid, label)}
              onCleanupChats={handleCleanupChats}
            />
          ) : null}

          {currentTopic === 'settings' ? (
            <SettingsView
              status={status}
              telemetry={telemetry}
              phaseMeta={phaseMeta}
              busyAction={busyAction}
              onToggleWindow={handleToggleWindow}
              onRestartGemini={handleRestartGemini}
              onOpenAccessibility={handleOpenAccessibility}
              onRepairMcp={handleRepairMcp}
            />
          ) : null}
        </div>
      </div>

      <div className={`toast${toastVisible ? ' show' : ''}`}>{toastMsg}</div>
    </div>
  )
}
