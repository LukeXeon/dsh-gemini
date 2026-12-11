import type { GeminiStatus } from '../types'

interface BannerSlotProps {
  status: GeminiStatus
  busyActions?: ReadonlySet<string>
  onOpenAccessibility: () => void
  onShowLoginWindow: () => void
  onFinishLogin: () => void
  onRepairMcp: () => void
}

export function BannerSlot({
  status,
  busyActions,
  onOpenAccessibility,
  onShowLoginWindow,
  onFinishLogin,
  onRepairMcp,
}: BannerSlotProps) {
  const isBusy = (key: string) => Boolean(busyActions?.has(key))

  if (status.phase === 'needsAccessibility') {
    return (
      <div className="banner warn">
        <div>
          <div className="banner-title">需要授予「辅助功能」权限</div>
          <div className="banner-desc">
            在系统设置中勾选 <b>DSH Gemini</b> 后，即可在后台自动使用 Gemini。
          </div>
        </div>
        <div className="banner-actions">
          <button
            className="btn btn-warn"
            type="button"
            disabled={isBusy('openAx')}
            onClick={onOpenAccessibility}
          >
            前往授权
          </button>
        </div>
      </div>
    )
  }

  if (status.phase === 'needsLogin') {
    const loginBusy = isBusy('showLogin') || isBusy('finishLogin')
    return (
      <div className="banner info">
        <div>
          <div className="banner-title">请先登录 Gemini</div>
          <div className="banner-desc">
            点击右侧按钮显示 Gemini 窗口并登录 Google 账号，完成后点击“已完成登录”。
          </div>
        </div>
        <div className="banner-actions">
          <button
            className="btn btn-primary"
            type="button"
            disabled={loginBusy}
            onClick={onShowLoginWindow}
          >
            显示登录窗口
          </button>
          <button
            className="btn"
            type="button"
            disabled={loginBusy}
            onClick={onFinishLogin}
          >
            已完成登录
          </button>
        </div>
      </div>
    )
  }

  if (status.phase === 'geminiMissing' || status.phase === 'error') {
    return (
      <div className="banner err">
        <div>
          <div className="banner-title">
            {status.phase === 'geminiMissing' ? '未检测到 Gemini 客户端' : '无法连接到 Gemini'}
          </div>
          <div className="banner-desc">
            {status.message || '请确认已安装 Gemini 桌面版，或在「设置与状态」中尝试重启。'}
          </div>
        </div>
      </div>
    )
  }

  if (status.mcpConfig && status.mcpConfig.registered === false) {
    return (
      <div className="banner warn">
        <div>
          <div className="banner-title">本地工具连接需要修复</div>
          <div className="banner-desc">检测到本地连接配置缺失，点击一键修复即可恢复正常使用。</div>
        </div>
        <div className="banner-actions">
          <button
            className="btn btn-warn"
            type="button"
            disabled={isBusy('repairMcp')}
            onClick={onRepairMcp}
          >
            一键修复
          </button>
        </div>
      </div>
    )
  }

  return null
}
