'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { normalizeLoopbackOrigin, discoverLiveDaemonHubs } = require('../../local-api');
const { getStateDir } = require('../../asar-engine');
const { formatTokens, formatDurationSec, formatCountdownSec, pickQuotaGroupForModel } = require('../../meter-core');
const {
  PROJECT_VERSION,
  collect,
  collectQuotaSummary,
  readExternalUsageLog,
  getSettings,
  saveSettings
} = require('../../meter-collector');
const { computeConversationInsights, aggregateInsightsOverview } = require('./insights-aggregator');
const { formatCurrency } = require('./pricing');

const UUID_RE = /^[a-f\d-]{36}$/i;
const INSIGHTS_CACHE_VERSION = 1;
const DEFAULT_INSIGHTS_UI_SETTINGS = {
  currency: 'CNY',
  usdToCny: 7.25,
  autoRefresh: true
};

function normalizeLsAddress(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let val = raw.trim();
  if (!val) return null;
  if (!/^https?:\/\//i.test(val)) {
    val = `http://${val}`;
  }
  try {
    const parsed = new URL(val);
    if (parsed.hostname === 'localhost') {
      parsed.hostname = '127.0.0.1';
    }
    return normalizeLoopbackOrigin(parsed.origin);
  } catch {
    return null;
  }
}

function resolveLsConnection(options = {}) {
  const env = options.env || process.env;
  const preferDaemon = options.preferDaemon === true;

  const tryEnv = () => {
    const addr = normalizeLsAddress(env.ANTIGRAVITY_LS_ADDRESS);
    const token = typeof env.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
    if (addr && token) {
      return { origin: addr, csrfToken: token, source: 'env' };
    }
    return null;
  };

  const tryDaemon = () => {
    const hubs = discoverLiveDaemonHubs(options);
    if (Array.isArray(hubs) && hubs.length > 0) {
      const hub = hubs[0];
      return {
        origin: hub.origin,
        csrfToken: hub.csrfToken,
        source: 'daemon-hub',
        pid: hub.pid
      };
    }
    return null;
  };

  if (preferDaemon) {
    return tryDaemon() || tryEnv();
  }
  return tryEnv() || tryDaemon();
}

function callLsMethod(conn, method, body = {}, options = {}) {
  if (!conn || !conn.origin || !conn.csrfToken) {
    return Promise.reject(new Error('Language Server 连接信息未就绪'));
  }
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 10000;
  const url = `${conn.origin}/exa.language_server_pb.LanguageServerService/${method}`;
  const payload = JSON.stringify(body || {});
  const transport = url.startsWith('https:') ? https : http;

  return new Promise((resolve, reject) => {
    const req = transport.request(
      url,
      {
        agent: false,
        rejectUnauthorized: false,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': conn.csrfToken,
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      res => {
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            return reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
          }
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`LS RPC timeout: ${method}`)));
    req.on('error', reject);
    req.end(payload);
  });
}

function resolveStateDir(options = {}) {
  return options.stateDir ? path.resolve(String(options.stateDir)) : getStateDir();
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomicSync(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, filePath);
}

function getInsightsUiSettings(options = {}) {
  const base = getSettings(options).settings;
  const uiPath = path.join(resolveStateDir(options), 'mcp-insights-settings.json');
  const raw = readJsonSafe(uiPath, DEFAULT_INSIGHTS_UI_SETTINGS);
  const currency = raw?.currency === 'USD' ? 'USD' : 'CNY';
  const rate = Number(raw?.usdToCny);
  return {
    ...base,
    currency,
    usdToCny: Number.isFinite(rate) && rate >= 0.1 && rate <= 100 ? Number(rate.toFixed(2)) : 7.25,
    autoRefresh: raw?.autoRefresh !== false
  };
}

function saveInsightsUiSettings(patch = {}, options = {}) {
  const current = getInsightsUiSettings(options);
  const nextCurrency = patch.currency === 'USD' ? 'USD' : (patch.currency === 'CNY' ? 'CNY' : current.currency);
  const parsedRate = patch.usdToCny !== undefined ? Number(patch.usdToCny) : current.usdToCny;
  const nextRate = Number.isFinite(parsedRate) && parsedRate >= 0.1 && parsedRate <= 100
    ? Number(parsedRate.toFixed(2))
    : current.usdToCny;
  const nextAutoRefresh = patch.autoRefresh !== undefined ? Boolean(patch.autoRefresh) : current.autoRefresh;

  const uiPath = path.join(resolveStateDir(options), 'mcp-insights-settings.json');
  writeJsonAtomicSync(uiPath, {
    currency: nextCurrency,
    usdToCny: nextRate,
    autoRefresh: nextAutoRefresh
  });
  return {
    currency: nextCurrency,
    usdToCny: nextRate,
    autoRefresh: nextAutoRefresh
  };
}

async function listConversationSummaries(conn, options = {}) {
  const raw = await callLsMethod(conn, 'GetAllCascadeTrajectories', {}, options);
  const summaries = raw?.trajectorySummaries && typeof raw.trajectorySummaries === 'object'
    ? raw.trajectorySummaries
    : {};
  const list = [];
  for (const [id, s] of Object.entries(summaries)) {
    if (!UUID_RE.test(id) || !s || typeof s !== 'object') continue;
    const lastModifiedTime = String(s.lastModifiedTime || s.createdTime || '');
    const mtimeMs = Date.parse(lastModifiedTime) || 0;
    list.push({ id, summary: { ...s, trajectoryId: id }, mtimeMs });
  }
  list.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return list.slice(0, 60);
}

async function listConversations(conn, options = {}) {
  const rows = await listConversationSummaries(conn, options);
  return rows.slice(0, 30).map(({ id, summary }) => ({
    id,
    title: String(summary.annotations?.title || summary.summary || id.slice(0, 8)).trim(),
    status: summary.status || null,
    stepCount: Number(summary.stepCount ?? 0),
    lastModifiedTime: String(summary.lastModifiedTime || summary.createdTime || '')
  }));
}

async function fetchFullConversationData(conn, id, summary, options = {}) {
  const head = await callLsMethod(conn, 'GetCascadeTrajectory', {
    cascadeId: id,
    trajectoryVerbosity: 1
  }, options);

  const trajectory = head?.trajectory || {};
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps.slice() : [];
  const gmRows = Array.isArray(trajectory.generatorMetadata) ? trajectory.generatorMetadata.slice() : [];

  const totalSteps = Number(head?.numTotalSteps ?? summary?.stepCount ?? steps.length);
  while (steps.length < totalSteps) {
    const prev = steps.length;
    const page = await callLsMethod(conn, 'GetCascadeTrajectorySteps', {
      cascadeId: id,
      stepOffset: prev,
      trajectoryVerbosity: 1
    }, options);
    const batch = Array.isArray(page?.steps) ? page.steps : [];
    if (!batch.length) break;
    steps.push(...batch);
    if (steps.length <= prev) break;
  }

  const totalGm = Number(head?.numTotalGeneratorMetadata ?? gmRows.length);
  while (gmRows.length < totalGm) {
    const prev = gmRows.length;
    const page = await callLsMethod(conn, 'GetCascadeTrajectoryGeneratorMetadata', {
      cascadeId: id,
      generatorMetadataOffset: prev,
      includeMessages: false
    }, options);
    const batch = Array.isArray(page?.generatorMetadata) ? page.generatorMetadata : [];
    if (!batch.length) break;
    gmRows.push(...batch);
    if (gmRows.length <= prev) break;
  }

  return computeConversationInsights(
    { ...summary, status: head?.status || summary?.status, lastModifiedTime: head?.lastModifiedTime || summary?.lastModifiedTime },
    steps,
    gmRows,
    { id }
  );
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function buildInsightsSummaryText(overview, quota, settings) {
  const k = overview?.kpis || {};
  const lines = [
    `**上下文洞察 (${overview?.dateRange?.startDate || '—'} → ${overview?.dateRange?.endDate || '—'})**`,
    `- 会话数: ${k.totalSessions || 0} (轮次 ${k.totalTurns || 0}) · Token 总消耗: ${formatTokens(k.totalTokens || 0)}`,
    `- 预估费用: ${formatCurrency(k.totalCostUsd, settings)} (${k.pricedSessions || 0}/${k.totalSessionsInScope || 0} 会话) · 缓存命中: ${k.cacheHitPct != null ? k.cacheHitPct.toFixed(2) + '%' : '—'}`,
    `- 工具调用: ${k.totalToolCalls || 0} · 输出速度: ${k.avgOutputTps != null ? k.avgOutputTps + ' tok/s' : '—'}`
  ];
  if (overview?.modelUsage?.length) {
    const topModels = overview.modelUsage.slice(0, 3).map(m => `${m.model}: ${formatTokens(m.totalTokens)} (${m.sharePct}%)`).join(' · ');
    lines.push(`- 模型分布: ${topModels}`);
  }
  if (quota?.groups?.length) {
    const g = pickQuotaGroupForModel(quota, overview?.modelUsage?.[0]?.model || '');
    if (g) {
      const q5 = g.fiveHour ? `${Math.round(g.fiveHour.remainingPct)}% (${formatCountdownSec(g.fiveHour.resetInSec)})` : '—';
      const qw = g.weekly ? `${Math.round(g.weekly.remainingPct)}% (${formatCountdownSec(g.weekly.resetInSec)})` : '—';
      lines.push(`- 额度 (${g.shortName || g.displayName}): 5h ${q5} · 周 ${qw}`);
    }
  }
  return lines.join('\n');
}

async function fetchInsightsOverview(args = {}, options = {}) {
  const env = options.env || process.env;
  const stateDir = resolveStateDir(options);
  const settings = getInsightsUiSettings({ stateDir });
  const range = ['today', '7d', '30d', 'all'].includes(args.range) ? args.range : '30d';
  const dateFilter = typeof args.dateFilter === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.dateFilter)
    ? args.dateFilter
    : null;
  const force = Boolean(args.force);
  const errors = [];

  const cachePath = path.join(stateDir, 'insights-cache.json');
  const rawCache = readJsonSafe(cachePath, { version: INSIGHTS_CACHE_VERSION, entries: {} });
  const cacheEntries = rawCache?.version === INSIGHTS_CACHE_VERSION && rawCache?.entries && typeof rawCache.entries === 'object'
    ? rawCache.entries
    : {};

  let conn = resolveLsConnection(options);
  let summaries = [];
  if (conn) {
    try {
      summaries = await listConversationSummaries(conn, options);
    } catch (err) {
      const altConn = resolveLsConnection({ ...options, preferDaemon: conn.source === 'env' });
      if (altConn && (altConn.origin !== conn.origin || altConn.csrfToken !== conn.csrfToken)) {
        try {
          summaries = await listConversationSummaries(altConn, options);
          conn = altConn;
        } catch (err2) {
          errors.push(err2?.message || String(err2));
        }
      } else {
        errors.push(err?.message || String(err));
      }
    }
  } else {
    errors.push('未检测到运行中的 Antigravity Language Server（环境变量与 daemon hub 均未就绪）');
  }

  let cacheDirty = false;
  let convRecords = [];

  if (conn && summaries.length > 0) {
    const records = await runWithConcurrency(summaries, 4, async ({ id, summary }) => {
      const stepCount = Number(summary.stepCount ?? 0);
      const lastModifiedTime = String(summary.lastModifiedTime || summary.createdTime || '');
      const status = String(summary.status || '');
      const cached = cacheEntries[id];
      const isRunning = status === 'CASCADE_RUN_STATUS_RUNNING';

      if (
        !force &&
        !isRunning &&
        cached &&
        cached.stepCount === stepCount &&
        cached.lastModifiedTime === lastModifiedTime &&
        cached.status === status &&
        cached.record
      ) {
        return cached.record;
      }

      try {
        const record = await fetchFullConversationData(conn, id, summary, options);
        cacheEntries[id] = { stepCount, lastModifiedTime, status, record };
        cacheDirty = true;
        return record;
      } catch (err) {
        if (cached?.record) return cached.record;
        errors.push(`会话 ${id.slice(0, 8)} 采集失败: ${err?.message || err}`);
        return null;
      }
    });
    convRecords = records.filter(Boolean);
    if (cacheDirty) {
      try {
        writeJsonAtomicSync(cachePath, { version: INSIGHTS_CACHE_VERSION, entries: cacheEntries });
      } catch {}
    }
  } else if (Object.keys(cacheEntries).length > 0) {
    convRecords = Object.values(cacheEntries).map(e => e?.record).filter(Boolean);
  }

  const refreshAuth = async () => {
    const fresh = resolveLsConnection({ ...options, preferDaemon: true }) || resolveLsConnection(options);
    if (fresh) conn = fresh;
    return fresh;
  };

  let quota = null;
  if (conn) {
    try {
      quota = await collectQuotaSummary(conn.origin, { csrfToken: conn.csrfToken, refreshAuth, force });
    } catch (err) {
      errors.push(`额度采集失败: ${err?.message || err}`);
    }
  }

  let externalCalls = [];
  try {
    externalCalls = readExternalUsageLog({ stateDir });
  } catch {}

  const overview = aggregateInsightsOverview(convRecords, {
    range,
    dateFilter,
    externalCalls
  });

  const activeConversationId = pickActiveConversationId(
    overview.conversations,
    args.conversationId,
    options.defaultConversationId || env.ANTIGRAVITY_CONVERSATION_ID
  );

  const ok = Boolean(conn && errors.every(e => !e.includes('Language Server')));
  const payload = {
    ok,
    version: PROJECT_VERSION,
    lsSource: conn?.source || null,
    activeConversationId,
    overview,
    quota,
    settings,
    errors,
    fetchedAt: Date.now()
  };

  return {
    payload,
    summaryText: buildInsightsSummaryText(overview, quota, settings)
  };
}

function pickActiveConversationId(conversations, explicitId, defaultId) {
  const list = Array.isArray(conversations) ? conversations : [];
  if (explicitId && UUID_RE.test(String(explicitId).trim())) {
    return String(explicitId).trim();
  }
  const preferred = defaultId && UUID_RE.test(String(defaultId).trim()) ? String(defaultId).trim() : null;
  if (preferred && list.some(c => c.id.toLowerCase() === preferred.toLowerCase())) {
    return list.find(c => c.id.toLowerCase() === preferred.toLowerCase()).id;
  }
  const running = list.find(c => c.status === 'CASCADE_RUN_STATUS_RUNNING');
  if (running) return running.id;
  return list[0]?.id || null;
}

async function fetchConversationDetail(conversationId, options = {}) {
  const cid = String(conversationId || '').trim();
  if (!UUID_RE.test(cid)) {
    throw new Error('无效的对话 UUID');
  }
  const stateDir = resolveStateDir(options);
  const settings = getInsightsUiSettings({ stateDir });
  let conn = resolveLsConnection(options);
  if (!conn) {
    throw new Error('未检测到运行中的 Antigravity Language Server');
  }
  const refreshAuth = async () => {
    const fresh = resolveLsConnection({ ...options, preferDaemon: true }) || resolveLsConnection(options);
    if (fresh) conn = fresh;
    return fresh;
  };
  const scan = await collect(conn.origin, cid, {
    csrfToken: conn.csrfToken,
    refreshAuth,
    force: true,
    stateDir
  });
  return {
    payload: {
      ok: true,
      conversationId: cid,
      scan,
      settings,
      fetchedAt: Date.now()
    },
    summaryText: `已加载对话 ${scan?.title || cid.slice(0, 8)} 详情`
  };
}

function updateSettingsFromApp(args = {}, options = {}) {
  const stateDir = resolveStateDir(options);
  if (args.customBudget !== undefined) {
    const patch = { customBudget: args.customBudget === null ? null : Number(args.customBudget) };
    const savedBase = saveSettings(patch, { stateDir });
    if (!savedBase.ok) {
      return { ok: false, error: savedBase.error, settings: getInsightsUiSettings({ stateDir }) };
    }
  }
  if (args.currency !== undefined || args.usdToCny !== undefined || args.autoRefresh !== undefined) {
    saveInsightsUiSettings(args, { stateDir });
  }
  return {
    ok: true,
    settings: getInsightsUiSettings({ stateDir })
  };
}

module.exports = {
  normalizeLsAddress,
  resolveLsConnection,
  callLsMethod,
  listConversations,
  pickActiveConversationId,
  fetchInsightsOverview,
  fetchDashboardData: fetchInsightsOverview,
  fetchConversationDetail,
  updateSettingsFromApp
};
