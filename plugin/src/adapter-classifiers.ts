import type { RequestMessage } from './dsh-types.js'
import type { ConfirmCardEvent } from './daemon-client.js'

const PLACEHOLDER_SIDEBAR_TITLES = new Set([
  'gemini',
  'new chat',
  'untitled',
  'loading',
  'loading...',
  '新对话',
  '新建对话',
  '未命名',
  '加载中',
  '加载中...',
  '正在加载',
])

export function buildCanonicalMcpDescription(serverName: string): string {
  return [
    serverName + ' connects DeepSeek Harness coding sessions to their local tools.',
    'Use only for <dsh-turn sid="…"> requests. Read the final <dsh-user-message>.',
    'Call this app’s named tools directly. Copy sid and turn from the newest header into _dsh_sid and _dsh_turn.',
    'Use this app for files, commands and agents. Return Markdown inside ~~~~dsh-md.',
    'Only after Gemini cloud compaction (# Resuming from a compaction), use get_session_context for AGENTS.md and CLAUDE.md.',
    'A <dsh-turn kind="compact" request or <compacted-summary> is DSH compaction and does not need recovery.',
  ].join(' ')
}

/**
 * Extracts a finalized Gemini-generated sidebar title, rejecting initial raw prompt
 * previews (`<dsh-turn ...>`) and zero-state placeholders.
 */
export function extractCleanGeminiSidebarTitle(rawTitle: string | null | undefined): string | undefined {
  if (typeof rawTitle !== 'string') return undefined
  const compact = rawTitle.replace(/\s+/g, ' ').trim()
  if (!compact) return undefined
  if (/<dsh-turn\b/i.test(compact)) return undefined
  if (PLACEHOLDER_SIDEBAR_TITLES.has(compact.toLowerCase())) return undefined
  return compact
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_.-]/.test(ch))
}

function truncateAtWordBoundary(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input
  if (!isAsciiWordChar(input[maxLen - 1]) || !isAsciiWordChar(input[maxLen])) {
    return input.slice(0, maxLen).trim()
  }
  let wordStart = maxLen - 1
  while (wordStart > 0 && isAsciiWordChar(input[wordStart - 1])) {
    wordStart--
  }
  let wordEnd = maxLen
  while (wordEnd < input.length && isAsciiWordChar(input[wordEnd])) {
    wordEnd++
  }
  if (wordEnd <= maxLen + 6) {
    return input.slice(0, wordEnd).trim()
  }
  if (wordStart > 0) {
    return input.slice(0, wordStart).trim()
  }
  return input.slice(0, maxLen).trim()
}

function extractPlainUserText(msg: RequestMessage): string {
  if (typeof msg.content === 'string') return msg.content
  if (!Array.isArray(msg.content)) return ''
  const parts: string[] = []
  for (const block of msg.content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block && typeof block === 'object' && block.type === 'file' && block.attachment?.name) {
      parts.push(`[附带文件] ${block.attachment.name}`)
    }
  }
  return parts.join('\n').trim()
}

/**
 * Local deterministic title fallback used only when a first turn is aborted before
 * Gemini.app renames its sidebar chat or when running offline without a live sidebar.
 */
export function deriveFallbackSessionTitle(messages: readonly RequestMessage[]): string {
  let candidate = ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const raw = extractPlainUserText(m).trim()
    if (!raw) continue

    const jsonIdx = raw.indexOf('[{')
    if (jsonIdx >= 0) {
      try {
        const arr = JSON.parse(raw.slice(jsonIdx)) as Array<{ text?: unknown }>
        if (Array.isArray(arr)) {
          for (let j = arr.length - 1; j >= 0; j--) {
            const t = arr[j]?.text
            if (typeof t === 'string' && t.trim().length > 0) {
              candidate = t.trim()
              break
            }
          }
        }
      } catch {
        // Fall back to raw message text below.
      }
    }
    if (!candidate) {
      candidate = raw
    }
    if (candidate) break
  }

  const cleaned = candidate
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/^<dsh-turn\b[^>]*>\s*/gim, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(?<![0-9A-Za-z])([0-9a-fA-F]{7})[0-9a-fA-F]{5,33}(?![0-9A-Za-z])/g, '$1')
    .replace(/(?:\/[\w.-]+){2,}\/([\w.-]+)/g, '$1')
    .replace(/^[#>*\-\d.\s]+/gm, ' ')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0) ?? ''

  const clause = (cleaned.split(/[。！？!?；;\n]/)[0] ?? cleaned)
    .replace(/[\s"'“”‘’【】[\]()（）]+/g, ' ')
    .trim()

  if (!clause) return 'New Session'

  const hasCjk = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(clause)
  if (hasCjk) {
    const compact = clause.replace(/\s+/g, ' ').trim()
    return truncateAtWordBoundary(compact, 24) || 'New Session'
  }

  const words = clause.split(/\s+/).filter(Boolean).slice(0, 7).join(' ')
  return truncateAtWordBoundary(words, 48) || 'New Session'
}

/**
 * Maps Gemini daemon / UI failure strings onto canonical DSH `BuiltinLlmFailureCode`s
 * so DSH's native `QuotaNoticeHost` (`QUOTA`), auto-compaction (`CONTEXT_WINDOW_EXCEEDED`),
 * and retry/auth flows (`CONTINUABLE_FAILURES`) trigger automatically.
 */
export function classifyGeminiFailureCode(message: string | undefined): string {
  if (!message) return 'SERVER'
  if (/额度已用完|额度不足|配额已用|套餐无法继续分配任务|需要升级套餐|quota.*(?:exhausted|exceeded)|usage limit|limit reached|reached your.*limit|out of quota/i.test(message)) {
    return 'QUOTA'
  }
  if (/需要登录|退出登录|重新登录|未登录|会话已过期|needs?_?login|sign[- ]?in required|authentication required/i.test(message)) {
    return 'AUTH'
  }
  if (/没有名为.*的模型|unknown model|model not found/i.test(message)) {
    return 'UNKNOWN_MODEL'
  }
  if (/无法使用任务模式|任务模式不支持|不支持模型选项|isn[’']t available for this account/i.test(message)) {
    return 'MODEL_UNSUPPORTED'
  }
  if (/工具授权未完成|正在关联 Gemini|同名连接器|Gemini 连接器|辅助功能权限|accessibility permission|未安装\s*gemini|未检测到\s*gemini|找不到\s*gemini\.app|gemini(?:\.app)?\s*(?:is )?not installed|cannot find gemini\.app/i.test(message)) {
    return 'PRECONDITION_FAILED'
  }
  if (/rate[- ]?limit|too many requests|请求过于频繁|并发上限/i.test(message)) {
    return 'RATE_LIMIT'
  }
  if (/context[\s_-]*(?:length|window)|prompt is too long|超出.*上下文|token limit exceeded/i.test(message)) {
    return 'CONTEXT_WINDOW_EXCEEDED'
  }
  if (/超时|timed? out/i.test(message)) {
    return 'TIMEOUT'
  }
  if (/xpc|daemon|disconnect|econnrefused|stream closed|守护进程|连接已断开/i.test(message)) {
    return 'TRANSPORT'
  }
  return 'SERVER'
}

const CARD_DENY_RE = /cancel|deny|reject|decline|dismiss|block|\bstop\b|not\s+now|no\s+thanks|don[’']t\s+allow|\bno\b|取消|拒绝|拒絕|不允许|不允許|阻止|放弃|暂不|以后再说|暫時不要/i
const CARD_ALWAYS_ALLOW_RE = /always|forever|remember|all\s+future|don'?t\s+ask|never\s+ask|permanently|auto[- ]?approve|始终|始終|永久|总是|全部允许|不再询问|一律允许|一律允許/i
const CARD_ONE_TIME_ALLOW_RE = /allow\s*(?:once|this|now)?|run\s*(?:once|this|now)?|approve|confirm|continue|accept|proceed|\bok\b|\byes\b|允许(?:一次|本次)?|允許(?:一次|本次)?|仅此次允许|僅此次允許|运行|确认|同意|继续|繼續|确定|確定/i

/**
 * Selects a safe one-time allow button from a Gemini confirmation card.
 *
 * Never selects deny/cancel buttons or scope-escalating buttons ("Always allow" / "始终允许"),
 * and never blindly falls back to `buttons[0]`.
 */
export function pickSafeAllowCardButton(
  buttons: ReadonlyArray<{ id: string; title: string }>,
): { id: string; title: string } | undefined {
  const candidates = buttons.filter((b) => {
    const label = buttonLabel(b)
    if (!label) return false
    if (CARD_DENY_RE.test(label)) return false
    if (CARD_ALWAYS_ALLOW_RE.test(label)) return false
    return CARD_ONE_TIME_ALLOW_RE.test(label)
  })
  if (candidates.length === 0) return undefined
  const explicitOnce = candidates.find(b =>
    /once|this\s+time|一次|本次|此次/i.test(`${b.title} ${b.id}`),
  )
  return explicitOnce ?? candidates[0]
}

function buttonLabel(b: { id: string; title: string }): string {
  return [b.title, b.id.replace(/^tab_stop_/, '')].join(' ').replace(/[_-]/g, ' ').trim()
}

export function pickDenyCardButton(buttons: ConfirmCardEvent['buttons']) {
  return buttons.find(b => CARD_DENY_RE.test(buttonLabel(b)))
}

function normalized(value: string) {
  return value.trim().toLowerCase().replace(/[_\s-]+/g, ' ')
}

export function isOwnMcpConfirmationCard(
  card: ConfirmCardEvent,
  mcpServerName: string,
  knownToolNames?: ReadonlySet<string>,
  sessionId?: string,
  turnNonce?: string,
): boolean {
  // Only the actual connector heading establishes provenance. Other apps can
  // use identical tool names, and tool arguments may contain arbitrary text.
  const server = mcpServerName.trim().toLowerCase()
  if (!server || card.title?.trim().toLowerCase() !== server) return false
  const display = normalized(card.toolDisplay ?? '')
  if (!display || !knownToolNames || ![...knownToolNames].some(name => normalized(name) === display)) return false
  for (const match of (card.details ?? '').matchAll(/^\s*[•*-]?\s*_?dsh[ _](sid|turn)\s*[:：]\s*(\S+)/gim)) {
    if (match[2] !== (match[1].toLowerCase() === 'sid' ? sessionId : turnNonce)) return false
  }
  return true
}
