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
    '<critical_rule>',
    `## DeepSeek Harness 本地工程工具桥接（服务器名：${serverName}）`,
    '',
    `**仅当用户消息包含 \`<dsh-turn sid="…">\` 标头时生效**（若消息不含 \`<dsh-turn sid="…">\`，代表非 DSH 会话或用户在 Gemini App 内正常手聊，请勿调用 \`${serverName}\`）：`,
    `1. **输入结构与工具路由**：当前会话由 DeepSeek Harness (DSH) 托管。每轮输入统一包含 \`<dsh-turn sid="…" turn="…" mcp="${serverName}" />\` 标头、可选上下文区（\`<dsh-system>\` / \`<dsh-history>\` / \`<dsh-tool-results>\` / \`<dsh-runtime-reminders>\`）以及位于末尾的唯一用户正文 \`<dsh-user-message>\`，请始终以 \`<dsh-user-message>\` 为本轮核心目标。凡是 \`${serverName}\` 工具目录中已提供的宿主能力（文件读写、代码检索、终端命令、版本控制、任务管理、交互提问、模式切换与子代理协同等），**必须且只能**通过 \`client:execute_mcp\` 调用 \`${serverName}\` 服务器完成，并在 \`Arguments\` 中原样传入最新 \`<dsh-turn>\` 标头里的 \`_dsh_sid\`（对应 \`sid\`）与 \`_dsh_turn\`（对应 \`turn\`）。`,
    '2. **严禁跨工具冲突**：在 `<dsh-turn sid="…">` 会话中，本规则优先级高于同机注册的任何其他 MCP 服务器；**严禁**调用其他本地或第三方 MCP 服务器、Gemini 内置本地工具（除 `client:execute_mcp` 外的 `client:*`）、Gemini 原生 `ask_question`、原生 `invoke_subagent`、`image_agent:fetch_images` 或 `system:inline-visualization`。',
    `3. **公网搜索走内置能力**：凡需公网实时搜索，请直接使用 Gemini 内置的 \`google:search\`（及公网网页 \`google:browse\`），\`${serverName}\` 不接管公网搜索。`,
    `4. **标准纯文本 Markdown 回复**：在 \`<dsh-turn sid="…">\` 会话中（**即使本轮仅使用 \`google:search\` / \`google:browse\` 或纯文本回答、未调用任何 \`${serverName}\` 工具**），最终面向用户的回复**必须**完整包裹在单一顶层 \`~~~~dsh-md\` 围栏代码块内（首行 \`~~~~dsh-md\`，末行 \`~~~~\`），内部使用标准 CommonMark / GFM 纯文本 Markdown（引用来源直接写成 \`[标题](URL)\` 链接，正文内的嵌套代码块使用三个反引号 \`\`\`\` \`\`\` \`\`\`\` 即可）；围栏外严禁输出任何前后缀文字、说明或富媒体卡片。`,
    `5. **区分两种压缩（性质完全不同）与云端压缩自愈**：(1) **DSH 侧压缩**（收到 \`<dsh-turn kind="compact" … />\` 摘要请求或历史中出现 \`<compacted-summary>\`）**只是生成摘要**，Gemini 云端上下文并未丢失，**严禁**调用 \`get_session_context\`；(2) **仅当 Gemini 云端压缩发生**（出现 \`# Resuming from a compaction\` 恢复标记）时，早期上下文才真正丢失，必须立即执行两步自愈：先在 \`client:execute_mcp\` 处于延迟未展开状态时调用 \`retriever:expand_tools\` 展开 \`["client:execute_mcp"]\`，随后**第一时间调用 \`${serverName}\` 的 \`get_session_context\`（传入最新 \`<dsh-turn>\` 中的 \`_dsh_sid\`）**，一次性取回项目规范（\`AGENTS.md\` / \`CLAUDE.md\`）、运行环境与模式约束（如 Plan Mode），再继续后续文件操作、终端命令或回复，切勿仅凭压缩摘要改代码或编造文件内容。`,
    '</critical_rule>',
  ].join('\n')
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
  if (/辅助功能权限|accessibility permission|未安装\s*gemini|未检测到\s*gemini|找不到\s*gemini\.app|gemini(?:\.app)?\s*(?:is )?not installed|cannot find gemini\.app/i.test(message)) {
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

const CARD_DENY_RE = /cancel|deny|reject|decline|dismiss|block|stop|not\s+now|no\s+thanks|don[’']t\s+allow|\bno\b|取消|拒绝|不允许|阻止|放弃|暂不/i
const CARD_ALWAYS_ALLOW_RE = /always|forever|remember|all\s+future|don'?t\s+ask|never\s+ask|permanently|auto[- ]?approve|始终|永久|总是|全部允许|不再询问|一律允许/i
const CARD_ONE_TIME_ALLOW_RE = /allow\s*(?:once|this|now)?|run\s*(?:once|this|now)?|approve|confirm|continue|accept|proceed|\bok\b|\byes\b|允许(?:一次|本次)?|仅此次允许|运行|确认|同意|继续|确定/i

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
    const label = `${b.title} ${b.id}`.trim()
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

export function pickDenyCardButton(
  buttons: ReadonlyArray<{ id: string; title: string }>,
): { id: string; title: string } | undefined {
  return buttons.find((b) => {
    const label = `${b.title} ${b.id}`.trim()
    return Boolean(label) && CARD_DENY_RE.test(label)
  })
}

export function isOwnMcpConfirmationCard(
  card: ConfirmCardEvent,
  mcpServerName: string,
  knownToolNames?: ReadonlySet<string>,
): boolean {
  const rawDisplay = (card.toolDisplay ?? '').trim()
  const rawDetails = (card.details ?? '').trim()
  const rawTitle = (card.title ?? '').trim()
  const srv = mcpServerName.trim().toLowerCase()
  if (rawDisplay) {
    const lower = rawDisplay.toLowerCase()
    if (
      (srv.length > 0 && (
        lower === srv
        || lower.startsWith(`${srv}:`)
        || lower.startsWith(`${srv}/`)
        || lower.startsWith(`${srv}.`)
      ))
      || lower === 'execute_mcp'
      || lower === 'client:execute_mcp'
    ) {
      return true
    }
    if (knownToolNames && (knownToolNames.has(rawDisplay) || knownToolNames.has(lower))) {
      return true
    }
    return false
  }
  const combined = `${rawTitle}\n${rawDetails}`.toLowerCase()
  if (
    (srv.length > 0 && (
      combined.includes(`"${srv}"`)
      || combined.includes(`“${srv}”`)
      || combined.includes(`'${srv}'`)
      || combined.includes(`${srv}:`)
      || combined.includes(`${srv}/`)
      || combined.includes(`${srv}.`)
    ))
    || combined.includes('execute_mcp')
  ) {
    return true
  }
  return false
}
