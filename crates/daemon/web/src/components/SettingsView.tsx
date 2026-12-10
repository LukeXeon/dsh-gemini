import type { GeminiStatus, PhaseMeta, TelemetryPayload } from '../types'
import { fmtAgo } from '../utils/format'

interface SettingsViewProps {
  status: GeminiStatus
  telemetry: TelemetryPayload
  phaseMeta: PhaseMeta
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

  const healthAgo = fmtAgo(status.healthSyncedAtMs)
  const healthSyncDesc = healthAgo ? `自动巡检 · ${healthAgo}更新` : '后台自动巡检'

  const mcp = telemetry.mcp
  const toolCount = Number(mcp?.toolCount || 0)
  const totalCalls = Number(mcp?.totalCalls || 0)
  const failedCalls = Number(mcp?.failedCalls || 0)
  const toolNames = Array.isArray(mcp?.toolNames) ? mcp.toolNames : []
  const recentCalls = Array.isArray(mcp?.recentCalls) ? mcp.recentCalls.slice(0, 20) : []

  const advHint = mcp
    ? `${items.filter(i => i.ok).length}/${items.length || 0} 正常 · ${totalCalls} 次调用`
    : '展开查看'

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
              disabled={busyAction === 'toggleWindow'}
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

      {failedItems.length > 0 ? (
        <div className="card">
          <div className="card-head">
            <div>
              <div className="card-title">需要注意的项目</div>
              <div className="card-sub">以下项目当前存在异常，请按提示检查或重启 Gemini</div>
            </div>
          </div>
          <div className="list">
            {failedItems.map(it => (
              <div key={it.name} className="list-item">
                <div className="list-main">
                  <div className="list-title">
                    <span className="list-title-text">{it.name}</span>
                  </div>
                  {it.detail ? (
                    <div className="list-meta" data-no-drag title={it.detail}>
                      {it.detail}
                    </div>
                  ) : null}
                </div>
                <span className="pill err">异常</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <details className="advanced-box">
        <summary className="advanced-summary">
          <span>高级诊断与工具记录</span>
          <span className="advanced-hint">{advHint}</span>
        </summary>
        <div className="advanced-body">
          <div className="card">
            <div className="card-head">
              <div>
                <div className="card-title">系统检查项</div>
                <div className="card-sub">{healthSyncDesc}</div>
              </div>
            </div>
            {items.length === 0 ? (
              <div className="empty">正在检查…</div>
            ) : (
              <div className="health-grid">
                {items.map(it => (
                  <div key={it.name} className="list-item">
                    <div className="list-main">
                      <div className="list-title">
                        <span className="list-title-text">{it.name}</span>
                      </div>
                      {it.detail ? (
                        <div className="list-meta" data-no-drag title={it.detail}>
                          {it.detail}
                        </div>
                      ) : null}
                    </div>
                    <span className={`pill ${it.ok ? 'ok' : 'err'}`}>
                      {it.ok ? '正常' : '异常'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card">
            <div className="card-head">
              <div>
                <div className="card-title">本地工具连接</div>
                <div className="card-sub">
                  {mcp
                    ? `${toolCount} 个工具 · 累计调用 ${totalCalls} 次${failedCalls > 0 ? `（失败 ${failedCalls} 次）` : ''}`
                    : '等待应用连接…'}
                </div>
              </div>
              <span
                className={`pill ${mcp ? (mcp.clientConnected ? 'ok' : 'warn') : 'neutral'}`}
              >
                {mcp ? (mcp.clientConnected ? '已连接' : '待连接') : '未连接'}
              </span>
            </div>
            <div className="chips">
              {toolNames.length > 0 ? (
                toolNames.map(n => (
                  <span key={n} className="tool-chip">
                    {n}
                  </span>
                ))
              ) : (
                <span className="card-sub">暂无已加载工具</span>
              )}
            </div>
          </div>

          <div className="card">
            <div className="card-head">
              <div>
                <div className="card-title">最近工具调用记录</div>
                <div className="card-sub">按时间倒序展示最近 20 条记录</div>
              </div>
            </div>
            {recentCalls.length === 0 ? (
              <div className="empty">暂无调用记录</div>
            ) : (
              <div className="list">
                {recentCalls.map((c, idx) => {
                  const summaryLine = `${c.argsSummary || '{}'}${c.error ? ` · ${c.error}` : ''}`
                  return (
                    <div key={`${c.toolName}-${idx}`} className="list-item">
                      <div className="list-main">
                        <div className="list-title">
                          <span className="list-title-text">{c.toolName}</span>
                        </div>
                        <div className="list-meta" data-no-drag title={summaryLine}>
                          {summaryLine}
                        </div>
                      </div>
                      <span className={`pill ${c.ok ? 'ok' : 'err'}`}>
                        {c.ok ? `${Number(c.durationMs || 0)}ms` : '失败'}
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      </details>
    </section>
  )
}
