import { useMemo } from 'react'
import {
  Cpu,
  Eye,
  EyeOff,
  Monitor,
  Plug,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Wrench,
} from 'lucide-react'
import type { GeminiStatus, PhaseMeta, TelemetryPayload } from '../types'
import { fmtAgo } from '../utils/format'
import {
  buildProbeGroups,
  formatUptime,
  type ProbeActionKind,
  type ProbeSnapshot,
} from '../utils/monitor'
import { ProbeMatrix } from './ProbeMatrix'
import { TraceTable } from './TraceTable'

interface SettingsViewProps {
  status: GeminiStatus
  telemetry: TelemetryPayload
  phaseMeta: PhaseMeta
  nowMs: number
  probeHistory: ProbeSnapshot[]
  busyActions: ReadonlySet<string>
  pollDisconnected: boolean
  onToggleWindow: () => void
  onRestartGemini: () => void
  onRunSelftest: () => void
  onOpenAccessibility: () => void
  onRepairMcp: () => void
  onToast: (msg: string) => void
}

export function SettingsView({
  status,
  telemetry,
  phaseMeta,
  nowMs,
  probeHistory,
  busyActions,
  pollDisconnected,
  onToggleWindow,
  onRestartGemini,
  onRunSelftest,
  onOpenAccessibility,
  onRepairMcp,
  onToast,
}: SettingsViewProps) {
  const mcp = telemetry.mcp
  const isOffline = pollDisconnected || status.phase === 'offline'
  const regOk = status.mcpConfig ? Boolean(status.mcpConfig.registered) : true
  const items = Array.isArray(status.selftest) ? status.selftest : []
  const failedItems = items.filter(i => !i.ok)
  const mcpConnected = Boolean(mcp?.clientConnected)
  const mcpListening = mcp?.listening ?? Boolean(mcp)
  const mcpBridgeDown = mcp !== undefined && !mcpListening
  const mcpWarn = !regOk || mcpBridgeDown

  const probeGroups = useMemo(() => buildProbeGroups(status, mcp), [status, mcp])
  const recentCalls = useMemo(
    () => (Array.isArray(mcp?.recentCalls) ? mcp.recentCalls : []),
    [mcp],
  )
  const totalCalls = Number(mcp?.totalCalls ?? 0)
  const failedCalls = Number(mcp?.failedCalls ?? 0)
  const inFlightCalls = Math.max(0, Number(mcp?.inFlightCalls ?? 0))

  const hostGroup = probeGroups.find(g => g.id === 'host')
  const hostFailed = hostGroup ? hostGroup.totalCount - hostGroup.okCount : 0
  const hostTone = isOffline
    ? 'tone-err'
    : (hostFailed > 0 ? 'tone-err' : (status.axTrusted ? 'tone-ok' : 'tone-warn'))
  const hostVal = isOffline
    ? '未连接'
    : (hostFailed > 0
        ? `${hostFailed} 项异常`
        : (status.axTrusted ? '权限与环境正常' : '待授权'))
  const hostSub = isOffline
    ? '后台服务未响应'
    : [
        status.axTrusted ? '辅助功能已授权' : '辅助功能未授权',
        status.virtualDisplay ? '虚拟屏隔离' : '标准后台模式',
      ].join(' · ')

  const clientTone = isOffline || status.phase === 'error' || status.phase === 'geminiMissing'
    ? 'tone-err'
    : (status.phase === 'needsLogin' || status.phase === 'needsAccessibility'
        ? 'tone-warn'
        : (status.running ? 'tone-ok' : ''))
  const clientVal = isOffline ? '未知' : phaseMeta.label
  const clientSub = !status.installed
    ? '未安装 Gemini 桌面版'
    : (status.running
        ? `${status.version ? `v${status.version} · ` : ''}${status.showWindow ? '桌面可见' : '后台静默'}`
        : (status.message || '尚未运行'))

  const configuring = Boolean(status.mcpConfig && !regOk && !status.mcpConfig.error)
  const mcpTone = configuring ? 'tone-accent' : !regOk || mcpBridgeDown
    ? 'tone-err'
    : (mcpConnected || mcpListening ? 'tone-ok' : '')
  const mcpVal = !regOk
    ? (configuring ? '正在连接' : '连接异常')
    : (mcpBridgeDown
        ? '未在监听'
        : (mcpConnected
            ? '已连接'
            : (mcpListening ? '待机就绪' : '等待状态')))
  const mcpSub = !regOk
    ? (status.mcpConfig?.error || '等待 DSH 与 Gemini 关联')
    : (mcpBridgeDown
        ? '本地 MCP 桥接服务未监听'
        : (mcp
            ? `${Number(mcp.toolCount ?? 0)} 个工具就绪${inFlightCalls > 0 ? ` · ${inFlightCalls} 执行中` : ''}`
            : '等待插件上报通道状态'))

  const issueCount = failedItems.length + (regOk || configuring ? 0 : 1) + (mcpBridgeDown ? 1 : 0)
  const summaryPillCls = isOffline
    ? 'err'
    : (issueCount > 0
        ? 'err'
        : (mcpWarn ? 'warn' : (items.length > 0 ? 'ok' : 'neutral')))
  const summaryPillText = configuring && !isOffline && !issueCount ? '正在连接' : isOffline
    ? '服务离线'
    : (issueCount > 0
        ? `${issueCount} 项待处理`
        : (items.length > 0 ? '全部正常' : '检查中'))

  const healthAgo = fmtAgo(status.healthSyncedAtMs)
  const uptimeText = formatUptime(mcp?.startedAt, nowMs)
  const headSubParts = [
    healthAgo ? `巡检 ${healthAgo}更新` : '自动巡检中',
    uptimeText !== '—' ? `工具服务已运行 ${uptimeText}` : '',
    status.currentModel ? `当前模型 ${status.currentModel}` : '',
  ].filter(Boolean)

  const handleProbeAction = (action: ProbeActionKind) => {
    if (action === 'openAx') onOpenAccessibility()
    else if (action === 'repairMcp') onRepairMcp()
    else if (action === 'restartGemini') onRestartGemini()
  }

  return (
    <section className="view active">
      <div className="card">
        <div className="card-head">
          <div>
            <div className="card-title">运行链路与故障恢复</div>
            <div className="card-sub">{headSubParts.join(' · ')}</div>
          </div>
          <span className={`pill ${summaryPillCls}`}>{summaryPillText}</span>
        </div>

        <div className="metric-grid cols-3">
          <div className="metric-tile">
            <div className="metric-label metric-label-icon">
              <Monitor size={12} aria-hidden="true" />
              <span>1. macOS 环境</span>
            </div>
            <div className={`metric-val ${hostTone}`}>{hostVal}</div>
            <div className="metric-sub" title={hostSub}>{hostSub}</div>
          </div>

          <div className="metric-tile">
            <div className="metric-label metric-label-icon">
              <Cpu size={12} aria-hidden="true" />
              <span>2. Gemini 客户端</span>
            </div>
            <div className={`metric-val ${clientTone}`}>{clientVal}</div>
            <div className="metric-sub" title={clientSub}>{clientSub}</div>
          </div>

          <div className="metric-tile">
            <div className="metric-label metric-label-icon">
              <Plug size={12} aria-hidden="true" />
              <span>3. 本地工具通道 (MCP)</span>
            </div>
            <div className={`metric-val ${mcpTone}`}>{mcpVal}</div>
            <div className="metric-sub" title={mcpSub}>{mcpSub}</div>
          </div>
        </div>

        <div className="actions-row">
          <button
            className="btn"
            type="button"
            disabled={busyActions.has('toggleWindow') || isOffline || !status.installed || !status.running}
            title={isOffline || !status.installed || !status.running ? '未检测到运行中的 Gemini 客户端' : undefined}
            onClick={onToggleWindow}
          >
            {status.showWindow
              ? <EyeOff size={13} aria-hidden="true" />
              : <Eye size={13} aria-hidden="true" />}
            {status.showWindow ? '隐藏回后台' : '显示 Gemini 窗口'}
          </button>

          <button
            className={`btn${status.phase === 'error' ? ' btn-primary' : ''}`}
            type="button"
            disabled={busyActions.has('restartGemini') || isOffline}
            onClick={onRestartGemini}
          >
            <RotateCw size={13} className={busyActions.has('restartGemini') ? 'spin' : undefined} aria-hidden="true" />
            {busyActions.has('restartGemini') ? '重启中…' : '重启 Gemini'}
          </button>

          <button
            className="btn"
            type="button"
            disabled={busyActions.has('selftest')}
            onClick={onRunSelftest}
          >
            <RefreshCw size={13} className={busyActions.has('selftest') ? 'spin' : undefined} aria-hidden="true" />
            {busyActions.has('selftest') ? '自检中…' : '立即自检'}
          </button>

          <button
            className={`btn${status.phase === 'needsAccessibility' ? ' btn-warn' : ''}`}
            type="button"
            disabled={busyActions.has('openAx')}
            onClick={onOpenAccessibility}
          >
            <ShieldCheck size={13} aria-hidden="true" />
            辅助功能权限
          </button>

          <button
            className={`btn${!regOk ? ' btn-warn' : ''}`}
            type="button"
            disabled={busyActions.has('repairMcp') || isOffline}
            onClick={onRepairMcp}
          >
            <Wrench size={13} aria-hidden="true" />
            {busyActions.has('repairMcp') ? '修复中…' : '修复本地连接'}
          </button>
        </div>
      </div>

      <ProbeMatrix
        groups={probeGroups}
        history={probeHistory}
        busyActions={busyActions}
        onProbeAction={handleProbeAction}
      />

      <TraceTable
        recentCalls={recentCalls}
        totalCalls={totalCalls}
        failedCalls={failedCalls}
        inFlightCalls={inFlightCalls}
        onToast={onToast}
      />
    </section>
  )
}
