import type { GeminiStatus, PhaseMeta, TelemetryPayload } from '../types'
import { fmtAgo, fmtExact } from '../utils/format'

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

function formatSuccessRate(total: number, failed: number): string {
  if (total <= 0) return '—'
  const ok = Math.max(0, total - failed)
  if (ok === total) return '100%'
  return `${((ok / total) * 100).toFixed(1)}%`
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
  const okItemsCount = items.length - failedItems.length
  const sortedItems = [...failedItems, ...items.filter(i => i.ok)]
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
  const successCalls = Math.max(0, totalCalls - failedCalls)
  const successRate = totalCalls > 0 ? (successCalls / totalCalls) * 100 : null
  const recentCalls = Array.isArray(mcp?.recentCalls) ? mcp.recentCalls : []
  const failedRecentCalls = recentCalls.filter(c => c.ok === false)

  const mcpConnLabel = mcp ? (mcp.clientConnected ? '已连接' : '待连接') : '未连接'
  const mcpConnTone = mcp ? (mcp.clientConnected ? ' tone-ok' : ' tone-warn') : ''
  const mcpConnSub = mcp
    ? (toolCount > 0 ? `已就绪 ${toolCount} 个工具` : '等待加载工具')
    : '等待应用连接'

  const rateTone = successRate === null
    ? ''
    : (successRate >= 98 ? ' tone-ok' : (successRate >= 90 ? ' tone-warn' : ' tone-err'))
  const failedTone = failedCalls > 0 ? ' tone-err' : (totalCalls > 0 ? ' tone-ok' : '')
  const checkTone = items.length === 0 ? '' : (failedItems.length > 0 ? ' tone-err' : ' tone-ok')

  const boardPillCls = failedItems.length > 0
    ? 'err'
    : (!regOk || (mcp && !mcp.clientConnected) || failedCalls > 0 ? 'warn' : (items.length > 0 ? 'ok' : 'neutral'))
  const boardPillText = failedItems.length > 0
    ? `${failedItems.length} 项异常`
    : (!regOk
        ? '连接待修复'
        : (failedCalls > 0
            ? `${failedCalls} 次失败`
            : (mcp?.clientConnected && allOk ? '运行健康' : (items.length === 0 ? '检查中' : '正常'))))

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

      <div className="card">
        <div className="card-head">
          <div>
            <div className="card-title">系统与工具看板</div>
            <div className="card-sub">{healthSyncDesc}</div>
          </div>
          <span className={`pill ${boardPillCls}`}>{boardPillText}</span>
        </div>

        <div className="metric-grid">
          <div className="metric-tile">
            <div className="metric-label">本地工具连接</div>
            <div className={`metric-val${mcpConnTone}`}>{mcpConnLabel}</div>
            <div className="metric-sub">{mcpConnSub}</div>
          </div>
          <div className="metric-tile">
            <div className="metric-label">调用成功率</div>
            <div className={`metric-val${rateTone}`}>
              {formatSuccessRate(totalCalls, failedCalls)}
            </div>
            <div className="metric-sub">
              {totalCalls > 0
                ? `成功 ${fmtExact(successCalls)} / 总计 ${fmtExact(totalCalls)}`
                : '暂无调用'}
            </div>
          </div>
          <div className="metric-tile">
            <div className="metric-label">失败次数</div>
            <div className={`metric-val${failedTone}`}>{fmtExact(failedCalls)}</div>
            <div className="metric-sub">
              {failedCalls > 0 ? '下方展示失败原因' : '暂无异常调用'}
            </div>
          </div>
          <div className="metric-tile">
            <div className="metric-label">系统检查项</div>
            <div className={`metric-val${checkTone}`}>
              {items.length > 0 ? `${okItemsCount} / ${items.length}` : '检查中'}
            </div>
            <div className="metric-sub">
              {items.length === 0
                ? '等待巡检结果'
                : (failedItems.length > 0 ? `${failedItems.length} 项异常` : '全部检查通过')}
            </div>
          </div>
        </div>

        <div className="board-section">
          <div className="board-section-head">
            <span className="board-section-title">调用失败记录</span>
            <span className="board-section-meta">
              {failedRecentCalls.length > 0
                ? `最近 ${failedRecentCalls.length} 条失败`
                : '仅记录异常调用'}
            </span>
          </div>
          {failedRecentCalls.length === 0 ? (
            <div className="board-empty">
              {failedCalls > 0
                ? `最近 20 次调用全部成功（历史累计失败 ${fmtExact(failedCalls)} 次）`
                : (totalCalls > 0
                    ? `累计 ${fmtExact(totalCalls)} 次调用全部成功，暂无失败记录`
                    : '暂无调用失败记录')}
            </div>
          ) : (
            <div className="list">
              {failedRecentCalls.map((c, idx) => {
                const reason = c.error?.trim() || '未知错误'
                const ago = fmtAgo(c.timestamp)
                const dur = Number(c.durationMs || 0)
                return (
                  <div key={`${c.toolName}-${c.timestamp || idx}-${idx}`} className="list-item is-err">
                    <div className="list-main">
                      <div className="list-title">
                        <span className="list-title-text">{c.toolName}</span>
                        {ago ? <span className="list-time">{ago}</span> : null}
                      </div>
                      <div className="list-error" data-no-drag>
                        {reason}
                      </div>
                      {c.argsSummary && c.argsSummary !== '{}' ? (
                        <div className="list-meta" data-no-drag title={c.argsSummary}>
                          {c.argsSummary}
                        </div>
                      ) : null}
                    </div>
                    <span className="pill err">
                      {dur > 0 ? `失败 · ${dur}ms` : '失败'}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="board-section">
          <div className="board-section-head">
            <span className="board-section-title">系统检查项</span>
            <span className="board-section-meta">
              {items.length > 0 ? `${okItemsCount}/${items.length} 正常` : '检查中'}
            </span>
          </div>
          {items.length === 0 ? (
            <div className="board-empty">正在检查系统环境…</div>
          ) : (
            <div className="health-grid">
              {sortedItems.map(it => (
                <div key={it.name} className={`list-item${it.ok ? '' : ' is-err'}`}>
                  <div className="list-main">
                    <div className="list-title">
                      <span className="list-title-text">{it.name}</span>
                    </div>
                    {it.detail ? (
                      <div
                        className={it.ok ? 'list-meta' : 'list-error'}
                        data-no-drag
                        title={it.detail}
                      >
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
      </div>
    </section>
  )
}
