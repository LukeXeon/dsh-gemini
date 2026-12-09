window.__ModuleLoader__.load({
  id: '@dsh-gemini/plugin',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const EN_DICT = {
      'pill.title': 'Gemini Desktop status',
      'pill.offline': 'Gemini daemon offline',
      'pill.ready': 'Gemini ready',
      'pill.busy': 'Gemini busy',
      'pill.quota5h': '5h',
      'pill.quotaWeek': 'Wk',
      'dialog.heading': 'Gemini Desktop runtime',
      'dialog.phase': 'Status',
      'dialog.model': 'Active model',
      'dialog.mcp': 'MCP tools',
      'dialog.mcpConnected': 'Connected ({tools} tools · {calls} calls)',
      'dialog.mcpWaiting': 'Waiting ({tools} tools)',
      'dialog.sessions': 'Concurrent AX slices',
      'dialog.quotaEmpty': 'Quota metrics sync automatically while Gemini is idle.',
    }

    const ZH_DICT = {
      'pill.title': 'Gemini Desktop 运行状态',
      'pill.offline': 'Gemini 守护进程离线',
      'pill.ready': 'Gemini 就绪',
      'pill.busy': 'Gemini 调度中',
      'pill.quota5h': '5h',
      'pill.quotaWeek': '周',
      'dialog.heading': 'Gemini Desktop 运行时',
      'dialog.phase': '驱动状态',
      'dialog.model': '当前模型',
      'dialog.mcp': 'MCP 桥接',
      'dialog.mcpConnected': '已连接（{tools} 个工具 · {calls} 次调用）',
      'dialog.mcpWaiting': '待连接（{tools} 个工具）',
      'dialog.sessions': '并发活跃会话',
      'dialog.quotaEmpty': '额度进度会在 Gemini 空闲时自动同步。',
    }

    const STYLES = [
      '.dsh-gemini-dock-anchor{position:relative;display:inline-flex;min-width:0;font-size:12px;line-height:20px;}',
      '.dsh-gemini-dock-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;padding:1px 8px;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-variant-numeric:tabular-nums;cursor:pointer;white-space:nowrap;}',
      '.dsh-gemini-dock-pill:hover,.dsh-gemini-dock-pill[aria-expanded="true"]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}',
      '.dsh-gemini-dot{width:7px;height:7px;border-radius:999px;flex:none;}',
      '.dsh-gemini-popover{position:fixed;z-index:9999;width:276px;box-sizing:border-box;padding:12px;border-radius:10px;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;}',
      '.dsh-gemini-pop-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;font-weight:600;}',
      '.dsh-gemini-pop-tier{font-size:11px;font-weight:500;padding:1px 6px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);}',
      '.dsh-gemini-pop-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 0;color:var(--dsw-alias-label-secondary);}',
      '.dsh-gemini-pop-val{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:168px;}',
      '.dsh-gemini-pool{margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1);}',
      '.dsh-gemini-pool-head{display:flex;justify-content:space-between;margin-bottom:4px;font-variant-numeric:tabular-nums;}',
      '.dsh-gemini-bar-track{height:5px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;}',
      '.dsh-gemini-bar-fill{height:100%;border-radius:999px;}',
      '.dsh-gemini-pool-sub{margin-top:3px;font-size:11px;color:var(--dsw-alias-label-secondary);}',
    ].join('\n')

    function formatTemplate(template, vars) {
      if (!vars) return template
      return String(template).replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''))
    }

    function stateDotColor(status) {
      if (!status || !status.online) return 'var(--dsw-alias-state-idle-primary)'
      if (status.quota === 'exhausted' || status.phase === 'error' || status.phase === 'needsLogin' || status.phase === 'needsAccessibility') {
        return 'var(--dsw-alias-state-error-primary)'
      }
      if (status.quota === 'low') return 'var(--dsw-alias-state-warn-primary)'
      if (status.mcpConnected) return 'var(--dsw-alias-state-success-primary)'
      return 'var(--dsw-alias-brand-primary)'
    }

    function barColor(remaining) {
      if (remaining <= 10) return 'var(--dsw-alias-state-error-primary)'
      if (remaining <= 25) return 'var(--dsw-alias-state-warn-primary)'
      return 'var(--dsw-alias-brand-primary)'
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
          const [coords, setCoords] = React.useState({ left: 16, bottom: 56 })
          const btnRef = React.useRef(null)
          const popRef = React.useRef(null)

          const selectedProvider = (modelSelection && (
            (modelSelection.next && modelSelection.next.provider)
            || (modelSelection.pending && modelSelection.pending.provider)
            || (modelSelection.lastUsed && modelSelection.lastUsed.provider)
          )) || null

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
            const updatePosition = () => {
              const el = btnRef.current
              if (!el || typeof el.getBoundingClientRect !== 'function') return
              const rect = el.getBoundingClientRect()
              const maxLeft = Math.max(12, window.innerWidth - 292)
              setCoords({
                left: Math.min(Math.max(12, rect.left), maxLeft),
                bottom: Math.max(12, window.innerHeight - rect.top + 8),
              })
            }
            updatePosition()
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
            window.addEventListener('resize', updatePosition)
            return () => {
              window.removeEventListener('keydown', onKeyDown)
              window.removeEventListener('pointerdown', onPointerDown)
              if (typeof document !== 'undefined') {
                document.removeEventListener('click', onPointerDown, true)
              }
              window.removeEventListener('resize', updatePosition)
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

          const popoverNode = open ? h(
            'div',
            {
              ref: popRef,
              role: 'dialog',
              'aria-label': translate('dialog.heading'),
              className: 'dsh-gemini-popover',
              style: { left: `${coords.left}px`, bottom: `${coords.bottom}px` },
            },
            h(
              'div',
              { className: 'dsh-gemini-pop-head' },
              h('span', null, translate('dialog.heading')),
              status.accountTier ? h('span', { className: 'dsh-gemini-pop-tier' }, status.accountTier) : null,
            ),
            h(
              'div',
              { className: 'dsh-gemini-pop-row' },
              h('span', null, translate('dialog.phase')),
              h('span', { className: 'dsh-gemini-pop-val' }, status.online ? status.phase : translate('pill.offline')),
            ),
            status.currentModel ? h(
              'div',
              { className: 'dsh-gemini-pop-row' },
              h('span', null, translate('dialog.model')),
              h('span', { className: 'dsh-gemini-pop-val' }, status.currentModel),
            ) : null,
            h(
              'div',
              { className: 'dsh-gemini-pop-row' },
              h('span', null, translate('dialog.mcp')),
              h(
                'span',
                { className: 'dsh-gemini-pop-val' },
                translate(status.mcpConnected ? 'dialog.mcpConnected' : 'dialog.mcpWaiting', {
                  tools: status.toolCount || 0,
                  calls: status.totalCalls || 0,
                }),
              ),
            ),
            h(
              'div',
              { className: 'dsh-gemini-pop-row' },
              h('span', null, translate('dialog.sessions')),
              h('span', { className: 'dsh-gemini-pop-val' }, String(status.activeSessions || 0)),
            ),
            pools.length > 0
              ? pools.map((pool, idx) => {
                  const rem = typeof pool.percentRemaining === 'number' ? pool.percentRemaining : 0
                  return h(
                    'div',
                    { key: `${pool.kind || idx}`, className: 'dsh-gemini-pool' },
                    h(
                      'div',
                      { className: 'dsh-gemini-pool-head' },
                      h('span', null, pool.title || pool.kind),
                      h('span', null, `${rem}%`),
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
              : h('div', { className: 'dsh-gemini-pool dsh-gemini-pool-sub' }, translate('dialog.quotaEmpty')),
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
                onClick: () => setOpen(v => !v),
              },
              h('span', { className: 'dsh-gemini-dot', style: { background: stateDotColor(status) } }),
              h('span', null, summaryParts.join(' · ')),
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
