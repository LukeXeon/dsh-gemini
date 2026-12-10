import { useEffect, useRef } from 'react'
import * as echarts from 'echarts/core'
import { BarChart, HeatmapChart } from 'echarts/charts'
import { GridComponent, TooltipComponent, VisualMapComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { ECElementEvent, EChartsCoreOption } from 'echarts/core'

echarts.use([
  BarChart,
  HeatmapChart,
  GridComponent,
  TooltipComponent,
  VisualMapComponent,
  CanvasRenderer,
])

interface EChartViewProps {
  option: EChartsCoreOption
  className?: string
  chartId?: string
  ariaLabel?: string
  onClick?: (params: ECElementEvent) => void
}

export function EChartView({
  option,
  className,
  chartId,
  ariaLabel,
  onClick,
}: EChartViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<echarts.ECharts | null>(null)
  const onClickRef = useRef(onClick)
  useEffect(() => {
    onClickRef.current = onClick
  }, [onClick])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return undefined

    const chart = echarts.init(el, undefined, { renderer: 'canvas' })
    chartRef.current = chart

    const handleClick = (params: ECElementEvent) => {
      onClickRef.current?.(params)
    }
    chart.on('click', handleClick)

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        chart.resize()
      })
      ro.observe(el)
    }

    return () => {
      ro?.disconnect()
      chart.off('click', handleClick)
      chart.dispose()
      chartRef.current = null
    }
  }, [])

  useEffect(() => {
    chartRef.current?.setOption(option, { notMerge: true })
  }, [option])

  return (
    <div
      ref={containerRef}
      className={className}
      data-chart={chartId}
      role="img"
      aria-label={ariaLabel}
    />
  )
}

export interface ChartPalette {
  heat: [string, string, string, string, string]
  heatBorder: string
  segIn: string
  segCache: string
  segOut: string
  segHour: string
  segHourPeak: string
  accent: string
  labelPrimary: string
  labelSecondary: string
  labelTertiary: string
  borderL2: string
  borderL3: string
  tooltipBg: string
  tooltipText: string
  tooltipSub: string
}

export const FALLBACK_PALETTE: ChartPalette = {
  heat: ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39'],
  heatBorder: 'rgba(128, 128, 128, 0.14)',
  segIn: '#4c8dff',
  segCache: '#2ea043',
  segOut: '#a371f7',
  segHour: '#4c8dff',
  segHourPeak: '#2ea043',
  accent: '#4c8dff',
  labelPrimary: '#1f2328',
  labelSecondary: '#57606a',
  labelTertiary: '#8c959f',
  borderL2: 'rgba(128, 128, 128, 0.2)',
  borderL3: 'rgba(128, 128, 128, 0.3)',
  tooltipBg: 'rgba(28, 31, 36, 0.94)',
  tooltipText: '#f6f8fa',
  tooltipSub: '#b1bac4',
}

function resolveCssColor(expr: string, fallback: string): string {
  if (typeof document === 'undefined' || !document.body) return fallback
  const probe = document.createElement('span')
  probe.style.color = expr
  probe.style.display = 'none'
  document.body.appendChild(probe)
  const resolved = window.getComputedStyle(probe).color
  probe.remove()
  return resolved && resolved !== 'rgba(0, 0, 0, 0)' ? resolved : fallback
}

export function readChartPalette(): ChartPalette {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return FALLBACK_PALETTE
  }
  return {
    heat: [
      resolveCssColor('var(--heat-0)', FALLBACK_PALETTE.heat[0]),
      resolveCssColor('var(--heat-1)', FALLBACK_PALETTE.heat[1]),
      resolveCssColor('var(--heat-2)', FALLBACK_PALETTE.heat[2]),
      resolveCssColor('var(--heat-3)', FALLBACK_PALETTE.heat[3]),
      resolveCssColor('var(--heat-4)', FALLBACK_PALETTE.heat[4]),
    ],
    heatBorder: resolveCssColor('var(--heat-0-border)', FALLBACK_PALETTE.heatBorder),
    segIn: resolveCssColor('var(--seg-in)', FALLBACK_PALETTE.segIn),
    segCache: resolveCssColor('var(--seg-cache)', FALLBACK_PALETTE.segCache),
    segOut: resolveCssColor('var(--seg-out)', FALLBACK_PALETTE.segOut),
    segHour: resolveCssColor('var(--seg-hour)', FALLBACK_PALETTE.segHour),
    segHourPeak: resolveCssColor('var(--seg-hour-peak)', FALLBACK_PALETTE.segHourPeak),
    accent: resolveCssColor('var(--dsw-alias-state-business-primary)', FALLBACK_PALETTE.accent),
    labelPrimary: resolveCssColor('var(--dsw-alias-label-primary)', FALLBACK_PALETTE.labelPrimary),
    labelSecondary: resolveCssColor('var(--dsw-alias-label-secondary)', FALLBACK_PALETTE.labelSecondary),
    labelTertiary: resolveCssColor('var(--dsw-alias-label-tertiary)', FALLBACK_PALETTE.labelTertiary),
    borderL2: resolveCssColor('var(--dsw-alias-border-l2)', FALLBACK_PALETTE.borderL2),
    borderL3: resolveCssColor('var(--dsw-alias-border-l3)', FALLBACK_PALETTE.borderL3),
    tooltipBg: resolveCssColor('var(--dsw-alias-hovercard-bg)', FALLBACK_PALETTE.tooltipBg),
    tooltipText: resolveCssColor('var(--dsw-alias-hovercard-label-primary)', FALLBACK_PALETTE.tooltipText),
    tooltipSub: resolveCssColor('var(--dsw-alias-hovercard-label-tertiary)', FALLBACK_PALETTE.tooltipSub),
  }
}
