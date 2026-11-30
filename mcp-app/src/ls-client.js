'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { normalizeLoopbackOrigin, discoverLiveDaemonHubs } = require('../../local-api');
const { getStateDir, isIsolatedTestPath } = require('../../asar-engine');
const { formatTokens, formatDurationSec, formatCountdownSec, pickQuotaGroupForModel } = require('../../meter-core');
const {
  PROJECT_VERSION,
  collect,
  collectQuotaSummary,
  readExternalUsageLog,
  getSettings,
  saveSettings
} = require('../../meter-collector');
const {
  resolveConversationTitle,
  computeConversationInsights,
  aggregateInsightsOverview
} = require('./insights-aggregator');
const { formatCurrency } = require('./pricing');

const UUID_RE = /^[a-f\d-]{36}$/i;
const INSIGHTS_CACHE_VERSION = 5;
const DEFAULT_SYNC_BUDGET_MS = 12000;
const DEFAULT_INSIGHTS_UI_SETTINGS = {
  currency: 'CNY',
  usdToCny: 7.25,
  autoRefresh: true
};
const _httpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
const _httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8, rejectUnauthorized: false });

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

function callRpcEndpoint(conn, serviceName, method, body = {}, options = {}) {
  if (!conn || !conn.origin || !conn.csrfToken) {
    return Promise.reject(new Error('Language Server 连接信息未就绪'));
  }
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 25000;
  const url = `${conn.origin}/${serviceName}/${method}`;
  const payload = JSON.stringify(body || {});
  const isHttps = url.startsWith('https:');
  const transport = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    const req = transport.request(
      url,
      {
        agent: isHttps ? _httpsAgent : _httpAgent,
        rejectUnauthorized: false,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': conn.csrfToken,
          'x-antigravity-csrf-token': conn.csrfToken,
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

function callLsMethod(conn, method, body = {}, options = {}) {
  return callRpcEndpoint(conn, 'exa.language_server_pb.LanguageServerService', method, body, options);
}

function callConversationService(conn, method, body = {}, options = {}) {
  return callRpcEndpoint(conn, 'product.v1.ConversationService', method, body, options);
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

function parseProtoJsonString(rawQuoted) {
  try {
    return JSON.parse(`"${rawQuoted}"`);
  } catch {
    return String(rawQuoted || '').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
}

function readAnnotationPbtxt(annotationsDir, id) {
  if (!annotationsDir || !id) return null;
  try {
    const filePath = path.join(annotationsDir, `${id}.pbtxt`);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const titleMatch = raw.match(/\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/);
    const title = titleMatch ? parseProtoJsonString(titleMatch[1]).trim() : '';
    const archived = /\barchived\s*:\s*true\b/.test(raw);
    return { title, archived };
  } catch {
    return null;
  }
}

function readSqliteConversationSummaries(summariesDbPath) {
  const result = new Map();
  if (!summariesDbPath || !fs.existsSync(summariesDbPath)) return result;
  let db = null;
  try {
    const { DatabaseSync } = require('node:' + 'sqlite');
    if (typeof DatabaseSync !== 'function') return result;
    db = new DatabaseSync(summariesDbPath, { open: true, readOnly: true });
    try {
      const rows = db.prepare(
        'SELECT conversation_id, title, step_count, last_modified_time, workspace_uris, status, project_id, parent_conversation_id, nesting_depth FROM conversation_summaries'
      ).all();
      for (const r of rows || []) {
        const cid = String(r?.conversation_id || '').trim();
        if (!UUID_RE.test(cid)) continue;
        result.set(cid, {
          title: String(r.title || '').trim(),
          stepCount: Number(r.step_count ?? 0) || 0,
          lastModifiedTime: String(r.last_modified_time || '').trim(),
          workspaceUris: String(r.workspace_uris || '').trim(),
          status: String(r.status || '').trim(),
          projectId: String(r.project_id || '').trim(),
          parentConversationId: String(r.parent_conversation_id || '').trim(),
          nestingDepth: Number(r.nesting_depth ?? 0) || 0
        });
      }
    } catch {}
    try {
      const parents = db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all();
      for (const p of parents || []) {
        const cid = String(p?.conversation_id || '').trim();
        const pid = String(p?.parent_id || '').trim();
        if (!UUID_RE.test(cid) || !UUID_RE.test(pid)) continue;
        const prev = result.get(cid) || {};
        if (!prev.parentConversationId) {
          result.set(cid, { ...prev, parentConversationId: pid });
        }
      }
    } catch {}
  } catch {
    return result;
  } finally {
    try { db?.close?.(); } catch {}
  }
  return result;
}

function parseWorkspaceUrisList(raw) {
  if (!raw || typeof raw !== 'string') return [];
  let uris = [];
  if (raw.startsWith('[')) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) uris = arr.map(x => String(x || '').trim()).filter(Boolean);
    } catch {}
  }
  if (!uris.length) {
    uris = raw.split(/[\r\n,;]+/).map(s => s.trim()).filter(Boolean);
  }
  return uris.map(uri => ({ workspaceFolderAbsoluteUri: uri }));
}

function discoverDiskConversations(options = {}) {
  const out = new Map();
  if (options.disableDiskScan === true) return out;
  const hasExplicitDir = Boolean(options.conversationsDir || options.antigravityDir);
  const stateDir = resolveStateDir(options);
  if (!hasExplicitDir && (isIsolatedTestPath(stateDir) || Boolean(process.env.NODE_TEST_CONTEXT))) {
    return out;
  }

  const agDir = options.antigravityDir
    ? path.resolve(String(options.antigravityDir))
    : path.join(os.homedir(), '.gemini', 'antigravity');
  const conversationsDir = options.conversationsDir
    ? path.resolve(String(options.conversationsDir))
    : path.join(agDir, 'conversations');
  const annotationsDir = options.annotationsDir
    ? path.resolve(String(options.annotationsDir))
    : path.join(agDir, 'annotations');
  const summariesDbPath = options.summariesDbPath
    ? path.resolve(String(options.summariesDbPath))
    : path.join(agDir, 'conversation_summaries.db');

  let files = [];
  try {
    if (!fs.existsSync(conversationsDir)) return out;
    files = fs.readdirSync(conversationsDir);
  } catch {
    return out;
  }

  // Prefer .db over .pb per conversation UUID
  const fileMap = new Map();
  for (const fname of files) {
    const m = String(fname || '').match(/^([a-f\d-]{36})\.(db|pb)$/i);
    if (!m) continue;
    const id = m[1];
    const ext = m[2].toLowerCase();
    const prev = fileMap.get(id);
    if (!prev || (prev.ext !== 'db' && ext === 'db')) {
      fileMap.set(id, { ext, fullPath: path.join(conversationsDir, fname) });
    }
  }

  const sqliteMap = fileMap.size > 0 ? readSqliteConversationSummaries(summariesDbPath) : new Map();

  for (const [id, info] of fileMap.entries()) {
    try {
      const st = fs.statSync(info.fullPath);
      if (!st.isFile() || st.size <= 0) continue;
      out.set(id, {
        id,
        diskMtimeMs: Math.round(st.mtimeMs),
        diskSize: st.size,
        sqliteMeta: sqliteMap.get(id) || null,
        annotation: readAnnotationPbtxt(annotationsDir, id)
      });
    } catch {}
  }
  return out;
}

function mapConversationRunStateToStatus(runState) {
  const s = String(runState || '').trim().toUpperCase();
  if (s === 'RUN_STATE_RUNNING' || s === 'RUN_STATE_CANCELLING') return 'CASCADE_RUN_STATUS_RUNNING';
  if (s === 'RUN_STATE_IDLE') return 'CASCADE_RUN_STATUS_IDLE';
  return s || null;
}

async function listAllConversationsViaService(conn, options = {}) {
  const conversations = [];
  let pageToken = '';
  const maxPages = 10;
  for (let page = 0; page < maxPages; page++) {
    try {
      const body = {
        pageSize: 100,
        includeArchived: options.includeArchived !== false,
        ...(options.parentConversationId !== undefined ? { parentConversationId: options.parentConversationId } : {}),
        ...(pageToken ? { pageToken } : {})
      };
      const res = await callConversationService(conn, 'ListConversations', body, options);
      const batch = Array.isArray(res?.conversations) ? res.conversations : [];
      conversations.push(...batch);
      pageToken = String(res?.nextPageToken || '').trim();
      if (!pageToken) break;
    } catch (err) {
      const msg = String(err?.message || '');
      if (/HTTP (?:404|405|501)\b|unimplemented|not found/i.test(msg)) {
        return null;
      }
      if (page === 0) return null;
      break;
    }
  }
  return conversations;
}

function buildSummaryFromConversationItem(c, existing = null) {
  const base = existing && typeof existing === 'object' ? existing : {};
  const meta = c?.metadata || {};
  const ann = c?.annotations || {};
  const st = c?.state || {};
  const existingTm = base.trajectoryMetadata || {};

  const mergedTm = {
    ...existingTm,
    ...(meta.createTime && !existingTm.createdAt ? { createdAt: meta.createTime } : {}),
    ...(meta.projectId ? { projectId: meta.projectId } : {}),
    ...(meta.parentConversationId ? { parentConversationId: meta.parentConversationId } : {}),
    ...(meta.rootConversationId ? { rootConversationId: meta.rootConversationId } : {})
  };

  const mergedAnn = {
    ...(base.annotations || {}),
    ...ann
  };

  const status = base.status || mapConversationRunStateToStatus(st.runState);
  const lastModifiedTime = String(base.lastModifiedTime || st.updateTime || meta.createTime || base.createdTime || '');
  const createdTime = String(base.createdTime || meta.createTime || lastModifiedTime);

  return {
    ...base,
    trajectoryId: c.id,
    summary: base.summary || st.summary || undefined,
    status,
    createdTime,
    lastModifiedTime,
    annotations: mergedAnn,
    trajectoryMetadata: mergedTm
  };
}

async function listConversationSummaries(conn, options = {}) {
  const [raw, convSvcList] = await Promise.all([
    callLsMethod(conn, 'GetAllCascadeTrajectories', {}, options),
    listAllConversationsViaService(conn, options)
  ]);
  const summaries = raw?.trajectorySummaries && typeof raw.trajectorySummaries === 'object'
    ? raw.trajectorySummaries
    : {};
  const diskMap = discoverDiskConversations(options);
  const byId = new Map();

  for (const [id, s] of Object.entries(summaries)) {
    if (!UUID_RE.test(id) || !s || typeof s !== 'object') continue;
    const disk = diskMap.get(id) || null;
    const mergedAnn = (disk?.annotation && (disk.annotation.title || disk.annotation.archived))
      ? {
          ...(s.annotations || {}),
          ...(s.annotations?.title ? {} : (disk.annotation.title ? { title: disk.annotation.title } : {})),
          ...(s.annotations?.archived !== undefined ? {} : (disk.annotation.archived ? { archived: true } : {}))
        }
      : s.annotations;
    const lastModifiedTime = String(s.lastModifiedTime || s.createdTime || '');
    const mtimeMs = Date.parse(lastModifiedTime) || disk?.diskMtimeMs || 0;
    byId.set(id, {
      id,
      fromLs: true,
      hasKnownStepCount: s.stepCount !== undefined && s.stepCount !== null,
      diskMtimeMs: disk?.diskMtimeMs || null,
      diskSize: disk?.diskSize || null,
      summary: {
        ...s,
        ...(mergedAnn ? { annotations: mergedAnn } : {}),
        trajectoryId: id
      },
      mtimeMs
    });
  }

  const convSvcSupported = Array.isArray(convSvcList);
  if (convSvcSupported) {
    for (const c of convSvcList) {
      if (!c?.id || !UUID_RE.test(c.id)) continue;
      const prev = byId.get(c.id);
      const disk = diskMap.get(c.id) || null;
      const mergedSummary = buildSummaryFromConversationItem(c, prev?.summary || null);
      const lastModifiedTime = String(mergedSummary.lastModifiedTime || mergedSummary.createdTime || '');
      const mtimeMs = Date.parse(lastModifiedTime) || prev?.mtimeMs || disk?.diskMtimeMs || 0;
      byId.set(c.id, {
        id: c.id,
        fromLs: true,
        hasKnownStepCount: Boolean(prev?.hasKnownStepCount),
        diskMtimeMs: prev?.diskMtimeMs || disk?.diskMtimeMs || null,
        diskSize: prev?.diskSize || disk?.diskSize || null,
        summary: mergedSummary,
        mtimeMs
      });
    }
  }

  for (const [id, disk] of diskMap.entries()) {
    if (byId.has(id)) continue;
    const sq = disk.sqliteMeta || {};
    const ann = disk.annotation || {};
    const lastModifiedTime = sq.lastModifiedTime || new Date(disk.diskMtimeMs).toISOString();
    const mtimeMs = Date.parse(lastModifiedTime) || disk.diskMtimeMs || 0;
    const workspaces = parseWorkspaceUrisList(sq.workspaceUris);
    const parentId = sq.parentConversationId && UUID_RE.test(sq.parentConversationId) ? sq.parentConversationId : null;
    byId.set(id, {
      id,
      fromLs: false,
      hasKnownStepCount: false,
      diskMtimeMs: disk.diskMtimeMs,
      diskSize: disk.diskSize,
      summary: {
        trajectoryId: id,
        fromDisk: true,
        summary: sq.title || ann.title || '',
        stepCount: sq.stepCount || 0,
        status: sq.status || 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime,
        ...(workspaces.length ? { workspaces } : {}),
        ...((ann.title || ann.archived) ? {
          annotations: {
            ...(ann.title ? { title: ann.title } : {}),
            ...(ann.archived ? { archived: true } : {})
          }
        } : {}),
        ...((parentId || sq.projectId) ? {
          trajectoryMetadata: {
            ...(sq.projectId ? { projectId: sq.projectId } : {}),
            ...(parentId ? { parentConversationId: parentId } : {})
          }
        } : {})
      },
      mtimeMs
    });
  }

  const list = Array.from(byId.values()).map(item => ({ ...item, convSvcSupported }));
  list.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return list.slice(0, 500);
}

async function listConversations(conn, options = {}) {
  const rows = await listConversationSummaries(conn, options);
  return rows.slice(0, 30).map(({ id, summary }) => ({
    id,
    title: resolveConversationTitle(summary, null, id),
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
  const totalGm = Number(head?.numTotalGeneratorMetadata ?? gmRows.length);

  const loadRemainingSteps = async () => {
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
  };

  const loadRemainingGm = async () => {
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
  };

  await Promise.all([loadRemainingSteps(), loadRemainingGm()]);

  const mergedTm = (summary?.trajectoryMetadata || head?.trajectory?.metadata)
    ? { ...(summary?.trajectoryMetadata || {}), ...(head?.trajectory?.metadata || {}) }
    : undefined;

  return computeConversationInsights(
    {
      ...summary,
      ...(mergedTm ? { trajectoryMetadata: mergedTm } : {}),
      status: head?.status || summary?.status,
      lastModifiedTime: head?.lastModifiedTime || summary?.lastModifiedTime
    },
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
  const rawCache = readJsonSafe(cachePath, { version: INSIGHTS_CACHE_VERSION, entries: {}, childrenByRoot: {} });
  const cacheValid = rawCache?.version === INSIGHTS_CACHE_VERSION;
  const cacheEntries = cacheValid && rawCache?.entries && typeof rawCache.entries === 'object'
    ? rawCache.entries
    : {};
  const childrenByRootCache = cacheValid && rawCache?.childrenByRoot && typeof rawCache.childrenByRoot === 'object'
    ? rawCache.childrenByRoot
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
  let pendingCount = 0;

  if (conn && summaries.length > 0) {
    const cacheHits = [];
    const toFetch = [];

    const classifyItem = item => {
      const { id, summary, fromLs, hasKnownStepCount, diskMtimeMs, diskSize } = item;
      const stepCount = Number(summary.stepCount ?? 0);
      const lastModifiedTime = String(summary.lastModifiedTime || summary.createdTime || '');
      const status = String(summary.status || '');
      const cached = cacheEntries[id];
      const isRunning = status === 'CASCADE_RUN_STATUS_RUNNING';

      const lsCacheHit = fromLs !== false &&
        cached?.lastModifiedTime === lastModifiedTime &&
        cached?.status === status &&
        (!hasKnownStepCount || cached?.stepCount === stepCount);
      const diskCacheHit = fromLs === false &&
        diskMtimeMs &&
        cached?.diskMtimeMs === diskMtimeMs &&
        cached?.diskSize === diskSize;

      if (!force && !isRunning && cached?.record && (lsCacheHit || diskCacheHit)) {
        const syncedRecord = {
          ...cached.record,
          archived: Boolean(summary?.annotations?.archived ?? cached.record.archived),
          ...(summary?.annotations?.title ? { title: String(summary.annotations.title).trim() } : {})
        };
        cacheHits.push(syncedRecord);
      } else {
        toFetch.push(item);
      }
    };

    for (const item of summaries) {
      classifyItem(item);
    }

    const syncBudgetMs = Number.isFinite(Number(options.syncBudgetMs))
      ? Number(options.syncBudgetMs)
      : DEFAULT_SYNC_BUDGET_MS;
    const fetchStartMs = Date.now();
    const fetchBatch = async items => {
      let cursor = 0;
      let fetchedThisPass = 0;
      const fetchedRecords = new Array(items.length);
      const concurrency = Math.min(4, items.length);
      const runners = Array.from({ length: concurrency }, async () => {
        while (cursor < items.length) {
          if (fetchedThisPass > 0 && syncBudgetMs > 0 && (Date.now() - fetchStartMs) >= syncBudgetMs) {
            break;
          }
          const idx = cursor++;
          const { id, summary, diskMtimeMs, diskSize } = items[idx];
          const stepCount = Number(summary.stepCount ?? 0);
          const lastModifiedTime = String(summary.lastModifiedTime || summary.createdTime || '');
          const status = String(summary.status || '');
          const cached = cacheEntries[id];
          try {
            const record = await fetchFullConversationData(conn, id, summary, options);
            cacheEntries[id] = {
              stepCount: Number(record?.steps ?? stepCount),
              lastModifiedTime: String(record?.lastModifiedTime || lastModifiedTime),
              status: String(record?.status || status),
              ...(diskMtimeMs ? { diskMtimeMs, diskSize } : {}),
              record
            };
            cacheDirty = true;
            fetchedThisPass++;
            fetchedRecords[idx] = record;
            if (fetchedThisPass % 8 === 0) {
              try {
                writeJsonAtomicSync(cachePath, {
                  version: INSIGHTS_CACHE_VERSION,
                  entries: cacheEntries,
                  childrenByRoot: childrenByRootCache
                });
                cacheDirty = false;
              } catch {}
            }
          } catch (err) {
            if (cached?.record) {
              fetchedRecords[idx] = cached.record;
            } else {
              errors.push(`会话 ${id.slice(0, 8)} 采集失败: ${err?.message || err}`);
            }
          }
        }
      });
      await Promise.all(runners);
      return {
        records: fetchedRecords.filter(Boolean),
        pending: Math.max(0, items.length - cursor)
      };
    };

    if (toFetch.length > 0) {
      const primaryRes = await fetchBatch(toFetch);
      pendingCount += primaryRes.pending;
      convRecords = [...cacheHits, ...primaryRes.records];
    } else {
      convRecords = cacheHits;
    }

    // Discover historical child/subagent sessions via ConversationService for root conversations that spawned subagents
    const convSvcSupported = summaries.some(s => s.convSvcSupported);
    if (convSvcSupported && (syncBudgetMs <= 0 || (Date.now() - fetchStartMs) < syncBudgetMs)) {
      const loadedIds = new Set(convRecords.map(r => r.id));
      const rootCandidates = convRecords.filter(r => !r.isSubagent && r.hasSubagentCalls);
      const childSummaryQueue = [];

      await runWithConcurrency(rootCandidates, 4, async rootRec => {
        const cachedRootChildren = childrenByRootCache[rootRec.id];
        const isRunning = rootRec.status === 'CASCADE_RUN_STATUS_RUNNING';
        let childItems = null;
        if (
          !force &&
          !isRunning &&
          cachedRootChildren &&
          cachedRootChildren.lastModifiedTime === rootRec.lastModifiedTime &&
          Array.isArray(cachedRootChildren.items)
        ) {
          childItems = cachedRootChildren.items;
        } else {
          const fetched = await listAllConversationsViaService(conn, {
            ...options,
            includeArchived: true,
            parentConversationId: rootRec.id
          });
          if (Array.isArray(fetched)) {
            childItems = fetched;
            childrenByRootCache[rootRec.id] = {
              lastModifiedTime: rootRec.lastModifiedTime,
              items: fetched
            };
            cacheDirty = true;
          }
        }
        if (Array.isArray(childItems)) {
          for (const ch of childItems) {
            if (!ch?.id || !UUID_RE.test(ch.id) || loadedIds.has(ch.id)) continue;
            loadedIds.add(ch.id);
            childSummaryQueue.push({
              id: ch.id,
              fromLs: true,
              hasKnownStepCount: false,
              summary: buildSummaryFromConversationItem(ch, null)
            });
          }
        }
      });

      if (childSummaryQueue.length > 0) {
        const childHits = [];
        const childToFetch = [];
        for (const item of childSummaryQueue) {
          const { id, summary } = item;
          const lastModifiedTime = String(summary.lastModifiedTime || summary.createdTime || '');
          const status = String(summary.status || '');
          const cached = cacheEntries[id];
          const isRunning = status === 'CASCADE_RUN_STATUS_RUNNING';
          if (
            !force &&
            !isRunning &&
            cached?.record &&
            cached?.lastModifiedTime === lastModifiedTime &&
            cached?.status === status
          ) {
            childHits.push(cached.record);
          } else {
            childToFetch.push(item);
          }
        }
        convRecords.push(...childHits);
        if (childToFetch.length > 0) {
          const childRes = await fetchBatch(childToFetch);
          pendingCount += childRes.pending;
          convRecords.push(...childRes.records);
        }
      }
    }

    if (cacheDirty) {
      try {
        writeJsonAtomicSync(cachePath, {
          version: INSIGHTS_CACHE_VERSION,
          entries: cacheEntries,
          childrenByRoot: childrenByRootCache
        });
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
    syncStatus: {
      total: summaries.length,
      loaded: convRecords.length,
      pending: pendingCount
    },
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
  callConversationService,
  listAllConversationsViaService,
  discoverDiskConversations,
  listConversations,
  pickActiveConversationId,
  fetchInsightsOverview,
  fetchDashboardData: fetchInsightsOverview,
  fetchConversationDetail,
  updateSettingsFromApp
};
