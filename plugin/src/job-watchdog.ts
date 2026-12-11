import { randomUUID } from 'node:crypto'
import type {
  AgentLike,
  DshContext,
  JobEventLike,
  JobRegistryLike,
  JobViewLike,
  UserNoticeMessageLike,
} from './dsh-types.js'

const INTERACTIVE_PROBE_SILENCE_MS = 20_000
const SILENCE_BACKOFF_SCHEDULE_MS = [90_000, 180_000, 360_000, 720_000] as const
const HARD_WALL_CLOCK_MS = 10 * 60_000
const MAX_WALL_CLOCK_NUDGES = 2
const MAX_TOTAL_NUDGES_PER_JOB = 6
const TICK_INTERVAL_MS = 5_000
const TAIL_READ_BYTES = 1024
const TAIL_MAX_LINES = 10
const CONTEXT_SUMMARY_MAX_CHARS = 120

// Strip common ANSI CSI/OSC escape sequences before matching interactive prompts or rendering snapshots.
const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)
const ANSI_ESCAPE_RE = new RegExp(`${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`, 'g')

const INTERACTIVE_PROMPT_RULES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:\[y\/n\]|\[n\/y\]|\(y\/n\)|\(yes\/no\)|\[yes\/no\])/i, reason: 'interactive yes/no confirmation prompt' },
  { pattern: /\b(?:continue|proceed|overwrite\b[^?\n]*|are you sure[^?\n]*)\?\s*$/i, reason: 'interactive confirmation prompt' },
  { pattern: /\b(?:password|passphrase|enter pin|verification code|otp|2fa code|username|login)\s*(?:\([^)\n]*\))?\s*:\s*$/i, reason: 'credential or authentication prompt' },
  { pattern: /\bpress (?:any key|enter|return) to\b/i, reason: 'interactive keypress prompt' },
  { pattern: /(?:--more--|\(end\)|lines \d+-\d+.*(?:\(end\)|%))\s*$/i, reason: 'interactive pager waiting for input' },
  { pattern: /^(?:enter|select|choose|input|confirm|type)\b[^:\n?]{0,80}[?:]\s*$/i, reason: 'interactive input prompt' },
]

export interface JobWatchdogOptions {
  jobs: JobRegistryLike
  agents: DshContext['agents']
  providerId: string
  logger: DshContext['logger']
  now?: () => number
  tickIntervalMs?: number
  interactiveProbeSilenceMs?: number
  silenceBackoffScheduleMs?: readonly number[]
  hardWallClockMs?: number
  maxWallClockNudges?: number
  maxTotalNudges?: number
}

interface TrackedJob {
  id: string
  kind: string
  label: string
  owner: string
  startedAt: number
  lastActivityAt: number
  lastOutputTotal: number
  interactiveCheckedAtTotal: number
  silenceNudges: number
  wallClockNudges: number
  totalNudges: number
  lastNudgeAt: number | null
}

type StallTrigger =
  | { kind: 'interactive'; reason: string; tail: string }
  | { kind: 'silence'; silentMs: number; tail: string }
  | { kind: 'wall-clock'; elapsedMs: number; tail: string }

/**
 * Strips ANSI escape sequences and detects high-confidence interactive stdin prompts
 * (confirmations, passwords, pagers) at the tail of a silent job's output.
 */
export function detectInteractivePrompt(rawTail: string): string | null {
  if (!rawTail) return null
  const clean = rawTail.replace(ANSI_ESCAPE_RE, '')
  const lines = clean.split(/\r?\n/)
  let lastNonEmpty = ''
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? ''
    if (line.length > 0) {
      lastNonEmpty = line
      break
    }
  }
  if (!lastNonEmpty || lastNonEmpty.length > 160) return null
  for (const rule of INTERACTIVE_PROMPT_RULES) {
    if (rule.pattern.test(lastNonEmpty)) {
      return rule.reason
    }
  }
  return null
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000))
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (min === 0) return `${sec}s`
  if (sec === 0) return `${min}m`
  return `${min}m${sec}s`
}

function boundSummary(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  return singleLine.length <= CONTEXT_SUMMARY_MAX_CHARS
    ? singleLine
    : `${singleLine.slice(0, CONTEXT_SUMMARY_MAX_CHARS - 1)}…`
}

function compactLabel(label: string): string {
  const trimmed = label.trimStart()
  const nl = trimmed.indexOf('\n')
  const first = nl === -1 ? trimmed : `${trimmed.slice(0, nl)}…`
  return first.length <= 80 ? first : `${first.slice(0, 79)}…`
}

function formatTailSnapshot(rawTail: string): string {
  const clean = rawTail.replace(ANSI_ESCAPE_RE, '').trimEnd()
  if (!clean) return ''
  const lines = clean.split(/\r?\n/)
  const slice = lines.length > TAIL_MAX_LINES ? lines.slice(-TAIL_MAX_LINES) : lines
  return slice.join('\n')
}

function createWatchdogNotice(text: string, summary: string): UserNoticeMessageLike {
  return Object.freeze({
    id: randomUUID(),
    role: 'user' as const,
    content: Object.freeze([Object.freeze({ type: 'text' as const, text })]),
    source: Object.freeze({
      kind: 'dsh-gemini',
      form: 'notice' as const,
      summary: boundSummary(summary),
    }),
  })
}

/**
 * Watches DSH background jobs owned by `dsh-gemini` sessions and wakes up idle Gemini turns
 * when a job appears stalled (interactive stdin wait, prolonged output silence, or runaway wall-clock).
 *
 * Designed to pair with the 15s MCP wait clamp: Gemini ends its turn instead of busy-polling,
 * `tool-jobs` wakes it on normal completion, and this watchdog catches jobs that hang forever.
 */
export class JobStallWatchdog {
  private readonly tracked = new Map<string, TrackedJob>()
  private readonly now: () => number
  private readonly tickIntervalMs: number
  private readonly interactiveProbeSilenceMs: number
  private readonly silenceScheduleMs: readonly number[]
  private readonly hardWallClockMs: number
  private readonly maxWallClockNudges: number
  private readonly maxTotalNudges: number
  private unsubscribe: (() => void) | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private disposed = false

  constructor(private readonly opts: JobWatchdogOptions) {
    this.now = opts.now ?? (() => Date.now())
    this.tickIntervalMs = opts.tickIntervalMs ?? TICK_INTERVAL_MS
    this.interactiveProbeSilenceMs = opts.interactiveProbeSilenceMs ?? INTERACTIVE_PROBE_SILENCE_MS
    this.silenceScheduleMs = opts.silenceBackoffScheduleMs ?? SILENCE_BACKOFF_SCHEDULE_MS
    this.hardWallClockMs = opts.hardWallClockMs ?? HARD_WALL_CLOCK_MS
    this.maxWallClockNudges = opts.maxWallClockNudges ?? MAX_WALL_CLOCK_NUDGES
    this.maxTotalNudges = opts.maxTotalNudges ?? MAX_TOTAL_NUDGES_PER_JOB
  }

  start(): () => void {
    if (this.disposed || this.unsubscribe) {
      return () => this.stop()
    }
    this.seedExistingJobs()
    this.unsubscribe = this.opts.jobs.events.subscribe(
      { owners: 'all' },
      (event) => this.handleJobEvent(event),
    )
    return () => this.stop()
  }

  stop(): void {
    this.disposed = true
    if (this.unsubscribe) {
      try {
        this.unsubscribe()
      } catch {
        // Ignore teardown errors.
      }
      this.unsubscribe = null
    }
    this.stopTimer()
    this.tracked.clear()
  }

  get trackedCount(): number {
    return this.tracked.size
  }

  /** Exposed for deterministic unit testing without real timers. */
  tick(): void {
    if (this.disposed || this.tracked.size === 0) return
    const now = this.now()
    for (const entry of Array.from(this.tracked.values())) {
      this.evaluateEntry(entry, now)
    }
    if (this.tracked.size === 0) {
      this.stopTimer()
    }
  }

  private seedExistingJobs(): void {
    const listedAgents = this.opts.agents.list?.()
    if (!Array.isArray(listedAgents)) return
    for (const raw of listedAgents) {
      const agent = raw as AgentLike | undefined
      const ownerId = agent?.session?.id
      if (!ownerId || !this.isGeminiAgent(agent)) continue
      try {
        const jobs = this.opts.jobs.list(ownerId)
        for (const job of jobs) {
          if (job.status === 'running' && job.owner === ownerId) {
            this.trackJob(job)
          }
        }
      } catch {
        // Ignore if listing for an agent fails during startup.
      }
    }
  }

  private handleJobEvent(event: JobEventLike): void {
    if (this.disposed) return
    if (event.type === 'registered') {
      if (event.job.status === 'running' && event.job.owner) {
        this.trackJob(event.job)
      }
      return
    }
    if (event.type === 'settled' || event.type === 'removed' || event.type === 'stopping') {
      this.tracked.delete(event.job.id)
      if (this.tracked.size === 0) this.stopTimer()
      return
    }
    if (event.type === 'progress') {
      const entry = this.tracked.get(event.job.id)
      if (entry) {
        entry.lastActivityAt = this.now()
        entry.silenceNudges = 0
        entry.lastNudgeAt = null
      }
      return
    }
    if (event.type === 'output') {
      const entry = this.tracked.get(event.id)
      if (entry && event.total > entry.lastOutputTotal) {
        entry.lastOutputTotal = event.total
        entry.lastActivityAt = this.now()
        entry.silenceNudges = 0
        entry.lastNudgeAt = null
      }
    }
  }

  private trackJob(job: JobViewLike): void {
    if (!job.owner) return
    const agent = this.opts.agents.get(job.owner)
    if (agent && !this.isGeminiAgent(agent)) return
    const startedAt = typeof job.startedAt === 'number' && Number.isFinite(job.startedAt)
      ? job.startedAt
      : this.now()
    const total = job.output?.total ?? 0
    this.tracked.set(job.id, {
      id: job.id,
      kind: job.kind,
      label: job.label,
      owner: job.owner,
      startedAt,
      lastActivityAt: Math.max(startedAt, this.now()),
      lastOutputTotal: total,
      interactiveCheckedAtTotal: -1,
      silenceNudges: 0,
      wallClockNudges: 0,
      totalNudges: 0,
      lastNudgeAt: null,
    })
    this.ensureTimer()
  }

  private ensureTimer(): void {
    if (this.timer || this.disposed) return
    this.timer = setInterval(() => this.tick(), this.tickIntervalMs)
    this.timer.unref?.()
  }

  private stopTimer(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  private isGeminiAgent(agent: AgentLike): boolean {
    const provider = agent.session?.requestHeader?.()?.config?.provider
    return provider === this.opts.providerId
  }

  private readTail(id: string, owner: string, totalBytes: number): string {
    if (totalBytes <= 0 || typeof this.opts.jobs.readAt !== 'function') return ''
    try {
      const from = Math.max(0, totalBytes - TAIL_READ_BYTES)
      const res = this.opts.jobs.readAt(id, from, owner)
      if (!res || !Array.isArray(res.chunks) || res.chunks.length === 0) return ''
      return res.chunks.map(c => c.text).join('')
    } catch {
      return ''
    }
  }

  private evaluateEntry(entry: TrackedJob, now: number): void {
    if (entry.totalNudges >= this.maxTotalNudges) return

    const silentMs = Math.max(0, now - entry.lastActivityAt)
    const elapsedMs = Math.max(0, now - entry.startedAt)
    const sinceLastNudgeMs = entry.lastNudgeAt === null
      ? silentMs
      : Math.max(0, now - entry.lastNudgeAt)

    let trigger: StallTrigger | null = null

    // 1. Fast-path: interactive stdin prompt detected after brief silence.
    if (
      entry.silenceNudges === 0
      && silentMs >= this.interactiveProbeSilenceMs
      && entry.lastOutputTotal > 0
      && entry.interactiveCheckedAtTotal !== entry.lastOutputTotal
    ) {
      const tail = this.readTail(entry.id, entry.owner, entry.lastOutputTotal)
      const reason = detectInteractivePrompt(tail)
      if (reason) {
        trigger = { kind: 'interactive', reason, tail }
      } else {
        entry.interactiveCheckedAtTotal = entry.lastOutputTotal
      }
    }

    // 2. Silence stall with exponential backoff.
    if (!trigger && entry.silenceNudges < this.silenceScheduleMs.length) {
      const thresholdMs = this.silenceScheduleMs[entry.silenceNudges]!
      if (sinceLastNudgeMs >= thresholdMs) {
        const tail = this.readTail(entry.id, entry.owner, entry.lastOutputTotal)
        trigger = { kind: 'silence', silentMs, tail }
      }
    }

    // 3. Hard wall-clock cap for jobs that keep logging without exiting (e.g. infinite loops / forgotten servers).
    // Suppressed once silence nudges have paused, and spaced by at least `hardWallClockMs` from any prior nudge.
    const wallClockCooldownOk = entry.lastNudgeAt === null || (now - entry.lastNudgeAt) >= this.hardWallClockMs
    if (
      !trigger
      && entry.silenceNudges < this.silenceScheduleMs.length
      && entry.wallClockNudges < this.maxWallClockNudges
      && elapsedMs >= this.hardWallClockMs * (entry.wallClockNudges + 1)
      && wallClockCooldownOk
    ) {
      const tail = this.readTail(entry.id, entry.owner, entry.lastOutputTotal)
      trigger = { kind: 'wall-clock', elapsedMs, tail }
    }

    if (!trigger) return

    // Gate: verify owner agent exists, uses dsh-gemini, is idle, and has an empty inbox.
    const agent = this.opts.agents.get(entry.owner)
    if (!agent) {
      this.tracked.delete(entry.id)
      return
    }
    if (!this.isGeminiAgent(agent)) {
      this.tracked.delete(entry.id)
      return
    }
    if (agent.status !== 'idle') return
    if ((agent.inbox?.nextTurn?.length ?? 0) > 0 || (agent.inbox?.nextStep?.length ?? 0) > 0) return
    if (typeof agent.followup !== 'function') return

    // Confirm the job is still running right before waking Gemini.
    try {
      const live = this.opts.jobs.get(entry.id, entry.owner)
      if (!live || live.status !== 'running') {
        this.tracked.delete(entry.id)
        return
      }
      entry.lastOutputTotal = live.output?.total ?? entry.lastOutputTotal
    } catch {
      this.tracked.delete(entry.id)
      return
    }

    entry.totalNudges += 1
    entry.lastNudgeAt = now
    if (trigger.kind === 'wall-clock') {
      entry.wallClockNudges += 1
    } else {
      entry.silenceNudges += 1
    }

    const willStopAutoNudging = entry.totalNudges >= this.maxTotalNudges
      || (trigger.kind === 'wall-clock'
        ? entry.wallClockNudges >= this.maxWallClockNudges
        : entry.silenceNudges >= this.silenceScheduleMs.length)

    const { text, summary } = this.buildNotice(entry, trigger, elapsedMs, silentMs, willStopAutoNudging)
    try {
      agent.followup(createWatchdogNotice(text, summary))
      this.opts.logger.info(
        `dsh-gemini job-watchdog woke session ${entry.owner} for ${entry.id} (${trigger.kind}, nudge=${entry.totalNudges}/${this.maxTotalNudges})`,
      )
    } catch (err: unknown) {
      this.opts.logger.debug(`dsh-gemini job-watchdog wakeup failed for ${entry.id}: ${String(err)}`)
    }
  }

  private buildNotice(
    entry: TrackedJob,
    trigger: StallTrigger,
    elapsedMs: number,
    silentMs: number,
    isFinal: boolean,
  ): { text: string; summary: string } {
    const label = compactLabel(entry.label)
    const elapsedStr = formatDuration(elapsedMs)
    const silentStr = formatDuration(silentMs)

    let headline: string
    let summary: string
    if (trigger.kind === 'interactive') {
      headline = `background job ${entry.id} (${entry.kind}: ${label}) appears blocked on an ${trigger.reason} after running ${elapsedStr} (silent for ${silentStr}).`
      summary = `stalled job ${entry.id} (${trigger.reason})`
    } else if (trigger.kind === 'wall-clock') {
      headline = `background job ${entry.id} (${entry.kind}: ${label}) has been running for ${elapsedStr} without exiting.`
      summary = `long-running job ${entry.id} (${elapsedStr})`
    } else {
      headline = `background job ${entry.id} (${entry.kind}: ${label}) has produced no new output for ${silentStr} (running ${elapsedStr} total).`
      summary = `silent job ${entry.id} (no output for ${silentStr})`
    }

    const tailSnapshot = formatTailSnapshot(trigger.tail)
    const tailSection = tailSnapshot
      ? `\nRecent output tail (non-consuming snapshot):\n\`\`\`\n${tailSnapshot}\n\`\`\``
      : '\nNo output has been produced by this job yet.'

    const guidance = isFinal
      ? '\nAction: Inspect whether this job is hung, waiting for stdin, or no longer needed — call job_kill to stop it (and retry with non-interactive flags if appropriate), or inform the user. Automatic stall checks for this job will now pause until it exits or produces new output.'
      : '\nAction: If it is hung, waiting for interactive input, or stuck in a loop, call job_kill (and retry non-interactively if needed). If this is a healthy long-running task (e.g. compilation/download), briefly update the user and end your turn — DSH will wake you on completion or check again later with backoff.'

    return {
      text: `[dsh-gemini watchdog] ${headline}${tailSection}${guidance}`,
      summary,
    }
  }
}
