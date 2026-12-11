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
  toolName: string
  timestamp: number
  durationMs: number
  argsSummary: string
  error: string
}

type TraceFilter = 'all' | 'failed' | 'slow'

interface TraceTableProps {
  recentCalls: McpCallRecord[]
  totalCalls: number
  failedCalls: number
}

const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns,
})

const columnHelper = createColumnHelper<typeof features, TraceRow>()

export function TraceTable({
  recentCalls,
  totalCalls,
  failedCalls,
}: TraceTableProps) {
  const [filter, setFilter] = useState<TraceFilter>('all')
  const [query, setQuery] = useState('')
  const [sorting, setSorting] = useState<SortingState>([])
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const rows = useMemo<TraceRow[]>(() => {
    return recentCalls.map((c, idx) => ({
      id: `${c.timestamp ?? 0}-${c.toolName}-${idx}`,
      ok: c.ok !== false,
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

  const columns = useMemo(() => columnHelper.columns([
    columnHelper.display({
      id: 'status',
      header: () => '状态',
      cell: ({ row }) => {
        const ok = row.original.ok
        return (
          <span className={`mon-trace-status ${ok ? 'is-ok' : 'is-err'}`}>
            <span className="mon-trace-dot" />
            {ok ? 'OK' : 'ERR'}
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
    <div className="mon-section">
      <div className="mon-section-head">
        <div className="mon-section-title-group">
          <span className="mon-section-title">实时调用追踪（Traces）</span>
          <span className="mon-section-meta">
            {rows.length > 0
              ? `缓冲最近 ${rows.length} 条 · 累计 ${totalCalls} 次`
              : '等待工具调用'}
          </span>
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
              placeholder="过滤工具 / 参数…"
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
                : '尚未捕获到 MCP 工具调用记录')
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
                            <div className="mon-trace-detail-meta">
                              <span>{`工具：${r.toolName}`}</span>
                              <span>{`时间：${formatClockTime(r.timestamp)} (${fmtAgo(r.timestamp) || '刚刚'})`}</span>
                              <span>{`耗时：${formatDurationMs(r.durationMs)}`}</span>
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
