import { randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import type { AttachmentStoreLike, RequestMessage } from './dsh-types.js'
import type { DaemonClient, DaemonStreamEvent, SendTurnPayload } from './daemon-client.js'
import type { McpToolContentBlock } from './mcp-bridge.js'
import { appendNewInput, convertToolContentToMcpBlocks } from './adapter-prompt.js'
import { projectTeamReceipt } from './team-receipts.js'

const MAX_ABORTED_SESSIONS = 200
export const MAX_CONCURRENT_GEMINI_TURNS = 12

/**
 * Global FIFO concurrency gate aligned 1-to-1 with the Rust daemon's 12-turn cap (`MAX_CONCURRENT_ACTIVE_TURNS`).
 * Queues excess concurrent turns smoothly instead of failing immediately when >12 sessions run simultaneously.
 */
export class TurnConcurrencyGate {
  private active = 0
  private readonly waiters: Array<{ grant: () => void; cancel: () => void }> = []

  constructor(private readonly capacity = MAX_CONCURRENT_GEMINI_TURNS) {}

  async acquire(signal?: AbortSignal): Promise<{ release: () => void } | 'aborted'> {
    if (signal?.aborted) return 'aborted'
    if (this.active < this.capacity) {
      this.active++
      return this.makeLease()
    }
    return await new Promise((resolve) => {
      const entry = {
        grant: () => {
          signal?.removeEventListener('abort', onAbort)
          resolve(this.makeLease())
        },
        cancel: () => {
          resolve('aborted')
        },
      }
      const onAbort = () => {
        const idx = this.waiters.indexOf(entry)
        if (idx !== -1) this.waiters.splice(idx, 1)
        entry.cancel()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(entry)
    })
  }

  private grantNextOrDecrement(): void {
    const next = this.waiters.shift()
    if (next) {
      next.grant()
    } else {
      this.active = Math.max(0, this.active - 1)
    }
  }

  private makeLease(): { release: () => void } {
    let held = true
    let closed = false
    return {
      release: () => {
        if (closed) return
        closed = true
        if (held) {
          held = false
          this.grantNextOrDecrement()
        }
      },
    }
  }
}

export type NonErrorCancelReason = 'user-steer' | 'context-injection' | 'compaction'

export interface McpToolResult {
  content: McpToolContentBlock[]
  isError?: boolean
  /**
   * Internal telemetry hint set when an in-flight MCP tool call was intentionally settled
   * because DSH switched to a fresh user turn for a human steer or context injection.
   * Stripped before returning the MCP wire response so protocol behavior stays unchanged.
   */
  nonErrorCancelReason?: NonErrorCancelReason
}

export interface PendingToolCall {
  callId: string
  name: string
  arguments: string
  aborted?: boolean
  resolve: (result: McpToolResult) => boolean | void
  reject: (err: Error) => void
}

export type TurnQueueItem =
  | { kind: 'sse'; ev: DaemonStreamEvent }
  | { kind: 'tool-call'; call: PendingToolCall }
  | { kind: 'turn-teardown' }
  | { kind: 'sse-error'; message: string; isAbort: boolean; missingDone?: boolean }
  | { kind: 'sse-end' }

let nextClientTurnSeq = (Date.now() % 1_000_000_000) * 1000
export function allocateClientTurnId(): number {
  nextClientTurnSeq += 1
  return nextClientTurnSeq
}

/**
 * Per-session FIFO mutex.
 *
 * Serializes turns ONLY within the exact same `sessionId` while allowing distinct DSH sessions
 * and subagents to dispatch concurrently to the Rust daemon's Time-Sliced Round-Robin AX Scheduler.
 */
export class SessionTurnQueue {
  private readonly queues = new Map<string, {
    locked: boolean
    waiters: Array<{ grant: (release: () => void) => void; cancel: () => void }>
  }>()

  isLocked(key: string): boolean {
    return Boolean(this.queues.get(key)?.locked)
  }

  async acquire(key: string, signal?: AbortSignal): Promise<(() => void) | 'aborted'> {
    if (signal?.aborted) return 'aborted'
    let q = this.queues.get(key)
    if (!q) {
      q = { locked: false, waiters: [] }
      this.queues.set(key, q)
    }
    if (!q.locked) {
      q.locked = true
      return this.makeRelease(key, q)
    }
    const bucket = q
    return await new Promise<(() => void) | 'aborted'>((resolve) => {
      const entry = {
        grant: (release: () => void) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(release)
        },
        cancel: () => {
          resolve('aborted')
        },
      }
      const onAbort = () => {
        const idx = bucket.waiters.indexOf(entry)
        if (idx !== -1) bucket.waiters.splice(idx, 1)
        if (!bucket.locked && bucket.waiters.length === 0) {
          this.queues.delete(key)
        }
        entry.cancel()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      bucket.waiters.push(entry)
    })
  }

  async acquireWithDeadline(
    key: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<(() => void) | 'aborted' | 'busy'> {
    if (signal?.aborted) return 'aborted'
    let q = this.queues.get(key)
    if (!q) {
      q = { locked: false, waiters: [] }
      this.queues.set(key, q)
    }
    if (!q.locked) {
      q.locked = true
      return this.makeRelease(key, q)
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return 'busy'
    }
    const bucket = q
    return await new Promise<(() => void) | 'aborted' | 'busy'>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        signal?.removeEventListener('abort', onAbort)
      }
      const removeWaiter = () => {
        const idx = bucket.waiters.indexOf(entry)
        if (idx !== -1) bucket.waiters.splice(idx, 1)
        if (!bucket.locked && bucket.waiters.length === 0) {
          this.queues.delete(key)
        }
      }
      const entry = {
        grant: (release: () => void) => {
          if (settled) {
            release()
            return
          }
          settled = true
          cleanup()
          resolve(release)
        },
        cancel: () => {
          if (settled) return
          settled = true
          cleanup()
          resolve('aborted')
        },
      }
      const onAbort = () => {
        removeWaiter()
        entry.cancel()
      }
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        removeWaiter()
        resolve('busy')
      }, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      bucket.waiters.push(entry)
    })
  }

  private makeRelease(
    key: string,
    bucket: { locked: boolean; waiters: Array<{ grant: (release: () => void) => void; cancel: () => void }> },
  ): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = bucket.waiters.shift()
      if (next) {
        next.grant(this.makeRelease(key, bucket))
      } else {
        bucket.locked = false
        this.queues.delete(key)
      }
    }
  }
}

/**
 * Keeps a single Gemini daemon SSE stream alive across multiple DSH `step`s within one DSH turn.
 */
export class ActiveTurnController {
  private readonly queue: TurnQueueItem[] = []
  private waiter: (() => void) | null = null
  private readonly sseAbort = new AbortController()
  private disposed = false
  private parked = false
  private parkedAt: number | null = null
  private settlePromise: Promise<void> | null = null
  private unpark: (() => void) | undefined
  private leaveSession: (() => void) | undefined
  private concurrencyLease: { release: () => void } | undefined
  private onDispose: (() => void) | undefined
  private warnedNonceMismatch = false
  private readonly deferredToolCalls: PendingToolCall[] = []
  private deferredCancelReason: NonErrorCancelReason | undefined

  readonly awaitingResults = new Map<string, PendingToolCall>()
  toolNames = new Set(['get_session_context'])
  readonly pressedCards = new Set<string>()
  private waitingSince?: number
  private waitingCard?: string

  // AX can sample two consecutive approval cards without seeing the gap.
  // A waiting status can also arrive before Gemini renders the actual card.
  checkApprovalTimeout(waiting: boolean, key?: string, now = Date.now()): boolean {
    if (!waiting) {
      this.waitingSince = this.waitingCard = undefined
      return false
    }
    if (this.waitingSince === undefined || (key && key !== this.waitingCard)) {
      this.waitingSince = now
      this.waitingCard = key
    }
    return now - this.waitingSince >= 30_000
  }
  readonly requestedModel: string | undefined
  readonly turnNonce: string | undefined
  activeChatId: string | undefined
  deliveredToGemini = false
  pendingSteerFromIndex: number | null = null
  emittedStepsCount = 0
  emittedText = ''
  totalReasoning = ''
  lastToolCallArrivedAt = 0

  constructor(
    readonly turnId: number,
    readonly sessionId: string,
    private readonly daemon: DaemonClient,
    private readonly images: string[],
    initialChatId: string | undefined,
    public syncedCount: number,
    payload: SendTurnPayload,
    private releaseWindowLock?: () => void,
    private readonly onDelivered?: (chatId: string | undefined, syncedCount: number) => void,
    private readonly onChatTitle?: (rawTitle: string | null | undefined) => void,
    concurrencyLease?: { release: () => void },
    requestedModel?: string,
    turnNonce?: string,
    private readonly logger?: { warn(message: string): void; debug?(message: string): void },
  ) {
    this.activeChatId = initialChatId
    this.concurrencyLease = concurrencyLease
    this.requestedModel = requestedModel
    this.turnNonce = turnNonce
    void this.pumpSse(payload)
  }

  detachWindowLock(): (() => void) | undefined {
    const fn = this.releaseWindowLock
    this.releaseWindowLock = undefined
    return fn
  }

  detachConcurrencyLease(): { release: () => void } | undefined {
    const lease = this.concurrencyLease
    this.concurrencyLease = undefined
    return lease
  }

  attachSessionLeave(fn: (() => void) | undefined): void {
    this.leaveSession = fn
  }

  detachSessionLeave(): (() => void) | undefined {
    const fn = this.leaveSession
    this.leaveSession = undefined
    return fn
  }

  attachOnDispose(fn: (() => void) | undefined): void {
    this.onDispose = fn
  }

  detachOnDispose(): (() => void) | undefined {
    const fn = this.onDispose
    this.onDispose = undefined
    return fn
  }

  reportNonceMismatch(
    actualNonce: string,
    toolName: string,
    logger?: { warn(message: string): void; debug?(message: string): void },
  ): McpToolResult {
    const log = logger ?? this.logger
    const msg = `deepgemini rejected stale _dsh_turn="${actualNonce}" (expected "${this.turnNonce}") for session ${this.sessionId} tool ${toolName}`
    if (!this.warnedNonceMismatch) {
      this.warnedNonceMismatch = true
      log?.warn(msg)
    } else {
      log?.debug?.(msg)
    }
    return {
      content: [{
        type: 'text',
        text: `Stale turn token (_dsh_turn="${actualNonce}"); expected _dsh_turn="${this.turnNonce}". Copy it verbatim from the NEWEST <dsh-turn sid="…" turn="…" /> header and retry this call.`,
      }],
      isError: true,
    }
  }

  get isParked(): boolean {
    return this.parked
  }

  get parkedSince(): number | null {
    return this.parkedAt
  }

  get abortSignal(): AbortSignal {
    return this.sseAbort.signal
  }

  private push(item: TurnQueueItem): void {
    this.queue.push(item)
    const w = this.waiter
    this.waiter = null
    w?.()
  }

  private async pumpSse(payload: SendTurnPayload): Promise<void> {
    let sawDone = false
    let sawError = false
    try {
      for await (const ev of this.daemon.sendTurnStream(payload, this.sseAbort.signal)) {
        if (this.disposed) return
        if (ev.type === 'submitted') {
          const prevDelivered = this.deliveredToGemini
          const prevChatId = this.activeChatId
          this.deliveredToGemini = true
          if (ev.chatId) {
            this.activeChatId = ev.chatId
          }
          if (!prevDelivered || this.activeChatId !== prevChatId) {
            this.onDelivered?.(this.activeChatId, this.syncedCount)
          }
        } else if (ev.type === 'started' || ev.type === 'observation' || ev.type === 'done') {
          const prevDelivered = this.deliveredToGemini
          const prevChatId = this.activeChatId
          if (ev.chatId) {
            this.activeChatId = ev.chatId
          }
          if (ev.type === 'started' || ev.type === 'observation') {
            this.deliveredToGemini = true
            if (!prevDelivered || this.activeChatId !== prevChatId) {
              this.onDelivered?.(this.activeChatId, this.syncedCount)
            }
          }
          if ((ev.type === 'observation' || ev.type === 'done') && ev.chatTitle) {
            this.onChatTitle?.(ev.chatTitle)
          }
          if (ev.type === 'done') {
            sawDone = true
          }
        } else if (ev.type === 'error') {
          sawError = true
        }
        this.push({ kind: 'sse', ev })
      }
      if (!this.disposed) {
        if (sawDone) {
          this.push({ kind: 'sse-end' })
        } else if (!sawError) {
          this.logger?.warn(`deepgemini daemon stream for session ${this.sessionId} ended without done event`)
          this.push({
            kind: 'sse-error',
            message: 'Gemini daemon stream ended unexpectedly without done',
            isAbort: false,
            missingDone: true,
          })
        }
      }
    } catch (err: unknown) {
      if (this.disposed) return
      const isAbort = Boolean(
        this.sseAbort.signal.aborted
        || (err instanceof Error && err.name === 'AbortError'),
      )
      this.push({
        kind: 'sse-error',
        message: err instanceof Error ? err.message : String(err),
        isAbort,
      })
    }
  }

  enqueueToolCall(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolResult> {
    if (this.disposed) {
      return Promise.resolve({
        content: [{ type: 'text', text: 'Turn already ended' }],
        isError: true,
      })
    }
    if (signal?.aborted) {
      return Promise.resolve({
        content: [{ type: 'text', text: 'MCP client disconnected before dispatch' }],
        isError: true,
      })
    }
    this.lastToolCallArrivedAt = Date.now()
    const callId = `gemini-mcp-${randomUUID()}`
    const argumentsJson = JSON.stringify(args)
    return new Promise<McpToolResult>((resolve, reject) => {
      let settled = false
      const cleanupAbort = () => {
        signal?.removeEventListener('abort', onClientAbort)
      }
      const wrappedResolve = (res: McpToolResult): boolean => {
        if (settled) return false
        settled = true
        cleanupAbort()
        resolve(res)
        return true
      }
      const wrappedReject = (err: Error) => {
        if (settled) return
        settled = true
        cleanupAbort()
        reject(err)
      }
      const call: PendingToolCall = {
        callId,
        name,
        arguments: argumentsJson,
        aborted: false,
        resolve: wrappedResolve,
        reject: wrappedReject,
      }
      const onClientAbort = () => {
        call.aborted = true
        // Remove from queue if not yet yielded to DSH, or drop from awaitingResults so a client
        // HTTP timeout (`REMOTE_TOOL_TIMEOUT`) never leaves a zombie entry blocking the turn.
        const qIdx = this.queue.findIndex(item => item.kind === 'tool-call' && item.call.callId === callId)
        if (qIdx !== -1) {
          this.queue.splice(qIdx, 1)
        }
        this.awaitingResults.delete(callId)
        wrappedResolve({
          content: [{ type: 'text', text: 'Tool call cancelled because MCP client disconnected' }],
          isError: true,
          ...(this.disposed && this.deferredCancelReason ? { nonErrorCancelReason: this.deferredCancelReason } : {}),
        })
      }
      signal?.addEventListener('abort', onClientAbort, { once: true })
      this.push({ kind: 'tool-call', call })
    })
  }

  hasAwaitingResults(): boolean {
    return this.awaitingResults.size > 0
  }

  parkUntilNextStep(signal: AbortSignal | undefined, onAbort: () => void): void {
    // The validated MCP callback proves the card advanced. The next call
    // may have the exact same key. Exclude time spent executing in DSH.
    this.checkApprovalTimeout(false)
    this.pressedCards.clear()
    this.unpark?.()
    this.parked = true
    this.parkedAt = Date.now()
    if (!signal || this.disposed) return
    if (signal.aborted) {
      onAbort()
      return
    }
    const listener = (): void => {
      this.unpark = undefined
      if (!this.disposed) onAbort()
    }
    signal.addEventListener('abort', listener, { once: true })
    this.unpark = () => {
      this.unpark = undefined
      signal.removeEventListener('abort', listener)
    }
  }

  resumeStep(): void {
    this.parked = false
    this.parkedAt = null
    this.unpark?.()
  }

  async deliverToolResults(
    messages: readonly RequestMessage[],
    attachments?: AttachmentStoreLike,
    signal?: AbortSignal,
    onDeferredReminders?: (reminders: readonly string[]) => void,
  ): Promise<number> {
    if (this.awaitingResults.size === 0) return 0
    const resolved: Array<{ pending: PendingToolCall; result: McpToolResult }> = []
    for (let i = messages.length - 1; i >= 0 && this.awaitingResults.size > 0; i--) {
      const m = messages[i]
      if (!m || m.role !== 'tool') continue
      const sourceObj = (m.source && typeof m.source === 'object') ? m.source as Record<string, unknown> : undefined
      const callId = m.toolCallId ?? (typeof sourceObj?.callId === 'string' ? sourceObj.callId : undefined)
      if (!callId) continue
      const pending = this.awaitingResults.get(callId)
      if (!pending) continue
      this.awaitingResults.delete(callId)
      if (pending.aborted) continue
      const content = await convertToolContentToMcpBlocks(
        m.content as Parameters<typeof convertToolContentToMcpBlocks>[0],
        attachments,
        signal,
      )
      if (pending.aborted) continue
      const result = { content, isError: Boolean(m.isError) }
      resolved.unshift({ pending, result: projectTeamReceipt(pending.name, result) })
    }
    let delivered = 0
    if (resolved.length > 0) {
      const inputInfo = await appendNewInput(resolved[resolved.length - 1]!.result, messages, attachments, signal)
      if (inputInfo.deferredReminders?.length) {
        onDeferredReminders?.(inputInfo.deferredReminders)
      }
      for (const { pending, result } of resolved) {
        if (pending.aborted) continue
        if (pending.resolve(result) !== false) {
          delivered++
        }
      }
      if (delivered > 0 && inputInfo.hasUserSteer && inputInfo.firstUserSteerIndex !== undefined) {
        this.pendingSteerFromIndex = this.pendingSteerFromIndex === null
          ? inputInfo.firstUserSteerIndex
          : Math.min(this.pendingSteerFromIndex, inputInfo.firstUserSteerIndex)
      }
    }
    if (delivered > 0 && this.awaitingResults.size > 0) {
      for (const pending of this.awaitingResults.values()) {
        pending.resolve({
          content: [{ type: 'text', text: 'Tool call did not receive a result from DSH (rejected, skipped, or failed)' }],
          isError: true,
        })
      }
      this.awaitingResults.clear()
    }
    return delivered
  }

  drainQueuedToolCalls(): PendingToolCall[] {
    const out: PendingToolCall[] = []
    let i = 0
    while (i < this.queue.length) {
      const item = this.queue[i]
      if (item && item.kind === 'tool-call') {
        if (!item.call.aborted) {
          out.push(item.call)
        }
        this.queue.splice(i, 1)
      } else {
        i++
      }
    }
    return out
  }

  async nextEvent(signal?: AbortSignal, idleTimeoutMs?: number): Promise<TurnQueueItem | 'aborted' | 'idle-timeout'> {
    if (this.queue.length > 0) {
      return this.queue.shift()!
    }
    if (this.disposed) return { kind: 'turn-teardown' }
    if (signal?.aborted) return 'aborted'
    return await new Promise<TurnQueueItem | 'aborted' | 'idle-timeout'>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        this.waiter = null
        resolve('aborted')
      }
      if (typeof idleTimeoutMs === 'number' && Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup()
          this.waiter = null
          resolve('idle-timeout')
        }, idleTimeoutMs)
        timer.unref?.()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiter = () => {
        cleanup()
        resolve(this.queue.shift() ?? { kind: 'turn-teardown' })
      }
    })
  }

  private settlePendingToolCalls(cancelReason?: NonErrorCancelReason): void {
    if (this.awaitingResults.size === 0 && this.deferredToolCalls.length === 0) return
    const reason = cancelReason ?? this.deferredCancelReason
    const cancelText = reason === 'user-steer'
      ? 'Tool call cancelled because a new user message interrupted the turn'
      : reason === 'context-injection'
        ? 'Tool call cancelled because updated session context interrupted the turn'
        : reason === 'compaction'
          ? 'Tool call cancelled because context compaction interrupted the turn'
          : 'Tool call cancelled because the DSH turn ended'
    const cancelResult: McpToolResult = {
      content: [{ type: 'text', text: cancelText }],
      isError: true,
      ...(reason ? { nonErrorCancelReason: reason } : {}),
    }
    for (const pending of this.awaitingResults.values()) {
      pending.resolve(cancelResult)
    }
    this.awaitingResults.clear()
    for (const call of this.deferredToolCalls) {
      call.resolve(cancelResult)
    }
    this.deferredToolCalls.length = 0
  }

  private teardownLocalState(cancelReason?: NonErrorCancelReason, deferPendingToolCalls = false): void {
    if (this.disposed) return
    this.disposed = true
    this.deferredCancelReason = cancelReason
    this.parked = false
    this.parkedAt = null
    this.unpark?.()
    const leave = this.leaveSession
    this.leaveSession = undefined
    leave?.()
    const disposeHook = this.onDispose
    this.onDispose = undefined
    disposeHook?.()
    this.sseAbort.abort()
    for (const item of this.queue) {
      if (item.kind === 'tool-call') {
        this.deferredToolCalls.push(item.call)
      }
    }
    this.queue.length = 0
    this.queue.push({ kind: 'turn-teardown' })
    if (!deferPendingToolCalls) {
      this.settlePendingToolCalls(cancelReason)
    }
    const w = this.waiter
    this.waiter = null
    w?.()
    for (const imgPath of this.images) {
      void unlink(imgPath).catch(() => undefined)
    }
  }

  /**
   * Disposes the turn and, when `abortGemini` is true, awaits daemon turn-stop settlement
   * (including active-pane Stop + first-message sidebar `chatId` harvest) BEFORE releasing
   * in-flight MCP tool calls and the per-session mutex. Stopping Gemini first prevents Gemini
   * Desktop from reacting to a cancelled MCP tool response with a phantom reply in the same chat.
   */
  async disposeAndSettle(
    abortGemini: boolean,
    releaseWindow = true,
    cancelReason?: NonErrorCancelReason,
  ): Promise<void> {
    this.teardownLocalState(cancelReason, abortGemini)
    const releaseLocks = () => {
      if (releaseWindow) {
        const lease = this.concurrencyLease
        this.concurrencyLease = undefined
        lease?.release()
        const rel = this.releaseWindowLock
        this.releaseWindowLock = undefined
        rel?.()
      }
    }
    if (!abortGemini) {
      if (this.settlePromise) {
        await this.settlePromise
      }
      this.settlePendingToolCalls(cancelReason)
      releaseLocks()
      return
    }

    if (!this.settlePromise) {
      this.settlePromise = (async () => {
        const outcome = await this.daemon.stopTurn(this.turnId)
        if (outcome && typeof outcome.submitted === 'boolean') {
          if (outcome.submitted) {
            this.deliveredToGemini = true
            if (outcome.chatId) {
              this.activeChatId = outcome.chatId
            }
            this.onDelivered?.(this.activeChatId, this.syncedCount)
          }
        } else if (this.activeChatId) {
          await this.daemon.stopChat(this.activeChatId)
        }
      })().catch(() => undefined)
    }

    try {
      await this.settlePromise
    } finally {
      this.settlePendingToolCalls(cancelReason)
      releaseLocks()
    }
  }

  dispose(
    abortGemini: boolean,
    releaseWindow = true,
    cancelReason?: NonErrorCancelReason,
  ): void {
    if (abortGemini) {
      void this.disposeAndSettle(true, releaseWindow, cancelReason)
      return
    }
    this.teardownLocalState(cancelReason)
    if (releaseWindow) {
      const lease = this.concurrencyLease
      this.concurrencyLease = undefined
      lease?.release()
      const rel = this.releaseWindowLock
      this.releaseWindowLock = undefined
      rel?.()
    }
  }
}

export interface ActiveSessionRegistry {
  enter?(sessionId: string, signal?: AbortSignal): () => void
  registerTurn?(sessionId: string, controller: ActiveTurnController): void
  getTurn?(sessionId: string): ActiveTurnController | undefined
  deleteTurn?(sessionId: string, controller: ActiveTurnController): void
  abortTurn?(sessionId: string): string | undefined
  markAborted?(sessionId: string, cancelReason?: NonErrorCancelReason): void
  wasRecentlyAborted?(sessionId: string): boolean
  getRecentAbortReason?(sessionId: string): NonErrorCancelReason | undefined
}

/**
 * Coordinates live Gemini turns between `DeepGeminiAdapter` and `McpBridgeServer`
 * so MCP tool calls are yielded natively to DSH's multi-step `agent-loop`.
 */
export class TurnBridgeRegistry implements ActiveSessionRegistry {
  private readonly turns = new Map<string, ActiveTurnController>()
  private readonly abortedSessions = new Map<string, NonErrorCancelReason | undefined>()
  private readonly settlingAborts = new Map<string, Promise<string | undefined>>()

  constructor(
    private readonly logger?: { warn(message: string): void; debug?(message: string): void },
  ) {}

  get activeTurnCount(): number {
    return this.turns.size
  }

  hasActiveTurns(): boolean {
    return this.turns.size > 0
  }

  getSingleActiveSessionId(): string | undefined {
    if (this.turns.size !== 1) return undefined
    return this.turns.keys().next().value
  }

  getActiveSessionIds(): string[] {
    return [...this.turns.keys()]
  }

  registerTurn(sessionId: string, controller: ActiveTurnController): void {
    this.abortedSessions.delete(sessionId)
    const prev = this.turns.get(sessionId)
    if (prev && prev !== controller) {
      prev.dispose(false)
    }
    this.turns.set(sessionId, controller)
  }

  getTurn(sessionId: string): ActiveTurnController | undefined {
    return this.turns.get(sessionId)
  }

  deleteTurn(sessionId: string, controller: ActiveTurnController): void {
    if (this.turns.get(sessionId) === controller) {
      this.turns.delete(sessionId)
    }
  }

  markAborted(sessionId: string, cancelReason?: NonErrorCancelReason): void {
    if (this.abortedSessions.has(sessionId)) {
      this.abortedSessions.delete(sessionId)
    } else if (this.abortedSessions.size >= MAX_ABORTED_SESSIONS) {
      const oldest = this.abortedSessions.keys().next().value
      if (oldest !== undefined) this.abortedSessions.delete(oldest)
    }
    this.abortedSessions.set(sessionId, cancelReason)
  }

  /**
   * Remains true after an abort/stop until the session explicitly registers its next turn,
   * preventing late cloud MCP callbacks (even >30s later) from executing outside an active turn.
   */
  wasRecentlyAborted(sessionId: string): boolean {
    return this.abortedSessions.has(sessionId)
  }

  getRecentAbortReason(sessionId: string): NonErrorCancelReason | undefined {
    return this.abortedSessions.get(sessionId)
  }

  /**
   * Immediately aborts any in-flight turn for `sessionId` and tracks its daemon stop settlement
   * so `waitSettled(sessionId)` can await Stop completion + first-turn `chatId` harvest.
   */
  abortTurn(sessionId: string): string | undefined {
    this.markAborted(sessionId)
    const active = this.turns.get(sessionId)
    if (!active) return undefined
    const initialChatId = active.activeChatId
    this.turns.delete(sessionId)
    const task = (async () => {
      await active.disposeAndSettle(true, true)
      return active.activeChatId ?? initialChatId
    })()
    const tracked = task.finally(() => {
      if (this.settlingAborts.get(sessionId) === tracked) {
        this.settlingAborts.delete(sessionId)
      }
    })
    this.settlingAborts.set(sessionId, tracked)
    return initialChatId
  }

  async waitSettled(sessionId: string): Promise<string | undefined> {
    const pending = this.settlingAborts.get(sessionId)
    return pending ? await pending : undefined
  }

  /**
   * Reclaims parked turns that have outlived `maxParkedMs` while their DSH session is no longer running
   * (e.g., DSH ended a turn with `blocked` without aborting the prior step's signal).
   */
  reapStaleParkedTurns(
    maxParkedMs: number,
    isSessionRunning: (sid: string) => boolean,
    now = Date.now(),
  ): string[] {
    const reaped: string[] = []
    for (const [sid, turn] of this.turns.entries()) {
      if (!turn.isParked || turn.parkedSince === null) continue
      if (now - turn.parkedSince < maxParkedMs) continue
      if (isSessionRunning(sid)) continue
      this.abortTurn(sid)
      reaped.push(sid)
    }
    return reaped
  }

  dispatchMcpToolCall(
    sid: string | undefined,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    turnNonce?: string,
    isToolAllowedForTurn?: (activeSid: string, toolName: string) => boolean,
  ): Promise<McpToolResult> | undefined {
    if (sid) {
      const exact = this.turns.get(sid)
      if (!exact) return undefined
      if (turnNonce && exact.turnNonce && turnNonce !== exact.turnNonce) {
        return Promise.resolve(exact.reportNonceMismatch(turnNonce, toolName, this.logger))
      }
      if (!turnNonce && exact.turnNonce) {
        this.logger?.debug?.(
          `deepgemini MCP call ${toolName} for session ${sid} omitted _dsh_turn (active="${exact.turnNonce}")`,
        )
      }
      if (isToolAllowedForTurn && !isToolAllowedForTurn(sid, toolName)) {
        return Promise.resolve({
          content: [{
            type: 'text',
            text: `Tool "${toolName}" is not declared in the active DSH turn for session "${sid}".`,
          }],
          isError: true,
        })
      }
      return exact.enqueueToolCall(toolName, args, signal)
    }
    if (this.turns.size === 1) {
      const entry = this.turns.entries().next().value
      if (!entry) return undefined
      const [soleSid, soleTurn] = entry
      if (turnNonce && soleTurn.turnNonce && turnNonce !== soleTurn.turnNonce) {
        return Promise.resolve(soleTurn.reportNonceMismatch(turnNonce, toolName, this.logger))
      }
      if (!turnNonce && soleTurn.turnNonce) {
        this.logger?.debug?.(
          `deepgemini MCP call ${toolName} for sole active session ${soleSid} omitted _dsh_turn (active="${soleTurn.turnNonce}")`,
        )
      }
      if (isToolAllowedForTurn && !isToolAllowedForTurn(soleSid, toolName)) {
        return Promise.resolve({
          content: [{
            type: 'text',
            text: `Missing _dsh_sid and tool "${toolName}" is not declared in the active DSH turn; pass _dsh_sid verbatim from the <dsh-turn sid="..."> message header.`,
          }],
          isError: true,
        })
      }
      return soleTurn.enqueueToolCall(toolName, args, signal)
    }
    return undefined
  }

  disposeAll(): void {
    for (const turn of this.turns.values()) {
      turn.dispose(false)
    }
    this.turns.clear()
    this.abortedSessions.clear()
    this.settlingAborts.clear()
  }
}
