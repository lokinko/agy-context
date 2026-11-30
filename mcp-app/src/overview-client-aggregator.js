'use strict';

const core = require('../../meter-core');
const { estimateCallCostUsd } = require('./pricing');

const TOKEN_CATEGORIES = [
  { key: 'system', label: '系统提示词', color: '#6366f1' },
  { key: 'definitions', label: '工具定义', color: '#f59e0b' },
  { key: 'user', label: '用户消息', color: '#22c55e' },
  { key: 'injected', label: '注入内容', color: '#06b6d4' },
  { key: 'skill', label: '技能注入', color: '#ec4899' },
  { key: 'tools', label: '工具调用', color: '#3b82f6' },
  { key: 'thinking', label: '模型思考', color: '#a855f7' },
  { key: 'assistant', label: '模型回复', color: '#f43f5e' }
];

const TIMING_CATEGORIES = [
  { key: 'wait', label: '模型等待', color: '#3b82f6' },
  { key: 'thinking', label: '模型思考', color: '#a855f7' },
  { key: 'response', label: '模型回复', color: '#f43f5e' },
  { key: 'toolArgs', label: '工具参数', color: '#f59e0b' },
  { key: 'toolExec', label: '工具执行', color: '#10b981' },
  { key: 'other', label: '其他开销', color: '#64748b' }
];

function shiftDateKey(dateKey, deltaDays) {
  const m = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays || 0));
  return core.formatLocalDateKey(d);
}

function getDateWindowBounds(range, todayKey) {
  if (range === 'today') {
    return { startDate: todayKey, endDate: todayKey };
  }
  if (range === '7d') {
    return { startDate: shiftDateKey(todayKey, -6), endDate: todayKey };
  }
  if (range === '30d') {
    return { startDate: shiftDateKey(todayKey, -29), endDate: todayKey };
  }
  return { startDate: null, endDate: todayKey };
}

function isDateInWindow(dateKey, bounds, dateFilter) {
  if (!dateKey) return false;
  if (dateFilter) return dateKey === dateFilter;
  if (bounds.startDate && dateKey < bounds.startDate) return false;
  if (bounds.endDate && dateKey > bounds.endDate) return false;
  return true;
}

function rankCounts(countsMap, limit = 10) {
  return Object.entries(countsMap || {})
    .filter(([, count]) => count > 0)
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

function computeHeatLevel(val, maxVal) {
  if (!val || val <= 0 || !maxVal || maxVal <= 0) return 0;
  const ratio = val / maxVal;
  if (ratio >= 0.75) return 4;
  if (ratio >= 0.45) return 3;
  if (ratio >= 0.2) return 2;
  return 1;
}

function compactDayBucket(b, seenExternalIds) {
  const modelMap = new Map();
  let thinkingTokens = 0;
  let responseTokens = 0;

  for (const c of Array.isArray(b?.calls) ? b.calls : []) {
    if (!c) continue;
    if (c.isExternal && c.callId && seenExternalIds) {
      seenExternalIds.add(c.callId);
    }
    const outTok = Math.max(0, Number(c.outputTokens || 0));
    const thinkTok = Math.max(0, Number(c.thinkingTokens || 0));
    const respTok = Math.max(0, c.responseTokens != null ? Number(c.responseTokens) : (outTok - thinkTok));
    thinkingTokens += thinkTok;
    responseTokens += respTok;

    const rawIn = Math.max(0, Number(c.inputTokens ?? c.rawInput ?? 0) || 0);
    const cw = Math.max(0, Number(c.cacheWriteTokens ?? c.cacheWrite ?? 0) || 0);
    const cr = Math.max(0, Number(c.cacheReadTokens ?? c.cacheRead ?? c.cached ?? 0) || 0);
    const callTot = rawIn + cw + cr + outTok;
    if (callTot <= 0) continue;

    const mName = String(c.model || '').trim() || '未知模型';
    const isExt = c.isExternal === true || Boolean(c.source && c.source !== 'antigravity');
    const src = c.source ? String(c.source) : null;
    const key = `${mName}|${isExt ? '1' : '0'}|${src || ''}`;
    let mEntry = modelMap.get(key);
    if (!mEntry) {
      mEntry = {
        model: mName,
        isExternal: isExt,
        ...(src ? { source: src } : {}),
        inputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        callCount: 0,
        costUsd: 0,
        priced: false
      };
      modelMap.set(key, mEntry);
    }
    mEntry.inputTokens += rawIn;
    mEntry.cacheWriteTokens += cw;
    mEntry.cacheReadTokens += cr;
    mEntry.outputTokens += outTok;
    mEntry.thinkingTokens += thinkTok;
    mEntry.callCount += 1;
    if (c.priced && c.costUsd !== null && c.costUsd !== undefined) {
      mEntry.costUsd += Number(c.costUsd || 0);
      mEntry.priced = true;
    }
  }

  return {
    totalTokens: Number(b?.totalTokens || 0),
    totalInput: Number(b?.totalInput || 0),
    cacheRead: Number(b?.cacheRead || 0),
    totalOutput: Number(b?.totalOutput || 0),
    callCount: Number(b?.callCount || 0),
    costUsd: Number(b?.costUsd || 0),
    pricedCalls: Number(b?.pricedCalls || 0),
    thinkingTokens,
    responseTokens,
    models: Array.from(modelMap.values())
  };
}

function buildCompactOverviewDataset(mergedRoots = [], options = {}) {
  const list = Array.isArray(mergedRoots) ? mergedRoots : [];
  const todayKey = options.todayKey || core.formatLocalDateKey(Date.now());

  // Precompute 84-day activity heatmap across all conversations once
  const heatmapMap = new Map();
  const heatmapStart = shiftDateKey(todayKey, -83);
  for (let i = 0; i < 84; i++) {
    const dk = shiftDateKey(heatmapStart, i);
    heatmapMap.set(dk, { date: dk, sessions: 0, totalTokens: 0 });
  }

  let earliestDate = null;
  const seenExternalIds = new Set();

  const roots = list.map(conv => {
    const convDays = Object.keys(conv.byDay || {});
    const activeDates = convDays.length ? convDays : (conv.dateKey ? [conv.dateKey] : []);
    for (const dk of activeDates) {
      if (!earliestDate || dk < earliestDate) earliestDate = dk;
      const cell = heatmapMap.get(dk);
      if (cell) {
        cell.sessions += 1;
        cell.totalTokens += Number(conv.byDay?.[dk]?.totalTokens || 0);
      }
    }
    if (conv.dateKey && (!earliestDate || conv.dateKey < earliestDate)) {
      earliestDate = conv.dateKey;
    }

    const compactByDay = {};
    for (const [dk, bucket] of Object.entries(conv.byDay || {})) {
      compactByDay[dk] = compactDayBucket(bucket, seenExternalIds);
    }

    const compactChildren = (Array.isArray(conv._mergedChildren) ? conv._mergedChildren : []).map(ch => {
      const chByDay = {};
      for (const [dk, b] of Object.entries(ch.byDay || {})) {
        chByDay[dk] = {
          totalTokens: Number(b?.totalTokens || 0),
          costUsd: Number(b?.costUsd || 0),
          pricedCalls: Number(b?.pricedCalls || 0)
        };
      }
      return {
        id: ch.id,
        title: ch.title,
        steps: ch.steps || 0,
        status: ch.status || null,
        lastModifiedTime: ch.lastModifiedTime || '',
        dateKey: ch.dateKey || '',
        latestContext: ch.latestContext || null,
        totals: ch.totals ? {
          totalTokens: ch.totals.totalTokens || 0,
          costUsd: ch.totals.costUsd ?? null,
          priced: Boolean(ch.totals.priced)
        } : null,
        byDay: chByDay
      };
    });

    return {
      id: conv.id,
      title: conv.title,
      isRemote: Boolean(conv.isRemote),
      remoteHost: String(conv.remoteHost || '').trim(),
      fromLedger: Boolean(conv.fromLedger),
      isSubagent: Boolean(conv.isSubagent),
      subagentRole: conv.subagentRole || '',
      parentConversationId: conv.parentConversationId || null,
      rootConversationId: conv.rootConversationId || null,
      projectName: conv.projectName || '默认项目',
      archived: Boolean(conv.archived),
      status: conv.status || null,
      createdTime: conv.createdTime || '',
      lastModifiedTime: conv.lastModifiedTime || '',
      dateKey: conv.dateKey || '',
      turns: conv.turns || 0,
      steps: conv.steps || 0,
      latestContext: conv.latestContext || null,
      lastMessage: conv.lastMessage || '',
      searchText: conv.searchText || '',
      totals: conv.totals ? {
        totalTokens: conv.totals.totalTokens || 0,
        totalInput: conv.totals.totalInput || 0,
        cacheRead: conv.totals.cacheRead || 0,
        costUsd: conv.totals.costUsd ?? null,
        priced: Boolean(conv.totals.priced)
      } : null,
      tokenWeights: conv.tokenWeights || {},
      timing: conv.timing || {},
      skillsCounts: conv.skills?.counts || {},
      toolsCounts: conv.tools?.counts || {},
      totalToolCalls: Number(conv.tools?.totalCalls || 0),
      commandsCounts: conv.commands?.counts || {},
      byDay: compactByDay,
      children: compactChildren
    };
  });

  const externalRaw = Array.isArray(options.externalCalls) ? options.externalCalls : [];
  const compactExternal = [];
  for (const ext of externalRaw) {
    if (!ext || (ext.callId && seenExternalIds.has(ext.callId))) continue;
    const costInfo = estimateCallCostUsd(ext);
    const dk = ext.dateKey || todayKey;
    compactExternal.push({
      dateKey: dk,
      model: String(ext.model || '').trim() || '未知模型',
      isExternal: true,
      source: ext.source ? String(ext.source) : 'external-api',
      inputTokens: Math.max(0, Number(ext.inputTokens ?? ext.rawInput ?? 0) || 0),
      cacheWriteTokens: Math.max(0, Number(ext.cacheWriteTokens ?? ext.cacheWrite ?? 0) || 0),
      cacheReadTokens: Math.max(0, Number(ext.cacheReadTokens ?? ext.cacheRead ?? ext.cached ?? 0) || 0),
      totalInput: Number(ext.totalInput || 0),
      outputTokens: Math.max(0, Number(ext.outputTokens ?? ext.output ?? 0) || 0),
      thinkingTokens: Math.max(0, Number(ext.thinkingTokens ?? ext.thinking ?? 0) || 0),
      totalTokens: Number(ext.totalTokens || 0),
      costUsd: costInfo.costUsd,
      priced: costInfo.priced
    });
  }

  const heatmapCells = Array.from(heatmapMap.values());
  const maxSessions = heatmapCells.reduce((m, c) => Math.max(m, c.sessions), 0);
  const maxTokens = heatmapCells.reduce((m, c) => Math.max(m, c.totalTokens), 0);
  const activityHeatmap = heatmapCells.map(c => ({
    ...c,
    dayOfWeek: new Date(c.date + 'T00:00:00').getDay(),
    levelSessions: computeHeatLevel(c.sessions, maxSessions),
    levelTokens: computeHeatLevel(c.totalTokens, maxTokens)
  }));

  return {
    todayKey,
    earliestDate,
    activityHeatmap,
    roots,
    externalCalls: compactExternal
  };
}

function accumulateModelEntry(modelMap, m) {
  if (!m) return 0;
  const rawIn = Math.max(0, Number(m.inputTokens || 0));
  const cw = Math.max(0, Number(m.cacheWriteTokens || 0));
  const cr = Math.max(0, Number(m.cacheReadTokens || 0));
  const out = Math.max(0, Number(m.outputTokens || 0));
  const think = Math.max(0, Number(m.thinkingTokens || 0));
  const tot = rawIn + cw + cr + out;
  if (tot <= 0) return 0;

  const modelName = String(m.model || '').trim() || '未知模型';
  let b = modelMap.get(modelName);
  if (!b) {
    b = {
      model: modelName,
      isExternal: false,
      source: null,
      totalTokens: 0,
      totalInput: 0,
      uncachedInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalOutput: 0,
      thinkingTokens: 0,
      callCount: 0,
      cacheReadPct: null,
      costUsd: 0,
      priced: false
    };
    modelMap.set(modelName, b);
  }
  if (m.isExternal === true || (m.source && m.source !== 'antigravity')) {
    b.isExternal = true;
    if (!b.source && m.source) b.source = String(m.source);
  }
  b.uncachedInput += rawIn + cw;
  b.cacheWrite += cw;
  b.cacheRead += cr;
  b.totalOutput += out;
  b.thinkingTokens += think;
  b.callCount += Number(m.callCount || 1);
  if (m.priced && m.costUsd !== null && m.costUsd !== undefined) {
    b.costUsd += Number(m.costUsd || 0);
    b.priced = true;
  }
  return tot;
}

function aggregateFromCompactDataset(dataset, options = {}) {
  const ds = dataset || {};
  const roots = Array.isArray(ds.roots) ? ds.roots : [];
  const range = ['today', '7d', '30d', 'all'].includes(options.range) ? options.range : '30d';
  const dateFilter = typeof options.dateFilter === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(options.dateFilter)
    ? options.dateFilter
    : null;
  const todayKey = options.todayKey || ds.todayKey || core.formatLocalDateKey(Date.now());
  const earliestDate = ds.earliestDate || null;
  const bounds = getDateWindowBounds(range, todayKey);

  const titleById = new Map(roots.map(c => [c.id, c.title]));
  const scopedConversations = [];
  const dailyMap = new Map();
  const modelMap = new Map();
  let modelGrandTotal = 0;

  const skillCounts = {};
  let totalSkillLoads = 0;
  const toolCounts = {};
  let totalToolCalls = 0;
  const commandCounts = {};
  let totalCommands = 0;
  const projectCounts = {};

  const weightSums = {
    system: 0, definitions: 0, user: 0, injected: 0,
    skill: 0, tools: 0, thinking: 0, assistant: 0
  };
  let scopedApiOutputSum = 0;
  let scopedApiThinkingSum = 0;
  let scopedApiResponseSum = 0;
  const timingSums = {
    waitSec: 0, modelCalls: 0,
    thinkingSec: 0, thinkingBlocks: 0,
    responseSec: 0, responseBlocks: 0,
    toolArgsSec: 0, toolArgBlocks: 0,
    toolExecSec: 0, toolExecCount: 0,
    otherSec: 0, activeDurationSec: 0,
    outputTokens: 0, streamingSec: 0
  };

  let totalTokens = 0;
  let totalTurns = 0;
  let totalCostUsd = 0;
  let pricedSessions = 0;
  let archivedSessions = 0;
  let cacheSessions = 0;
  let cacheTotalIn = 0;
  let cacheTotalRead = 0;
  let localSessions = 0;
  let remoteSessions = 0;
  let localTokens = 0;
  let remoteTokens = 0;
  let localCostUsd = 0;
  let remoteCostUsd = 0;
  const remoteHostStats = new Map();

  for (const conv of roots) {
    const byDayEntries = Object.entries(conv.byDay || {});
    const dayKeys = [];
    for (const [dk] of byDayEntries) {
      if (isDateInWindow(dk, bounds, dateFilter)) dayKeys.push(dk);
    }
    const convDateMatched = isDateInWindow(conv.dateKey, bounds, dateFilter);
    if (dayKeys.length === 0 && !convDateMatched) continue;

    let convTokens = 0;
    let convCost = 0;
    let convPriced = false;
    let convIn = 0;
    let convRead = 0;

    if (dayKeys.length > 0) {
      for (const dk of dayKeys) {
        const b = conv.byDay[dk];
        convTokens += b.totalTokens;
        convIn += b.totalInput;
        convRead += b.cacheRead;
        if (b.pricedCalls > 0) {
          convCost += b.costUsd;
          convPriced = true;
        }
        let dm = dailyMap.get(dk);
        if (!dm) {
          dm = { date: dk, totalTokens: 0, costUsd: 0, pricedCalls: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, callCount: 0 };
          dailyMap.set(dk, dm);
        }
        dm.totalTokens += b.totalTokens;
        dm.costUsd += b.costUsd;
        dm.pricedCalls += b.pricedCalls;
        dm.inputTokens += b.totalInput;
        dm.cacheReadTokens += b.cacheRead;
        dm.outputTokens += b.totalOutput;
        dm.callCount += b.callCount;

        scopedApiOutputSum += b.totalOutput;
        scopedApiThinkingSum += b.thinkingTokens;
        scopedApiResponseSum += b.responseTokens;
        for (const m of b.models || []) {
          modelGrandTotal += accumulateModelEntry(modelMap, m);
        }
      }
    } else {
      convTokens = conv.totals?.totalTokens || 0;
      convCost = conv.totals?.costUsd || 0;
      convPriced = Boolean(conv.totals?.priced);
      convIn = conv.totals?.totalInput || 0;
      convRead = conv.totals?.cacheRead || 0;
    }

    totalTokens += convTokens;
    totalTurns += Number(conv.turns || 0);
    if (convPriced) {
      totalCostUsd += convCost;
      pricedSessions++;
    }
    const isRemoteConv = Boolean(conv.isRemote);
    const remoteHostLabel = isRemoteConv ? (String(conv.remoteHost || '').trim() || 'SSH Remote') : '';
    if (isRemoteConv) {
      remoteSessions++;
      remoteTokens += convTokens;
      if (convPriced) remoteCostUsd += convCost;
      const hEntry = remoteHostStats.get(remoteHostLabel) || {
        name: remoteHostLabel,
        sessions: 0,
        totalTokens: 0,
        costUsd: 0,
        priced: false
      };
      hEntry.sessions += 1;
      hEntry.totalTokens += convTokens;
      if (convPriced) {
        hEntry.costUsd += convCost;
        hEntry.priced = true;
      }
      remoteHostStats.set(remoteHostLabel, hEntry);
    } else {
      localSessions++;
      localTokens += convTokens;
      if (convPriced) localCostUsd += convCost;
    }
    if (conv.archived) archivedSessions++;
    if (convIn > 0) {
      cacheSessions++;
      cacheTotalIn += convIn;
      cacheTotalRead += convRead;
    }

    const convInTarget = convIn > 0 ? convIn : null;
    const convOutTarget = Math.max(0, convTokens - (convInTarget ?? 0));
    const inKeys = ['system', 'definitions', 'user', 'injected', 'skill', 'tools'];
    const rawInWeight = inKeys.reduce((a, k) => a + (Number(conv.tokenWeights?.[k]) || 0), 0);
    const rawOutWeight = (Number(conv.tokenWeights?.thinking) || 0) + (Number(conv.tokenWeights?.assistant) || 0);
    const rawWeightTotal = rawInWeight + rawOutWeight;

    if (convInTarget !== null && convTokens > 0 && rawInWeight > 0) {
      const inFactor = convInTarget / rawInWeight;
      for (const k of inKeys) {
        weightSums[k] += (Number(conv.tokenWeights?.[k]) || 0) * inFactor;
      }
      if (rawOutWeight > 0 && convOutTarget > 0) {
        const outFactor = convOutTarget / rawOutWeight;
        weightSums.thinking += (Number(conv.tokenWeights?.thinking) || 0) * outFactor;
        weightSums.assistant += (Number(conv.tokenWeights?.assistant) || 0) * outFactor;
      }
    } else if (rawWeightTotal > 0) {
      const scaleTarget = convTokens > 0 ? convTokens : rawWeightTotal;
      const factor = scaleTarget / rawWeightTotal;
      for (const k of Object.keys(weightSums)) {
        weightSums[k] += (Number(conv.tokenWeights?.[k]) || 0) * factor;
      }
    }

    const tm = conv.timing || {};
    for (const k of Object.keys(timingSums)) {
      timingSums[k] += Number(tm[k] || 0);
    }

    for (const [k, v] of Object.entries(conv.skillsCounts || {})) {
      skillCounts[k] = (skillCounts[k] || 0) + v;
      totalSkillLoads += v;
    }
    for (const [k, v] of Object.entries(conv.toolsCounts || {})) {
      toolCounts[k] = (toolCounts[k] || 0) + v;
      totalToolCalls += v;
    }
    for (const [k, v] of Object.entries(conv.commandsCounts || {})) {
      commandCounts[k] = (commandCounts[k] || 0) + v;
      totalCommands += v;
    }

    const pName = conv.projectName || '默认项目';
    projectCounts[pName] = (projectCounts[pName] || 0) + 1;

    const rootTitle = conv.rootConversationId && conv.rootConversationId !== conv.id ? titleById.get(conv.rootConversationId) : '';
    const immediateParentTitle = conv.parentConversationId && conv.parentConversationId !== conv.id ? titleById.get(conv.parentConversationId) : '';
    const parentTitle = String(rootTitle || immediateParentTitle || '').trim();

    const subagents = [];
    let subagentTokens = 0;
    let subagentCostUsd = 0;
    let subagentPriced = false;
    for (const ch of Array.isArray(conv.children) ? conv.children : []) {
      const chDayKeys = Object.keys(ch.byDay || {}).filter(dk => isDateInWindow(dk, bounds, dateFilter));
      const chDateMatched = isDateInWindow(ch.dateKey, bounds, dateFilter);
      if (chDayKeys.length === 0 && !chDateMatched) continue;
      let chTokens = 0;
      let chCost = 0;
      let chPriced = false;
      if (chDayKeys.length > 0) {
        for (const dk of chDayKeys) {
          const b = ch.byDay[dk];
          chTokens += b.totalTokens;
          if (b.pricedCalls > 0) {
            chCost += b.costUsd;
            chPriced = true;
          }
        }
      } else {
        chTokens = ch.totals?.totalTokens || 0;
        chCost = ch.totals?.costUsd || 0;
        chPriced = Boolean(ch.totals?.priced);
      }
      subagentTokens += chTokens;
      if (chPriced) {
        subagentCostUsd += chCost;
        subagentPriced = true;
      }
      subagents.push({
        id: ch.id,
        title: ch.title,
        totalTokens: chTokens,
        costUsd: chPriced ? Number(chCost.toFixed(6)) : null,
        priced: chPriced,
        steps: ch.steps || 0,
        status: ch.status || null,
        lastModifiedTime: ch.lastModifiedTime || '',
        latestContext: ch.latestContext || null
      });
    }
    subagents.sort((a, b) => (b.totalTokens - a.totalTokens) || ((Date.parse(b.lastModifiedTime) || 0) - (Date.parse(a.lastModifiedTime) || 0)));

    scopedConversations.push({
      id: conv.id,
      title: conv.title,
      isRemote: isRemoteConv,
      remoteHost: remoteHostLabel,
      fromLedger: Boolean(conv.fromLedger),
      isSubagent: Boolean(conv.isSubagent),
      subagentRole: conv.subagentRole || '',
      parentConversationId: conv.parentConversationId || null,
      rootConversationId: conv.rootConversationId || null,
      parentTitle,
      subagentCount: subagents.length,
      subagentTokens,
      subagentCostUsd: subagentPriced ? Number(subagentCostUsd.toFixed(6)) : null,
      subagents,
      projectName: pName,
      archived: Boolean(conv.archived),
      status: conv.status,
      createdTime: conv.createdTime,
      lastModifiedTime: conv.lastModifiedTime,
      dateKey: conv.dateKey,
      turns: conv.turns,
      steps: conv.steps,
      totalTokens: convTokens,
      costUsd: convPriced ? Number(convCost.toFixed(6)) : null,
      priced: convPriced,
      latestContext: conv.latestContext,
      lastMessage: conv.lastMessage,
      searchText: conv.searchText || ''
    });
  }

  for (const ext of Array.isArray(ds.externalCalls) ? ds.externalCalls : []) {
    if (!ext) continue;
    const dk = ext.dateKey || todayKey;
    if (!isDateInWindow(dk, bounds, dateFilter)) continue;
    modelGrandTotal += accumulateModelEntry(modelMap, { ...ext, callCount: 1 });
    totalTokens += Number(ext.totalTokens || 0);
    if (ext.priced && ext.costUsd !== null) totalCostUsd += Number(ext.costUsd || 0);
    let dm = dailyMap.get(dk);
    if (!dm) {
      dm = { date: dk, totalTokens: 0, costUsd: 0, pricedCalls: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, callCount: 0 };
      dailyMap.set(dk, dm);
    }
    dm.totalTokens += Number(ext.totalTokens || 0);
    dm.inputTokens += Number(ext.totalInput || 0);
    dm.cacheReadTokens += Number(ext.cacheReadTokens || 0);
    dm.outputTokens += Number(ext.outputTokens || 0);
    dm.callCount += 1;
    if (ext.priced && ext.costUsd !== null) {
      dm.costUsd += Number(ext.costUsd || 0);
      dm.pricedCalls += 1;
    }
  }

  // Daily series aligned with range
  const chartEnd = dateFilter || todayKey;
  let chartDaysCount = 7;
  if (dateFilter) {
    chartDaysCount = range === 'today' ? 1 : 7;
  } else if (range === 'today') {
    chartDaysCount = 1;
  } else if (range === '7d') {
    chartDaysCount = 7;
  } else if (range === '30d') {
    chartDaysCount = 30;
  } else if (range === 'all') {
    if (earliestDate && earliestDate <= todayKey) {
      const spanDays = Math.floor((Date.parse(todayKey + 'T00:00:00Z') - Date.parse(earliestDate + 'T00:00:00Z')) / 86400000) + 1;
      chartDaysCount = Math.max(7, Math.min(60, spanDays));
    } else {
      chartDaysCount = 30;
    }
  }
  const dailySeries = [];
  for (let i = chartDaysCount - 1; i >= 0; i--) {
    const dk = shiftDateKey(chartEnd, -i);
    const hit = dailyMap.get(dk);
    dailySeries.push({
      date: dk,
      totalTokens: hit ? hit.totalTokens : 0,
      costUsd: hit && hit.pricedCalls > 0 ? Number(hit.costUsd.toFixed(6)) : 0,
      pricedCalls: hit ? hit.pricedCalls : 0,
      inputTokens: hit ? hit.inputTokens : 0,
      cacheReadTokens: hit ? hit.cacheReadTokens : 0,
      outputTokens: hit ? hit.outputTokens : 0,
      callCount: hit ? hit.callCount : 0
    });
  }

  // Finalize modelUsage
  const modelUsage = [];
  for (const b of modelMap.values()) {
    b.totalInput = b.uncachedInput + b.cacheRead;
    b.totalTokens = b.totalInput + b.totalOutput;
    b.cacheReadPct = b.totalInput > 0
      ? Number(((b.cacheRead / b.totalInput) * 100).toFixed(1))
      : null;
    b.sharePct = modelGrandTotal > 0 ? Number(((b.totalTokens / modelGrandTotal) * 100).toFixed(1)) : 0;
    b.costUsd = b.priced ? Number(b.costUsd.toFixed(6)) : null;
    modelUsage.push(b);
  }
  modelUsage.sort((a, b) => (b.totalTokens - a.totalTokens) || (b.callCount - a.callCount));

  // 8-category token breakdown
  if (scopedApiOutputSum > 0) {
    if (scopedApiThinkingSum > 0 || scopedApiResponseSum > 0) {
      weightSums.thinking = scopedApiThinkingSum;
      weightSums.assistant = scopedApiResponseSum;
    } else {
      const wThink = weightSums.thinking;
      const wAsst = weightSums.assistant;
      if (wThink + wAsst > 0) {
        const f = scopedApiOutputSum / (wThink + wAsst);
        weightSums.thinking = wThink * f;
        weightSums.assistant = wAsst * f;
      } else {
        weightSums.assistant = scopedApiOutputSum;
      }
    }
    const inKeys = ['system', 'definitions', 'user', 'injected', 'skill', 'tools'];
    const inWeightSum = inKeys.reduce((a, k) => a + (Number(weightSums[k]) || 0), 0);
    const totalInputTarget = Math.max(0, totalTokens - scopedApiOutputSum);
    if (inWeightSum > 0 && totalInputTarget > 0) {
      const inScale = totalInputTarget / inWeightSum;
      for (const k of inKeys) {
        weightSums[k] = (Number(weightSums[k]) || 0) * inScale;
      }
    }
  }

  const weightSumTotal = Object.values(weightSums).reduce((a, b) => a + b, 0);
  const tokenBreakdownTotal = totalTokens > 0 ? totalTokens : Math.round(weightSumTotal);
  const tokenBreakdownItems = TOKEN_CATEGORIES.map(cat => {
    const val = Math.round(weightSums[cat.key] || 0);
    const pct = weightSumTotal > 0 ? Number(((weightSums[cat.key] / weightSumTotal) * 100).toFixed(1)) : 0;
    return {
      key: cat.key,
      label: cat.label,
      color: cat.color,
      tokens: val,
      pct
    };
  });

  // 6-category timing breakdown
  const timingTotalSec = Number(timingSums.activeDurationSec.toFixed(2));
  const avgOutputTps = timingSums.streamingSec > 0 && timingSums.outputTokens > 0
    ? Number((timingSums.outputTokens / timingSums.streamingSec).toFixed(1))
    : null;
  const timingRawMap = {
    wait: { sec: timingSums.waitSec, countText: `${timingSums.modelCalls} 次` },
    thinking: { sec: timingSums.thinkingSec, countText: `${timingSums.thinkingBlocks} 个内容块` },
    response: { sec: timingSums.responseSec, countText: `${timingSums.responseBlocks} 个内容块` },
    toolArgs: { sec: timingSums.toolArgsSec, countText: `${timingSums.toolArgBlocks} 个内容块` },
    toolExec: { sec: timingSums.toolExecSec, countText: `${timingSums.toolExecCount} 次` },
    other: { sec: timingSums.otherSec, countText: '' }
  };
  const timingBreakdownItems = TIMING_CATEGORIES.map(cat => {
    const entry = timingRawMap[cat.key];
    const sec = Number((entry?.sec || 0).toFixed(2));
    const pct = timingTotalSec > 0 ? Number(((sec / timingTotalSec) * 100).toFixed(1)) : 0;
    return {
      key: cat.key,
      label: cat.label,
      color: cat.color,
      sec,
      pct,
      countText: entry?.countText || ''
    };
  });

  const cacheHitPct = cacheTotalIn > 0
    ? Number(((cacheTotalRead / cacheTotalIn) * 100).toFixed(2))
    : null;

  return {
    dateRange: {
      range,
      dateFilter,
      startDate: dateFilter || bounds.startDate || earliestDate || todayKey,
      endDate: dateFilter || bounds.endDate
    },
    kpis: {
      totalSessions: scopedConversations.length,
      localSessions,
      remoteSessions,
      archivedSessions,
      totalTokens,
      localTokens,
      remoteTokens,
      totalTurns,
      totalCostUsd: pricedSessions > 0 ? Number(totalCostUsd.toFixed(6)) : null,
      localCostUsd: localCostUsd > 0 ? Number(localCostUsd.toFixed(6)) : 0,
      remoteCostUsd: remoteCostUsd > 0 ? Number(remoteCostUsd.toFixed(6)) : 0,
      pricedSessions,
      totalSessionsInScope: scopedConversations.length,
      cacheHitPct,
      cacheSessionCount: cacheSessions,
      totalToolCalls,
      toolExecSec: Number(timingSums.toolExecSec.toFixed(2)),
      activeDurationSec: timingTotalSec,
      totalModelCalls: timingSums.modelCalls,
      avgOutputTps
    },
    remoteSummary: {
      sessions: remoteSessions,
      totalTokens: remoteTokens,
      costUsd: remoteSessions > 0 && remoteCostUsd > 0 ? Number(remoteCostUsd.toFixed(6)) : null,
      priced: remoteCostUsd > 0,
      hosts: Array.from(remoteHostStats.values())
        .map(h => ({ ...h, costUsd: h.priced ? Number(h.costUsd.toFixed(6)) : null }))
        .sort((a, b) => (b.totalTokens - a.totalTokens) || a.name.localeCompare(b.name))
    },
    dailySeries,
    tokenBreakdown: {
      totalTokens: tokenBreakdownTotal,
      items: tokenBreakdownItems
    },
    timingBreakdown: {
      totalSec: timingTotalSec,
      avgOutputTps,
      items: timingBreakdownItems
    },
    modelUsage,
    activityHeatmap: Array.isArray(ds.activityHeatmap) ? ds.activityHeatmap : [],
    skills: {
      uniqueCount: Object.keys(skillCounts).length,
      totalLoads: totalSkillLoads,
      items: rankCounts(skillCounts, 10)
    },
    tools: {
      uniqueCount: Object.keys(toolCounts).length,
      totalCalls: totalToolCalls,
      items: rankCounts(toolCounts, 10)
    },
    commands: {
      uniqueCount: Object.keys(commandCounts).length,
      totalCommands,
      items: rankCounts(commandCounts, 10)
    },
    projects: rankCounts(projectCounts, 20),
    conversations: scopedConversations.sort((a, b) => (Date.parse(b.lastModifiedTime) || 0) - (Date.parse(a.lastModifiedTime) || 0))
  };
}

module.exports = {
  TOKEN_CATEGORIES,
  TIMING_CATEGORIES,
  shiftDateKey,
  getDateWindowBounds,
  isDateInWindow,
  rankCounts,
  computeHeatLevel,
  buildCompactOverviewDataset,
  aggregateFromCompactDataset
};
