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

    function postJson(path, body) {
      return fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : '{}',
      });
    }

    function GeminiPermissionGate() {
      const [status, setStatus] = useState(null);
      const [collapsed, setCollapsed] = useState(false);
      const [busy, setBusy] = useState(false);
      const [notice, setNotice] = useState('');
      const lastPhaseRef = useRef(null);

      const poll = useCallback(async (signal) => {
        try {
          const res = await fetch('api/dsh-gemini.status', { signal, cache: 'no-store' });
          if (!res.ok) return null;
          const data = await res.json();
          setStatus(data);
          // Re-expand automatically if a new blocking phase appears.
          if (data.phase !== lastPhaseRef.current) {
            if (BLOCKING_PHASES.has(data.phase)) {
              setCollapsed(false);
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
            schedule(4000);
            return;
          }
          controller = new AbortController();
          const data = await poll(controller.signal);
          if (disposed) return;
          const phase = data?.phase;
          const nextMs = phase === 'ready' ? 12000 : 2000;
          schedule(nextMs);
        };

        const onVisibility = () => {
          if (!document.hidden && !disposed) {
            void tick();
          }
        };

        document.addEventListener('visibilitychange', onVisibility);
        void tick();

        return () => {
          disposed = true;
          if (timer) clearTimeout(timer);
          if (controller) controller.abort();
          document.removeEventListener('visibilitychange', onVisibility);
        };
      }, [poll]);

      if (!status || !BLOCKING_PHASES.has(status.phase)) {
        return null;
      }

      const runAction = async (fn, successMsg) => {
        setBusy(true);
        setNotice('');
        try {
          await fn();
          if (successMsg) setNotice(successMsg);
          await poll();
        } catch (err) {
          setNotice(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      };

      const meta = (() => {
        switch (status.phase) {
          case 'needsAccessibility':
            return {
              badge: '权限',
              accent: '#d97706',
              pillText: 'Gemini 需要“辅助功能”权限',
              title: '需要开启 macOS“辅助功能”权限',
              body: '请在「系统设置 › 隐私与安全性 › 辅助功能」中打开运行守护进程的终端或 dsh-gemini-daemon 的开关。授权后会自动恢复，无需重启。',
              actions: [
                {
                  label: '打开系统设置',
                  primary: true,
                  onClick: () => runAction(
                    () => postJson('api/dsh-gemini.accessibility.open'),
                    '已打开系统设置，勾选授权后将自动检测生效。',
                  ),
                },
                {
                  label: '重新检测',
                  primary: false,
                  onClick: () => runAction(() => poll()),
                },
              ],
            };
          case 'geminiMissing':
            return {
              badge: '未安装',
              accent: '#dc2626',
              pillText: '未找到 Gemini 桌面版',
              title: '未找到 Gemini 桌面版',
              body: '请先安装 macOS 版 Gemini.app 并登录支持任务模式的 Google 账号，安装完成后这里会自动继续。',
              actions: [
                {
                  label: '重新检测',
                  primary: true,
                  onClick: () => runAction(() => poll()),
                },
              ],
            };
          case 'needsLogin':
            return {
              badge: '登录',
              accent: '#2563eb',
              pillText: 'Gemini 尚未登录',
              title: 'Gemini 桌面版尚未登录',
              body: '请先显示 Gemini 窗口并登录你的 Google 账号（需可用任务模式的套餐）。登录完成后点击“我已登录”，窗口会自动重新隐藏。',
              actions: [
                {
                  label: '显示 Gemini 窗口',
                  primary: true,
                  onClick: () => runAction(() => postJson('api/dsh-gemini.window', { show: true })),
                },
                {
                  label: '我已登录',
                  primary: false,
                  onClick: () => runAction(async () => {
                    await postJson('api/dsh-gemini.window', { show: false });
                    await postJson('api/dsh-gemini.restart');
                  }, '正在重新连接 Gemini…'),
                },
              ],
            };
          case 'daemonOffline':
            return {
              badge: '离线',
              accent: '#dc2626',
              pillText: 'dsh-gemini 守护进程未运行',
              title: 'dsh-gemini 守护进程未运行',
              body: '无法连接到本地 dsh-gemini-daemon（127.0.0.1:41936）。请运行 ./scripts/start.sh 或 ./scripts/restart-daemon.sh 后重试。',
              actions: [
                {
                  label: '重试连接',
                  primary: true,
                  onClick: () => runAction(() => poll()),
                },
              ],
            };
          default:
            return {
              badge: '异常',
              accent: '#dc2626',
              pillText: '无法驱动 Gemini 桌面版',
              title: '无法驱动 Gemini 桌面版',
              body: status.message || '未知错误，可尝试重启 Gemini 或显示窗口检查状态。',
              actions: [
                {
                  label: '重启 Gemini',
                  primary: true,
                  onClick: () => runAction(() => postJson('api/dsh-gemini.restart'), '已触发 Gemini 重启…'),
                },
                {
                  label: '显示 Gemini 窗口',
                  primary: false,
                  onClick: () => runAction(() => postJson('api/dsh-gemini.window', { show: true })),
                },
              ],
            };
        }
      })();

      if (collapsed) {
        return h('div', {
          style: {
            position: 'fixed',
            right: '16px',
            bottom: '16px',
            zIndex: 60,
            pointerEvents: 'auto',
          },
        }, h('button', {
          type: 'button',
          onClick: () => setCollapsed(false),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '8px',
            padding: '8px 12px',
            borderRadius: '999px',
            border: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.28))',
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
              background: meta.accent,
              flexShrink: 0,
            },
          }),
          meta.pillText,
        ));
      }

      return h('div', {
        role: 'dialog',
        'aria-label': meta.title,
        style: {
          position: 'fixed',
          right: '20px',
          bottom: '20px',
          width: '360px',
          maxWidth: 'calc(100vw - 32px)',
          zIndex: 60,
          pointerEvents: 'auto',
          borderRadius: '14px',
          border: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.28))',
          background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
          color: 'var(--dsw-alias-label-primary, #111827)',
          boxShadow: '0 12px 32px rgba(0,0,0,0.18)',
          padding: '16px',
          fontFamily: 'inherit',
        },
      },
        h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            marginBottom: '8px',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('span', {
              style: {
                fontSize: '11px',
                fontWeight: 600,
                padding: '2px 7px',
                borderRadius: '999px',
                background: meta.accent,
                color: '#ffffff',
              },
            }, meta.badge),
            h('span', { style: { fontSize: '14px', fontWeight: 600 } }, meta.title),
          ),
          h('button', {
            type: 'button',
            onClick: () => setCollapsed(true),
            title: '收起提示',
            style: {
              border: 'none',
              background: 'transparent',
              color: 'var(--dsw-alias-label-secondary, #6b7280)',
              fontSize: '12px',
              cursor: 'pointer',
              padding: '2px 6px',
              borderRadius: '6px',
            },
          }, '收起'),
        ),
        h('div', {
          style: {
            fontSize: '12.5px',
            lineHeight: 1.55,
            color: 'var(--dsw-alias-label-secondary, #4b5563)',
            marginBottom: notice ? '8px' : '12px',
            wordBreak: 'break-word',
          },
        }, meta.body),
        notice ? h('div', {
          style: {
            fontSize: '12px',
            color: meta.accent,
            marginBottom: '10px',
          },
        }, notice) : null,
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
          meta.actions.map((act) => h('button', {
            key: act.label,
            type: 'button',
            disabled: busy,
            onClick: act.onClick,
            style: {
              padding: '6px 12px',
              borderRadius: '8px',
              fontSize: '12.5px',
              fontWeight: 500,
              cursor: busy ? 'wait' : 'pointer',
              opacity: busy ? 0.65 : 1,
              border: act.primary
                ? 'none'
                : '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.3))',
              background: act.primary
                ? meta.accent
                : 'var(--dsw-alias-bg-layer-2, transparent)',
              color: act.primary
                ? '#ffffff'
                : 'var(--dsw-alias-label-primary, #111827)',
            },
          }, act.label)),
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
        }, GeminiPermissionGate));
      },
    };
  },
});
