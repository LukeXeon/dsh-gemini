import type { MouseEvent as ReactMouseEvent } from 'react'

interface TauriGlobal {
  core?: {
    invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>
  }
  window?: {
    getCurrentWindow?: () => {
      startDragging?: () => Promise<void>
    }
  }
}

declare global {
  interface Window {
    __TAURI__?: TauriGlobal
  }
}

export async function invokeCommand<T = unknown>(
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const fn = window.__TAURI__?.core?.invoke
  if (typeof fn !== 'function') {
    throw new Error('Tauri IPC runtime unavailable')
  }
  return await fn<T>(cmd, args)
}

export function startWindowDragIfEligible(e: ReactMouseEvent<HTMLElement>): void {
  if (e.button !== 0 || e.detail > 1) return
  const target = e.target as HTMLElement | null
  if (!target?.closest('[data-drag-area]')) return
  if (target.closest('button, a, input, select, textarea, summary, [data-no-drag]')) return
  const win = window.__TAURI__?.window?.getCurrentWindow?.()
  if (win && typeof win.startDragging === 'function') {
    e.preventDefault()
    win.startDragging().catch(() => undefined)
  }
}
