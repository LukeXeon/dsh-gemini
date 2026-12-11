import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ContentBlock, RequestMessage } from './dsh-types.js'

const MAX_TOOL_OUTPUT_CHARS = 8_000
const MAX_ARCHIVES_PER_SESSION = 5

export interface CompactionArchiveInfo {
  readonly path: string
  readonly messageCount: number
  readonly lineCount: number
}

export interface CompactionArchiveOptions {
  readonly baseDir?: string
  readonly now?: number
}

function sanitizeSessionDirName(sessionId: string): string {
  const cleaned = sessionId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80)
  return cleaned || 'default'
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const omitted = text.length - maxChars
  return `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars]`
}

function formatMessageBlocks(msg: RequestMessage): string {
  if (typeof msg.content === 'string') {
    return msg.role === 'tool' ? clipText(msg.content.trim(), MAX_TOOL_OUTPUT_CHARS) : msg.content.trim()
  }
  if (!Array.isArray(msg.content)) return ''
  const parts: string[] = []
  for (const raw of msg.content as ContentBlock[]) {
    if (!raw || typeof raw !== 'object') continue
    if (raw.type === 'text' && typeof raw.text === 'string' && raw.text.trim()) {
      parts.push(
        msg.role === 'tool'
          ? clipText(raw.text.trim(), MAX_TOOL_OUTPUT_CHARS)
          : raw.text.trim(),
      )
    } else if (raw.type === 'tool-call') {
      parts.push(`\`\`\`tool-call:${raw.name}\n${clipText(raw.arguments || '{}', 2_000)}\n\`\`\``)
    } else if (raw.type === 'image') {
      parts.push('[image attachment]')
    }
  }
  return parts.join('\n\n').trim()
}

/**
 * Writes a plain-text Markdown archive of pre-compaction messages into `/tmp/dsh-gemini-compaction/<sid>/`
 * so the model can `grep` or `read` exact historical details after compaction without needing zstd decoding
 * or access to `~/.dsh`. Retains only the most recent archives per session.
 */
export function archiveCompactionTranscript(
  messages: readonly RequestMessage[],
  sessionId: string | undefined,
  options: CompactionArchiveOptions = {},
): CompactionArchiveInfo | undefined {
  if (!sessionId || messages.length === 0) return undefined

  const sections: string[] = []
  let messageCount = 0
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (!m || m.role === 'system' || m.role === 'developer') continue
    const body = formatMessageBlocks(m)
    if (!body) continue
    messageCount += 1
    const roleTag = m.role === 'tool'
      ? `tool${m.isError ? ' (error)' : ''}${m.toolCallId ? ` call=${m.toolCallId}` : ''}`
      : m.role
    sections.push(`## [#${messageCount} ${roleTag}]\n${body}`)
  }

  if (messageCount === 0) return undefined

  const now = options.now ?? Date.now()
  const baseDir = options.baseDir ?? join(tmpdir(), 'dsh-gemini-compaction')
  const sessionDir = join(baseDir, sanitizeSessionDirName(sessionId))
  const filename = `compact-${now}-${messageCount}.md`
  const filePath = join(sessionDir, filename)

  const header = [
    `# DSH Pre-Compaction Transcript Archive`,
    `- Session: ${sessionId}`,
    `- Archived At: ${new Date(now).toISOString()}`,
    `- Messages: ${messageCount}`,
    '',
  ].join('\n')
  const fullContent = `${header}${sections.join('\n\n')}\n`

  try {
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
    writeFileSync(filePath, fullContent, { encoding: 'utf8', mode: 0o600 })
    const existing = readdirSync(sessionDir)
      .filter(name => name.startsWith('compact-') && name.endsWith('.md'))
      .sort()
    if (existing.length > MAX_ARCHIVES_PER_SESSION) {
      for (const stale of existing.slice(0, existing.length - MAX_ARCHIVES_PER_SESSION)) {
        try {
          rmSync(join(sessionDir, stale), { force: true })
        } catch {
          // Best-effort cleanup of older compaction snapshots.
        }
      }
    }
    const lineCount = fullContent.split('\n').length
    return { path: filePath, messageCount, lineCount }
  } catch {
    return undefined
  }
}

/**
 * Formats the post-compaction lookup guidance appended to compacted summaries so the model
 * knows where to inspect verbatim pre-compaction context when needed.
 */
export function formatCompactionArchiveHint(archive: CompactionArchiveInfo): string {
  return [
    '### 完整历史归档（按需回查）',
    `- 本次压缩前的完整对话原文（共 ${archive.messageCount} 条消息、约 ${archive.lineCount} 行）已归档至：\`${archive.path}\``,
    '- 若后续执行中对早期需求细节、具体代码片段、命令参数或完整报错堆栈有疑问，请直接用 `grep` 检索关键词或用 `read`（配合 `offset` / `limit`）回查该文件，切勿凭记忆猜测。',
  ].join('\n')
}
