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
  aggregateFromCompactDataset,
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
const INSIGHTS_CACHE_VERSION = 7;
const DEFAULT_SYNC_BUDGET_MS = 12000;
const REMOTE_SYNC_TTL_MS = 60 * 1000;
const CONV_SVC_TTL_MS = 5 * 60 * 1000;
const RUNNING_CACHE_TTL_MS = 4000;
const LS_TRAJ_TTL_MS = 20000;
const DISK_SCAN_TTL_MS = 5000;
const DEFAULT_MAX_CONVERSATIONS = 2000;
const CACHE_FLUSH_DEBOUNCE_MS = 1200;
const _lastRemoteSyncAt = new Map();
const _insightsCacheMem = new Map();
const _convSvcCache = new Map();
const _ledgerSyncedOnce = new Set();
const _pbtxtCache = new Map();
const _sqliteSummariesCache = new Map();
const _diskScanMemo = new Map();
const _lsTrajectoriesCache = new Map();
const _rawTrajectoryMemo = new Map();
const _ledgerIndexMemo = new Map();
const _datasetMemo = new Map();
const _cacheRevByStateDir = new Map();
const _pendingCacheWrites = new Map();
let _beforeExitRegistered = false;
const DEFAULT_INSIGHTS_UI_SETTINGS = {
  currency: 'CNY',
  usdToCny: 7.25,
  autoRefresh: true,
  remoteSshHosts: []
};
const _httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const _httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, rejectUnauthorized: false });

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

function dehydrateCallForDisk(c) {
  if (!c || typeof c !== 'object') return c;
  if (Array.isArray(c)) return c;
  return [
    c.callId || '',
    c.model || '',
    Math.max(0, Number(c.inputTokens || 0) || 0),
    Math.max(0, Number(c.cacheWriteTokens || 0) || 0),
    Math.max(0, Number(c.cacheReadTokens || 0) || 0),
    Math.max(0, Number(c.outputTokens || 0) || 0),
    Math.max(0, Number(c.thinkingTokens || 0) || 0),
    c.priced && c.costUsd !== null && c.costUsd !== undefined ? Number(c.costUsd) : null,
    c.isExternal ? 1 : 0,
    c.source || null
  ];
}

function hydrateCallFromDisk(raw, dk) {
  if (!raw) return null;
  if (!Array.isArray(raw)) return raw;
  const inputTokens = Number(raw[2] || 0);
  const cacheWriteTokens = Number(raw[3] || 0);
  const cacheReadTokens = Number(raw[4] || 0);
  const outputTokens = Number(raw[5] || 0);
  const thinkingTokens = Number(raw[6] || 0);
  const totalInput = inputTokens + cacheWriteTokens + cacheReadTokens;
  const uncachedInput = inputTokens + cacheWriteTokens;
  const totalTokens = totalInput + outputTokens;
  const costUsd = raw[7] !== null && raw[7] !== undefined ? Number(raw[7]) : null;
  return {
    callId: String(raw[0] || ''),
    model: String(raw[1] || ''),
    isExternal: Boolean(raw[8]),
    source: raw[9] || null,
    inputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    totalInput,
    uncachedInput,
    outputTokens,
    thinkingTokens,
    responseTokens: Math.max(0, outputTokens - thinkingTokens),
    totalTokens,
    hasInputCacheFields: totalInput > 0,
    dateKey: dk,
    costUsd,
    priced: costUsd !== null
  };
}

function dehydrateRecordForDisk(rec) {
  if (!rec || typeof rec !== 'object' || !rec.byDay) return rec;
  const compactByDay = {};
  for (const [dk, b] of Object.entries(rec.byDay)) {
    if (!b || typeof b !== 'object') continue;
    compactByDay[dk] = {
      ...b,
      calls: Array.isArray(b.calls) ? b.calls.map(dehydrateCallForDisk) : []
    };
  }
  return { ...rec, byDay: compactByDay };
}

function hydrateCacheDataInPlace(data) {
  if (!data || typeof data !== 'object' || !data.entries || typeof data.entries !== 'object') return data;
  for (const entry of Object.values(data.entries)) {
    const rec = entry?.record;
    if (!rec?.byDay || typeof rec.byDay !== 'object') continue;
    for (const [dk, b] of Object.entries(rec.byDay)) {
      if (Array.isArray(b?.calls) && b.calls.length && Array.isArray(b.calls[0])) {
        b.calls = b.calls.map(c => hydrateCallFromDisk(c, dk)).filter(Boolean);
      }
    }
  }
  return data;
}

function dehydrateCacheDataForDisk(data) {
  const entriesOut = {};
  for (const [k, entry] of Object.entries(data?.entries || {})) {
    if (!entry || typeof entry !== 'object') continue;
    entriesOut[k] = entry.record
      ? { ...entry, record: dehydrateRecordForDisk(entry.record) }
      : entry;
  }
  return {
    version: data?.version ?? INSIGHTS_CACHE_VERSION,
    entries: entriesOut,
    childrenByRoot: data?.childrenByRoot || {}
  };
}

function readInsightsCacheSync(cachePath) {
  const fallback = { version: INSIGHTS_CACHE_VERSION, entries: {}, childrenByRoot: {} };
  try {
    const mem = _insightsCacheMem.get(cachePath);
    if (mem?.dirty && mem.data) {
      return mem.data;
    }
    if (!fs.existsSync(cachePath)) return fallback;
    const st = fs.statSync(cachePath);
    if (mem && mem.mtimeMs === st.mtimeMs && mem.size === st.size && mem.data) {
      return mem.data;
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    _insightsCacheMem.set(cachePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed, dirty: false });
    return parsed;
  } catch {
    return fallback;
  }
}

async function readInsightsCacheAsync(cachePath) {
  const fallback = { version: INSIGHTS_CACHE_VERSION, entries: {}, childrenByRoot: {} };
  try {
    const mem = _insightsCacheMem.get(cachePath);
    if (mem?.dirty && mem.data) {
      return mem.data;
    }
    const st = await fs.promises.stat(cachePath);
    if (mem && mem.mtimeMs === st.mtimeMs && mem.size === st.size && mem.data) {
      return mem.data;
    }
    const raw = await fs.promises.readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    _insightsCacheMem.set(cachePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed, dirty: false });
    return parsed;
  } catch {
    return fallback;
  }
}

function writeInsightsCacheSync(cachePath, data) {
  const pending = _pendingCacheWrites.get(cachePath);
  if (pending?.timer) {
    clearTimeout(pending.timer);
    _pendingCacheWrites.delete(cachePath);
  }
  const diskData = dehydrateCacheDataForDisk(data);
  writeJsonAtomicSync(cachePath, diskData);
  try {
    const st = fs.statSync(cachePath);
    _insightsCacheMem.set(cachePath, { mtimeMs: st.mtimeMs, size: st.size, data, dirty: false });
  } catch {}
}

function flushAllPendingCacheWritesSync() {
  for (const [cachePath, pending] of _pendingCacheWrites.entries()) {
    if (pending?.timer) clearTimeout(pending.timer);
    _pendingCacheWrites.delete(cachePath);
    if (pending?.data) {
      try {
        writeInsightsCacheSync(cachePath, pending.data);
      } catch {}
    }
  }
}

function scheduleInsightsCacheWrite(cachePath, data, options = {}) {
  _insightsCacheMem.set(cachePath, { mtimeMs: -1, size: -1, data, dirty: true });
  const forceSync = Boolean(process.env.NODE_TEST_CONTEXT) || options?.syncCacheWrite === true;
  if (forceSync) {
    try {
      writeInsightsCacheSync(cachePath, data);
    } catch {}
    return;
  }
  if (!_beforeExitRegistered) {
    _beforeExitRegistered = true;
    process.once('beforeExit', flushAllPendingCacheWritesSync);
  }
  const prev = _pendingCacheWrites.get(cachePath);
  if (prev?.timer) clearTimeout(prev.timer);
  const timer = setTimeout(async () => {
    const entry = _pendingCacheWrites.get(cachePath);
    _pendingCacheWrites.delete(cachePath);
    const snapshot = entry?.data || data;
    try {
      const jsonStr = JSON.stringify(dehydrateCacheDataForDisk(snapshot));
      const dir = path.dirname(cachePath);
      await fs.promises.mkdir(dir, { recursive: true });
      const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await fs.promises.writeFile(tmp, jsonStr, 'utf8');
        await fs.promises.rename(tmp, cachePath);
        try {
          const st = await fs.promises.stat(cachePath);
          const curMem = _insightsCacheMem.get(cachePath);
          if (curMem?.data === snapshot) {
            _insightsCacheMem.set(cachePath, { mtimeMs: st.mtimeMs, size: st.size, data: snapshot, dirty: false });
          }
        } catch {}
      } catch (err) {
        try { await fs.promises.unlink(tmp); } catch {}
        throw err;
      }
    } catch {}
  }, CACHE_FLUSH_DEBOUNCE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  _pendingCacheWrites.set(cachePath, { timer, data });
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
    const st = fs.statSync(filePath);
    const cached = _pbtxtCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.data;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const titleMatch = raw.match(/\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/);
    const title = titleMatch ? parseProtoJsonString(titleMatch[1]).trim() : '';
    const archived = /\barchived\s*:\s*true\b/.test(raw);
    const planExecute = /\bplan_execute\s*:\s*true\b/.test(raw);
    const sideQuestionCascadeIds = [];
    const seenSq = new Set();
    const sqRe = /(?:^|\s)side_question_cascade_ids\s*:\s*"([a-f\d-]{36})"/gi;
    let sqMatch;
    while ((sqMatch = sqRe.exec(raw)) !== null) {
      const sqId = sqMatch[1].trim();
      if (sqId && !seenSq.has(sqId)) {
        seenSq.add(sqId);
        sideQuestionCascadeIds.push(sqId);
      }
    }
    const parsed = {
      title,
      archived,
      ...(planExecute ? { planExecute: true } : {}),
      ...(sideQuestionCascadeIds.length ? { sideQuestionCascadeIds } : {})
    };
    _pbtxtCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
    return parsed;
  } catch {
    return null;
  }
}

function getFileSig(p) {
  try {
    const st = fs.statSync(p);
    return `${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    return '0:0';
  }
}

function getFileSizeSig(p) {
  try {
    const st = fs.statSync(p);
    return String(st.size);
  } catch {
    return '0';
  }
}

function readSqliteConversationSummaries(summariesDbPath) {
  const result = new Map();
  if (!summariesDbPath || !fs.existsSync(summariesDbPath)) return result;
  const sig = `${getFileSig(summariesDbPath)}|${getFileSizeSig(`${summariesDbPath}-wal`)}`;
  const cached = _sqliteSummariesCache.get(summariesDbPath);
  if (cached && cached.sig === sig) {
    return cached.map;
  }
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
    _sqliteSummariesCache.set(summariesDbPath, { sig, map: result });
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

function computeWalPathsSig(walPaths) {
  if (!walPaths || !walPaths.length) return '';
  const parts = [];
  for (const wp of walPaths) {
    parts.push(`${wp}=${getFileSizeSig(wp)}`);
  }
  return parts.join('|');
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

  const scanKey = `${conversationsDir}|${annotationsDir}|${summariesDbPath}`;
  const nowMs = Date.now();
  const dirSig = getFileSig(conversationsDir);
  const annDirSig = getFileSig(annotationsDir);
  const dbSig = `${getFileSig(summariesDbPath)}|${getFileSizeSig(`${summariesDbPath}-wal`)}`;

  if (!options.force) {
    const memo = _diskScanMemo.get(scanKey);
    if (
      memo &&
      memo.map.size > 30 &&
      (nowMs - memo.at) < DISK_SCAN_TTL_MS &&
      memo.dirSig === dirSig &&
      memo.annDirSig === annDirSig &&
      memo.dbSig === dbSig &&
      computeWalPathsSig(memo.walPaths) === memo.walSig
    ) {
      return memo.map;
    }
  }

  let files = [];
  try {
    if (!fs.existsSync(conversationsDir)) return out;
    files = fs.readdirSync(conversationsDir);
  } catch {
    return out;
  }

  // Prefer .db over .pb per conversation UUID, and map companion .db-wal files
  const fileMap = new Map();
  const walNameMap = new Map();
  for (const fname of files) {
    const str = String(fname || '');
    const m = str.match(/^([a-f\d-]{36})\.(db|pb)$/i);
    if (m) {
      const id = m[1];
      const ext = m[2].toLowerCase();
      const prev = fileMap.get(id);
      if (!prev || (prev.ext !== 'db' && ext === 'db')) {
        fileMap.set(id, { ext, fullPath: path.join(conversationsDir, fname) });
      }
      continue;
    }
    const wm = str.match(/^([a-f\d-]{36})\.db-wal$/i);
    if (wm) {
      walNameMap.set(wm[1], path.join(conversationsDir, fname));
    }
  }

  let annFiles = null;
  try {
    if (fs.existsSync(annotationsDir)) {
      annFiles = new Set(fs.readdirSync(annotationsDir));
    }
  } catch {}

  const sqliteMap = fileMap.size > 0 ? readSqliteConversationSummaries(summariesDbPath) : new Map();
  const walPaths = [];

  for (const [id, info] of fileMap.entries()) {
    try {
      const st = fs.statSync(info.fullPath);
      if (!st.isFile() || st.size <= 0) continue;
      let diskMtimeMs = Math.round(st.mtimeMs);
      let diskSize = st.size;
      if (info.ext === 'db' && walNameMap.has(id)) {
        const walPath = walNameMap.get(id);
        try {
          const walSt = fs.statSync(walPath);
          if (walSt.isFile() && walSt.size > 0) {
            diskMtimeMs = Math.max(diskMtimeMs, Math.round(walSt.mtimeMs));
            diskSize += walSt.size;
            walPaths.push(walPath);
          }
        } catch {}
      }
      const annotation = (!annFiles || annFiles.has(`${id}.pbtxt`))
        ? readAnnotationPbtxt(annotationsDir, id)
        : null;
      out.set(id, {
        id,
        diskMtimeMs,
        diskSize,
        sqliteMeta: sqliteMap.get(id) || null,
        annotation
      });
    } catch {}
  }

  _diskScanMemo.set(scanKey, {
    at: nowMs,
    dirSig,
    annDirSig,
    dbSig,
    walPaths,
    walSig: computeWalPathsSig(walPaths),
    map: out
  });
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
  const maxPages = 25;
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

function stripConvItemForCache(c) {
  if (!c || typeof c !== 'object') return c;
  return {
    id: c.id,
    metadata: c.metadata ? {
      createTime: c.metadata.createTime,
      projectId: c.metadata.projectId,
      parentConversationId: c.metadata.parentConversationId,
      rootConversationId: c.metadata.rootConversationId
    } : undefined,
    annotations: c.annotations ? {
      archived: c.annotations.archived,
      title: c.annotations.title,
      sideQuestionCascadeIds: c.annotations.sideQuestionCascadeIds,
      planExecute: c.annotations.planExecute
    } : undefined,
    state: c.state ? {
      runState: c.state.runState,
      updateTime: c.state.updateTime,
      summary: c.state.summary
    } : undefined
  };
}

function getDiskWatchSignature(options = {}, diskMap = null) {
  if (!diskMap || diskMap.size === 0) return '';
  const agDir = options.antigravityDir
    ? path.resolve(String(options.antigravityDir))
    : path.join(os.homedir(), '.gemini', 'antigravity');
  const conversationsDir = options.conversationsDir
    ? path.resolve(String(options.conversationsDir))
    : path.join(agDir, 'conversations');
  const summariesDbPath = options.summariesDbPath
    ? path.resolve(String(options.summariesDbPath))
    : path.join(agDir, 'conversation_summaries.db');
  const scanKey = `${conversationsDir}|${options.annotationsDir ? path.resolve(String(options.annotationsDir)) : path.join(agDir, 'annotations')}|${summariesDbPath}`;
  const memo = _diskScanMemo.get(scanKey);
  const walSig = memo ? computeWalPathsSig(memo.walPaths) : '';
  return `${getFileSig(conversationsDir)}|${getFileSig(summariesDbPath)}|${getFileSizeSig(`${summariesDbPath}-wal`)}|${walSig}`;
}

async function listConversationSummaries(conn, options = {}) {
  const diskMap = options.preloadedDiskMap instanceof Map
    ? options.preloadedDiskMap
    : discoverDiskConversations(options);
  const diskHasRichMetadata = diskMap.size > 0 && Array.from(diskMap.values()).some(d => d.sqliteMeta || d.annotation);
  const skipTopConvSvc = diskHasRichMetadata && !options.forceConvSvc && !options.parentConversationId;

  const svcCacheKey = `${conn.origin}|${options.includeArchived ? '1' : '0'}`;
  const cachedSvc = !options.force && !options.disableConvSvcCache && !options.parentConversationId
    ? _convSvcCache.get(svcCacheKey)
    : null;
  const svcFresh = Boolean(cachedSvc && (Date.now() - cachedSvc.at) < CONV_SVC_TTL_MS);

  const lsTrajCacheKey = `${conn.origin}|${options.conversationsDir || options.antigravityDir || 'default'}`;
  const lsTrajTtlMs = Number.isFinite(Number(options.lsTrajTtlMs)) ? Number(options.lsTrajTtlMs) : LS_TRAJ_TTL_MS;
  const diskWatchSig = diskHasRichMetadata ? getDiskWatchSignature(options, diskMap) : '';
  const cachedLsTraj = (!options.force && !options.disableLsTrajCache && diskHasRichMetadata && diskMap.size > 30)
    ? _lsTrajectoriesCache.get(lsTrajCacheKey)
    : null;
  const lsTrajFresh = Boolean(
    cachedLsTraj &&
    (Date.now() - cachedLsTraj.at) < lsTrajTtlMs &&
    cachedLsTraj.diskWatchSig === diskWatchSig
  );

  const trajRpcPromise = lsTrajFresh
    ? Promise.resolve(cachedLsTraj.raw)
    : (options.prefetchedTrajPromise || callLsMethod(conn, 'GetAllCascadeTrajectories', {}, options)).then(res => {
        if (diskHasRichMetadata && diskMap.size > 30 && !options.disableLsTrajCache && res) {
          _lsTrajectoriesCache.set(lsTrajCacheKey, { at: Date.now(), diskWatchSig, raw: res });
        }
        return res;
      });

  const [raw, convSvcList] = await Promise.all([
    trajRpcPromise,
    skipTopConvSvc
      ? Promise.resolve(null)
      : (svcFresh
          ? Promise.resolve(cachedSvc.list)
          : listAllConversationsViaService(conn, options).then(list => {
              if (!options.parentConversationId && !options.disableConvSvcCache && list !== undefined) {
                _convSvcCache.set(svcCacheKey, { at: Date.now(), list });
              }
              return list;
            }))
  ]);
  const summaries = raw?.trajectorySummaries && typeof raw.trajectorySummaries === 'object'
    ? raw.trajectorySummaries
    : {};
  const byId = new Map();

  for (const [id, s] of Object.entries(summaries)) {
    if (!UUID_RE.test(id) || !s || typeof s !== 'object') continue;
    const disk = diskMap.get(id) || null;
    const diskAnn = disk?.annotation || null;
    const hasDiskAnnFields = Boolean(
      diskAnn && (
        diskAnn.title ||
        diskAnn.archived ||
        diskAnn.planExecute ||
        diskAnn.sideQuestionCascadeIds?.length
      )
    );
    const mergedAnn = hasDiskAnnFields
      ? {
          ...(s.annotations || {}),
          ...(s.annotations?.title ? {} : (diskAnn.title ? { title: diskAnn.title } : {})),
          ...(s.annotations?.archived !== undefined ? {} : (diskAnn.archived ? { archived: true } : {})),
          ...(diskAnn.planExecute ? { planExecute: true } : {}),
          ...(diskAnn.sideQuestionCascadeIds?.length ? { sideQuestionCascadeIds: diskAnn.sideQuestionCascadeIds } : {})
        }
      : s.annotations;
    const sq = lsTrajFresh ? disk?.sqliteMeta : null;
    const effectiveStepCount = sq && Number(sq.stepCount) > Number(s.stepCount ?? 0)
      ? Number(sq.stepCount)
      : s.stepCount;
    const effectiveStatus = sq?.status || s.status;
    const lastModifiedTime = String(
      (sq?.lastModifiedTime && (Date.parse(sq.lastModifiedTime) || 0) > (Date.parse(s.lastModifiedTime || '') || 0))
        ? sq.lastModifiedTime
        : (s.lastModifiedTime || s.createdTime || '')
    );
    const mtimeMs = Date.parse(lastModifiedTime) || disk?.diskMtimeMs || 0;
    byId.set(id, {
      id,
      fromLs: true,
      hasKnownStepCount: effectiveStepCount !== undefined && effectiveStepCount !== null,
      diskMtimeMs: disk?.diskMtimeMs || null,
      diskSize: disk?.diskSize || null,
      summary: {
        ...s,
        ...(effectiveStepCount !== undefined ? { stepCount: effectiveStepCount } : {}),
        ...(effectiveStatus ? { status: effectiveStatus } : {}),
        lastModifiedTime,
        ...(mergedAnn ? { annotations: mergedAnn } : {}),
        trajectoryId: id
      },
      mtimeMs
    });
  }

  const convSvcSupported = skipTopConvSvc ? false : Array.isArray(convSvcList);
  if (Array.isArray(convSvcList)) {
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
        ...((ann.title || ann.archived || ann.planExecute || ann.sideQuestionCascadeIds?.length) ? {
          annotations: {
            ...(ann.title ? { title: ann.title } : {}),
            ...(ann.archived ? { archived: true } : {}),
            ...(ann.planExecute ? { planExecute: true } : {}),
            ...(ann.sideQuestionCascadeIds?.length ? { sideQuestionCascadeIds: ann.sideQuestionCascadeIds } : {})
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

  const maxConvs = Number.isFinite(Number(options.maxConversations)) && Number(options.maxConversations) > 0
    ? Number(options.maxConversations)
    : DEFAULT_MAX_CONVERSATIONS;
  const list = Array.from(byId.values()).map(item => ({ ...item, convSvcSupported }));
  list.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return list.slice(0, maxConvs);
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

function setRawTrajectoryMemo(key, value) {
  if (_rawTrajectoryMemo.has(key)) _rawTrajectoryMemo.delete(key);
  _rawTrajectoryMemo.set(key, value);
  while (_rawTrajectoryMemo.size > 16) {
    const oldestKey = _rawTrajectoryMemo.keys().next().value;
    if (oldestKey === undefined) break;
    _rawTrajectoryMemo.delete(oldestKey);
  }
}

async function fetchFullConversationData(conn, id, summary, options = {}) {
  const memoKey = `${conn.origin}|${id}`;
  const memo = !options.hardRefresh ? _rawTrajectoryMemo.get(memoKey) : null;

  let steps = null;
  let gmRows = null;
  let headStatus = summary?.status || null;
  let headMod = summary?.lastModifiedTime || null;
  let headTm = null;

  if (
    memo &&
    Array.isArray(memo.steps) &&
    Array.isArray(memo.gmRows) &&
    memo.steps.length > 0 &&
    memo.gmRows.length > 0 &&
    (summary?.stepCount == null || Number(summary.stepCount) >= memo.steps.length)
  ) {
    const stepStart = Math.max(0, memo.steps.length - 2);
    const gmStart = Math.max(0, memo.gmRows.length - 2);
    try {
      const [stPage, gmPage] = await Promise.all([
        callLsMethod(conn, 'GetCascadeTrajectorySteps', {
          cascadeId: id,
          stepOffset: stepStart,
          trajectoryVerbosity: 1
        }, options),
        callLsMethod(conn, 'GetCascadeTrajectoryGeneratorMetadata', {
          cascadeId: id,
          generatorMetadataOffset: gmStart,
          includeMessages: false
        }, options)
      ]);
      if (Array.isArray(stPage?.steps) && Array.isArray(gmPage?.generatorMetadata)) {
        const tailSteps = stPage.steps.slice();
        while (Number(summary?.stepCount || 0) > (stepStart + tailSteps.length)) {
          const prevLen = tailSteps.length;
          const nextPage = await callLsMethod(conn, 'GetCascadeTrajectorySteps', {
            cascadeId: id,
            stepOffset: stepStart + tailSteps.length,
            trajectoryVerbosity: 1
          }, options);
          const batch = Array.isArray(nextPage?.steps) ? nextPage.steps : [];
          if (!batch.length) break;
          tailSteps.push(...batch);
          if (tailSteps.length <= prevLen) break;
        }
        const tailGm = gmPage.generatorMetadata.slice();
        const combinedStepsLen = stepStart + tailSteps.length;
        const combinedGmLen = gmStart + tailGm.length;
        if (combinedStepsLen >= memo.steps.length && combinedGmLen >= memo.gmRows.length) {
          steps = [...memo.steps.slice(0, stepStart), ...tailSteps];
          gmRows = [...memo.gmRows.slice(0, gmStart), ...tailGm];
          headTm = memo.trajectoryMetadata || null;
        }
      }
    } catch {}
  }

  if (!steps || !gmRows) {
    const head = await callLsMethod(conn, 'GetCascadeTrajectory', {
      cascadeId: id,
      trajectoryVerbosity: 1
    }, options);

    const trajectory = head?.trajectory || {};
    steps = Array.isArray(trajectory.steps) ? trajectory.steps.slice() : [];
    gmRows = Array.isArray(trajectory.generatorMetadata) ? trajectory.generatorMetadata.slice() : [];
    headStatus = head?.status || headStatus;
    headMod = head?.lastModifiedTime || headMod;
    headTm = head?.trajectory?.metadata || null;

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
  }

  if (headStatus === 'CASCADE_RUN_STATUS_RUNNING' || memo) {
    setRawTrajectoryMemo(memoKey, {
      steps,
      gmRows,
      trajectoryMetadata: headTm
    });
  }

  const mergedTm = (summary?.trajectoryMetadata || headTm)
    ? { ...(summary?.trajectoryMetadata || {}), ...(headTm || {}) }
    : undefined;

  return computeConversationInsights(
    {
      ...summary,
      ...(mergedTm ? { trajectoryMetadata: mergedTm } : {}),
      status: headStatus || summary?.status,
      lastModifiedTime: headMod || summary?.lastModifiedTime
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
      for (const rawC of Array.isArray(bucket?.calls) ? bucket.calls : []) {
        const c = Array.isArray(rawC) ? hydrateCallFromDisk(rawC, dk) : rawC;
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
        steps: 0,
        timing: {
          waitSec: 0, modelCalls: 0,
          thinkingSec: 0, thinkingBlocks: 0,
          responseSec: 0, responseBlocks: 0,
          toolArgsSec: 0, toolArgBlocks: 0,
          toolExecSec: 0, toolExecCount: 0,
          otherSec: 0, activeDurationSec: 0,
          outputTokens: 0, streamingSec: 0
        },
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
    dm.timing.modelCalls += 1;
    dm.timing.outputTokens += outputTokens;
    if (costInfo.priced && costInfo.costUsd !== null) {
      dm.costUsd += costInfo.costUsd;
      dm.pricedCalls += 1;
    }
    dm.calls.push(enriched);
  }
  const ledgerDayKeys = Object.keys(byDay).sort();
  if (ledgerDayKeys.length > 0) {
    byDay[ledgerDayKeys[ledgerDayKeys.length - 1]].steps = Number(trajMeta?.stepCount || enrichedCalls.length);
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

function canReuseCachedRecord(cached, item, { nowMs, force, hardRefresh, runningCacheTtlMs }) {
  if (hardRefresh || !cached?.record) return false;
  const { summary, fromLs, hasKnownStepCount, diskMtimeMs, diskSize, isSideQuestion } = item;
  const stepCount = Number(summary.stepCount ?? 0);
  const lastModifiedTime = String(summary.lastModifiedTime || summary.createdTime || '');
  const status = String(summary.status || '');
  const isRunningOrWasRunning = status === 'CASCADE_RUN_STATUS_RUNNING' || cached?.status === 'CASCADE_RUN_STATUS_RUNNING';

  const diskChanged = fromLs !== false
    ? Boolean(diskSize && cached?.diskSize && cached.diskSize !== diskSize)
    : Boolean(diskMtimeMs && cached?.diskMtimeMs && (cached.diskMtimeMs !== diskMtimeMs || cached.diskSize !== diskSize));
  if (diskChanged) return false;

  const runningFresh = !isRunningOrWasRunning || (
    !force &&
    Number.isFinite(cached?.cachedAt) &&
    (nowMs - cached.cachedAt) < runningCacheTtlMs
  );
  if (!runningFresh) return false;

  if (isSideQuestion && !lastModifiedTime) {
    if (diskMtimeMs && cached?.diskMtimeMs) {
      return cached.diskMtimeMs === diskMtimeMs && cached.diskSize === diskSize;
    }
    return !force;
  }

  const modMatches = cached?.lastModifiedTime === lastModifiedTime ||
    Boolean(cached?.summaryLastModifiedTime && cached.summaryLastModifiedTime === lastModifiedTime);
  const statusMatches = cached?.status === status ||
    Boolean(cached?.summaryStatus && cached.summaryStatus === status);

  const lsCacheHit = fromLs !== false &&
    modMatches &&
    statusMatches &&
    (!hasKnownStepCount || cached?.stepCount === stepCount);
  const diskCacheHit = fromLs === false &&
    diskMtimeMs &&
    cached?.diskMtimeMs === diskMtimeMs &&
    cached?.diskSize === diskSize;

  return Boolean(lsCacheHit || diskCacheHit);
}

function getChildItemsSignature(items) {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items
    .map(c => `${c?.id || ''}:${c?.state?.runState || ''}:${c?.state?.updateTime || ''}`)
    .sort()
    .join('|');
}

function shouldReuseChildrenCache(cachedChildren, parentRec, { force, hardRefresh, nowMs = Date.now(), runningCacheTtlMs = RUNNING_CACHE_TTL_MS }) {
  if (hardRefresh || !cachedChildren || !Array.isArray(cachedChildren.items)) return false;
  if (force && parentRec._refetched) return false;
  const isRunningParent = parentRec.status === 'CASCADE_RUN_STATUS_RUNNING';
  const hasRunningChild = cachedChildren.items.some(
    ch => ch?.state?.runState === 'RUN_STATE_RUNNING' || ch?.state?.runState === 'RUN_STATE_CANCELLING'
  );
  if (isRunningParent || hasRunningChild) {
    return !force && Number.isFinite(cachedChildren.cachedAt) && (nowMs - cachedChildren.cachedAt) < runningCacheTtlMs;
  }
  return cachedChildren.lastModifiedTime === parentRec.lastModifiedTime;
}

async function syncRemoteSshHost({ host, force, hardRefresh, stateDir, options, cacheEntries, childrenByRootCache, syncBudgetMs, errors }) {
  const prefix = `remote:${host}:`;
  const ttlKey = `${stateDir}|${host}`;
  const cachedRecords = getCachedRecordsForHost(cacheEntries, host);
  const lastAt = _lastRemoteSyncAt.get(ttlKey) || 0;
  if (!force && !hardRefresh && cachedRecords.length > 0 && (Date.now() - lastAt) < REMOTE_SYNC_TTL_MS) {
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

  const runningCacheTtlMs = Number.isFinite(Number(options.runningCacheTtlMs))
    ? Number(options.runningCacheTtlMs)
    : RUNNING_CACHE_TTL_MS;
  const openedTunnels = [];
  let cacheDirty = false;
  let pending = 0;
  try {
    const probe = await probeRemoteHost(host, options);
    const hubs = Array.isArray(probe?.hubs) ? probe.hubs : [];
    const liveHubs = hubs.filter(h => (h?.httpPort || h?.httpsPort) && h?.csrfToken).slice(0, 3);
    if (liveHubs.length === 0) {
      if (cachedRecords.length > 0) {
        return { host, ok: true, status: 'cached', count: cachedRecords.length, pending: 0, records: cachedRecords, cacheDirty: false };
      }
      const msg = `SSH ${host} 未检测到运行中的 Antigravity 服务`;
      errors.push(msg);
      return { host, ok: false, status: 'offline', count: 0, pending: 0, error: msg, records: [], cacheDirty: false };
    }

    const preloadedDiskMap = buildPreloadedDiskMap(probe.diskConversations || []);
    const hubSessions = [];
    for (const h of liveHubs) {
      const targetPort = h.httpPort || h.httpsPort;
      const protocol = h.httpPort ? 'http' : 'https';
      try {
        const t = await openSshPortForward(host, targetPort, { ...options, protocol });
        openedTunnels.push(t);
        hubSessions.push({
          conn: { origin: t.origin, csrfToken: h.csrfToken, source: `ssh:${host}` },
          hub: h
        });
      } catch {}
    }

    if (hubSessions.length === 0) {
      throw new Error(`SSH ${host} 端口转发建立失败`);
    }

    const mergedById = new Map();
    const connByCid = new Map();
    let convSvcSupported = false;
    for (let hi = 0; hi < hubSessions.length; hi++) {
      const hs = hubSessions[hi];
      const hubSummaries = await listConversationSummaries(hs.conn, {
        ...options,
        force,
        disableDiskScan: true,
        preloadedDiskMap: hi === 0 ? preloadedDiskMap : new Map()
      });
      if (hubSummaries.some(s => s.convSvcSupported)) convSvcSupported = true;
      for (const item of hubSummaries) {
        const prev = mergedById.get(item.id);
        if (!prev || (item.mtimeMs || 0) > (prev.mtimeMs || 0) || (item.fromLs && !prev.fromLs)) {
          mergedById.set(item.id, item);
          connByCid.set(item.id, hs.conn);
        }
      }
    }
    const primaryRemoteConn = hubSessions[0].conn;
    const summaries = Array.from(mergedById.values()).sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));

    const hits = [];
    const toFetch = [];
    const nowMs = Date.now();
    for (const item of summaries) {
      const { id, summary } = item;
      const cKey = `${prefix}${id}`;
      const cached = cacheEntries[cKey];
      if (canReuseCachedRecord(cached, item, { nowMs, force, hardRefresh, runningCacheTtlMs })) {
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
    const concurrency = Math.min(8, toFetch.length);
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < toFetch.length) {
        if (fetchedPass > 0 && syncBudgetMs > 0 && (Date.now() - startMs) >= syncBudgetMs) break;
        const idx = cursor++;
        const { id, summary, diskMtimeMs, diskSize } = toFetch[idx];
        const cKey = `${prefix}${id}`;
        const cached = cacheEntries[cKey];
        const useConn = connByCid.get(id) || primaryRemoteConn;
        try {
          const rec = await fetchFullConversationData(useConn, id, summary, {
            ...options,
            hardRefresh,
            isRemote: true,
            remoteHost: host
          });
          cacheEntries[cKey] = {
            stepCount: Number(rec?.steps ?? summary.stepCount ?? 0),
            lastModifiedTime: String(rec?.lastModifiedTime || summary.lastModifiedTime || ''),
            status: String(rec?.status || summary.status || ''),
            ...(summary?.lastModifiedTime ? { summaryLastModifiedTime: String(summary.lastModifiedTime) } : {}),
            ...(summary?.status ? { summaryStatus: String(summary.status) } : {}),
            cachedAt: Date.now(),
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
    const refetchedSet = new Set(fetched.filter(Boolean).map(r => r.id));
    // Preserve cached records not in the latest slice if any existed previously on disk
    const seenIds = new Set(records.map(r => r.id));
    for (const oldRec of cachedRecords) {
      if (!seenIds.has(oldRec.id) && preloadedDiskMap.has(oldRec.id)) {
        records.push(oldRec);
        seenIds.add(oldRec.id);
      }
    }

    // Recursive BFS subagent & side-question discovery on remote host (depth <= 4)
    if (syncBudgetMs <= 0 || (Date.now() - startMs) < syncBudgetMs) {
      const queriedParents = new Set();
      let frontier = records.slice();
      for (let depth = 0; depth < 4 && frontier.length > 0; depth++) {
        if (syncBudgetMs > 0 && (Date.now() - startMs) >= syncBudgetMs) break;
        const nextItems = [];
        for (const rec of frontier) {
          for (const sqId of Array.isArray(rec.sideQuestionCascadeIds) ? rec.sideQuestionCascadeIds : []) {
            if (!sqId || !UUID_RE.test(sqId) || seenIds.has(sqId)) continue;
            seenIds.add(sqId);
            const disk = preloadedDiskMap.get(sqId) || null;
            const sq = disk?.sqliteMeta || null;
            nextItems.push({
              id: sqId,
              isSideQuestion: true,
              fromLs: true,
              hasKnownStepCount: false,
              diskMtimeMs: disk?.diskMtimeMs || null,
              diskSize: disk?.diskSize || null,
              summary: {
                trajectoryId: sqId,
                ...(sq?.lastModifiedTime ? { lastModifiedTime: sq.lastModifiedTime } : {}),
                ...(sq?.status ? { status: sq.status } : {}),
                ...(disk?.annotation ? { annotations: disk.annotation } : {})
              },
              ownerConn: connByCid.get(rec.id) || primaryRemoteConn
            });
          }
        }
        if (convSvcSupported) {
          const parentsToQuery = frontier.filter(r => r.hasSubagentCalls && !queriedParents.has(r.id));
          await runWithConcurrency(parentsToQuery, 4, async parentRec => {
            queriedParents.add(parentRec.id);
            const rootKey = `${prefix}${parentRec.id}`;
            const cachedChildren = childrenByRootCache[rootKey];
            const useConn = connByCid.get(parentRec.id) || primaryRemoteConn;
            let childItems = null;
            if (shouldReuseChildrenCache(cachedChildren, { ...parentRec, _refetched: refetchedSet.has(parentRec.id) }, { force, hardRefresh, nowMs: Date.now(), runningCacheTtlMs })) {
              childItems = cachedChildren.items;
            } else {
              const got = await listAllConversationsViaService(useConn, {
                ...options,
                includeArchived: true,
                parentConversationId: parentRec.id
              });
              if (Array.isArray(got)) {
                childItems = got;
                const stripped = got.map(stripConvItemForCache);
                const sigChanged = !cachedChildren ||
                  cachedChildren.lastModifiedTime !== parentRec.lastModifiedTime ||
                  getChildItemsSignature(cachedChildren.items) !== getChildItemsSignature(stripped);
                childrenByRootCache[rootKey] = {
                  lastModifiedTime: parentRec.lastModifiedTime,
                  cachedAt: Date.now(),
                  items: stripped
                };
                if (sigChanged) cacheDirty = true;
              }
            }
            for (const ch of Array.isArray(childItems) ? childItems : []) {
              if (!ch?.id || !UUID_RE.test(ch.id) || seenIds.has(ch.id)) continue;
              seenIds.add(ch.id);
              const disk = preloadedDiskMap.get(ch.id) || null;
              nextItems.push({
                id: ch.id,
                fromLs: true,
                hasKnownStepCount: false,
                diskMtimeMs: disk?.diskMtimeMs || null,
                diskSize: disk?.diskSize || null,
                summary: buildSummaryFromConversationItem(ch, null),
                ownerConn: useConn
              });
            }
          });
        }
        if (nextItems.length === 0) break;
        const nextWaveRecords = [];
        await runWithConcurrency(nextItems, 8, async item => {
          const chKey = `${prefix}${item.id}`;
          const cachedCh = cacheEntries[chKey];
          if (canReuseCachedRecord(cachedCh, item, { nowMs: Date.now(), force, hardRefresh, runningCacheTtlMs })) {
            const r = { ...cachedCh.record, isRemote: true, remoteHost: host };
            records.push(r);
            nextWaveRecords.push(r);
          } else {
            try {
              const chRec = await fetchFullConversationData(item.ownerConn || primaryRemoteConn, item.id, item.summary, {
                ...options,
                hardRefresh,
                isRemote: true,
                remoteHost: host
              });
              cacheEntries[chKey] = {
                stepCount: Number(chRec?.steps ?? 0),
                lastModifiedTime: String(chRec?.lastModifiedTime || item.summary.lastModifiedTime || ''),
                status: String(chRec?.status || item.summary.status || ''),
                ...(item.summary?.lastModifiedTime ? { summaryLastModifiedTime: String(item.summary.lastModifiedTime) } : {}),
                ...(item.summary?.status ? { summaryStatus: String(item.summary.status) } : {}),
                cachedAt: Date.now(),
                ...(item.diskMtimeMs ? { diskMtimeMs: item.diskMtimeMs, diskSize: item.diskSize } : {}),
                record: chRec
              };
              cacheDirty = true;
              records.push(chRec);
              nextWaveRecords.push(chRec);
            } catch {}
          }
        });
        frontier = nextWaveRecords;
      }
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
    for (const t of openedTunnels) {
      if (t && typeof t.close === 'function') {
        try { t.close(); } catch {}
      }
    }
  }
}

function getFilteredLedgerOutArgs(convRecords, { stateDir, changedRecords = null }) {
  const targetList = Array.isArray(changedRecords) ? changedRecords : convRecords;
  if (!targetList || targetList.length === 0) return { calls: [], trajectoryMeta: {} };
  if (Array.isArray(changedRecords)) {
    return extractCallsAndMetaForLedger(targetList);
  }
  let existing = null;
  try {
    existing = loadLedger({ stateDir })?.data || null;
  } catch {}
  const syncedMap = existing?.syncedTrajectories || {};
  const needSync = targetList.filter(rec => {
    if (!rec || rec.fromLedger) return false;
    const prev = syncedMap[rec.id];
    if (!prev) return true;
    return prev.updatedAt !== (rec.lastModifiedTime || '') || Number(prev.stepCount || 0) !== Number(rec.steps || 0);
  });
  return needSync.length > 0 ? extractCallsAndMetaForLedger(needSync) : { calls: [], trajectoryMeta: {} };
}

function mergeLedgerAndRecords(convRecords, { stateDir, disableLedgerSync = false, skipSyncOut = false, changedRecords = null }) {
  if (disableLedgerSync) return convRecords;

  // 1) Sync OUT: persist only newly changed (or unsynced) local + direct-SSH calls & trajectory metadata into usage-ledger.json
  let outCallsApplied = null;
  let ledgerChangedOnOut = false;
  if (!skipSyncOut) {
    try {
      const { calls: outCalls, trajectoryMeta } = getFilteredLedgerOutArgs(convRecords, { stateDir, changedRecords });
      if (outCalls.length > 0 || Object.keys(trajectoryMeta).length > 0) {
        const writeRes = recordCallsToLedger(outCalls, { stateDir, trajectoryMeta });
        if (writeRes?.changed) {
          ledgerChangedOnOut = true;
          outCallsApplied = outCalls;
        }
      }
    } catch {}
  }

  // 2) Sync IN: pull calls & remote markers from usage-ledger.json (cached index by ledger ref & sizes)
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
  const callKeysCount = Object.keys(ledger.calls || {}).length;
  const metaKeysCount = Object.keys(ledgerMetaMap).length;
  const prevIdx = _ledgerIndexMemo.get(stateDir);

  if (ledgerChangedOnOut) {
    if (
      prevIdx &&
      prevIdx.ledgerRef === ledger &&
      Array.isArray(changedRecords) &&
      changedRecords.length > 0 &&
      changedRecords.length <= 16
    ) {
      const changedCids = new Set(changedRecords.map(r => r?.id).filter(Boolean));
      const newCallsByCid = new Map();
      for (const c of outCallsApplied || []) {
        if (!c || !c.callId || !c.conversationId) continue;
        const entry = ledger.calls?.[c.callId];
        if (!entry) continue;
        if (!newCallsByCid.has(c.conversationId)) newCallsByCid.set(c.conversationId, new Map());
        newCallsByCid.get(c.conversationId).set(c.callId, [c.callId, entry]);
      }
      for (const cid of changedCids) {
        const merged = new Map();
        for (const pair of prevIdx.callsByCid.get(cid) || []) {
          const cidKey = pair?.[0];
          if (cidKey && ledger.calls?.[cidKey]) {
            merged.set(cidKey, [cidKey, ledger.calls[cidKey]]);
          }
        }
        const added = newCallsByCid.get(cid);
        if (added) {
          for (const [k, v] of added.entries()) merged.set(k, v);
        }
        prevIdx.callsByCid.set(cid, Array.from(merged.values()));
        prevIdx.synthCache.delete(cid);
      }
      prevIdx.callKeysCount = callKeysCount;
      prevIdx.metaKeysCount = metaKeysCount;
    } else {
      _ledgerIndexMemo.delete(stateDir);
    }
  }

  const cachedIdx = _ledgerIndexMemo.get(stateDir);
  let callsByCid;
  let synthCache;
  if (cachedIdx && cachedIdx.ledgerRef === ledger && cachedIdx.callKeysCount === callKeysCount && cachedIdx.metaKeysCount === metaKeysCount) {
    callsByCid = cachedIdx.callsByCid;
    synthCache = cachedIdx.synthCache;
  } else {
    callsByCid = new Map();
    for (const [callId, entry] of Object.entries(ledger.calls || {})) {
      if (!entry || typeof entry !== 'object') continue;
      const explicitCid = typeof entry.conversationId === 'string' && UUID_RE.test(entry.conversationId.trim())
        ? entry.conversationId.trim()
        : null;
      const m = !explicitCid ? String(callId).match(/^([a-f\d-]{36})(?:#|$)/i) : null;
      const cid = explicitCid || m?.[1] || null;
      if (!cid) continue;
      let arr = callsByCid.get(cid);
      if (!arr) {
        arr = [];
        callsByCid.set(cid, arr);
      }
      arr.push([callId, entry]);
    }
    synthCache = new Map();
    _ledgerIndexMemo.set(stateDir, { ledgerRef: ledger, callKeysCount, metaKeysCount, callsByCid, synthCache });
  }

  const byId = new Map();
  for (const rec of convRecords) {
    if (!rec || !rec.id) continue;
    const meta = ledgerMetaMap[rec.id];
    const cidCalls = callsByCid.get(rec.id) || [];
    const ledgerRemote = Boolean(meta?.isRemote || cidCalls.some(([, e]) => e?.isRemote));
    const ledgerHostEntry = ledgerRemote && !rec.remoteHost
      ? cidCalls.find(([, e]) => e?.remoteHost)?.[1]?.remoteHost
      : '';
    const ledgerHost = String(meta?.remoteHost || ledgerHostEntry || '').trim();
    const enriched = (!rec.isRemote && ledgerRemote)
      ? { ...rec, isRemote: true, remoteHost: rec.remoteHost || ledgerHost || 'SSH Remote' }
      : rec;
    byId.set(rec.id, enriched);
  }

  // Synthesize ledger-only sessions (e.g., capsule-recorded SSH Remote sessions when SSH direct sync isn't active)
  for (const [cid, cidCallPairs] of callsByCid.entries()) {
    if (byId.has(cid)) continue;
    let rec = synthCache.get(cid);
    if (rec === undefined) {
      const meta = ledgerMetaMap[cid] || null;
      const materializedCalls = cidCallPairs.map(([callId, entry]) => ({ ...entry, callId }));
      rec = buildLedgerConversationRecord(cid, materializedCalls, meta) || null;
      synthCache.set(cid, rec);
    }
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
  const startDate = typeof args.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.startDate)
    ? args.startDate
    : null;
  const endDate = typeof args.endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.endDate)
    ? args.endDate
    : null;
  const force = Boolean(args.force);
  const hardRefresh = Boolean(args.hardRefresh || options.hardRefresh);
  const runningCacheTtlMs = Number.isFinite(Number(options.runningCacheTtlMs))
    ? Number(options.runningCacheTtlMs)
    : RUNNING_CACHE_TTL_MS;
  const knownDatasetRev = typeof args.knownDatasetRev === 'string' ? args.knownDatasetRev.trim() : '';
  const errors = [];

  let conn = resolveLsConnection(options);
  const refreshAuth = async () => {
    const fresh = resolveLsConnection({ ...options, preferDaemon: true }) || resolveLsConnection(options);
    if (fresh) conn = fresh;
    return fresh;
  };
  let quotaErr = null;
  let quotaPromise = conn
    ? collectQuotaSummary(conn.origin, { csrfToken: conn.csrfToken, refreshAuth, force }).catch(err => {
        quotaErr = err;
        return null;
      })
    : Promise.resolve(null);

  const lsTrajCacheKey = conn ? `${conn.origin}|${options.conversationsDir || options.antigravityDir || 'default'}` : '';
  const hasCachedLsTraj = Boolean(conn && !force && !options.disableLsTrajCache && _lsTrajectoriesCache.has(lsTrajCacheKey));
  let prefetchedTrajPromise = (conn && !hasCachedLsTraj)
    ? callLsMethod(conn, 'GetAllCascadeTrajectories', {}, options)
    : null;
  if (prefetchedTrajPromise) {
    // Prevent unhandledRejection if local read throws synchronously before await
    prefetchedTrajPromise.catch(() => null);
  }

  const cachePath = path.join(stateDir, 'insights-cache.json');
  const rawCache = await readInsightsCacheAsync(cachePath);
  const cacheValid = rawCache?.version === INSIGHTS_CACHE_VERSION;
  const cacheEntries = cacheValid && rawCache?.entries && typeof rawCache.entries === 'object'
    ? rawCache.entries
    : {};
  const childrenByRootCache = cacheValid && rawCache?.childrenByRoot && typeof rawCache.childrenByRoot === 'object'
    ? rawCache.childrenByRoot
    : {};

  // Warm ledger into memory while GetAllCascadeTrajectories HTTP request is in flight
  if (conn && options.disableLedgerSync !== true) {
    try { loadLedger({ stateDir }); } catch {}
  }

  let summaries = [];
  if (conn) {
    try {
      summaries = await listConversationSummaries(conn, { ...options, force, prefetchedTrajPromise });
    } catch (err) {
      const altConn = resolveLsConnection({ ...options, preferDaemon: conn.source === 'env' });
      if (altConn && (altConn.origin !== conn.origin || altConn.csrfToken !== conn.csrfToken)) {
        try {
          conn = altConn;
          quotaErr = null;
          quotaPromise = collectQuotaSummary(conn.origin, { csrfToken: conn.csrfToken, refreshAuth, force }).catch(qErr => {
            quotaErr = qErr;
            return null;
          });
          summaries = await listConversationSummaries(altConn, { ...options, force });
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
  const changedRecords = [];
  let pendingCount = 0;

  if (conn && summaries.length > 0) {
    const cacheHits = [];
    const toFetch = [];
    const nowMs = Date.now();

    for (const item of summaries) {
      const { id, summary } = item;
      const cached = cacheEntries[id];
      if (canReuseCachedRecord(cached, item, { nowMs, force, hardRefresh, runningCacheTtlMs })) {
        const syncedRecord = {
          ...cached.record,
          archived: Boolean(summary?.annotations?.archived ?? cached.record.archived),
          ...(summary?.annotations?.title ? { title: String(summary.annotations.title).trim() } : {})
        };
        cacheHits.push(syncedRecord);
      } else {
        toFetch.push(item);
      }
    }

    const syncBudgetMs = Number.isFinite(Number(options.syncBudgetMs))
      ? Number(options.syncBudgetMs)
      : DEFAULT_SYNC_BUDGET_MS;
    const fetchStartMs = Date.now();
    const fetchBatch = async items => {
      let cursor = 0;
      let fetchedThisPass = 0;
      const fetchedRecords = new Array(items.length);
      const concurrency = Math.min(8, items.length);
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
            const record = await fetchFullConversationData(conn, id, summary, { ...options, hardRefresh });
            cacheEntries[id] = {
              stepCount: Number(record?.steps ?? stepCount),
              lastModifiedTime: String(record?.lastModifiedTime || lastModifiedTime),
              status: String(record?.status || status),
              ...(lastModifiedTime ? { summaryLastModifiedTime: lastModifiedTime } : {}),
              ...(status ? { summaryStatus: status } : {}),
              cachedAt: Date.now(),
              ...(diskMtimeMs ? { diskMtimeMs, diskSize } : {}),
              record
            };
            cacheDirty = true;
            fetchedThisPass++;
            fetchedRecords[idx] = record;
            changedRecords.push(record);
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

    const refetchedSet = new Set();
    if (toFetch.length > 0) {
      const primaryRes = await fetchBatch(toFetch);
      pendingCount += primaryRes.pending;
      for (const r of primaryRes.records) refetchedSet.add(r.id);
      convRecords = [...cacheHits, ...primaryRes.records];
    } else {
      convRecords = cacheHits;
    }

    // Recursive BFS discovery of historical/grandchild subagent & side-question sessions (depth <= 4)
    const convSvcSupported = summaries.some(s => s.convSvcSupported);
    if (syncBudgetMs <= 0 || (Date.now() - fetchStartMs) < syncBudgetMs) {
      const loadedIds = new Set(convRecords.map(r => r.id));
      const queriedParents = new Set();
      let diskMapForSide = null;
      let frontier = convRecords.slice();

      for (let depth = 0; depth < 4 && frontier.length > 0; depth++) {
        if (syncBudgetMs > 0 && (Date.now() - fetchStartMs) >= syncBudgetMs) break;
        const childSummaryQueue = [];

        for (const rec of frontier) {
          for (const sqId of Array.isArray(rec.sideQuestionCascadeIds) ? rec.sideQuestionCascadeIds : []) {
            if (!sqId || !UUID_RE.test(sqId) || loadedIds.has(sqId)) continue;
            loadedIds.add(sqId);
            if (!diskMapForSide && !options.disableDiskScan) {
              diskMapForSide = discoverDiskConversations(options);
            }
            const disk = diskMapForSide?.get(sqId) || null;
            const sq = disk?.sqliteMeta || null;
            childSummaryQueue.push({
              id: sqId,
              isSideQuestion: true,
              fromLs: true,
              hasKnownStepCount: false,
              diskMtimeMs: disk?.diskMtimeMs || null,
              diskSize: disk?.diskSize || null,
              summary: {
                trajectoryId: sqId,
                ...(sq?.lastModifiedTime ? { lastModifiedTime: sq.lastModifiedTime } : {}),
                ...(sq?.status ? { status: sq.status } : {}),
                ...(disk?.annotation ? { annotations: disk.annotation } : {})
              }
            });
          }
        }

        if (convSvcSupported) {
          const parentsToQuery = frontier.filter(r => r.hasSubagentCalls && !queriedParents.has(r.id));
          await runWithConcurrency(parentsToQuery, 4, async parentRec => {
            queriedParents.add(parentRec.id);
            const cachedChildren = childrenByRootCache[parentRec.id];
            let childItems = null;
            if (shouldReuseChildrenCache(cachedChildren, { ...parentRec, _refetched: refetchedSet.has(parentRec.id) }, { force, hardRefresh, nowMs: Date.now(), runningCacheTtlMs })) {
              childItems = cachedChildren.items;
            } else {
              const fetched = await listAllConversationsViaService(conn, {
                ...options,
                includeArchived: true,
                parentConversationId: parentRec.id
              });
              if (Array.isArray(fetched)) {
                childItems = fetched;
                const stripped = fetched.map(stripConvItemForCache);
                const sigChanged = !cachedChildren ||
                  cachedChildren.lastModifiedTime !== parentRec.lastModifiedTime ||
                  getChildItemsSignature(cachedChildren.items) !== getChildItemsSignature(stripped);
                childrenByRootCache[parentRec.id] = {
                  lastModifiedTime: parentRec.lastModifiedTime,
                  cachedAt: Date.now(),
                  items: stripped
                };
                if (sigChanged) cacheDirty = true;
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
        }

        if (childSummaryQueue.length === 0) break;

        const childHits = [];
        const childToFetch = [];
        const childNowMs = Date.now();
        for (const item of childSummaryQueue) {
          const cached = cacheEntries[item.id];
          if (canReuseCachedRecord(cached, item, { nowMs: childNowMs, force, hardRefresh, runningCacheTtlMs })) {
            childHits.push(cached.record);
          } else {
            childToFetch.push(item);
          }
        }
        convRecords.push(...childHits);
        const nextFrontier = [...childHits];
        if (childToFetch.length > 0) {
          const childRes = await fetchBatch(childToFetch);
          pendingCount += childRes.pending;
          for (const r of childRes.records) refetchedSet.add(r.id);
          convRecords.push(...childRes.records);
          nextFrontier.push(...childRes.records);
        }
        frontier = nextFrontier;
      }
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
        hardRefresh,
        stateDir,
        options,
        cacheEntries,
        childrenByRootCache,
        syncBudgetMs,
        errors
      });
      if (res.cacheDirty) {
        cacheDirty = true;
        for (const rRec of res.records || []) {
          if (rRec && !rRec.fromLedger) changedRecords.push(rRec);
        }
      }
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
  }

  if (cacheDirty) {
    _cacheRevByStateDir.set(stateDir, (_cacheRevByStateDir.get(stateDir) || 0) + 1);
    scheduleInsightsCacheWrite(
      cachePath,
      {
        version: INSIGHTS_CACHE_VERSION,
        entries: cacheEntries,
        childrenByRoot: childrenByRootCache
      },
      options
    );
  }

  // Bidirectional sync with usage-ledger.json (incremental sync-out + cached index sync-in)
  const syncedOnce = _ledgerSyncedOnce.has(stateDir);
  const skipLedgerSyncOut = syncedOnce && changedRecords.length === 0 && !hardRefresh;
  convRecords = mergeLedgerAndRecords(convRecords, {
    stateDir,
    disableLedgerSync: options.disableLedgerSync === true,
    skipSyncOut: skipLedgerSyncOut,
    changedRecords: syncedOnce ? changedRecords : null
  });
  if (options.disableLedgerSync !== true) {
    _ledgerSyncedOnce.add(stateDir);
  }

  const quota = await quotaPromise;
  if (quotaErr) {
    errors.push(`额度采集失败: ${quotaErr?.message || quotaErr}`);
  }

  let externalCalls = [];
  try {
    externalCalls = readExternalUsageLog({ stateDir });
  } catch {}

  const availableSshHosts = listSshConfigHosts(options);
  const ok = Boolean((conn || convRecords.length > 0) && errors.every(e => !e.includes('Language Server')));

  const todayKey = formatLocalDateKey(Date.now());
  const cacheRev = _cacheRevByStateDir.get(stateDir) || 0;
  const ledgerIdx = _ledgerIndexMemo.get(stateDir);
  const ledgerSig = ledgerIdx ? `${ledgerIdx.callKeysCount}:${ledgerIdx.metaKeysCount}` : '0:0';
  const extLastId = externalCalls.length ? (externalCalls[externalCalls.length - 1]?.callId || '') : '';
  const extSig = `${externalCalls.length}:${extLastId}`;
  const datasetRev = `${cacheRev}|${convRecords.length}|${ledgerSig}|${extSig}|${todayKey}`;

  if (knownDatasetRev && knownDatasetRev === datasetRev && !force && !hardRefresh) {
    return {
      payload: {
        ok,
        unchanged: true,
        datasetRev,
        version: PROJECT_VERSION,
        lsSource: conn?.source || null,
        activeConversationId: null,
        availableSshHosts,
        remoteSyncStatus,
        syncStatus: {
          total: summaries.length,
          loaded: convRecords.length,
          pending: pendingCount
        },
        quota,
        settings,
        errors,
        fetchedAt: Date.now()
      },
      summaryText: '上下文洞察无新增变更'
    };
  }

  const dsMemo = _datasetMemo.get(stateDir);
  let overviewDataset = null;
  let overview = null;
  if (dsMemo && dsMemo.rev === datasetRev && !force && !hardRefresh) {
    overviewDataset = dsMemo.dataset;
    overview = aggregateFromCompactDataset(overviewDataset, {
      range,
      dateFilter,
      startDate,
      endDate,
      todayKey
    });
  } else {
    const built = buildOverviewAndDataset(convRecords, {
      range,
      dateFilter,
      startDate,
      endDate,
      todayKey,
      externalCalls
    });
    overview = built.overview;
    overviewDataset = built.dataset;
    _datasetMemo.set(stateDir, { rev: datasetRev, dataset: overviewDataset });
  }

  const activeConversationId = pickActiveConversationId(
    overview.conversations,
    args.conversationId,
    options.defaultConversationId || env.ANTIGRAVITY_CONVERSATION_ID
  );

  const payload = {
    ok,
    datasetRev,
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
  for (const [dk, bucket] of Object.entries(rec.byDay || {})) {
    for (const rawC of bucket?.calls || []) {
      const c = Array.isArray(rawC) ? hydrateCallFromDisk(rawC, dk) : rawC;
      if (c) calls.push(c);
    }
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
  const rawCache = await readInsightsCacheAsync(cachePath);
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
  for (const pending of _pendingCacheWrites.values()) {
    if (pending?.timer) clearTimeout(pending.timer);
  }
  _pendingCacheWrites.clear();
  _lastRemoteSyncAt.clear();
  _insightsCacheMem.clear();
  _convSvcCache.clear();
  _ledgerSyncedOnce.clear();
  _pbtxtCache.clear();
  _sqliteSummariesCache.clear();
  _diskScanMemo.clear();
  _lsTrajectoriesCache.clear();
  _rawTrajectoryMemo.clear();
  _ledgerIndexMemo.clear();
  _datasetMemo.clear();
  _cacheRevByStateDir.clear();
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
  flushAllPendingCacheWritesSync,
  clearCachesForTest
};
