import { useEffect, useRef, useState } from 'react'
import * as echarts from 'echarts/core'
import { BarChart, CustomChart, LineChart } from 'echarts/charts'
import { GridComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { ECElementEvent, EChartsCoreOption } from 'echarts/core'

echarts.use([
  BarChart,
  CustomChart,
  LineChart,
  GridComponent,
  TooltipComponent,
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
  const optionRef = useRef(option)
  const onClickRef = useRef(onClick)

  useEffect(() => {
    onClickRef.current = onClick
  }, [onClick])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return undefined

    const chart = echarts.init(el, undefined, { renderer: 'canvas' })
    chartRef.current = chart
    chart.setOption(optionRef.current, { notMerge: true })

    const handleClick = (params: ECElementEvent) => {
      onClickRef.current?.(params)
    }
    chart.on('click', handleClick)

    let lastW = el.clientWidth
    let lastH = el.clientHeight
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        const w = el.clientWidth
        const h = el.clientHeight
        if (w > 0 && h > 0 && (w !== lastW || h !== lastH)) {
          lastW = w
          lastH = h
          chart.resize()
        }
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
    optionRef.current = option
    chartRef.current?.setOption(option, { notMerge: true, lazyUpdate: true })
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
  stateOk: string
  stateWarn: string
  stateErr: string
  hoverBg: string
  labelPrimary: string
  labelSecondary: string
  labelTertiary: string
  borderL1: string
  borderL2: string
  borderL3: string
  tooltipBg: string
  tooltipText: string
  tooltipMain: string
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
  stateOk: '#22c55e',
  stateWarn: '#f59e0b',
  stateErr: '#ec1313',
  hoverBg: 'rgba(128, 128, 128, 0.08)',
  labelPrimary: '#1f2328',
  labelSecondary: '#57606a',
  labelTertiary: '#8c959f',
  borderL1: 'rgba(128, 128, 128, 0.12)',
  borderL2: 'rgba(128, 128, 128, 0.2)',
  borderL3: 'rgba(128, 128, 128, 0.3)',
  tooltipBg: 'rgba(28, 31, 36, 0.94)',
  tooltipText: '#f6f8fa',
  tooltipMain: '#d0d7de',
  tooltipSub: '#8b949e',
}

function resolveCssColor(expr: string, fallback: string): string {
  if (typeof document === 'undefined' || !document.body) return fallback
  const probe = document.createElement('span')
  probe.style.backgroundColor = expr
  probe.style.display = 'none'
  document.body.appendChild(probe)
  const resolved = window.getComputedStyle(probe).backgroundColor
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
    stateOk: resolveCssColor('var(--dsw-alias-state-success-primary)', FALLBACK_PALETTE.stateOk),
    stateWarn: resolveCssColor('var(--dsw-alias-state-warn-primary)', FALLBACK_PALETTE.stateWarn),
    stateErr: resolveCssColor('var(--dsw-alias-state-error-primary)', FALLBACK_PALETTE.stateErr),
    hoverBg: resolveCssColor('var(--dsw-alias-interactive-bg-hover)', FALLBACK_PALETTE.hoverBg),
    labelPrimary: resolveCssColor('var(--dsw-alias-label-primary)', FALLBACK_PALETTE.labelPrimary),
    labelSecondary: resolveCssColor('var(--dsw-alias-label-secondary)', FALLBACK_PALETTE.labelSecondary),
    labelTertiary: resolveCssColor('var(--dsw-alias-label-tertiary)', FALLBACK_PALETTE.labelTertiary),
    borderL1: resolveCssColor('var(--dsw-alias-border-l1)', FALLBACK_PALETTE.borderL1),
    borderL2: resolveCssColor('var(--dsw-alias-border-l2)', FALLBACK_PALETTE.borderL2),
    borderL3: resolveCssColor('var(--dsw-alias-border-l3)', FALLBACK_PALETTE.borderL3),
    tooltipBg: resolveCssColor('var(--dsw-alias-hovercard-bg)', FALLBACK_PALETTE.tooltipBg),
    tooltipText: resolveCssColor('var(--dsw-alias-hovercard-label-primary)', FALLBACK_PALETTE.tooltipText),
    tooltipMain: resolveCssColor('var(--dsw-alias-hovercard-label-secondary)', FALLBACK_PALETTE.tooltipMain),
    tooltipSub: resolveCssColor('var(--dsw-alias-hovercard-label-tertiary)', FALLBACK_PALETTE.tooltipSub),
  }
}

export function useChartPalette(): ChartPalette {
  const [palette, setPalette] = useState<ChartPalette>(() => readChartPalette())

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
    const syncPalette = () => setPalette(readChartPalette())
    const mq = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null
    mq?.addEventListener('change', syncPalette)
    const obs = new MutationObserver(syncPalette)
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => {
      mq?.removeEventListener('change', syncPalette)
      obs.disconnect()
    }
  }, [])

  return palette
}
