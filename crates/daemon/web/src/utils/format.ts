import type { GeminiStatus, PhaseMeta, QuotaPool, TopicId } from '../types'

export const PHASE_MAP: Record<string, PhaseMeta> = {
  ready: { label: '运行正常', tone: 'tone-ok', pulse: false },
  busy: { label: '正在处理', tone: 'tone-accent', pulse: true },
  starting: { label: '正在启动', tone: 'tone-accent', pulse: true },
  launching: { label: '正在打开 Gemini', tone: 'tone-accent', pulse: true },
  needsAccessibility: { label: '需要辅助功能权限', tone: 'tone-warn', pulse: true },
  needsLogin: { label: '需要登录账号', tone: 'tone-accent', pulse: true },
  geminiMissing: { label: '未安装 Gemini', tone: 'tone-err', pulse: false },
  error: { label: '连接异常', tone: 'tone-err', pulse: false },
  offline: { label: '后台服务离线', tone: 'tone-err', pulse: false },
}

export const QUOTA_MAP: Record<string, { label: string; cls: string }> = {
  ok: { label: '额度充足', cls: 'ok' },
  low: { label: '额度偏低', cls: 'warn' },
  exhausted: { label: '额度已用尽', cls: 'err' },
}

export const TOPICS: Record<TopicId, { title: string; sub: string }> = {
  quota: { title: '额度与用量', sub: '查看 Gemini 剩余额度与每日 Token 活动趋势' },
  sessions: { title: '会话管理', sub: '管理运行中的对话与历史记录' },
  settings: { title: '健康与诊断', sub: '检查运行链路、排查工具调用并一键恢复故障' },
}

export function isAutomatedCard(st: GeminiStatus): boolean {
  const card = st.activeCard
  return Boolean(card && st.scheduler?.activeChatIds?.includes(card.chatId))
}

export function resolvePhaseMeta(st: GeminiStatus, pollDisconnected = false): PhaseMeta {
  if (pollDisconnected) {
    return { label: '连接已中断', tone: 'tone-err', pulse: false }
  }
  const activeSessions = Number(st.scheduler?.activeSessions || 0)
  const baseMeta = (st.phase && Object.hasOwn(PHASE_MAP, st.phase))
    ? PHASE_MAP[st.phase]!
    : { label: '状态未知', tone: 'tone-muted', pulse: false }
  if (
    st.activeCard && !isAutomatedCard(st)
    && st.phase !== 'offline'
    && st.phase !== 'needsAccessibility'
    && st.phase !== 'needsLogin'
    && st.phase !== 'geminiMissing'
    && st.phase !== 'error'
  ) {
    return { label: '等待确认操作', tone: 'tone-warn', pulse: true }
  }
  if (st.phase === 'ready' && activeSessions > 0) {
    return {
      label: activeSessions > 1 ? `${activeSessions} 个对话进行中` : '对话进行中',
      tone: 'tone-accent',
      pulse: true,
    }
  }
  return baseMeta
}

export function fmtNum(n: number | undefined | null): string {
  const v = Number(n || 0)
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`
  return String(v)
}

export function fmtExact(n: number | undefined | null): string {
  return Number(n || 0).toLocaleString('zh-CN')
}

export function fmtAgo(ms: number | undefined | null, nowMs = Date.now()): string {
  if (!ms) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - Number(ms)) / 1000))
  if (diffSec < 5) return '刚刚'
  if (diffSec < 60) return `${diffSec} 秒前`
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min} 分钟前`
  return `${Math.floor(min / 60)} 小时前`
}

export function barClass(remaining: number): 'err' | 'warn' | 'ok' {
  if (remaining <= 10) return 'err'
  if (remaining <= 25) return 'warn'
  return 'ok'
}

export function fmtResetText(raw: string | undefined | null): string {
  if (!raw) return '周期自动重置'
  return String(raw).replace(/(\d{1,2})月\s*(\d{1,2})(\d{2}:\d{2})/, '$1月$2日 $3')
}

export function fmtPoolTitle(pool: QuotaPool, fallback: string): string {
  const t = String(pool.title || '').trim()
  if (pool.kind === 'fiveHour') {
    if (!t || /^(当前用量|current usage|5\s*小时(限额|额度)|5[- ]?hour limit)$/i.test(t)) {
      return '5 小时额度'
    }
    return /5|five|小时|hour/i.test(t) ? t : `5 小时额度 · ${t}`
  }
  if (pool.kind === 'weekly') {
    if (!t || /^(每周限额|周限额|周额度|weekly limit)$/i.test(t)) {
      return '每周额度'
    }
    return t
  }
  return t || fallback
}
