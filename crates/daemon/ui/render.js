const invoke = (cmd, args = {}) => window.__TAURI__.core.invoke(cmd, args);

// Window dragging across sidebar & topbar chrome (excluding interactive controls and selectable text).
document.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || e.detail > 1) return;
  if (!e.target?.closest?.('[data-drag-area]')) return;
  if (e.target.closest('button, a, input, select, textarea, [data-no-drag]')) return;
  const win = window.__TAURI__?.window?.getCurrentWindow?.();
  if (win && typeof win.startDragging === 'function') {
    e.preventDefault();
    win.startDragging().catch(() => {});
  }
});

const PHASE_MAP = {
  ready: { label: '就绪', tone: 'tone-ok', pulse: false },
  busy: { label: '分时调度中', tone: 'tone-accent', pulse: true },
  starting: { label: '初始化中', tone: 'tone-accent', pulse: true },
  launching: { label: '启动 Gemini', tone: 'tone-accent', pulse: true },
  needsAccessibility: { label: '待授权辅助功能', tone: 'tone-warn', pulse: true },
  needsLogin: { label: '待登录账号', tone: 'tone-accent', pulse: true },
  geminiMissing: { label: '未安装 Gemini', tone: 'tone-err', pulse: false },
  error: { label: '驱动异常', tone: 'tone-err', pulse: false },
};

const QUOTA_MAP = {
  ok: { label: '配额充裕', cls: 'ok' },
  low: { label: '配额偏低', cls: 'warn' },
  exhausted: { label: '配额耗尽', cls: 'err' },
};

const TOPICS = {
  quota: { title: '额度与用量', sub: '5 小时额度、周额度实时进度条与本地 Token 统计' },
  models: { title: '模型与路由', sub: '自动同步的任务模式模型目录与默认模型切换' },
  sessions: { title: '会话与任务', sub: '多会话分时轮转监控、确认卡拦截与历史会话清理' },
  mcp: { title: 'MCP 桥接', sub: 'DSH 本地工具挂载清单、配置健康度与调用流水' },
  runtime: { title: '运行时与状态', sub: '任务调度、虚拟显示器控制与实时健康度' },
};

const fmtNum = (n) => {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
};

const fmtExact = (n) => Number(n || 0).toLocaleString('zh-CN');

const fmtAgo = (ms) => {
  if (!ms) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(ms)) / 1000));
  if (diffSec < 5) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min} 分钟前`;
  return `${Math.floor(min / 60)} 小时前`;
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

// DOM diff helper: prevents 1.5s polling from recreating unchanged buttons, losing hover/click events, or wiping text selection.
function setHtml(el, html) {
  if (!el) return false;
  if (el._prevHtml === html) return false;
  el._prevHtml = html;
  el.innerHTML = html;
  return true;
}

function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

let currentTopic = 'quota';
let lastStatus = null;
let lastTelemetry = null;
let switchingModel = null;
let pressingCard = null; // { key, buttonId } | null
const busyChats = new Map(); // chatId -> 'stopping' | 'deleting'

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const view = btn.dataset.view;
    if (!TOPICS[view]) return;
    currentTopic = view;
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
    setText(document.getElementById('topbarTitle'), TOPICS[view].title);
    setText(document.getElementById('topbarSub'), TOPICS[view].sub);
    if (lastStatus) updateTopbarSync(lastStatus);
  });
});

function updateTopbarSync(st) {
  const el = document.getElementById('topbarSync');
  let ts = null;
  if (currentTopic === 'quota') ts = st.quotaDetails?.syncedAtMs;
  else if (currentTopic === 'models') ts = st.modelsSyncedAtMs;
  else if (currentTopic === 'sessions') ts = st.chatsSyncedAtMs;
  else if (currentTopic === 'mcp') ts = lastTelemetry?.updatedAt;
  else if (currentTopic === 'runtime') ts = st.healthSyncedAtMs;
  const ago = fmtAgo(ts);
  const activeCnt = Number(st.scheduler?.activeSessions || 0);
  if (activeCnt > 1) {
    setText(el, `${activeCnt} 会话分时轮转中${ago ? ` · ${ago}同步` : ''}`);
  } else {
    setText(el, ago ? `自动同步 · ${ago}` : '后台分时自动同步');
  }
}

function renderBanner(st) {
  const slot = document.getElementById('bannerSlot');
  if (!st) { setHtml(slot, ''); return; }
  if (st.phase === 'needsAccessibility') {
    setHtml(slot, `
      <div class="banner warn">
        <div>
          <div class="banner-title">需要授予「辅助功能」权限</div>
          <div class="banner-desc">将 <b>DSH Gemini.app</b> 拖入系统设置「隐私与安全性 › 辅助功能」并开启开关，授权后守护进程将自动接管。</div>
        </div>
        <div class="banner-actions">
          <button class="btn btn-warn" data-banner-action="open-ax" type="button">打开辅助功能引导</button>
        </div>
      </div>`);
    return;
  }
  if (st.phase === 'needsLogin') {
    setHtml(slot, `
      <div class="banner info">
        <div>
          <div class="banner-title">Gemini 桌面版尚未登录</div>
          <div class="banner-desc">临时将窗口调出到主屏完成 Google 账号登录（需支持任务模式），登录完成后点击“已完成登录并收回”。</div>
        </div>
        <div class="banner-actions">
          <button class="btn btn-primary" data-banner-action="show-login" type="button">调出登录窗口</button>
          <button class="btn" data-banner-action="finish-login" type="button">已完成登录并收回</button>
        </div>
      </div>`);
    return;
  }
  if (st.phase === 'geminiMissing' || st.phase === 'error') {
    setHtml(slot, `
      <div class="banner err">
        <div>
          <div class="banner-title">${st.phase === 'geminiMissing' ? '未检测到 Gemini.app' : '驱动连接异常'}</div>
          <div class="banner-desc">${esc(st.message || '请确认 /Applications/Gemini.app 已安装，或在「运行时与状态」中重启 Gemini。')}</div>
        </div>
      </div>`);
    return;
  }
  setHtml(slot, '');
}

function barClass(pct) {
  if (pct >= 90) return 'err';
  if (pct >= 70) return 'warn';
  return 'ok';
}

function fmtResetText(raw) {
  if (!raw) return '周期自动重置';
  return String(raw).replace(/(\d{1,2})月\s*(\d{1,2})(\d{2}:\d{2})/, '$1月$2日 $3');
}

function fmtPoolTitle(pool, fallback) {
  const t = String(pool?.title || '').trim();
  if (pool?.kind === 'fiveHour') {
    if (!t || /^(当前用量|current usage|5\s*小时(限额|额度)|5[- ]?hour limit)$/i.test(t)) {
      return '5 小时额度';
    }
    return /5|five|小时|hour/i.test(t) ? t : `5 小时额度 · ${t}`;
  }
  if (pool?.kind === 'weekly') {
    if (!t || /^(每周限额|周限额|周额度|weekly limit)$/i.test(t)) {
      return '周额度';
    }
    return t;
  }
  return t || fallback;
}

function renderQuotaTopic(st, tel) {
  const tierPill = document.getElementById('tierPill');
  if (st.accountTier) {
    tierPill.classList.remove('is-hidden');
    setText(tierPill, st.accountTier);
  } else {
    tierPill.classList.add('is-hidden');
  }

  const qMeta = (st.quota && Object.hasOwn(QUOTA_MAP, st.quota)) ? QUOTA_MAP[st.quota] : { label: '配额正常', cls: 'ok' };
  const qPill = document.getElementById('quotaHealthPill');
  setText(qPill, qMeta.label);
  qPill.className = `pill ${qMeta.cls}`;

  const qd = st.quotaDetails;
  const poolsBox = document.getElementById('quotaPoolsBox');
  const creditsBox = document.getElementById('creditsBox');
  const syncDesc = document.getElementById('quotaSyncDesc');

  if (qd && Array.isArray(qd.pools) && qd.pools.length > 0) {
    const ago = fmtAgo(qd.syncedAtMs);
    const parts = [];
    if (ago) parts.push(`自动同步于 ${ago}`);
    if (qd.sourceUpdatedText) parts.push(`Gemini ${qd.sourceUpdatedText}`);
    parts.push('常驻虚拟屏静默刷新');
    setText(syncDesc, parts.join(' · '));

    const fiveHour = qd.pools.find((p) => p.kind === 'fiveHour');
    const weekly = qd.pools.find((p) => p.kind === 'weekly');
    const ordered = [];
    if (fiveHour) ordered.push({ key: 'fiveHour', labelFallback: '5 小时额度', pool: fiveHour });
    if (weekly) ordered.push({ key: 'weekly', labelFallback: '周额度', pool: weekly });
    qd.pools.forEach((p, idx) => {
      if (p !== fiveHour && p !== weekly) {
        ordered.push({ key: `other-${idx}`, labelFallback: p.title || '附加额度', pool: p });
      }
    });

    const structureKey = ordered.map((o) => o.key).join('|');
    if (poolsBox._structureKey !== structureKey) {
      poolsBox._structureKey = structureKey;
      poolsBox._prevHtml = null;
      poolsBox.innerHTML = `<div class="quota-grid">${ordered.map(({ key }) => `
        <div class="quota-box" data-pool-key="${esc(key)}">
          <div class="quota-top">
            <span class="quota-name"></span>
            <span class="quota-pct"><span class="quota-pct-num"></span><span class="quota-pct-unit">已用</span></span>
          </div>
          <div class="progress-track">
            <svg class="progress-svg" width="100%" height="8" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
              <rect class="progress-bar ok" x="0" y="0" width="0%" height="8" rx="4" ry="4"></rect>
            </svg>
          </div>
          <div class="quota-foot">
            <span class="quota-rem">剩余 <b class="quota-rem-val"></b></span>
            <span class="quota-reset"></span>
          </div>
        </div>
      `).join('')}</div>`;
    }

    ordered.forEach(({ key, labelFallback, pool }) => {
      const card = poolsBox.querySelector(`[data-pool-key="${CSS.escape(key)}"]`);
      if (!card) return;
      const used = Math.min(100, Math.max(0, Number(pool.percentUsed || 0)));
      const rem = Math.min(100, Math.max(0, Number(pool.percentRemaining ?? (100 - used))));
      const barWidth = used > 0 ? Math.min(100, Math.max(2.6, used)) : 0;
      const cls = barClass(used);

      setText(card.querySelector('.quota-name'), fmtPoolTitle(pool, labelFallback));
      setText(card.querySelector('.quota-pct-num'), `${used}%`);
      setText(card.querySelector('.quota-rem-val'), `${rem}%`);
      setText(card.querySelector('.quota-reset'), fmtResetText(pool.resetText));

      const svg = card.querySelector('.progress-svg');
      const rect = card.querySelector('.progress-bar');
      if (svg) svg.setAttribute('aria-valuenow', String(used));
      if (rect) {
        const wAttr = barWidth === 0 ? '0' : `${barWidth}%`;
        if (rect.getAttribute('width') !== wAttr) rect.setAttribute('width', wAttr);
        const nextCls = `progress-bar ${cls}`;
        if (rect.getAttribute('class') !== nextCls) rect.setAttribute('class', nextCls);
      }
    });
  } else if (qd && qd.error) {
    poolsBox._structureKey = null;
    const ago = fmtAgo(qd.syncedAtMs);
    setText(syncDesc, `${ago ? `${ago}采集暂未就绪` : '采集暂未就绪'}，空闲时会自动重试`);
    setHtml(poolsBox, `<div class="empty">${esc(qd.error)}</div>`);
  } else {
    poolsBox._structureKey = null;
    setHtml(poolsBox, '<div class="empty">空闲时会自动读取 5 小时额度与周额度…</div>');
  }

  if (qd && qd.creditsRemaining != null && qd.creditsRemaining > 0) {
    setHtml(creditsBox, `
      <div class="credits-strip">
        <span class="credits-label">超额 AI 点数池</span>
        <span class="credits-val">${esc(qd.creditsText || `剩余点数：${qd.creditsRemaining}`)}</span>
      </div>`);
  } else {
    setHtml(creditsBox, '');
  }

  // Sidebar badge
  const navBadge = document.getElementById('badgeQuota');
  if (qd && Array.isArray(qd.pools) && qd.pools.length > 0) {
    const fh = qd.pools.find((p) => p.kind === 'fiveHour') || qd.pools[0];
    const wk = qd.pools.find((p) => p.kind === 'weekly');
    setText(navBadge, wk ? `${fh.percentUsed}% / ${wk.percentUsed}%` : `${fh.percentUsed}%`);
    navBadge.title = wk
      ? `5 小时额度已用 ${fh.percentUsed}% · 周额度已用 ${wk.percentUsed}%`
      : `已用 ${fh.percentUsed}%`;
    navBadge.className = `nav-badge ${st.quota === 'exhausted' ? 'err' : (st.quota === 'low' ? 'warn' : '')}`;
  } else {
    setText(navBadge, st.quota === 'ok' ? '正常' : (st.quota === 'low' ? '偏低' : '耗尽'));
    navBadge.title = '';
    navBadge.className = `nav-badge ${st.quota === 'exhausted' ? 'err' : (st.quota === 'low' ? 'warn' : '')}`;
  }

  // Token stats
  const tok = tel?.tokenUsage;
  setText(document.getElementById('tokEngine'), tok?.tokenizer || 'ai-tokenizer (gemini-3-pro)');
  setText(document.getElementById('tokIn'), fmtNum(tok?.totalInputTokens));
  setText(document.getElementById('tokCache'), fmtNum(tok?.totalCacheReadTokens));
  setText(document.getElementById('tokOut'), fmtNum(tok?.totalOutputTokens));
  setText(document.getElementById('tokReason'), `含思考: ${fmtNum(tok?.totalReasoningTokens)}`);
  setText(document.getElementById('tokTotal'), fmtNum(tok?.totalTokens));
  setText(document.getElementById('tokTurns'), `已完成 ${tok?.turns || 0} 轮`);
  setText(
    document.getElementById('tokLastIn'),
    tok?.lastTurn ? `最近一轮: ${fmtNum(tok.lastTurn.inputTokens)}` : '最近一轮: --',
  );

  document.getElementById('tileTokIn').title = `累计新输入: ${fmtExact(tok?.totalInputTokens)} tokens`;
  document.getElementById('tileTokCache').title = `累计缓存复用: ${fmtExact(tok?.totalCacheReadTokens)} tokens`;
  document.getElementById('tileTokOut').title = `累计输出: ${fmtExact(tok?.totalOutputTokens)} tokens（含思考 ${fmtExact(tok?.totalReasoningTokens)}）`;
  document.getElementById('tileTokTotal').title = `累计总计: ${fmtExact(tok?.totalTokens)} tokens`;
}

function renderModelsTopic(st) {
  const models = Array.isArray(st.models) ? st.models : [];
  const cur = st.currentModel || '';
  setText(document.getElementById('currentModelPill'), cur || '未选定');
  setText(document.getElementById('badgeModels'), cur || String(models.length || '--'));
  setText(document.getElementById('routeCurModel'), cur || '--');
  setText(document.getElementById('routeModelCount'), `${models.length} 个`);

  const ago = fmtAgo(st.modelsSyncedAtMs);
  setText(document.getElementById('routeSyncAge'), ago ? `${ago}同步` : '后台自动同步');
  if (ago) {
    setText(
      document.getElementById('modelsSyncDesc'),
      `共 ${models.length} 个任务模式模型（${ago}同步），点击任意模型卡片即可分时切换默认模型`,
    );
  }

  const grid = document.getElementById('modelGrid');
  if (models.length === 0) {
    setHtml(grid, '<div class="empty">正在后台自动扫描可用模型…</div>');
    return;
  }
  const html = models.map((m) => {
    const isCur = m === cur;
    const isSwitching = switchingModel === m;
    const lockAll = Boolean(switchingModel);
    return `
      <button class="model-card ${isCur ? 'active' : ''}" data-select-model="${esc(m)}" type="button" ${lockAll ? 'disabled' : ''}>
        <span class="model-left">
          <span class="model-radio" aria-hidden="true"></span>
          <span class="model-name" title="${esc(m)}">${esc(m)}</span>
        </span>
        ${isSwitching
          ? '<span class="pill info">切换中…</span>'
          : (isCur ? '<span class="pill info">当前默认</span>' : '<span class="pill neutral">设为默认</span>')}
      </button>
    `;
  }).join('');
  setHtml(grid, html);
}

function renderSessionsTopic(st) {
  const chats = Array.isArray(st.chats) ? st.chats : [];
  const chatTitleById = new Map(chats.map((c) => [c.chatId, c.title || c.chatId]));
  const sched = st.scheduler || {};
  const activeSessions = Number(sched.activeSessions || 0);
  const pendingCleanup = Number(sched.pendingCleanup || 0);

  // Clean up busyChats entries for chats that have already disappeared or finished stopping.
  const existingIds = new Set(chats.map((c) => c.chatId));
  for (const cid of busyChats.keys()) {
    if (!existingIds.has(cid)) {
      busyChats.delete(cid);
    }
  }

  // 1. Active confirmation card interceptor
  const cardSlot = document.getElementById('activeCardSlot');
  const card = st.activeCard;
  if (!card || (pressingCard && pressingCard.key !== card.key)) {
    pressingCard = null;
  }
  if (card && Array.isArray(card.buttons) && card.buttons.length > 0) {
    const isPressing = Boolean(pressingCard && pressingCard.key === card.key);
    setHtml(cardSlot, `
      <div class="banner warn">
        <div>
          <div class="banner-title">待确认操作：${esc(card.title)}${card.chatTitle ? `（${esc(card.chatTitle)}）` : ''}</div>
          ${card.toolDisplay ? `<div class="banner-tool">${esc(card.toolDisplay)}</div>` : ''}
          <div class="banner-desc">${esc(card.details || 'Gemini 正在等待你的授权确认，可直接在此点击处理，无需打开 Gemini.app。')}</div>
        </div>
        <div class="banner-actions">
          ${card.buttons.map((b, idx) => `
            <button class="btn ${idx === 0 ? 'btn-primary' : ''} btn-sm" type="button"
              data-card-chat="${esc(card.chatId)}"
              data-card-key="${esc(card.key)}"
              data-card-btn="${esc(b.id)}"
              ${isPressing ? 'disabled' : ''}>${isPressing && pressingCard.buttonId === b.id ? '处理中…' : esc(b.title)}</button>
          `).join('')}
        </div>
      </div>
    `);
  } else {
    setHtml(cardSlot, '');
  }

  // 2. Multi-session round-robin ring banner (human-readable titles instead of raw hex IDs)
  const ringSlot = document.getElementById('schedulerRingSlot');
  if (activeSessions > 0) {
    const ids = Array.isArray(sched.activeChatIds) ? sched.activeChatIds : [];
    const chipsHtml = ids.map((id, i) => {
      const label = chatTitleById.get(id) || id;
      return `${i > 0 ? '<span class="ring-arrow">→</span>' : ''}<span class="ring-chip ${i === 0 ? 'current' : ''}" title="${esc(`${label} (${id})`)}">${i === 0 ? '● 当前 · ' : ''}${esc(label)}</span>`;
    }).join('');
    setHtml(ringSlot, `
      <div class="banner info">
        <div>
          <div class="banner-title">正在轮流处理 ${activeSessions} 个会话（每个会话每次 ${Number(sched.sliceQuantumMs || 950)}ms）</div>
          <div class="ring-chips">${chipsHtml}</div>
        </div>
      </div>
    `);
  } else {
    setHtml(ringSlot, '');
  }

  // 3. Sidebar badge & cleanup button
  const navBadge = document.getElementById('badgeSessions');
  if (card) {
    setText(navBadge, '待确认');
    navBadge.className = 'nav-badge warn';
  } else if (activeSessions > 0) {
    setText(navBadge, `${activeSessions} 活跃`);
    navBadge.className = 'nav-badge';
  } else {
    setText(navBadge, String(chats.length));
    navBadge.className = 'nav-badge';
  }

  const inProgCount = chats.filter((c) => c.watched || c.badge === 'inProgress').length;
  const attnCount = chats.filter((c) => c.badge === 'needsAttention').length;
  const cleanableCount = chats.filter((c) => !c.watched && c.badge !== 'inProgress' && c.badge !== 'needsAttention').length;

  setText(
    document.getElementById('chatsSummaryDesc'),
    `共 ${chats.length} 个会话 · 活跃 ${inProgCount} · 待处理 ${attnCount}${pendingCleanup > 0 ? ` · 正在逐个清理，剩余 ${pendingCleanup} 个…` : ''}`,
  );

  const cleanupBtn = document.getElementById('btnCleanupChats');
  cleanupBtn.disabled = cleanableCount === 0 || pendingCleanup > 0;
  setText(
    cleanupBtn,
    pendingCleanup > 0
      ? `清理中（剩余 ${pendingCleanup}）…`
      : `清理非活跃会话 (${cleanableCount})`,
  );

  const box = document.getElementById('chatList');
  if (chats.length === 0) {
    setHtml(box, '<div class="empty">Gemini 侧栏当前没有历史会话</div>');
    return;
  }

  const BADGE_PILL = {
    inProgress: { cls: 'info', text: '进行中' },
    needsAttention: { cls: 'warn', text: '需要注意' },
    ready: { cls: 'ok', text: '已就绪' },
  };

  const MAX_VISIBLE_CHATS = 50;
  const visible = chats.slice(0, MAX_VISIBLE_CHATS);
  const listHtml = visible.map((c) => {
    const bp = c.badge ? (Object.hasOwn(BADGE_PILL, c.badge) ? BADGE_PILL[c.badge] : { cls: 'neutral', text: c.badgeText || c.badge }) : null;
    const canStop = Boolean(c.watched || c.badge === 'inProgress');
    const busyState = busyChats.get(c.chatId);
    const isStopping = busyState === 'stopping';
    const isDeleting = busyState === 'deleting';
    const displayTitle = c.title || c.chatId;
    return `
      <div class="list-item">
        <div class="list-main">
          <div class="list-title">
            <span class="list-title-text" title="${esc(displayTitle)}">${esc(displayTitle)}</span>
            ${c.watched ? '<span class="pill info">分时轮转</span>' : ''}
            ${bp ? `<span class="pill ${bp.cls}">${esc(bp.text)}</span>` : ''}
            ${c.selected ? '<span class="pill neutral">当前视口</span>' : ''}
          </div>
          <div class="list-meta" data-no-drag title="${esc(c.chatId)}">${esc(c.chatId)}</div>
        </div>
        <div class="list-actions">
          ${canStop ? `<button class="btn btn-sm" type="button" data-stop-chat="${esc(c.chatId)}" ${busyState ? 'disabled' : ''}>${isStopping ? '停止中…' : '停止'}</button>` : ''}
          <button class="btn btn-danger btn-sm" type="button" data-del-chat="${esc(c.chatId)}" ${busyState ? 'disabled' : ''}>${isDeleting ? '删除中…' : '删除'}</button>
        </div>
      </div>
    `;
  }).join('') + (chats.length > MAX_VISIBLE_CHATS
    ? `<div class="list-footnote">已显示最近 ${MAX_VISIBLE_CHATS} 条会话（共 ${chats.length} 条）</div>`
    : '');

  setHtml(box, listHtml);
}

function renderMcpTopic(st, tel) {
  const mcp = tel?.mcp;
  const cfg = st.mcpConfig;
  const connPill = document.getElementById('mcpConnPill');
  const repairBtn = document.getElementById('btnRepairMcp');
  const navBadge = document.getElementById('badgeMcp');
  const regValEl = document.getElementById('mcpRegVal');

  const regOk = cfg ? Boolean(cfg.registered) : true;
  setText(regValEl, cfg ? (cfg.registered ? '已注册' : '缺失') : '--');
  regValEl.className = `metric-val ${cfg ? (cfg.registered ? 'tone-ok' : 'tone-err') : ''}`;
  setText(
    document.getElementById('mcpServerNameSub'),
    cfg?.serverName ? `服务名 "${cfg.serverName}"` : 'mcp_config.json',
  );
  repairBtn.classList.toggle('is-hidden', regOk);

  const endpointEl = document.getElementById('mcpEndpointSub');
  if (mcp) {
    const subText = `${mcp.serverUrl || '未监听'}${cfg?.configPath ? ` · ${cfg.configPath}` : ''}`;
    setText(endpointEl, subText);
    endpointEl.title = subText;
    setText(connPill, mcp.clientConnected ? 'Gemini 已连接' : '等待 Gemini 连接');
    connPill.className = `pill ${mcp.clientConnected ? 'ok' : 'warn'}`;

    const toolCount = Number(mcp.toolCount || 0);
    const total = Number(mcp.totalCalls || 0);
    const failed = Number(mcp.failedCalls || 0);
    setText(document.getElementById('mcpToolsCount'), String(toolCount));
    setText(
      document.getElementById('mcpLastList'),
      mcp.lastToolsListAt ? `列表拉取: ${fmtAgo(mcp.lastToolsListAt)}` : '尚未拉取 tools/list',
    );
    setText(document.getElementById('mcpTotalCalls'), String(total));
    const failedEl = document.getElementById('mcpFailedCalls');
    setText(failedEl, String(failed));
    failedEl.className = `metric-val ${failed > 0 ? 'tone-err' : ''}`;
    setText(
      document.getElementById('mcpSuccessRate'),
      total > 0 ? `成功率 ${Math.round(((total - failed) / total) * 100)}%` : '尚无调用',
    );

    setText(navBadge, mcp.clientConnected ? `${toolCount} 工具` : '待连接');
    navBadge.className = `nav-badge ${!regOk ? 'err' : (mcp.clientConnected ? '' : 'warn')}`;

    const names = Array.isArray(mcp.toolNames) ? mcp.toolNames : [];
    setHtml(
      document.getElementById('mcpToolChips'),
      names.length > 0
        ? names.map((n) => `<span class="tool-chip">${esc(n)}</span>`).join('')
        : '<span class="card-sub">尚未上报工具清单</span>',
    );

    const calls = Array.isArray(mcp.recentCalls) ? mcp.recentCalls : [];
    const callBox = document.getElementById('toolCallList');
    setHtml(
      callBox,
      calls.length > 0
        ? calls.slice(0, 20).map((c) => {
            const summaryLine = `${c.argsSummary || '{}'}${c.error ? ` · ${c.error}` : ''}`;
            return `
              <div class="list-item">
                <div class="list-main">
                  <div class="list-title"><span class="list-title-text">${esc(c.toolName)}</span></div>
                  <div class="list-meta" data-no-drag title="${esc(summaryLine)}">${esc(summaryLine)}</div>
                </div>
                <span class="pill ${c.ok ? 'ok' : 'err'}">${c.ok ? `${Number(c.durationMs || 0)}ms` : '失败'}</span>
              </div>
            `;
          }).join('')
        : '<div class="empty">暂无工具调用记录</div>',
    );
  } else {
    const fallbackSub = cfg?.configPath ? `配置文件：${cfg.configPath} · 等待 DSH 插件协商端口` : '等待 DSH 插件协商端口…';
    setText(endpointEl, fallbackSub);
    endpointEl.title = fallbackSub;
    setText(connPill, '等待 DSH');
    connPill.className = 'pill neutral';
    setText(document.getElementById('mcpToolsCount'), '0');
    setText(document.getElementById('mcpLastList'), '等待 DSH 插件协商端口');
    setText(document.getElementById('mcpTotalCalls'), '0');
    const failedEl = document.getElementById('mcpFailedCalls');
    setText(failedEl, '0');
    failedEl.className = 'metric-val';
    setText(document.getElementById('mcpSuccessRate'), '尚无调用');
    setText(navBadge, !regOk ? '未注册' : '待启动');
    navBadge.className = `nav-badge ${!regOk ? 'err' : ''}`;
    setHtml(
      document.getElementById('mcpToolChips'),
      '<span class="card-sub">等待 DSH 插件协商端口</span>',
    );
    setHtml(
      document.getElementById('toolCallList'),
      '<div class="empty">暂无工具调用记录</div>',
    );
  }
}

function fmtSliceLabel(raw) {
  const s = String(raw || 'idle');
  if (s === 'idle') return '空闲待命';
  if (s === 'quotaSync') return '采集配额';
  if (s === 'modelSync') return '同步模型';
  if (s.startsWith('observe:')) return '流式观测';
  if (s.startsWith('sendTurn:')) return '发送消息';
  if (s.startsWith('cleanupChat:')) return '清理会话';
  if (s.startsWith('deleteChat:')) return '删除会话';
  if (s.startsWith('selectModel:')) return '切换模型';
  if (s.startsWith('stop:')) return '停止会话';
  if (s.startsWith('pressCard:')) return '处理确认卡';
  return s;
}

function renderRuntimeTopic(st, meta) {
  const sched = st.scheduler || {};
  setText(document.getElementById('schedModePill'), `每个会话轮流 ${Number(sched.sliceQuantumMs || 950)}ms`);
  setText(document.getElementById('rtPhase'), meta.label);
  const phaseSub = st.message || (st.running ? 'Gemini.app 后台运行中' : '未运行');
  const phaseSubEl = document.getElementById('rtPhaseSub');
  setText(phaseSubEl, phaseSub);
  phaseSubEl.title = phaseSub;

  setText(document.getElementById('rtActiveSessions'), String(sched.activeSessions || 0));
  const sliceText = `已完成 ${sched.completedSlices || 0} 步 · ${fmtSliceLabel(sched.currentSlice)}`;
  const sliceEl = document.getElementById('rtSliceInfo');
  setText(sliceEl, sliceText);
  sliceEl.title = `当前步骤：${sched.currentSlice || 'idle'}`;

  if (st.virtualDisplay) {
    setText(document.getElementById('rtVdPos'), st.showWindow ? '临时在主屏' : '隔离在虚拟屏');
    setText(document.getElementById('rtVdMode'), st.showWindow ? '手动调出模式' : '零焦点抢占守护中');
  } else {
    setText(document.getElementById('rtVdPos'), st.hidden ? '已隐藏' : '主屏可见');
    setText(document.getElementById('rtVdMode'), '回退隐藏模式');
  }

  setText(document.getElementById('rtVersion'), st.installed ? (st.version || '已安装') : '未安装');
  setText(
    document.getElementById('rtLang'),
    `任务模式 ${st.taskModeAvailable ? '可用' : '--'}`,
  );

  // Avoid duplicating buttons currently shown in the top blocking banner.
  const toggleBtn = document.getElementById('btnToggleWindow');
  toggleBtn.classList.toggle('is-hidden', st.phase === 'needsLogin');
  setText(toggleBtn, st.showWindow ? '收回至虚拟显示器' : '临时调出到主屏（登录/换号）');

  const axBtn = document.getElementById('btnOpenAx');
  axBtn.classList.toggle('is-hidden', st.phase === 'needsAccessibility');

  const items = Array.isArray(st.selftest) ? st.selftest : [];
  const okCount = items.filter((i) => i.ok).length;
  const summaryPill = document.getElementById('healthSummaryPill');
  const navBadge = document.getElementById('badgeRuntime');

  if (items.length > 0) {
    const allOk = okCount === items.length;
    setText(summaryPill, `${okCount}/${items.length} 正常`);
    summaryPill.className = `pill ${allOk ? 'ok' : 'warn'}`;
    setText(navBadge, `${okCount}/${items.length}`);
    navBadge.className = `nav-badge ${allOk ? '' : 'warn'}`;
    const ago = fmtAgo(st.healthSyncedAtMs);
    if (ago) {
      setText(document.getElementById('healthSyncDesc'), `后台自动巡检（${ago}同步）`);
    }
    setHtml(
      document.getElementById('healthGrid'),
      items.map((it) => `
        <div class="list-item">
          <div class="list-main">
            <div class="list-title"><span class="list-title-text">${esc(it.name)}</span></div>
            ${it.detail ? `<div class="list-meta" data-no-drag title="${esc(it.detail)}">${esc(it.detail)}</div>` : ''}
          </div>
          <span class="pill ${it.ok ? 'ok' : 'err'}">${it.ok ? '正常' : '异常'}</span>
        </div>
      `).join(''),
    );
  } else {
    setText(summaryPill, '巡检中');
    summaryPill.className = 'pill neutral';
    setText(navBadge, '--');
    setHtml(document.getElementById('healthGrid'), '<div class="empty">正在进行首次巡检…</div>');
  }
}

function renderDashboard(data) {
  const st = data.status || {};
  const tel = data.telemetry || {};
  lastStatus = st;
  lastTelemetry = tel;

  const activeSessions = Number(st.scheduler?.activeSessions || 0);
  const baseMeta = (st.phase && Object.hasOwn(PHASE_MAP, st.phase)) ? PHASE_MAP[st.phase] : { label: st.phase || '未知', tone: 'tone-muted', pulse: false };
  const meta = (st.phase === 'ready' && activeSessions > 0)
    ? { label: activeSessions > 1 ? `分时轮转 (${activeSessions} 会话)` : '会话运行中', tone: 'tone-accent', pulse: true }
    : baseMeta;

  const dot = document.getElementById('sidebarDot');
  dot.className = `dot ${meta.tone || 'tone-muted'}${meta.pulse ? ' pulse' : ''}`;
  setText(document.getElementById('sidebarPhase'), meta.label);
  setText(document.getElementById('footEndpoint'), `XPC ${data.xpcService || 'io.dsh.gemini-daemon.xpc'}`);
  setText(
    document.getElementById('footGemini'),
    st.installed ? `Gemini ${st.version || ''}`.trim() : 'Gemini 未安装',
  );

  updateTopbarSync(st);
  renderBanner(st);
  renderQuotaTopic(st, tel);
  renderModelsTopic(st);
  renderSessionsTopic(st);
  renderMcpTopic(st, tel);
  renderRuntimeTopic(st, meta);
}
