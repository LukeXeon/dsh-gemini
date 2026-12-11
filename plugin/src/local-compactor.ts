import MiniSearch from 'minisearch'
import graphology from 'graphology'
import pagerank from 'graphology-metrics/centrality/pagerank.js'
import louvain from 'graphology-communities-louvain'
import type { ContentBlock, RequestMessage } from './dsh-types.js'
import { formatCompactionArchiveHint, type CompactionArchiveInfo } from './compaction-archive.js'
import { tryLoadNativeBinding } from './xpc-binding.js'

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

interface GraphInstance {
  addNode(node: string): void
  hasEdge(a: string, b: string): boolean
  addEdge(a: string, b: string, attrs: { weight: number }): void
}

const UndirectedGraphCtor = (graphology as unknown as {
  UndirectedGraph?: new () => GraphInstance
}).UndirectedGraph ?? (graphology as unknown as new () => GraphInstance)

type PageRankFn = (
  graph: unknown,
  options?: { alpha?: number; maxIterations?: number; tolerance?: number; getEdgeWeight?: string },
) => Record<string, number>

const runPageRank: PageRankFn = typeof pagerank === 'function'
  ? (pagerank as unknown as PageRankFn)
  : ((pagerank as unknown as { default: PageRankFn }).default)

type LouvainFn = (
  graph: unknown,
  options?: {
    getEdgeWeight?: string
    resolution?: number
    rng?: () => number
  },
) => Record<string, number>

const runLouvain: LouvainFn = typeof louvain === 'function'
  ? (louvain as unknown as LouvainFn)
  : ((louvain as unknown as { default: LouvainFn }).default)

function createDeterministicRng(seed = 0x5eed1234): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

const SENTENCE_SEGMENTER = new Intl.Segmenter('zh-CN', { granularity: 'sentence' })
const WORD_SEGMENTER = new Intl.Segmenter('zh-CN', { granularity: 'word' })

const COMPACTION_INSTRUCTION_MARKER = '上下文压缩检查点'
const DEFAULT_MAX_SUMMARY_CHARS = 6_000
const MAX_CANDIDATE_UNITS = 800
const KNN_TOP_K = 24
const SIMILARITY_EDGE_THRESHOLD = 0.08
const DEDUP_JACCARD_THRESHOLD = 0.62
const SUBMODULAR_ALPHA = 0.25
const SUBMODULAR_LAMBDA = 0.5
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
  readonly tokenSet: ReadonlySet<string>
  readonly turnOrder: number
  readonly totalTurns: number
  readonly domainPrior: number
}

interface SparseNeighbor {
  readonly idx: number
  readonly weight: number
}

interface TodoEntry {
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
}

interface FileTouchInfo {
  status: 'read' | 'modified' | 'added' | 'deleted'
  actions: Set<string>
}

interface ToolCallMeta {
  readonly name: string
  readonly resolutionKey: string
  readonly label: string
}

interface ErrorTrailEntry {
  readonly resolutionKey: string
  readonly snippet: string
  resolved: boolean
}

export interface LocalCompactionOptions {
  readonly maxChars?: number
  readonly legacyFakeSummary?: string
  readonly archiveInfo?: CompactionArchiveInfo
}

export function isNativeCompactorAvailable(): boolean {
  return typeof tryLoadNativeBinding()?.compactMessagesLocal === 'function'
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
  const nativeTokenize = tryLoadNativeBinding()?.tokenizeHybridNative
  if (typeof nativeTokenize === 'function') {
    try {
      return nativeTokenize(text)
    } catch {
      // Fall back to JS Intl.Segmenter implementation below.
    }
  }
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
    for (const rawLine of trimmedPara.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || /^#{1,6}(?:\s|$)/.test(line) || /^[-*_=]{3,}$/.test(line)) continue
      if (line.length <= 180) {
        if (line.length >= 4) units.push(line)
        continue
      }
      for (const seg of SENTENCE_SEGMENTER.segment(line)) {
        const s = seg.segment.replace(/\s+/g, ' ').trim()
        if (s.length < 4) continue
        units.push(s.length > 360 ? `${s.slice(0, 360)}…` : s)
      }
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

function extractApplyPatchFiles(patchInput: string): Array<{ path: string; kind: 'added' | 'modified' | 'deleted' }> {
  const out: Array<{ path: string; kind: 'added' | 'modified' | 'deleted' }> = []
  for (const line of patchInput.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('*** Add File:')) {
      const fp = trimmed.slice('*** Add File:'.length).trim()
      if (fp) out.push({ path: fp, kind: 'added' })
    } else if (trimmed.startsWith('*** Update File:')) {
      const fp = trimmed.slice('*** Update File:'.length).trim()
      if (fp) out.push({ path: fp, kind: 'modified' })
    } else if (trimmed.startsWith('*** Delete File:')) {
      const fp = trimmed.slice('*** Delete File:'.length).trim()
      if (fp) out.push({ path: fp, kind: 'deleted' })
    } else if (trimmed.startsWith('*** Move to:')) {
      const fp = trimmed.slice('*** Move to:'.length).trim()
      if (fp) out.push({ path: fp, kind: 'modified' })
    }
  }
  return out
}

function extractTodoSnapshot(args: Record<string, unknown>): TodoEntry[] | undefined {
  const rawTodos = args.todos
  if (!Array.isArray(rawTodos) || rawTodos.length === 0) return undefined
  const out: TodoEntry[] = []
  for (const item of rawTodos) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const content = typeof rec.content === 'string' ? rec.content.trim() : ''
    if (!content) continue
    const rawStatus = typeof rec.status === 'string' ? rec.status.trim() : 'pending'
    const status: TodoEntry['status'] = rawStatus === 'completed' || rawStatus === 'in_progress'
      ? rawStatus
      : 'pending'
    out.push({ content, status })
  }
  return out.length > 0 ? out : undefined
}

function deriveToolResolutionKey(toolName: string, args: Record<string, unknown>): { key: string; label: string } {
  const lowerTool = toolName.toLowerCase()
  if (lowerTool === 'bash' && typeof args.command === 'string') {
    const cmd = args.command.trim()
    if (/\b(?:test|pytest|vitest|jest)\b|cargo\s+test|pnpm\s+test/i.test(cmd)) {
      return { key: 'bash:test', label: 'bash(test)' }
    }
    if (/\b(?:build|tsc|vite|cargo\s+build|cargo\s+check)\b/i.test(cmd)) {
      return { key: 'bash:build', label: 'bash(build)' }
    }
    if (/\b(?:lint|clippy|oxlint|eslint|fmt)\b/i.test(cmd)) {
      return { key: 'bash:lint', label: 'bash(lint)' }
    }
    if (/\bgit\s+(?:push|commit|pull|rebase|merge)\b/i.test(cmd)) {
      return { key: 'bash:git', label: 'bash(git)' }
    }
    const firstToken = cmd.split(/\s+/)[0] ?? 'bash'
    return { key: `bash:${firstToken.toLowerCase()}`, label: `bash(${firstToken})` }
  }
  const paths = collectGenericPathsFromArgs(args)
  if (paths.length > 0) {
    return { key: `${lowerTool}:${paths[0]!}`, label: `${toolName}(${paths[0]!})` }
  }
  return { key: lowerTool, label: toolName }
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
 * Downsamples candidate units uniformly only on extreme transcripts (> 800 units)
 * while preserving the opening and latest tails intact.
 */
function capCandidates(units: SemanticUnit[]): SemanticUnit[] {
  if (units.length <= MAX_CANDIDATE_UNITS) return units
  const headCount = 120
  const tailCount = 320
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
 * Builds a sparse symmetric top-K BM25+ similarity graph using `minisearch`,
 * computes weighted TextRank centrality via `graphology` PageRank, and discovers
 * natural topic clusters via `graphology-communities-louvain`.
 */
function computeSparseGraphSignals(units: readonly SemanticUnit[]): {
  neighbors: SparseNeighbor[][]
  scores: Float64Array
  communityOf: Int32Array
  communityCount: number
} {
  const n = units.length
  const neighbors: SparseNeighbor[][] = Array.from({ length: n }, () => [])
  const scores = new Float64Array(n)
  const communityOf = new Int32Array(n)
  if (n === 0) return { neighbors, scores, communityOf, communityCount: 0 }
  if (n === 1) {
    scores[0] = units[0]!.domainPrior
    communityOf[0] = 0
    return { neighbors, scores, communityOf, communityCount: 1 }
  }

  const index = new MiniSearch<{ id: number; text: string }>({
    fields: ['text'],
    storeFields: [],
    tokenize: tokenizeHybrid,
    processTerm: term => term,
  })
  index.addAll(units.map((u, idx) => ({ id: idx, text: u.text })))

  // Compute directed top-K BM25+ similarity entries per unit.
  const directed: Array<Map<number, number>> = Array.from({ length: n }, () => new Map())
  for (let i = 0; i < n; i++) {
    const query = units[i]!.tokens.slice(0, 32).join(' ')
    if (!query) continue
    const hits = index.search(query, { combineWith: 'OR' })
    let maxScore = 0
    const picked: Array<{ j: number; score: number }> = []
    for (const hit of hits) {
      const j = Number(hit.id)
      if (j === i || !Number.isFinite(hit.score) || hit.score <= 0) continue
      if (hit.score > maxScore) maxScore = hit.score
      picked.push({ j, score: hit.score })
      if (picked.length >= KNN_TOP_K) break
    }
    if (maxScore <= 0) continue
    const rowMap = directed[i]!
    for (const item of picked) {
      rowMap.set(item.j, item.score / maxScore)
    }
  }

  // Symmetrize into sparse adjacency lists and populate a Graphology UndirectedGraph.
  const graph = new UndirectedGraphCtor()
  for (let i = 0; i < n; i++) {
    graph.addNode(String(i))
  }

  let edgeCount = 0
  for (let i = 0; i < n; i++) {
    const rowI = directed[i]!
    for (const [j, sIJ] of rowI.entries()) {
      if (j <= i && directed[j]!.has(i)) continue
      const sJI = directed[j]!.get(i) ?? 0
      const sym = 0.5 * (sIJ + sJI)
      if (sym < SIMILARITY_EDGE_THRESHOLD) continue
      neighbors[i]!.push({ idx: j, weight: sym })
      neighbors[j]!.push({ idx: i, weight: sym })
      if (!graph.hasEdge(String(i), String(j))) {
        graph.addEdge(String(i), String(j), { weight: sym })
        edgeCount += 1
      }
    }
  }

  let prMap: Record<string, number> = {}
  let rawCommunities: Record<string, number> = {}
  if (edgeCount > 0) {
    prMap = runPageRank(graph, {
      alpha: 0.85,
      maxIterations: 30,
      tolerance: 1e-4,
      getEdgeWeight: 'weight',
    })
    rawCommunities = runLouvain(graph, {
      getEdgeWeight: 'weight',
      resolution: 1.0,
      rng: createDeterministicRng(),
    })
  }

  let maxPr = 0
  for (let i = 0; i < n; i++) {
    const v = prMap[String(i)] ?? (1 / n)
    if (v > maxPr) maxPr = v
  }
  for (let i = 0; i < n; i++) {
    const normPr = maxPr > 0 ? (prMap[String(i)] ?? 0) / maxPr : 0.5
    scores[i] = (0.45 + 0.55 * normPr) * units[i]!.domainPrior
  }

  // Compact Louvain community IDs; group isolated nodes (degree 0) into up to 3 temporal buckets
  // so every isolated singleton does not dilute community-level diversity rewards.
  const compactMap = new Map<number, number>()
  let nextCommId = 0
  const fallbackTemporalBase = 1_000_000
  const temporalBuckets = Math.min(3, n)
  for (let i = 0; i < n; i++) {
    const key = neighbors[i]!.length > 0 && rawCommunities[String(i)] !== undefined
      ? rawCommunities[String(i)]!
      : fallbackTemporalBase + Math.min(temporalBuckets - 1, Math.floor((i * temporalBuckets) / n))
    let cid = compactMap.get(key)
    if (cid === undefined) {
      cid = nextCommId++
      compactMap.set(key, cid)
    }
    communityOf[i] = cid
  }

  return { neighbors, scores, communityOf, communityCount: Math.max(1, nextCommId) }
}

function computeTokenJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  let inter = 0
  for (const tok of smaller) {
    if (larger.has(tok)) inter += 1
  }
  const union = a.size + b.size - inter
  return union > 0 ? inter / union : 0
}

/**
 * Lin & Bilmes (2011) budget-constrained monotone submodular maximization over a sparse kNN graph:
 *   F(S) = L(S) + lambda * R(S),  subject to sum_{i in S} len(i) <= budget
 * with concave coverage truncation L(S), Louvain topic-community diversity R(S),
 * length-scaled greedy gain (gain / cost^0.7), and near-duplicate suppression.
 */
function selectSubmodularSparse(
  units: readonly SemanticUnit[],
  neighbors: readonly SparseNeighbor[][],
  scores: Float64Array,
  communityOf: Int32Array,
  communityCount: number,
  charBudget: number,
): SemanticUnit[] {
  const n = units.length
  if (n === 0 || charBudget <= 0) return []

  const saturation = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    let rowSum = 1.0
    for (const nb of neighbors[i]!) {
      rowSum += nb.weight
    }
    saturation[i] = SUBMODULAR_ALPHA * rowSum
  }

  const selected = new Uint8Array(n)
  const selectedList: number[] = []
  const currentCov = new Float64Array(n)
  const communityReward = new Float64Array(communityCount)
  let usedChars = 0

  while (true) {
    let bestIdx = -1
    let bestRatio = -1

    for (let k = 0; k < n; k++) {
      if (selected[k]) continue
      const cost = units[k]!.text.length + 12
      if (selectedList.length > 0 && usedChars + cost > charBudget) continue

      const nbK = neighbors[k]!
      let redundant = false
      const setK = units[k]!.tokenSet
      for (const sIdx of selectedList) {
        if (computeTokenJaccard(setK, units[sIdx]!.tokenSet) >= DEDUP_JACCARD_THRESHOLD) {
          redundant = true
          break
        }
      }
      if (redundant) continue

      // Marginal gain of sparse coverage L(S u {k}) - L(S).
      let deltaL = Math.min(currentCov[k]! + 1.0, saturation[k]!) - Math.min(currentCov[k]!, saturation[k]!)
      for (const nb of nbK) {
        const before = Math.min(currentCov[nb.idx]!, saturation[nb.idx]!)
        const after = Math.min(currentCov[nb.idx]! + nb.weight, saturation[nb.idx]!)
        deltaL += after - before
      }

      // Marginal gain of Louvain topic-community diversity R(S u {k}) - R(S).
      const cid = communityOf[k]!
      const rk = scores[k]!
      const deltaR = Math.sqrt(communityReward[cid]! + rk) - Math.sqrt(communityReward[cid]!)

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
    currentCov[bestIdx] = currentCov[bestIdx]! + 1.0
    for (const nb of neighbors[bestIdx]!) {
      currentCov[nb.idx] = currentCov[nb.idx]! + nb.weight
    }
    const cid = communityOf[bestIdx]!
    communityReward[cid] = communityReward[cid]! + scores[bestIdx]!
  }

  selectedList.sort((a, b) => a - b)
  return selectedList.map(i => units[i]!)
}

/**
 * Merges prior `<compacted-summary>` checkpoints line-by-line with deduplication
 * instead of blindly mid-sentence slicing, skipping ephemeral progress/archive headers
 * that are superseded by the fresh summary.
 */
function mergePriorSummaries(priorSummaries: readonly string[], budget: number): string {
  if (priorSummaries.length === 0 || budget <= 0) return ''
  const seen = new Set<string>()
  const lines: string[] = []
  let used = 0
  let skipSection = false

  // Walk newest-to-oldest summaries so fresher facts win budget first, preserving internal line order.
  for (let s = priorSummaries.length - 1; s >= 0; s--) {
    const rawLines = priorSummaries[s]!.split(/\r?\n/)
    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      if (/^#{1,4}\s+/.test(trimmed)) {
        skipSection = /(?:完整历史归档|当前任务进度|近期工具操作记录)/.test(trimmed)
        continue
      }
      if (skipSection) continue
      const norm = trimmed.toLowerCase().replace(/\s+/g, ' ')
      if (seen.has(norm)) continue
      const formatted = trimmed.startsWith('- ') ? trimmed : `- ${trimmed}`
      if (lines.length > 0 && used + formatted.length + 1 > budget) break
      seen.add(norm)
      lines.push(formatted)
      used += formatted.length + 1
    }
    if (used >= budget) break
  }
  return lines.join('\n')
}

function formatFileStatusLabel(info: FileTouchInfo): string {
  const statusText = info.status === 'added'
    ? '新增'
    : info.status === 'deleted'
      ? '已删除'
      : info.status === 'modified'
        ? '已修改'
        : '已读取'
  return `${statusText}: ${[...info.actions].join(', ')}`
}

/**
 * Upgraded deterministic local compaction engine (Direction A):
 *   1. ConPACT-style verbatim side-constraint extraction (top priority)
 *   2. DSH domain state extraction: `todo_write` task board, `apply_patch` + generic file graph,
 *      and resolved vs. unresolved error disambiguation
 *   3. Node 24 `Intl.Segmenter` hybrid CJK/code tokenizer
 *   4. `minisearch` sparse top-K BM25+ graph + `graphology` weighted PageRank
 *      + `graphology-communities-louvain` topic community detection
 *   5. Lin & Bilmes budget-constrained monotone submodular selection over topic communities
 *   6. Optional verbatim pre-compaction transcript archive hint for on-demand `grep`/`read` lookup
 */
export function buildAdvancedLocalCompactionSummary(
  messages: readonly RequestMessage[],
  options: LocalCompactionOptions = {},
): string {
  const nativeCompact = tryLoadNativeBinding()?.compactMessagesLocal
  if (typeof nativeCompact === 'function') {
    try {
      const payload = JSON.stringify({
        messages,
        maxChars: options.maxChars,
        legacyFakeSummary: options.legacyFakeSummary,
        archiveInfo: options.archiveInfo,
      })
      const result = nativeCompact(payload)
      if (typeof result === 'string' && result.trim().length > 0) {
        return result
      }
    } catch {
      // Fall back transparently to the pure-TS Direction A compactor below.
    }
  }
  const maxChars = Math.max(1_200, options.maxChars ?? DEFAULT_MAX_SUMMARY_CHARS)
  const legacyFakeSummary = options.legacyFakeSummary

  const priorSummaries: string[] = []
  const sideConstraints: string[] = []
  const seenConstraints = new Set<string>()
  const touchedFiles = new Map<string, FileTouchInfo>()
  const toolCallMeta = new Map<string, ToolCallMeta>()
  const errorTrails: ErrorTrailEntry[] = []
  const recentToolActions: string[] = []
  let latestTodos: TodoEntry[] | undefined
  const rawUnits: Array<{ role: 'user' | 'assistant'; text: string; turnOrder: number }> = []

  const recordFile = (
    filePath: string,
    toolName: string,
    explicitStatus?: 'added' | 'modified' | 'deleted',
  ) => {
    const clean = filePath.trim()
    if (!clean) return
    let entry = touchedFiles.get(clean)
    if (!entry) {
      entry = { status: 'read', actions: new Set() }
      touchedFiles.set(clean, entry)
    }
    entry.actions.add(toolName)
    if (explicitStatus) {
      entry.status = explicitStatus
    } else if (WRITE_TOOL_RE.test(toolName) && entry.status === 'read') {
      entry.status = 'modified'
    }
  }

  let turnCounter = 0
  for (const m of messages) {
    if (!m || m.role === 'system' || m.role === 'developer') continue

    if (m.role === 'tool') {
      const rawTool = stripReminders(extractPlainText(m))
      const sourceObj = (m.source && typeof m.source === 'object') ? m.source as Record<string, unknown> : undefined
      const callId = m.toolCallId ?? (typeof sourceObj?.callId === 'string' ? sourceObj.callId : undefined)
      const meta = callId ? toolCallMeta.get(callId) : undefined
      const resKey = meta?.resolutionKey ?? 'tool:generic'
      const isReadOnlyTool = /^(?:read|grep|glob|read_image|list_agents|job_list|get_session_context|web_fetch):?/i.test(resKey)
      const explicitExitZero = Boolean(rawTool && /\[(?:status:\s*completed,\s*)?exit code:\s*0\]/i.test(rawTool))
      const isFailure = Boolean(
        m.isError
        || (!isReadOnlyTool && !explicitExitZero && rawTool && (
          /\[(?:status:\s*[^,\]]+,\s*)?exit code:\s*[1-9]\d*\]/i.test(rawTool)
          || /(?:^error(?:\[E\d+\])?:|^fatal:|^panic(?:ked)?\b|\berror TS\d{4}:|\b(?:TypeError|ReferenceError|SyntaxError):)/im.test(rawTool)
        )),
      )
      if (isFailure && rawTool) {
        const lines = rawTool.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
        const errLine = lines.find(l => /\b(?:error|failed|exception|panic)\b/i.test(l))
        const headLine = lines[0] ?? rawTool
        const snippet = errLine && errLine !== headLine
          ? `${headLine} | ${errLine}`
          : lines.slice(0, 2).join(' | ')
        const prefix = meta ? `[${meta.label}] ` : ''
        const combined = `${prefix}${snippet}`
        errorTrails.push({
          resolutionKey: resKey,
          snippet: combined.length > 220 ? `${combined.slice(0, 220)}…` : combined,
          resolved: false,
        })
      } else if (!isFailure && meta) {
        // Subsequent successful execution of the same tool/command/file marks earlier matching failures resolved.
        for (const entry of errorTrails) {
          if (!entry.resolved && entry.resolutionKey === resKey) {
            entry.resolved = true
          }
        }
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

    if (m.role === 'assistant') {
      const order = turnCounter++
      if (typeof m.content === 'string') {
        const cleaned = stripReminders(m.content)
        if (cleaned) {
          for (const sentence of splitIntoUnits(cleaned)) {
            rawUnits.push({ role: 'assistant', text: sentence, turnOrder: order })
          }
        }
        continue
      }
      if (!Array.isArray(m.content)) continue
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
              if (b.name === 'apply_patch' && typeof args.input === 'string') {
                for (const pf of extractApplyPatchFiles(args.input)) {
                  recordFile(pf.path, b.name, pf.kind)
                }
              } else {
                for (const fp of collectGenericPathsFromArgs(args)) {
                  recordFile(fp, b.name)
                }
              }
              if (b.name === 'todo_write') {
                const parsedTodos = extractTodoSnapshot(args)
                if (parsedTodos) latestTodos = parsedTodos
              }
              const resInfo = deriveToolResolutionKey(b.name, args)
              if (b.id) {
                toolCallMeta.set(b.id, {
                  name: b.name,
                  resolutionKey: resInfo.key,
                  label: resInfo.label,
                })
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
    rawUnits.map((u, idx) => {
      const tokens = tokenizeHybrid(u.text)
      return {
        id: `u${idx}`,
        idx,
        role: u.role,
        text: u.text,
        tokens,
        tokenSet: new Set(tokens),
        turnOrder: u.turnOrder,
        totalTurns,
        domainPrior: computeDomainPrior(u.text, u.role, u.turnOrder, totalTurns),
      }
    }),
  )

  const archiveBlock = options.archiveInfo ? formatCompactionArchiveHint(options.archiveInfo) : ''
  const effectiveBudget = Math.max(900, maxChars - (archiveBlock ? archiveBlock.length + 2 : 0))

  // Budget allocation with rollover of unused section budgets to the core extractive section.
  const constraintBudget = Math.floor(effectiveBudget * 0.15)
  const todoBudget = Math.floor(effectiveBudget * 0.12)
  const priorBudget = Math.floor(effectiveBudget * 0.18)
  const fileBudget = Math.floor(effectiveBudget * 0.16)
  const errorBudget = Math.floor(effectiveBudget * 0.10)
  const toolBudget = Math.floor(effectiveBudget * 0.08)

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
  const todoBlock = latestTodos && latestTodos.length > 0
    ? formatCappedList(
      latestTodos.map((t) => {
        const mark = t.status === 'completed' ? '[x]' : (t.status === 'in_progress' ? '[/]' : '[ ]')
        return `${mark} ${t.content}`
      }),
      todoBudget,
    )
    : ''
  const priorBlock = mergePriorSummaries(priorSummaries, priorBudget)

  const statusRank = (s: FileTouchInfo['status']): number => {
    if (s === 'added' || s === 'modified' || s === 'deleted') return 1
    return 0
  }
  const sortedFiles = [...touchedFiles.entries()]
    .sort((a, b) => statusRank(b[1].status) - statusRank(a[1].status))
    .slice(0, 35)
    .map(([fp, info]) => `\`${fp}\` [${formatFileStatusLabel(info)}]`)
  const fileBlock = sortedFiles.length > 0 ? formatCappedList(sortedFiles, fileBudget) : ''

  const unresolvedErrors = errorTrails.filter(e => !e.resolved)
  const resolvedErrorCount = errorTrails.length - unresolvedErrors.length
  const errorLines = unresolvedErrors.length > 0
    ? unresolvedErrors.slice(-6).map(e => e.snippet)
    : (resolvedErrorCount > 0 ? [`前期 ${resolvedErrorCount} 条构建/测试/工具报错均已在后续执行中验证通过。`] : [])
  const errorBlock = errorLines.length > 0 ? formatCappedList(errorLines, errorBudget) : ''

  const toolBlock = recentToolActions.length > 0
    ? formatCappedList(recentToolActions.slice(-8).map(a => `\`${a}\``), toolBudget)
    : ''

  const fixedUsed =
    constraintBlock.length
    + todoBlock.length
    + priorBlock.length
    + fileBlock.length
    + errorBlock.length
    + toolBlock.length
    + 260
  const coreBudget = Math.max(800, effectiveBudget - fixedUsed)

  const { neighbors, scores, communityOf, communityCount } = computeSparseGraphSignals(units)
  const selectedUnits = selectSubmodularSparse(
    units,
    neighbors,
    scores,
    communityOf,
    communityCount,
    coreBudget,
  )

  const sections: string[] = []
  if (constraintBlock) {
    sections.push(`### 硬性约束与用户偏好\n${constraintBlock}`)
  }
  if (todoBlock) {
    sections.push(`### 当前任务进度\n${todoBlock}`)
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

  let body = sections.join('\n\n').trim() || '会话已完成上下文检查点归档，可按最新指令继续执行。'
  if (body.length > effectiveBudget) {
    body = `${body.slice(0, effectiveBudget)}\n…`
  }
  if (archiveBlock) {
    return `${body}\n\n${archiveBlock}`
  }
  return body
}
