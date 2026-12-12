import type { GenerateOptions, RequestMessage } from './dsh-types.js'
import type { McpToolSchema } from './mcp-bridge.js'
import { extractSystemAndDeveloperInstructions } from './adapter-prompt.js'

export const SESSION_CONTEXT_TOOL_NAME = 'get_session_context'

const MAX_RESTORED_CONTEXT_CHARS = 48_000
const MAX_WORKSPACE_INSTRUCTIONS_CHARS = 32_000
const MAX_RUNTIME_CONTEXT_CHARS = 6_000
const MAX_SKILLS_CATALOG_CHARS = 6_000
const MAX_PERSISTED_FIELD_CHARS = 64_000

export interface SessionContextSnapshot {
  /** Workspace instruction blocks (e.g. AGENTS.md / CLAUDE.md, `source.kind === 'agent-instructions'`). */
  workspaceInstructions: string[]
  /** Latest session runtime context reminder (cwd, sandbox policy, approvals, collaborators). */
  runtimeContext?: string
  /** Latest available skills catalog reminder, if present. */
  skillsCatalog?: string
  /** Latest active system/developer instructions (including Plan Mode and DSH host rules). */
  systemInstructions?: string
  /** Snapshot update timestamp (epoch ms). */
  updatedAt: number
}

function getSourceKind(msg: RequestMessage): string | undefined {
  if (!msg.source || typeof msg.source !== 'object') return undefined
  const kind = (msg.source as Record<string, unknown>).kind
  return typeof kind === 'string' ? kind : undefined
}

function extractPlainText(msg: RequestMessage): string {
  if (typeof msg.content === 'string') return msg.content.trim()
  if (!Array.isArray(msg.content)) return ''
  const parts: string[] = []
  for (const block of msg.content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim()
      if (trimmed) parts.push(trimmed)
    }
  }
  return parts.join('\n').trim()
}

function isSystemReminder(text: string): boolean {
  return text.startsWith('<system-reminder>') && text.endsWith('</system-reminder>')
}

function isWorkspaceInstructionMessage(msg: RequestMessage, text: string): boolean {
  if (msg.role !== 'user' || !text) return false
  const kind = getSourceKind(msg)
  if (kind === 'agent-instructions') return true
  if (!isSystemReminder(text)) return false
  return /\bInstructions from:/i.test(text)
}

function isRuntimeContextMessage(msg: RequestMessage, text: string): boolean {
  if (msg.role !== 'user' || !text) return false
  const kind = getSourceKind(msg)
  if (kind === 'runtime-context') return true
  if (!isSystemReminder(text)) return false
  return text.includes('The following information describes your current session:')
}

function isSkillsCatalogMessage(msg: RequestMessage, text: string): boolean {
  if (msg.role !== 'user' || !text) return false
  const kind = getSourceKind(msg)
  if (kind === 'skills-catalog' || kind === 'available-skills') return true
  if (!isSystemReminder(text)) return false
  return text.includes('<available_skills>')
}

function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 64) return text.slice(0, Math.max(0, maxChars))
  const headLen = Math.floor(maxChars * 0.45)
  const tailLen = Math.max(0, maxChars - headLen)
  return `${text.slice(0, headLen)}\n...[middle truncated]...\n${text.slice(text.length - tailLen)}`
}

/**
 * Extracts and merges the authoritative pinned context for a DSH session.
 * Preserves previously cached workspace instructions / runtime context / skills / system rules
 * when DSH-side compaction folds away Turn 1 messages.
 */
export function extractSessionContextSnapshot(
  options: GenerateOptions,
  prev?: SessionContextSnapshot,
): SessionContextSnapshot | undefined {
  const seenWorkspace = new Set<string>()
  const nextWorkspace: string[] = []
  let nextRuntime: string | undefined
  let nextSkills: string | undefined

  for (const m of options.messages) {
    if (!m || m.role !== 'user') continue
    const text = extractPlainText(m)
    if (!text) continue
    if (isWorkspaceInstructionMessage(m, text)) {
      if (!seenWorkspace.has(text)) {
        seenWorkspace.add(text)
        nextWorkspace.push(clipMiddle(text, MAX_PERSISTED_FIELD_CHARS))
      }
      continue
    }
    if (isRuntimeContextMessage(m, text)) {
      nextRuntime = clipMiddle(text, MAX_PERSISTED_FIELD_CHARS)
      continue
    }
    if (isSkillsCatalogMessage(m, text)) {
      nextSkills = clipMiddle(text, MAX_PERSISTED_FIELD_CHARS)
    }
  }

  const sysInfo = extractSystemAndDeveloperInstructions(options)
  const nextSystem = sysInfo.fullText
    ? clipMiddle(sysInfo.fullText, MAX_PERSISTED_FIELD_CHARS)
    : undefined

  const workspaceInstructions = nextWorkspace.length > 0
    ? nextWorkspace
    : (prev?.workspaceInstructions ? [...prev.workspaceInstructions] : [])
  const runtimeContext = nextRuntime ?? prev?.runtimeContext
  const skillsCatalog = nextSkills ?? prev?.skillsCatalog
  const systemInstructions = nextSystem ?? prev?.systemInstructions

  if (
    workspaceInstructions.length === 0
    && !runtimeContext
    && !skillsCatalog
    && !systemInstructions
  ) {
    return undefined
  }

  return {
    workspaceInstructions,
    ...(runtimeContext ? { runtimeContext } : {}),
    ...(skillsCatalog ? { skillsCatalog } : {}),
    ...(systemInstructions ? { systemInstructions } : {}),
    updatedAt: Date.now(),
  }
}

export function isSameSessionContextSnapshot(
  a: SessionContextSnapshot | undefined,
  b: SessionContextSnapshot,
): boolean {
  if (!a) return false
  if (a.runtimeContext !== b.runtimeContext) return false
  if (a.skillsCatalog !== b.skillsCatalog) return false
  if (a.systemInstructions !== b.systemInstructions) return false
  if (a.workspaceInstructions.length !== b.workspaceInstructions.length) return false
  for (let i = 0; i < a.workspaceInstructions.length; i++) {
    if (a.workspaceInstructions[i] !== b.workspaceInstructions[i]) return false
  }
  return true
}

export function sanitizePersistedSessionContext(v: unknown): SessionContextSnapshot | undefined {
  if (!v || typeof v !== 'object') return undefined
  const obj = v as Record<string, unknown>
  const workspaceInstructions: string[] = []
  if (Array.isArray(obj.workspaceInstructions)) {
    for (const item of obj.workspaceInstructions) {
      if (typeof item === 'string' && item.trim()) {
        workspaceInstructions.push(clipMiddle(item.trim(), MAX_PERSISTED_FIELD_CHARS))
      }
    }
  }
  const runtimeContext = typeof obj.runtimeContext === 'string' && obj.runtimeContext.trim()
    ? clipMiddle(obj.runtimeContext.trim(), MAX_PERSISTED_FIELD_CHARS)
    : undefined
  const skillsCatalog = typeof obj.skillsCatalog === 'string' && obj.skillsCatalog.trim()
    ? clipMiddle(obj.skillsCatalog.trim(), MAX_PERSISTED_FIELD_CHARS)
    : undefined
  const systemInstructions = typeof obj.systemInstructions === 'string' && obj.systemInstructions.trim()
    ? clipMiddle(obj.systemInstructions.trim(), MAX_PERSISTED_FIELD_CHARS)
    : undefined
  if (
    workspaceInstructions.length === 0
    && !runtimeContext
    && !skillsCatalog
    && !systemInstructions
  ) {
    return undefined
  }
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
    ? obj.updatedAt
    : Date.now()
  return {
    workspaceInstructions,
    ...(runtimeContext ? { runtimeContext } : {}),
    ...(skillsCatalog ? { skillsCatalog } : {}),
    ...(systemInstructions ? { systemInstructions } : {}),
    updatedAt,
  }
}

/**
 * Renders the restored context payload for `get_session_context`, prioritizing
 * workspace instructions (`AGENTS.md` / `CLAUDE.md`) and runtime context ahead of
 * general system instructions within a bounded total character budget.
 */
export function formatRestoredSessionContext(
  sid: string,
  snapshot: SessionContextSnapshot,
): string {
  const sections: string[] = []
  let remaining = MAX_RESTORED_CONTEXT_CHARS

  if (snapshot.workspaceInstructions.length > 0) {
    const joined = snapshot.workspaceInstructions.join('\n\n')
    const body = clipMiddle(joined, Math.min(MAX_WORKSPACE_INSTRUCTIONS_CHARS, remaining))
    remaining = Math.max(0, remaining - body.length)
    sections.push(`<dsh-workspace-instructions>\n${body}\n</dsh-workspace-instructions>`)
  }

  if (snapshot.runtimeContext && remaining > 256) {
    const body = clipMiddle(snapshot.runtimeContext, Math.min(MAX_RUNTIME_CONTEXT_CHARS, remaining))
    remaining = Math.max(0, remaining - body.length)
    sections.push(`<dsh-runtime-context>\n${body}\n</dsh-runtime-context>`)
  }

  if (snapshot.skillsCatalog && remaining > 256) {
    const body = clipMiddle(snapshot.skillsCatalog, Math.min(MAX_SKILLS_CATALOG_CHARS, remaining))
    remaining = Math.max(0, remaining - body.length)
    sections.push(`<dsh-available-skills>\n${body}\n</dsh-available-skills>`)
  }

  if (snapshot.systemInstructions && remaining > 256) {
    const body = clipMiddle(snapshot.systemInstructions, remaining)
    sections.push(`<dsh-system>\n${body}\n</dsh-system>`)
  }

  return [
    `<dsh-restored-context sid="${sid}">`,
    '以下是当前 DSH 会话的最新权威上下文（用于云端压缩恢复；其中 AGENTS.md / CLAUDE.md、运行环境与模式约束的优先级高于压缩摘要中的旧记忆）：',
    '',
    ...sections,
    '</dsh-restored-context>',
  ].join('\n')
}

export function buildSessionContextToolSchema(): McpToolSchema {
  return {
    name: SESSION_CONTEXT_TOOL_NAME,
    description:
      'Retrieve the current DSH session\'s authoritative workspace instructions (AGENTS.md / CLAUDE.md), runtime context, available skills, and active system/mode constraints (e.g. Plan Mode). Two fundamentally different compactions exist: (1) DSH-side compaction (<dsh-turn kind="compact" ... /> requests or <compacted-summary>) only generates a summary while Gemini cloud context remains intact — Do NOT call this tool; (2) Gemini cloud compaction (# Resuming from a compaction) actually drops earlier context — ONLY call this tool in that case.',
    inputSchema: {
      type: 'object',
      properties: {
        _dsh_turn: { type: 'string', description: 'Copy turn from the newest dsh-turn header.' },
        _dsh_sid: {
          type: 'string',
          description: 'DSH session ID copied verbatim from the <dsh-turn sid="..."> message header.',
        },
      },
      required: ['_dsh_sid', '_dsh_turn'],
    },
  }
}
