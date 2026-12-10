window.__ModuleLoader__.load({
  id: '@dsh-gemini/plugin',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ANCHOR_NAME = '--dsh-gemini-status'

    const EN_DICT = {
      'pill.title': 'Gemini quota & status',
      'pill.offline': 'Gemini offline',
      'pill.needsLogin': 'Sign in needed',
      'pill.needsAccessibility': 'Permission needed',
      'pill.exhausted': 'Quota exhausted',
      'pill.ready': 'Gemini',
      'pill.busy': 'Gemini busy',
      'pill.quota5h': '5h',
      'pill.quotaWeek': 'Wk',
      'dialog.heading': 'Gemini',
      'dialog.model': 'Model',
      'dialog.credits': 'Credits',
      'dialog.todayUsage': 'Today',
      'dialog.quotaEmpty': 'Quota syncs automatically while idle.',
      'dialog.noticeOffline': 'Gemini desktop is currently disconnected.',
      'dialog.noticeLogin': 'Sign in to Gemini desktop to continue.',
      'dialog.noticeAccessibility': 'Accessibility permission is required to connect.',
      'dialog.noticeExhausted': 'Current usage quota has been reached.',
      'dialog.noticeError': 'Gemini desktop encountered an error.',
      'pool.fiveHour': '5-hour limit',
      'pool.weekly': 'Weekly limit',
    }

    const ZH_DICT = {
      'pill.title': 'Gemini 额度与状态',
      'pill.offline': 'Gemini 未连接',
      'pill.needsLogin': '需要登录',
      'pill.needsAccessibility': '需要权限',
      'pill.exhausted': '额度已用尽',
      'pill.ready': 'Gemini',
      'pill.busy': 'Gemini 处理中',
      'pill.quota5h': '5h',
      'pill.quotaWeek': '周',
      'dialog.heading': 'Gemini',
      'dialog.model': '当前模型',
      'dialog.credits': '剩余点数',
      'dialog.todayUsage': '今日用量',
      'dialog.quotaEmpty': '额度将在空闲时自动同步。',
      'dialog.noticeOffline': 'Gemini 桌面端当前未连接。',
      'dialog.noticeLogin': '请先登录 Gemini 桌面端。',
      'dialog.noticeAccessibility': '需要授予辅助功能权限以继续使用。',
      'dialog.noticeExhausted': '当前额度已用尽。',
      'dialog.noticeError': 'Gemini 桌面端出现异常。',
      'pool.fiveHour': '5 小时额度',
      'pool.weekly': '每周额度',
    }

    const STYLES = [
      `.dsh-gemini-dock-anchor{position:relative;display:inline-flex;flex:none;min-width:0;anchor-name:${ANCHOR_NAME};}`,
      '.dsh-gemini-dock-pill{display:inline-flex;align-items:center;gap:5px;box-sizing:border-box;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);font-weight:400;font-variant-numeric:tabular-nums;line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease;}',
      '.dsh-gemini-dock-pill:hover,.dsh-gemini-dock-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);}',
      '.dsh-gemini-dock-pill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px;}',
      '.dsh-gemini-dot{width:6px;height:6px;border-radius:999px;flex:none;}',
      '.dsh-gemini-sep{color:var(--dsw-alias-separator-primary);}',
      `.dsh-gemini-popover{position:fixed;z-index:1100;position-anchor:${ANCHOR_NAME};position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:calc(anchor(top) + 8px);left:anchor(left);right:12px;position-try-fallbacks:--dsh-gemini-window,--dsh-gemini-opposite,--dsh-gemini-wide-opposite,--dsh-gemini-tall,--dsh-gemini-viewport;align-self:end;justify-self:start;width:min(264px,calc(100vw - 24px));max-width:calc(100vw - 24px);max-height:calc(100dvh - 12px - max(12px,var(--dsh-frame-overlay-top,12px)));height:fit-content;min-height:0;margin:0;overflow-x:hidden;overflow-y:auto;box-sizing:border-box;padding:12px;border:0;border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);}`,
      '@position-try --dsh-gemini-window{left:12px;right:12px;justify-self:end;}',
      '@position-try --dsh-gemini-opposite{top:calc(anchor(bottom) + 8px);bottom:12px;align-self:start;}',
      '@position-try --dsh-gemini-wide-opposite{top:calc(anchor(bottom) + 8px);bottom:12px;left:12px;right:12px;align-self:start;justify-self:end;}',
      '@position-try --dsh-gemini-tall{top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:12px;left:anchor(left);right:12px;align-self:end;justify-self:start;}',
      '@position-try --dsh-gemini-viewport{top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:12px;left:12px;right:12px;align-self:end;justify-self:end;}',
      '.dsh-gemini-popover[data-fallback="true"]{position-anchor:auto;top:auto;right:auto;}',
      '.dsh-gemini-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;}',
      '.dsh-gemini-pop-title{font-weight:500;color:var(--dsw-alias-label-primary);}',
      '.dsh-gemini-pop-tier{font-size:11px;line-height:16px;font-weight:500;padding:1px 6px;border-radius:var(--dsw-radius-xs,4px);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);}',
      '.dsh-gemini-notice{margin-top:8px;padding:6px 8px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;}',
      '.dsh-gemini-notice[data-tone="error"]{color:var(--dsw-alias-state-error-primary);}',
      '.dsh-gemini-section{margin-top:8px;padding-top:8px;border-top:0.5px solid var(--dsw-alias-border-l2);display:flex;flex-direction:column;gap:10px;}',
      '.dsh-gemini-pool{display:flex;flex-direction:column;gap:4px;}',
      '.dsh-gemini-pool-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-variant-numeric:tabular-nums;}',
      '.dsh-gemini-pool-name{color:var(--dsw-alias-label-secondary);}',
      '.dsh-gemini-pool-val{font-weight:500;color:var(--dsw-alias-label-primary);}',
      '.dsh-gemini-bar-track{height:4px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden;}',
      '.dsh-gemini-bar-fill{height:100%;border-radius:999px;}',
      '.dsh-gemini-pool-sub{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);}',
      '.dsh-gemini-meta{margin:8px 0 0;padding:8px 0 0;border-top:0.5px solid var(--dsw-alias-border-l2);display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;}',
      '.dsh-gemini-meta dt{color:var(--dsw-alias-label-tertiary);font-weight:400;}',
      '.dsh-gemini-meta dd{margin:0;text-align:right;color:var(--dsw-alias-label-primary);font-weight:500;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    ].join('\n')

    function formatTemplate(template, vars) {
      if (!vars) return template
      return String(template).replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''))
    }

    function supportsCssAnchor() {
      return typeof CSS !== 'undefined'
        && typeof CSS.supports === 'function'
        && CSS.supports('anchor-name', '--a')
        && CSS.supports('bottom', 'anchor(top)')
    }

    function stateDotColor(status) {
      if (!status || !status.online) return 'var(--dsw-alias-state-idle-primary)'
      if (status.quota === 'exhausted' || status.phase === 'error' || status.phase === 'needsLogin' || status.phase === 'needsAccessibility') {
        return 'var(--dsw-alias-state-error-primary)'
      }
      if (status.quota === 'low') return 'var(--dsw-alias-state-warn-primary)'
      return 'var(--dsw-alias-state-success-primary)'
    }

    function barColor(remaining) {
      if (remaining <= 10) return 'var(--dsw-alias-state-error-primary)'
      if (remaining <= 25) return 'var(--dsw-alias-state-warn-primary)'
      return 'var(--dsw-alias-chart-messages,var(--dsw-alias-brand-primary))'
    }

    function degradedNotice(status, translate) {
      if (!status.online) return { text: status.message || translate('dialog.noticeOffline'), tone: 'idle' }
      if (status.phase === 'needsLogin') return { text: status.message || translate('dialog.noticeLogin'), tone: 'error' }
      if (status.phase === 'needsAccessibility') return { text: status.message || translate('dialog.noticeAccessibility'), tone: 'error' }
      if (status.quota === 'exhausted') return { text: status.message || translate('dialog.noticeExhausted'), tone: 'error' }
      if (status.phase === 'error') return { text: status.message || translate('dialog.noticeError'), tone: 'error' }
      return null
    }

    function poolLabel(pool, translate) {
      if (pool.title) return pool.title
      if (pool.kind === 'fiveHour') return translate('pool.fiveHour')
      if (pool.kind === 'weekly') return translate('pool.weekly')
      return pool.kind || ''
    }

    function fmtCompactTokens(n) {
      const v = Number(n || 0)
      if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`
      if (v >= 1000) return `${(v / 1000).toFixed(1)}k`
      return String(v)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const localeSvc = ctx.get ? ctx.get('locale') : ctx.locale
        let translate = (key, vars) => {
          const lang = (typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')) ? 'zh' : 'en'
          const dict = lang === 'zh' ? ZH_DICT : EN_DICT
          return formatTemplate(dict[key] || EN_DICT[key] || key, vars)
        }

        if (localeSvc && typeof localeSvc.register === 'function' && typeof localeSvc.bind === 'function') {
          ctx.effect(() => {
            const offEn = localeSvc.register('dsh-gemini', 'en', EN_DICT)
            const offZh = localeSvc.register('dsh-gemini', 'zh', ZH_DICT)
            return () => {
              if (typeof offZh === 'function') offZh()
              if (typeof offEn === 'function') offEn()
            }
          })
          const bound = localeSvc.bind('dsh-gemini')
          translate = (key, vars) => formatTemplate(bound(key, vars), vars)
        }

        const subscribeLocale = (localeSvc && typeof localeSvc.subscribe === 'function')
          ? fn => localeSvc.subscribe(fn)
          : null
        const getLocaleSnapshot = (localeSvc && typeof localeSvc.getSnapshot === 'function')
          ? () => localeSvc.getSnapshot()
          : null

        function GeminiComposerPill(props) {
          if (subscribeLocale && getLocaleSnapshot) {
            React.useSyncExternalStore(subscribeLocale, getLocaleSnapshot)
          }

          const modelSelection = typeof props.useProjection === 'function'
            ? props.useProjection('modelSelection')
            : undefined
          const Portal = typeof props.useDocumentPortal === 'function'
            ? props.useDocumentPortal()
            : null

          const [status, setStatus] = React.useState(null)
          const [open, setOpen] = React.useState(false)
          const [fallbackCoords, setFallbackCoords] = React.useState(null)
          const btnRef = React.useRef(null)
          const popRef = React.useRef(null)

          const selectedProvider = (modelSelection && (
            (modelSelection.next && modelSelection.next.provider)
            || (modelSelection.pending && modelSelection.pending.provider)
            || (modelSelection.lastUsed && modelSelection.lastUsed.provider)
          )) || null

          const measureFallback = () => {
            const el = btnRef.current
            if (!el || typeof el.getBoundingClientRect !== 'function' || typeof window === 'undefined') {
              return null
            }
            const rect = el.getBoundingClientRect()
            const panelWidth = Math.min(264, Math.max(200, window.innerWidth - 24))
            const maxLeft = Math.max(12, window.innerWidth - panelWidth - 12)
            return {
              left: Math.min(Math.max(12, rect.left), maxLeft),
              bottom: Math.max(12, window.innerHeight - rect.top + 8),
            }
          }

          React.useEffect(() => {
            let cancelled = false
            const load = async () => {
              if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
                return
              }
              try {
                const res = await fetch('/dsh-gemini/status', { credentials: 'same-origin', cache: 'no-store' })
                if (!res.ok) {
                  if (!cancelled && res.status !== 401) {
                    setStatus(prev => (prev ? { ...prev, online: false, phase: 'offline' } : prev))
                  }
                  return
                }
                const json = await res.json()
                if (!cancelled) setStatus(json)
              } catch {
                if (!cancelled) {
                  setStatus(prev => (prev ? { ...prev, online: false, phase: 'offline' } : prev))
                }
              }
            }
            void load()
            const timer = setInterval(load, 10000)
            return () => {
              cancelled = true
              clearInterval(timer)
            }
          }, [])

          React.useEffect(() => {
            if (!open) return undefined
            const useAnchor = supportsCssAnchor()
            const updateFallback = () => {
              if (useAnchor) return
              const next = measureFallback()
              if (next) setFallbackCoords(next)
            }
            const onKeyDown = (ev) => {
              if (ev.key === 'Escape') setOpen(false)
            }
            const onPointerDown = (ev) => {
              const target = ev.target
              if (btnRef.current && btnRef.current.contains(target)) return
              if (popRef.current && popRef.current.contains(target)) return
              setOpen(false)
            }
            window.addEventListener('keydown', onKeyDown)
            window.addEventListener('pointerdown', onPointerDown)
            if (typeof document !== 'undefined') {
              document.addEventListener('click', onPointerDown, true)
            }
            if (!useAnchor) {
              window.addEventListener('resize', updateFallback)
            }
            return () => {
              window.removeEventListener('keydown', onKeyDown)
              window.removeEventListener('pointerdown', onPointerDown)
              if (typeof document !== 'undefined') {
                document.removeEventListener('click', onPointerDown, true)
              }
              if (!useAnchor) {
                window.removeEventListener('resize', updateFallback)
              }
            }
          }, [open])

          if (!status) return null
          const activeProvider = selectedProvider || status.defaultProvider
          if (activeProvider !== status.provider) return null

          const pools = Array.isArray(status.quotaPools) ? status.quotaPools : []
          const fiveHour = pools.find(p => p && p.kind === 'fiveHour')
          const weekly = pools.find(p => p && p.kind === 'weekly')

          const summaryParts = []
          if (!status.online) {
            summaryParts.push(translate('pill.offline'))
          } else if (status.phase === 'needsLogin') {
            summaryParts.push(translate('pill.needsLogin'))
          } else if (status.phase === 'needsAccessibility') {
            summaryParts.push(translate('pill.needsAccessibility'))
          } else if (status.quota === 'exhausted') {
            summaryParts.push(translate('pill.exhausted'))
          } else {
            if (fiveHour && typeof fiveHour.percentRemaining === 'number') {
              summaryParts.push(`${translate('pill.quota5h')} ${fiveHour.percentRemaining}%`)
            }
            if (weekly && typeof weekly.percentRemaining === 'number') {
              summaryParts.push(`${translate('pill.quotaWeek')} ${weekly.percentRemaining}%`)
            }
            if (summaryParts.length === 0) {
              summaryParts.push(status.phase === 'busy' ? translate('pill.busy') : translate('pill.ready'))
            }
          }

          const notice = degradedNotice(status, translate)
          const hasTodayTokens = typeof status.todayTokens === 'number' && status.todayTokens > 0
          const hasMeta = Boolean(status.currentModel || status.creditsText || hasTodayTokens)
          const useFallback = !supportsCssAnchor() && fallbackCoords

          const onToggle = () => {
            if (!open && !supportsCssAnchor()) {
              const next = measureFallback()
              if (next) setFallbackCoords(next)
            }
            setOpen(v => !v)
          }

          const pillChildren = [
            h('span', { key: 'dot', className: 'dsh-gemini-dot', style: { background: stateDotColor(status) } }),
          ]
          summaryParts.forEach((part, idx) => {
            if (idx > 0) {
              pillChildren.push(h('span', { key: `sep-${idx}`, className: 'dsh-gemini-sep', 'aria-hidden': 'true' }, '·'))
            }
            pillChildren.push(h('span', { key: `part-${idx}` }, part))
          })

          const popoverNode = open ? h(
            'div',
            {
              ref: popRef,
              role: 'dialog',
              'aria-label': translate('dialog.heading'),
              className: 'dsh-gemini-popover',
              'data-fallback': useFallback ? 'true' : undefined,
              style: useFallback ? { left: `${fallbackCoords.left}px`, bottom: `${fallbackCoords.bottom}px` } : undefined,
            },
            h(
              'div',
              { className: 'dsh-gemini-pop-head' },
              h('span', { className: 'dsh-gemini-pop-title' }, translate('dialog.heading')),
              status.accountTier ? h('span', { className: 'dsh-gemini-pop-tier' }, status.accountTier) : null,
            ),
            notice ? h('div', { className: 'dsh-gemini-notice', 'data-tone': notice.tone }, notice.text) : null,
            h(
              'div',
              { className: 'dsh-gemini-section' },
              pools.length > 0
                ? pools.map((pool, idx) => {
                    const rem = typeof pool.percentRemaining === 'number' ? pool.percentRemaining : 0
                    return h(
                      'div',
                      { key: `${pool.kind || idx}`, className: 'dsh-gemini-pool' },
                      h(
                        'div',
                        { className: 'dsh-gemini-pool-head' },
                        h('span', { className: 'dsh-gemini-pool-name' }, poolLabel(pool, translate)),
                        h('span', { className: 'dsh-gemini-pool-val' }, `${rem}%`),
                      ),
                      h(
                        'div',
                        { className: 'dsh-gemini-bar-track' },
                        h('div', {
                          className: 'dsh-gemini-bar-fill',
                          style: { width: `${Math.max(0, Math.min(100, rem))}%`, background: barColor(rem) },
                        }),
                      ),
                      pool.resetText ? h('div', { className: 'dsh-gemini-pool-sub' }, pool.resetText) : null,
                    )
                  })
                : h('div', { className: 'dsh-gemini-pool-sub' }, translate('dialog.quotaEmpty')),
            ),
            hasMeta ? h(
              'dl',
              { className: 'dsh-gemini-meta' },
              status.currentModel ? h('dt', { key: 'model-dt' }, translate('dialog.model')) : null,
              status.currentModel ? h('dd', { key: 'model-dd', title: status.currentModel }, status.currentModel) : null,
              hasTodayTokens ? h('dt', { key: 'today-dt' }, translate('dialog.todayUsage')) : null,
              hasTodayTokens ? h('dd', { key: 'today-dd' }, `${fmtCompactTokens(status.todayTokens)} tokens`) : null,
              status.creditsText ? h('dt', { key: 'credits-dt' }, translate('dialog.credits')) : null,
              status.creditsText ? h('dd', { key: 'credits-dd', title: status.creditsText }, status.creditsText) : null,
            ) : null,
          ) : null

          return h(
            'span',
            { className: 'dsh-gemini-dock-anchor', 'data-composer-stat': 'dsh-gemini-status' },
            h('style', null, STYLES),
            h(
              'button',
              {
                ref: btnRef,
                type: 'button',
                className: 'dsh-gemini-dock-pill',
                'aria-haspopup': 'dialog',
                'aria-expanded': open,
                title: translate('pill.title'),
                onClick: onToggle,
              },
              ...pillChildren,
            ),
            open ? (Portal ? h(Portal, null, popoverNode) : popoverNode) : null,
          )
        }

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'dsh-gemini-status', order: 10 },
            GeminiComposerPill,
          ),
        )
      },
    }
  },
})
