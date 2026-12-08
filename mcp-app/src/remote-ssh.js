'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const SSH_HOST_RE = /^[a-zA-Z0-9._@:-]{1,128}$/;
const UUID_RE = /^[a-f\d-]{36}$/i;

const REMOTE_PROBE_SCRIPT = `
set -e
if command -v python3 >/dev/null 2>&1; then
  python3 - <<'PY'
import glob, json, os, re, sqlite3

ag = os.path.expanduser('~/.gemini/antigravity')
hubs = []
seen_hubs = set()
for pat in ('hub_*.json', 'ls_*.json'):
    for p in glob.glob(os.path.join(ag, 'daemon', pat)):
        try:
            st = os.stat(p)
            with open(p, 'r', encoding='utf-8') as f:
                d = json.load(f)
            pid = int(d.get('pid') or 0)
            http_port = int(d.get('httpPort') or d.get('http_port') or 0)
            https_port = int(d.get('httpsPort') or d.get('https_port') or 0)
            tok = str(d.get('csrfToken') or d.get('csrf_token') or '').strip()
            if pid <= 0 or (http_port <= 0 and https_port <= 0) or not tok:
                continue
            try:
                os.kill(pid, 0)
            except Exception:
                continue
            hkey = (pid, http_port, https_port)
            if hkey in seen_hubs:
                continue
            seen_hubs.add(hkey)
            bn = os.path.basename(p)
            kind = 'hub' if bn.startswith('hub_') else 'ls'
            entry = {
                'pid': pid,
                'csrfToken': tok,
                'kind': kind,
                'mtimeMs': st.st_mtime * 1000.0
            }
            if http_port > 0:
                entry['httpPort'] = http_port
            if https_port > 0:
                entry['httpsPort'] = https_port
            hubs.append(entry)
        except Exception:
            pass
hubs.sort(key=lambda x: (1 if x.get('kind') == 'hub' else 0, x.get('mtimeMs', 0)), reverse=True)

ann = {}
for p in glob.glob(os.path.join(ag, 'annotations', '*.pbtxt')):
    cid = os.path.basename(p)[:-6]
    if not re.match(r'^[a-fA-F0-9-]{36}$', cid):
        continue
    try:
        with open(p, 'r', encoding='utf-8', errors='ignore') as f:
            txt = f.read()
        archived = bool(re.search(r'(?:^|\\s)archived\\s*:\\s*true\\b', txt))
        m = re.search(r'(?:^|\\s)title\\s*:\\s*"((?:\\\\.|[^"])*)"', txt)
        title = ''
        if m:
            try:
                title = json.loads('"' + m.group(1) + '"').strip()
            except Exception:
                title = m.group(1).strip()
        side_qs = []
        seen_sq = set()
        for sqm in re.finditer(r'(?:^|\\s)side_question_cascade_ids\\s*:\\s*"([a-fA-F0-9-]{36})"', txt):
            sq = sqm.group(1).strip()
            if sq not in seen_sq:
                seen_sq.add(sq)
                side_qs.append(sq)
        plan_exec = bool(re.search(r'(?:^|\\s)plan_execute\\s*:\\s*true\\b', txt))
        if archived or title or side_qs or plan_exec:
            item = {'archived': archived, 'title': title}
            if side_qs:
                item['sideQuestionCascadeIds'] = side_qs
            if plan_exec:
                item['planExecute'] = True
            ann[cid] = item
    except Exception:
        pass

sq = {}
db_path = os.path.join(ag, 'conversation_summaries.db')
if os.path.exists(db_path):
    try:
        con = sqlite3.connect('file:' + db_path + '?mode=ro', uri=True)
        try:
            for r in con.execute('SELECT conversation_id, title, step_count, last_modified_time, workspace_uris, status, project_id, parent_conversation_id, nesting_depth FROM conversation_summaries'):
                cid = str(r[0] or '').strip()
                if not re.match(r'^[a-fA-F0-9-]{36}$', cid):
                    continue
                sq[cid] = {
                    'title': str(r[1] or '').strip(),
                    'stepCount': int(r[2] or 0),
                    'lastModifiedTime': str(r[3] or '').strip(),
                    'workspaceUris': str(r[4] or '').strip(),
                    'status': str(r[5] or '').strip(),
                    'projectId': str(r[6] or '').strip(),
                    'parentConversationId': str(r[7] or '').strip(),
                    'nestingDepth': int(r[8] or 0)
                }
        except Exception:
            pass
        try:
            for r in con.execute('SELECT conversation_id, parent_id FROM conversation_parents'):
                cid = str(r[0] or '').strip()
                pid = str(r[1] or '').strip()
                if re.match(r'^[a-fA-F0-9-]{36}$', cid) and re.match(r'^[a-fA-F0-9-]{36}$', pid):
                    prev = sq.get(cid, {})
                    if not prev.get('parentConversationId'):
                        prev['parentConversationId'] = pid
                        sq[cid] = prev
        except Exception:
            pass
        con.close()
    except Exception:
        pass

disk_by_id = {}
for pat in ('*.db', '*.pb'):
    for p in glob.glob(os.path.join(ag, 'conversations', pat)):
        bn = os.path.basename(p)
        cid = bn[:-3]
        if not re.match(r'^[a-fA-F0-9-]{36}$', cid):
            continue
        try:
            st = os.stat(p)
        except Exception:
            continue
        if st.st_size <= 0:
            continue
        is_db = bn.endswith('.db')
        prev = disk_by_id.get(cid)
        if prev and prev.get('_isDb') and not is_db:
            continue
        mtime_ms = int(st.st_mtime * 1000)
        disk_size = int(st.st_size)
        if is_db:
            wal_p = p + '-wal'
            if os.path.exists(wal_p):
                try:
                    wal_st = os.stat(wal_p)
                    if wal_st.st_size > 0:
                        mtime_ms = max(mtime_ms, int(wal_st.st_mtime * 1000))
                        disk_size += int(wal_st.st_size)
                except Exception:
                    pass
        disk_by_id[cid] = {
            'id': cid,
            'diskMtimeMs': mtime_ms,
            'diskSize': disk_size,
            'annotation': ann.get(cid),
            'sqliteMeta': sq.get(cid),
            '_isDb': is_db
        }

disk_list = []
for v in disk_by_id.values():
    v.pop('_isDb', None)
    disk_list.append(v)
print(json.dumps({'hubs': hubs, 'diskConversations': disk_list}, ensure_ascii=False))
PY
else
  printf '{"hubs":[],"diskConversations":[],"error":"python3 missing"}\\n'
fi
`;

function sanitizeRemoteSshHosts(raw) {
  const items = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[\s,;]+/) : []);
  const out = [];
  const seen = new Set();
  for (const entry of items) {
    const host = String(entry || '').trim();
    if (!host || host.startsWith('-') || !SSH_HOST_RE.test(host)) continue;
    if (seen.has(host)) continue;
    seen.add(host);
    out.push(host);
    if (out.length >= 10) break;
  }
  return out;
}

function listSshConfigHosts(options = {}) {
  const explicitPath = options.sshConfigPath ? String(options.sshConfigPath) : '';
  if (!explicitPath && process.env.NODE_TEST_CONTEXT) {
    return [];
  }
  const cfgPath = explicitPath || path.join(os.homedir(), '.ssh', 'config');
  try {
    if (!fs.existsSync(cfgPath)) return [];
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const hosts = new Set();
    for (const line of raw.split(/\r?\n/)) {
      const cleaned = line.replace(/#.*$/, '').trim();
      if (!cleaned) continue;
      const m = cleaned.match(/^Host\s+(.+)$/i);
      if (!m) continue;
      for (const token of m[1].trim().split(/\s+/)) {
        if (!token || token.includes('*') || token.includes('?') || token.startsWith('!')) continue;
        if (token.startsWith('-') || !SSH_HOST_RE.test(token)) continue;
        hosts.add(token);
      }
    }
    return Array.from(hosts).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function probeRemoteHost(host, options = {}) {
  const safeHosts = sanitizeRemoteSshHosts([host]);
  if (!safeHosts.length) {
    return Promise.reject(new Error(`无效 SSH 主机名: ${host}`));
  }
  const safeHost = safeHosts[0];
  if (typeof options.execSsh === 'function') {
    return Promise.resolve(options.execSsh(safeHost, options));
  }

  const timeoutMs = Number.isFinite(Number(options.probeTimeoutMs)) ? Number(options.probeTimeoutMs) : 10000;
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ssh',
      [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=6',
        '-o', 'StrictHostKeyChecking=accept-new',
        safeHost,
        'sh',
        '-s'
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(new Error(`SSH 主机 ${safeHost} 探测超时`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => finish(err));
    child.on('close', code => {
      if (settled) return;
      if (code !== 0) {
        const msg = stderr.trim() || `ssh exit ${code}`;
        return finish(new Error(`SSH 主机 ${safeHost} 连接失败: ${msg.slice(0, 180)}`));
      }
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '';
      try {
        const parsed = JSON.parse(line);
        finish(null, {
          hubs: Array.isArray(parsed?.hubs) ? parsed.hubs : [],
          diskConversations: Array.isArray(parsed?.diskConversations) ? parsed.diskConversations : []
        });
      } catch (e) {
        finish(new Error(`SSH 主机 ${safeHost} 返回解析失败: ${e?.message || e}`));
      }
    });

    child.stdin.end(REMOTE_PROBE_SCRIPT, 'utf8');
  });
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address()?.port;
      srv.close(() => resolve(port));
    });
  });
}

function tryTcpConnect(port) {
  return new Promise(resolve => {
    const sock = net.connect({ port, host: '127.0.0.1' }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
  });
}

async function openSshPortForward(host, remotePort, options = {}) {
  const safeHosts = sanitizeRemoteSshHosts([host]);
  if (!safeHosts.length) {
    throw new Error(`无效 SSH 主机名: ${host}`);
  }
  const safeHost = safeHosts[0];
  const rPort = Number(remotePort);
  if (!Number.isInteger(rPort) || rPort <= 0 || rPort > 65535) {
    throw new Error(`无效远端端口: ${remotePort}`);
  }
  if (typeof options.openTunnel === 'function') {
    return options.openTunnel(safeHost, rPort, options);
  }

  const localPort = await getFreeLoopbackPort();
  const child = spawn(
    'ssh',
    [
      '-N',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ConnectTimeout=6',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-L', `127.0.0.1:${localPort}:127.0.0.1:${rPort}`,
      safeHost
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], shell: false, windowsHide: true }
  );

  let stderr = '';
  let exited = false;
  let exitCode = null;
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  child.on('exit', code => {
    exited = true;
    exitCode = code;
  });

  const close = () => {
    try {
      if (!child.killed) child.kill();
    } catch {}
  };

  const deadline = Date.now() + (Number(options.tunnelReadyTimeoutMs) || 4500);
  while (Date.now() < deadline) {
    if (exited) {
      close();
      throw new Error(`SSH 隧道建立失败 (${safeHost}, code ${exitCode}): ${stderr.trim().slice(0, 160)}`);
    }
    if (await tryTcpConnect(localPort)) {
      const proto = options.protocol === 'https' ? 'https' : 'http';
      return {
        localPort,
        origin: `${proto}://127.0.0.1:${localPort}`,
        close
      };
    }
    await new Promise(r => setTimeout(r, 120));
  }
  close();
  throw new Error(`SSH 隧道等待就绪超时 (${safeHost})`);
}

function buildPreloadedDiskMap(items = []) {
  const out = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const id = String(item?.id || '').trim();
    if (!UUID_RE.test(id)) continue;
    const diskSize = Number(item?.diskSize || 0);
    const diskMtimeMs = Number(item?.diskMtimeMs || 0);
    if (diskSize <= 0) continue;
    out.set(id, {
      id,
      diskMtimeMs,
      diskSize,
      annotation: item.annotation || null,
      sqliteMeta: item.sqliteMeta || null
    });
  }
  return out;
}

module.exports = {
  sanitizeRemoteSshHosts,
  listSshConfigHosts,
  probeRemoteHost,
  openSshPortForward,
  buildPreloadedDiskMap
};
