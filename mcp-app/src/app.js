import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
const core = require('../../meter-core.js');
const { formatCurrency } = require('./pricing.js');
const { aggregateFromCompactDataset, groupSessionsByProject, isStandaloneProject, sortConversationsList } = require('./overview-client-aggregator.js');

const RANK_COLORS = ['#ec4899', '#f59e0b', '#10b981', '#3b82f6', '#a855f7', '#06b6d4', '#22c55e', '#f43f5e'];
const MODEL_COLORS = ['#10b981', '#3b82f6', '#a855f7', '#f59e0b', '#06b6d4', '#ec4899'];

const state = {
  payload: null,
  range: '30d',
  dateFilter: null,
  customStartDate: null,
  customEndDate: null,
  heatmapMode: 'tokens',
  searchQuery: '',
  sourceFilter: 'all',
  archiveFilter: 'all',
  sortBy: 'recent',
  projectFilter: 'all',
  showSettings: false,
  loading: false,
  inFlight: false,
  clientError: null,
  _heatmapRenderKey: '',
  _searchTimer: null
};

const app = new App({ name: 'Context Viewer', version: '1.0.0' }, {});

function el(id) {
  return document.getElementById(id);
}

function applyThemeContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function formatDurationHuman(sec) {
  const s = Number(sec || 0);
  if (!Number.isFinite(s) || s <= 0) return '0s';
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  const remS = Math.round(s % 60);
  if (m < 60) return remS > 0 ? `${m}m${remS}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h${remM}m` : `${h}h`;
}

function formatRelativeTime(iso) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function buildDonutSvg(items, valueKey, centerValText, centerSubText) {
  const r = 40;
  const c = 2 * Math.PI * r;
  const total = items.reduce((s, it) => s + Math.max(0, Number(it[valueKey] || 0)), 0);

  let offset = 0;
  const arcs = [];
  if (total > 0) {
    for (const it of items) {
      const val = Math.max(0, Number(it[valueKey] || 0));
      if (val <= 0) continue;
      const segLen = (val / total) * c;
      arcs.push(
        `<circle cx="54" cy="54" r="${r}" fill="none" stroke="${it.color}" stroke-width="11" ` +
        `stroke-dasharray="${segLen.toFixed(2)} ${(c - segLen).toFixed(2)}" ` +
        `stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 54 54)" />`
      );
      offset += segLen;
    }
  } else {
    arcs.push(`<circle cx="54" cy="54" r="${r}" fill="none" stroke="var(--track)" stroke-width="11" />`);
  }

  return `
    <svg viewBox="0 0 108 108" width="108" height="108">
      <circle cx="54" cy="54" r="${r}" fill="none" stroke="var(--track)" stroke-width="11" />
      ${arcs.join('')}
      <text x="54" y="51" text-anchor="middle" fill="var(--fg)" font-size="13" font-weight="700">${escapeHtml(centerValText)}</text>
      <text x="54" y="66" text-anchor="middle" fill="var(--muted)" font-size="9.5">${escapeHtml(centerSubText)}</text>
    </svg>
  `;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function highlightText(text, terms) {
  const src = String(text ?? '');
  if (!Array.isArray(terms) || !terms.length || !src) return escapeHtml(src);
  const escapedTerms = Array.from(new Set(terms.map(t => String(t || '').trim()).filter(Boolean)))
    .sort((a, b) => b.length - a.length)
    .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!escapedTerms.length) return escapeHtml(src);
  const re = new RegExp(`(${escapedTerms.join('|')})`, 'gi');
  let out = '';
  let lastIdx = 0;
  let match;
  while ((match = re.exec(src)) !== null) {
    if (match.index > lastIdx) {
      out += escapeHtml(src.slice(lastIdx, match.index));
    }
    out += `<mark class="sc-match-hl">${escapeHtml(match[0])}</mark>`;
    lastIdx = re.lastIndex;
    if (match[0].length === 0) re.lastIndex++;
  }
  if (lastIdx < src.length) {
    out += escapeHtml(src.slice(lastIdx));
  }
  return out;
}

function findSearchSnippet(searchText, terms, maxLen = 76) {
  const clean = String(searchText || '').replace(/\s+/g, ' ').trim();
  if (!clean || !Array.isArray(terms) || !terms.length) return '';
  const lower = clean.toLowerCase();
  let bestIdx = -1;
  for (const t of terms) {
    const idx = lower.indexOf(t);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
    }
  }
  if (bestIdx === -1) return '';
  const start = Math.max(0, bestIdx - 22);
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

function renderDailyDualChart(series, settings, dateRange = null) {
  const wrap = el('daily-chart-wrap');
  const titleEl = el('daily-chart-title');
  const metaEl = el('daily-chart-meta');
  if (!wrap) return;

  const rows = Array.isArray(series) ? series : [];
  if (titleEl) {
    if (dateRange?.dateFilter) {
      titleEl.textContent = `📊 ${dateRange.dateFilter} 用量`;
    } else if (dateRange?.customRange && dateRange?.startDate && dateRange?.endDate) {
      titleEl.textContent = `📊 ${dateRange.startDate.slice(5)} → ${dateRange.endDate.slice(5)} 用量`;
    } else {
      titleEl.textContent = rows.length <= 1 ? '📊 今日用量' : `📊 近 ${rows.length} 天用量`;
    }
  }
  const totalTok = rows.reduce((s, r) => s + Number(r.totalTokens || 0), 0);
  if (metaEl) {
    metaEl.textContent = totalTok > 0 ? `合计 ${core.formatTokens(totalTok)}` : '';
  }

  if (!rows.length) {
    wrap.innerHTML = '<div class="empty-state">暂无数据</div>';
    return;
  }

  const rate = settings?.currency === 'USD' ? 1 : (Number(settings?.usdToCny) || 7.25);
  const sym = settings?.currency === 'USD' ? '$' : '¥';
  const maxTok = Math.max(1, ...rows.map(r => Number(r.totalTokens || 0)));
  const maxCostDisp = Math.max(0.01, ...rows.map(r => Number(r.costUsd || 0) * rate));

  const W = 540;
  const H = 140;
  const padL = 44;
  const padR = 48;
  const padT = 18;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const gridLines = [];
  for (let i = 0; i <= 4; i++) {
    const y = padT + (plotH * i) / 4;
    const tokTick = (maxTok * (4 - i)) / 4;
    const costTick = (maxCostDisp * (4 - i)) / 4;
    gridLines.push(`<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="1" />`);
    gridLines.push(`<text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="9">${i === 4 ? '0' : escapeHtml(core.formatTokens(Math.round(tokTick)))}</text>`);
    if (i < 4) {
      gridLines.push(`<text x="${W - padR + 5}" y="${(y + 3).toFixed(1)}" text-anchor="start" fill="var(--muted)" font-size="9">${sym}${costTick.toFixed(2)}</text>`);
    }
  }

  const step = plotW / rows.length;
  const barW = Math.min(18, Math.max(3, step * 0.28));
  const showBarLabels = rows.length <= 10;
  const labelStride = rows.length <= 10 ? 1 : Math.ceil(rows.length / 7);
  const bars = [];

  rows.forEach((r, idx) => {
    const cx = padL + step * idx + step / 2;
    const tokH = r.totalTokens > 0 ? Math.max(3, (r.totalTokens / maxTok) * plotH) : 0;
    const costDisp = Number(r.costUsd || 0) * rate;
    const costH = costDisp > 0 ? Math.max(3, (costDisp / maxCostDisp) * plotH) : 0;
    const dateTitle = `${r.date}: ${core.formatTokens(r.totalTokens)} (${r.callCount || 0}次) · ${formatCurrency(r.costUsd, settings)}`;
    const groupOpen = `<g class="chart-day-grp" data-date="${escapeHtml(r.date || '')}" style="cursor:pointer">`;
    const hitRect = `<rect x="${(padL + step * idx).toFixed(1)}" y="${padT}" width="${step.toFixed(1)}" height="${plotH}" fill="transparent" pointer-events="all"><title>${escapeHtml(dateTitle)}</title></rect>`;

    const items = [groupOpen, hitRect];
    if (tokH > 0) {
      const x1 = cx - barW - 0.5;
      const y1 = padT + plotH - tokH;
      items.push(`<rect x="${x1.toFixed(1)}" y="${y1.toFixed(1)}" width="${barW.toFixed(1)}" height="${tokH.toFixed(1)}" rx="2" fill="#3b82f6"><title>${r.date}: ${core.formatTokens(r.totalTokens)} (${r.callCount || 0}次)</title></rect>`);
      if (showBarLabels) {
        items.push(`<text x="${(x1 + barW / 2).toFixed(1)}" y="${(y1 - 3).toFixed(1)}" text-anchor="middle" fill="var(--fg)" font-size="8.5">${escapeHtml(core.formatTokens(r.totalTokens))}</text>`);
      }
    }
    if (costH > 0) {
      const x2 = cx + 0.5;
      const y2 = padT + plotH - costH;
      items.push(`<rect x="${x2.toFixed(1)}" y="${y2.toFixed(1)}" width="${barW.toFixed(1)}" height="${costH.toFixed(1)}" rx="2" fill="#10b981"><title>${r.date}: ${formatCurrency(r.costUsd, settings)}</title></rect>`);
    }

    if (idx === 0 || idx === rows.length - 1 || idx % labelStride === 0) {
      items.push(`<text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--muted)" font-size="9">${escapeHtml(String(r.date || '').slice(5))}</text>`);
    }
    items.push('</g>');
    bars.push(items.join(''));
  });

  wrap.innerHTML = `<svg class="dual-chart-svg" viewBox="0 0 ${W} ${H}">${gridLines.join('')}${bars.join('')}</svg>`;
}

function renderDonuts(ov, settings) {
  const tb = ov?.tokenBreakdown || { totalTokens: 0, items: [] };
  const tm = ov?.timingBreakdown || { totalSec: 0, avgOutputTps: null, items: [] };

  const tokenDonut = el('token-donut');
  const tokenLegend = el('token-legend');
  if (tokenDonut) {
    tokenDonut.innerHTML = buildDonutSvg(tb.items || [], 'tokens', core.formatTokens(tb.totalTokens || 0), '总用量');
  }
  if (tokenLegend) {
    tokenLegend.innerHTML = (tb.items || []).map(it => {
      const pctStr = it.tokens > 0 && it.pct < 0.1 ? '&lt;0.1%' : `${it.pct}%`;
      return `
        <div class="bd-item">
          <div class="bd-left">
            <span class="bd-swatch" style="background:${it.color}"></span>
            <div>
              <div class="bd-name">${escapeHtml(it.label)}</div>
              <div class="bd-sub">≈${escapeHtml(core.formatTokens(it.tokens || 0))}</div>
            </div>
          </div>
          <span class="bd-pct">${pctStr}</span>
        </div>
      `;
    }).join('');
  }

  const timingDonut = el('timing-donut');
  const timingLegend = el('timing-legend');
  const speedBadge = el('timing-speed-badge');
  if (speedBadge) {
    speedBadge.textContent = tm.avgOutputTps != null ? `输出速度 ${tm.avgOutputTps} tok/s` : '输出速度 —';
  }
  if (timingDonut) {
    timingDonut.innerHTML = buildDonutSvg(tm.items || [], 'sec', formatDurationHuman(tm.totalSec || 0), '活跃时长');
  }
  if (timingLegend) {
    timingLegend.innerHTML = (tm.items || []).map(it => {
      const pctStr = it.sec > 0 && it.pct < 0.1 ? '&lt;0.1%' : `${it.pct}%`;
      const subParts = [formatDurationHuman(it.sec || 0), it.countText].filter(Boolean).join(' · ');
      return `
        <div class="bd-item">
          <div class="bd-left">
            <span class="bd-swatch" style="background:${it.color}"></span>
            <div>
              <div class="bd-name">${escapeHtml(it.label)}</div>
              <div class="bd-sub">${escapeHtml(subParts || '0s')}</div>
            </div>
          </div>
          <span class="bd-pct">${pctStr}</span>
        </div>
      `;
    }).join('');
  }
}

function renderModelUsage(models, settings) {
  const donutEl = el('model-donut');
  const listEl = el('model-usage-list');
  const summaryEl = el('model-usage-summary');
  const list = Array.isArray(models) ? models : [];
  if (summaryEl) summaryEl.textContent = `${list.length} 个模型`;

  const totalModelTokens = list.reduce((sum, m) => sum + Number(m?.totalTokens || 0), 0);
  if (donutEl) {
    const donutItems = list.map((m, idx) => ({
      totalTokens: Number(m?.totalTokens || 0),
      color: MODEL_COLORS[idx % MODEL_COLORS.length]
    }));
    donutEl.innerHTML = buildDonutSvg(donutItems, 'totalTokens', core.formatTokens(totalModelTokens), '总消耗');
  }

  if (!listEl) return;
  if (!list.length) {
    listEl.innerHTML = '<div class="empty-state">该时段暂无模型调用记录</div>';
    return;
  }

  listEl.innerHTML = list.map((m, idx) => {
    const color = MODEL_COLORS[idx % MODEL_COLORS.length];
    const costPart = m.priced ? ` · ${formatCurrency(m.costUsd, settings)}` : '';
    const hitStr = m.cacheReadPct != null ? `${m.cacheReadPct.toFixed(0)}%` : '—';
    const pctNum = Number(m.sharePct || 0);
    const pctStr = Number(m.totalTokens || 0) > 0 && pctNum < 0.1 ? '&lt;0.1%' : `${pctNum}%`;
    const subText = `${core.formatTokens(m.totalTokens)}${costPart} · ${m.callCount} 次 · 命中 ${hitStr}`;
    const fullTitle = `${m.model}: ${core.formatTokens(m.totalTokens)} (${pctNum}%)${costPart} · ${m.callCount} 次 · 输入 ${core.formatTokens(m.totalInput)} / 缓存 ${core.formatTokens(m.cacheRead || 0)} / 输出 ${core.formatTokens(m.totalOutput)} · 命中 ${hitStr}`;
    const extBadge = m.isExternal ? '<span class="model-ext-badge">API</span>' : '';
    return `
      <div class="bd-item" title="${escapeHtml(fullTitle)}">
        <div class="bd-left">
          <span class="bd-swatch" style="background:${color}"></span>
          <div>
            <div class="bd-name model-bd-name">${escapeHtml(m.model)}${extBadge}</div>
            <div class="bd-sub">${escapeHtml(subText)}</div>
          </div>
        </div>
        <span class="bd-pct">${pctStr}</span>
      </div>
    `;
  }).join('');
}

function isDateCellSelected(dk) {
  if (!dk) return false;
  if (state.dateFilter) return state.dateFilter === dk;
  if (state.customStartDate && state.customEndDate) {
    return dk >= state.customStartDate && dk <= state.customEndDate;
  }
  return false;
}

function renderHeatmap(cells) {
  const wrap = el('heatmap-wrap');
  const btnSess = el('hm-mode-sessions');
  const btnTok = el('hm-mode-tokens');
  if (btnSess) btnSess.classList.toggle('active', state.heatmapMode === 'sessions');
  if (btnTok) btnTok.classList.toggle('active', state.heatmapMode === 'tokens');
  if (!wrap) return;

  const list = Array.isArray(cells) ? cells : [];
  if (!list.length) {
    state._heatmapRenderKey = '';
    wrap.innerHTML = '<div class="empty-state">暂无活跃度记录</div>';
    return;
  }

  let metricSum = 0;
  for (const c of list) {
    metricSum += state.heatmapMode === 'sessions' ? (c.sessions || 0) : (c.totalTokens || 0);
  }
  const renderKey = `${state.heatmapMode}|${list.length}|${list[0]?.date || ''}|${list[list.length - 1]?.date || ''}|${metricSum}`;
  if (state._heatmapRenderKey === renderKey && wrap.querySelector('.hm-body')) {
    wrap.querySelectorAll('.hm-cell[data-date]').forEach(btn => {
      const dk = btn.getAttribute('data-date');
      btn.classList.toggle('selected', isDateCellSelected(dk));
    });
    return;
  }
  state._heatmapRenderKey = renderKey;

  // Group into 12 columns (each 7 days; align to Sunday-Saturday or rolling 7-day columns)
  const weeks = [];
  for (let i = 0; i < list.length; i += 7) {
    weeks.push(list.slice(i, i + 7));
  }

  const monthLabels = ['<span></span>'];
  let prevMonth = '';
  for (const w of weeks) {
    const first = w[0];
    const m = first ? `${Number(first.date.slice(5, 7))}月` : '';
    monthLabels.push(`<span>${m !== prevMonth ? m : ''}</span>`);
    if (m) prevMonth = m;
  }

  const weekdayLabels = ['', '星期一', '', '星期三', '', '星期五', ''];
  const weekColsHtml = weeks.map(w => {
    const cellsHtml = w.map(c => {
      const lv = state.heatmapMode === 'sessions' ? c.levelSessions : c.levelTokens;
      const isSelected = isDateCellSelected(c.date) ? ' selected' : '';
      const tip = `${c.date}: ${c.sessions} 会话 · ${core.formatTokens(c.totalTokens || 0)}`;
      return `<button type="button" class="hm-cell lv-${lv}${isSelected}" data-date="${c.date}" title="${escapeHtml(tip)}"></button>`;
    }).join('');
    return `<div class="hm-week-col">${cellsHtml}</div>`;
  }).join('');

  wrap.innerHTML = `
    <div class="hm-months">${monthLabels.join('')}</div>
    <div class="hm-body">
      <div class="hm-weekdays">${weekdayLabels.map(l => `<span>${l}</span>`).join('')}</div>
      ${weekColsHtml}
    </div>
  `;
}

function renderRankList(containerEl, metaEl, data, unitText, emptyText) {
  const items = Array.isArray(data?.items) ? data.items : [];
  const total = data?.totalLoads ?? data?.totalCalls ?? data?.totalCommands ?? 0;
  if (metaEl) {
    metaEl.textContent = `${data?.uniqueCount || 0} 个 · ${core.formatTokens(total)} ${unitText}`;
  }
  if (!containerEl) return;
  if (!items.length) {
    containerEl.innerHTML = `<div class="empty-state">${escapeHtml(emptyText)}</div>`;
    return;
  }
  const maxCount = Math.max(1, ...items.map(i => i.count));
  containerEl.innerHTML = items.slice(0, 8).map((it, idx) => {
    const color = RANK_COLORS[idx % RANK_COLORS.length];
    const width = Math.max(4, Math.round((it.count / maxCount) * 100));
    return `
      <div class="rank-item">
        <div class="rank-top">
          <span class="rank-name"><i class="rank-dot" style="background:${color}"></i>${escapeHtml(it.name)}</span>
          <span class="rank-count">×${escapeHtml(core.formatTokens(it.count))}</span>
        </div>
        <div class="rank-track"><div class="rank-fill" style="width:${width}%;background:${color}"></div></div>
      </div>
    `;
  }).join('');
}

function matchesSessionSearch(c, terms) {
  if (!terms || !terms.length) return true;
  const subNames = Array.isArray(c.subagents) ? c.subagents.map(s => s.title).join(' ') : '';
  const srcTag = c.isRemote ? `remote ssh 远端 ${c.remoteHost || ''}` : 'local 本机';
  const hay = `${c.title || ''} ${subNames} ${c.parentTitle || ''} ${c.projectName || ''} ${srcTag} ${c.lastMessage || ''} ${c.searchText || ''} ${c.id || ''}`.toLowerCase();
  return terms.every(t => hay.includes(t));
}

function createSessionCard(c, settings, terms = []) {
  const ctx = c.latestContext;
  const budget = settings?.customBudget || ctx?.budget || null;
  const used = ctx?.used ?? null;
  const pct = (used !== null && budget > 0) ? Math.min(100, (used / budget) * 100) : (ctx?.percent ?? 0);
  const ringColor = pct >= 85 ? 'var(--crit)' : (pct >= 65 ? 'var(--warn)' : '#10b981');
  const r = 22;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - Math.max(0, Math.min(100, pct)) / 100);

  const card = document.createElement('button');
  card.type = 'button';
  card.className = `session-card${c.isRemote ? ' is-remote' : ''}`;
  let subBadge = '';
  if (c.subagentCount > 0) {
    subBadge = `<span class="sc-sub-badge" title="已合并 ${c.subagentCount} 个 Swarm / 子代理会话（合计 ${escapeHtml(core.formatTokens(c.subagentTokens || 0))}）">含 ${c.subagentCount} 个子代理</span>`;
  } else if (c.isSubagent) {
    subBadge = `<span class="sc-sub-badge" title="${escapeHtml(c.parentTitle ? `所属会话: ${c.parentTitle}` : '子代理会话')}">子代理</span>`;
  }
  const remoteBadge = c.isRemote
    ? `<span class="sc-remote-badge" title="SSH Remote: ${escapeHtml(c.remoteHost || 'SSH Remote')}">Remote · ${escapeHtml(c.remoteHost || 'SSH')}</span>`
    : '';
  const ledgerBadge = c.fromLedger
    ? `<span class="sc-ledger-badge" title="源自本机 usage-ledger.json 统一账本">账本</span>`
    : '';
  const archBadge = c.archived ? '<span class="sc-arch-badge">已归档</span>' : '';
  const projBadge = isStandaloneProject(c.projectName)
    ? '<span class="sc-proj sc-proj-none">无项目</span>'
    : `<span class="sc-proj">${escapeHtml(c.projectName)}</span>`;
  const titleHtml = terms.length ? highlightText(c.title, terms) : escapeHtml(c.title);
  let previewHtml = c.lastMessage ? `最后消息 ${escapeHtml(c.lastMessage)}` : '暂无消息预览';
  if (terms.length) {
    const lastLower = String(c.lastMessage || '').toLowerCase();
    if (c.lastMessage && terms.some(t => lastLower.includes(t))) {
      previewHtml = `最后消息 ${highlightText(c.lastMessage, terms)}`;
    } else {
      const snippet = findSearchSnippet(c.searchText, terms);
      if (snippet) {
        previewHtml = `匹配内容 ${highlightText(snippet, terms)}`;
      }
    }
  }
  card.innerHTML = `
    <div class="sc-top">
      <span class="sc-title" title="${escapeHtml(c.title)}">${titleHtml}</span>
      <span class="sc-time">${escapeHtml(formatRelativeTime(c.lastModifiedTime))}<br/>${escapeHtml(c.dateKey || '')}</span>
    </div>
    <div class="sc-meta-row">
      ${projBadge}
      ${remoteBadge}
      ${ledgerBadge}
      ${archBadge}
      ${subBadge}
    </div>
    <div class="sc-mid">
      <div class="sc-ring-wrap">
        <svg viewBox="0 0 56 56" width="56" height="56">
          <circle cx="28" cy="28" r="${r}" fill="none" stroke="var(--track)" stroke-width="5" />
          <circle cx="28" cy="28" r="${r}" fill="none" stroke="${ringColor}" stroke-width="5"
            stroke-linecap="round" stroke-dasharray="${circ.toFixed(2)}"
            stroke-dashoffset="${dashOffset.toFixed(2)}" transform="rotate(-90 28 28)" />
          <text x="28" y="26" text-anchor="middle" fill="var(--fg)" font-size="9.5" font-weight="700">${escapeHtml(used != null ? core.formatTokens(used) : '—')}</text>
          <text x="28" y="37" text-anchor="middle" fill="var(--muted)" font-size="8.5">${pct > 0 ? pct.toFixed(1) + '%' : '—'}</text>
        </svg>
      </div>
      <div class="sc-stats">
        <div class="sc-stat-row"><span class="k">轮次</span><span class="v">${c.turns || 0} 轮 ${c.steps || 0} 步</span></div>
        <div class="sc-stat-row"><span class="k">Token 总用量</span><span class="v">${escapeHtml(core.formatTokens(c.totalTokens || 0))}</span></div>
        <div class="sc-stat-row"><span class="k">总预估费用</span><span class="v">${escapeHtml(c.priced ? formatCurrency(c.costUsd, settings) : '—')}</span></div>
      </div>
    </div>
    <div class="sc-last-msg">${previewHtml}</div>
  `;
  card.addEventListener('click', () => openSessionDetail(c.id, c.title, c));
  return card;
}

function createProjectCard(p, settings) {
  const pct = Math.max(0, Math.min(100, Number(p.sharePct || 0)));
  const r = 22;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - pct / 100);

  const card = document.createElement('button');
  card.type = 'button';
  card.className = `session-card project-card${p.remoteCount > 0 && p.localCount === 0 ? ' is-remote' : ''}`;

  const remoteBadge = p.remoteCount > 0
    ? `<span class="sc-remote-badge" title="包含 ${p.remoteCount} 个 Remote 会话">Remote ${p.remoteCount}</span>`
    : '';
  const subBadge = p.subagentCount > 0
    ? `<span class="sc-sub-badge" title="共含 ${p.subagentCount} 个 Swarm / 子代理会话">含 ${p.subagentCount} 个子代理</span>`
    : '';
  const archBadge = p.archivedCount > 0 && p.archivedCount === p.count
    ? '<span class="sc-arch-badge">全部已归档</span>'
    : '';

  card.innerHTML = `
    <div class="sc-top">
      <span class="sc-title" title="Project / Workspace: ${escapeHtml(p.name)}"><span class="pc-folder-ico" aria-hidden="true">📁</span>${escapeHtml(p.name)}</span>
      <span class="sc-time">${escapeHtml(formatRelativeTime(p.lastModifiedTime))}<br/>${escapeHtml(p.dateKey || '')}</span>
    </div>
    <div class="sc-meta-row">
      <span class="pc-count-badge">${p.count} 个会话</span>
      ${remoteBadge}
      ${archBadge}
      ${subBadge}
    </div>
    <div class="sc-mid">
      <div class="sc-ring-wrap">
        <svg viewBox="0 0 56 56" width="56" height="56">
          <circle cx="28" cy="28" r="${r}" fill="none" stroke="var(--track)" stroke-width="5" />
          <circle cx="28" cy="28" r="${r}" fill="none" stroke="var(--proj-accent)" stroke-width="5"
            stroke-linecap="round" stroke-dasharray="${circ.toFixed(2)}"
            stroke-dashoffset="${dashOffset.toFixed(2)}" transform="rotate(-90 28 28)" />
          <text x="28" y="26" text-anchor="middle" fill="var(--fg)" font-size="9.5" font-weight="700">${escapeHtml(core.formatTokens(p.totalTokens || 0))}</text>
          <text x="28" y="37" text-anchor="middle" fill="var(--muted)" font-size="8.5">${pct > 0 ? pct.toFixed(1) + '%' : '0%'}</text>
        </svg>
      </div>
      <div class="sc-stats">
        <div class="sc-stat-row"><span class="k">会话 / 轮次</span><span class="v">${p.count} 条 · ${p.turns || 0} 轮</span></div>
        <div class="sc-stat-row"><span class="k">Token 总用量</span><span class="v">${escapeHtml(core.formatTokens(p.totalTokens || 0))}</span></div>
        <div class="sc-stat-row"><span class="k">总预估费用</span><span class="v">${escapeHtml(p.priced ? formatCurrency(p.costUsd, settings) : '—')}</span></div>
      </div>
    </div>
    <div class="sc-last-msg pc-footer">
      <span class="pc-footer-txt" title="${escapeHtml(p.latestTitle || '')}">最近: ${escapeHtml(p.latestTitle || '—')}</span>
      <span class="pc-enter-hint">展开 ›</span>
    </div>
  `;
  card.addEventListener('click', () => {
    state.projectFilter = p.name;
    renderSessionsBrowser(state.payload?.overview, state.payload?.settings);
  });
  return card;
}

function renderSessionsBrowser(ov, settings) {
  const allConvs = Array.isArray(ov?.conversations) ? ov.conversations : [];
  const projPillsEl = el('project-pills');
  const drillBarEl = el('project-drill-bar');
  const drillTitleEl = el('drill-proj-title');
  const drillStatsEl = el('drill-proj-stats');
  const gridEl = el('sessions-grid');
  const countEl = el('sessions-count');
  const remotePillEl = el('sessions-remote-pill');

  if (remotePillEl) {
    const rs = ov?.remoteSummary;
    if (rs && rs.sessions > 0) {
      remotePillEl.hidden = false;
      remotePillEl.classList.toggle('active', state.sourceFilter === 'remote');
      const costStr = rs.priced && rs.costUsd != null ? ` · ${formatCurrency(rs.costUsd, settings)}` : '';
      remotePillEl.textContent = `Remote ${rs.sessions} · ${core.formatTokens(rs.totalTokens || 0)}${costStr}`;
      const hostLines = Array.isArray(rs.hosts) && rs.hosts.length
        ? rs.hosts.map(h => `${h.name}: ${h.sessions} 会话 / ${core.formatTokens(h.totalTokens || 0)}`).join(' | ')
        : 'SSH Remote 会话';
      remotePillEl.title = `${hostLines}（点击仅看 Remote 会话）`;
    } else {
      remotePillEl.hidden = true;
    }
  }

  const baseFiltered = allConvs.filter(c => {
    if (state.sourceFilter === 'local' && c.isRemote) return false;
    if (state.sourceFilter === 'remote' && !c.isRemote) return false;
    if (state.archiveFilter === 'active' && c.archived) return false;
    if (state.archiveFilter === 'archived' && !c.archived) return false;
    return true;
  });

  const groupedBase = groupSessionsByProject(baseFiltered, { sortBy: state.sortBy });

  if (projPillsEl) {
    const btns = [`<button type="button" class="proj-pill${state.projectFilter === 'all' ? ' active' : ''}" data-proj="all">全部 (${groupedBase.projects.length} 项目 · ${baseFiltered.length} 会话)</button>`];
    for (const p of groupedBase.projects) {
      const active = state.projectFilter === p.name ? ' active' : '';
      btns.push(`<button type="button" class="proj-pill${active}" data-proj="${escapeHtml(p.name)}">📁 ${escapeHtml(p.name)} ${p.count}</button>`);
    }
    projPillsEl.innerHTML = btns.join('');
    projPillsEl.querySelectorAll('.proj-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        state.projectFilter = btn.getAttribute('data-proj') || 'all';
        renderSessionsBrowser(state.payload?.overview, state.payload?.settings);
      });
    });
  }

  const q = state.searchQuery.trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];

  // Mode 1: Drilled into a specific project
  if (state.projectFilter !== 'all') {
    const drilledList = sortConversationsList(
      baseFiltered.filter(c => String(c.projectName || '').trim() === state.projectFilter && matchesSessionSearch(c, terms)),
      state.sortBy
    );
    if (drillBarEl) drillBarEl.hidden = false;
    if (drillTitleEl) drillTitleEl.textContent = `📁 ${state.projectFilter}`;
    if (drillStatsEl) {
      let totTok = 0;
      let totTurns = 0;
      let totSteps = 0;
      let totCost = 0;
      let priced = false;
      let remCnt = 0;
      for (const c of drilledList) {
        totTok += Number(c.totalTokens || 0);
        totTurns += Number(c.turns || 0);
        totSteps += Number(c.steps || 0);
        if (c.isRemote) remCnt++;
        if (c.priced && c.costUsd != null) {
          totCost += Number(c.costUsd || 0);
          priced = true;
        }
      }
      const parts = [`${drilledList.length} 个会话`, `${totTurns} 轮 ${totSteps} 步`, `${core.formatTokens(totTok)} Token`];
      if (priced) parts.push(formatCurrency(totCost, settings));
      if (remCnt > 0) parts.push(`Remote ${remCnt}`);
      drillStatsEl.textContent = parts.join(' · ');
    }
    if (countEl) {
      countEl.textContent = String(drilledList.length);
      countEl.title = `项目 ${state.projectFilter} 下共 ${drilledList.length} 个会话`;
    }
    if (!gridEl) return;
    if (!drilledList.length) {
      gridEl.innerHTML = '<div class="empty-state">该项目在当前筛选条件下暂无会话</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const c of drilledList) {
      frag.appendChild(createSessionCard(c, settings, terms));
    }
    gridEl.replaceChildren(frag);
    return;
  }

  // Top-level modes: hide drill bar
  if (drillBarEl) drillBarEl.hidden = true;

  // Mode 2: Active search query at top level -> flat matching sessions with snippets
  if (terms.length > 0) {
    const matched = sortConversationsList(
      baseFiltered.filter(c => matchesSessionSearch(c, terms)),
      state.sortBy
    );
    if (countEl) {
      countEl.textContent = String(matched.length);
      countEl.title = `搜索命中 ${matched.length} 个会话`;
    }
    if (!gridEl) return;
    if (!matched.length) {
      gridEl.innerHTML = '<div class="empty-state">暂无匹配的会话</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const c of matched) {
      frag.appendChild(createSessionCard(c, settings, terms));
    }
    gridEl.replaceChildren(frag);
    return;
  }

  // Mode 3: Default Project-first overview + standalone (no-project) sessions outside
  if (countEl) {
    countEl.textContent = String(baseFiltered.length);
    countEl.title = `${groupedBase.projects.length} 个项目 · ${groupedBase.standalone.length} 个无项目独立会话`;
  }
  if (!gridEl) return;
  if (!groupedBase.projects.length && !groupedBase.standalone.length) {
    gridEl.innerHTML = '<div class="empty-state">暂无匹配的会话</div>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const p of groupedBase.projects) {
    frag.appendChild(createProjectCard(p, settings));
  }
  for (const c of groupedBase.standalone) {
    frag.appendChild(createSessionCard(c, settings, []));
  }
  gridEl.replaceChildren(frag);
}

async function openSessionDetail(conversationId, titleHint, convSummary = null, parentContext = null) {
  const modal = el('detail-modal');
  if (!modal) return;
  modal.hidden = false;
  el('detail-title').textContent = titleHint || conversationId.slice(0, 8);
  el('detail-subtitle').textContent = '加载中…';
  el('detail-notice').hidden = true;

  const backBtn = el('btn-back-parent');
  if (backBtn) {
    backBtn.hidden = !parentContext;
    backBtn.onclick = parentContext
      ? () => openSessionDetail(parentContext.id, parentContext.title, parentContext, null)
      : null;
  }

  const subCard = el('detail-subagents-card');
  const subList = el('detail-subagents-list');
  const subMeta = el('detail-subagents-meta');
  const subs = !parentContext && Array.isArray(convSummary?.subagents) ? convSummary.subagents : [];
  if (subCard && subList) {
    subCard.hidden = subs.length === 0;
    if (subs.length > 0) {
      const settings = state.payload?.settings || {};
      if (subMeta) {
        const subCostStr = convSummary.subagentCostUsd != null ? ` · ${formatCurrency(convSummary.subagentCostUsd, settings)}` : '';
        subMeta.textContent = `${subs.length} 个 · ${core.formatTokens(convSummary.subagentTokens || 0)}${subCostStr}`;
      }
      subList.innerHTML = '';
      for (const ch of subs) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'subagent-row';
        const costPart = ch.priced ? ` · ${escapeHtml(formatCurrency(ch.costUsd, settings))}` : '';
        row.innerHTML = `
          <span class="subagent-row-name" title="${escapeHtml(ch.title)}">${escapeHtml(ch.title)}</span>
          <span class="subagent-row-val">${ch.steps || 0} 步 · ${escapeHtml(core.formatTokens(ch.totalTokens || 0))}${costPart}</span>
        `;
        row.addEventListener('click', () => openSessionDetail(ch.id, ch.title, null, convSummary));
        subList.appendChild(row);
      }
    } else {
      subList.innerHTML = '';
    }
  }

  try {
    const res = await app.callServerTool({
      name: 'get_conversation_detail',
      arguments: { conversationId }
    });
    const detail = res?.structuredContent;
    const scan = detail?.scan;
    const settings = detail?.settings || state.payload?.settings || {};
    const latest = scan?.latest || null;
    const isRunning = scan?.cascadeStatus === 'CASCADE_RUN_STATUS_RUNNING';
    const isCanceled = Boolean(latest && (latest.status === 'canceled' || latest.errorClassification?.kind === 'canceled'));
    const hasErr = Boolean(latest?.error && !isCanceled);

    el('detail-dot').className = 'dot' + (hasErr ? ' err' : (isRunning ? ' run' : (latest ? ' ok' : '')));
    el('detail-title').textContent = scan?.title || titleHint || conversationId.slice(0, 8);
    const remoteSub = scan?.isRemote ? ` · Remote (${scan.remoteHost || 'SSH Remote'})` : '';
    el('detail-subtitle').textContent = `${latest?.model || '未知模型'}${remoteSub} · ${conversationId}`;

    const notice = el('detail-notice');
    if (isCanceled) {
      notice.textContent = latest?.used != null
        ? '上次生成已由用户取消，当前沿用最近一次有效上下文数据'
        : '上次生成已由用户取消';
      notice.className = 'notice';
      notice.hidden = false;
    } else if (latest?.error) {
      notice.textContent = latest.error;
      notice.className = 'notice err';
      notice.hidden = false;
    } else if (latest?.compacted) {
      notice.textContent = `已完成压缩（第 ${latest.checkpointCount || 1} 次）`;
      notice.className = 'notice';
      notice.hidden = false;
    } else {
      notice.hidden = true;
    }

    const budget = settings.customBudget || latest?.budget || null;
    const used = latest?.used ?? null;
    const pct = (used !== null && budget > 0) ? (used / budget) * 100 : (latest?.percent ?? null);
    const rem = (used !== null && budget > 0) ? Math.max(0, budget - used) : latest?.remaining;

    el('detail-ctx-headline').textContent = `${used != null ? core.formatTokens(used) : '—'} / ${budget ? core.formatTokens(budget) : '—'}`;
    el('detail-ctx-pct').textContent = pct != null && Number.isFinite(pct) ? `${pct.toFixed(1)}%` : '—';
    el('detail-ctx-remaining').textContent = `剩余 ${rem != null ? core.formatTokens(rem) : '—'}`;
    el('detail-ctx-model').textContent = latest?.model || '—';
    el('detail-ctx-status').textContent = isCanceled ? (used != null ? '已取消（沿用上次）' : '已取消') : (latest?.status || '—');

    const seg = core.computeContextSegments(latest || {}, budget || 0);
    el('d-seg-cache').style.width = `${seg.cacheReadPct}%`;
    el('d-seg-uncached').style.width = `${seg.uncachedInputPct}%`;
    el('d-seg-write').style.width = `${seg.cacheWritePct}%`;
    el('d-seg-output').style.width = `${seg.outputPct}%`;
    el('d-leg-cache').textContent = `缓存读 ${core.formatTokens(seg.cacheReadTokens)}`;
    el('d-leg-uncached').textContent = `新输入 ${core.formatTokens(seg.uncachedInputTokens)}`;
    el('d-leg-write').textContent = `写缓存 ${core.formatTokens(seg.cacheWriteTokens)}`;
    el('d-leg-output').textContent = `输出 ${core.formatTokens(seg.outputTokens)}`;

    el('d-sp-phase').textContent = latest?.speed?.phase === 'settled' ? '已就绪' : '';
    el('d-sp-stream').textContent = latest?.speed?.displayTps != null ? `${latest.speed.displayTps} tok/s` : '—';
    el('d-sp-ttft').textContent = core.formatDurationSec(latest?.speed?.ttft);
    el('d-sp-avg').textContent = scan?.sessionSpeed?.avgTps != null ? `${scan.sessionSpeed.avgTps} tok/s (${scan.sessionSpeed.count})` : '—';

    el('d-ca-reqs').textContent = scan?.sessionCache?.evaluatedRequestCount ? `${scan.sessionCache.cacheHitRequestCount}/${scan.sessionCache.evaluatedRequestCount} 命中` : '';
    el('d-ca-last').textContent = latest?.cacheHitRate != null ? `${latest.cacheHitRate.toFixed(1)}%` : '—';
    el('d-ca-session').textContent = scan?.sessionCache?.cacheReadPct != null ? `${scan.sessionCache.cacheReadPct.toFixed(1)}%` : '—';
    el('d-ca-total-in').textContent = scan?.sessionCache?.totalInput ? core.formatTokens(scan.sessionCache.totalInput) : '—';

    const modelsCard = el('detail-models-card');
    const modelsList = el('detail-models-list');
    const sModels = Array.isArray(scan?.sessionModels) ? scan.sessionModels : [];
    modelsCard.hidden = sModels.length === 0;
    modelsList.innerHTML = sModels.map((m, i) => `
      <div class="model-row">
        <div class="model-row-top">
          <span class="model-name-lbl"><i class="model-dot" style="background:${MODEL_COLORS[i % MODEL_COLORS.length]}"></i>${escapeHtml(m.model)}</span>
          <span class="model-val">${escapeHtml(core.formatTokens(m.totalTokens))} · ${m.callCount}次 (${m.sharePct}%)</span>
        </div>
      </div>
    `).join('');

    const recentCard = el('detail-recent-card');
    const tbody = el('detail-recent-tbody');
    const recent = Array.isArray(scan?.recentCalls) ? scan.recentCalls.slice(0, 6) : [];
    recentCard.hidden = recent.length === 0;
    tbody.innerHTML = recent.map((c, idx) => `
      <tr>
        <td>#${idx + 1}</td>
        <td>${c.totalInput != null ? escapeHtml(core.formatTokens(c.totalInput)) : '—'}</td>
        <td>${c.cacheReadPct != null ? c.cacheReadPct.toFixed(0) + '%' : '—'}</td>
        <td>${c.outputTokens ? escapeHtml(core.formatTokens(c.outputTokens)) : '—'}</td>
        <td>${escapeHtml(core.formatDurationSec(c.ttftSec))}</td>
        <td>${(c.streamingTps ?? c.tps) != null ? escapeHtml(String(c.streamingTps ?? c.tps)) : '—'}</td>
      </tr>
    `).join('');
  } catch (err) {
    el('detail-subtitle').textContent = '加载失败';
    const notice = el('detail-notice');
    notice.textContent = err?.message || String(err);
    notice.className = 'notice err';
    notice.hidden = false;
  }
}

function render() {
  const p = state.payload;
  const ov = p?.overview || null;
  const settings = p?.settings || { currency: 'CNY', usdToCny: 7.25, autoRefresh: true };
  const k = ov?.kpis || {};

  // Header controls
  const hasCustomDate = Boolean(state.dateFilter || state.customStartDate || state.customEndDate);
  document.querySelectorAll('.seg-tab[data-range]').forEach(btn => {
    btn.classList.toggle('active', !hasCustomDate && btn.getAttribute('data-range') === state.range);
  });
  document.querySelectorAll('.seg-tab[data-sort]').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-sort') === state.sortBy);
  });
  document.querySelectorAll('.seg-tab[data-source]').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-source') === state.sourceFilter);
  });

  el('ver-badge').textContent = `v${p?.version || '1.0.0'}`;
  const datePill = el('date-range-pill');
  const startEl = el('date-start');
  const endEl = el('date-end');
  const drStart = ov?.dateRange?.startDate;
  const drEnd = ov?.dateRange?.endDate;
  const isoRe = /^\d{4}-\d{2}-\d{2}$/;
  if (startEl && document.activeElement !== startEl) {
    startEl.value = isoRe.test(String(drStart || '')) ? drStart : '';
  }
  if (endEl && document.activeElement !== endEl) {
    endEl.value = isoRe.test(String(drEnd || '')) ? drEnd : '';
  }
  if (datePill) {
    datePill.classList.toggle('active', hasCustomDate);
  }
  const clearDateBtn = el('btn-clear-date');
  if (clearDateBtn) {
    clearDateBtn.hidden = !hasCustomDate;
    if (state.dateFilter) {
      clearDateBtn.textContent = `日期: ${state.dateFilter} ×`;
    } else if (state.customStartDate || state.customEndDate) {
      clearDateBtn.textContent = `区间: ${(drStart || state.customStartDate || '').slice(5)} ~ ${(drEnd || state.customEndDate || '').slice(5)} ×`;
    } else {
      clearDateBtn.textContent = '';
    }
  }

  const topErr = state.clientError || (p && p.ok === false ? p.errors?.[0] : null);
  el('status-dot').className = 'dot' + (topErr ? ' err' : (p?.ok ? ' ok' : ''));
  const timeStr = p?.fetchedAt ? new Date(p.fetchedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—';
  el('conn-meta').textContent = `MCP App · ${p?.lsSource === 'env' ? 'LS直连' : (p?.lsSource === 'daemon-hub' ? 'Hub桥接' : '离线')} · ${timeStr}`;

  const notice = el('global-notice');
  if (topErr) {
    notice.textContent = topErr;
    notice.className = 'notice err';
    notice.hidden = false;
  } else if (p?.errors?.length) {
    notice.textContent = p.errors[0];
    notice.className = 'notice';
    notice.hidden = false;
  } else if (p?.syncStatus?.pending > 0) {
    notice.textContent = `正在同步本地历史会话 (${p.syncStatus.loaded}/${p.syncStatus.total})，自动补全中…`;
    notice.className = 'notice';
    notice.hidden = false;
  } else {
    notice.hidden = true;
  }

  // Settings sync
  if (document.activeElement !== el('budget-input')) {
    el('budget-input').value = settings.customBudget ? String(settings.customBudget) : '';
  }
  if (document.activeElement !== el('currency-select')) {
    el('currency-select').value = settings.currency || 'CNY';
  }
  if (document.activeElement !== el('rate-input')) {
    el('rate-input').value = String(settings.usdToCny || 7.25);
  }
  const configuredRemotes = Array.isArray(settings.remoteSshHosts) ? settings.remoteSshHosts : [];
  if (el('remote-hosts-input') && document.activeElement !== el('remote-hosts-input')) {
    el('remote-hosts-input').value = configuredRemotes.join(', ');
  }
  const chipsEl = el('ssh-host-chips');
  if (chipsEl) {
    const availHosts = Array.isArray(p?.availableSshHosts) ? p.availableSshHosts : [];
    const activeSet = new Set(configuredRemotes);
    chipsEl.innerHTML = availHosts.map(h => {
      const act = activeSet.has(h) ? ' active' : '';
      return `<button type="button" class="ssh-chip${act}" data-ssh-host="${escapeHtml(h)}" title="点击开关同步 SSH Remote 主机 ${escapeHtml(h)}">${escapeHtml(h)}</button>`;
    }).join('');
    chipsEl.querySelectorAll('.ssh-chip').forEach(btn => {
      btn.addEventListener('click', async () => {
        const h = btn.getAttribute('data-ssh-host');
        if (!h) return;
        const cur = new Set(Array.isArray(state.payload?.settings?.remoteSshHosts) ? state.payload.settings.remoteSshHosts : []);
        if (cur.has(h)) cur.delete(h);
        else cur.add(h);
        await saveSettingsPatch({ remoteSshHosts: Array.from(cur) });
        refreshSnapshot(true);
      });
    });
  }
  el('opt-auto-refresh').checked = settings.autoRefresh !== false;

  // KPIs
  const hasRemoteKpi = (k.remoteSessions || 0) > 0 || (k.remoteTokens || 0) > 0;
  el('kpi-sessions').textContent = String(k.totalSessions ?? 0);
  el('kpi-sessions-sub').textContent = hasRemoteKpi
    ? `本机 ${k.localSessions ?? 0} · Remote ${k.remoteSessions ?? 0}${k.archivedSessions ? ` · 归档 ${k.archivedSessions}` : ''}`
    : `其中已归档 ${k.archivedSessions ?? 0} 个`;
  el('kpi-tokens').textContent = core.formatTokens(k.totalTokens || 0);
  el('kpi-tokens-sub').textContent = hasRemoteKpi
    ? `本机 ${core.formatTokens(k.localTokens || 0)} · Remote ${core.formatTokens(k.remoteTokens || 0)}`
    : `轮次 ${k.totalTurns || 0}`;
  el('kpi-cost').textContent = formatCurrency(k.totalCostUsd, settings);
  el('kpi-cost-sub').textContent = hasRemoteKpi
    ? `本机 ${formatCurrency(k.localCostUsd || 0, settings)} · Remote ${formatCurrency(k.remoteCostUsd || 0, settings)}`
    : `已计价 ${k.pricedSessions || 0}/${k.totalSessionsInScope || 0} 个会话`;
  el('kpi-cache').textContent = k.cacheHitPct != null ? `${k.cacheHitPct.toFixed(2)}%` : '—';
  el('kpi-cache-sub').textContent = `含 ${k.cacheSessionCount || 0} 个会话`;
  el('kpi-tools').textContent = core.formatTokens(k.totalToolCalls || 0);
  el('kpi-tools-sub').textContent = `工具执行 ${formatDurationHuman(k.toolExecSec || 0)}`;
  el('kpi-duration').textContent = formatDurationHuman(k.activeDurationSec || 0);
  el('kpi-duration-sub').textContent = `模型调用 ${core.formatTokens(k.totalModelCalls || 0)}`;

  renderDailyDualChart(ov?.dailySeries, settings, ov?.dateRange);
  renderDonuts(ov, settings);
  renderModelUsage(ov?.modelUsage, settings);
  renderHeatmap(ov?.activityHeatmap);
  renderRankList(el('skills-list'), el('skills-meta'), ov?.skills, '次加载', '暂未检测到技能加载');
  renderRankList(el('tools-list'), el('tools-meta'), ov?.tools, '次调用', '暂无工具调用记录');
  renderRankList(el('commands-list'), el('commands-meta'), ov?.commands, '次执行', '暂无命令执行记录');
  renderSessionsBrowser(ov, settings);
  syncRefreshButtons();
}

function syncRefreshButtons() {
  for (const id of ['btn-refresh', 'btn-sessions-refresh']) {
    const btn = el(id);
    if (!btn) continue;
    btn.classList.toggle('is-loading', Boolean(state.loading));
    btn.disabled = Boolean(state.loading);
    const lbl = btn.querySelector('.refresh-lbl');
    if (lbl) lbl.textContent = state.loading ? '刷新中…' : '刷新';
  }
}

function localFilterOptions() {
  return {
    range: state.range,
    dateFilter: state.dateFilter,
    startDate: state.customStartDate,
    endDate: state.customEndDate
  };
}

function applyLocalDateView() {
  const ds = state.payload?.overviewDataset;
  if (ds) {
    state.payload.overview = aggregateFromCompactDataset(ds, localFilterOptions());
    render();
    return;
  }
  refreshSnapshot(false);
}

async function refreshSnapshot(force = false) {
  if (state.inFlight) return;
  state.inFlight = true;
  state.loading = true;
  syncRefreshButtons();
  try {
    const args = { range: state.range, force: Boolean(force) };
    if (!force && state.payload?.datasetRev && state.payload?.overviewDataset) {
      args.knownDatasetRev = state.payload.datasetRev;
    }
    if (state.dateFilter) args.dateFilter = state.dateFilter;
    if (!state.dateFilter && state.customStartDate) args.startDate = state.customStartDate;
    if (!state.dateFilter && state.customEndDate) args.endDate = state.customEndDate;
    const res = await app.callServerTool({
      name: 'get_context_snapshot',
      arguments: args
    });
    if (res?.structuredContent) {
      if (res.structuredContent.unchanged && state.payload?.overviewDataset) {
        state.payload = {
          ...state.payload,
          ok: res.structuredContent.ok,
          lsSource: res.structuredContent.lsSource ?? state.payload.lsSource,
          datasetRev: res.structuredContent.datasetRev || state.payload.datasetRev,
          availableSshHosts: res.structuredContent.availableSshHosts ?? state.payload.availableSshHosts,
          remoteSyncStatus: res.structuredContent.remoteSyncStatus ?? state.payload.remoteSyncStatus,
          syncStatus: res.structuredContent.syncStatus ?? state.payload.syncStatus,
          quota: res.structuredContent.quota !== undefined ? res.structuredContent.quota : state.payload.quota,
          settings: res.structuredContent.settings ?? state.payload.settings,
          errors: res.structuredContent.errors ?? state.payload.errors,
          fetchedAt: res.structuredContent.fetchedAt || Date.now()
        };
      } else {
        state.payload = res.structuredContent;
        if (state.payload.overviewDataset) {
          state.payload.overview = aggregateFromCompactDataset(state.payload.overviewDataset, localFilterOptions());
        }
      }
      state.clientError = null;
    }
  } catch (err) {
    state.clientError = err?.message || String(err);
  } finally {
    state.inFlight = false;
    state.loading = false;
    render();
    if (state.payload?.syncStatus?.pending > 0) {
      setTimeout(() => {
        if (!state.inFlight && state.payload?.syncStatus?.pending > 0) {
          refreshSnapshot(false);
        }
      }, 450);
    }
  }
}

async function saveSettingsPatch(patch) {
  try {
    const res = await app.callServerTool({
      name: 'save_context_settings',
      arguments: patch
    });
    if (res?.structuredContent?.settings && state.payload) {
      state.payload.settings = res.structuredContent.settings;
    }
    state.clientError = null;
  } catch (err) {
    state.clientError = err?.message || String(err);
  }
  render();
}

function bindEvents() {
  el('btn-settings').addEventListener('click', () => {
    state.showSettings = !state.showSettings;
    el('settings-bar').hidden = !state.showSettings;
    el('btn-settings').classList.toggle('active', state.showSettings);
  });

  el('btn-refresh').addEventListener('click', () => refreshSnapshot(true));
  el('btn-sessions-refresh')?.addEventListener('click', () => refreshSnapshot(true));
  el('btn-clear-date').addEventListener('click', () => {
    state.dateFilter = null;
    state.customStartDate = null;
    state.customEndDate = null;
    applyLocalDateView();
  });

  const onCustomDateChange = () => {
    const isoRe = /^\d{4}-\d{2}-\d{2}$/;
    let s = String(el('date-start')?.value || '').trim();
    let e = String(el('date-end')?.value || '').trim();
    if (!isoRe.test(s)) s = '';
    if (!isoRe.test(e)) e = '';
    if (s && e && s === e) {
      state.dateFilter = s;
      state.customStartDate = null;
      state.customEndDate = null;
    } else if (s || e) {
      if (s && e && s > e) {
        const tmp = s;
        s = e;
        e = tmp;
      }
      state.dateFilter = null;
      state.customStartDate = s || null;
      state.customEndDate = e || null;
    } else {
      state.dateFilter = null;
      state.customStartDate = null;
      state.customEndDate = null;
    }
    applyLocalDateView();
  };
  el('date-start')?.addEventListener('change', onCustomDateChange);
  el('date-end')?.addEventListener('change', onCustomDateChange);

  el('daily-chart-wrap')?.addEventListener('click', e => {
    const grp = e.target?.closest?.('.chart-day-grp[data-date]');
    const dk = grp?.getAttribute('data-date');
    if (!dk) return;
    state.dateFilter = state.dateFilter === dk ? null : dk;
    state.customStartDate = null;
    state.customEndDate = null;
    applyLocalDateView();
  });

  el('heatmap-wrap')?.addEventListener('click', e => {
    const btn = e.target?.closest?.('.hm-cell[data-date]');
    const dk = btn?.getAttribute('data-date');
    if (!dk) return;
    state.dateFilter = state.dateFilter === dk ? null : dk;
    state.customStartDate = null;
    state.customEndDate = null;
    applyLocalDateView();
  });

  document.querySelectorAll('.seg-tab[data-range]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.range = btn.getAttribute('data-range') || '30d';
      state.dateFilter = null;
      state.customStartDate = null;
      state.customEndDate = null;
      applyLocalDateView();
    });
  });

  document.querySelectorAll('.seg-tab[data-sort]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.sortBy = btn.getAttribute('data-sort') || 'recent';
      renderSessionsBrowser(state.payload?.overview, state.payload?.settings);
      document.querySelectorAll('.seg-tab[data-sort]').forEach(b => b.classList.toggle('active', b === btn));
    });
  });

  document.querySelectorAll('.seg-tab[data-source]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.sourceFilter = btn.getAttribute('data-source') || 'all';
      renderSessionsBrowser(state.payload?.overview, state.payload?.settings);
      document.querySelectorAll('.seg-tab[data-source]').forEach(b => b.classList.toggle('active', b === btn));
    });
  });

  el('sessions-remote-pill')?.addEventListener('click', () => {
    state.sourceFilter = state.sourceFilter === 'remote' ? 'all' : 'remote';
    renderSessionsBrowser(state.payload?.overview, state.payload?.settings);
    document.querySelectorAll('.seg-tab[data-source]').forEach(b => b.classList.toggle('active', b.getAttribute('data-source') === state.sourceFilter));
  });

  el('btn-save-remotes')?.addEventListener('click', async () => {
    const raw = String(el('remote-hosts-input')?.value || '');
    const hosts = raw.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
    await saveSettingsPatch({ remoteSshHosts: hosts });
    refreshSnapshot(true);
  });

  el('hm-mode-sessions').addEventListener('click', () => {
    state.heatmapMode = 'sessions';
    renderHeatmap(state.payload?.overview?.activityHeatmap);
  });
  el('hm-mode-tokens').addEventListener('click', () => {
    state.heatmapMode = 'tokens';
    renderHeatmap(state.payload?.overview?.activityHeatmap);
  });

  el('session-search').addEventListener('input', e => {
    state.searchQuery = String(e.target.value || '');
    if (state._searchTimer) clearTimeout(state._searchTimer);
    state._searchTimer = setTimeout(() => {
      state._searchTimer = null;
      renderSessionsBrowser(state.payload?.overview, state.payload?.settings);
    }, 75);
  });

  el('archive-filter').addEventListener('change', e => {
    state.archiveFilter = String(e.target.value || 'all');
    renderSessionsBrowser(state.payload?.overview, state.payload?.settings);
  });

  el('btn-back-projects')?.addEventListener('click', () => {
    state.projectFilter = 'all';
    renderSessionsBrowser(state.payload?.overview, state.payload?.settings);
  });

  el('btn-save-budget').addEventListener('click', () => {
    const raw = Number(el('budget-input').value);
    if (Number.isFinite(raw) && raw >= 1000) {
      saveSettingsPatch({ customBudget: Math.round(raw) });
    }
  });
  el('btn-reset-budget').addEventListener('click', () => {
    el('budget-input').value = '';
    saveSettingsPatch({ customBudget: null });
  });
  el('btn-save-currency').addEventListener('click', () => {
    const currency = el('currency-select').value === 'USD' ? 'USD' : 'CNY';
    const rate = Number(el('rate-input').value);
    saveSettingsPatch({
      currency,
      ...(Number.isFinite(rate) && rate >= 0.1 && rate <= 100 ? { usdToCny: rate } : {})
    });
  });
  el('opt-auto-refresh').addEventListener('change', e => {
    saveSettingsPatch({ autoRefresh: Boolean(e.target.checked) });
  });

  el('btn-close-detail').addEventListener('click', () => {
    el('detail-modal').hidden = true;
  });
  el('detail-modal').addEventListener('click', e => {
    if (e.target === el('detail-modal')) el('detail-modal').hidden = true;
  });
}

// Register handlers BEFORE connect()
app.ontoolinput = params => {
  const args = params?.arguments || {};
  if (['today', '7d', '30d', 'all'].includes(args.range)) {
    state.range = args.range;
  }
  state.loading = true;
  render();
};

app.ontoolresult = result => {
  if (result?.structuredContent?.overview) {
    state.payload = result.structuredContent;
    if (state.payload.overview?.dateRange?.range) {
      state.range = state.payload.overview.dateRange.range;
    }
    if (state.payload.overview?.dateRange?.dateFilter !== undefined) {
      state.dateFilter = state.payload.overview.dateRange.dateFilter || null;
    }
    if (state.payload.overviewDataset) {
      state.payload.overview = aggregateFromCompactDataset(state.payload.overviewDataset, localFilterOptions());
    }
    state.clientError = null;
  }
  state.loading = false;
  render();
  if (state.payload?.syncStatus?.pending > 0 && !state.inFlight) {
    setTimeout(() => {
      if (!state.inFlight && state.payload?.syncStatus?.pending > 0) {
        refreshSnapshot(false);
      }
    }, 450);
  }
};

app.ontoolcancelled = () => {
  state.loading = false;
  render();
};

app.onhostcontextchanged = ctx => {
  applyThemeContext(ctx);
};

async function boot() {
  bindEvents();
  try {
    await app.connect();
    applyThemeContext(app.getHostContext());
  } catch (err) {
    state.clientError = `MCP App 连接失败: ${err?.message || err}`;
    render();
    return;
  }

  setTimeout(() => {
    if (!state.payload && !state.inFlight) {
      refreshSnapshot(false);
    }
  }, 250);

  setInterval(() => {
    const auto = state.payload?.settings?.autoRefresh !== false;
    if (!document.hidden && auto && !state.inFlight) {
      refreshSnapshot(false);
    }
  }, 10000);
}

boot();
