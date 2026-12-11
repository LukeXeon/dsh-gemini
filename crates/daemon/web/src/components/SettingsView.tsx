import type { GeminiStatus, PhaseMeta, TelemetryPayload } from '../types'
import type { ProbeSnapshot } from '../utils/monitor'
import { SystemMonitorBoard } from './SystemMonitorBoard'

interface SettingsViewProps {
  status: GeminiStatus
  telemetry: TelemetryPayload
  phaseMeta: PhaseMeta
  nowMs: number
  probeHistory: ProbeSnapshot[]
  busyAction: string | null
  onToggleWindow: () => void
  onRestartGemini: () => void
  onOpenAccessibility: () => void
  onRepairMcp: () => void
}

export function SettingsView({
  status,
  telemetry,
  phaseMeta,
  nowMs,
  probeHistory,
  busyAction,
  onToggleWindow,
  onRestartGemini,
  onOpenAccessibility,
  onRepairMcp,
}: SettingsViewProps) {
  const phaseSub = status.running ? '已连接到 Gemini' : (status.message || '尚未运行')
  const regOk = status.mcpConfig ? Boolean(status.mcpConfig.registered) : true
  const items = Array.isArray(status.selftest) ? status.selftest : []
  const failedItems = items.filter(i => !i.ok)
  const allOk = items.length > 0 && failedItems.length === 0 && regOk

  const summaryPillText = items.length === 0
    ? '检查中'
    : (allOk ? '一切正常' : `${failedItems.length + (regOk ? 0 : 1)} 项待处理`)
  const summaryPillCls = items.length === 0 ? 'neutral' : (allOk ? 'ok' : 'warn')

  return (
    <section className="view active">
      <div className="card">
        <div className="card-head">
          <div>
            <div className="card-title">运行状态与窗口控制</div>
            <div className="card-sub">
              Gemini 默认在后台静默运行，需要登录或切换账号时可随时调出窗口
            </div>
          </div>
          <span className={`pill ${summaryPillCls}`}>{summaryPillText}</span>
        </div>

        <div className="metric-grid cols-3">
          <div className="metric-tile">
            <div className="metric-label">连接状态</div>
            <div className="metric-val">{phaseMeta.label}</div>
            <div className="metric-sub" title={phaseSub}>
              {phaseSub}
            </div>
          </div>
          <div className="metric-tile">
            <div className="metric-label">Gemini 窗口</div>
            <div className="metric-val">
              {status.showWindow ? '已显示在桌面' : '后台运行中'}
            </div>
            <div className="metric-sub">
              {status.showWindow ? '可进行登录或切换账号' : '不打扰日常操作'}
            </div>
          </div>
          <div className="metric-tile">
            <div className="metric-label">Gemini 客户端</div>
            <div className="metric-val">
              {status.installed ? (status.version || '已安装') : '未安装'}
            </div>
            <div className="metric-sub">
              {status.installed
                ? (status.taskModeAvailable ? '状态正常' : '等待就绪')
                : '请先安装 Gemini 桌面版'}
            </div>
          </div>
        </div>

        <div className="actions-row">
          {status.phase !== 'needsLogin' ? (
            <button
              className="btn"
              type="button"
              disabled={busyAction === 'toggleWindow' || !status.installed || !status.running}
              title={!status.installed || !status.running ? '未检测到运行中的 Gemini 客户端' : undefined}
              onClick={onToggleWindow}
            >
              {status.showWindow ? '隐藏回后台' : '显示 Gemini 窗口'}
            </button>
          ) : null}
          <button
            className="btn"
            type="button"
            disabled={busyAction === 'restartGemini'}
            onClick={onRestartGemini}
          >
            重启 Gemini
          </button>
          {status.phase !== 'needsAccessibility' ? (
            <button
              className="btn"
              type="button"
              disabled={busyAction === 'openAx'}
              onClick={onOpenAccessibility}
            >
              辅助功能权限
            </button>
          ) : null}
          {!regOk ? (
            <button
              className="btn btn-warn"
              type="button"
              disabled={busyAction === 'repairMcp'}
              onClick={onRepairMcp}
            >
              修复本地连接
            </button>
          ) : null}
        </div>
      </div>

      <SystemMonitorBoard
        status={status}
        telemetry={telemetry}
        nowMs={nowMs}
        probeHistory={probeHistory}
      />
    </section>
  )
}
