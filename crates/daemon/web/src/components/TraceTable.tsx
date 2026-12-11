import { Fragment, useMemo, useState } from 'react'
import {
  createColumnHelper,
  createSortedRowModel,
  rowSortingFeature,
  sortFns,
  tableFeatures,
  useTable,
  type SortingState,
} from '@tanstack/react-table'
import {
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  Copy,
  Search,
  X,
} from 'lucide-react'
import type { McpCallRecord } from '../types'
import { fmtAgo } from '../utils/format'
import {
  SLOW_CALL_THRESHOLD_MS,
  formatClockTime,
  formatDurationMs,
} from '../utils/monitor'

interface TraceRow {
  id: string
  ok: boolean
  interruptReason?: 'user-steer' | 'context-injection' | 'compaction'
  toolName: string
  timestamp: number
  durationMs: number
  argsSummary: string
  error: string
}

function interruptLabel(reason: TraceRow['interruptReason']): string | null {
  if (reason === 'user-steer') return '插话切换'
  if (reason === 'context-injection') return '上下文切换'
  if (reason === 'compaction') return '压缩切换'
  return null
}

type TraceFilter = 'all' | 'failed' | 'slow'

interface TraceTableProps {
  recentCalls: McpCallRecord[]
  totalCalls: number
  failedCalls: number
  inFlightCalls: number
  onToast: (msg: string) => void
}

const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns,
})

const columnHelper = createColumnHelper<typeof features, TraceRow>()

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Ignore clipboard failure.
  }
  return false
}

export function TraceTable({
  recentCalls,
  totalCalls,
  failedCalls,
  inFlightCalls,
  onToast,
}: TraceTableProps) {
  const [filter, setFilter] = useState<TraceFilter>('all')
  const [query, setQuery] = useState('')
  const [sorting, setSorting] = useState<SortingState>([])
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const rows = useMemo<TraceRow[]>(() => {
    return recentCalls.map((c, idx) => ({
      id: `${c.timestamp ?? 0}-${c.toolName}-${idx}`,
      ok: c.ok !== false,
      interruptReason: c.interruptReason,
      toolName: c.toolName || '(unknown)',
      timestamp: Number(c.timestamp ?? 0),
      durationMs: Math.max(0, Math.round(Number(c.durationMs ?? 0))),
      argsSummary: c.argsSummary ?? '',
      error: c.error?.trim() ?? '',
    }))
  }, [recentCalls])

  const counts = useMemo(() => {
    let failed = 0
    let slow = 0
    for (const r of rows) {
      if (!r.ok) failed++
      if (r.durationMs >= SLOW_CALL_THRESHOLD_MS) slow++
    }
    return { all: rows.length, failed, slow }
  }, [rows])

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter((r) => {
      if (filter === 'failed' && r.ok) return false
      if (filter === 'slow' && r.durationMs < SLOW_CALL_THRESHOLD_MS) return false
      if (q && !r.toolName.toLowerCase().includes(q) && !r.argsSummary.toLowerCase().includes(q) && !r.error.toLowerCase().includes(q)) {
        return false
      }
      return true
    })
  }, [rows, filter, query])

  const maxDurationMs = useMemo(
    () => Math.max(100, ...filteredRows.map(r => r.durationMs)),
    [filteredRows],
  )

  const handleCopyTrace = (r: TraceRow) => {
    const interrupt = interruptLabel(r.interruptReason)
    const lines = [
      `工具: ${r.toolName}`,
      `状态: ${interrupt ?? (r.ok ? '成功' : '失败')}`,
      `时间: ${formatClockTime(r.timestamp)}`,
      `耗时: ${formatDurationMs(r.durationMs)}`,
      ...(r.error ? [`错误: ${r.error}`] : []),
      `参数: ${r.argsSummary || '{}'}`,
    ]
    void copyText(lines.join('\n')).then((ok) => {
      onToast(ok ? '已复制调用详情' : '复制失败，请手动选中复制')
    })
  }

  const columns = useMemo(() => columnHelper.columns([
    columnHelper.display({
      id: 'status',
      header: () => '状态',
      cell: ({ row }) => {
        const { ok, interruptReason } = row.original
        const interrupt = interruptLabel(interruptReason)
        const cls = interrupt ? 'is-interrupted' : (ok ? 'is-ok' : 'is-err')
        return (
          <span className={`mon-trace-status ${cls}`}>
            <span className="mon-trace-dot" />
            {interrupt ?? (ok ? '成功' : '失败')}
          </span>
        )
      },
    }),
    columnHelper.accessor('timestamp', {
      header: () => '时间',
      cell: info => (
        <span className="mon-trace-time" title={fmtAgo(info.getValue()) || undefined}>
          {formatClockTime(info.getValue())}
        </span>
      ),
    }),
    columnHelper.accessor('toolName', {
      header: () => '工具',
      cell: info => (
        <span className="mon-trace-tool" title={info.getValue()}>
          {info.getValue()}
        </span>
      ),
    }),
    columnHelper.display({
      id: 'summary',
      header: () => '摘要 / 错误',
      cell: ({ row }) => {
        const r = row.original
        if (!r.ok) {
          return (
            <span className="mon-trace-err-inline" title={r.error || '未知错误'}>
              {r.error || '未知错误'}
            </span>
          )
        }
        return (
          <span className="mon-trace-args-inline" title={r.argsSummary}>
            {r.argsSummary && r.argsSummary !== '{}' ? r.argsSummary : '—'}
          </span>
        )
      },
    }),
    columnHelper.accessor('durationMs', {
      header: () => '耗时',
      cell: info => {
        const ms = info.getValue()
        const pct = Math.min(100, Math.max(4, Math.round((ms / maxDurationMs) * 100)))
        const tone = ms >= SLOW_CALL_THRESHOLD_MS ? 'is-slow' : (ms >= 800 ? 'is-warn' : '')
        return (
          <div className={`mon-trace-lat ${tone}`}>
            <span className="mon-trace-lat-bar">
              <span className="mon-trace-lat-fill" style={{ width: `${pct}%` }} />
            </span>
            <span className="mon-trace-lat-val">{formatDurationMs(ms)}</span>
          </div>
        )
      },
    }),
  ]), [maxDurationMs])

  const table = useTable({
    features,
    data: filteredRows,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
  })

  const tableRows = table.getRowModel().rows

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <div className="card-title mon-title-row">
            <span>最近工具调用</span>
            {inFlightCalls > 0 ? (
              <span className="mon-live-chip">
                <span className="mon-live-dot" />
                {`${inFlightCalls} 个工具执行中`}
              </span>
            ) : null}
          </div>
          <div className="card-sub">
            {rows.length > 0
              ? `缓冲最近 ${rows.length} 条 · 累计 ${totalCalls} 次${failedCalls > 0 ? `（失败 ${failedCalls} 次）` : ''}`
              : '编码过程中 Gemini 调用本地文件、搜索或终端工具时将实时记录'}
          </div>
        </div>

        <div className="mon-trace-controls" data-no-drag>
          <div className="seg-tabs" role="tablist" aria-label="调用筛选">
            <button
              type="button"
              className={`seg-tab${filter === 'all' ? ' active' : ''}`}
              onClick={() => setFilter('all')}
            >
              {`全部 ${counts.all}`}
            </button>
            <button
              type="button"
              className={`seg-tab${filter === 'failed' ? ' active' : ''}`}
              onClick={() => setFilter('failed')}
            >
              {`失败 ${counts.failed}`}
            </button>
            <button
              type="button"
              className={`seg-tab${filter === 'slow' ? ' active' : ''}`}
              onClick={() => setFilter('slow')}
            >
              {`慢调用 ${counts.slow}`}
            </button>
          </div>

          <label className="mon-search-box">
            <Search size={12} className="mon-search-icon" aria-hidden="true" />
            <input
              type="text"
              className="mon-search-input"
              placeholder="过滤工具 / 参数 / 报错…"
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
                <X size={11} />
              </button>
            ) : null}
          </label>
        </div>
      </div>

      {tableRows.length === 0 ? (
        <div className="board-empty">
          {rows.length === 0
            ? (totalCalls > 0
                ? `累计 ${totalCalls} 次调用（失败 ${failedCalls} 次），暂无最近缓冲记录`
                : '尚未捕获到本地工具调用记录')
            : '当前筛选条件下无匹配记录'}
        </div>
      ) : (
        <div className="mon-table-wrap" data-no-drag>
          <table className="mon-table">
            <thead>
              {table.getHeaderGroups().map(hg => (
                <tr key={hg.id}>
                  <th className="col-expand" />
                  {hg.headers.map((header) => {
                    const canSort = header.column.getCanSort()
                    const sorted = header.column.getIsSorted()
                    return (
                      <th
                        key={header.id}
                        className={`col-${header.column.id}${canSort ? ' is-sortable' : ''}`}
                        onClick={canSort ? header.column.getToggleSortingHandler() : undefined}
                      >
                        <span className="mon-th-inner">
                          <table.FlexRender header={header} />
                          {canSort ? (
                            <ArrowUpDown
                              size={11}
                              className={`mon-sort-icon${sorted ? ' is-active' : ''}`}
                              aria-hidden="true"
                            />
                          ) : null}
                        </span>
                      </th>
                    )
                  })}
                </tr>
              ))}
            </thead>
            <tbody>
              {tableRows.map((row) => {
                const r = row.original
                const isExpanded = expandedId === r.id
                return (
                  <Fragment key={r.id}>
                    <tr
                      className={`mon-trace-row${r.ok ? '' : ' is-err'}${isExpanded ? ' is-expanded' : ''}`}
                      onClick={() => setExpandedId(prev => (prev === r.id ? null : r.id))}
                    >
                      <td className="col-expand">
                        {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      </td>
                      {row.getAllCells().map(cell => (
                        <td key={cell.id} className={`col-${cell.column.id}`}>
                          <table.FlexRender cell={cell} />
                        </td>
                      ))}
                    </tr>
                    {isExpanded ? (
                      <tr className="mon-trace-detail-row">
                        <td colSpan={columns.length + 1}>
                          <div className="mon-trace-detail">
                            <div className="mon-trace-detail-head">
                              <div className="mon-trace-detail-meta">
                                <span>{`工具：${r.toolName}`}</span>
                                <span>{`时间：${formatClockTime(r.timestamp)} (${fmtAgo(r.timestamp) || '刚刚'})`}</span>
                                <span>{`耗时：${formatDurationMs(r.durationMs)}`}</span>
                              </div>
                              <button
                                type="button"
                                className="btn btn-xs"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  handleCopyTrace(r)
                                }}
                              >
                                <Copy size={11} aria-hidden="true" />
                                复制详情
                              </button>
                            </div>
                            {!r.ok ? (
                              <div className="mon-trace-detail-err">
                                {r.error || '未知错误'}
                              </div>
                            ) : null}
                            <div className="mon-trace-detail-args">
                              {r.argsSummary || '{}'}
                            </div>
                          </div>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
