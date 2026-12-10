import type { GenerateOptions } from './dsh-types.js'
import type { ChatSummary, DaemonClient } from './daemon-client.js'
import { deriveFallbackSessionTitle, extractCleanGeminiSidebarTitle } from './adapter-prompt.js'
import { MAX_SYNC_SESSIONS, type SessionSyncStore } from './session-sync.js'
import type { ActiveSessionRegistry } from './turn-bridge.js'

export interface SessionTitleTrackerOptions {
  onSessionTitle?: (sid: string, title: string, model: string | undefined) => void
  titleTurnStartGraceMs?: number
  titleMaxWaitMs?: number
  titlePostTurnPollIntervalMs?: number
  titlePostTurnMaxPolls?: number
}

/**
 * Synchronizes Gemini.app's native sidebar conversation titles back to DSH sessions,
 * coordinating live SSE `chatTitle` frames, `purpose: 'session-title'` waiters, and post-turn
 * sidebar rename polling with bounded LRU caches.
 */
export class SessionTitleTracker {
  private readonly onSessionTitle: ((sid: string, title: string, model: string | undefined) => void) | undefined
  private readonly sessionTitles = new Map<string, string>()
  private readonly sessionLastModels = new Map<string, string | undefined>()
  private readonly titleHarvestInFlight = new Set<string>()
  private readonly titleHarvestAttempted = new Set<string>()
  private readonly inFlightTurnCounts = new Map<string, number>()
  private readonly pendingTitleRequests = new Map<string, number>()
  private readonly titleWaiters = new Map<string, Set<() => void>>()
  private readonly titleTurnStartGraceMs: number
  private readonly titleMaxWaitMs: number
  private readonly titlePostTurnPollIntervalMs: number
  private readonly titlePostTurnMaxPolls: number
  private readonly harvestSleepResolvers = new Set<() => void>()
  private disposed = false

  constructor(
    private readonly daemon: DaemonClient,
    private readonly syncStore: SessionSyncStore,
    private readonly activeRegistry: ActiveSessionRegistry,
    options: SessionTitleTrackerOptions = {},
  ) {
    this.onSessionTitle = options.onSessionTitle
    this.titleTurnStartGraceMs = options.titleTurnStartGraceMs ?? 200
    this.titleMaxWaitMs = options.titleMaxWaitMs ?? 45_000
    this.titlePostTurnPollIntervalMs = options.titlePostTurnPollIntervalMs ?? 650
    this.titlePostTurnMaxPolls = options.titlePostTurnMaxPolls ?? 8
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const wake of this.harvestSleepResolvers) {
      wake()
    }
    this.harvestSleepResolvers.clear()
    for (const sid of this.titleWaiters.keys()) {
      this.notifyWaiters(sid)
    }
  }

  hasTitle(sid: string): boolean {
    return this.sessionTitles.has(sid)
  }

  hasPendingRequest(sid: string): boolean {
    return (this.pendingTitleRequests.get(sid) ?? 0) > 0
  }

  forgetSession(sid: string): void {
    this.sessionTitles.delete(sid)
    this.titleHarvestAttempted.delete(sid)
    this.notifyWaiters(sid)
  }

  enterTurn(sid: string, model: string | undefined): void {
    if (this.sessionLastModels.has(sid)) {
      this.sessionLastModels.delete(sid)
    } else if (this.sessionLastModels.size >= MAX_SYNC_SESSIONS) {
      const oldest = this.sessionLastModels.keys().next().value
      if (oldest !== undefined) this.sessionLastModels.delete(oldest)
    }
    this.sessionLastModels.set(sid, model)
    this.inFlightTurnCounts.set(sid, (this.inFlightTurnCounts.get(sid) ?? 0) + 1)
    this.notifyWaiters(sid)
  }

  leaveTurn(sid: string): void {
    const rem = (this.inFlightTurnCounts.get(sid) ?? 1) - 1
    if (rem <= 0) this.inFlightTurnCounts.delete(sid)
    else this.inFlightTurnCounts.set(sid, rem)
    this.notifyWaiters(sid)
  }

  notifyWaiters(sid: string | undefined): void {
    if (!sid) return
    const set = this.titleWaiters.get(sid)
    if (!set || set.size === 0) return
    this.titleWaiters.delete(sid)
    for (const wake of set) {
      wake()
    }
  }

  private markHarvestAttempted(sid: string): void {
    if (this.titleHarvestAttempted.has(sid)) {
      this.titleHarvestAttempted.delete(sid)
    } else if (this.titleHarvestAttempted.size >= MAX_SYNC_SESSIONS) {
      const oldest = this.titleHarvestAttempted.values().next().value
      if (oldest !== undefined) this.titleHarvestAttempted.delete(oldest)
    }
    this.titleHarvestAttempted.add(sid)
  }

  private waitForSignal(sid: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        const set = this.titleWaiters.get(sid)
        if (set) {
          set.delete(finish)
          if (set.size === 0) this.titleWaiters.delete(sid)
        }
        resolve()
      }
      let set = this.titleWaiters.get(sid)
      if (!set) {
        set = new Set()
        this.titleWaiters.set(sid, set)
      }
      set.add(finish)
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  private hasActiveTurn(sid: string): boolean {
    if ((this.inFlightTurnCounts.get(sid) ?? 0) > 0) return true
    return Boolean(this.activeRegistry.getTurn?.(sid))
  }

  recordNativeTitle(
    sid: string | undefined,
    rawTitle: string | null | undefined,
    model?: string,
  ): string | undefined {
    if (!sid || this.disposed) return undefined
    const clean = extractCleanGeminiSidebarTitle(rawTitle)
    if (!clean) return undefined
    const prev = this.sessionTitles.get(sid)
    if (prev === clean) return clean
    if (this.sessionTitles.size >= MAX_SYNC_SESSIONS && !this.sessionTitles.has(sid)) {
      const oldest = this.sessionTitles.keys().next().value
      if (oldest !== undefined) this.sessionTitles.delete(oldest)
    }
    this.sessionTitles.set(sid, clean)
    const effectiveModel = model ?? this.sessionLastModels.get(sid)
    this.notifyWaiters(sid)
    if (!this.hasPendingRequest(sid)) {
      this.onSessionTitle?.(sid, clean, effectiveModel)
    }
    return clean
  }

  private async probeSidebarChatTitle(
    sid: string,
    chatId: string,
    signal?: AbortSignal,
  ): Promise<{ status: 'clean'; title: string } | { status: 'raw' } | { status: 'unavailable' }> {
    if (this.disposed || !chatId || this.syncStore.isDeletedChat(chatId)) {
      return { status: 'unavailable' }
    }
    let chats: ChatSummary[] | undefined
    try {
      chats = await this.daemon.listChats(signal)
    } catch {
      try {
        const st = await this.daemon.health(signal)
        if (Array.isArray(st.chats)) {
          chats = st.chats
        }
      } catch {
        return { status: 'unavailable' }
      }
    }
    if (!chats) return { status: 'unavailable' }
    const entry = chats.find(c => c.chatId === chatId)
    if (!entry) return { status: 'unavailable' }
    const clean = this.recordNativeTitle(sid, entry.title)
    if (clean) {
      return { status: 'clean', title: clean }
    }
    return { status: 'raw' }
  }

  harvestPostTurnTitle(sid: string, chatId: string, model: string | undefined): void {
    if (
      this.disposed
      || !sid
      || !chatId
      || this.sessionTitles.has(sid)
      || this.syncStore.isDeletedChat(chatId)
      || this.hasPendingRequest(sid)
      || this.titleHarvestInFlight.has(sid)
      || this.titleHarvestAttempted.has(sid)
    ) {
      return
    }
    if (!this.onSessionTitle) return
    this.titleHarvestInFlight.add(sid)
    this.markHarvestAttempted(sid)
    void (async () => {
      try {
        for (let i = 0; i < this.titlePostTurnMaxPolls; i++) {
          if (
            this.disposed
            || this.sessionTitles.has(sid)
            || this.syncStore.isDeletedChat(chatId)
            || this.hasPendingRequest(sid)
          ) {
            return
          }
          const probe = await this.probeSidebarChatTitle(sid, chatId)
          if (this.disposed) return
          if (probe.status === 'clean') {
            this.recordNativeTitle(sid, probe.title, model)
            return
          }
          if (probe.status === 'unavailable') return
          await new Promise<void>((resolve) => {
            let done = false
            const finish = () => {
              if (done) return
              done = true
              clearTimeout(t)
              this.harvestSleepResolvers.delete(finish)
              resolve()
            }
            this.harvestSleepResolvers.add(finish)
            const t = setTimeout(finish, this.titlePostTurnPollIntervalMs)
            t.unref?.()
          })
        }
      } finally {
        this.titleHarvestInFlight.delete(sid)
      }
    })()
  }

  async resolveSessionTitle(options: GenerateOptions): Promise<string> {
    const sid = options.sessionId ? String(options.sessionId) : undefined
    if (!sid) {
      return deriveFallbackSessionTitle(options.messages)
    }

    const cached = this.sessionTitles.get(sid)
    if (cached) return cached

    this.pendingTitleRequests.set(sid, (this.pendingTitleRequests.get(sid) ?? 0) + 1)
    try {
      if (!this.hasActiveTurn(sid) && !this.syncStore.getKnownChatId(sid) && this.titleTurnStartGraceMs > 0) {
        await this.waitForSignal(sid, this.titleTurnStartGraceMs, options.signal)
        if (options.signal?.aborted) return deriveFallbackSessionTitle(options.messages)
      }

      const deadline = Date.now() + this.titleMaxWaitMs
      let lastProbeAt = 0
      while (this.hasActiveTurn(sid) && !options.signal?.aborted) {
        const hit = this.sessionTitles.get(sid)
        if (hit) return hit

        const remaining = deadline - Date.now()
        if (remaining <= 0) break

        const activeCid = this.activeRegistry.getTurn?.(sid)?.activeChatId ?? this.syncStore.getKnownChatId(sid)
        if (activeCid && Date.now() - lastProbeAt >= 1_000) {
          lastProbeAt = Date.now()
          const probe = await this.probeSidebarChatTitle(sid, activeCid, options.signal)
          if (probe.status === 'clean') return probe.title
        }

        await this.waitForSignal(sid, Math.min(remaining, 1_000), options.signal)
      }

      if (options.signal?.aborted) {
        return deriveFallbackSessionTitle(options.messages)
      }

      const afterTurnHit = this.sessionTitles.get(sid)
      if (afterTurnHit) return afterTurnHit

      const knownCid = this.syncStore.getKnownChatId(sid)
      if (knownCid && !this.activeRegistry.wasRecentlyAborted?.(sid)) {
        this.markHarvestAttempted(sid)
        for (let attempt = 0; attempt <= this.titlePostTurnMaxPolls; attempt++) {
          if (options.signal?.aborted) break
          const hit = this.sessionTitles.get(sid)
          if (hit) return hit
          const probe = await this.probeSidebarChatTitle(sid, knownCid, options.signal)
          if (probe.status === 'clean') return probe.title
          if (probe.status === 'unavailable' && !this.hasActiveTurn(sid)) break
          if (attempt < this.titlePostTurnMaxPolls) {
            await this.waitForSignal(sid, this.titlePostTurnPollIntervalMs, options.signal)
          }
        }
      }

      return this.sessionTitles.get(sid) ?? deriveFallbackSessionTitle(options.messages)
    } finally {
      const nextCount = (this.pendingTitleRequests.get(sid) ?? 1) - 1
      if (nextCount <= 0) this.pendingTitleRequests.delete(sid)
      else this.pendingTitleRequests.set(sid, nextCount)
    }
  }
}
