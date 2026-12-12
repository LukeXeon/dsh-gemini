export type TopicId = 'quota' | 'sessions' | 'settings'

export type DriverPhase =
  | 'ready'
  | 'busy'
  | 'starting'
  | 'launching'
  | 'needsAccessibility'
  | 'needsLogin'
  | 'geminiMissing'
  | 'error'
  | string

export type QuotaHealth = 'ok' | 'low' | 'exhausted' | string

export interface QuotaPool {
  kind: 'fiveHour' | 'weekly' | 'other' | string
  title: string
  percentUsed: number
  percentRemaining?: number
  resetText?: string | null
}

export interface QuotaDetails {
  pools: QuotaPool[]
  creditsRemaining?: number | null
  creditsText?: string | null
  sourceUpdatedText?: string | null
  syncedAtMs?: number
  error?: string | null
}

export interface ChatSummary {
  chatId: string
  title: string
  badge?: string | null
  badgeText?: string | null
  selected?: boolean
  watched?: boolean
  managedByDsh?: boolean
}

export interface DshSessionBinding {
  chatId: string
  sessionId: string
  title?: string
  model?: string
  active?: boolean
  syncedCount?: number
}

export interface ConfirmButton {
  id: string
  title: string
}

export interface ActiveCardSnapshot {
  chatId: string
  chatTitle?: string | null
  key: string
  title: string
  toolDisplay?: string | null
  details?: string | null
  buttons: ConfirmButton[]
}

export interface McpConfigHealth {
  configPath?: string
  serverName?: string
  registered: boolean
  configuredUrl?: string | null
  serverId?: string | null
  error?: string | null
}

export interface AxSchedulerStatus {
  mode?: string
  sliceQuantumMs?: number
  activeSessions?: number
  activeChatIds?: string[]
  currentSlice?: string
  pendingCleanup?: number
  completedSlices?: number
}

export interface SelfTestItem {
  name: string
  ok: boolean
  detail?: string
}

export interface GeminiStatus {
  phase?: DriverPhase
  message?: string | null
  installed?: boolean
  running?: boolean
  hidden?: boolean
  showWindow?: boolean
  keepHidden?: boolean
  virtualDisplay?: boolean
  axTrusted?: boolean
  version?: string | null
  uiLanguage?: string | null
  taskModeAvailable?: boolean | null
  models?: string[]
  currentModel?: string | null
  quota?: QuotaHealth
  accountTier?: string | null
  quotaDetails?: QuotaDetails | null
  chats?: ChatSummary[]
  activeCard?: ActiveCardSnapshot | null
  mcpConfig?: McpConfigHealth | null
  scheduler?: AxSchedulerStatus | null
  modelsSyncedAtMs?: number | null
  chatsSyncedAtMs?: number | null
  healthSyncedAtMs?: number | null
  selftest?: SelfTestItem[]
}

export interface TokenBucket {
  turns: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
}

export interface LastTurnTokens {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  reasoningTokens?: number
  totalTokens?: number
}

export interface TokenUsageTelemetry {
  tokenizer?: string
  turns?: number
  totalInputTokens?: number
  totalCacheReadTokens?: number
  totalOutputTokens?: number
  totalReasoningTokens?: number
  totalTokens?: number
  lastTurn?: LastTurnTokens | null
  daily?: Record<string, Partial<TokenBucket>>
  hourly?: Record<string, Partial<TokenBucket>>
  hourOfDay?: number[]
  models?: Record<string, Partial<TokenBucket>>
  resetAtMs?: number
  resetEpoch?: number
}

export interface McpCallRecord {
  toolName: string
  argsSummary?: string
  durationMs?: number
  ok?: boolean
  error?: string
  interruptReason?: 'user-steer' | 'context-injection' | 'compaction'
  timestamp?: number
}

export interface McpMinuteBucket {
  minuteTs: number
  ok: number
  failed: number
  avgMs: number
  p95Ms: number
  maxMs: number
}

export interface McpToolMetric {
  toolName: string
  calls: number
  failed: number
  avgMs: number
  p95Ms: number
  maxMs: number
  lastCallAt: number
}

export interface McpTelemetry {
  listening?: boolean
  serverUrl?: string
  startedAt?: number | null
  clientConnected?: boolean
  sseListeners?: number
  listChangedCount?: number
  lastToolsListAt?: number | null
  toolCount?: number
  toolNames?: string[]
  totalCalls?: number
  failedCalls?: number
  inFlightCalls?: number
  recentCalls?: McpCallRecord[]
  minuteBuckets?: McpMinuteBucket[]
  toolMetrics?: McpToolMetric[]
}

export interface TelemetryPayload {
  tokenUsage?: TokenUsageTelemetry
  mcp?: McpTelemetry
  dshSessions?: DshSessionBinding[]
  ackResetEpoch?: number
  updatedAt?: number
}

export interface DashboardPayload {
  status?: GeminiStatus
  telemetry?: TelemetryPayload
  xpcService?: string
}

export interface PhaseMeta {
  label: string
  tone: string
  pulse: boolean
}
