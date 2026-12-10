import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type { MouseEvent as ReactMouseEvent } from 'react'

export async function invokeCommand<T = unknown>(
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  return await invoke<T>(cmd, args)
}

export function startWindowDragIfEligible(e: ReactMouseEvent<HTMLElement>): void {
  if (e.button !== 0 || e.detail > 1) return
  const target = e.target as HTMLElement | null
  if (!target?.closest('[data-drag-area]')) return
  if (target.closest('button, a, input, select, textarea, summary, [data-no-drag]')) return
  e.preventDefault()
  getCurrentWindow().startDragging().catch(() => undefined)
}
