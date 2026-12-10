import type { SessionLike, SessionTitleServiceLike } from './dsh-types.js'
import { isGeminiReplayState } from './adapter.js'

const MAX_SESSION_TITLE_UTF8_BYTES = 80
const syncedTitlesBySession = new WeakMap<SessionLike, Set<string>>()

function markTitleSynced(session: SessionLike, title: string): void {
  let set = syncedTitlesBySession.get(session)
  if (!set) {
    set = new Set()
    syncedTitlesBySession.set(session, set)
  }
  set.add(title)
}

export function extractChatIdFromSessionEvents(session: SessionLike | undefined, sid: string): string | undefined {
  const events = session?.snapshotEvents?.()
  if (!Array.isArray(events)) return undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (!ev || ev.type !== 'assistant/message' || !ev.data || typeof ev.data !== 'object') continue
    const dataObj = ev.data as Record<string, unknown>
    const msgObj = (dataObj.message && typeof dataObj.message === 'object')
      ? dataObj.message as Record<string, unknown>
      : dataObj
    const sourceObj = (msgObj.source && typeof msgObj.source === 'object')
      ? msgObj.source as Record<string, unknown>
      : undefined
    const replayObj = (sourceObj?.replayState && typeof sourceObj.replayState === 'object')
      ? sourceObj.replayState as Record<string, unknown>
      : undefined
    const resp = replayObj?.response
    if (isGeminiReplayState(resp)) {
      if (resp.sessionId && resp.sessionId !== sid) return undefined
      return resp.geminiChatId
    }
  }
  return undefined
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input
  let out = ''
  let used = 0
  for (const cp of input) {
    const len = Buffer.byteLength(cp, 'utf8')
    if (used + len > maxBytes) break
    out += cp
    used += len
  }
  return out.trim()
}

function inspectSessionTitleEvents(session: SessionLike): {
  firstUserSeq: number | undefined
  latestTitle: string | undefined
  latestSourceKind: string | undefined
} {
  let events: readonly { type: string; seq?: number; data?: unknown }[]
  try {
    events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
  } catch {
    return { firstUserSeq: undefined, latestTitle: undefined, latestSourceKind: undefined }
  }
  if (!Array.isArray(events)) {
    return { firstUserSeq: undefined, latestTitle: undefined, latestSourceKind: undefined }
  }

  let firstUserSeq: number | undefined
  let latestTitle: string | undefined
  let latestSourceKind: string | undefined

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'user/message' && typeof ev.seq === 'number') {
      if (firstUserSeq === undefined) {
        const dataObj = (ev.data && typeof ev.data === 'object') ? ev.data as Record<string, unknown> : undefined
        const srcObj = (dataObj?.source && typeof dataObj.source === 'object')
          ? dataObj.source as Record<string, unknown>
          : undefined
        // DSH V4 SessionFormatError: `session/title` with non-user source MUST cite
        // distinct earlier human `user/message` events (`data.source.kind === 'user'`).
        // Subagent sessions only have `agent-message` / `runtime-context` / etc. and
        // must never be backfilled with a provider `session/title` citing non-human seqs.
        if (srcObj?.kind === 'user') {
          firstUserSeq = ev.seq
        }
      }
    } else if (ev.type === 'session/title' && ev.data && typeof ev.data === 'object') {
      const dataObj = ev.data as Record<string, unknown>
      if (typeof dataObj.title === 'string') {
        latestTitle = dataObj.title
      }
      const srcObj = (dataObj.source && typeof dataObj.source === 'object')
        ? dataObj.source as Record<string, unknown>
        : undefined
      if (typeof srcObj?.kind === 'string') {
        latestSourceKind = srcObj.kind
      }
    }
  }

  return {
    firstUserSeq,
    latestTitle,
    latestSourceKind,
  }
}

export async function syncNativeTitleToSession(
  session: SessionLike | undefined,
  sessionTitle: SessionTitleServiceLike | undefined,
  cleanTitle: string,
  pluginName: string,
  provider: string,
  model: string | undefined,
  isDisposed: () => boolean,
): Promise<void> {
  if (!session || isDisposed()) return
  const safeTitle = truncateUtf8Bytes(cleanTitle, MAX_SESSION_TITLE_UTF8_BYTES)
  if (!safeTitle) return
  if (syncedTitlesBySession.get(session)?.has(safeTitle)) return

  let routeProvider: string | undefined
  try {
    routeProvider = session.requestHeader?.()?.config?.provider
  } catch {
    routeProvider = undefined
  }
  if (routeProvider && routeProvider !== provider) return

  const isPinnedOrCurrent = (): boolean => {
    try {
      const snap = sessionTitle?.get?.(session)
      if (snap?.source?.kind === 'user' || snap?.title === cleanTitle || snap?.title === safeTitle) {
        return true
      }
    } catch {
      // Fall through to event log inspection.
    }
    const evState = inspectSessionTitleEvents(session)
    return (
      evState.latestSourceKind === 'user'
      || evState.latestTitle === cleanTitle
      || evState.latestTitle === safeTitle
    )
  }

  if (isPinnedOrCurrent()) {
    markTitleSynced(session, safeTitle)
    return
  }

  if (typeof sessionTitle?.refresh === 'function') {
    try {
      const refreshed = await sessionTitle.refresh(session)
      if (isDisposed()) return
      if (
        refreshed?.title === cleanTitle
        || refreshed?.title === safeTitle
        || refreshed?.source?.kind === 'provider'
      ) {
        markTitleSynced(session, safeTitle)
        return
      }
    } catch {
      if (isDisposed()) return
    }
  }

  if (isDisposed() || isPinnedOrCurrent() || typeof session.append !== 'function') {
    markTitleSynced(session, safeTitle)
    return
  }
  // Only fall back to raw session/title append when SessionTitleService still holds a
  // fallback (or unset) title — never race or overwrite an established provider/user title.
  try {
    const snap = sessionTitle?.get?.(session)
    if (snap?.source?.kind && snap.source.kind !== 'fallback') {
      markTitleSynced(session, safeTitle)
      return
    }
  } catch {
    // Proceed to event log check.
  }
  const { firstUserSeq } = inspectSessionTitleEvents(session)
  if (firstUserSeq === undefined) return

  try {
    session.append('session/title', {
      title: safeTitle,
      messageSeqs: [firstUserSeq],
      source: {
        kind: 'provider',
        provider: pluginName,
        ...(model ? { model: { provider, model } } : {}),
      },
    })
    markTitleSynced(session, safeTitle)
  } catch {
    // Non-fatal if session already closed or disposed.
  }
}
