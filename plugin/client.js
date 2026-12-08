window.__ModuleLoader__.load({
  id: '@dsh-gemini/plugin',
  factory(require) {
    const React = require('react');
    const { useEffect, useState, useCallback, useRef } = React;
    const h = React.createElement;

    const BLOCKING_PHASES = new Set([
      'needsAccessibility',
      'geminiMissing',
      'needsLogin',
      'error',
      'daemonOffline',
    ]);

    const PHASE_META = {
      ready: { label: '就绪', color: '#16a34a' },
      starting: { label: '启动中', color: '#2563eb' },
      launching: { label: '拉起 Gemini', color: '#2563eb' },
      needsAccessibility: { label: '需要辅助功能权限', color: '#d97706' },
      geminiMissing: { label: '未安装 Gemini', color: '#dc2626' },
      needsLogin: { label: '未登录 Gemini', color: '#2563eb' },
      daemonOffline: { label: '守护进程离线', color: '#dc2626' },
      error: { label: '驱动异常', color: '#dc2626' },
    };

    async function postJson(path, body) {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : '{}',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      return data;
    }

    function GeminiControlPanel() {
      const [status, setStatus] = useState(null);
      const [open, setOpen] = useState(false);
      const [busyAction, setBusyAction] = useState('');
      const [notice, setNotice] = useState('');
      const [selftestItems, setSelftestItems] = useState(null);
      const lastPhaseRef = useRef(null);

      const poll = useCallback(async (signal) => {
        try {
          const res = await fetch('api/dsh-gemini.status', { signal, cache: 'no-store' });
          if (!res.ok) return null;
          const data = await res.json();
          setStatus(data);
          if (Array.isArray(data.selftest) && data.selftest.length > 0) {
            setSelftestItems((prev) => prev ?? data.selftest);
          }
          if (data.phase !== lastPhaseRef.current) {
            if (BLOCKING_PHASES.has(data.phase)) {
              setOpen(true);
              setNotice('');
            }
            lastPhaseRef.current = data.phase;
          }
          return data;
        } catch {
          return null;
        }
      }, []);

      useEffect(() => {
        let disposed = false;
        let timer = null;
        let controller = null;

        const schedule = (delayMs) => {
          if (disposed) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(tick, delayMs);
        };

        const tick = async () => {
          if (disposed) return;
          if (document.hidden) {
            schedule(5000);
            return;
          }
          controller = new AbortController();
          const data = await poll(controller.signal);
          if (disposed) return;
          const phase = data?.phase;
          const nextMs = phase === 'ready' ? (open ? 3000 : 8000) : 2000;
          schedule(nextMs);
        };

        const onVisibility = () => {
          if (!document.hidden && !disposed) void tick();
        };

        document.addEventListener('visibilitychange', onVisibility);
        void tick();

        return () => {
          disposed = true;
          if (timer) clearTimeout(timer);
          if (controller) controller.abort();
          document.removeEventListener('visibilitychange', onVisibility);
        };
      }, [poll, open]);

      const runAction = async (key, fn, successMsg) => {
        setBusyAction(key);
        setNotice('');
        try {
          const out = await fn();
          if (successMsg) setNotice(typeof successMsg === 'function' ? successMsg(out) : successMsg);
          await poll();
        } catch (err) {
          setNotice(`操作失败：${err instanceof Error ? err.message : String(err)}`);
        } finally {
          setBusyAction('');
        }
      };

      const phase = status?.phase || 'starting';
      const meta = PHASE_META[phase] || { label: phase, color: '#6b7280' };
      const isBlocking = BLOCKING_PHASES.has(phase);
      const showWindow = Boolean(status?.showWindow);
      const mcp = status?.mcp;
      const tokenUsage = status?.tokenUsage;
      const fmtTok = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));

      const btnStyle = (primary, accent) => ({
        padding: '6px 11px',
        borderRadius: '8px',
        fontSize: '12px',
        fontWeight: 500,
        cursor: busyAction ? 'wait' : 'pointer',
        opacity: busyAction ? 0.65 : 1,
        border: primary
          ? 'none'
          : '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.3))',
        background: primary
          ? (accent || '#2563eb')
          : 'var(--dsw-alias-bg-layer-2, transparent)',
        color: primary
          ? '#ffffff'
          : 'var(--dsw-alias-label-primary, #111827)',
        transition: 'opacity 120ms ease',
      });

      const kvRow = (label, value, dotColor) => h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          fontSize: '12px',
          padding: '3px 0',
        },
      },
        h('span', { style: { color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, label),
        h('span', {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            color: 'var(--dsw-alias-label-primary, #111827)',
            fontWeight: 500,
            textAlign: 'right',
          },
        },
          dotColor ? h('span', {
            style: {
              width: '7px',
              height: '7px',
              borderRadius: '50%',
              background: dotColor,
              flexShrink: 0,
            },
          }) : null,
          value,
        ),
      );

      const pill = h('button', {
        type: 'button',
        onClick: () => setOpen((v) => !v),
        title: '打开 Gemini 控制面板',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '8px',
          padding: '7px 12px',
          borderRadius: '999px',
          border: `1px solid ${isBlocking ? meta.color : 'var(--dsw-alias-border-default, rgba(127,127,127,0.28))'}`,
          background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
          color: 'var(--dsw-alias-label-primary, #111827)',
          boxShadow: '0 6px 20px rgba(0,0,0,0.14)',
          fontSize: '12px',
          fontWeight: 500,
          cursor: 'pointer',
        },
      },
        h('span', {
          style: {
            width: '8px',
            height: '8px',
            borderRadius: '50%',
            background: meta.color,
            flexShrink: 0,
          },
        }),
        h('span', null, phase === 'ready'
          ? `Gemini · ${status?.currentModel || '就绪'}${showWindow ? '（窗口已显示）' : ''}`
          : `Gemini · ${meta.label}`),
      );

      if (!open) {
        return h('div', {
          style: {
            position: 'fixed',
            right: '16px',
            bottom: '16px',
            zIndex: 60,
            pointerEvents: 'auto',
          },
        }, pill);
      }

      const blockingBanner = (() => {
        if (!isBlocking) return null;
        if (phase === 'needsAccessibility') {
          return h('div', {
            style: {
              padding: '10px 12px',
              borderRadius: '10px',
              background: 'rgba(217, 119, 6, 0.12)',
              border: '1px solid rgba(217, 119, 6, 0.35)',
              marginBottom: '12px',
            },
          },
            h('div', { style: { fontSize: '12.5px', fontWeight: 600, marginBottom: '4px', color: '#d97706' } },
              '需要开启 macOS“辅助功能”权限'),
            h('div', { style: { fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary, #4b5563)', marginBottom: '8px' } },
              '请在「系统设置 › 隐私与安全性 › 辅助功能」中打开运行守护进程的终端或 dsh-gemini-daemon 的开关，授权后会自动继续。'),
            h('button', {
              type: 'button',
              disabled: Boolean(busyAction),
              onClick: () => runAction(
                'accessibility',
                () => postJson('api/dsh-gemini.accessibility.open'),
                '已打开系统设置，勾选授权后将自动检测生效。',
              ),
              style: btnStyle(true, '#d97706'),
            }, '打开系统设置'),
          );
        }
        if (phase === 'needsLogin') {
          return h('div', {
            style: {
              padding: '10px 12px',
              borderRadius: '10px',
              background: 'rgba(37, 99, 235, 0.10)',
              border: '1px solid rgba(37, 99, 235, 0.3)',
              marginBottom: '12px',
            },
          },
            h('div', { style: { fontSize: '12.5px', fontWeight: 600, marginBottom: '4px', color: '#2563eb' } },
              'Gemini 桌面版尚未登录'),
            h('div', { style: { fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary, #4b5563)', marginBottom: '8px' } },
              '请点击“显示 Gemini 窗口”登录 Google 账号（需支持任务模式），完成后点击“我已登录”。'),
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
              h('button', {
                type: 'button',
                disabled: Boolean(busyAction),
                onClick: () => runAction('show', () => postJson('api/dsh-gemini.window', { show: true })),
                style: btnStyle(true, '#2563eb'),
              }, '显示 Gemini 窗口'),
              h('button', {
                type: 'button',
                disabled: Boolean(busyAction),
                onClick: () => runAction('loggedIn', async () => {
                  await postJson('api/dsh-gemini.window', { show: false });
                  await postJson('api/dsh-gemini.restart');
                }, '已隐藏窗口并重新连接 Gemini…'),
                style: btnStyle(false),
              }, '我已登录'),
            ),
          );
        }
        if (phase === 'geminiMissing') {
          return h('div', {
            style: {
              padding: '10px 12px',
              borderRadius: '10px',
              background: 'rgba(220, 38, 38, 0.10)',
              border: '1px solid rgba(220, 38, 38, 0.3)',
              marginBottom: '12px',
              fontSize: '12px',
              lineHeight: 1.5,
            },
          }, '未检测到 macOS 版 Gemini.app，请先安装并登录支持任务模式的账号。');
        }
        if (phase === 'daemonOffline') {
          return h('div', {
            style: {
              padding: '10px 12px',
              borderRadius: '10px',
              background: 'rgba(220, 38, 38, 0.10)',
              border: '1px solid rgba(220, 38, 38, 0.3)',
              marginBottom: '12px',
              fontSize: '12px',
              lineHeight: 1.5,
            },
          }, '未连接到本地 dsh-gemini-daemon（127.0.0.1:41936），请运行 ./scripts/start.sh 或 ./scripts/restart-daemon.sh。');
        }
        return h('div', {
          style: {
            padding: '10px 12px',
            borderRadius: '10px',
            background: 'rgba(220, 38, 38, 0.10)',
            border: '1px solid rgba(220, 38, 38, 0.3)',
            marginBottom: '12px',
            fontSize: '12px',
            lineHeight: 1.5,
            wordBreak: 'break-word',
          },
        }, status?.message || '驱动异常，可尝试重启 Gemini 或运行自检。');
      })();

      return h('div', {
        role: 'dialog',
        'aria-label': 'Gemini 控制面板',
        style: {
          position: 'fixed',
          right: '16px',
          bottom: '16px',
          width: '370px',
          maxWidth: 'calc(100vw - 32px)',
          maxHeight: 'calc(100vh - 80px)',
          overflowY: 'auto',
          zIndex: 60,
          pointerEvents: 'auto',
          borderRadius: '14px',
          border: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.28))',
          background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
          color: 'var(--dsw-alias-label-primary, #111827)',
          boxShadow: '0 14px 36px rgba(0,0,0,0.20)',
          padding: '14px 16px',
          fontFamily: 'inherit',
        },
      },
        h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: '10px',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('span', {
              style: {
                width: '9px',
                height: '9px',
                borderRadius: '50%',
                background: meta.color,
              },
            }),
            h('span', { style: { fontSize: '14px', fontWeight: 600 } }, 'Gemini 控制面板'),
            h('span', {
              style: {
                fontSize: '11px',
                padding: '1px 7px',
                borderRadius: '999px',
                background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.12))',
                color: meta.color,
                fontWeight: 600,
              },
            }, meta.label),
          ),
          h('button', {
            type: 'button',
            onClick: () => setOpen(false),
            style: {
              border: 'none',
              background: 'transparent',
              color: 'var(--dsw-alias-label-secondary, #6b7280)',
              fontSize: '12px',
              cursor: 'pointer',
              padding: '2px 6px',
            },
          }, '收起'),
        ),

        blockingBanner,

        h('div', {
          style: {
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: '8px',
            marginBottom: '12px',
          },
        },
          h('button', {
            type: 'button',
            disabled: Boolean(busyAction) || phase === 'daemonOffline',
            onClick: () => runAction(
              'window',
              () => postJson('api/dsh-gemini.window', { show: !showWindow }),
              !showWindow ? '已显示 Gemini 窗口' : '已隐藏 Gemini 窗口（1px 停放）',
            ),
            style: btnStyle(true, showWindow ? '#475569' : '#2563eb'),
          }, showWindow ? '隐藏 Gemini 窗口' : '显示 Gemini 窗口'),
          h('button', {
            type: 'button',
            disabled: Boolean(busyAction) || phase === 'daemonOffline',
            onClick: () => runAction(
              'restart',
              () => postJson('api/dsh-gemini.restart'),
              '已触发 Gemini 重启（重新加载 MCP 工具）',
            ),
            style: btnStyle(false),
          }, busyAction === 'restart' ? '重启中…' : '重启 Gemini'),
          h('button', {
            type: 'button',
            disabled: Boolean(busyAction) || phase === 'daemonOffline',
            onClick: () => runAction(
              'models',
              () => postJson('api/dsh-gemini.models.refresh'),
              (r) => `已刷新模型列表（${(r.models || []).length} 个）`,
            ),
            style: btnStyle(false),
          }, busyAction === 'models' ? '刷新中…' : '刷新模型列表'),
          h('button', {
            type: 'button',
            disabled: Boolean(busyAction) || phase === 'daemonOffline',
            onClick: () => runAction(
              'selftest',
              async () => {
                const r = await postJson('api/dsh-gemini.selftest');
                setSelftestItems(r.items || []);
                return r;
              },
              (r) => {
                const items = r.items || [];
                const pass = items.filter((i) => i.ok).length;
                return `自检完成：${pass}/${items.length} 项通过`;
              },
            ),
            style: btnStyle(false),
          }, busyAction === 'selftest' ? '自检中…' : '运行自检'),
        ),

        notice ? h('div', {
          style: {
            fontSize: '12px',
            color: notice.startsWith('操作失败') ? '#dc2626' : '#2563eb',
            marginBottom: '10px',
            wordBreak: 'break-word',
          },
        }, notice) : null,

        h('div', {
          style: {
            borderTop: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.2))',
            paddingTop: '10px',
            marginBottom: '10px',
          },
        },
          kvRow('辅助功能权限', status?.axTrusted ? '已授权' : '未授权', status?.axTrusted ? '#16a34a' : '#d97706'),
          kvRow('窗口状态', showWindow ? '已显示' : '已隐藏（1px 防闪烁停放）'),
          kvRow('当前模型', status?.currentModel || '未获取'),
          kvRow('任务模式 / 额度', `${status?.taskModeAvailable === true ? '可用' : status?.taskModeAvailable === false ? '不可用' : '未知'} · ${status?.quota || 'unknown'}`),
          kvRow('Gemini 版本 / 语言', `${status?.version || '未知'} · ${status?.uiLanguage || '-'}`),
          kvRow(
            'MCP 桥接',
            mcp
              ? `${mcp.clientConnected ? '已连通' : '待连接'} · ${mcp.toolCount} 工具 · ${mcp.totalCalls} 次调用${mcp.failedCalls ? `（${mcp.failedCalls} 失败）` : ''}`
              : '未知',
            mcp?.clientConnected ? '#16a34a' : '#d97706',
          ),
          kvRow(
            'Token 估算',
            tokenUsage && tokenUsage.turns > 0
              ? `入 ${fmtTok(tokenUsage.totalInputTokens + tokenUsage.totalCacheReadTokens)} · 出 ${fmtTok(tokenUsage.totalOutputTokens)} · 共 ${fmtTok(tokenUsage.totalTokens)}`
              : '暂无记录（ai-tokenizer）',
          ),
        ),

        Array.isArray(mcp?.recentCalls) && mcp.recentCalls.length > 0 ? h('div', {
          style: {
            borderTop: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.2))',
            paddingTop: '8px',
            marginBottom: '10px',
          },
        },
          h('div', { style: { fontSize: '11.5px', fontWeight: 600, marginBottom: '6px', color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, `最近工具调用（${mcp.recentCalls.length}）`),
          h('div', { style: { maxHeight: '130px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '4px' } },
            mcp.recentCalls.slice(0, 10).map((c, idx) => h('div', {
              key: `${c.timestamp}-${idx}`,
              style: {
                fontSize: '11px',
                padding: '4px 6px',
                borderRadius: '6px',
                background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08))',
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
              },
            },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '6px' } },
                h('span', { style: { fontWeight: 600, color: c.ok ? 'var(--dsw-alias-label-primary, #111827)' : '#dc2626' } },
                  `${c.ok ? '✓' : '✗'} ${c.toolName}`),
                h('span', { style: { color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, `${c.durationMs}ms`),
              ),
              c.argsSummary ? h('div', {
                style: {
                  color: 'var(--dsw-alias-label-secondary, #6b7280)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              }, c.argsSummary) : null,
              c.error ? h('div', { style: { color: '#dc2626', wordBreak: 'break-word' } }, c.error) : null,
            )),
          ),
        ) : null,

        Array.isArray(status?.models) && status.models.length > 0 ? h('div', {
          style: {
            display: 'flex',
            flexWrap: 'wrap',
            gap: '6px',
            marginBottom: '10px',
          },
        }, status.models.map((m) => h('span', {
          key: m,
          style: {
            fontSize: '11px',
            padding: '2px 8px',
            borderRadius: '999px',
            border: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.25))',
            background: m === status.currentModel ? 'rgba(37, 99, 235, 0.12)' : 'transparent',
            color: m === status.currentModel ? '#2563eb' : 'var(--dsw-alias-label-secondary, #6b7280)',
          },
        }, m))) : null,

        Array.isArray(selftestItems) && selftestItems.length > 0 ? h('div', {
          style: {
            borderTop: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.2))',
            paddingTop: '8px',
            marginBottom: '10px',
          },
        },
          h('div', { style: { fontSize: '11.5px', fontWeight: 600, marginBottom: '6px', color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, '自检结果'),
          selftestItems.map((item) => h('div', {
            key: item.name,
            style: {
              display: 'flex',
              justifyContent: 'space-between',
              gap: '8px',
              fontSize: '11.5px',
              padding: '2px 0',
            },
          },
            h('span', null, `${item.ok ? '✓' : '✗'} ${item.name}`),
            h('span', { style: { color: item.ok ? '#16a34a' : '#dc2626', textAlign: 'right' } }, item.detail),
          )),
        ) : null,

        h('div', {
          style: {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            borderTop: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.2))',
            paddingTop: '8px',
          },
        },
          h('button', {
            type: 'button',
            disabled: Boolean(busyAction) || phase === 'daemonOffline',
            onClick: () => runAction('accessibility', () => postJson('api/dsh-gemini.accessibility.open'), '已打开系统辅助功能设置'),
            style: {
              border: 'none',
              background: 'transparent',
              color: 'var(--dsw-alias-label-secondary, #6b7280)',
              fontSize: '11.5px',
              cursor: 'pointer',
              padding: 0,
              textDecoration: 'underline',
            },
          }, '系统辅助功能设置'),
          h('button', {
            type: 'button',
            disabled: Boolean(busyAction),
            onClick: () => runAction('refresh', () => poll(), '状态已刷新'),
            style: {
              border: 'none',
              background: 'transparent',
              color: 'var(--dsw-alias-label-secondary, #6b7280)',
              fontSize: '11.5px',
              cursor: 'pointer',
              padding: 0,
            },
          }, '刷新状态'),
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-gemini-gate',
          order: 80,
        }, GeminiControlPanel));
      },
    };
  },
});
