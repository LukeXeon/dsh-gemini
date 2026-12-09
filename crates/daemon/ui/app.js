let pollSeq = 0;

async function poll() {
  const seq = ++pollSeq;
  try {
    const data = await invoke('get_dashboard');
    if (seq === pollSeq) {
      renderDashboard(data);
    }
  } catch (e) {
    console.error(e);
  }
}

async function runAction(fn, okMsg, lockBtn = null) {
  if (lockBtn) {
    if (lockBtn.dataset.running === '1') return undefined;
    lockBtn.dataset.running = '1';
    lockBtn.disabled = true;
  }
  try {
    const res = await fn();
    if (okMsg) showToast(typeof okMsg === 'function' ? okMsg(res) : okMsg);
    await poll();
    return res;
  } catch (e) {
    showToast(`操作失败：${e}`);
    return undefined;
  } finally {
    if (lockBtn) {
      delete lockBtn.dataset.running;
      lockBtn.disabled = false;
      if (lastStatus && lockBtn.id === 'btnCleanupChats') {
        renderSessionsTopic(lastStatus);
      }
    }
  }
}

// Delegated event listeners (registered once; immune to 1.5s polling DOM updates)
document.getElementById('bannerSlot').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-banner-action]');
  if (!btn) return;
  const act = btn.getAttribute('data-banner-action');
  if (act === 'open-ax') {
    void runAction(() => invoke('open_accessibility'), '已打开辅助功能设置');
  } else if (act === 'show-login') {
    void runAction(() => invoke('set_window', { show: true }), '已调出 Gemini 窗口');
  } else if (act === 'finish-login') {
    void runAction(async () => {
      await invoke('set_window', { show: false });
      await invoke('restart_gemini');
    }, '已收回虚拟屏并重连 Gemini…');
  }
});

document.getElementById('modelGrid').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-select-model]');
  if (!btn) return;
  const target = btn.getAttribute('data-select-model');
  if (!target || target === lastStatus?.currentModel || switchingModel) return;
  switchingModel = target;
  if (lastStatus) renderModelsTopic(lastStatus);
  try {
    const chosen = await invoke('select_model', { model: target });
    showToast(`默认模型已切换为 ${chosen}`);
  } catch (err) {
    showToast(`切换模型失败：${err}`);
  } finally {
    switchingModel = null;
    await poll();
  }
});

document.getElementById('activeCardSlot').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-card-btn]');
  if (!btn) return;
  const chatId = btn.getAttribute('data-card-chat');
  const cardKey = btn.getAttribute('data-card-key');
  const buttonId = btn.getAttribute('data-card-btn');
  if (!chatId || !buttonId || (pressingCard && pressingCard.key === cardKey)) return;
  pressingCard = { key: cardKey || '__pressing__', buttonId };
  if (lastStatus) renderSessionsTopic(lastStatus);
  try {
    await runAction(
      () => invoke('press_card', { chatId, cardKey, buttonId }),
      '已在后台确认卡片操作',
    );
  } finally {
    pressingCard = null;
    if (lastStatus) renderSessionsTopic(lastStatus);
  }
});

document.getElementById('chatList').addEventListener('click', async (e) => {
  const stopBtn = e.target.closest('[data-stop-chat]');
  if (stopBtn) {
    const cid = stopBtn.getAttribute('data-stop-chat');
    if (!cid || busyChats.has(cid)) return;
    const chatLabel = (lastStatus?.chats || []).find((c) => c.chatId === cid)?.title || cid;
    busyChats.set(cid, 'stopping');
    if (lastStatus) renderSessionsTopic(lastStatus);
    try {
      await runAction(() => invoke('stop_chat', { chatId: cid }), `已停止会话「${chatLabel}」`);
    } finally {
      busyChats.delete(cid);
      if (lastStatus) renderSessionsTopic(lastStatus);
    }
    return;
  }
  const delBtn = e.target.closest('[data-del-chat]');
  if (delBtn) {
    const cid = delBtn.getAttribute('data-del-chat');
    if (!cid || busyChats.has(cid)) return;
    const chatLabel = (lastStatus?.chats || []).find((c) => c.chatId === cid)?.title || cid;
    busyChats.set(cid, 'deleting');
    if (lastStatus) renderSessionsTopic(lastStatus);
    try {
      await runAction(() => invoke('delete_chat', { chatId: cid }), `已删除会话「${chatLabel}」`);
    } finally {
      busyChats.delete(cid);
      if (lastStatus) renderSessionsTopic(lastStatus);
    }
  }
});

document.getElementById('btnResetTokens').addEventListener('click', (ev) => { const btnEl = ev.currentTarget;
  void runAction(() => invoke('reset_token_usage'), '已重置本地 Token 累计统计', btnEl);
});

document.getElementById('btnCleanupChats').addEventListener('click', (ev) => { const btnEl = ev.currentTarget;
  void runAction(
    () => invoke('cleanup_chats'),
    (cnt) => cnt > 0 ? `已清理 ${cnt} 个非活跃会话` : '没有需要清理的非活跃会话',
    btnEl,
  );
});

document.getElementById('btnRepairMcp').addEventListener('click', (ev) => { const btnEl = ev.currentTarget;
  void runAction(() => invoke('repair_mcp_config'), '已修复 MCP 注册配置', btnEl);
});

document.getElementById('btnRestartGemini').addEventListener('click', (ev) => { const btnEl = ev.currentTarget;
  void runAction(() => invoke('restart_gemini'), '已触发 Gemini.app 重启', btnEl);
});

document.getElementById('btnToggleWindow').addEventListener('click', (ev) => { const btnEl = ev.currentTarget;
  const next = !Boolean(lastStatus?.showWindow);
  void runAction(
    () => invoke('set_window', { show: next }),
    next ? '已临时调出 Gemini 窗口到主屏' : '已将 Gemini 窗口收回至虚拟显示器',
    btnEl,
  );
});

document.getElementById('btnOpenAx').addEventListener('click', (ev) => { const btnEl = ev.currentTarget;
  void runAction(() => invoke('open_accessibility'), '已打开系统辅助功能设置', btnEl);
});

void poll();
setInterval(() => void poll(), 1500);
