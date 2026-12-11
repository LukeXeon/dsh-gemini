import { useMemo } from 'react'
import type { EChartsCoreOption } from 'echarts/core'
import type { TimelinePoint, ToolRankItem } from '../utils/monitor'
import { formatDurationMs } from '../utils/monitor'
import { EChartView, type ChartPalette } from './EChartView'

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function tooltipShell(palette: ChartPalette) {
  return {
    appendToBody: true,
    confine: true,
    enterable: false,
    transitionDuration: 0,
    backgroundColor: palette.tooltipBg,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    borderWidth: 0.5,
    padding: [8, 10],
    textStyle: {
      color: palette.tooltipText,
      fontSize: 12,
    },
    extraCssText: 'border-radius: 8px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.24); pointer-events: none; z-index: 1100;',
  }
}

interface KpiSparklineProps {
  values: number[]
  color: string
  kind?: 'line' | 'bar'
  ariaLabel: string
}

export function KpiSparkline({
  values,
  color,
  kind = 'line',
  ariaLabel,
}: KpiSparklineProps) {
  const option = useMemo<EChartsCoreOption>(() => {
    const data = values.length > 0 ? values : [0, 0, 0, 0]
    const maxVal = Math.max(1, ...data)
    return {
      animation: false,
      grid: { top: 3, right: 2, bottom: 2, left: 2 },
      xAxis: {
        type: 'category',
        show: false,
        boundaryGap: kind === 'bar',
        data: data.map((_, i) => String(i)),
      },
      yAxis: {
        type: 'value',
        show: false,
        min: 0,
        max: maxVal * 1.15,
      },
      series: [
        kind === 'bar'
          ? {
              type: 'bar',
              data,
              barMaxWidth: 6,
              itemStyle: {
                color,
                borderRadius: [2, 2, 0, 0],
                opacity: 0.85,
              },
            }
          : {
              type: 'line',
              data,
              smooth: 0.35,
              showSymbol: false,
              lineStyle: { color, width: 1.6 },
              areaStyle: {
                color,
                opacity: 0.14,
              },
            },
      ],
    }
  }, [values, color, kind])

  return (
    <EChartView
      className="mon-sparkline"
      chartId={`spark-${ariaLabel}`}
      ariaLabel={ariaLabel}
      option={option}
    />
  )
}

interface ThroughputLatencyChartProps {
  points: TimelinePoint[]
  palette: ChartPalette
}

export function ThroughputLatencyChart({
  points,
  palette,
}: ThroughputLatencyChartProps) {
  const option = useMemo<EChartsCoreOption>(() => {
    const xLabels = points.map((p, idx) => (idx % 5 === 0 || idx === points.length - 1 ? p.label : ''))
    const maxCalls = Math.max(2, ...points.map(p => p.total))
    const maxLat = Math.max(100, ...points.map(p => p.p95Ms))

    return {
      animation: false,
      grid: { top: 12, right: 42, bottom: 22, left: 32 },
      tooltip: {
        ...tooltipShell(palette),
        trigger: 'axis',
        axisPointer: {
          type: 'shadow',
          shadowStyle: { color: palette.hoverBg },
        },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params]
          const idx = (list[0] as { dataIndex?: number } | undefined)?.dataIndex
          if (typeof idx !== 'number') return ''
          const p = points[idx]
          if (!p) return ''
          const title = `${p.label}（1 分钟窗口）`
          const main = p.total > 0
            ? `共 ${p.total} 次调用 · 成功 ${p.ok} · 失败 ${p.failed}`
            : '该分钟无工具调用'
          const sub = p.total > 0
            ? `平均 ${formatDurationMs(p.avgMs)} · P95 ${formatDurationMs(p.p95Ms)}`
            : ''
          return [
            `<div style="font-variant-numeric:tabular-nums;line-height:18px;max-width:260px">`,
            `<div style="font-weight:500;color:${palette.tooltipText};margin-bottom:2px">${escapeHtml(title)}</div>`,
            `<div style="font-weight:500;color:${palette.tooltipMain}">${escapeHtml(main)}</div>`,
            sub ? `<div style="margin-top:2px;font-size:11px;color:${palette.tooltipSub}">${escapeHtml(sub)}</div>` : '',
            `</div>`,
          ].join('')
        },
      },
      xAxis: {
        type: 'category',
        data: xLabels,
        axisLine: { lineStyle: { color: palette.borderL3, width: 0.5 } },
        axisTick: { show: false },
        axisLabel: {
          interval: 0,
          color: palette.labelTertiary,
          fontSize: 10,
          margin: 6,
        },
      },
      yAxis: [
        {
          type: 'value',
          min: 0,
          max: maxCalls,
          splitNumber: 2,
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: {
            lineStyle: { color: palette.borderL2, type: 'dashed' },
          },
          axisLabel: {
            color: palette.labelTertiary,
            fontSize: 10,
            margin: 6,
            formatter: (v: number) => (Number.isInteger(v) ? String(v) : ''),
          },
        },
        {
          type: 'value',
          min: 0,
          max: maxLat,
          splitNumber: 2,
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { show: false },
          axisLabel: {
            color: palette.labelTertiary,
            fontSize: 10,
            margin: 6,
            formatter: (v: number) => (v <= 0 ? '0' : formatDurationMs(v)),
          },
        },
      ],
      series: [
        {
          name: '成功',
          type: 'bar',
          stack: 'calls',
          yAxisIndex: 0,
          barMaxWidth: 14,
          data: points.map(p => ({
            value: p.ok,
            itemStyle: {
              color: palette.stateOk,
              opacity: 0.85,
              borderRadius: p.failed > 0 ? [0, 0, 1, 1] : [3, 3, 1, 1],
            },
          })),
        },
        {
          name: '失败',
          type: 'bar',
          stack: 'calls',
          yAxisIndex: 0,
          barMaxWidth: 14,
          data: points.map(p => ({
            value: p.failed,
            itemStyle: {
              color: palette.stateErr,
              opacity: 0.9,
              borderRadius: [3, 3, 0, 0],
            },
          })),
        },
        {
          name: 'P95 延迟',
          type: 'line',
          yAxisIndex: 1,
          smooth: 0.3,
          symbol: 'circle',
          symbolSize: 4,
          showSymbol: false,
          connectNulls: true,
          lineStyle: { color: palette.accent, width: 1.8 },
          itemStyle: { color: palette.accent },
          data: points.map(p => (p.total > 0 ? p.p95Ms : null)),
        },
      ],
    }
  }, [points, palette])

  return (
    <EChartView
      className="mon-chart-canvas"
      chartId="mcp-throughput-latency"
      ariaLabel="过去 30 分钟工具调用吞吐量与 P95 延迟趋势"
      option={option}
    />
  )
}

interface TopToolsChartProps {
  items: ToolRankItem[]
  sortBy: 'calls' | 'p95'
  palette: ChartPalette
}

export function TopToolsChart({
  items,
  sortBy,
  palette,
}: TopToolsChartProps) {
  const option = useMemo<EChartsCoreOption>(() => {
    const ordered = items.slice().reverse()
    const names = ordered.map(i => (i.toolName.length > 16 ? `${i.toolName.slice(0, 15)}…` : i.toolName))
    const values = ordered.map(i => (sortBy === 'p95' ? i.p95Ms : i.calls))
    const maxVal = Math.max(1, ...values)

    return {
      animation: false,
      grid: { top: 4, right: 44, bottom: 4, left: 94 },
      tooltip: {
        ...tooltipShell(palette),
        trigger: 'axis',
        axisPointer: {
          type: 'shadow',
          shadowStyle: { color: palette.hoverBg },
        },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params]
          const idx = (list[0] as { dataIndex?: number } | undefined)?.dataIndex
          if (typeof idx !== 'number') return ''
          const it = ordered[idx]
          if (!it) return ''
          const main = `${it.calls} 次调用 · 失败 ${it.failed} 次（${it.errorRatePct}%）`
          const sub = `平均 ${formatDurationMs(it.avgMs)} · P95 ${formatDurationMs(it.p95Ms)} · 峰值 ${formatDurationMs(it.maxMs)}`
          return [
            `<div style="font-variant-numeric:tabular-nums;line-height:18px;max-width:260px">`,
            `<div style="font-weight:500;color:${palette.tooltipText};margin-bottom:2px;font-family:var(--ds-font-family-code)">${escapeHtml(it.toolName)}</div>`,
            `<div style="font-weight:500;color:${palette.tooltipMain}">${escapeHtml(main)}</div>`,
            `<div style="margin-top:2px;font-size:11px;color:${palette.tooltipSub}">${escapeHtml(sub)}</div>`,
            `</div>`,
          ].join('')
        },
      },
      xAxis: {
        type: 'value',
        show: false,
        min: 0,
        max: maxVal * 1.12,
      },
      yAxis: {
        type: 'category',
        data: names,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: palette.labelSecondary,
          fontSize: 11,
          fontFamily: 'SF Mono, JetBrains Mono, Menlo, monospace',
          margin: 8,
        },
      },
      series: [
        {
          type: 'bar',
          barMaxWidth: 12,
          label: {
            show: true,
            position: 'right',
            distance: 6,
            color: palette.labelTertiary,
            fontSize: 10,
            formatter: (params: { dataIndex?: number }) => {
              const it = typeof params.dataIndex === 'number' ? ordered[params.dataIndex] : undefined
              if (!it) return ''
              return sortBy === 'p95' ? formatDurationMs(it.p95Ms) : String(it.calls)
            },
          },
          data: ordered.map(it => ({
            value: sortBy === 'p95' ? it.p95Ms : it.calls,
            itemStyle: {
              color: it.failed > 0
                ? palette.stateErr
                : (sortBy === 'p95' ? palette.stateWarn : palette.accent),
              opacity: 0.86,
              borderRadius: [0, 3, 3, 0],
            },
          })),
        },
      ],
    }
  }, [items, sortBy, palette])

  return (
    <EChartView
      className="mon-chart-canvas"
      chartId="mcp-top-tools"
      ariaLabel="热门与慢速工具排行"
      option={option}
    />
  )
}
