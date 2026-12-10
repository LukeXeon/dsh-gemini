import { randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import type { AttachmentStoreLike, RequestMessage } from './dsh-types.js'
import type { DaemonClient, DaemonStreamEvent, SendTurnPayload } from './daemon-client.js'
import type { McpToolContentBlock } from './mcp-bridge.js'
import { appendNewInput, convertToolContentToMcpBlocks } from './adapter-prompt.js'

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

  async acquire(signal?: AbortSignal): Promise<({ release: () => void; yieldTemporarily: () => () => void }) | 'aborted'> {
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

  private makeLease(): { release: () => void; yieldTemporarily: () => () => void } {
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
      yieldTemporarily: () => {
        if (closed || !held) return () => {}
        held = false
        this.grantNextOrDecrement()
        let reclaimed = false
        return () => {
          if (reclaimed || closed) return
          reclaimed = true
          // Reclaim synchronously without deadlocking active turns; temporary slight over-subscription
          // upon parent wakeup drains naturally as turns complete.
          held = true
          this.active++
        }
      },
    }
  }
}

export interface McpToolResult {
  content: McpToolContentBlock[]
  isError?: boolean
}

export interface PendingToolCall {
  callId: string
  name: string
  arguments: string
  resolve: (result: McpToolResult) => void
  reject: (err: Error) => void
}

export type TurnQueueItem =
  | { kind: 'sse'; ev: DaemonStreamEvent }
  | { kind: 'tool-call'; call: PendingToolCall }
  | { kind: 'preempt-next-step' }
  | { kind: 'sse-error'; message: string; isAbort: boolean }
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
  private preempted = false
  private parked = false
  private settlePromise: Promise<void> | null = null
  private unpark: (() => void) | undefined
  private leaveSession: (() => void) | undefined
  private concurrencyLease: { release: () => void; yieldTemporarily: () => () => void } | undefined

  readonly awaitingResults = new Map<string, PendingToolCall>()
  readonly pressedCards = new Set<string>()
  readonly requestedModel: string | undefined
  activeChatId: string | undefined
  deliveredToGemini = false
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
    concurrencyLease?: { release: () => void; yieldTemporarily: () => () => void },
    requestedModel?: string,
  ) {
    this.activeChatId = initialChatId
    this.concurrencyLease = concurrencyLease
    this.requestedModel = requestedModel
    void this.pumpSse(payload)
  }

  detachWindowLock(): (() => void) | undefined {
    const fn = this.releaseWindowLock
    this.releaseWindowLock = undefined
    return fn
  }

  detachConcurrencyLease(): { release: () => void; yieldTemporarily: () => () => void } | undefined {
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

  get isPreempted(): boolean {
    return this.preempted
  }

  get isParked(): boolean {
    return this.parked
  }

  /**
   * Marks this turn preempted when DSH splices new `next-step` input (`⬆️` steer or context injection).
   * If the turn is actively thinking/streaming (`!this.parked`), wakes `nextEvent()` immediately so the
   * adapter stops `Gemini.app` and loops straight to the next step with the supplemented input.
   */
  preemptForNextStep(): boolean {
    if (this.disposed || this.preempted || this.parked) return false
    this.preempted = true
    this.push({ kind: 'preempt-next-step' })
    return true
  }

  private push(item: TurnQueueItem): void {
    this.queue.push(item)
    const w = this.waiter
    this.waiter = null
    w?.()
  }

  private async pumpSse(payload: SendTurnPayload): Promise<void> {
    try {
      for await (const ev of this.daemon.sendTurnStream(payload, this.sseAbort.signal)) {
        if (this.disposed) return
        if (ev.type === 'submitted') {
          this.deliveredToGemini = true
          if (ev.chatId) {
            this.activeChatId = ev.chatId
          }
          this.onDelivered?.(this.activeChatId, this.syncedCount)
        } else if (ev.type === 'started' || ev.type === 'observation' || ev.type === 'done') {
          if (ev.chatId) {
            this.activeChatId = ev.chatId
          }
          if (ev.type === 'started' || ev.type === 'observation') {
            this.deliveredToGemini = true
            this.onDelivered?.(this.activeChatId, this.syncedCount)
          }
          if ((ev.type === 'observation' || ev.type === 'done') && ev.chatTitle) {
            this.onChatTitle?.(ev.chatTitle)
          }
        }
        this.push({ kind: 'sse', ev })
      }
      if (!this.disposed) {
        this.push({ kind: 'sse-end' })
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
      const wrappedResolve = (res: McpToolResult) => {
        if (settled) return
        settled = true
        cleanupAbort()
        resolve(res)
      }
      const wrappedReject = (err: Error) => {
        if (settled) return
        settled = true
        cleanupAbort()
        reject(err)
      }
      const onClientAbort = () => {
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
        })
      }
      signal?.addEventListener('abort', onClientAbort, { once: true })
      this.push({
        kind: 'tool-call',
        call: { callId, name, arguments: argumentsJson, resolve: wrappedResolve, reject: wrappedReject },
      })
    })
  }

  hasAwaitingResults(): boolean {
    return this.awaitingResults.size > 0
  }

  parkUntilNextStep(signal: AbortSignal | undefined, onAbort: () => void): void {
    this.unpark?.()
    this.parked = true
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
    this.unpark?.()
  }

  async deliverToolResults(
    messages: readonly RequestMessage[],
    attachments?: AttachmentStoreLike,
    signal?: AbortSignal,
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
      const content = await convertToolContentToMcpBlocks(
        m.content as Parameters<typeof convertToolContentToMcpBlocks>[0],
        attachments,
        signal,
      )
      resolved.unshift({ pending, result: { content, isError: Boolean(m.isError) } })
    }
    const delivered = resolved.length
    if (delivered > 0) {
      await appendNewInput(resolved[delivered - 1]!.result, messages, attachments, signal)
      for (const { pending, result } of resolved) {
        pending.resolve(result)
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
        out.push(item.call)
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
        resolve(this.queue.shift() ?? { kind: 'sse-end' })
      }
    })
  }

  private teardownLocalState(): void {
    if (this.disposed) return
    this.disposed = true
    this.parked = false
    this.unpark?.()
    const leave = this.leaveSession
    this.leaveSession = undefined
    leave?.()
    this.sseAbort.abort()
    const cancelResult: McpToolResult = {
      content: [{ type: 'text', text: 'Tool call cancelled because the DSH turn ended' }],
      isError: true,
    }
    for (const pending of this.awaitingResults.values()) {
      pending.resolve(cancelResult)
    }
    this.awaitingResults.clear()
    for (const item of this.queue) {
      if (item.kind === 'tool-call') {
        item.call.resolve(cancelResult)
      }
    }
    this.queue.length = 0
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
   * the per-session mutex so a follow-up turn or archive cleanup never races an unsettled first message.
   */
  async disposeAndSettle(abortGemini: boolean, releaseWindow = true): Promise<void> {
    this.teardownLocalState()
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
      releaseLocks()
    }
  }

  dispose(abortGemini: boolean, releaseWindow = true): void {
    if (abortGemini) {
      void this.disposeAndSettle(true, releaseWindow)
      return
    }
    this.teardownLocalState()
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
  preemptForNextStep?(sessionId: string): boolean
  abortTurn?(sessionId: string): string | undefined
  markAborted?(sessionId: string): void
  wasRecentlyAborted?(sessionId: string): boolean
}

/**
 * Coordinates live Gemini turns between `GeminiDesktopAdapter` and `McpBridgeServer`
 * so MCP tool calls are yielded natively to DSH's multi-step `agent-loop`.
 */
export class TurnBridgeRegistry implements ActiveSessionRegistry {
  private readonly turns = new Map<string, ActiveTurnController>()
  private readonly abortedSessions = new Set<string>()
  private readonly settlingAborts = new Map<string, Promise<string | undefined>>()

  get activeTurnCount(): number {
    return this.turns.size
  }

  hasActiveTurns(): boolean {
    return this.turns.size > 0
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

  preemptForNextStep(sessionId: string): boolean {
    const active = this.turns.get(sessionId)
    return active ? active.preemptForNextStep() : false
  }

  markAborted(sessionId: string): void {
    if (this.abortedSessions.has(sessionId)) {
      this.abortedSessions.delete(sessionId)
    } else if (this.abortedSessions.size >= MAX_ABORTED_SESSIONS) {
      const oldest = this.abortedSessions.values().next().value
      if (oldest !== undefined) this.abortedSessions.delete(oldest)
    }
    this.abortedSessions.add(sessionId)
  }

  /**
   * Remains true after an abort/stop until the session explicitly registers its next turn,
   * preventing late cloud MCP callbacks (even >30s later) from executing outside an active turn.
   */
  wasRecentlyAborted(sessionId: string): boolean {
    return this.abortedSessions.has(sessionId)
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

  dispatchMcpToolCall(
    sid: string | undefined,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolResult> | undefined {
    if (sid) {
      const exact = this.turns.get(sid)
      return exact ? exact.enqueueToolCall(toolName, args, signal) : undefined
    }
    if (this.turns.size === 1) {
      return this.turns.values().next().value?.enqueueToolCall(toolName, args, signal)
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
