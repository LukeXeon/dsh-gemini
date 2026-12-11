import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { RequestMessage } from './dsh-types.js'
import {
  computeLatestCompactionHash,
  findAnchorIndexInMessages,
  findCurrentTurnSplitIndex,
  findLastCompactionIndex,
  findLastReplayState,
  isCompactionCheckpointMessage,
  isGeminiReplayState,
  type GeminiReplayState,
} from './adapter-prompt.js'
import {
  isSameSessionContextSnapshot,
  sanitizePersistedSessionContext,
  type SessionContextSnapshot,
} from './session-context.js'

export const MAX_SYNC_SESSIONS = 200
const DEFAULT_PERSIST_DEBOUNCE_MS = 1_500
let syncTmpSeq = 0

interface PersistedSyncStore {
  version: 1
  sync: Record<string, GeminiReplayState>
  delivered: Record<string, number>
  deliveredCompaction?: Record<string, string>
  deletedChats: string[]
  sessionContexts?: Record<string, SessionContextSnapshot>
}

/**
 * Tracks per-session sync watermarks, bound Gemini sidebar `chatId`s, and deleted chat tombs.
 * Optionally persists atomically (`0600`) to `syncStatePath` so aborted turns and `dsh web`
 * restarts never re-send already delivered messages.
 */
export class SessionSyncStore {
  private readonly sessionSyncState = new Map<string, GeminiReplayState>()
  private readonly sessionDelivered = new Map<string, number>()
  private readonly sessionDeliveredCompaction = new Map<string, string>()
  private readonly deletedChatIds = new Set<string>()
  private readonly chatSystemParagraphs = new Map<string, Set<string>>()
  private readonly sessionContexts = new Map<string, SessionContextSnapshot>()
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private dirty = false

  constructor(
    private readonly syncStatePath?: string,
    private readonly persistDebounceMs = DEFAULT_PERSIST_DEBOUNCE_MS,
  ) {
    this.loadPersistedSyncState()
  }

  private loadPersistedSyncState(): void {
    if (!this.syncStatePath) return
    try {
      const raw = readFileSync(this.syncStatePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedSyncStore>
      if (!parsed || typeof parsed !== 'object') return
      if (Array.isArray(parsed.deletedChats)) {
        for (const cid of parsed.deletedChats.slice(-MAX_SYNC_SESSIONS)) {
          if (typeof cid === 'string' && cid.length > 0) {
            this.deletedChatIds.add(cid)
          }
        }
      }
      if (parsed.sync && typeof parsed.sync === 'object') {
        for (const [sid, state] of Object.entries(parsed.sync).slice(-MAX_SYNC_SESSIONS)) {
          if (sid && isGeminiReplayState(state) && !this.deletedChatIds.has(state.geminiChatId)) {
            this.sessionSyncState.set(sid, state)
          }
        }
      }
      if (parsed.delivered && typeof parsed.delivered === 'object') {
        for (const [sid, wm] of Object.entries(parsed.delivered).slice(-MAX_SYNC_SESSIONS)) {
          if (sid && typeof wm === 'number' && wm > 0) {
            this.sessionDelivered.set(sid, wm)
            const persistedHash = parsed.deliveredCompaction && typeof parsed.deliveredCompaction === 'object'
              ? parsed.deliveredCompaction[sid]
              : undefined
            const fallbackHash = typeof persistedHash === 'string' && persistedHash.length > 0
              ? persistedHash
              : this.sessionSyncState.get(sid)?.compactionHash
            if (fallbackHash) {
              this.sessionDeliveredCompaction.set(sid, fallbackHash)
            }
          }
        }
      }
      if (parsed.sessionContexts && typeof parsed.sessionContexts === 'object') {
        for (const [sid, rawCtx] of Object.entries(parsed.sessionContexts).slice(-MAX_SYNC_SESSIONS)) {
          const sanitized = sanitizePersistedSessionContext(rawCtx)
          if (sid && sanitized) {
            this.sessionContexts.set(sid, sanitized)
          }
        }
      }
    } catch {
      // Missing or unreadable state file starts fresh in memory.
    }
  }

  persist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    this.dirty = false
    if (!this.syncStatePath) return
    let tmp: string | undefined
    try {
      const dir = dirname(this.syncStatePath)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const payload: PersistedSyncStore = {
        version: 1,
        sync: Object.fromEntries(this.sessionSyncState.entries()),
        delivered: Object.fromEntries(this.sessionDelivered.entries()),
        deliveredCompaction: Object.fromEntries(this.sessionDeliveredCompaction.entries()),
        deletedChats: [...this.deletedChatIds].slice(-MAX_SYNC_SESSIONS),
        ...(this.sessionContexts.size > 0
          ? { sessionContexts: Object.fromEntries(this.sessionContexts.entries()) }
          : {}),
      }
      tmp = `${this.syncStatePath}.tmp.${process.pid}.${++syncTmpSeq}.${randomBytes(4).toString('hex')}`
      writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 })
      try { chmodSync(tmp, 0o600) } catch {}
      renameSync(tmp, this.syncStatePath)
      tmp = undefined
    } catch {
      if (tmp) {
        try { unlinkSync(tmp) } catch {}
      }
      // Ephemeral / read-only sandbox runs fall back cleanly to in-memory tracking.
    }
  }

  schedulePersist(): void {
    if (!this.syncStatePath) return
    this.dirty = true
    if (this.persistDebounceMs <= 0) {
      this.persist()
      return
    }
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      if (this.dirty) {
        this.persist()
      }
    }, this.persistDebounceMs)
    this.persistTimer.unref?.()
  }

  flush(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    if (this.dirty) {
      this.persist()
    }
  }

  isDeletedChat(chatId: string): boolean {
    return this.deletedChatIds.has(chatId)
  }

  private addDeletedChat(chatId: string): void {
    if (!chatId) return
    if (this.deletedChatIds.has(chatId)) {
      this.deletedChatIds.delete(chatId)
    } else if (this.deletedChatIds.size >= MAX_SYNC_SESSIONS) {
      const oldest = this.deletedChatIds.values().next().value
      if (oldest !== undefined) this.deletedChatIds.delete(oldest)
    }
    this.deletedChatIds.add(chatId)
  }

  getKnownChatId(sid: string): string | undefined {
    const mem = this.sessionSyncState.get(sid)
    if (!mem || this.deletedChatIds.has(mem.geminiChatId)) return undefined
    return mem.geminiChatId
  }

  getAllSyncedBindings(): Array<{ sessionId: string; chatId: string; syncedCount: number }> {
    const out: Array<{ sessionId: string; chatId: string; syncedCount: number }> = []
    for (const [sessionId, state] of this.sessionSyncState.entries()) {
      if (!state?.geminiChatId || this.deletedChatIds.has(state.geminiChatId)) continue
      out.push({ sessionId, chatId: state.geminiChatId, syncedCount: state.syncedCount })
    }
    return out
  }

  getSync(sid: string): GeminiReplayState | undefined {
    const mem = this.sessionSyncState.get(sid)
    return mem ? { ...mem } : undefined
  }

  getDelivered(sid: string): number | undefined {
    return this.sessionDelivered.get(sid)
  }

  getSessionContext(sid: string): SessionContextSnapshot | undefined {
    return this.sessionContexts.get(sid)
  }

  updateSessionContext(sid: string, snapshot: SessionContextSnapshot): void {
    const prev = this.sessionContexts.get(sid)
    if (isSameSessionContextSnapshot(prev, snapshot)) return
    if (this.sessionContexts.has(sid)) {
      this.sessionContexts.delete(sid)
    } else if (this.sessionContexts.size >= MAX_SYNC_SESSIONS) {
      const oldest = this.sessionContexts.keys().next().value
      if (oldest !== undefined) this.sessionContexts.delete(oldest)
    }
    this.sessionContexts.set(sid, snapshot)
    this.schedulePersist()
  }

  getChatSystemParagraphs(chatId: string | undefined): ReadonlySet<string> | undefined {
    if (!chatId) return undefined
    return this.chatSystemParagraphs.get(chatId)
  }

  recordChatSystemParagraphs(chatId: string | undefined, paragraphs: readonly string[]): void {
    if (!chatId || this.deletedChatIds.has(chatId) || paragraphs.length === 0) return
    if (this.chatSystemParagraphs.has(chatId)) {
      this.chatSystemParagraphs.delete(chatId)
    } else if (this.chatSystemParagraphs.size >= MAX_SYNC_SESSIONS) {
      const oldest = this.chatSystemParagraphs.keys().next().value
      if (oldest !== undefined) this.chatSystemParagraphs.delete(oldest)
    }
    this.chatSystemParagraphs.set(chatId, new Set(paragraphs))
  }

  markChatMissing(chatId: string, sid?: string): void {
    this.addDeletedChat(chatId)
    this.chatSystemParagraphs.delete(chatId)
    if (sid) {
      const cur = this.sessionSyncState.get(sid)
      if (cur?.geminiChatId === chatId) {
        this.sessionSyncState.delete(sid)
      }
    }
    this.persist()
  }

  forgetSessionChat(sid: string, chatId?: string): void {
    const mem = this.sessionSyncState.get(sid)
    if (mem) {
      this.addDeletedChat(mem.geminiChatId)
      this.chatSystemParagraphs.delete(mem.geminiChatId)
      this.sessionSyncState.delete(sid)
    }
    if (chatId) {
      this.addDeletedChat(chatId)
      this.chatSystemParagraphs.delete(chatId)
    }
    this.persist()
  }

  clearDelivered(sid: string): void {
    const deletedWm = this.sessionDelivered.delete(sid)
    const deletedHash = this.sessionDeliveredCompaction.delete(sid)
    if (deletedWm || deletedHash) {
      this.persist()
    }
  }

  /**
   * Rolls back `sessionSyncState.syncedCount` after a reused-session or bound-chat turn fails
   * with zero emitted output blocks, while keeping the bound `geminiChatId` (avoiding duplicate
   * Gemini chats) and preserving `sessionDelivered` so DSH Retry recovers the retried prompt & images.
   */
  rollbackFailedTurnSync(
    sid: string,
    prevSync: GeminiReplayState | undefined,
    boundChatId: string | undefined,
    prevDelivered?: number,
  ): void {
    const chatId = (boundChatId && !this.deletedChatIds.has(boundChatId))
      ? boundChatId
      : (prevSync && !this.deletedChatIds.has(prevSync.geminiChatId) ? prevSync.geminiChatId : undefined)
    if (prevSync && chatId) {
      this.sessionSyncState.set(sid, {
        ...prevSync,
        geminiChatId: chatId,
        sessionId: sid,
      })
    } else if (chatId) {
      this.sessionSyncState.set(sid, {
        geminiChatId: chatId,
        syncedCount: 0,
        sessionId: sid,
      })
      if (prevDelivered !== undefined && prevDelivered > 0) {
        this.sessionDelivered.set(sid, prevDelivered)
      } else {
        this.sessionDelivered.delete(sid)
        this.sessionDeliveredCompaction.delete(sid)
      }
    } else {
      this.restoreSnapshot(sid, prevSync, prevDelivered)
      return
    }
    this.persist()
  }

  /**
   * Restores pre-turn sync & delivered watermarks when a turn fails with zero emitted output
   * before establishing a valid sidebar `chatId`, ensuring DSH's native Retry re-sends the turn.
   */
  restoreSnapshot(
    sid: string,
    prevSync: GeminiReplayState | undefined,
    prevDelivered: number | undefined,
  ): void {
    if (prevSync && !this.deletedChatIds.has(prevSync.geminiChatId)) {
      this.sessionSyncState.set(sid, prevSync)
    } else {
      this.sessionSyncState.delete(sid)
    }
    if (prevDelivered !== undefined && prevDelivered > 0) {
      this.sessionDelivered.set(sid, prevDelivered)
      if (prevSync?.compactionHash) {
        this.sessionDeliveredCompaction.set(sid, prevSync.compactionHash)
      } else {
        this.sessionDeliveredCompaction.delete(sid)
      }
    } else {
      this.sessionDelivered.delete(sid)
      this.sessionDeliveredCompaction.delete(sid)
    }
    this.persist()
  }

  private setDeliveredWatermark(
    sid: string,
    syncedCount: number,
    force = false,
    compactionHash?: string,
  ): boolean {
    if (syncedCount <= 0) return false
    const prev = this.sessionDelivered.get(sid)
    const prevHash = this.sessionDeliveredCompaction.get(sid)
    const epochChanged = compactionHash !== undefined && compactionHash !== prevHash
    if (prev !== undefined) {
      if (!force && !epochChanged && syncedCount <= prev) return false
      if (prev === syncedCount && !epochChanged) return false
      this.sessionDelivered.delete(sid)
    } else if (this.sessionDelivered.size >= MAX_SYNC_SESSIONS) {
      const oldest = this.sessionDelivered.keys().next().value
      if (oldest !== undefined) {
        this.sessionDelivered.delete(oldest)
        this.sessionDeliveredCompaction.delete(oldest)
      }
    }
    this.sessionDelivered.set(sid, syncedCount)
    if (compactionHash) {
      this.sessionDeliveredCompaction.set(sid, compactionHash)
    } else if (force) {
      this.sessionDeliveredCompaction.delete(sid)
    }
    return true
  }

  private isSameReplayState(a: GeminiReplayState | undefined, b: GeminiReplayState): boolean {
    return Boolean(
      a
      && a.geminiChatId === b.geminiChatId
      && a.syncedCount === b.syncedCount
      && a.sessionId === b.sessionId
      && a.systemHash === b.systemHash
      && a.lastSyncedAnchor === b.lastSyncedAnchor
      && a.compactionHash === b.compactionHash,
    )
  }

  setSessionSync(sid: string, state: GeminiReplayState, immediate = true): void {
    const prev = this.sessionSyncState.get(sid)
    const unchanged = this.isSameReplayState(prev, state) && this.sessionDelivered.get(sid) === state.syncedCount
    if (unchanged) {
      if (immediate && this.dirty) this.persist()
      return
    }
    if (this.sessionSyncState.has(sid)) {
      this.sessionSyncState.delete(sid)
    } else if (this.sessionSyncState.size >= MAX_SYNC_SESSIONS) {
      const oldest = this.sessionSyncState.keys().next().value
      if (oldest !== undefined) this.sessionSyncState.delete(oldest)
    }
    this.sessionSyncState.set(sid, state)
    this.setDeliveredWatermark(sid, state.syncedCount, true, state.compactionHash)
    if (immediate) {
      this.persist()
    } else {
      this.schedulePersist()
    }
  }

  /**
   * Records that a turn's messages have been submitted to Gemini.
   * Returns `true` when a live non-deleted `chatId` was bound.
   */
  recordTurnDelivered(
    sid: string | undefined,
    chatId: string | undefined,
    syncedCount: number,
    meta?: { systemHash?: string; lastSyncedAnchor?: string; compactionHash?: string },
  ): boolean {
    if (!sid || syncedCount <= 0) return false
    if (chatId && !this.deletedChatIds.has(chatId)) {
      const prev = this.sessionSyncState.get(sid)
      const systemHash = meta?.systemHash ?? prev?.systemHash
      const lastSyncedAnchor = meta?.lastSyncedAnchor ?? prev?.lastSyncedAnchor
      const compactionHash = meta?.compactionHash ?? prev?.compactionHash
      this.setSessionSync(sid, {
        geminiChatId: chatId,
        syncedCount,
        sessionId: sid,
        ...(systemHash ? { systemHash } : {}),
        ...(lastSyncedAnchor ? { lastSyncedAnchor } : {}),
        ...(compactionHash ? { compactionHash } : {}),
      }, false)
      return true
    }
    if (this.setDeliveredWatermark(sid, syncedCount, false, meta?.compactionHash)) {
      this.schedulePersist()
    }
    return false
  }

  resolveReplayState(
    sid: string | undefined,
    messages: readonly RequestMessage[],
  ): { replay: GeminiReplayState | undefined; deliveredCount: number } {
    const hasCompaction = messages.some(isCompactionCheckpointMessage)
    const currentCompactionHash = hasCompaction ? computeLatestCompactionHash(messages) : undefined
    const rawPersisted = findLastReplayState(messages, sid)
    let deliveredCount = 0
    if (
      rawPersisted
      && (!hasCompaction || rawPersisted.compactionHash === currentCompactionHash)
      && rawPersisted.syncedCount > 0
      && rawPersisted.syncedCount < messages.length
    ) {
      deliveredCount = Math.max(deliveredCount, rawPersisted.syncedCount)
    }

    const persisted = (rawPersisted && !this.deletedChatIds.has(rawPersisted.geminiChatId))
      ? rawPersisted
      : undefined

    let candidate = persisted
    if (sid) {
      const deliv = this.sessionDelivered.get(sid)
      const delivHash = this.sessionDeliveredCompaction.get(sid) ?? this.sessionSyncState.get(sid)?.compactionHash
      const delivSameEpoch = !hasCompaction || delivHash === currentCompactionHash
      if (delivSameEpoch && deliv !== undefined && deliv > 0 && deliv < messages.length) {
        deliveredCount = Math.max(deliveredCount, deliv)
      }
      const mem = this.sessionSyncState.get(sid)
      if (mem && !this.deletedChatIds.has(mem.geminiChatId)) {
        const memSameEpoch = !hasCompaction || mem.compactionHash === currentCompactionHash
        if (memSameEpoch && mem.syncedCount > 0 && mem.syncedCount < messages.length) {
          deliveredCount = Math.max(deliveredCount, mem.syncedCount)
          if (!candidate || (mem.geminiChatId === candidate.geminiChatId && mem.syncedCount > candidate.syncedCount)) {
            candidate = mem
          }
        } else if (
          hasCompaction
          && (
            !candidate
            || (
              mem.geminiChatId === candidate.geminiChatId
              && (mem.compactionHash === currentCompactionHash || mem.syncedCount >= candidate.syncedCount)
            )
          )
        ) {
          candidate = mem
        }
      }
    }

    // Re-anchor across DSH `compaction-basic` array folding whenever a new `<compacted-summary>`
    // epoch arrived since `candidate` was last saved (or whenever `syncedCount` exceeds array length),
    // ensuring retained verbatim-tail messages are never re-sent and post-compaction messages are never skipped.
    const needsCompactionReanchor = Boolean(
      candidate
      && (
        (hasCompaction && candidate.compactionHash !== currentCompactionHash)
        || candidate.syncedCount >= messages.length
      ),
    )
    if (candidate && needsCompactionReanchor) {
      const anchorIdx = findAnchorIndexInMessages(messages, candidate.lastSyncedAnchor)
      if (anchorIdx >= 0 && anchorIdx + 1 < messages.length) {
        const reanchored = anchorIdx + 1
        candidate = {
          ...candidate,
          syncedCount: reanchored,
          ...(currentCompactionHash ? { compactionHash: currentCompactionHash } : {}),
        }
        deliveredCount = reanchored
      } else if (hasCompaction) {
        const compactIdx = findLastCompactionIndex(messages)
        if (compactIdx >= 0 && compactIdx + 1 < messages.length) {
          const splitAfterCompact = findCurrentTurnSplitIndex(messages, compactIdx + 1)
          const reanchored = splitAfterCompact > compactIdx ? splitAfterCompact : (compactIdx + 1)
          if (reanchored < messages.length) {
            candidate = {
              ...candidate,
              syncedCount: reanchored,
              ...(currentCompactionHash ? { compactionHash: currentCompactionHash } : {}),
            }
            deliveredCount = reanchored
          }
        }
      }
    }

    return { replay: candidate, deliveredCount }
  }
}
