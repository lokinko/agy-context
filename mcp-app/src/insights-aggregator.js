'use strict';

const path = require('path');
const core = require('../../meter-core');
const { resolveLatestAndCalls } = require('../../meter-collector');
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

const STEP_TYPE_TOOL_MAP = {
  CORTEX_STEP_TYPE_RUN_COMMAND: 'run_command',
  CORTEX_STEP_TYPE_VIEW_FILE: 'read_file',
  CORTEX_STEP_TYPE_CODE_ACTION: 'edit_file',
  CORTEX_STEP_TYPE_SEARCH_WEB: 'search_web',
  CORTEX_STEP_TYPE_LIST_DIR: 'list_dir',
  CORTEX_STEP_TYPE_GREP_SEARCH: 'grep_search',
  CORTEX_STEP_TYPE_FIND_BY_NAME: 'find_by_name',
  CORTEX_STEP_TYPE_MCP_TOOL: 'mcp_tool'
};

const SHELL_SKIP_WORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'do', 'done', 'while', 'until',
  'case', 'esac', 'in', 'function', 'cd', 'export', 'unset', 'local', 'readonly',
  'true', 'false', ':', '.', 'source'
]);

const SHELL_WRAPPERS = new Set(['sudo', 'env', 'time', 'nohup', 'command', 'nice', 'ionice']);

function shiftDateKey(dateKey, deltaDays) {
  const m = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays || 0));
  return core.formatLocalDateKey(d);
}

function normalizeFsPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.startsWith('file://')) {
    try {
      s = decodeURIComponent(new URL(s).pathname);
    } catch {
      s = s.slice(7);
    }
  }
  return s.replace(/\\/g, '/');
}

function extractPathFromStep(step) {
  if (!step || typeof step !== 'object') return '';
  const direct = step.viewFile?.absolutePathUri || step.viewFile?.path || step.codeAction?.filePath || '';
  if (direct) return normalizeFsPath(direct);
  const rawArgs = step.metadata?.toolCall?.argumentsJson;
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      const p = parsed?.Path || parsed?.path || parsed?.AbsolutePath || parsed?.TargetFile || parsed?.file_path || '';
      if (p) return normalizeFsPath(String(p));
    } catch {}
  }
  return '';
}

function extractSkillLoadsFromSteps(steps = []) {
  const counts = {};
  let totalLoads = 0;
  let textTokensEstimate = 0;
  for (const s of Array.isArray(steps) ? steps : []) {
    const p = extractPathFromStep(s);
    if (!p) continue;
    const m = p.match(/(?:^|\/)skills\/([^\/]+)\/SKILL\.md$/i);
    if (!m) continue;
    const skillName = String(m[1] || '').trim();
    if (!skillName) continue;
    counts[skillName] = (counts[skillName] || 0) + 1;
    totalLoads++;
    const content = s.viewFile?.content || s.viewFile?.text || '';
    if (content) {
      const measured = core.measure(content);
      textTokensEstimate += Math.round((measured.low + measured.high) / 2);
    } else {
      textTokensEstimate += 650;
    }
  }
  return { counts, totalLoads, textTokensEstimate };
}

function extractToolCallsFromSteps(steps = []) {
  const counts = {};
  let totalCalls = 0;
  let totalExecSec = 0;
  const intervals = [];

  for (const s of Array.isArray(steps) ? steps : []) {
    if (!s || typeof s !== 'object') continue;
    const m = s.metadata || {};
    const explicitTool = m.toolCall?.name ? String(m.toolCall.name).trim() : '';
    const mappedTool = STEP_TYPE_TOOL_MAP[s.type] || '';
    const isToolStep = Boolean(explicitTool || mappedTool || (!s.userInput && !s.plannerResponse && !s.checkpoint && !s.systemMessage && !s.errorMessage && (m.startedAt || m.toolSource)));
    if (!isToolStep) continue;

    const toolName = explicitTool || mappedTool || (s.type ? String(s.type).replace(/^CORTEX_STEP_TYPE_/, '').toLowerCase() : 'tool');
    if (!toolName) continue;

    counts[toolName] = (counts[toolName] || 0) + 1;
    totalCalls++;

    const stMs = core.parseTimestampMs(m.startedAt) ?? core.parseTimestampMs(m.createdAt);
    const endMs = core.parseTimestampMs(m.completedAt);
    if (stMs !== null && endMs !== null && endMs > stMs) {
      const dur = Math.min(3600, (endMs - stMs) / 1000);
      totalExecSec += dur;
      intervals.push([stMs, stMs + dur * 1000]);
    }
  }

  return {
    counts,
    totalCalls,
    totalExecSec: Number(totalExecSec.toFixed(2)),
    mergedExecSec: Number(core.mergeTimeIntervals(intervals).toFixed(2))
  };
}

function extractCommandsFromSteps(steps = []) {
  const counts = {};
  let totalCommands = 0;

  for (const s of Array.isArray(steps) ? steps : []) {
    const raw = s?.runCommand?.commandLine || s?.runCommand?.command || '';
    if (!raw || typeof raw !== 'string') continue;

    const segments = raw.split(/\r?\n|&&|\|\||;|\|/);
    for (let seg of segments) {
      seg = seg.trim().replace(/^[\(\{\!\s]+/, '');
      if (!seg || seg.startsWith('#')) continue;

      const tokens = seg.split(/\s+/);
      let idx = 0;
      while (idx < tokens.length) {
        const tok = tokens[idx];
        if (!tok) { idx++; continue; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx++; continue; }
        const clean = tok.replace(/^["'`]+|["'`,;\)\}]+$/g, '');
        const base = clean.split('/').pop();
        if (!base) { idx++; continue; }
        if (SHELL_WRAPPERS.has(base)) { idx++; continue; }
        if (SHELL_SKIP_WORDS.has(base) || /^[\[\]\(\)\{\}<>0-9]+$/.test(base)) {
          break;
        }
        if (/^[A-Za-z0-9._+-]+$/.test(base)) {
          counts[base] = (counts[base] || 0) + 1;
          totalCommands++;
        }
        break;
      }
    }
  }

  return { counts, totalCommands };
}

function detectProjectName(summary, steps = []) {
  const workspaces = Array.isArray(summary?.workspaces) ? summary.workspaces : [];
  for (const ws of workspaces) {
    const uri = ws?.workspaceFolderAbsoluteUri || ws?.rootUri || ws?.path || '';
    const norm = normalizeFsPath(uri);
    const base = norm ? path.posix.basename(norm) : '';
    if (base && base !== '/' && base !== '.') return base;
  }

  const pid = String(summary?.trajectoryMetadata?.projectId || '').trim();
  if (pid && pid !== 'outside-of-project' && !/^[a-f\d-]{36}$/i.test(pid)) {
    return pid;
  }

  const dirCounts = {};
  const homeNorm = normalizeFsPath(process.env.HOME || '');
  for (const s of Array.isArray(steps) ? steps : []) {
    const p = extractPathFromStep(s);
    if (!p || p.includes('/.gemini/') || p.startsWith('/tmp/') || p.startsWith('/var/')) continue;
    let rel = p;
    if (homeNorm && p.startsWith(homeNorm + '/')) {
      rel = p.slice(homeNorm.length + 1);
    } else {
      rel = p.replace(/^\/+/, '');
    }
    const segs = rel.split('/').filter(Boolean);
    const cand = segs[0];
    if (cand && !cand.startsWith('.') && cand !== 'Applications' && cand !== 'Library' && cand !== 'Users') {
      dirCounts[cand] = (dirCounts[cand] || 0) + 1;
    }
  }

  let bestName = null;
  let bestCount = 0;
  for (const [name, cnt] of Object.entries(dirCounts)) {
    if (cnt > bestCount) {
      bestName = name;
      bestCount = cnt;
    }
  }
  return bestName || '默认项目';
}

function getStepLastMessagePreview(steps = []) {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (!s || typeof s !== 'object') continue;
    if (s.userInput) {
      const txt = s.userInput.userResponse || (s.userInput.items || []).map(x => x?.text || '').join(' ');
      const cleaned = core.sanitizePreviewText(txt, 72);
      if (cleaned) return cleaned;
    } else if (s.plannerResponse) {
      const txt = s.plannerResponse.modifiedResponse || s.plannerResponse.response || '';
      const cleaned = core.sanitizePreviewText(txt, 72);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function midTokNum(range) {
  if (!range) return 0;
  return Math.max(0, Math.round(((Number(range.low) || 0) + (Number(range.high) || 0)) / 2));
}

function computeConversationInsights(summary, steps = [], gmRows = [], options = {}) {
  const id = String(options.id || summary?.trajectoryId || '');
  const list = Array.isArray(steps) ? steps : [];
  const rows = Array.isArray(gmRows) ? gmRows : [];
  const fallbackDate = summary?.lastModifiedTime || summary?.createdTime || summary?.trajectoryMetadata?.createdAt || new Date().toISOString();

  const session = core.analyzeSteps(list);
  const resolved = resolveLatestAndCalls(rows, id, session, { steps: list, fallbackDate });
  const latest = resolved.latest;

  const systemSourceModel = resolved.referenceChatModel || resolved.latestModel;
  const systemRange = systemSourceModel
    ? core.measure((systemSourceModel.promptSections || []).map(p => p.content || '').join('\n') || systemSourceModel.systemPrompt || '')
    : core.empty();
  const defRange = systemSourceModel ? core.measure(JSON.stringify(systemSourceModel.tools || [])) : core.empty();

  const skillStats = extractSkillLoadsFromSteps(list);
  const toolStats = extractToolCallsFromSteps(list);
  const commandStats = extractCommandsFromSteps(list);

  // Measure injected systemMessage steps
  let injectedTextTokens = midTokNum(session.groups.summaries);
  for (const s of list) {
    if (s?.systemMessage) {
      const txt = typeof s.systemMessage === 'string'
        ? s.systemMessage
        : JSON.stringify(s.systemMessage);
      injectedTextTokens += midTokNum(core.measure(txt));
    }
  }

  const rawToolsTokens = midTokNum(session.groups.tools);
  const skillTokens = Math.min(skillStats.textTokensEstimate, rawToolsTokens > 0 ? Math.max(rawToolsTokens, skillStats.textTokensEstimate) : skillStats.textTokensEstimate);
  const remainingToolTokens = Math.max(0, rawToolsTokens - skillTokens);

  const tokenWeights = {
    system: midTokNum(systemRange),
    definitions: midTokNum(defRange),
    user: midTokNum(session.groups.user),
    injected: injectedTextTokens,
    skill: skillTokens,
    tools: remainingToolTokens,
    thinking: midTokNum(session.groups.thinking),
    assistant: midTokNum(session.groups.assistant)
  };

  // Timing breakdown across gmRows and steps
  let waitSec = 0;
  let thinkingSec = 0;
  let thinkingBlocks = 0;
  let responseSec = 0;
  let responseBlocks = 0;
  let toolArgsSec = 0;
  let toolArgBlocks = 0;
  let totalOutputTokens = 0;
  let totalStreamingSec = 0;

  for (const s of list) {
    if (s?.plannerResponse) {
      if (s.plannerResponse.thinking) thinkingBlocks++;
      if (s.plannerResponse.modifiedResponse || s.plannerResponse.response) responseBlocks++;
      if (Array.isArray(s.plannerResponse.toolCalls) && s.plannerResponse.toolCalls.length > 0) {
        toolArgBlocks += s.plannerResponse.toolCalls.length;
      }
    }
  }

  for (const g of rows) {
    const cm = g?.chatModel || {};
    const ttft = core.parseDurationSec(cm.timeToFirstToken);
    const sSec = core.parseDurationSec(cm.streamingDuration);
    if (ttft !== null) waitSec += ttft;

    const u = cm.usage || (Array.isArray(cm.retryInfos) && cm.retryInfos.length ? cm.retryInfos[cm.retryInfos.length - 1]?.usage : null) || {};
    const outTok = Number(u.outputTokens || 0) || 0;
    const thinkTok = Number(u.thinkingOutputTokens || 0) || 0;
    const respTok = Number(u.responseOutputTokens ?? Math.max(0, outTok - thinkTok)) || 0;
    totalOutputTokens += outTok;

    if (sSec !== null && sSec > 0) {
      totalStreamingSec += sSec;
      const indices = Array.isArray(g.stepIndices) ? g.stepIndices : (g.stepIndex != null ? [g.stepIndex] : []);
      let gmToolCalls = 0;
      for (const idx of indices) {
        const st = list[idx];
        if (Array.isArray(st?.plannerResponse?.toolCalls)) {
          gmToolCalls += st.plannerResponse.toolCalls.length;
        }
      }
      const toolArgWeight = gmToolCalls > 0 ? Math.max(40, gmToolCalls * 120) : 0;
      const denom = thinkTok + respTok + toolArgWeight;
      if (denom > 0) {
        thinkingSec += sSec * (thinkTok / denom);
        responseSec += sSec * (respTok / denom);
        toolArgsSec += sSec * (toolArgWeight / denom);
      } else if (gmToolCalls > 0) {
        toolArgsSec += sSec;
      } else {
        responseSec += sSec;
      }
    }
  }

  // Active wall intervals (bounded per step to <= 1800s to ignore sleep gaps)
  const activeIntervals = [];
  for (const s of list) {
    const m = s?.metadata || {};
    const st = core.parseTimestampMs(m.startedAt) ?? core.parseTimestampMs(m.createdAt);
    const ed = core.parseTimestampMs(m.completedAt) ?? core.parseTimestampMs(m.finishedGeneratingAt);
    if (st !== null && ed !== null && ed > st) {
      const boundedEnd = Math.min(ed, st + 1800 * 1000);
      activeIntervals.push([st, boundedEnd]);
    }
  }
  const mergedWall = core.mergeTimeIntervals(activeIntervals);
  const measuredSum = waitSec + thinkingSec + responseSec + toolArgsSec + toolStats.totalExecSec;
  const activeDurationSec = Math.max(measuredSum, mergedWall);
  const otherSec = Math.max(0, activeDurationSec - measuredSum);

  // Per-call cost & day breakdown
  const stepExternalCalls = core.extractExternalApiCallsFromSteps(list, { fallbackDate });
  const allCalls = stepExternalCalls.length ? [...resolved.calls, ...stepExternalCalls] : resolved.calls;
  const enrichedCalls = [];
  const byDay = {};
  let totalCostUsd = 0;
  let pricedCalls = 0;

  for (const c of allCalls) {
    const costInfo = estimateCallCostUsd(c);
    const enriched = {
      ...c,
      priced: costInfo.priced,
      costUsd: costInfo.costUsd
    };
    enrichedCalls.push(enriched);
    if (costInfo.priced && costInfo.costUsd !== null) {
      totalCostUsd += costInfo.costUsd;
      pricedCalls++;
    }

    const dk = c.dateKey || core.formatLocalDateKey(fallbackDate) || core.formatLocalDateKey(Date.now());
    if (!byDay[dk]) {
      byDay[dk] = {
        totalTokens: 0,
        totalInput: 0,
        uncachedInput: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalOutput: 0,
        callCount: 0,
        costUsd: 0,
        pricedCalls: 0,
        calls: []
      };
    }
    const dayBucket = byDay[dk];
    dayBucket.totalTokens += Number(c.totalTokens || 0);
    dayBucket.totalInput += Number(c.totalInput || 0);
    dayBucket.uncachedInput += Number(c.uncachedInput || 0);
    dayBucket.cacheRead += Number(c.cacheReadTokens || 0);
    dayBucket.cacheWrite += Number(c.cacheWriteTokens || 0);
    dayBucket.totalOutput += Number(c.outputTokens || 0);
    dayBucket.callCount += 1;
    if (costInfo.priced && costInfo.costUsd !== null) {
      dayBucket.costUsd += costInfo.costUsd;
      dayBucket.pricedCalls += 1;
    }
    dayBucket.calls.push({
      callId: c.callId,
      model: c.model,
      isExternal: Boolean(c.isExternal),
      source: c.source || null,
      inputTokens: c.inputTokens,
      cacheWriteTokens: c.cacheWriteTokens,
      cacheReadTokens: c.cacheReadTokens,
      totalInput: c.totalInput,
      uncachedInput: c.uncachedInput,
      outputTokens: c.outputTokens,
      totalTokens: c.totalTokens,
      hasInputCacheFields: c.hasInputCacheFields,
      dateKey: dk,
      costUsd: costInfo.costUsd,
      priced: costInfo.priced
    });
  }

  const sessionTotals = core.summarizeSessionTotals(enrichedCalls);
  const sessionCache = core.summarizeCacheReadStats(resolved.calls);
  const title = String(summary?.annotations?.title || summary?.summary || session.firstUserTitle || id.slice(0, 8)).trim();
  const createdTime = String(summary?.createdTime || summary?.trajectoryMetadata?.createdAt || fallbackDate);
  const lastModifiedTime = String(summary?.lastModifiedTime || createdTime);
  const dateKey = core.formatLocalDateKey(lastModifiedTime) || core.formatLocalDateKey(createdTime);

  return {
    id,
    title,
    projectName: detectProjectName(summary, list),
    archived: Boolean(summary?.annotations?.archived),
    status: summary?.status || null,
    createdTime,
    lastModifiedTime,
    dateKey,
    turns: session.userMessages,
    steps: Number(summary?.stepCount ?? list.length),
    lastMessage: getStepLastMessagePreview(list),
    latestContext: latest ? {
      used: latest.used ?? null,
      budget: latest.budget ?? null,
      percent: latest.percent != null ? Number(latest.percent.toFixed(1)) : null,
      model: latest.model || '',
      status: latest.status || 'pending',
      error: latest.error || '',
      errorClassification: latest.errorClassification || { kind: 'none', serviceLimit: null },
      cacheHitRate: latest.cacheHitRate ?? null,
      speed: latest.speed || null
    } : null,
    totals: {
      totalTokens: sessionTotals.totalTokens,
      totalInput: sessionTotals.totalInput,
      uncachedInput: sessionTotals.uncachedInput,
      cacheRead: sessionTotals.cacheRead,
      cacheWrite: sessionTotals.cacheWrite,
      totalOutput: sessionTotals.totalOutput,
      thinkingTokens: sessionTotals.thinkingTokens,
      callCount: sessionTotals.callCount,
      cacheReadPct: sessionCache.cacheReadPct,
      costUsd: pricedCalls > 0 ? Number(totalCostUsd.toFixed(6)) : null,
      priced: pricedCalls > 0
    },
    tokenWeights,
    timing: {
      waitSec: Number(waitSec.toFixed(2)),
      modelCalls: rows.length,
      thinkingSec: Number(thinkingSec.toFixed(2)),
      thinkingBlocks,
      responseSec: Number(responseSec.toFixed(2)),
      responseBlocks,
      toolArgsSec: Number(toolArgsSec.toFixed(2)),
      toolArgBlocks,
      toolExecSec: toolStats.totalExecSec,
      toolExecCount: toolStats.totalCalls,
      otherSec: Number(otherSec.toFixed(2)),
      activeDurationSec: Number(activeDurationSec.toFixed(2)),
      outputTokens: totalOutputTokens,
      streamingSec: Number(totalStreamingSec.toFixed(2))
    },
    skills: skillStats,
    tools: toolStats,
    commands: commandStats,
    byDay
  };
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

function aggregateInsightsOverview(convRecords = [], options = {}) {
  const list = Array.isArray(convRecords) ? convRecords : [];
  const range = ['today', '7d', '30d', 'all'].includes(options.range) ? options.range : '30d';
  const dateFilter = typeof options.dateFilter === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(options.dateFilter)
    ? options.dateFilter
    : null;
  const todayKey = options.todayKey || core.formatLocalDateKey(Date.now());
  const bounds = getDateWindowBounds(range, todayKey);

  // Build full 84-day (12-week) activity heatmap across all conversations
  const heatmapMap = new Map();
  const heatmapStart = shiftDateKey(todayKey, -83);
  for (let i = 0; i < 84; i++) {
    const dk = shiftDateKey(heatmapStart, i);
    heatmapMap.set(dk, { date: dk, sessions: 0, totalTokens: 0 });
  }

  let earliestDate = null;
  for (const conv of list) {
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
  }

  const externalCalls = Array.isArray(options.externalCalls) ? options.externalCalls : [];
  const seenExternalIds = new Set();

  // Filter conversations & aggregate metrics within range / dateFilter
  const scopedConversations = [];
  const dailyMap = new Map();
  const scopedCalls = [];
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

  for (const conv of list) {
    const dayKeys = Object.keys(conv.byDay || {}).filter(dk => isDateInWindow(dk, bounds, dateFilter));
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
        if (!dailyMap.has(dk)) {
          dailyMap.set(dk, { date: dk, totalTokens: 0, costUsd: 0, pricedCalls: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, callCount: 0 });
        }
        const dm = dailyMap.get(dk);
        dm.totalTokens += b.totalTokens;
        dm.costUsd += b.costUsd;
        dm.pricedCalls += b.pricedCalls;
        dm.inputTokens += b.totalInput;
        dm.cacheReadTokens += b.cacheRead;
        dm.outputTokens += b.totalOutput;
        dm.callCount += b.callCount;

        for (const c of b.calls || []) {
          scopedCalls.push(c);
          if (c.isExternal && c.callId) seenExternalIds.add(c.callId);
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
    if (conv.archived) archivedSessions++;
    if (convIn > 0) {
      cacheSessions++;
      cacheTotalIn += convIn;
      cacheTotalRead += convRead;
    }

    // Scale conversation's 8-category weights to its scoped tokens (or raw midpoint if 0)
    const rawWeightTotal = Object.values(conv.tokenWeights || {}).reduce((a, b) => a + (Number(b) || 0), 0);
    const scaleTarget = convTokens > 0 ? convTokens : rawWeightTotal;
    if (rawWeightTotal > 0 && scaleTarget > 0) {
      const factor = scaleTarget / rawWeightTotal;
      for (const k of Object.keys(weightSums)) {
        weightSums[k] += (Number(conv.tokenWeights?.[k]) || 0) * factor;
      }
    }

    const tm = conv.timing || {};
    for (const k of Object.keys(timingSums)) {
      timingSums[k] += Number(tm[k] || 0);
    }

    for (const [k, v] of Object.entries(conv.skills?.counts || {})) {
      skillCounts[k] = (skillCounts[k] || 0) + v;
      totalSkillLoads += v;
    }
    for (const [k, v] of Object.entries(conv.tools?.counts || {})) {
      toolCounts[k] = (toolCounts[k] || 0) + v;
      totalToolCalls += v;
    }
    for (const [k, v] of Object.entries(conv.commands?.counts || {})) {
      commandCounts[k] = (commandCounts[k] || 0) + v;
      totalCommands += v;
    }

    const pName = conv.projectName || '默认项目';
    projectCounts[pName] = (projectCounts[pName] || 0) + 1;

    scopedConversations.push({
      id: conv.id,
      title: conv.title,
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
      lastMessage: conv.lastMessage
    });
  }

  // Merge external JSONL calls not already attached to a conversation step
  for (const ext of externalCalls) {
    if (!ext || (ext.callId && seenExternalIds.has(ext.callId))) continue;
    const dk = ext.dateKey || todayKey;
    if (!isDateInWindow(dk, bounds, dateFilter)) continue;
    const costInfo = estimateCallCostUsd(ext);
    const enriched = { ...ext, costUsd: costInfo.costUsd, priced: costInfo.priced };
    scopedCalls.push(enriched);
    totalTokens += Number(ext.totalTokens || 0);
    if (costInfo.priced && costInfo.costUsd !== null) totalCostUsd += costInfo.costUsd;
    if (!dailyMap.has(dk)) {
      dailyMap.set(dk, { date: dk, totalTokens: 0, costUsd: 0, pricedCalls: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, callCount: 0 });
    }
    const dm = dailyMap.get(dk);
    dm.totalTokens += Number(ext.totalTokens || 0);
    dm.inputTokens += Number(ext.totalInput || 0);
    dm.cacheReadTokens += Number(ext.cacheReadTokens || 0);
    dm.outputTokens += Number(ext.outputTokens || 0);
    dm.callCount += 1;
    if (costInfo.priced && costInfo.costUsd !== null) {
      dm.costUsd += costInfo.costUsd;
      dm.pricedCalls += 1;
    }
  }

  // Build dailySeries (always 7 days ending at endDate, or 14 days? Screenshot shows 7 days)
  const chartEnd = dateFilter || todayKey;
  const chartDaysCount = range === 'today' ? 1 : 7;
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

  // Per-model usage (preserving model breakdown + cost)
  const rawModelList = core.summarizeModelUsage(scopedCalls);
  const costByModel = new Map();
  for (const c of scopedCalls) {
    const mName = String(c.model || 'Unknown').trim() || 'Unknown';
    if (!costByModel.has(mName)) costByModel.set(mName, { costUsd: 0, priced: false });
    const entry = costByModel.get(mName);
    if (c.priced && c.costUsd !== null) {
      entry.costUsd += c.costUsd;
      entry.priced = true;
    }
  }
  const modelUsage = rawModelList.map(m => {
    const cInfo = costByModel.get(m.model);
    return {
      ...m,
      costUsd: cInfo?.priced ? Number(cInfo.costUsd.toFixed(6)) : null,
      priced: Boolean(cInfo?.priced)
    };
  });

  // 8-category token breakdown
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

  // Heatmap levels
  const heatmapCells = Array.from(heatmapMap.values());
  const maxSessions = heatmapCells.reduce((m, c) => Math.max(m, c.sessions), 0);
  const maxTokens = heatmapCells.reduce((m, c) => Math.max(m, c.totalTokens), 0);
  const activityHeatmap = heatmapCells.map(c => ({
    ...c,
    dayOfWeek: new Date(c.date + 'T00:00:00').getDay(),
    levelSessions: computeHeatLevel(c.sessions, maxSessions),
    levelTokens: computeHeatLevel(c.totalTokens, maxTokens)
  }));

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
      archivedSessions,
      totalTokens,
      totalTurns,
      totalCostUsd: pricedSessions > 0 ? Number(totalCostUsd.toFixed(6)) : null,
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
    activityHeatmap,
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
  extractSkillLoadsFromSteps,
  extractToolCallsFromSteps,
  extractCommandsFromSteps,
  detectProjectName,
  computeConversationInsights,
  aggregateInsightsOverview
};
