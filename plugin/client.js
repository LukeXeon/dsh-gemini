window.__ModuleLoader__.load({
  id: 'deepgemini',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ANCHOR_NAME = '--deepgemini-status'

    const EN_DICT = {
      'pill.title': 'DeepGemini quota & status',
      'pill.offline': 'DeepGemini offline',
      'pill.needsLogin': 'Sign in needed',
      'pill.needsAccessibility': 'Permission needed',
      'pill.exhausted': 'Quota exhausted',
      'pill.ready': 'DeepGemini',
      'pill.busy': 'DeepGemini busy',
      'pill.quota5h': '5h',
      'pill.quotaWeek': 'Wk',
      'dialog.heading': 'DeepGemini',
      'dialog.expand': 'Expand full panel',
      'dialog.model': 'Model',
      'dialog.credits': 'Credits',
      'dialog.todayUsage': 'Today',
      'dialog.quotaEmpty': 'Quota syncs automatically while idle.',
      'dialog.noticeOffline': 'Gemini desktop is currently disconnected.',
      'dialog.noticeLogin': 'Sign in to Gemini desktop to continue.',
      'dialog.noticeAccessibility': 'Accessibility permission is required to connect.',
      'dialog.noticeExhausted': 'Current usage quota has been reached.',
      'dialog.noticeError': 'Gemini desktop encountered an error.',
      'modal.title': 'DeepGemini',
      'modal.collapse': 'Collapse to summary',
      'modal.close': 'Close',
      'pool.fiveHour': '5-hour limit',
      'pool.weekly': 'Weekly limit',
      'quotaToast.heading': 'DeepGemini Quota Reached',
      'quotaToast.dismiss': 'Dismiss',
    }

    const ZH_DICT = {
      'pill.title': 'DeepGemini 额度与状态',
      'pill.offline': 'DeepGemini 未连接',
      'pill.needsLogin': '需要登录',
      'pill.needsAccessibility': '需要权限',
      'pill.exhausted': '额度已用尽',
      'pill.ready': 'DeepGemini',
      'pill.busy': 'DeepGemini 处理中',
      'pill.quota5h': '5h',
      'pill.quotaWeek': '周',
      'dialog.heading': 'DeepGemini',
      'dialog.expand': '展开完整面板',
      'dialog.model': '当前模型',
      'dialog.credits': '剩余点数',
      'dialog.todayUsage': '今日用量',
      'dialog.quotaEmpty': '额度将在空闲时自动同步。',
      'dialog.noticeOffline': 'Gemini 桌面端当前未连接。',
      'dialog.noticeLogin': '请先登录 Gemini 桌面端。',
      'dialog.noticeAccessibility': '需要授予辅助功能权限以继续使用。',
      'dialog.noticeExhausted': '当前额度已用尽。',
      'dialog.noticeError': 'Gemini 桌面端出现异常。',
      'modal.title': 'DeepGemini',
      'modal.collapse': '收起回概览',
      'modal.close': '关闭',
      'pool.fiveHour': '5 小时额度',
      'pool.weekly': '每周额度',
      'quotaToast.heading': 'DeepGemini 额度已达上限',
      'quotaToast.dismiss': '知道了',
    }

    const STYLES = [
      `.deepgemini-dock-anchor{position:relative;display:inline-flex;flex:none;min-width:0;anchor-name:${ANCHOR_NAME};}`,
      '.deepgemini-dock-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);font-weight:400;font-variant-numeric:tabular-nums;line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease;}',
      '.deepgemini-dock-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);}',
      '@media (hover: hover){.deepgemini-dock-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);}}',
      '.deepgemini-dock-pill:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px;}',
      '.deepgemini-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;flex:none;}',
      '.deepgemini-sep{color:var(--dsw-alias-separator-primary);}',
      `.deepgemini-popover{position:fixed;z-index:1100;position-anchor:${ANCHOR_NAME};position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:calc(anchor(top) + 8px);left:anchor(left);right:12px;position-try-fallbacks:--deepgemini-window,--deepgemini-opposite,--deepgemini-wide-opposite,--deepgemini-tall,--deepgemini-viewport;align-self:end;justify-self:start;width:min(264px,calc(100vw - 24px));max-width:calc(100vw - 24px);max-height:calc(100dvh - 12px - max(12px,var(--dsh-frame-overlay-top,12px)));height:fit-content;min-height:0;margin:0;overflow-x:hidden;overflow-y:auto;box-sizing:border-box;padding:12px;border:0;border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);}`,
      '@position-try --deepgemini-window{position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:calc(anchor(top) + 8px);left:12px;right:12px;margin:0;align-self:safe end;justify-self:safe end;}',
      '@position-try --deepgemini-opposite{top:calc(anchor(bottom) + 8px);bottom:12px;align-self:start;}',
      '@position-try --deepgemini-wide-opposite{top:calc(anchor(bottom) + 8px);bottom:12px;left:12px;right:12px;align-self:start;justify-self:safe end;}',
      '@position-try --deepgemini-tall{position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:12px;left:anchor(left);right:12px;margin:0;align-self:safe start;justify-self:start;}',
      '@position-try --deepgemini-viewport{position-area:none;inset:max(12px,var(--dsh-frame-overlay-top,12px)) 12px 12px;margin:0;align-self:safe start;justify-self:safe end;}',
      '.deepgemini-popover[data-fallback="true"]{position-anchor:auto;top:auto;right:auto;}',
      '.deepgemini-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;}',
      '.deepgemini-pop-head-left{display:inline-flex;align-items:center;gap:6px;min-width:0;}',
      '.deepgemini-pop-title{font-weight:500;color:var(--dsw-alias-label-primary);}',
      '.deepgemini-pop-tier{font-size:11px;line-height:16px;font-weight:500;padding:1px 6px;border-radius:var(--dsw-radius-xs,4px);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);}',
      '.deepgemini-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;flex:none;transition:background-color .12s ease,color .12s ease;}',
      '@media (hover: hover){.deepgemini-icon-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}}',
      '.deepgemini-icon-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px;}',
      '.deepgemini-modal-layer{position:fixed;inset:0;z-index:1150;}',
      '.deepgemini-modal-layer[data-phase="collapsing"],.deepgemini-modal-layer[data-phase="closing"]{pointer-events:none;}',
      '.deepgemini-modal-backdrop{position:fixed;inset:0;background:rgba(15,17,21,0.34);backdrop-filter:blur(4px);opacity:0;transition:opacity 240ms cubic-bezier(0.22,1,0.36,1);}',
      '.deepgemini-modal-backdrop[data-phase="open"]{opacity:1;}',
      '.deepgemini-modal-window{position:fixed;z-index:1;overflow:hidden;box-sizing:border-box;border-radius:var(--dsw-radius-xl,20px);background:var(--dsw-alias-bg-base,#fff);border:0.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,0.12));box-shadow:var(--dsw-elevation-prominent,0 20px 60px rgba(0,0,0,0.22));color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px;will-change:left,top,width,height,border-radius;transition:left 260ms cubic-bezier(0.22,1,0.36,1),top 260ms cubic-bezier(0.22,1,0.36,1),width 260ms cubic-bezier(0.22,1,0.36,1),height 260ms cubic-bezier(0.22,1,0.36,1),border-radius 260ms cubic-bezier(0.22,1,0.36,1),background-color 220ms ease;}',
      '.deepgemini-modal-window[data-phase="entering"]{transition:none;border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);}',
      '.deepgemini-modal-window[data-phase="collapsing"]{border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);}',
      '.deepgemini-modal-window[data-phase="closing"]{transition:transform 180ms cubic-bezier(0.4,0,1,1),opacity 160ms ease;transform:scale(0.96);opacity:0;}',
      '.deepgemini-modal-content{position:absolute;inset:0;display:flex;flex-direction:column;opacity:0;transition:opacity 150ms ease 60ms;}',
      '.deepgemini-modal-window[data-phase="open"] .deepgemini-modal-content{opacity:1;}',
      '.deepgemini-modal-window[data-phase="collapsing"] .deepgemini-modal-content{opacity:0;transition:opacity 95ms ease;}',
      '.deepgemini-morph-summary{position:absolute;top:0;left:0;width:min(264px,calc(100vw - 24px));padding:12px;box-sizing:border-box;overflow:hidden;pointer-events:none;opacity:0;transition:opacity 90ms ease;}',
      '.deepgemini-modal-window[data-phase="entering"] .deepgemini-morph-summary{opacity:1;transition:none;}',
      '.deepgemini-modal-window[data-phase="collapsing"] .deepgemini-morph-summary{opacity:1;transition:opacity 145ms ease 85ms;}',
      '.deepgemini-modal-bar{height:38px;flex:none;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:0 10px 0 14px;background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-layer-1));border-bottom:0.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,0.1));}',
      '.deepgemini-modal-bar-left{display:inline-flex;align-items:center;gap:8px;min-width:0;font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary);}',
      '.deepgemini-modal-bar-actions{display:inline-flex;align-items:center;gap:4px;flex:none;}',
      '.deepgemini-modal-body{position:relative;flex:1;min-height:0;background:var(--dsw-alias-bg-base,#fff);}',
      '.deepgemini-modal-iframe{width:100%;height:100%;border:0;display:block;background:transparent;opacity:0;transition:opacity 160ms ease;}',
      '.deepgemini-modal-iframe[data-loaded="true"]{opacity:1;}',
      '.deepgemini-notice{margin-top:8px;padding:6px 8px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;}',
      '.deepgemini-notice[data-tone="error"]{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary);}',
      '.deepgemini-section{margin-top:8px;padding-top:8px;border-top:0.5px solid var(--dsw-alias-border-l2);display:flex;flex-direction:column;gap:10px;}',
      '.deepgemini-pool{display:flex;flex-direction:column;gap:4px;}',
      '.deepgemini-pool-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-variant-numeric:tabular-nums;}',
      '.deepgemini-pool-name{color:var(--dsw-alias-label-secondary);}',
      '.deepgemini-pool-val{font-weight:500;color:var(--dsw-alias-label-primary);}',
      '.deepgemini-bar-track{height:4px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden;}',
      '.deepgemini-bar-fill{height:100%;border-radius:999px;corner-shape:round;}',
      '.deepgemini-pool-sub{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);}',
      '.deepgemini-meta{margin:8px 0 0;padding:8px 0 0;border-top:0.5px solid var(--dsw-alias-border-l2);display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;}',
      '.deepgemini-meta dt{color:var(--dsw-alias-label-tertiary);font-weight:400;}',
      '.deepgemini-meta dd{margin:0;text-align:right;color:var(--dsw-alias-label-primary);font-weight:500;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.deepgemini-quota-overlay{position:fixed;z-index:1200;top:max(16px,var(--dsh-frame-overlay-top,16px));right:16px;width:min(320px,calc(100vw - 32px));box-sizing:border-box;padding:14px 16px;border:0;border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;}',
      '.deepgemini-quota-close{border:none;border-radius:var(--dsw-radius-sm,8px);padding:2px 8px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:11px;line-height:18px;cursor:pointer;}',
      '@media (hover: hover){.deepgemini-quota-close:hover{background:var(--dsw-alias-interactive-bg-active);}}',
    ].join('\n')

    function resolveEndpoint(relPath) {
      const clean = String(relPath || '').replace(/^\/+/, '')
      try {
        const base = (typeof document !== 'undefined' && document.baseURI)
          ? document.baseURI
          : (typeof window !== 'undefined' && window.location && window.location.href ? window.location.href : '')
        if (!base) return `/${clean}`
        return new URL(clean, base).toString()
      } catch {
        return `/${clean}`
      }
    }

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

    function resolveColorScheme(themeSnap) {
      const candidates = [
        themeSnap && themeSnap.colorScheme,
        themeSnap && themeSnap.resolved,
        themeSnap && themeSnap.mode,
        themeSnap && themeSnap.id,
        typeof document !== 'undefined' && document.documentElement
          ? document.documentElement.dataset.theme || document.documentElement.getAttribute('data-color-scheme')
          : null,
      ]
      for (const item of candidates) {
        if (typeof item !== 'string') continue
        const lower = item.toLowerCase()
        if (lower.includes('dark')) return 'dark'
        if (lower.includes('light')) return 'light'
      }
      if (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList.contains('dark')) {
        return 'dark'
      }
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
      }
      return 'light'
    }

    function computeTargetModalRect() {
      const vw = typeof window !== 'undefined' ? Math.max(320, window.innerWidth || 1024) : 1024
      const vh = typeof window !== 'undefined' ? Math.max(320, window.innerHeight || 768) : 768
      const width = Math.min(920, Math.max(320, vw - 48))
      const height = Math.min(680, Math.max(320, vh - 64))
      return {
        left: Math.round((vw - width) / 2),
        top: Math.round((vh - height) / 2),
        width: Math.round(width),
        height: Math.round(height),
      }
    }

    function renderSvgIcon(kind) {
      const p = {
        width: 14,
        height: 14,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }
      if (kind === 'expand') {
        return h('svg', p, h('path', { d: 'M9.5 2.5H13.5V6.5M13.5 2.5L8.75 7.25M6.5 13.5H2.5V9.5M2.5 13.5L7.25 8.75' }))
      }
      if (kind === 'collapse') {
        return h('svg', p, h('path', { d: 'M13.5 6.5H9.5V2.5M9.5 6.5L13.5 2.5M2.5 9.5H6.5V13.5M6.5 9.5L2.5 13.5' }))
      }
      return h('svg', p, h('path', { d: 'M4 4L12 12M12 4L4 12' }))
    }

    /**
     * Shared live status store backed by `/deepgemini/status` (SSE via `Accept: text/event-stream`
     * with automatic 10s JSON fallback polling). Starts lazily on first active React subscriber
     * and tears down cleanly when subscribers unmount or the plugin disposes.
     */
    function createLiveStatusStore() {
      let snapshot = null
      let lastSelectedProvider = null
      const listeners = new Set()
      let eventSource = null
      let pollTimer = null
      let sseConnected = false
      let disposed = false
      let snapshotVersion = 0
      let fetchSeq = 0

      const emit = (next) => {
        snapshotVersion += 1
        snapshot = next
        listeners.forEach((fn) => {
          try { fn(next) } catch {}
        })
      }

      const fetchOnce = async () => {
        if (disposed || typeof fetch !== 'function') return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          return
        }
        const reqSeq = ++fetchSeq
        const startVersion = snapshotVersion
        try {
          const res = await fetch(resolveEndpoint('deepgemini/status'), {
            credentials: 'same-origin',
            cache: 'no-store',
          })
          if (disposed || reqSeq !== fetchSeq || snapshotVersion !== startVersion) return
          if (!res.ok) {
            if (res.status !== 401 && snapshot) {
              emit({ ...snapshot, online: false, phase: 'offline' })
            }
            return
          }
          const json = await res.json()
          if (disposed || reqSeq !== fetchSeq || snapshotVersion !== startVersion) return
          emit(json)
        } catch {
          if (!disposed && reqSeq === fetchSeq && snapshotVersion === startVersion && snapshot) {
            emit({ ...snapshot, online: false, phase: 'offline' })
          }
        }
      }

      const closeSse = () => {
        sseConnected = false
        if (eventSource) {
          try { eventSource.close() } catch {}
          eventSource = null
        }
      }

      const openSse = () => {
        if (disposed || eventSource || typeof EventSource === 'undefined') return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        try {
          const es = new EventSource(resolveEndpoint('deepgemini/status'), { withCredentials: true })
          eventSource = es
          es.onopen = () => {
            sseConnected = true
          }
          es.onmessage = (ev) => {
            if (disposed || !ev || !ev.data) return
            try {
              const parsed = JSON.parse(ev.data)
              sseConnected = true
              emit(parsed)
            } catch {}
          }
          es.onerror = () => {
            sseConnected = false
            closeSse()
          }
        } catch {
          sseConnected = false
        }
      }

      const onVisibilityChange = () => {
        if (disposed || typeof document === 'undefined') return
        if (document.visibilityState === 'hidden') {
          closeSse()
        } else {
          void fetchOnce()
          openSse()
        }
      }

      const startTransport = () => {
        if (disposed || pollTimer) return
        void fetchOnce()
        openSse()
        pollTimer = setInterval(() => {
          if (!sseConnected) {
            void fetchOnce()
            openSse()
          }
        }, 10000)
        if (pollTimer && typeof pollTimer.unref === 'function') {
          pollTimer.unref()
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibilityChange)
        }
      }

      const pauseTransport = () => {
        closeSse()
        if (pollTimer) {
          clearInterval(pollTimer)
          pollTimer = null
        }
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibilityChange)
        }
      }

      return {
        dispose() {
          disposed = true
          listeners.clear()
          pauseTransport()
        },
        subscribe(fn) {
          if (disposed) return () => {}
          listeners.add(fn)
          if (listeners.size === 1) startTransport()
          return () => {
            listeners.delete(fn)
            if (listeners.size === 0) pauseTransport()
          }
        },
        getSnapshot() {
          return snapshot
        },
        setSelectedProvider(p) {
          lastSelectedProvider = p || null
        },
        isGeminiQuotaClaimable(owner) {
          if (!owner || owner.code !== 'QUOTA' || !snapshot) return false
          const activeProv = lastSelectedProvider || snapshot.defaultProvider
          return activeProv === snapshot.provider || snapshot.quota === 'exhausted'
        },
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const statusStore = createLiveStatusStore()
        ctx.effect(() => () => statusStore.dispose())

        const localeSvc = ctx.get ? ctx.get('locale') : ctx.locale
        let translate = (key, vars) => {
          const lang = (typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')) ? 'zh' : 'en'
          const dict = lang === 'zh' ? ZH_DICT : EN_DICT
          return formatTemplate(dict[key] || EN_DICT[key] || key, vars)
        }

        if (localeSvc && typeof localeSvc.register === 'function' && typeof localeSvc.bind === 'function') {
          ctx.effect(() => {
            const offEn = localeSvc.register('deepgemini', 'en', EN_DICT)
            const offZh = localeSvc.register('deepgemini', 'zh', ZH_DICT)
            return () => {
              if (typeof offZh === 'function') offZh()
              if (typeof offEn === 'function') offEn()
            }
          })
          const bound = localeSvc.bind('deepgemini')
          translate = (key, vars) => formatTemplate(bound(key, vars), vars)
        }

        const subscribeLocale = (localeSvc && typeof localeSvc.subscribe === 'function')
          ? fn => localeSvc.subscribe(fn)
          : null
        const getLocaleSnapshot = (localeSvc && typeof localeSvc.getSnapshot === 'function')
          ? () => localeSvc.getSnapshot()
          : (localeSvc && typeof localeSvc.snapshot === 'function')
              ? () => localeSvc.snapshot()
              : null

        function renderQuotaPools(pools) {
          if (!Array.isArray(pools) || pools.length === 0) {
            return h('div', { className: 'deepgemini-pool-sub' }, translate('dialog.quotaEmpty'))
          }
          return pools.map((pool, idx) => {
            const rem = typeof pool.percentRemaining === 'number' ? pool.percentRemaining : 0
            return h(
              'div',
              { key: `${pool.kind || idx}`, className: 'deepgemini-pool' },
              h(
                'div',
                { className: 'deepgemini-pool-head' },
                h('span', { className: 'deepgemini-pool-name' }, poolLabel(pool, translate)),
                h('span', { className: 'deepgemini-pool-val' }, `${rem}%`),
              ),
              h(
                'div',
                { className: 'deepgemini-bar-track' },
                h('div', {
                  className: 'deepgemini-bar-fill',
                  style: { width: `${Math.max(0, Math.min(100, rem))}%`, background: barColor(rem) },
                }),
              ),
              pool.resetText ? h('div', { className: 'deepgemini-pool-sub' }, pool.resetText) : null,
            )
          })
        }

        function GeminiComposerPill(props) {
          if (subscribeLocale && getLocaleSnapshot) {
            React.useSyncExternalStore(subscribeLocale, getLocaleSnapshot)
          }

          const modelSelection = typeof props.useProjection === 'function'
            ? props.useProjection('modelSelection')
            : undefined
          const themeSnap = typeof props.useTheme === 'function'
            ? props.useTheme(s => s)
            : undefined
          const Portal = typeof props.useDocumentPortal === 'function'
            ? props.useDocumentPortal()
            : null

          const resolvedTheme = resolveColorScheme(themeSnap)

          const [status, setStatus] = React.useState(statusStore.getSnapshot())
          const [viewMode, setViewMode] = React.useState('closed')
          const [modalPhase, setModalPhase] = React.useState('idle')
          const [morphRect, setMorphRect] = React.useState(null)
          const [iframeSrc, setIframeSrc] = React.useState('')
          const [iframeLoaded, setIframeLoaded] = React.useState(false)
          const [fallbackCoords, setFallbackCoords] = React.useState(null)
          const btnRef = React.useRef(null)
          const popRef = React.useRef(null)
          const originRectRef = React.useRef(null)
          const iframeRef = React.useRef(null)
          const animTimerRef = React.useRef(null)
          const rafRef = React.useRef(null)

          const open = viewMode === 'popover'
          const expanded = viewMode === 'expanded'

          const clearAnimHandles = () => {
            if (animTimerRef.current !== null) {
              clearTimeout(animTimerRef.current)
              animTimerRef.current = null
            }
            if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(rafRef.current)
              rafRef.current = null
            }
          }

          React.useEffect(() => () => clearAnimHandles(), [])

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

          const postThemeToIframe = (themeName) => {
            const win = iframeRef.current && iframeRef.current.contentWindow
            if (!win || typeof window === 'undefined' || !window.location) return
            try {
              win.postMessage({ type: 'deepgemini:theme', theme: themeName }, window.location.origin)
            } catch {}
          }

          const startExpand = () => {
            clearAnimHandles()
            const rect = (popRef.current && typeof popRef.current.getBoundingClientRect === 'function')
              ? popRef.current.getBoundingClientRect()
              : (btnRef.current && typeof btnRef.current.getBoundingClientRect === 'function'
                  ? btnRef.current.getBoundingClientRect()
                  : null)
            const btnRect = (btnRef.current && typeof btnRef.current.getBoundingClientRect === 'function')
              ? btnRef.current.getBoundingClientRect()
              : null
            const originRect = rect ? {
              left: Math.round(rect.left),
              top: Math.round(rect.top),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              btnLeft: btnRect ? btnRect.left : null,
              btnTop: btnRect ? btnRect.top : null,
            } : computeTargetModalRect()
            originRectRef.current = originRect
            setMorphRect(originRect)
            setIframeLoaded(false)
            setIframeSrc(resolveEndpoint(`deepgemini/ui/?embed=1&theme=${encodeURIComponent(resolvedTheme)}`))
            setModalPhase('entering')
            setViewMode('expanded')
            if (typeof requestAnimationFrame === 'function') {
              rafRef.current = requestAnimationFrame(() => {
                rafRef.current = requestAnimationFrame(() => {
                  rafRef.current = null
                  setMorphRect(computeTargetModalRect())
                  setModalPhase('open')
                })
              })
            } else {
              setMorphRect(computeTargetModalRect())
              setModalPhase('open')
            }
          }

          const finishModal = (nextMode) => {
            if (viewMode !== 'expanded') return
            clearAnimHandles()
            if (nextMode === 'popover') {
              let targetRect = originRectRef.current
              const btnRect = (btnRef.current && typeof btnRef.current.getBoundingClientRect === 'function')
                ? btnRef.current.getBoundingClientRect()
                : null
              if (targetRect && btnRect && typeof targetRect.btnLeft === 'number' && typeof targetRect.btnTop === 'number') {
                targetRect = {
                  left: Math.round(targetRect.left + (btnRect.left - targetRect.btnLeft)),
                  top: Math.round(targetRect.top + (btnRect.top - targetRect.btnTop)),
                  width: targetRect.width,
                  height: targetRect.height,
                }
              } else if (!targetRect && btnRect) {
                targetRect = {
                  left: Math.round(btnRect.left),
                  top: Math.max(12, Math.round(btnRect.top - 220)),
                  width: 264,
                  height: 210,
                }
              }
              if (targetRect) setMorphRect(targetRect)
              if (!supportsCssAnchor()) {
                const next = measureFallback()
                if (next) setFallbackCoords(next)
              }
            }
            setModalPhase(nextMode === 'popover' ? 'collapsing' : 'closing')
            animTimerRef.current = setTimeout(() => {
              animTimerRef.current = null
              setViewMode(nextMode)
              setModalPhase('idle')
              setIframeLoaded(false)
            }, nextMode === 'popover' ? 260 : 185)
          }

          React.useEffect(() => {
            statusStore.setSelectedProvider(selectedProvider)
          }, [selectedProvider])

          React.useEffect(() => {
            const current = statusStore.getSnapshot()
            if (current) setStatus(current)
            return statusStore.subscribe(next => setStatus(next))
          }, [])

          React.useEffect(() => {
            if (!expanded) return undefined
            postThemeToIframe(resolvedTheme)
            const onKeyDown = (ev) => {
              if (ev.key === 'Escape') finishModal('closed')
            }
            const onMessage = (ev) => {
              if (typeof window === 'undefined' || ev.origin !== window.location.origin) return
              if (ev.data && ev.data.type === 'deepgemini:close') {
                finishModal('closed')
              }
            }
            const onResize = () => {
              if (modalPhase === 'open') setMorphRect(computeTargetModalRect())
            }
            window.addEventListener('keydown', onKeyDown)
            window.addEventListener('message', onMessage)
            window.addEventListener('resize', onResize)
            return () => {
              window.removeEventListener('keydown', onKeyDown)
              window.removeEventListener('message', onMessage)
              window.removeEventListener('resize', onResize)
            }
          }, [expanded, modalPhase, resolvedTheme])

          React.useEffect(() => {
            if (!open) return undefined
            const useAnchor = supportsCssAnchor()
            const updateFallback = () => {
              if (useAnchor) return
              const next = measureFallback()
              if (next) setFallbackCoords(next)
            }
            const onKeyDown = (ev) => {
              if (ev.key === 'Escape') setViewMode('closed')
            }
            const onPointerDown = (ev) => {
              const target = ev.target
              if (btnRef.current && btnRef.current.contains(target)) return
              if (popRef.current && popRef.current.contains(target)) return
              setViewMode('closed')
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
            if (expanded) {
              finishModal('closed')
              return
            }
            if (!open && !supportsCssAnchor()) {
              const next = measureFallback()
              if (next) setFallbackCoords(next)
            }
            setViewMode(prev => (prev === 'popover' ? 'closed' : 'popover'))
          }

          const pillChildren = [
            h('span', { key: 'dot', className: 'deepgemini-dot', style: { background: stateDotColor(status) } }),
          ]
          summaryParts.forEach((part, idx) => {
            if (idx > 0) {
              pillChildren.push(h('span', { key: `sep-${idx}`, className: 'deepgemini-sep', 'aria-hidden': 'true' }, '·'))
            }
            pillChildren.push(h('span', { key: `part-${idx}` }, part))
          })

          const renderPopoverContent = (interactive) => [
            h('div', { key: 'head', className: 'deepgemini-pop-head' },
              h('div', { className: 'deepgemini-pop-head-left' },
                h('span', { className: 'deepgemini-pop-title' }, translate('dialog.heading')),
                status.accountTier ? h('span', { className: 'deepgemini-pop-tier' }, status.accountTier) : null,
              ),
              h('button', {
                type: 'button',
                className: 'deepgemini-icon-btn',
                'data-deepgemini-expand': interactive ? 'true' : undefined,
                tabIndex: interactive ? undefined : -1,
                title: translate('dialog.expand'),
                'aria-label': translate('dialog.expand'),
                onClick: interactive ? startExpand : undefined,
              }, renderSvgIcon('expand')),
            ),
            notice ? h('div', { key: 'notice', className: 'deepgemini-notice', 'data-tone': notice.tone }, notice.text) : null,
            h('div', { key: 'sec', className: 'deepgemini-section' }, renderQuotaPools(pools)),
            hasMeta ? h('dl', { key: 'meta', className: 'deepgemini-meta' },
              status.currentModel ? h('dt', { key: 'model-dt' }, translate('dialog.model')) : null,
              status.currentModel ? h('dd', { key: 'model-dd', title: status.currentModel }, status.currentModel) : null,
              hasTodayTokens ? h('dt', { key: 'today-dt' }, translate('dialog.todayUsage')) : null,
              hasTodayTokens ? h('dd', { key: 'today-dd' }, `${fmtCompactTokens(status.todayTokens)} tokens`) : null,
              status.creditsText ? h('dt', { key: 'credits-dt' }, translate('dialog.credits')) : null,
              status.creditsText ? h('dd', { key: 'credits-dd', title: status.creditsText }, status.creditsText) : null,
            ) : null,
          ]

          const popoverNode = open ? h(
            'div',
            {
              ref: popRef,
              role: 'dialog',
              'aria-label': translate('dialog.heading'),
              className: 'deepgemini-popover',
              'data-fallback': useFallback ? 'true' : undefined,
              style: useFallback ? { left: `${fallbackCoords.left}px`, bottom: `${fallbackCoords.bottom}px` } : undefined,
            },
            ...renderPopoverContent(true),
          ) : null

          const activeModalRect = morphRect || computeTargetModalRect()
          const modalWindowStyle = {
            left: `${activeModalRect.left}px`,
            top: `${activeModalRect.top}px`,
            width: `${activeModalRect.width}px`,
            height: `${activeModalRect.height}px`,
          }

          const modalNode = expanded ? h('div', {
            className: 'deepgemini-modal-layer',
            'data-deepgemini-modal': 'true',
            'data-phase': modalPhase,
          },
            h('div', {
              className: 'deepgemini-modal-backdrop',
              'data-phase': modalPhase,
              onMouseDown: (ev) => {
                if (ev.target === ev.currentTarget) finishModal('closed')
              },
            }),
            h('div', {
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': translate('modal.title'),
              className: 'deepgemini-modal-window',
              'data-phase': modalPhase,
              style: modalWindowStyle,
            },
              h('div', { className: 'deepgemini-morph-summary', 'aria-hidden': 'true' }, ...renderPopoverContent(false)),
              h('div', { className: 'deepgemini-modal-content' },
                h('div', { className: 'deepgemini-modal-bar' },
                  h('div', { className: 'deepgemini-modal-bar-left' },
                    h('span', { className: 'deepgemini-dot', style: { background: stateDotColor(status) } }),
                    h('span', null, translate('modal.title')),
                    status.accountTier ? h('span', { className: 'deepgemini-pop-tier' }, status.accountTier) : null,
                  ),
                  h('div', { className: 'deepgemini-modal-bar-actions' },
                    h('button', {
                      type: 'button',
                      className: 'deepgemini-icon-btn',
                      'data-deepgemini-collapse': 'true',
                      title: translate('modal.collapse'),
                      'aria-label': translate('modal.collapse'),
                      onClick: () => finishModal('popover'),
                    }, renderSvgIcon('collapse')),
                    h('button', {
                      type: 'button',
                      className: 'deepgemini-icon-btn',
                      'data-deepgemini-close': 'true',
                      title: translate('modal.close'),
                      'aria-label': translate('modal.close'),
                      onClick: () => finishModal('closed'),
                    }, renderSvgIcon('close')),
                  ),
                ),
                h('div', { className: 'deepgemini-modal-body' },
                  h('iframe', {
                    ref: iframeRef,
                    src: iframeSrc,
                    title: translate('modal.title'),
                    className: 'deepgemini-modal-iframe',
                    'data-loaded': iframeLoaded ? 'true' : 'false',
                    onLoad: () => {
                      setIframeLoaded(true)
                      postThemeToIframe(resolvedTheme)
                    },
                  }),
                ),
              ),
            ),
          ) : null

          const activeOverlay = expanded ? modalNode : popoverNode

          return h(
            'span',
            { className: 'deepgemini-dock-anchor', 'data-composer-stat': 'deepgemini-status' },
            h('style', null, STYLES),
            h(
              'button',
              {
                ref: btnRef,
                type: 'button',
                className: 'deepgemini-dock-pill',
                'aria-haspopup': 'dialog',
                'aria-expanded': open || expanded,
                title: translate('pill.title'),
                onClick: onToggle,
              },
              ...pillChildren,
            ),
            activeOverlay ? (Portal ? h(Portal, null, activeOverlay) : activeOverlay) : null,
          )
        }

        function GeminiQuotaNotice(props) {
          if (subscribeLocale && getLocaleSnapshot) {
            React.useSyncExternalStore(subscribeLocale, getLocaleSnapshot)
          }
          const [status, setStatus] = React.useState(statusStore.getSnapshot())
          React.useEffect(() => statusStore.subscribe(next => setStatus(next)), [])

          const matched = props && props.matched ? props.matched : props
          const dismiss = matched && typeof matched.dismiss === 'function' ? matched.dismiss : () => {}
          const keepOpen = matched && typeof matched.keepOpen === 'function' ? matched.keepOpen : null
          const fallbackMsg = (matched && matched.message) || translate('dialog.noticeExhausted')

          React.useEffect(() => {
            const release = keepOpen ? keepOpen() : null
            const timer = setTimeout(() => {
              dismiss()
            }, 12000)
            if (timer && typeof timer.unref === 'function') timer.unref()
            return () => {
              clearTimeout(timer)
              if (typeof release === 'function') release()
            }
          }, [dismiss, keepOpen])

          const pools = (status && Array.isArray(status.quotaPools)) ? status.quotaPools : []
          const detailText = (status && status.message) || fallbackMsg

          return h(
            'div',
            {
              role: 'alert',
              className: 'deepgemini-quota-overlay',
              'data-deepgemini-quota-notice': 'true',
            },
            h('style', null, STYLES),
            h(
              'div',
              { className: 'deepgemini-pop-head' },
              h('span', { className: 'deepgemini-pop-title' }, translate('quotaToast.heading')),
              h(
                'div',
                { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                status && status.accountTier
                  ? h('span', { className: 'deepgemini-pop-tier' }, status.accountTier)
                  : null,
                h(
                  'button',
                  { type: 'button', className: 'deepgemini-quota-close', onClick: dismiss },
                  translate('quotaToast.dismiss'),
                ),
              ),
            ),
            h('div', { className: 'deepgemini-notice', 'data-tone': 'error' }, detailText),
            pools.length > 0
              ? h('div', { className: 'deepgemini-section' }, renderQuotaPools(pools))
              : null,
            status && status.creditsText
              ? h(
                  'dl',
                  { className: 'deepgemini-meta' },
                  h('dt', null, translate('dialog.credits')),
                  h('dd', { title: status.creditsText }, status.creditsText),
                )
              : null,
          )
        }

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'deepgemini-status', order: 10 },
            GeminiComposerPill,
          ),
        )

        ctx.slots.inject('shell.quota-notice', () =>
          ctx.slots.register(
            {
              name: 'shell.quota-notice',
              id: 'deepgemini-quota-notice',
              order: 20,
              select(owner) {
                return statusStore.isGeminiQuotaClaimable(owner) ? owner : null
              },
            },
            GeminiQuotaNotice,
          ),
        )
      },
    }
  },
})
