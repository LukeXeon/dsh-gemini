import MiniSearch from 'minisearch'
import graphology from 'graphology'
import pagerank from 'graphology-metrics/centrality/pagerank.js'
import type { ContentBlock, RequestMessage } from './dsh-types.js'

const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

function extractPlainText(msg: RequestMessage): string {
  if (typeof msg.content === 'string') return msg.content.trim()
  if (!Array.isArray(msg.content)) return ''
  const out: string[] = []
  for (const b of msg.content) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      out.push(b.text.trim())
    }
  }
  return out.join('\n').trim()
}

function extractCompactedBody(text: string): string | undefined {
  const start = text.indexOf(SUMMARY_OPEN_TAG)
  const end = text.lastIndexOf(SUMMARY_CLOSE_TAG)
  if (start === -1 || end === -1 || end <= start) return undefined
  return text.slice(start + SUMMARY_OPEN_TAG.length, end).trim()
}

const UndirectedGraphCtor = (graphology as unknown as {
  UndirectedGraph?: new () => {
    addNode(node: string): void
    hasEdge(a: string, b: string): boolean
    addEdge(a: string, b: string, attrs: { weight: number }): void
  }
}).UndirectedGraph ?? (graphology as unknown as new () => {
  addNode(node: string): void
  hasEdge(a: string, b: string): boolean
  addEdge(a: string, b: string, attrs: { weight: number }): void
})

type PageRankFn = (
  graph: unknown,
  options?: { alpha?: number; maxIterations?: number; tolerance?: number; getEdgeWeight?: string },
) => Record<string, number>

const runPageRank: PageRankFn = typeof pagerank === 'function'
  ? (pagerank as unknown as PageRankFn)
  : ((pagerank as unknown as { default: PageRankFn }).default)

const SENTENCE_SEGMENTER = new Intl.Segmenter('zh-CN', { granularity: 'sentence' })
const WORD_SEGMENTER = new Intl.Segmenter('zh-CN', { granularity: 'word' })

const COMPACTION_INSTRUCTION_MARKER = '上下文压缩检查点'
const DEFAULT_MAX_SUMMARY_CHARS = 6_000
const MAX_CANDIDATE_UNITS = 180
const SIMILARITY_EDGE_THRESHOLD = 0.08
const DEDUP_SIMILARITY_THRESHOLD = 0.72
const SUBMODULAR_ALPHA = 0.25
const SUBMODULAR_LAMBDA = 0.45
const LENGTH_COST_EXPONENT = 0.7

const STOPWORDS = new Set([
  // English
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
  'will', 'would', 'could', 'should', 'may', 'might', 'can', 'this', 'that', 'these', 'those',
  'it', 'its', 'they', 'them', 'we', 'our', 'you', 'your', 'i', 'me', 'my', 'as', 'if', 'then',
  'than', 'so', 'not', 'no', 'yes', 'all', 'any', 'just', 'now', 'also', 'here', 'there', 'when',
  // Chinese
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一', '一个', '上', '也', '很',
  '到', '说', '要', '去', '你', '会', '着', '没有', '看', '好', '自己', '这', '那', '把', '让', '给',
  '被', '对', '从', '向', '用', '为', '与', '及', '或', '而', '但', '但是', '然后', '已经', '可以', '一下',
])

const CONSTRAINT_PATTERNS: readonly RegExp[] = [
  /(?:严禁|禁止|千万不要|绝对不要|不要|别|切勿|不得|不可|不能|无需|不需要|不要改|不动|保持不动)/u,
  /(?:必须|务必|一定要|只能|仅限|仅仅|始终|永远|优先|严格|强制|确保)/u,
  /\b(?:never|must\s+not|do\s+not|don't|cannot|can't|avoid|forbid|strictly|always|must|only\s+use|without\s+modifying)\b/i,
]

const WRITE_TOOL_RE = /(?:write|edit|patch|apply|create|delete|remove|move|rename|save|update)/i
const PATH_KEY_RE = /^(?:file_?path|path|target_?file|dest|src|source|destination|cwd|workdir)$/i
const PATH_VALUE_RE = /(?:^\/|^\.{1,2}\/|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/

interface SemanticUnit {
  readonly id: string
  readonly idx: number
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly tokens: string[]
  readonly turnOrder: number
  readonly totalTurns: number
  readonly domainPrior: number
}

export interface LocalCompactionOptions {
  readonly maxChars?: number
  readonly legacyFakeSummary?: string
}

function stripReminders(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<dsh-runtime-context>[\s\S]*?<\/dsh-runtime-context>/gi, '')
    .trim()
}

/**
 * Splits text into normalized tokens using Node 24's built-in ICU `Intl.Segmenter`
 * plus camelCase / snake_case / path-segment splitting for code identifiers.
 */
export function tokenizeHybrid(text: string): string[] {
  const out: string[] = []
  for (const seg of WORD_SEGMENTER.segment(text)) {
    if (!seg.isWordLike) continue
    const raw = seg.segment.trim()
    if (!raw) continue

    // Split camelCase / PascalCase / snake_case identifiers into sub-tokens while keeping full token.
    if (/^[A-Za-z0-9_.-]+$/.test(raw)) {
      const lower = raw.toLowerCase()
      if (lower.length >= 2 && !STOPWORDS.has(lower)) {
        out.push(lower)
      }
      const subParts = raw
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/[_\-./\s]+/)
      if (subParts.length > 1) {
        for (const sub of subParts) {
          const s = sub.toLowerCase()
          if (s.length >= 2 && s !== lower && !STOPWORDS.has(s)) {
            out.push(s)
          }
        }
      }
      continue
    }

    const lower = raw.toLowerCase()
    if (!STOPWORDS.has(lower)) {
      out.push(lower)
    }
  }
  return out
}

function splitIntoUnits(text: string): string[] {
  const units: string[] = []
  const paragraphs = text.split(/\n{2,}/)
  for (const para of paragraphs) {
    const trimmedPara = para.trim()
    if (!trimmedPara) continue
    // Keep fenced code blocks intact as a compact single unit (capped).
    if (trimmedPara.startsWith('```')) {
      const singleLine = trimmedPara.replace(/\s+/g, ' ')
      if (singleLine.length >= 16) {
        units.push(singleLine.length > 260 ? `${singleLine.slice(0, 260)}…` : singleLine)
      }
      continue
    }
    for (const seg of SENTENCE_SEGMENTER.segment(trimmedPara)) {
      const s = seg.segment.replace(/\s+/g, ' ').trim()
      if (s.length < 4) continue
      units.push(s.length > 360 ? `${s.slice(0, 360)}…` : s)
    }
  }
  return units
}

function collectGenericPathsFromArgs(args: Record<string, unknown>, depth = 0): string[] {
  if (depth > 2) return []
  const paths: string[] = []
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string') {
      const trimmed = v.trim()
      if (!trimmed || trimmed.length > 260 || trimmed.includes('\n')) continue
      if (PATH_KEY_RE.test(k) || (PATH_VALUE_RE.test(trimmed) && !/^https?:\/\//i.test(trimmed))) {
        paths.push(trimmed)
      }
    } else if (Array.isArray(v)) {
      for (const item of v.slice(0, 12)) {
        if (typeof item === 'string' && PATH_VALUE_RE.test(item.trim()) && item.trim().length <= 260) {
          paths.push(item.trim())
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          paths.push(...collectGenericPathsFromArgs(item as Record<string, unknown>, depth + 1))
        }
      }
    }
  }
  return paths
}

function isSideConstraintSentence(sentence: string): boolean {
  if (sentence.length < 8 || sentence.length > 320) return false
  return CONSTRAINT_PATTERNS.some(re => re.test(sentence))
}

function computeDomainPrior(
  text: string,
  role: 'user' | 'assistant',
  turnOrder: number,
  totalTurns: number,
): number {
  const progress = totalTurns > 1 ? turnOrder / (totalTurns - 1) : 1
  // Opening goal boost + strong recency boost.
  const positionBoost = (progress <= 0.15 ? 0.35 : 0) + 0.65 * Math.pow(progress, 1.4)
  const roleBoost = role === 'user' ? 0.25 : 0.1
  let entityBoost = 0
  if (/`[^`]+`/.test(text)) entityBoost += 0.2
  if (/(?:\/[\w.-]+){2,}|\b[\w-]+\.(?:ts|tsx|rs|js|mjs|json|md|sh|toml|yml)\b/i.test(text)) {
    entityBoost += 0.2
  }
  if (/(?:error|fail|exit code|fix|bug|commit|push|test|lint|错误|失败|修复|提交|测试)/i.test(text)) {
    entityBoost += 0.15
  }
  if (/\b\d+(?:\.\d+)?(?:ms|s|%|px|k|MB|GB)?\b/.test(text)) {
    entityBoost += 0.08
  }
  return 1.0 + positionBoost + roleBoost + entityBoost
}

/**
 * Downsamples candidate units uniformly while preserving the opening and latest tails
 * so the pairwise BM25+ similarity matrix stays O(MAX_CANDIDATE_UNITS^2) (< 15ms).
 */
function capCandidates(units: SemanticUnit[]): SemanticUnit[] {
  if (units.length <= MAX_CANDIDATE_UNITS) return units
  const headCount = 30
  const tailCount = 90
  const midBudget = MAX_CANDIDATE_UNITS - headCount - tailCount
  const head = units.slice(0, headCount)
  const midPool = units.slice(headCount, units.length - tailCount)
  const tail = units.slice(units.length - tailCount)
  const mid: SemanticUnit[] = []
  const step = midPool.length / midBudget
  for (let i = 0; i < midBudget; i++) {
    const pick = midPool[Math.floor(i * step)]
    if (pick) mid.push(pick)
  }
  return [...head, ...mid, ...tail].map((u, idx) => ({ ...u, idx, id: `u${idx}` }))
}

/**
 * Builds a symmetric normalized BM25+ similarity matrix using `minisearch`
 * and computes weighted TextRank centrality scores via `graphology` PageRank.
 */
function computeBm25TextRank(units: readonly SemanticUnit[]): {
  simMatrix: Float64Array[]
  scores: Float64Array
} {
  const n = units.length
  const simMatrix: Float64Array[] = Array.from({ length: n }, () => new Float64Array(n))
  const scores = new Float64Array(n)
  if (n === 0) return { simMatrix, scores }
  if (n === 1) {
    scores[0] = units[0]!.domainPrior
    return { simMatrix, scores }
  }

  const index = new MiniSearch<{ id: number; text: string }>({
    fields: ['text'],
    storeFields: [],
    tokenize: tokenizeHybrid,
    processTerm: term => term,
  })
  index.addAll(units.map((u, idx) => ({ id: idx, text: u.text })))

  // Compute raw directed BM25+ scores from each unit query to all other units.
  const rawMax = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const query = units[i]!.tokens.slice(0, 32).join(' ')
    if (!query) continue
    const hits = index.search(query, { combineWith: 'OR' })
    for (const hit of hits) {
      const j = Number(hit.id)
      if (j === i || !Number.isFinite(hit.score) || hit.score <= 0) continue
      simMatrix[i]![j] = hit.score
      if (hit.score > rawMax[i]!) rawMax[i] = hit.score
    }
  }

  // Symmetrize & normalize to [0, 1], then populate a Graphology UndirectedGraph.
  const graph = new UndirectedGraphCtor()
  for (let i = 0; i < n; i++) {
    graph.addNode(String(i))
  }

  let edgeCount = 0
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sIJ = rawMax[i]! > 0 ? simMatrix[i]![j]! / rawMax[i]! : 0
      const sJI = rawMax[j]! > 0 ? simMatrix[j]![i]! / rawMax[j]! : 0
      const sym = 0.5 * (sIJ + sJI)
      simMatrix[i]![j] = sym
      simMatrix[j]![i] = sym
      if (sym >= SIMILARITY_EDGE_THRESHOLD && !graph.hasEdge(String(i), String(j))) {
        graph.addEdge(String(i), String(j), { weight: sym })
        edgeCount += 1
      }
    }
  }

  let prMap: Record<string, number> = {}
  if (edgeCount > 0) {
    prMap = runPageRank(graph, {
      alpha: 0.85,
      maxIterations: 30,
      tolerance: 1e-4,
      getEdgeWeight: 'weight',
    })
  }

  // Normalize PageRank to [0, 1] and combine with coding-agent domain priors.
  let maxPr = 0
  for (let i = 0; i < n; i++) {
    const v = prMap[String(i)] ?? (1 / n)
    if (v > maxPr) maxPr = v
  }
  for (let i = 0; i < n; i++) {
    const normPr = maxPr > 0 ? (prMap[String(i)] ?? 0) / maxPr : 0.5
    scores[i] = (0.45 + 0.55 * normPr) * units[i]!.domainPrior
  }

  return { simMatrix, scores }
}

/**
 * Lin & Bilmes (2011) budget-constrained monotone submodular maximization:
 *   F(S) = L(S) + lambda * R(S),  subject to sum_{i in S} len(i) <= budget
 * with concave coverage truncation L(S), temporal-phase diversity R(S),
 * length-scaled greedy gain (gain / cost^0.7), and near-duplicate suppression.
 */
function selectSubmodularBudgeted(
  units: readonly SemanticUnit[],
  simMatrix: readonly Float64Array[],
  scores: Float64Array,
  charBudget: number,
): SemanticUnit[] {
  const n = units.length
  if (n === 0 || charBudget <= 0) return []

  // Precompute coverage saturation thresholds alpha * sum_j w_{i,j} for each unit i.
  const saturation = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    let rowSum = 0
    const row = simMatrix[i]!
    for (let j = 0; j < n; j++) {
      rowSum += i === j ? 1.0 : row[j]!
    }
    saturation[i] = SUBMODULAR_ALPHA * rowSum
  }

  // Partition conversation into 3 temporal phases (early / middle / late) for diversity reward R(S).
  const numBuckets = Math.min(3, n)
  const bucketOf = new Int32Array(n)
  for (let i = 0; i < n; i++) {
    bucketOf[i] = Math.min(numBuckets - 1, Math.floor((i * numBuckets) / n))
  }

  const selected = new Uint8Array(n)
  const selectedList: number[] = []
  const currentCov = new Float64Array(n)
  const bucketReward = new Float64Array(numBuckets)
  let usedChars = 0

  while (true) {
    let bestIdx = -1
    let bestRatio = -1

    for (let k = 0; k < n; k++) {
      if (selected[k]) continue
      const cost = units[k]!.text.length + 12
      if (selectedList.length > 0 && usedChars + cost > charBudget) continue

      // Near-duplicate suppression against already-selected units.
      let redundant = false
      const rowK = simMatrix[k]!
      for (const sIdx of selectedList) {
        if (rowK[sIdx]! >= DEDUP_SIMILARITY_THRESHOLD) {
          redundant = true
          break
        }
      }
      if (redundant) continue

      // Marginal gain of coverage L(S u {k}) - L(S).
      let deltaL = 0
      for (let i = 0; i < n; i++) {
        const w = i === k ? 1.0 : rowK[i]!
        if (w <= 0) continue
        const before = Math.min(currentCov[i]!, saturation[i]!)
        const after = Math.min(currentCov[i]! + w, saturation[i]!)
        deltaL += after - before
      }

      // Marginal gain of temporal-phase diversity R(S u {k}) - R(S).
      const b = bucketOf[k]!
      const rk = scores[k]!
      const deltaR = Math.sqrt(bucketReward[b]! + rk) - Math.sqrt(bucketReward[b]!)

      const marginalGain = deltaL + SUBMODULAR_LAMBDA * deltaR + 0.15 * rk
      const ratio = marginalGain / Math.pow(Math.max(cost, 16), LENGTH_COST_EXPONENT)
      if (ratio > bestRatio) {
        bestRatio = ratio
        bestIdx = k
      }
    }

    if (bestIdx < 0) break

    selected[bestIdx] = 1
    selectedList.push(bestIdx)
    usedChars += units[bestIdx]!.text.length + 12
    const rowBest = simMatrix[bestIdx]!
    for (let i = 0; i < n; i++) {
      currentCov[i] = currentCov[i]! + (i === bestIdx ? 1.0 : rowBest[i]!)
    }
    const b = bucketOf[bestIdx]!
    bucketReward[b] = bucketReward[b]! + scores[bestIdx]!
  }

  // Restore original chronological order for coherent causal reading.
  selectedList.sort((a, b) => a - b)
  return selectedList.map(i => units[i]!)
}

/**
 * Upgraded deterministic local compaction engine:
 *   1. ConPACT-style verbatim side-constraint extraction (top priority)
 *   2. Structured file read/write graph & non-zero exit/error trail
 *   3. Node 24 `Intl.Segmenter` hybrid CJK/code tokenizer
 *   4. `minisearch` BM25+ similarity matrix + `graphology` weighted PageRank
 *   5. Lin & Bilmes budget-constrained monotone submodular selection
 */
export function buildAdvancedLocalCompactionSummary(
  messages: readonly RequestMessage[],
  options: LocalCompactionOptions = {},
): string {
  const maxChars = Math.max(1_200, options.maxChars ?? DEFAULT_MAX_SUMMARY_CHARS)
  const legacyFakeSummary = options.legacyFakeSummary

  const priorSummaries: string[] = []
  const sideConstraints: string[] = []
  const seenConstraints = new Set<string>()
  const touchedFiles = new Map<string, { modified: boolean; actions: Set<string> }>()
  const errorTrails: string[] = []
  const recentToolActions: string[] = []
  const rawUnits: Array<{ role: 'user' | 'assistant'; text: string; turnOrder: number }> = []

  const recordFile = (filePath: string, toolName: string) => {
    const clean = filePath.trim()
    if (!clean) return
    let entry = touchedFiles.get(clean)
    if (!entry) {
      entry = { modified: false, actions: new Set() }
      touchedFiles.set(clean, entry)
    }
    entry.actions.add(toolName)
    if (WRITE_TOOL_RE.test(toolName)) {
      entry.modified = true
    }
  }

  let turnCounter = 0
  for (const m of messages) {
    if (!m || m.role === 'system' || m.role === 'developer') continue

    if (m.role === 'tool') {
      const rawTool = stripReminders(extractPlainText(m))
      if (rawTool && (m.isError || /\[exit code:\s*[1-9]\d*\]|\b(?:error|failed|exception|panic)\b/i.test(rawTool))) {
        const lines = rawTool.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
        const errLine = lines.find(l => /\b(?:error|failed|exception|panic)\b/i.test(l))
        const headLine = lines[0] ?? rawTool
        const snippet = errLine && errLine !== headLine
          ? `${headLine} | ${errLine}`
          : lines.slice(0, 2).join(' | ')
        errorTrails.push(snippet.length > 220 ? `${snippet.slice(0, 220)}…` : snippet)
      }
      continue
    }

    if (m.role === 'user') {
      const raw = extractPlainText(m)
      if (!raw || raw.includes(COMPACTION_INSTRUCTION_MARKER)) continue
      const prevSummary = extractCompactedBody(raw)
      if (prevSummary !== undefined) {
        if (prevSummary && prevSummary !== legacyFakeSummary) {
          priorSummaries.push(prevSummary)
        }
        continue
      }
      const cleaned = stripReminders(raw)
      if (!cleaned) continue
      const order = turnCounter++
      for (const sentence of splitIntoUnits(cleaned)) {
        if (isSideConstraintSentence(sentence)) {
          const normKey = sentence.toLowerCase().replace(/\s+/g, ' ')
          if (!seenConstraints.has(normKey)) {
            seenConstraints.add(normKey)
            sideConstraints.push(sentence)
          }
        }
        rawUnits.push({ role: 'user', text: sentence, turnOrder: order })
      }
      continue
    }

    if (m.role === 'assistant' && Array.isArray(m.content)) {
      const order = turnCounter++
      for (const b of m.content as ContentBlock[]) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'text' && b.text.trim()) {
          const cleaned = stripReminders(b.text)
          for (const sentence of splitIntoUnits(cleaned)) {
            rawUnits.push({ role: 'assistant', text: sentence, turnOrder: order })
          }
        } else if (b.type === 'tool-call') {
          try {
            const parsed = JSON.parse(b.arguments) as unknown
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const args = parsed as Record<string, unknown>
              for (const fp of collectGenericPathsFromArgs(args)) {
                recordFile(fp, b.name)
              }
              const preview = JSON.stringify(args).replace(/\s+/g, ' ')
              const clipped = preview.length > 130 ? `${preview.slice(0, 130)}…` : preview
              recentToolActions.push(`${b.name}(${clipped})`)
            }
          } catch {
            recentToolActions.push(b.name)
          }
        }
      }
    }
  }

  const totalTurns = Math.max(1, turnCounter)
  const units: SemanticUnit[] = capCandidates(
    rawUnits.map((u, idx) => ({
      id: `u${idx}`,
      idx,
      role: u.role,
      text: u.text,
      tokens: tokenizeHybrid(u.text),
      turnOrder: u.turnOrder,
      totalTurns,
      domainPrior: computeDomainPrior(u.text, u.role, u.turnOrder, totalTurns),
    })),
  )

  // Budget allocation with rollover of unused section budgets to the core extractive section.
  const constraintBudget = Math.floor(maxChars * 0.16)
  const priorBudget = Math.floor(maxChars * 0.20)
  const fileBudget = Math.floor(maxChars * 0.16)
  const errorBudget = Math.floor(maxChars * 0.10)
  const toolBudget = Math.floor(maxChars * 0.10)

  const formatCappedList = (items: readonly string[], budget: number): string => {
    const out: string[] = []
    let used = 0
    for (const item of items) {
      const line = `- ${item}`
      if (out.length > 0 && used + line.length + 1 > budget) break
      out.push(line)
      used += line.length + 1
    }
    return out.join('\n')
  }

  const constraintBlock = sideConstraints.length > 0
    ? formatCappedList(sideConstraints.slice(-10), constraintBudget)
    : ''
  const priorBlock = priorSummaries.length > 0
    ? priorSummaries[priorSummaries.length - 1]!.slice(0, priorBudget)
    : ''

  const sortedFiles = [...touchedFiles.entries()]
    .sort((a, b) => Number(b[1].modified) - Number(a[1].modified))
    .slice(0, 30)
    .map(([fp, info]) => `\`${fp}\` [${info.modified ? '已修改' : '已读取'}: ${[...info.actions].join(', ')}]`)
  const fileBlock = sortedFiles.length > 0 ? formatCappedList(sortedFiles, fileBudget) : ''

  const errorBlock = errorTrails.length > 0
    ? formatCappedList(errorTrails.slice(-6), errorBudget)
    : ''
  const toolBlock = recentToolActions.length > 0
    ? formatCappedList(recentToolActions.slice(-8).map(a => `\`${a}\``), toolBudget)
    : ''

  const fixedUsed =
    constraintBlock.length + priorBlock.length + fileBlock.length + errorBlock.length + toolBlock.length + 220
  const coreBudget = Math.max(800, maxChars - fixedUsed)

  const { simMatrix, scores } = computeBm25TextRank(units)
  const selectedUnits = selectSubmodularBudgeted(units, simMatrix, scores, coreBudget)

  const sections: string[] = []
  if (constraintBlock) {
    sections.push(`### 硬性约束与用户偏好\n${constraintBlock}`)
  }
  if (priorBlock) {
    sections.push(`### 既有检查点基线\n${priorBlock}`)
  }
  if (selectedUnits.length > 0) {
    const coreLines = selectedUnits.map(u => `- [${u.role === 'user' ? '用户' : '进展'}] ${u.text}`)
    sections.push(`### 核心目标与关键进展\n${coreLines.join('\n')}`)
  }
  if (fileBlock) {
    sections.push(`### 已触达与修改的文件\n${fileBlock}`)
  }
  if (errorBlock) {
    sections.push(`### 近期报错与异常输出\n${errorBlock}`)
  }
  if (toolBlock) {
    sections.push(`### 近期工具操作记录\n${toolBlock}`)
  }

  const assembled = sections.join('\n\n').trim() || '会话已完成上下文检查点归档，可按最新指令继续执行。'
  return assembled.length > maxChars ? `${assembled.slice(0, maxChars)}\n…` : assembled
}
