import type { ReactNode } from 'react'
import { AlertTriangle, Eye, KeyRound, Plug, Power, RotateCw, ShieldAlert } from 'lucide-react'
import { isTauriRuntime } from '../tauri'
import type { GeminiStatus, McpTelemetry } from '../types'

interface BannerSlotProps {
  status: GeminiStatus
  mcp?: McpTelemetry
  pollDisconnected: boolean
  busyActions?: ReadonlySet<string>
  pressingCard: { key: string; buttonId: string } | null
  onPressCard: (chatId: string, cardKey: string, buttonId: string) => void
  onOpenAccessibility: () => void
  onShowLoginWindow: () => void
  onFinishLogin: () => void
  onRepairMcp: () => void
  onRestartGemini: () => void
  onEnsureDaemon: () => void
  onRetryPoll: () => void
}

export function BannerSlot({
  status,
  mcp,
  pollDisconnected,
  busyActions,
  pressingCard,
  onPressCard,
  onOpenAccessibility,
  onShowLoginWindow,
  onFinishLogin,
  onRepairMcp,
  onRestartGemini,
  onEnsureDaemon,
  onRetryPoll,
}: BannerSlotProps) {
  const isBusy = (key: string) => Boolean(busyActions?.has(key))
  const card = status.activeCard
  const showActiveCard = Boolean(card && Array.isArray(card.buttons) && card.buttons.length > 0)

  const banners: ReactNode[] = []

  // Priority 1: Pending Gemini confirmation card (highest coding blocker)
  if (showActiveCard && card) {
    banners.push(
      <div key="active-card" className="banner warn">
        <div className="banner-body">
          <div className="banner-title-row">
            <AlertTriangle size={14} className="banner-icon warn" aria-hidden="true" />
            <div className="banner-title">
              {`需要确认操作：${card.title}${card.chatTitle ? `（${card.chatTitle}）` : ''}`}
            </div>
          </div>
          {card.toolDisplay ? <div className="banner-tool">{card.toolDisplay}</div> : null}
          <div className="banner-desc">
            {card.details || 'Gemini 正在等待你的确认，直接在此点击即可继续当前编码任务。'}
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
      </div>,
    )
  }

  // Priority 2: Daemon offline or polling disconnected
  if (pollDisconnected || status.phase === 'offline') {
    const canAutoLaunch = !isTauriRuntime()
    banners.push(
      <div key="offline" className="banner err">
        <div className="banner-body">
          <div className="banner-title-row">
            <Power size={14} className="banner-icon err" aria-hidden="true" />
            <div className="banner-title">
              {pollDisconnected ? '与控制面板后端连接中断' : 'DSH Gemini 后台服务未运行'}
            </div>
          </div>
          <div className="banner-desc">
            {status.message || '当前无法读取 Gemini 运行状态，可一键拉起后台服务或重试连接。'}
          </div>
        </div>
        <div className="banner-actions">
          {canAutoLaunch ? (
            <button
              className="btn btn-primary btn-sm"
              type="button"
              disabled={isBusy('ensureDaemon')}
              onClick={onEnsureDaemon}
            >
              <Power size={12} aria-hidden="true" />
              {isBusy('ensureDaemon') ? '启动中…' : '启动后台服务'}
            </button>
          ) : null}
          <button
            className="btn btn-sm"
            type="button"
            disabled={isBusy('retryPoll')}
            onClick={onRetryPoll}
          >
            <RotateCw size={12} aria-hidden="true" />
            重试连接
          </button>
        </div>
      </div>,
    )
    return <div className="banner-stack">{banners}</div>
  }

  // Priority 3: Blocking environment / client phases
  if (status.phase === 'needsAccessibility') {
    banners.push(
      <div key="ax" className="banner warn">
        <div className="banner-body">
          <div className="banner-title-row">
            <ShieldAlert size={14} className="banner-icon warn" aria-hidden="true" />
            <div className="banner-title">需要授予「辅助功能」权限</div>
          </div>
          <div className="banner-desc">
            在 macOS 系统设置中勾选 <b>DSH Gemini</b> 后，即可在后台自动驱动 Gemini。
          </div>
        </div>
        <div className="banner-actions">
          <button
            className="btn btn-warn btn-sm"
            type="button"
            disabled={isBusy('openAx')}
            onClick={onOpenAccessibility}
          >
            前往授权
          </button>
        </div>
      </div>,
    )
  } else if (status.phase === 'needsLogin') {
    const loginBusy = isBusy('showLogin') || isBusy('finishLogin')
    banners.push(
      <div key="login" className="banner info">
        <div className="banner-body">
          <div className="banner-title-row">
            <KeyRound size={14} className="banner-icon info" aria-hidden="true" />
            <div className="banner-title">请先登录 Gemini 账号</div>
          </div>
          <div className="banner-desc">
            显示 Gemini 窗口并完成 Google 账号登录，完成后点击「已完成登录」自动切回后台。
          </div>
        </div>
        <div className="banner-actions">
          <button
            className="btn btn-primary btn-sm"
            type="button"
            disabled={loginBusy}
            onClick={onShowLoginWindow}
          >
            <Eye size={12} aria-hidden="true" />
            显示登录窗口
          </button>
          <button
            className="btn btn-sm"
            type="button"
            disabled={loginBusy}
            onClick={onFinishLogin}
          >
            已完成登录
          </button>
        </div>
      </div>,
    )
  } else if (status.phase === 'geminiMissing' || status.phase === 'error') {
    banners.push(
      <div key="client-err" className="banner err">
        <div className="banner-body">
          <div className="banner-title-row">
            <AlertTriangle size={14} className="banner-icon err" aria-hidden="true" />
            <div className="banner-title">
              {status.phase === 'geminiMissing' ? '未检测到 Gemini 客户端' : '无法连接到 Gemini 客户端'}
            </div>
          </div>
          <div className="banner-desc">
            {status.message || '请确认已安装 Gemini 桌面版，或直接尝试重启 Gemini 恢复连接。'}
          </div>
        </div>
        <div className="banner-actions">
          <button
            className="btn btn-primary btn-sm"
            type="button"
            disabled={isBusy('restartGemini')}
            onClick={onRestartGemini}
          >
            <RotateCw size={12} aria-hidden="true" />
            {isBusy('restartGemini') ? '重启中…' : '重启 Gemini'}
          </button>
          {status.installed ? (
            <button
              className="btn btn-sm"
              type="button"
              disabled={isBusy('showLogin')}
              onClick={onShowLoginWindow}
            >
              <Eye size={12} aria-hidden="true" />
              显示窗口
            </button>
          ) : null}
        </div>
      </div>,
    )
  } else if (status.mcpConfig && status.mcpConfig.registered === false) {
    banners.push(
      <div key="mcp-reg" className="banner warn">
        <div className="banner-body">
          <div className="banner-title-row">
            <Plug size={14} className="banner-icon warn" aria-hidden="true" />
            <div className="banner-title">{status.mcpConfig.error ? '本地工具连接失败' : '正在连接 DSH 工具'}</div>
          </div>
          <div className="banner-desc">
            {status.mcpConfig.error || (status.mcpConfig.configuredUrl ? '正在后台核验 Gemini 关联应用。' : '等待 DSH 插件启动。')}
          </div>
        </div>
        <div className="banner-actions">
          <button
            className="btn btn-warn btn-sm"
            type="button"
            disabled={isBusy('repairMcp')}
            onClick={onRepairMcp}
          >
            一键修复
          </button>
        </div>
      </div>,
    )
  } else if (status.running && status.phase === 'ready' && mcp !== undefined && !mcp.listening) {
    banners.push(
      <div key="mcp-disconnected" className="banner warn">
        <div className="banner-body">
          <div className="banner-title-row">
            <Plug size={14} className="banner-icon warn" aria-hidden="true" />
            <div className="banner-title">本地工具服务未在监听</div>
          </div>
          <div className="banner-desc">
            DSH 本地 MCP 桥接服务未启动监听，请检查 DSH 插件状态或重启服务。
          </div>
        </div>
        <div className="banner-actions">
          <button
            className="btn btn-warn btn-sm"
            type="button"
            disabled={isBusy('restartGemini')}
            onClick={onRestartGemini}
          >
            <RotateCw size={12} aria-hidden="true" />
            {isBusy('restartGemini') ? '重启中…' : '重启 Gemini 重连'}
          </button>
        </div>
      </div>,
    )
  }

  if (banners.length === 0) return null
  return <div className="banner-stack">{banners}</div>
}
