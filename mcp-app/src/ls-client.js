'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { normalizeLoopbackOrigin, discoverLiveDaemonHubs } = require('../../local-api');
const { getStateDir, isIsolatedTestPath } = require('../../asar-engine');
const { formatTokens, formatDurationSec, formatCountdownSec, pickQuotaGroupForModel, summarizeSessionTotals, summarizeModelUsage, summarizeCacheReadStats, formatLocalDateKey } = require('../../meter-core');
const {
  PROJECT_VERSION,
  collect,
  collectQuotaSummary,
  readExternalUsageLog,
  loadLedger,
  recordCallsToLedger,
  getSettings,
  saveSettings
} = require('../../meter-collector');
const {
  TOKEN_CATEGORIES,
  resolveConversationTitle,
  computeConversationInsights,
  buildOverviewAndDataset,
  aggregateInsightsOverview
} = require('./insights-aggregator');
const { formatCurrency, estimateCallCostUsd } = require('./pricing');
const {
  sanitizeRemoteSshHosts,
  listSshConfigHosts,
  probeRemoteHost,
  openSshPortForward,
  buildPreloadedDiskMap
} = require('./remote-ssh');

const UUID_RE = /^[a-f\d-]{36}$/i;
const INSIGHTS_CACHE_VERSION = 5;
const DEFAULT_SYNC_BUDGET_MS = 12000;
const REMOTE_SYNC_TTL_MS = 60 * 1000;
const CONV_SVC_TTL_MS = 5 * 60 * 1000;
const _lastRemoteSyncAt = new Map();
const _insightsCacheMem = new Map();
const _convSvcCache = new Map();
const _ledgerSyncedOnce = new Set();
const DEFAULT_INSIGHTS_UI_SETTINGS = {
  currency: 'CNY',
  usdToCny: 7.25,
  autoRefresh: true,
  remoteSshHosts: []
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

function readInsightsCacheSync(cachePath) {
  const fallback = { version: INSIGHTS_CACHE_VERSION, entries: {}, childrenByRoot: {} };
  try {
    if (!fs.existsSync(cachePath)) return fallback;
    const st = fs.statSync(cachePath);
    const cached = _insightsCacheMem.get(cachePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.data) {
      return cached.data;
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    _insightsCacheMem.set(cachePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
    return parsed;
  } catch {
    return fallback;
  }
}

function writeInsightsCacheSync(cachePath, data) {
  writeJsonAtomicSync(cachePath, data);
  try {
    const st = fs.statSync(cachePath);
    _insightsCacheMem.set(cachePath, { mtimeMs: st.mtimeMs, size: st.size, data });
  } catch {}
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
    autoRefresh: raw?.autoRefresh !== false,
    remoteSshHosts: sanitizeRemoteSshHosts(raw?.remoteSshHosts)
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
  const nextRemotes = patch.remoteSshHosts !== undefined
    ? sanitizeRemoteSshHosts(patch.remoteSshHosts)
    : sanitizeRemoteSshHosts(current.remoteSshHosts);

  const uiPath = path.join(resolveStateDir(options), 'mcp-insights-settings.json');
  const persisted = {
    currency: nextCurrency,
    usdToCny: nextRate,
    autoRefresh: nextAutoRefresh,
    remoteSshHosts: nextRemotes
  };
  writeJsonAtomicSync(uiPath, persisted);
  return persisted;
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
  const svcCacheKey = `${conn.origin}|${options.includeArchived ? '1' : '0'}`;
  const cachedSvc = !options.force && !options.disableConvSvcCache && !options.parentConversationId
    ? _convSvcCache.get(svcCacheKey)
    : null;
  const svcFresh = Boolean(cachedSvc && (Date.now() - cachedSvc.at) < CONV_SVC_TTL_MS);

  const [raw, convSvcList] = await Promise.all([
    callLsMethod(conn, 'GetAllCascadeTrajectories', {}, options),
    svcFresh
      ? Promise.resolve(cachedSvc.list)
      : listAllConversationsViaService(conn, options).then(list => {
          if (!options.parentConversationId && !options.disableConvSvcCache && list !== undefined) {
            _convSvcCache.set(svcCacheKey, { at: Date.now(), list });
          }
          return list;
        })
  ]);
  const summaries = raw?.trajectorySummaries && typeof raw.trajectorySummaries === 'object'
    ? raw.trajectorySummaries
    : {};
  const diskMap = options.preloadedDiskMap instanceof Map
    ? options.preloadedDiskMap
    : discoverDiskConversations(options);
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
    {
      id,
      isRemote: Boolean(options.isRemote),
      remoteHost: options.remoteHost || ''
    }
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

function extractCallsAndMetaForLedger(convRecords = []) {
  const calls = [];
  const seenCallIds = new Set();
  const trajectoryMeta = {};

  for (const rec of Array.isArray(convRecords) ? convRecords : []) {
    if (!rec || !rec.id) continue;
    const isRemote = Boolean(rec.isRemote);
    const remoteHost = isRemote ? (String(rec.remoteHost || 'SSH Remote').trim() || 'SSH Remote') : null;
    if (!rec.fromLedger) {
      trajectoryMeta[rec.id] = {
        stepCount: Number(rec.steps || 0),
        updatedAt: rec.lastModifiedTime || '',
        createdTime: rec.createdTime || '',
        title: rec.title || '',
        projectName: rec.projectName || '',
        archived: Boolean(rec.archived),
        isRemote,
        remoteHost,
        ...(rec.parentConversationId ? { parentConversationId: rec.parentConversationId } : {}),
        ...(rec.rootConversationId ? { rootConversationId: rec.rootConversationId } : {})
      };
    }

    for (const [dk, bucket] of Object.entries(rec.byDay || {})) {
      for (const c of Array.isArray(bucket?.calls) ? bucket.calls : []) {
        if (!c || !c.callId || seenCallIds.has(c.callId)) continue;
        seenCallIds.add(c.callId);
        calls.push({
          ...c,
          conversationId: rec.id,
          dateKey: c.dateKey || dk,
          isRemote: Boolean(c.isRemote || isRemote),
          ...(c.remoteHost || remoteHost ? { remoteHost: c.remoteHost || remoteHost } : {})
        });
      }
    }
  }
  return { calls, trajectoryMeta };
}

function buildLedgerConversationRecord(cid, rawCalls = [], trajMeta = null) {
  const callsList = Array.isArray(rawCalls) ? rawCalls : [];
  if (!callsList.length) return null;

  const isRemote = Boolean(trajMeta?.isRemote || callsList.some(c => c?.isRemote));
  const remoteHost = isRemote
    ? (String(trajMeta?.remoteHost || callsList.find(c => c?.remoteHost)?.remoteHost || 'SSH Remote').trim() || 'SSH Remote')
    : '';

  const byDay = {};
  const enrichedCalls = [];
  let totalCostUsd = 0;
  let pricedCalls = 0;
  let latestDateKey = '';

  for (const raw of callsList) {
    if (!raw) continue;
    const dk = raw.date || raw.dateKey || formatLocalDateKey(trajMeta?.updatedAt || Date.now());
    if (dk && (!latestDateKey || dk > latestDateKey)) latestDateKey = dk;

    const inputTokens = Math.max(0, Number(raw.inputTokens ?? 0) || 0);
    const cacheWriteTokens = Math.max(0, Number(raw.cacheWriteTokens ?? 0) || 0);
    const cacheReadTokens = Math.max(0, Number(raw.cacheReadTokens ?? 0) || 0);
    const outputTokens = Math.max(0, Number(raw.outputTokens ?? 0) || 0);
    const thinkingTokens = Math.max(0, Number(raw.thinkingTokens ?? 0) || 0);
    const totalInput = inputTokens + cacheWriteTokens + cacheReadTokens;
    const totalTokens = Math.max(0, Number(raw.totalTokens ?? (totalInput + outputTokens)) || 0);
    if (totalTokens <= 0) continue;

    const costInput = {
      callId: raw.callId,
      model: raw.model || 'Unknown',
      isExternal: Boolean(raw.isExternal),
      source: raw.source || null,
      inputTokens,
      cacheWriteTokens,
      cacheReadTokens,
      totalInput,
      uncachedInput: inputTokens,
      outputTokens,
      thinkingTokens,
      responseTokens: Math.max(0, outputTokens - thinkingTokens),
      totalTokens,
      hasInputCacheFields: (inputTokens + cacheWriteTokens + cacheReadTokens) > 0,
      dateKey: dk,
      isRemote: Boolean(raw.isRemote || isRemote),
      ...(raw.remoteHost || remoteHost ? { remoteHost: raw.remoteHost || remoteHost } : {})
    };
    const costInfo = estimateCallCostUsd(costInput);
    const enriched = {
      ...costInput,
      costUsd: costInfo.costUsd,
      priced: costInfo.priced
    };
    enrichedCalls.push(enriched);
    if (costInfo.priced && costInfo.costUsd !== null) {
      totalCostUsd += costInfo.costUsd;
      pricedCalls++;
    }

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
    const dm = byDay[dk];
    dm.totalTokens += totalTokens;
    dm.totalInput += totalInput;
    dm.uncachedInput += inputTokens;
    dm.cacheRead += cacheReadTokens;
    dm.cacheWrite += cacheWriteTokens;
    dm.totalOutput += outputTokens;
    dm.callCount += 1;
    if (costInfo.priced && costInfo.costUsd !== null) {
      dm.costUsd += costInfo.costUsd;
      dm.pricedCalls += 1;
    }
    dm.calls.push(enriched);
  }

  if (!enrichedCalls.length) return null;

  const sessionTotals = summarizeSessionTotals(enrichedCalls);
  const sessionCache = summarizeCacheReadStats(enrichedCalls);
  const fallbackIso = latestDateKey ? `${latestDateKey}T12:00:00` : new Date().toISOString();
  const lastModifiedTime = String(trajMeta?.updatedAt || fallbackIso);
  const createdTime = String(trajMeta?.createdTime || lastModifiedTime);
  const dateKey = formatLocalDateKey(lastModifiedTime) || latestDateKey || formatLocalDateKey(Date.now());
  const lastCall = enrichedCalls[enrichedCalls.length - 1];

  const tokenWeights = {};
  for (const cat of TOKEN_CATEGORIES) tokenWeights[cat.key] = 0;
  tokenWeights.tools = sessionTotals.totalInput;
  tokenWeights.thinking = sessionTotals.thinkingTokens;
  tokenWeights.assistant = Math.max(0, sessionTotals.totalOutput - sessionTotals.thinkingTokens);

  const title = String(trajMeta?.title || '').trim()
    || (isRemote ? `${remoteHost} · ${cid.slice(0, 8)}` : cid.slice(0, 8));
  const projectName = String(trajMeta?.projectName || '').trim()
    || (isRemote ? remoteHost : '默认项目');

  return {
    id: cid,
    title,
    isRemote,
    remoteHost,
    fromLedger: true,
    isSubagent: Boolean(trajMeta?.parentConversationId),
    subagentRole: '',
    parentConversationId: trajMeta?.parentConversationId || null,
    rootConversationId: trajMeta?.rootConversationId || null,
    projectId: null,
    hasSubagentCalls: false,
    sideQuestionCascadeIds: [],
    projectName,
    archived: Boolean(trajMeta?.archived),
    status: 'CASCADE_RUN_STATUS_IDLE',
    createdTime,
    lastModifiedTime,
    dateKey,
    turns: 0,
    steps: Number(trajMeta?.stepCount || enrichedCalls.length),
    lastMessage: isRemote
      ? `来自 SSH Remote (${remoteHost}) 每日账本汇总`
      : '来自每日用量账本汇总',
    searchText: `${title} ${projectName} ${remoteHost} ${lastCall?.model || ''}`.trim(),
    latestContext: lastCall ? {
      used: lastCall.totalInput + lastCall.outputTokens,
      budget: null,
      percent: null,
      model: lastCall.model || '',
      status: 'settled',
      error: '',
      errorClassification: { kind: 'none', serviceLimit: null },
      cacheHitRate: sessionCache.cacheReadPct,
      speed: null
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
      waitSec: 0,
      modelCalls: enrichedCalls.length,
      thinkingSec: 0,
      thinkingBlocks: 0,
      responseSec: 0,
      responseBlocks: 0,
      toolArgsSec: 0,
      toolArgBlocks: 0,
      toolExecSec: 0,
      toolExecCount: 0,
      otherSec: 0,
      activeDurationSec: 0,
      outputTokens: sessionTotals.totalOutput,
      streamingSec: 0
    },
    skills: { counts: {}, totalLoads: 0, textTokensEstimate: 0 },
    tools: { counts: {}, totalCalls: 0, totalExecSec: 0, mergedExecSec: 0 },
    commands: { counts: {}, totalCommands: 0 },
    byDay
  };
}

function getCachedRecordsForHost(cacheEntries, host) {
  const prefix = `remote:${host}:`;
  const out = [];
  for (const [k, entry] of Object.entries(cacheEntries || {})) {
    if (k.startsWith(prefix) && entry?.record) {
      out.push({ ...entry.record, isRemote: true, remoteHost: host });
    }
  }
  return out;
}

async function syncRemoteSshHost({ host, force, stateDir, options, cacheEntries, childrenByRootCache, syncBudgetMs, errors }) {
  const prefix = `remote:${host}:`;
  const ttlKey = `${stateDir}|${host}`;
  const cachedRecords = getCachedRecordsForHost(cacheEntries, host);
  const lastAt = _lastRemoteSyncAt.get(ttlKey) || 0;
  if (!force && cachedRecords.length > 0 && (Date.now() - lastAt) < REMOTE_SYNC_TTL_MS) {
    return {
      host,
      ok: true,
      status: 'cached',
      count: cachedRecords.length,
      pending: 0,
      records: cachedRecords,
      cacheDirty: false
    };
  }

  let tunnel = null;
  let cacheDirty = false;
  let pending = 0;
  try {
    const probe = await probeRemoteHost(host, options);
    const hubs = Array.isArray(probe?.hubs) ? probe.hubs : [];
    const hub = hubs[0] || null;
    if (!hub || !hub.httpPort || !hub.csrfToken) {
      if (cachedRecords.length > 0) {
        return { host, ok: true, status: 'cached', count: cachedRecords.length, pending: 0, records: cachedRecords, cacheDirty: false };
      }
      const msg = `SSH ${host} 未检测到运行中的 Antigravity 服务`;
      errors.push(msg);
      return { host, ok: false, status: 'offline', count: 0, pending: 0, error: msg, records: [], cacheDirty: false };
    }

    tunnel = await openSshPortForward(host, hub.httpPort, options);
    const remoteConn = { origin: tunnel.origin, csrfToken: hub.csrfToken, source: `ssh:${host}` };
    const preloadedDiskMap = buildPreloadedDiskMap(probe.diskConversations || []);
    const summaries = await listConversationSummaries(remoteConn, {
      ...options,
      disableDiskScan: true,
      preloadedDiskMap
    });

    const hits = [];
    const toFetch = [];
    for (const item of summaries) {
      const { id, summary, fromLs, hasKnownStepCount, diskMtimeMs, diskSize } = item;
      const cKey = `${prefix}${id}`;
      const stepCount = Number(summary.stepCount ?? 0);
      const lastModifiedTime = String(summary.lastModifiedTime || summary.createdTime || '');
      const status = String(summary.status || '');
      const cached = cacheEntries[cKey];
      const isRunning = status === 'CASCADE_RUN_STATUS_RUNNING';

      const lsCacheHit = fromLs !== false &&
        cached?.lastModifiedTime === lastModifiedTime &&
        cached?.status === status &&
        (!hasKnownStepCount || cached?.stepCount === stepCount);
      const diskCacheHit = fromLs === false &&
        diskMtimeMs &&
        cached?.diskMtimeMs === diskMtimeMs &&
        cached?.diskSize === diskSize;

      if (!force && cached?.record && (lsCacheHit || diskCacheHit)) {
        hits.push({
          ...cached.record,
          isRemote: true,
          remoteHost: host,
          archived: Boolean(summary?.annotations?.archived ?? cached.record.archived),
          ...(summary?.annotations?.title ? { title: String(summary.annotations.title).trim() } : {})
        });
      } else {
        toFetch.push(item);
      }
    }

    const fetched = new Array(toFetch.length);
    const startMs = Date.now();
    let cursor = 0;
    let fetchedPass = 0;
    const concurrency = Math.min(4, toFetch.length);
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < toFetch.length) {
        if (fetchedPass > 0 && syncBudgetMs > 0 && (Date.now() - startMs) >= syncBudgetMs) break;
        const idx = cursor++;
        const { id, summary, diskMtimeMs, diskSize } = toFetch[idx];
        const cKey = `${prefix}${id}`;
        const cached = cacheEntries[cKey];
        try {
          const rec = await fetchFullConversationData(remoteConn, id, summary, {
            ...options,
            isRemote: true,
            remoteHost: host
          });
          cacheEntries[cKey] = {
            stepCount: Number(rec?.steps ?? summary.stepCount ?? 0),
            lastModifiedTime: String(rec?.lastModifiedTime || summary.lastModifiedTime || ''),
            status: String(rec?.status || summary.status || ''),
            ...(diskMtimeMs ? { diskMtimeMs, diskSize } : {}),
            record: rec
          };
          cacheDirty = true;
          fetchedPass++;
          fetched[idx] = rec;
        } catch {
          if (cached?.record) {
            fetched[idx] = { ...cached.record, isRemote: true, remoteHost: host };
          }
        }
      }
    }));

    pending += Math.max(0, toFetch.length - cursor);
    const records = [...hits, ...fetched.filter(Boolean)];
    // Preserve cached records not in the latest top 500 if any existed previously
    const seenIds = new Set(records.map(r => r.id));
    for (const oldRec of cachedRecords) {
      if (!seenIds.has(oldRec.id) && preloadedDiskMap.has(oldRec.id)) {
        records.push(oldRec);
        seenIds.add(oldRec.id);
      }
    }

    // Discover remote subagent children when ConversationService is supported
    const convSvcSupported = summaries.some(s => s.convSvcSupported);
    if (convSvcSupported && (syncBudgetMs <= 0 || (Date.now() - startMs) < syncBudgetMs)) {
      const rootCandidates = records.filter(r => !r.isSubagent && r.hasSubagentCalls);
      await runWithConcurrency(rootCandidates, 4, async rootRec => {
        const rootKey = `${prefix}${rootRec.id}`;
        const cachedChildren = childrenByRootCache[rootKey];
        let childItems = null;
        if (!force && cachedChildren && cachedChildren.lastModifiedTime === rootRec.lastModifiedTime && Array.isArray(cachedChildren.items)) {
          childItems = cachedChildren.items;
        } else {
          const got = await listAllConversationsViaService(remoteConn, {
            ...options,
            includeArchived: true,
            parentConversationId: rootRec.id
          });
          if (Array.isArray(got)) {
            childItems = got;
            childrenByRootCache[rootKey] = { lastModifiedTime: rootRec.lastModifiedTime, items: got };
            cacheDirty = true;
          }
        }
        for (const ch of Array.isArray(childItems) ? childItems : []) {
          if (!ch?.id || !UUID_RE.test(ch.id) || seenIds.has(ch.id)) continue;
          seenIds.add(ch.id);
          const chKey = `${prefix}${ch.id}`;
          const chSummary = buildSummaryFromConversationItem(ch, null);
          const cachedCh = cacheEntries[chKey];
          if (!force && cachedCh?.record && cachedCh.lastModifiedTime === String(chSummary.lastModifiedTime || '')) {
            records.push({ ...cachedCh.record, isRemote: true, remoteHost: host });
          } else {
            try {
              const chRec = await fetchFullConversationData(remoteConn, ch.id, chSummary, {
                ...options,
                isRemote: true,
                remoteHost: host
              });
              cacheEntries[chKey] = {
                stepCount: Number(chRec?.steps ?? 0),
                lastModifiedTime: String(chRec?.lastModifiedTime || chSummary.lastModifiedTime || ''),
                status: String(chRec?.status || chSummary.status || ''),
                record: chRec
              };
              cacheDirty = true;
              records.push(chRec);
            } catch {}
          }
        }
      });
    }

    _lastRemoteSyncAt.set(ttlKey, Date.now());
    return {
      host,
      ok: true,
      status: 'synced',
      count: records.length,
      pending,
      records,
      cacheDirty
    };
  } catch (err) {
    const msg = `SSH ${host} 同步失败${cachedRecords.length ? '（已使用缓存）' : ''}: ${err?.message || err}`;
    errors.push(msg);
    return {
      host,
      ok: cachedRecords.length > 0,
      status: cachedRecords.length > 0 ? 'cached-fallback' : 'error',
      count: cachedRecords.length,
      pending: 0,
      error: msg,
      records: cachedRecords,
      cacheDirty
    };
  } finally {
    if (tunnel && typeof tunnel.close === 'function') {
      try { tunnel.close(); } catch {}
    }
  }
}

function mergeLedgerAndRecords(convRecords, { stateDir, disableLedgerSync = false, skipSyncOut = false }) {
  if (disableLedgerSync) return convRecords;

  // 1) Sync OUT: persist local + direct-SSH calls & trajectory metadata into usage-ledger.json
  if (!skipSyncOut) {
    try {
      const { calls: outCalls, trajectoryMeta } = extractCallsAndMetaForLedger(convRecords);
      if (outCalls.length > 0 || Object.keys(trajectoryMeta).length > 0) {
        recordCallsToLedger(outCalls, { stateDir, trajectoryMeta });
      }
    } catch {}
  }

  // 2) Sync IN: pull calls & remote markers from usage-ledger.json (e.g. capsule SSH sessions)
  let ledger = null;
  try {
    ledger = loadLedger({ stateDir })?.data || null;
  } catch {
    ledger = null;
  }
  if (!ledger) return convRecords;

  const ledgerMetaMap = ledger.syncedTrajectories && typeof ledger.syncedTrajectories === 'object'
    ? ledger.syncedTrajectories
    : {};
  const callsByCid = new Map();
  for (const [callId, entry] of Object.entries(ledger.calls || {})) {
    if (!entry || typeof entry !== 'object') continue;
    const explicitCid = typeof entry.conversationId === 'string' && UUID_RE.test(entry.conversationId.trim())
      ? entry.conversationId.trim()
      : null;
    const m = !explicitCid ? String(callId).match(/^([a-f\d-]{36})(?:#|$)/i) : null;
    const cid = explicitCid || m?.[1] || null;
    if (!cid) continue;
    if (!callsByCid.has(cid)) callsByCid.set(cid, []);
    callsByCid.get(cid).push({ ...entry, callId });
  }

  const byId = new Map();
  for (const rec of convRecords) {
    if (!rec || !rec.id) continue;
    const meta = ledgerMetaMap[rec.id];
    const cidCalls = callsByCid.get(rec.id) || [];
    const ledgerRemote = Boolean(meta?.isRemote || cidCalls.some(c => c?.isRemote));
    const ledgerHost = String(meta?.remoteHost || cidCalls.find(c => c?.remoteHost)?.remoteHost || '').trim();
    const enriched = (!rec.isRemote && ledgerRemote)
      ? { ...rec, isRemote: true, remoteHost: rec.remoteHost || ledgerHost || 'SSH Remote' }
      : rec;
    byId.set(rec.id, enriched);
  }

  // Synthesize ledger-only sessions (e.g., capsule-recorded SSH Remote sessions when SSH direct sync isn't active)
  for (const [cid, cidCalls] of callsByCid.entries()) {
    if (byId.has(cid)) continue;
    const meta = ledgerMetaMap[cid] || null;
    const rec = buildLedgerConversationRecord(cid, cidCalls, meta);
    if (rec) byId.set(cid, rec);
  }

  return Array.from(byId.values());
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
  const rawCache = readInsightsCacheSync(cachePath);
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
      summaries = await listConversationSummaries(conn, { ...options, force });
    } catch (err) {
      const altConn = resolveLsConnection({ ...options, preferDaemon: conn.source === 'env' });
      if (altConn && (altConn.origin !== conn.origin || altConn.csrfToken !== conn.csrfToken)) {
        try {
          summaries = await listConversationSummaries(altConn, { ...options, force });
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

      const lsCacheHit = fromLs !== false &&
        cached?.lastModifiedTime === lastModifiedTime &&
        cached?.status === status &&
        (!hasKnownStepCount || cached?.stepCount === stepCount);
      const diskCacheHit = fromLs === false &&
        diskMtimeMs &&
        cached?.diskMtimeMs === diskMtimeMs &&
        cached?.diskSize === diskSize;

      if (!force && cached?.record && (lsCacheHit || diskCacheHit)) {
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
                writeInsightsCacheSync(cachePath, {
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
        let childItems = null;
        if (
          !force &&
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
          if (
            !force &&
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
        writeInsightsCacheSync(cachePath, {
          version: INSIGHTS_CACHE_VERSION,
          entries: cacheEntries,
          childrenByRoot: childrenByRootCache
        });
      } catch {}
    }
  } else if (Object.keys(cacheEntries).length > 0) {
    convRecords = Object.entries(cacheEntries)
      .filter(([k, e]) => !k.startsWith('remote:') && e?.record)
      .map(([, e]) => e.record);
  }

  // Direct SSH Remote host sync (or cached fallback when offline / within TTL)
  const configuredRemoteHosts = sanitizeRemoteSshHosts(
    options.remoteSshHosts !== undefined ? options.remoteSshHosts : settings.remoteSshHosts
  );
  const remoteSyncStatus = [];
  if (configuredRemoteHosts.length > 0) {
    const syncBudgetMs = Number.isFinite(Number(options.syncBudgetMs))
      ? Number(options.syncBudgetMs)
      : DEFAULT_SYNC_BUDGET_MS;
    const existingIds = new Set(convRecords.map(r => r.id));
    for (const host of configuredRemoteHosts) {
      const res = await syncRemoteSshHost({
        host,
        force,
        stateDir,
        options,
        cacheEntries,
        childrenByRootCache,
        syncBudgetMs,
        errors
      });
      if (res.cacheDirty) cacheDirty = true;
      pendingCount += Number(res.pending || 0);
      remoteSyncStatus.push({
        host: res.host,
        ok: res.ok,
        status: res.status,
        count: res.count,
        error: res.error || null
      });
      for (const rRec of res.records || []) {
        if (!rRec || !rRec.id) continue;
        if (existingIds.has(rRec.id)) {
          // Prefer SSH remote attribution when the remote record is fresher or already tracked remotely
          const idx = convRecords.findIndex(x => x.id === rRec.id);
          if (idx !== -1 && (Date.parse(rRec.lastModifiedTime || '') || 0) >= (Date.parse(convRecords[idx].lastModifiedTime || '') || 0)) {
            convRecords[idx] = rRec;
          }
        } else {
          existingIds.add(rRec.id);
          convRecords.push(rRec);
        }
      }
    }
    if (cacheDirty) {
      try {
        writeInsightsCacheSync(cachePath, {
          version: INSIGHTS_CACHE_VERSION,
          entries: cacheEntries,
          childrenByRoot: childrenByRootCache
        });
      } catch {}
    }
  }

  // Bidirectional sync with usage-ledger.json (local + capsule SSH Remote sessions)
  const skipLedgerSyncOut = !cacheDirty && !force && !configuredRemoteHosts.length && _ledgerSyncedOnce.has(stateDir);
  convRecords = mergeLedgerAndRecords(convRecords, {
    stateDir,
    disableLedgerSync: options.disableLedgerSync === true,
    skipSyncOut: skipLedgerSyncOut
  });
  if (options.disableLedgerSync !== true) {
    _ledgerSyncedOnce.add(stateDir);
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

  const { overview, dataset: overviewDataset } = buildOverviewAndDataset(convRecords, {
    range,
    dateFilter,
    externalCalls
  });

  const activeConversationId = pickActiveConversationId(
    overview.conversations,
    args.conversationId,
    options.defaultConversationId || env.ANTIGRAVITY_CONVERSATION_ID
  );

  const ok = Boolean((conn || convRecords.length > 0) && errors.every(e => !e.includes('Language Server')));
  const availableSshHosts = listSshConfigHosts(options);
  const payload = {
    ok,
    version: PROJECT_VERSION,
    lsSource: conn?.source || null,
    activeConversationId,
    availableSshHosts,
    remoteSyncStatus,
    syncStatus: {
      total: summaries.length,
      loaded: convRecords.length,
      pending: pendingCount
    },
    overview,
    overviewDataset,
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

function buildFallbackDetailScan(cid, cachedRecord, ledgerData) {
  const recFromCache = cachedRecord || null;
  let recFromLedger = null;
  if (!recFromCache && ledgerData?.calls) {
    const cidCalls = [];
    for (const [callId, entry] of Object.entries(ledgerData.calls)) {
      if (!entry || typeof entry !== 'object') continue;
      const entryCid = typeof entry.conversationId === 'string' ? entry.conversationId.trim().toLowerCase() : '';
      const matchedByPrefix = String(callId).toLowerCase().startsWith(cid.toLowerCase()) &&
        (!String(callId).slice(cid.length) || String(callId).slice(cid.length).startsWith('#'));
      if (entryCid === cid.toLowerCase() || matchedByPrefix) {
        cidCalls.push({ ...entry, callId });
      }
    }
    const meta = ledgerData.syncedTrajectories?.[cid] || null;
    recFromLedger = buildLedgerConversationRecord(cid, cidCalls, meta);
  }
  const rec = recFromCache || recFromLedger;
  if (!rec) return null;

  const calls = [];
  for (const bucket of Object.values(rec.byDay || {})) {
    for (const c of bucket?.calls || []) calls.push(c);
  }
  const sessionModels = summarizeModelUsage(calls);
  const sessionCache = summarizeCacheReadStats(calls);
  const lastCall = calls[calls.length - 1] || null;
  const ctx = rec.latestContext || (lastCall ? {
    used: (lastCall.totalInput || 0) + (lastCall.outputTokens || 0),
    budget: null,
    percent: null,
    model: lastCall.model || '',
    status: 'settled',
    cacheHitRate: sessionCache.cacheReadPct
  } : null);

  return {
    version: PROJECT_VERSION,
    conversation: cid,
    title: rec.title,
    isRemote: Boolean(rec.isRemote),
    remoteHost: rec.remoteHost || '',
    fromLedger: Boolean(rec.fromLedger),
    cascadeStatus: rec.status || 'CASCADE_RUN_STATUS_IDLE',
    lastModifiedTime: rec.lastModifiedTime || '',
    latest: ctx,
    sessionSpeed: { avgTps: null, count: 0 },
    sessionCache: {
      ...sessionCache,
      totalInput: rec.totals?.totalInput || sessionCache.totalInput || 0
    },
    sessionTotals: rec.totals,
    sessionModels,
    recentCalls: calls.slice(-6).reverse().map(c => ({
      totalInput: c.totalInput,
      cacheReadPct: c.totalInput > 0 && c.cacheReadTokens != null ? (c.cacheReadTokens / c.totalInput) * 100 : null,
      outputTokens: c.outputTokens,
      ttftSec: null,
      streamingTps: null
    })),
    scannedAt: Date.now()
  };
}

async function fetchConversationDetail(conversationId, options = {}) {
  const cid = String(conversationId || '').trim();
  if (!UUID_RE.test(cid)) {
    throw new Error('无效的对话 UUID');
  }
  const stateDir = resolveStateDir(options);
  const settings = getInsightsUiSettings({ stateDir });
  let conn = resolveLsConnection(options);
  const refreshAuth = async () => {
    const fresh = resolveLsConnection({ ...options, preferDaemon: true }) || resolveLsConnection(options);
    if (fresh) conn = fresh;
    return fresh;
  };

  const cachePath = path.join(stateDir, 'insights-cache.json');
  const rawCache = readInsightsCacheSync(cachePath);
  const entries = rawCache?.version === INSIGHTS_CACHE_VERSION && rawCache?.entries ? rawCache.entries : {};
  let cachedRec = entries[cid]?.record || null;
  if (!cachedRec) {
    for (const [k, entry] of Object.entries(entries)) {
      if (k.startsWith('remote:') && k.endsWith(`:${cid}`) && entry?.record) {
        cachedRec = { ...entry.record, isRemote: true };
        break;
      }
    }
  }
  let ledgerData = null;
  try { ledgerData = loadLedger({ stateDir })?.data || null; } catch {}

  let scan = null;
  let localErr = null;
  if (conn) {
    try {
      scan = await collect(conn.origin, cid, {
        csrfToken: conn.csrfToken,
        refreshAuth,
        force: true,
        stateDir
      });
    } catch (err) {
      localErr = err;
    }
  }

  if (!scan) {
    scan = buildFallbackDetailScan(cid, cachedRec, ledgerData);
    if (!scan) {
      throw localErr || new Error('未检测到运行中的 Antigravity Language Server');
    }
  } else {
    const ledgerRemoteMeta = ledgerData?.syncedTrajectories?.[cid];
    if (cachedRec?.isRemote || ledgerRemoteMeta?.isRemote) {
      scan = {
        ...scan,
        isRemote: true,
        remoteHost: cachedRec?.remoteHost || ledgerRemoteMeta?.remoteHost || 'SSH Remote'
      };
    }
  }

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
  if (
    args.currency !== undefined ||
    args.usdToCny !== undefined ||
    args.autoRefresh !== undefined ||
    args.remoteSshHosts !== undefined
  ) {
    saveInsightsUiSettings(args, { stateDir });
  }
  return {
    ok: true,
    settings: getInsightsUiSettings({ stateDir })
  };
}

function clearCachesForTest() {
  _lastRemoteSyncAt.clear();
  _insightsCacheMem.clear();
  _convSvcCache.clear();
  _ledgerSyncedOnce.clear();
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
  updateSettingsFromApp,
  clearCachesForTest
};
