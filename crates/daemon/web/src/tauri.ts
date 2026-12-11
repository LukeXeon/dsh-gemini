import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type { MouseEvent as ReactMouseEvent } from 'react'

export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  )
}

function resolveInvokeEndpoint(): string {
  try {
    return new URL('../api/invoke', window.location.href).toString()
  } catch {
    return '/dsh-gemini/api/invoke'
  }
}

export async function invokeCommand<T = unknown>(
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  if (isTauriRuntime()) {
    return await invoke<T>(cmd, args)
  }

  const res = await fetch(resolveInvokeEndpoint(), {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd, args }),
  })
  const text = await res.text()
  let parsed: { ok?: boolean; result?: T; error?: string } | null = null
  if (text) {
    try {
      parsed = JSON.parse(text) as { ok?: boolean; result?: T; error?: string }
    } catch {
      parsed = null
    }
  }
  if (!res.ok || (parsed && parsed.ok === false)) {
    throw new Error(parsed?.error || `HTTP ${res.status}`)
  }
  return (parsed && 'result' in parsed ? parsed.result : parsed) as T
}

export function startWindowDragIfEligible(e: ReactMouseEvent<HTMLElement>): void {
  if (!isTauriRuntime()) return
  if (e.button !== 0 || e.detail > 1) return
  const target = e.target as HTMLElement | null
  if (!target?.closest('[data-drag-area]')) return
  if (target.closest('button, a, input, select, textarea, summary, [data-no-drag]')) return
  e.preventDefault()
  getCurrentWindow().startDragging().catch(() => undefined)
}
