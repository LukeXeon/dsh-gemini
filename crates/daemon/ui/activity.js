const HEATMAP_WEEKS = 36;
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

let activityRange = '30d'; // '24h' | '7d' | '30d' | 'all'
let activityChartMode = 'trend'; // 'trend' | 'hours'
let pinnedDateKey = null; // 'YYYY-MM-DD' | null
let lastRenderedActivitySig = '';
let lastActivityTelemetry = null;

const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

function toLocalDateKey(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toLocalHourKey(d) {
  return `${toLocalDateKey(d)}T${pad2(d.getHours())}`;
}

function parseLocalDateKey(key) {
  const [y, m, d] = String(key).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

function addLocalDays(d, delta) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta);
}

function formatZhDateFull(key) {
  const d = parseLocalDateKey(key);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAY_NAMES[d.getDay()]}`;
}

function formatShortMd(key) {
  const d = parseLocalDateKey(key);
  return `${d.getMonth() + 1}/${pad2(d.getDate())}`;
}

function emptyBucket() {
  return {
    turns: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
}

function addIntoBucket(dst, src) {
  if (!src) return dst;
  const inTok = Number(src.inputTokens || 0);
  const cacheTok = Number(src.cacheReadTokens || 0);
  const outTok = Number(src.outputTokens || 0);
  const reasonTok = Number(src.reasoningTokens || 0);
  const totTok = Number(src.totalTokens || (inTok + cacheTok + outTok));
  dst.turns += Number(src.turns || 0);
  dst.inputTokens += inTok;
  dst.cacheReadTokens += cacheTok;
  dst.outputTokens += outTok;
  dst.reasoningTokens += reasonTok;
  dst.totalTokens += totTok;
  return dst;
}

function normalizeTokenUsage(rawTok, nowDate) {
  const tok = rawTok && typeof rawTok === 'object' ? rawTok : {};
  const todayKey = toLocalDateKey(nowDate);
  const hourKey = toLocalHourKey(nowDate);

  const daily = {};
  if (tok.daily && typeof tok.daily === 'object') {
    for (const [k, v] of Object.entries(tok.daily)) {
      if (v && (v.totalTokens > 0 || v.turns > 0)) {
        daily[k] = addIntoBucket(emptyBucket(), v);
      }
    }
  }

  const totalTokens = Number(tok.totalTokens || 0);
  const turns = Number(tok.turns || 0);
  // Seamless fallback if an older in-memory plugin pushed flat totals without daily buckets yet.
  if (Object.keys(daily).length === 0 && (totalTokens > 0 || turns > 0)) {
    daily[todayKey] = {
      turns,
      inputTokens: Number(tok.totalInputTokens || 0),
      cacheReadTokens: Number(tok.totalCacheReadTokens || 0),
      outputTokens: Number(tok.totalOutputTokens || 0),
      reasoningTokens: Number(tok.totalReasoningTokens || 0),
      totalTokens,
    };
  }

  const hourly = {};
  if (tok.hourly && typeof tok.hourly === 'object') {
    for (const [k, v] of Object.entries(tok.hourly)) {
      if (v && (v.totalTokens > 0 || v.turns > 0)) {
        hourly[k] = addIntoBucket(emptyBucket(), v);
      }
    }
  }
  if (Object.keys(hourly).length === 0 && daily[todayKey]) {
    hourly[hourKey] = { ...daily[todayKey] };
  }

  const hourOfDay = Array.isArray(tok.hourOfDay) && tok.hourOfDay.length === 24
    ? tok.hourOfDay.map((v) => Number(v || 0))
    : Array.from({ length: 24 }, () => 0);
  if (hourOfDay.every((v) => v === 0) && Object.keys(hourly).length > 0) {
    for (const [hk, hv] of Object.entries(hourly)) {
      const hh = Number(hk.slice(11, 13));
      if (hh >= 0 && hh < 24) hourOfDay[hh] += hv.totalTokens;
    }
  }

  const models = {};
  if (tok.models && typeof tok.models === 'object') {
    for (const [m, v] of Object.entries(tok.models)) {
      if (v && (v.totalTokens > 0 || v.turns > 0)) {
        models[m] = addIntoBucket(emptyBucket(), v);
      }
    }
  }

  return {
    turns,
    totalInputTokens: Number(tok.totalInputTokens || 0),
    totalCacheReadTokens: Number(tok.totalCacheReadTokens || 0),
    totalOutputTokens: Number(tok.totalOutputTokens || 0),
    totalReasoningTokens: Number(tok.totalReasoningTokens || 0),
    totalTokens,
    lastTurn: tok.lastTurn || null,
    resetEpoch: Number(tok.resetEpoch || 0),
    daily,
    hourly,
    hourOfDay,
    models,
  };
}

function computeActivityStreaks(dailyMap, todayDate) {
  const activeKeys = Object.keys(dailyMap)
    .filter((k) => (dailyMap[k]?.totalTokens || 0) > 0 || (dailyMap[k]?.turns || 0) > 0)
    .sort();
  if (activeKeys.length === 0) {
    return { activeDays: 0, currentStreak: 0, longestStreak: 0, peakKey: null, peakTokens: 0 };
  }

  let longestStreak = 1;
  let run = 1;
  let peakKey = activeKeys[0];
  let peakTokens = dailyMap[peakKey]?.totalTokens || 0;

  for (let i = 1; i < activeKeys.length; i++) {
    const k = activeKeys[i];
    const t = dailyMap[k]?.totalTokens || 0;
    if (t >= peakTokens) {
      peakTokens = t;
      peakKey = k;
    }
    const expectedNext = toLocalDateKey(addLocalDays(parseLocalDateKey(activeKeys[i - 1]), 1));
    if (k === expectedNext) {
      run += 1;
      if (run > longestStreak) longestStreak = run;
    } else {
      run = 1;
    }
  }

  const activeSet = new Set(activeKeys);
  const todayKey = toLocalDateKey(todayDate);
  const yesterdayKey = toLocalDateKey(addLocalDays(todayDate, -1));
  let cursor = activeSet.has(todayKey)
    ? todayDate
    : (activeSet.has(yesterdayKey) ? addLocalDays(todayDate, -1) : null);

  let currentStreak = 0;
  while (cursor && activeSet.has(toLocalDateKey(cursor))) {
    currentStreak += 1;
    cursor = addLocalDays(cursor, -1);
  }

  return {
    activeDays: activeKeys.length,
    currentStreak,
    longestStreak,
    peakKey,
    peakTokens,
  };
}

function buildHeatLevelFn(dailyMap) {
  const nonZero = Object.values(dailyMap)
    .map((b) => Number(b?.totalTokens || 0))
    .filter((v) => v > 0)
    .sort((a, b) => a - b);

  if (nonZero.length === 0) return () => 0;

  if (nonZero.length < 4) {
    const refMax = Math.max(nonZero[nonZero.length - 1], 30_000);
    return (val) => {
      if (val <= 0) return 0;
      const r = val / refMax;
      if (r <= 0.25) return 1;
      if (r <= 0.5) return 2;
      if (r <= 0.78) return 3;
      return 4;
    };
  }

  const pickQ = (p) => nonZero[Math.min(nonZero.length - 1, Math.floor((nonZero.length - 1) * p))];
  const q1 = pickQ(0.25);
  const q2 = Math.max(q1 + 1, pickQ(0.5));
  const q3 = Math.max(q2 + 1, pickQ(0.75));
  return (val) => {
    if (val <= 0) return 0;
    if (val <= q1) return 1;
    if (val <= q2) return 2;
    if (val <= q3) return 3;
    return 4;
  };
}

function summarizeRange(norm, range, nowDate) {
  if (range === 'all') {
    return {
      label: '累计总用量',
      turns: norm.turns,
      inputTokens: norm.totalInputTokens,
      cacheReadTokens: norm.totalCacheReadTokens,
      outputTokens: norm.totalOutputTokens,
      reasoningTokens: norm.totalReasoningTokens,
      totalTokens: norm.totalTokens,
    };
  }

  if (range === '24h') {
    const acc = emptyBucket();
    let matchedHourly = false;
    for (let i = 23; i >= 0; i--) {
      const slot = new Date(nowDate.getTime() - i * 3600_000);
      const hk = toLocalHourKey(slot);
      if (norm.hourly[hk]) {
        addIntoBucket(acc, norm.hourly[hk]);
        matchedHourly = true;
      }
    }
    if (!matchedHourly) {
      const tk = toLocalDateKey(nowDate);
      if (norm.daily[tk]) addIntoBucket(acc, norm.daily[tk]);
    }
    return { label: '近 24 小时用量', ...acc };
  }

  const days = range === '7d' ? 7 : 30;
  const acc = emptyBucket();
  for (let i = days - 1; i >= 0; i--) {
    const dk = toLocalDateKey(addLocalDays(nowDate, -i));
    if (norm.daily[dk]) addIntoBucket(acc, norm.daily[dk]);
  }
  return { label: range === '7d' ? '近 7 天用量' : '近 30 天用量', ...acc };
}

function renderHeatmapSection(norm, streaks, nowDate) {
  const today = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  const todayKey = toLocalDateKey(today);
  const dowMon0 = (today.getDay() + 6) % 7; // Mon=0 .. Sun=6
  const currentWeekMon = addLocalDays(today, -dowMon0);
  const startMon = addLocalDays(currentWeekMon, -(HEATMAP_WEEKS - 1) * 7);
  const levelOf = buildHeatLevelFn(norm.daily);

  const monthLabels = [];
  let prevMonth = -1;
  for (let col = 0; col < HEATMAP_WEEKS; col++) {
    const weekMon = addLocalDays(startMon, col * 7);
    // Find if the 1st of a month falls in this week, otherwise check weekMon's month on col 0.
    let labelMonth = null;
    if (col === 0) {
      const nextWeekMonth = addLocalDays(startMon, 14).getMonth();
      if (weekMon.getMonth() === nextWeekMonth) {
        labelMonth = weekMon.getMonth();
      }
      prevMonth = weekMon.getMonth();
    } else {
      for (let r = 0; r < 7; r++) {
        const d = addLocalDays(weekMon, r);
        if (d > today) break;
        if (d.getMonth() !== prevMonth) {
          labelMonth = d.getMonth();
          prevMonth = d.getMonth();
          break;
        }
      }
    }
    if (labelMonth !== null) {
      monthLabels.push(
        `<span class="heatmap-month-label" style="grid-column:${col + 1}">${labelMonth + 1}月</span>`,
      );
    }
  }

  const cells = [];
  for (let col = 0; col < HEATMAP_WEEKS; col++) {
    const weekMon = addLocalDays(startMon, col * 7);
    for (let row = 0; row < 7; row++) {
      const cellDate = addLocalDays(weekMon, row);
      const key = toLocalDateKey(cellDate);
      if (cellDate > today) {
        cells.push('<span class="heat-cell is-future" aria-hidden="true"></span>');
        continue;
      }
      const b = norm.daily[key];
      const tot = b ? b.totalTokens : 0;
      const turns = b ? b.turns : 0;
      const lvl = levelOf(tot);
      const cls = [
        'heat-cell',
        `level-${lvl}`,
        key === todayKey ? 'is-today' : '',
        key === pinnedDateKey ? 'is-selected' : '',
      ].filter(Boolean).join(' ');

      const tipTitle = formatZhDateFull(key) + (key === todayKey ? '（今日）' : '');
      const tipMain = tot > 0
        ? `${fmtNum(tot)} tokens · ${turns} 轮对话`
        : '当日无对话记录';
      const tipSub = tot > 0
        ? `新增输入 ${fmtNum(b.inputTokens)} · 复用 ${fmtNum(b.cacheReadTokens)} · 输出 ${fmtNum(b.outputTokens)}`
        : '点击可查看当日状态';

      cells.push(
        `<button type="button" class="${cls}" data-day-key="${key}" data-tip-title="${esc(tipTitle)}" data-tip-main="${esc(tipMain)}" data-tip-sub="${esc(tipSub)}" aria-label="${esc(`${tipTitle} ${tipMain}`)}"></button>`,
      );
    }
  }

  const startLabel = formatShortMd(toLocalDateKey(startMon));
  const endLabel = formatShortMd(todayKey);
  setText(document.getElementById('heatmapRangeNote'), `过去 ${HEATMAP_WEEKS} 周（${startLabel} – ${endLabel}）`);

  const pinSlot = document.getElementById('heatmapPinSlot');
  if (pinnedDateKey) {
    setHtml(
      pinSlot,
      `<span class="heatmap-pin-chip">${esc(formatZhDateFull(pinnedDateKey))}<button type="button" class="heatmap-pin-clear" data-clear-pin="1">返回汇总 ×</button></span>`,
    );
  } else {
    setHtml(pinSlot, '');
  }

  setHtml(document.getElementById('heatmapMonths'), monthLabels.join(''));
  setHtml(document.getElementById('heatmapCells'), cells.join(''));

  const footNote = document.getElementById('heatmapFootNote');
  if (pinnedDateKey) {
    const pb = norm.daily[pinnedDateKey];
    setText(
      footNote,
      pb && pb.totalTokens > 0
        ? `已选日期精确消耗 ${fmtExact(pb.totalTokens)} tokens（点击同一小格子可取消筛选）`
        : '已选日期暂无对话消耗（点击同一小格子可取消筛选）',
    );
  } else if (streaks.peakKey && streaks.peakTokens > 0) {
    setText(
      footNote,
      `单日最高 ${streaks.peakKey}（${fmtNum(streaks.peakTokens)}）· 点击任意小格子可查看单日明细`,
    );
  } else {
    setText(footNote, '在 DSH 中使用 Gemini 对话后，每日小格子将自动点亮');
  }
}

function buildTrendSeries(norm, range, nowDate) {
  const today = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  const todayKey = toLocalDateKey(today);

  if (range === '24h') {
    const bars = [];
    for (let i = 23; i >= 0; i--) {
      const slot = new Date(nowDate.getTime() - i * 3600_000);
      const hk = toLocalHourKey(slot);
      const hh = slot.getHours();
      const b = norm.hourly[hk] || emptyBucket();
      const showLabel = i === 0 || i % 4 === 0;
      bars.push({
        key: hk,
        dayKey: null,
        xLabel: showLabel ? (i === 0 ? '当前' : `${pad2(hh)}:00`) : '',
        tipTitle: `${slot.getMonth() + 1}月${slot.getDate()}日 ${pad2(hh)}:00 – ${pad2(hh)}:59`,
        ...b,
      });
    }
    return bars;
  }

  if (range === '7d' || range === '30d') {
    const count = range === '7d' ? 7 : 30;
    const bars = [];
    for (let i = count - 1; i >= 0; i--) {
      const d = addLocalDays(today, -i);
      const dk = toLocalDateKey(d);
      const b = norm.daily[dk] || emptyBucket();
      const showLabel = range === '7d' || i === 0 || i % 6 === 0;
      bars.push({
        key: dk,
        dayKey: dk,
        xLabel: showLabel ? (dk === todayKey ? '今日' : formatShortMd(dk)) : '',
        tipTitle: formatZhDateFull(dk) + (dk === todayKey ? '（今日）' : ''),
        ...b,
      });
    }
    return bars;
  }

  // 'all': trailing 16 weeks stacked bars
  const WEEKS_BARS = 16;
  const dowMon0 = (today.getDay() + 6) % 7;
  const currentWeekMon = addLocalDays(today, -dowMon0);
  const bars = [];
  for (let w = WEEKS_BARS - 1; w >= 0; w--) {
    const wMon = addLocalDays(currentWeekMon, -w * 7);
    const wSun = addLocalDays(wMon, 6);
    const acc = emptyBucket();
    for (let r = 0; r < 7; r++) {
      const d = addLocalDays(wMon, r);
      if (d > today) break;
      const dk = toLocalDateKey(d);
      if (norm.daily[dk]) addIntoBucket(acc, norm.daily[dk]);
    }
    const showLabel = w === 0 || w % 3 === 0;
    const startMd = formatShortMd(toLocalDateKey(wMon));
    const endMd = formatShortMd(toLocalDateKey(wSun > today ? today : wSun));
    bars.push({
      key: `wk-${toLocalDateKey(wMon)}`,
      dayKey: null,
      xLabel: showLabel ? (w === 0 ? '本周' : startMd) : '',
      tipTitle: `${startMd} – ${endMd}（周汇总）`,
      ...acc,
    });
  }
  return bars;
}

function renderAnalyticsCharts(norm, range, nowDate) {
  const legendEl = document.getElementById('chartLegendSlot');
  const stageEl = document.getElementById('chartStageSlot');

  if (activityChartMode === 'hours') {
    const hod = norm.hourOfDay;
    const totalHod = hod.reduce((s, v) => s + v, 0);
    const maxHod = Math.max(0, ...hod);

    // Find best 2-hour window for Claude-Code-style Peak Hours highlight
    let bestStart = 0;
    let bestPairSum = 0;
    for (let h = 0; h < 24; h++) {
      const pair = hod[h] + hod[(h + 1) % 24];
      if (pair > bestPairSum) {
        bestPairSum = pair;
        bestStart = h;
      }
    }
    const bestEnd = (bestStart + 2) % 24;
    const peakPct = totalHod > 0 ? Math.round((bestPairSum / totalHod) * 100) : 0;

    setHtml(
      legendEl,
      totalHod > 0
        ? `<span class="chart-legend-item"><span class="legend-dot seg-peak"></span>峰值时段 ${pad2(bestStart)}:00–${pad2(bestEnd)}:00（${peakPct}%）</span>`
        : '<span class="chart-legend-item">按本地 24 小时统计活跃分布</span>',
    );

    if (maxHod <= 0) {
      setHtml(stageEl, '<div class="analytics-empty">暂无时段分布记录</div>');
    } else {
      const colsHtml = hod.map((val, h) => {
        const pctHeight = val > 0 ? Math.max(5, Math.round((val / maxHod) * 100)) : 0;
        const share = totalHod > 0 ? ((val / totalHod) * 100).toFixed(1) : '0.0';
        const isPeak = val >= maxHod * 0.78 && val > 0;
        const tipTitle = `每日 ${pad2(h)}:00 – ${pad2(h)}:59`;
        const tipMain = val > 0 ? `${fmtNum(val)} tokens（占比 ${share}%）` : '该时段暂无用量';
        return `
          <button type="button" class="chart-col" data-tip-title="${esc(tipTitle)}" data-tip-main="${esc(tipMain)}" data-tip-sub="累计跨天时段汇总">
            <span class="chart-stack" style="height:${pctHeight}%">
              <span class="chart-seg ${isPeak ? 'seg-hour-peak' : 'seg-hour'}" style="height:100%"></span>
            </span>
          </button>`;
      }).join('');

      const xLabelsHtml = hod.map((_, h) => (
        `<span class="chart-xlabel">${h % 4 === 0 || h === 23 ? pad2(h) : ''}</span>`
      )).join('');

      setHtml(
        stageEl,
        `<div class="chart-stage">
          <div class="chart-yaxis">
            <span>${fmtNum(maxHod)}</span>
            <span>${fmtNum(Math.round(maxHod / 2))}</span>
            <span>0</span>
          </div>
          <div class="chart-plot-wrap">
            <div class="chart-plot">${colsHtml}</div>
            <div class="chart-xaxis">${xLabelsHtml}</div>
          </div>
        </div>`,
      );
    }
  } else {
    setHtml(
      legendEl,
      `<span class="chart-legend-item"><span class="legend-dot seg-in"></span>新增输入</span>
       <span class="chart-legend-item"><span class="legend-dot seg-cache"></span>复用</span>
       <span class="chart-legend-item"><span class="legend-dot seg-out"></span>输出</span>`,
    );

    const series = buildTrendSeries(norm, range, nowDate);
    const maxTotal = Math.max(0, ...series.map((b) => b.totalTokens));
    if (maxTotal <= 0) {
      setHtml(stageEl, '<div class="analytics-empty">当前时间范围内暂无用量记录</div>');
    } else {
      const colsHtml = series.map((b) => {
        const tot = b.totalTokens;
        const pctHeight = tot > 0 ? Math.max(5, Math.round((tot / maxTotal) * 100)) : 0;
        const denom = Math.max(1, b.inputTokens + b.cacheReadTokens + b.outputTokens);
        const outPct = ((b.outputTokens / denom) * 100).toFixed(1);
        const cachePct = ((b.cacheReadTokens / denom) * 100).toFixed(1);
        const inPct = Math.max(0, 100 - Number(outPct) - Number(cachePct)).toFixed(1);
        const tipMain = tot > 0 ? `${fmtNum(tot)} tokens · ${b.turns} 轮对话` : '无对话记录';
        const tipSub = tot > 0
          ? `输入 ${fmtNum(b.inputTokens)} · 复用 ${fmtNum(b.cacheReadTokens)} · 输出 ${fmtNum(b.outputTokens)}`
          : '';
        const selectedCls = b.dayKey && b.dayKey === pinnedDateKey ? ' is-selected' : '';
        const dayAttr = b.dayKey ? ` data-day-key="${b.dayKey}"` : '';

        return `
          <button type="button" class="chart-col${selectedCls}"${dayAttr} data-tip-title="${esc(b.tipTitle)}" data-tip-main="${esc(tipMain)}" data-tip-sub="${esc(tipSub)}">
            <span class="chart-stack" style="height:${pctHeight}%">
              ${tot > 0 ? `
                <span class="chart-seg seg-out" style="height:${outPct}%"></span>
                <span class="chart-seg seg-cache" style="height:${cachePct}%"></span>
                <span class="chart-seg seg-in" style="height:${inPct}%"></span>
              ` : ''}
            </span>
          </button>`;
      }).join('');

      const xLabelsHtml = series.map((b) => (
        `<span class="chart-xlabel">${esc(b.xLabel)}</span>`
      )).join('');

      setHtml(
        stageEl,
        `<div class="chart-stage">
          <div class="chart-yaxis">
            <span>${fmtNum(maxTotal)}</span>
            <span>${fmtNum(Math.round(maxTotal / 2))}</span>
            <span>0</span>
          </div>
          <div class="chart-plot-wrap">
            <div class="chart-plot">${colsHtml}</div>
            <div class="chart-xaxis">${xLabelsHtml}</div>
          </div>
        </div>`,
      );
    }
  }

  // Model Distribution Box
  const modelEntries = Object.entries(norm.models)
    .filter(([, b]) => b.totalTokens > 0)
    .sort((a, b) => b[1].totalTokens - a[1].totalTokens);
  const modelBadge = document.getElementById('modelShareBadge');
  const modelListEl = document.getElementById('modelShareList');

  if (modelEntries.length === 0) {
    setText(modelBadge, '暂无数据');
    setHtml(modelListEl, '<div class="analytics-empty">对话完成后自动统计各模型用量占比</div>');
    return;
  }

  setText(modelBadge, `${modelEntries.length} 个模型`);
  const grandModelTokens = Math.max(1, modelEntries.reduce((s, [, b]) => s + b.totalTokens, 0));
  const topVisible = modelEntries.slice(0, 4);
  if (modelEntries.length > 4) {
    const rest = emptyBucket();
    for (let i = 4; i < modelEntries.length; i++) {
      addIntoBucket(rest, modelEntries[i][1]);
    }
    topVisible.push([`其他 (${modelEntries.length - 4})`, rest]);
  }

  const modelsHtml = topVisible.map(([name, b], idx) => {
    const sharePct = Math.round((b.totalTokens / grandModelTokens) * 100);
    const barW = Math.max(3, Math.min(100, (b.totalTokens / grandModelTokens) * 100)).toFixed(1);
    const promptTok = b.inputTokens + b.cacheReadTokens;
    const cacheRate = promptTok > 0 ? Math.round((b.cacheReadTokens / promptTok) * 100) : 0;
    return `
      <div class="model-share-item" title="${esc(`${name}: ${fmtExact(b.totalTokens)} tokens (${b.turns} 轮)`)}">
        <div class="model-share-top">
          <span class="model-share-name-wrap">
            <span class="model-share-name">${esc(name)}</span>
            ${idx === 0 ? '<span class="model-top-tag">主力</span>' : ''}
          </span>
          <span class="model-share-nums"><b>${fmtNum(b.totalTokens)}</b> · ${sharePct}%</span>
        </div>
        <div class="model-share-track">
          <div class="model-share-fill" style="width:${barW}%"></div>
        </div>
        <div class="model-share-sub">${b.turns} 轮对话 · 复用率 ${cacheRate}%</div>
      </div>`;
  }).join('');
  setHtml(modelListEl, modelsHtml);
}

function renderTokenActivity(tel, force = false) {
  if (tel !== undefined) {
    lastActivityTelemetry = tel;
  }
  const activeTel = tel !== undefined ? tel : lastActivityTelemetry;
  const nowDate = new Date();
  const todayKey = toLocalDateKey(nowDate);
  const hourKey = toLocalHourKey(nowDate);
  const norm = normalizeTokenUsage(activeTel?.tokenUsage, nowDate);

  const sig = [
    norm.resetEpoch,
    norm.turns,
    norm.totalTokens,
    Object.keys(norm.daily).length,
    Object.keys(norm.models).length,
    todayKey,
    hourKey,
    activityRange,
    activityChartMode,
    pinnedDateKey || '',
  ].join('|');

  if (!force && sig === lastRenderedActivitySig) return;
  lastRenderedActivitySig = sig;

  // Sync tab button states
  document.querySelectorAll('[data-activity-range]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.activityRange === activityRange);
  });
  document.querySelectorAll('[data-chart-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.chartMode === activityChartMode);
  });

  const streaks = computeActivityStreaks(norm.daily, nowDate);
  const subEl = document.getElementById('activitySubDesc');
  if (streaks.activeDays > 0) {
    const streakPart = streaks.currentStreak > 0
      ? `当前连续活跃 ${streaks.currentStreak} 天（最长 ${streaks.longestStreak} 天）`
      : `累计活跃 ${streaks.activeDays} 天（最长连续 ${streaks.longestStreak} 天）`;
    setText(subEl, `${streakPart} · 本地估算`);
  } else {
    setText(subEl, '自动记录每日对话消耗、上下文复用与活跃时段');
  }

  // KPI Tiles (pinned single-day inspection or active time-range summary)
  const todayTokens = norm.daily[todayKey]?.totalTokens || 0;
  const viewSummary = pinnedDateKey
    ? {
        label: `${formatShortMd(pinnedDateKey)} 单日用量`,
        ...(norm.daily[pinnedDateKey] || emptyBucket()),
      }
    : summarizeRange(norm, activityRange, nowDate);

  const promptTokens = viewSummary.inputTokens + viewSummary.cacheReadTokens;
  const cacheRatePct = promptTokens > 0
    ? `${((viewSummary.cacheReadTokens / promptTokens) * 100).toFixed(1).replace(/\.0$/, '')}%`
    : '0%';

  setText(document.getElementById('lblTokTotal'), viewSummary.label);
  setText(document.getElementById('tokTotal'), fmtNum(viewSummary.totalTokens));
  setText(
    document.getElementById('tokTurns'),
    pinnedDateKey
      ? `${viewSummary.turns} 轮对话`
      : `今日 ${fmtNum(todayTokens)} · ${viewSummary.turns} 轮`,
  );

  setText(document.getElementById('tokCache'), cacheRatePct);
  setText(
    document.getElementById('tokCacheSub'),
    `复用 ${fmtNum(viewSummary.cacheReadTokens)} · 新增 ${fmtNum(viewSummary.inputTokens)}`,
  );

  setText(document.getElementById('tokOut'), fmtNum(viewSummary.outputTokens));
  const lastOutText = norm.lastTurn ? `最近 ${fmtNum(norm.lastTurn.outputTokens)}` : '最近 --';
  setText(
    document.getElementById('tokReason'),
    `思考 ${fmtNum(viewSummary.reasoningTokens)} · ${lastOutText}`,
  );

  const dailyAvg = streaks.activeDays > 0 ? Math.round(norm.totalTokens / streaks.activeDays) : 0;
  if (pinnedDateKey && norm.totalTokens > 0) {
    const dayShare = ((viewSummary.totalTokens / norm.totalTokens) * 100).toFixed(1).replace(/\.0$/, '');
    setText(document.getElementById('lblTokStreak'), '占累计总量');
    setText(document.getElementById('tokStreak'), `${dayShare}%`);
    setText(document.getElementById('tokStreakSub'), `活跃 ${streaks.activeDays} 天 · 日均 ${fmtNum(dailyAvg)}`);
  } else {
    setText(document.getElementById('lblTokStreak'), '活跃与日均');
    setText(
      document.getElementById('tokStreak'),
      streaks.currentStreak > 0 ? `连续 ${streaks.currentStreak} 天` : `活跃 ${streaks.activeDays} 天`,
    );
    setText(
      document.getElementById('tokStreakSub'),
      streaks.activeDays > 0
        ? `日均 ${fmtNum(dailyAvg)} · 峰值 ${fmtNum(streaks.peakTokens)}`
        : '暂无活跃记录',
    );
  }

  document.getElementById('tileTokTotal').title = `${viewSummary.label}: ${fmtExact(viewSummary.totalTokens)} tokens（累计总量 ${fmtExact(norm.totalTokens)}）`;
  document.getElementById('tileTokCache').title = `已复用上下文: ${fmtExact(viewSummary.cacheReadTokens)} tokens / 新增输入: ${fmtExact(viewSummary.inputTokens)} tokens`;
  document.getElementById('tileTokOut').title = `回复输出: ${fmtExact(viewSummary.outputTokens)} tokens（含思考 ${fmtExact(viewSummary.reasoningTokens)}）`;
  document.getElementById('tileTokStreak').title = `累计活跃 ${streaks.activeDays} 天，最长连续 ${streaks.longestStreak} 天，活跃日均 ${fmtExact(dailyAvg)} tokens`;

  renderHeatmapSection(norm, streaks, nowDate);
  renderAnalyticsCharts(norm, activityRange, nowDate);
}

function positionActivityTooltip(tipEl, anchorEl) {
  const rect = anchorEl.getBoundingClientRect();
  const tipW = tipEl.offsetWidth || 210;
  const tipH = tipEl.offsetHeight || 56;
  const margin = 10;
  let left = rect.left + rect.width / 2 - tipW / 2;
  left = Math.max(margin, Math.min(window.innerWidth - tipW - margin, left));
  let top = rect.top - tipH - 8;
  if (top < margin) {
    top = rect.bottom + 8;
  }
  tipEl.style.left = `${Math.round(left)}px`;
  tipEl.style.top = `${Math.round(top)}px`;
}

function initTokenActivityUI() {
  const card = document.getElementById('tokenActivityCard');
  const tipEl = document.getElementById('activityTooltip');
  if (!card || !tipEl) return;

  const hideTip = () => {
    tipEl.classList.remove('show');
  };

  card.addEventListener('click', (e) => {
    const rangeBtn = e.target.closest('[data-activity-range]');
    if (rangeBtn) {
      const next = rangeBtn.dataset.activityRange;
      if (next && next !== activityRange) {
        activityRange = next;
        pinnedDateKey = null;
        renderTokenActivity(lastActivityTelemetry, true);
      }
      return;
    }

    const modeBtn = e.target.closest('[data-chart-mode]');
    if (modeBtn) {
      const next = modeBtn.dataset.chartMode;
      if (next && next !== activityChartMode) {
        activityChartMode = next;
        renderTokenActivity(lastActivityTelemetry, true);
      }
      return;
    }

    if (e.target.closest('[data-clear-pin]')) {
      pinnedDateKey = null;
      renderTokenActivity(lastActivityTelemetry, true);
      return;
    }

    const dayTarget = e.target.closest('[data-day-key]');
    if (dayTarget) {
      const dk = dayTarget.getAttribute('data-day-key');
      if (dk) {
        pinnedDateKey = pinnedDateKey === dk ? null : dk;
        renderTokenActivity(lastActivityTelemetry, true);
      }
    }
  });

  card.addEventListener('mouseover', (e) => {
    const target = e.target.closest('[data-tip-title]');
    if (!target) return;
    const title = target.getAttribute('data-tip-title') || '';
    const main = target.getAttribute('data-tip-main') || '';
    const sub = target.getAttribute('data-tip-sub') || '';
    tipEl.innerHTML = `
      <div class="tip-title">${esc(title)}</div>
      <div class="tip-main">${esc(main)}</div>
      ${sub ? `<div class="tip-sub">${esc(sub)}</div>` : ''}
    `;
    positionActivityTooltip(tipEl, target);
    tipEl.classList.add('show');
  });

  card.addEventListener('mouseout', (e) => {
    const fromTip = e.target.closest('[data-tip-title]');
    const toTip = e.relatedTarget?.closest?.('[data-tip-title]');
    if (fromTip && fromTip !== toTip && !toTip) {
      hideTip();
    }
  });

  document.querySelector('.content')?.addEventListener('scroll', hideTip, { passive: true });
}

initTokenActivityUI();
