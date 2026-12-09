const invoke = (cmd, args = {}) => window.__TAURI__.core.invoke(cmd, args);

// Window dragging across sidebar & topbar chrome (excluding interactive controls and selectable text).
document.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || e.detail > 1) return;
  if (!e.target?.closest?.('[data-drag-area]')) return;
  if (e.target.closest('button, a, input, select, textarea, summary, [data-no-drag]')) return;
  const win = window.__TAURI__?.window?.getCurrentWindow?.();
  if (win && typeof win.startDragging === 'function') {
    e.preventDefault();
    win.startDragging().catch(() => {});
  }
});

const PHASE_MAP = {
  ready: { label: '运行正常', tone: 'tone-ok', pulse: false },
  busy: { label: '正在处理', tone: 'tone-accent', pulse: true },
  starting: { label: '正在启动', tone: 'tone-accent', pulse: true },
  launching: { label: '正在打开 Gemini', tone: 'tone-accent', pulse: true },
  needsAccessibility: { label: '需要辅助功能权限', tone: 'tone-warn', pulse: true },
  needsLogin: { label: '需要登录账号', tone: 'tone-accent', pulse: true },
  geminiMissing: { label: '未安装 Gemini', tone: 'tone-err', pulse: false },
  error: { label: '连接异常', tone: 'tone-err', pulse: false },
};

const QUOTA_MAP = {
  ok: { label: '额度充足', cls: 'ok' },
  low: { label: '额度偏低', cls: 'warn' },
  exhausted: { label: '额度已用尽', cls: 'err' },
};

const TOPICS = {
  quota: { title: '额度与用量', sub: '查看 Gemini 剩余额度与近期使用情况' },
  models: { title: '默认模型', sub: '选择新建对话时默认使用的 Gemini 模型' },
  sessions: { title: '会话管理', sub: '管理正在进行的对话与历史记录' },
  settings: { title: '设置与状态', sub: '管理 Gemini 窗口、系统权限与连接状态' },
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
  else if (currentTopic === 'settings') ts = st.healthSyncedAtMs || lastTelemetry?.updatedAt;
  const ago = fmtAgo(ts);
  const activeCnt = Number(st.scheduler?.activeSessions || 0);
  if (activeCnt > 0) {
    setText(el, `${activeCnt} 个对话进行中${ago ? ` · ${ago}更新` : ''}`);
  } else {
    setText(el, ago ? `${ago}更新` : '自动同步中');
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
          <div class="banner-desc">在系统设置中勾选 <b>DSH Gemini</b> 后，即可在后台自动使用 Gemini。</div>
        </div>
        <div class="banner-actions">
          <button class="btn btn-warn" data-banner-action="open-ax" type="button">前往授权</button>
        </div>
      </div>`);
    return;
  }
  if (st.phase === 'needsLogin') {
    setHtml(slot, `
      <div class="banner info">
        <div>
          <div class="banner-title">请先登录 Gemini</div>
          <div class="banner-desc">点击右侧按钮显示 Gemini 窗口并登录 Google 账号，完成后点击“已完成登录”。</div>
        </div>
        <div class="banner-actions">
          <button class="btn btn-primary" data-banner-action="show-login" type="button">显示登录窗口</button>
          <button class="btn" data-banner-action="finish-login" type="button">已完成登录</button>
        </div>
      </div>`);
    return;
  }
  if (st.phase === 'geminiMissing' || st.phase === 'error') {
    setHtml(slot, `
      <div class="banner err">
        <div>
          <div class="banner-title">${st.phase === 'geminiMissing' ? '未检测到 Gemini 客户端' : '无法连接到 Gemini'}</div>
          <div class="banner-desc">${esc(st.message || '请确认已安装 Gemini 桌面版，或在「设置与状态」中尝试重启。')}</div>
        </div>
      </div>`);
    return;
  }
  if (st.mcpConfig && st.mcpConfig.registered === false) {
    setHtml(slot, `
      <div class="banner warn">
        <div>
          <div class="banner-title">本地工具连接需要修复</div>
          <div class="banner-desc">检测到本地连接配置缺失，点击一键修复即可恢复正常使用。</div>
        </div>
        <div class="banner-actions">
          <button class="btn btn-warn" data-banner-action="repair-mcp" type="button">一键修复</button>
        </div>
      </div>`);
    return;
  }
  setHtml(slot, '');
}

function barClass(remaining) {
  if (remaining <= 10) return 'err';
  if (remaining <= 25) return 'warn';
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
      return '每周额度';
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

  const qMeta = (st.quota && Object.hasOwn(QUOTA_MAP, st.quota)) ? QUOTA_MAP[st.quota] : { label: '额度正常', cls: 'ok' };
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
    if (ago) parts.push(`更新于 ${ago}`);
    if (qd.sourceUpdatedText) parts.push(qd.sourceUpdatedText);
    setText(syncDesc, parts.length > 0 ? parts.join(' · ') : '空闲时自动更新');

    const fiveHour = qd.pools.find((p) => p.kind === 'fiveHour');
    const weekly = qd.pools.find((p) => p.kind === 'weekly');
    const ordered = [];
    if (fiveHour) ordered.push({ key: 'fiveHour', labelFallback: '5 小时额度', pool: fiveHour });
    if (weekly) ordered.push({ key: 'weekly', labelFallback: '每周额度', pool: weekly });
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
            <span class="quota-pct"><span class="quota-pct-unit">剩余</span><span class="quota-pct-num"></span></span>
          </div>
          <div class="progress-track">
            <svg class="progress-svg" width="100%" height="8" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
              <rect class="progress-bar ok" x="0" y="0" width="0%" height="8" rx="4" ry="4"></rect>
            </svg>
          </div>
          <div class="quota-foot">
            <span class="quota-rem">已用 <b class="quota-used-val"></b></span>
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
      const barWidth = rem > 0 ? Math.min(100, Math.max(2.6, rem)) : 0;
      const cls = barClass(rem);

      setText(card.querySelector('.quota-name'), fmtPoolTitle(pool, labelFallback));
      setText(card.querySelector('.quota-pct-num'), ` ${rem}%`);
      setText(card.querySelector('.quota-used-val'), `${used}%`);
      setText(card.querySelector('.quota-reset'), fmtResetText(pool.resetText));

      const svg = card.querySelector('.progress-svg');
      const rect = card.querySelector('.progress-bar');
      if (svg) svg.setAttribute('aria-valuenow', String(rem));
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
    setText(syncDesc, `${ago ? `${ago}暂未获取到额度` : '暂未获取到额度'}，稍后会自动重试`);
    setHtml(poolsBox, '<div class="empty">暂时无法获取剩余额度，空闲时会自动重试。</div>');
  } else {
    poolsBox._structureKey = null;
    setHtml(poolsBox, '<div class="empty">空闲时会自动同步 5 小时额度与每周额度…</div>');
  }

  if (qd && qd.creditsRemaining != null && qd.creditsRemaining > 0) {
    setHtml(creditsBox, `
      <div class="credits-strip">
        <span class="credits-label">附加 AI 点数</span>
        <span class="credits-val">${esc(qd.creditsText || `剩余 ${qd.creditsRemaining}`)}</span>
      </div>`);
  } else {
    setHtml(creditsBox, '');
  }

  // Sidebar badge (remaining %)
  const navBadge = document.getElementById('badgeQuota');
  if (qd && Array.isArray(qd.pools) && qd.pools.length > 0) {
    const fh = qd.pools.find((p) => p.kind === 'fiveHour') || qd.pools[0];
    const fhRem = Math.min(100, Math.max(0, Number(fh.percentRemaining ?? (100 - Number(fh.percentUsed || 0)))));
    setText(navBadge, `剩 ${fhRem}%`);
    navBadge.title = `5 小时额度剩余 ${fhRem}%`;
    navBadge.className = `nav-badge ${st.quota === 'exhausted' ? 'err' : (st.quota === 'low' ? 'warn' : '')}`;
  } else {
    setText(navBadge, st.quota === 'ok' ? '正常' : (st.quota === 'low' ? '偏低' : '用尽'));
    navBadge.title = '';
    navBadge.className = `nav-badge ${st.quota === 'exhausted' ? 'err' : (st.quota === 'low' ? 'warn' : '')}`;
  }

  // Token stats
  const tok = tel?.tokenUsage;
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

  document.getElementById('tileTokIn').title = `累计发送: ${fmtExact(tok?.totalInputTokens)} tokens`;
  document.getElementById('tileTokCache').title = `已复用上下文: ${fmtExact(tok?.totalCacheReadTokens)} tokens`;
  document.getElementById('tileTokOut').title = `累计回复: ${fmtExact(tok?.totalOutputTokens)} tokens（含思考 ${fmtExact(tok?.totalReasoningTokens)}）`;
  document.getElementById('tileTokTotal').title = `累计总量: ${fmtExact(tok?.totalTokens)} tokens`;
}

function renderModelsTopic(st) {
  const models = Array.isArray(st.models) ? st.models : [];
  const cur = st.currentModel || '';
  setText(document.getElementById('currentModelPill'), cur || '未选定');
  setText(document.getElementById('badgeModels'), cur || String(models.length || '--'));

  const ago = fmtAgo(st.modelsSyncedAtMs);
  setText(
    document.getElementById('modelsSyncDesc'),
    models.length > 0
      ? `共 ${models.length} 个可用模型${ago ? `（${ago}更新）` : ''}，点击任意模型即可设为默认`
      : '点击下方模型即可切换，新建对话将自动使用所选模型',
  );

  const grid = document.getElementById('modelGrid');
  if (models.length === 0) {
    setHtml(grid, '<div class="empty">正在获取可用模型…</div>');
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
          : (isCur ? '<span class="pill info">当前默认</span>' : '<span class="pill neutral">使用</span>')}
      </button>
    `;
  }).join('');
  setHtml(grid, html);
}

function renderSessionsTopic(st) {
  const chats = Array.isArray(st.chats) ? st.chats : [];
  const chatTitleById = new Map(chats.map((c) => [c.chatId, c.title || '未命名对话']));
  const sched = st.scheduler || {};
  const activeSessions = Number(sched.activeSessions || 0);
  const pendingCleanup = Number(sched.pendingCleanup || 0);

  const existingIds = new Set(chats.map((c) => c.chatId));
  for (const cid of busyChats.keys()) {
    if (!existingIds.has(cid)) {
      busyChats.delete(cid);
    }
  }

  // 1. Active confirmation card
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
          <div class="banner-title">需要你的确认：${esc(card.title)}${card.chatTitle ? `（${esc(card.chatTitle)}）` : ''}</div>
          ${card.toolDisplay ? `<div class="banner-tool">${esc(card.toolDisplay)}</div>` : ''}
          <div class="banner-desc">${esc(card.details || 'Gemini 正在等待确认，可直接在此处理。')}</div>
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

  // 2. Active sessions summary
  const activeSlot = document.getElementById('activeSessionsSlot');
  if (activeSessions > 0) {
    const ids = Array.isArray(sched.activeChatIds) ? sched.activeChatIds : [];
    const chipsHtml = ids.map((id) => {
      const label = chatTitleById.get(id) || '正在处理的对话';
      return `<span class="ring-chip current" title="${esc(label)}">${esc(label)}</span>`;
    }).join('');
    setHtml(activeSlot, `
      <div class="banner info">
        <div>
          <div class="banner-title">当前有 ${activeSessions} 个对话正在后台处理</div>
          ${chipsHtml ? `<div class="ring-chips">${chipsHtml}</div>` : ''}
        </div>
      </div>
    `);
  } else {
    setHtml(activeSlot, '');
  }

  // 3. Sidebar badge & cleanup button
  const navBadge = document.getElementById('badgeSessions');
  if (card) {
    setText(navBadge, '待确认');
    navBadge.className = 'nav-badge warn';
  } else if (activeSessions > 0) {
    setText(navBadge, `${activeSessions} 进行中`);
    navBadge.className = 'nav-badge';
  } else {
    setText(navBadge, String(chats.length));
    navBadge.className = 'nav-badge';
  }

  const inProgCount = chats.filter((c) => c.watched || c.badge === 'inProgress').length;
  const attnCount = chats.filter((c) => c.badge === 'needsAttention').length;
  const cleanableCount = chats.filter((c) => !c.watched && c.badge !== 'inProgress' && c.badge !== 'needsAttention').length;

  const summaryParts = [`共 ${chats.length} 个对话`];
  if (inProgCount > 0) summaryParts.push(`${inProgCount} 个进行中`);
  if (attnCount > 0) summaryParts.push(`${attnCount} 个待处理`);
  if (pendingCleanup > 0) summaryParts.push(`正在清理（剩余 ${pendingCleanup} 个）…`);
  setText(document.getElementById('chatsSummaryDesc'), summaryParts.join(' · '));

  const cleanupBtn = document.getElementById('btnCleanupChats');
  cleanupBtn.disabled = cleanableCount === 0 || pendingCleanup > 0;
  setText(
    cleanupBtn,
    pendingCleanup > 0
      ? `清理中（剩余 ${pendingCleanup}）…`
      : `清理历史记录 (${cleanableCount})`,
  );

  const box = document.getElementById('chatList');
  if (chats.length === 0) {
    setHtml(box, '<div class="empty">暂无对话记录</div>');
    return;
  }

  const BADGE_PILL = {
    inProgress: { cls: 'info', text: '进行中' },
    needsAttention: { cls: 'warn', text: '待确认' },
    ready: { cls: 'ok', text: '已完成' },
  };

  const MAX_VISIBLE_CHATS = 50;
  const visible = chats.slice(0, MAX_VISIBLE_CHATS);
  const listHtml = visible.map((c) => {
    const bp = c.badge
      ? (Object.hasOwn(BADGE_PILL, c.badge) ? BADGE_PILL[c.badge] : { cls: 'neutral', text: c.badgeText || c.badge })
      : (c.watched ? { cls: 'info', text: '进行中' } : null);
    const canStop = Boolean(c.watched || c.badge === 'inProgress');
    const busyState = busyChats.get(c.chatId);
    const isStopping = busyState === 'stopping';
    const isDeleting = busyState === 'deleting';
    const displayTitle = c.title || '未命名对话';
    return `
      <div class="list-item">
        <div class="list-main">
          <div class="list-title">
            <span class="list-title-text" title="${esc(displayTitle)}">${esc(displayTitle)}</span>
            ${bp ? `<span class="pill ${bp.cls}">${esc(bp.text)}</span>` : ''}
          </div>
        </div>
        <div class="list-actions">
          ${canStop ? `<button class="btn btn-sm" type="button" data-stop-chat="${esc(c.chatId)}" ${busyState ? 'disabled' : ''}>${isStopping ? '停止中…' : '停止'}</button>` : ''}
          <button class="btn btn-danger btn-sm" type="button" data-del-chat="${esc(c.chatId)}" ${busyState ? 'disabled' : ''}>${isDeleting ? '删除中…' : '删除'}</button>
        </div>
      </div>
    `;
  }).join('') + (chats.length > MAX_VISIBLE_CHATS
    ? `<div class="list-footnote">已显示最近 ${MAX_VISIBLE_CHATS} 条对话（共 ${chats.length} 条）</div>`
    : '');

  setHtml(box, listHtml);
}

function renderSettingsTopic(st, tel, meta) {
  setText(document.getElementById('rtPhase'), meta.label);
  const phaseSub = st.running ? '已连接到 Gemini' : (st.message || '尚未运行');
  const phaseSubEl = document.getElementById('rtPhaseSub');
  setText(phaseSubEl, phaseSub);
  phaseSubEl.title = phaseSub;

  if (st.showWindow) {
    setText(document.getElementById('rtWinPos'), '已显示在桌面');
    setText(document.getElementById('rtWinMode'), '可进行登录或切换账号');
  } else {
    setText(document.getElementById('rtWinPos'), '后台运行中');
    setText(document.getElementById('rtWinMode'), '不打扰日常操作');
  }

  setText(document.getElementById('rtVersion'), st.installed ? (st.version || '已安装') : '未安装');
  setText(
    document.getElementById('rtClientSub'),
    st.installed ? (st.taskModeAvailable ? '状态正常' : '等待就绪') : '请先安装 Gemini 桌面版',
  );

  // Action buttons
  const toggleBtn = document.getElementById('btnToggleWindow');
  toggleBtn.classList.toggle('is-hidden', st.phase === 'needsLogin');
  setText(toggleBtn, st.showWindow ? '隐藏回后台' : '显示 Gemini 窗口');

  const axBtn = document.getElementById('btnOpenAx');
  axBtn.classList.toggle('is-hidden', st.phase === 'needsAccessibility');

  const cfg = st.mcpConfig;
  const regOk = cfg ? Boolean(cfg.registered) : true;
  document.getElementById('btnRepairMcp').classList.toggle('is-hidden', regOk);

  // Health summary & issues-only surface
  const items = Array.isArray(st.selftest) ? st.selftest : [];
  const failedItems = items.filter((i) => !i.ok);
  const summaryPill = document.getElementById('healthSummaryPill');
  const navBadge = document.getElementById('badgeSettings');
  const issuesSlot = document.getElementById('issuesCardSlot');

  if (items.length > 0) {
    const allOk = failedItems.length === 0 && regOk;
    setText(summaryPill, allOk ? '一切正常' : `${failedItems.length + (regOk ? 0 : 1)} 项待处理`);
    summaryPill.className = `pill ${allOk ? 'ok' : 'warn'}`;
    setText(navBadge, allOk ? '正常' : '需关注');
    navBadge.className = `nav-badge ${allOk ? '' : 'warn'}`;

    if (failedItems.length > 0) {
      setHtml(issuesSlot, `
        <div class="card">
          <div class="card-head">
            <div>
              <div class="card-title">需要注意的项目</div>
              <div class="card-sub">以下项目当前存在异常，请按提示检查或重启 Gemini</div>
            </div>
          </div>
          <div class="list">
            ${failedItems.map((it) => `
              <div class="list-item">
                <div class="list-main">
                  <div class="list-title"><span class="list-title-text">${esc(it.name)}</span></div>
                  ${it.detail ? `<div class="list-meta" data-no-drag title="${esc(it.detail)}">${esc(it.detail)}</div>` : ''}
                </div>
                <span class="pill err">异常</span>
              </div>
            `).join('')}
          </div>
        </div>
      `);
    } else {
      setHtml(issuesSlot, '');
    }

    const ago = fmtAgo(st.healthSyncedAtMs);
    if (ago) {
      setText(document.getElementById('healthSyncDesc'), `自动巡检 · ${ago}更新`);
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
    setText(summaryPill, '检查中');
    summaryPill.className = 'pill neutral';
    setText(navBadge, '--');
    navBadge.className = 'nav-badge';
    setHtml(issuesSlot, '');
    setHtml(document.getElementById('healthGrid'), '<div class="empty">正在检查…</div>');
  }

  // Advanced section: MCP / tool call log (collapsed by default)
  const mcp = tel?.mcp;
  const connPill = document.getElementById('mcpConnPill');
  const mcpSub = document.getElementById('mcpSummarySub');
  const advHint = document.getElementById('advancedHint');

  if (mcp) {
    const toolCount = Number(mcp.toolCount || 0);
    const total = Number(mcp.totalCalls || 0);
    const failed = Number(mcp.failedCalls || 0);
    setText(connPill, mcp.clientConnected ? '已连接' : '待连接');
    connPill.className = `pill ${mcp.clientConnected ? 'ok' : 'warn'}`;
    setText(
      mcpSub,
      `${toolCount} 个工具 · 累计调用 ${total} 次${failed > 0 ? `（失败 ${failed} 次）` : ''}`,
    );
    setText(advHint, `${items.filter((i) => i.ok).length}/${items.length || 0} 正常 · ${total} 次调用`);

    const names = Array.isArray(mcp.toolNames) ? mcp.toolNames : [];
    setHtml(
      document.getElementById('mcpToolChips'),
      names.length > 0
        ? names.map((n) => `<span class="tool-chip">${esc(n)}</span>`).join('')
        : '<span class="card-sub">暂无已加载工具</span>',
    );

    const calls = Array.isArray(mcp.recentCalls) ? mcp.recentCalls : [];
    setHtml(
      document.getElementById('toolCallList'),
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
        : '<div class="empty">暂无调用记录</div>',
    );
  } else {
    setText(connPill, '未连接');
    connPill.className = 'pill neutral';
    setText(mcpSub, '等待应用连接…');
    setText(advHint, '展开查看');
    setHtml(document.getElementById('mcpToolChips'), '<span class="card-sub">暂无已加载工具</span>');
    setHtml(document.getElementById('toolCallList'), '<div class="empty">暂无调用记录</div>');
  }
}

function renderDashboard(data) {
  const st = data.status || {};
  const tel = data.telemetry || {};
  lastStatus = st;
  lastTelemetry = tel;

  const activeSessions = Number(st.scheduler?.activeSessions || 0);
  const baseMeta = (st.phase && Object.hasOwn(PHASE_MAP, st.phase))
    ? PHASE_MAP[st.phase]
    : { label: '状态未知', tone: 'tone-muted', pulse: false };
  const meta = (st.phase === 'ready' && activeSessions > 0)
    ? { label: activeSessions > 1 ? `${activeSessions} 个对话进行中` : '对话进行中', tone: 'tone-accent', pulse: true }
    : baseMeta;

  const dot = document.getElementById('sidebarDot');
  dot.className = `dot ${meta.tone || 'tone-muted'}${meta.pulse ? ' pulse' : ''}`;
  setText(document.getElementById('sidebarPhase'), meta.label);
  setText(
    document.getElementById('footGemini'),
    st.installed ? `Gemini ${st.version || ''}`.trim() : '未安装 Gemini',
  );

  updateTopbarSync(st);
  renderBanner(st);
  renderQuotaTopic(st, tel);
  renderModelsTopic(st);
  renderSessionsTopic(st);
  renderSettingsTopic(st, tel, meta);
}
