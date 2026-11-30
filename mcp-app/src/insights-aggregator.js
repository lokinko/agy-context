'use strict';

const os = require('os');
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
  'if', 'then', 'else', 'elif', 'elseif', 'fi', 'for', 'foreach', 'do', 'done', 'while', 'until',
  'case', 'esac', 'switch', 'in', 'function', 'param', 'cd', 'export', 'unset', 'local', 'readonly',
  'true', 'false', ':', '.', 'source', 'try', 'catch', 'finally', 'return', 'throw', 'break',
  'continue', 'exit', 'const', 'let', 'var', 'import', 'from', 'def', 'class', 'async', 'await',
  'with', 'as', 'pass', 'raise', 'yield', 'lambda', 'global', 'nonlocal', 'assert', 'del', 'elif'
]);

const SHELL_WRAPPERS = new Set(['sudo', 'env', 'time', 'nohup', 'command', 'nice', 'ionice']);
const PASSIVE_WAIT_TOOLS = new Set(['schedule', 'ask_question']);
const SUBAGENT_SPAWN_TOOLS = new Set(['invoke_subagent', 'swarm', 'run_workflow']);
const MAX_STEP_ACTIVE_SEC = 600;
const MAX_GEN_ARGS_MS = 300000;
const IGNORED_PROJECT_DIRS = new Set([
  'users', 'windows', 'program files', 'program files (x86)', 'desktop', 'documents',
  'downloads', 'home', 'code', 'coding_space', 'applications', 'library', 'tmp', 'var', 'opt', 'etc'
]);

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
    const m = p ? p.match(/(?:^|\/)skills\/([^\/]+)\/SKILL\.md$/i) : null;
    const isSkill = Boolean(s?.viewFile?.isSkillFile === true || m);
    if (!isSkill) continue;
    const skillName = String(s?.viewFile?.skillMetadata?.name || (m ? m[1] : '') || '').trim();
    if (!skillName) continue;
    counts[skillName] = (counts[skillName] || 0) + 1;
    totalLoads++;
    const content = s?.viewFile?.content || s?.viewFile?.text || '';
    if (content) {
      const measured = core.measure(content);
      textTokensEstimate += Math.round((measured.low + measured.high) / 2);
    } else if (Number(s?.viewFile?.numBytes) > 0) {
      textTokensEstimate += Math.round(Number(s.viewFile.numBytes) / 3.5);
    } else {
      textTokensEstimate += 650;
    }
  }
  return { counts, totalLoads, textTokensEstimate };
}

function getStepGlobalIndex(s, localIdx) {
  const rawIdx = s?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
  if (rawIdx !== undefined && rawIdx !== null && rawIdx !== '' && Number.isInteger(Number(rawIdx)) && Number(rawIdx) >= 0) {
    return Number(rawIdx);
  }
  return localIdx;
}

function extractToolCallsFromSteps(steps = []) {
  const counts = {};
  let totalCalls = 0;
  let totalExecSec = 0;
  let hasSubagentCalls = false;
  const intervals = [];
  const genIntervalsByStep = new Map();

  const list = Array.isArray(steps) ? steps : [];
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (!s || typeof s !== 'object') continue;
    const m = s.metadata || {};
    const isNonTool = Boolean(
      s.userInput ||
      s.plannerResponse ||
      s.checkpoint ||
      s.systemMessage ||
      s.errorMessage ||
      s.type === 'CORTEX_STEP_TYPE_CHECKPOINT' ||
      s.type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' ||
      s.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE'
    );
    if (isNonTool) continue;

    const explicitTool = m.toolCall?.name ? String(m.toolCall.name).trim() : '';
    const mappedTool = STEP_TYPE_TOOL_MAP[s.type] || '';
    const isToolStep = Boolean(explicitTool || mappedTool || m.startedAt || m.toolSource);
    if (!isToolStep) continue;

    const toolName = explicitTool || mappedTool || (s.type ? String(s.type).replace(/^CORTEX_STEP_TYPE_/, '').toLowerCase() : 'tool');
    if (!toolName) continue;

    counts[toolName] = (counts[toolName] || 0) + 1;
    totalCalls++;

    if (s.type === 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT' || SUBAGENT_SPAWN_TOOLS.has(toolName)) {
      hasSubagentCalls = true;
    }

    const createdMs = core.parseTimestampMs(m.createdAt);
    const finishedGenMs = core.parseTimestampMs(m.finishedGeneratingAt);
    if (createdMs !== null && finishedGenMs !== null && finishedGenMs > createdMs && (finishedGenMs - createdMs) <= MAX_GEN_ARGS_MS) {
      const gIdx = getStepGlobalIndex(s, i);
      genIntervalsByStep.set(gIdx, [createdMs, finishedGenMs]);
      if (gIdx !== i && !genIntervalsByStep.has(i)) {
        genIntervalsByStep.set(i, [createdMs, finishedGenMs]);
      }
    }

    if (!PASSIVE_WAIT_TOOLS.has(toolName)) {
      const stMs = core.parseTimestampMs(m.startedAt) ?? createdMs;
      const endMs = core.parseTimestampMs(m.completedAt);
      if (stMs !== null && endMs !== null && endMs > stMs) {
        const dur = Math.min(MAX_STEP_ACTIVE_SEC, (endMs - stMs) / 1000);
        totalExecSec += dur;
        intervals.push([stMs, stMs + dur * 1000]);
      }
    }
  }

  return {
    counts,
    totalCalls,
    totalExecSec: Number(totalExecSec.toFixed(2)),
    mergedExecSec: Number(core.mergeTimeIntervals(intervals).toFixed(2)),
    hasSubagentCalls,
    genIntervalsByStep
  };
}

function stripHeredocsAndHereStrings(raw) {
  let text = String(raw || '');
  text = text.replace(/@'[\s\S]*?'@/g, '""');
  text = text.replace(/@"[\s\S]*?"@/g, '""');
  text = text.replace(/(<<[-~]?\s*['"]?([A-Za-z_][A-Za-z0-9_-]*)['"]?[^\r\n]*)\r?\n[\s\S]*?(?:\r?\n[ \t]*\2(?=\r?\n|$)|$)/g, '$1 ');
  return text;
}

function splitShellSegments(raw) {
  const cleaned = stripHeredocsAndHereStrings(raw);
  const segments = [];
  let cur = '';
  let quote = null;
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];

    if (quote) {
      cur += ch;
      if ((ch === '\\' || ch === '`') && i + 1 < cleaned.length && quote === '"') {
        cur += next;
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '\\' || ch === '`') {
      cur += ch;
      if (i + 1 < cleaned.length) {
        cur += next;
        i++;
      }
      continue;
    }

    if (ch === '\'' || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }

    if (ch === '(') { parenDepth++; cur += ch; continue; }
    if (ch === ')') { if (parenDepth > 0) parenDepth--; cur += ch; continue; }
    if (ch === '{') { braceDepth++; cur += ch; continue; }
    if (ch === '}') { if (braceDepth > 0) braceDepth--; cur += ch; continue; }

    if (parenDepth === 0 && braceDepth === 0) {
      if (ch === '\r') continue;
      if (ch === '\n' || ch === ';') {
        if (cur.trim()) segments.push(cur);
        cur = '';
        continue;
      }
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        if (cur.trim()) segments.push(cur);
        cur = '';
        i++;
        continue;
      }
      if (ch === '|') {
        if (cur.trim()) segments.push(cur);
        cur = '';
        continue;
      }
    }

    cur += ch;
  }
  if (cur.trim()) segments.push(cur);
  return segments;
}

function tokenizeSegmentHead(seg) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote) {
      if ((ch === '\\' || ch === '`') && quote === '"' && i + 1 < seg.length) {
        cur += seg[++i];
        continue;
      }
      if (ch === quote) { quote = null; continue; }
      cur += ch;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
      if (tokens.length >= 10) break;
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function getCommandTextFromStep(s) {
  const direct = s?.runCommand?.commandLine || s?.runCommand?.command || '';
  if (direct && typeof direct === 'string') return direct;
  if (s?.type === 'CORTEX_STEP_TYPE_RUN_COMMAND' || s?.metadata?.toolCall?.name === 'run_command') {
    const rawArgs = s?.metadata?.toolCall?.argumentsJson;
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        const parsed = JSON.parse(rawArgs);
        const cmd = parsed?.CommandLine || parsed?.commandLine || parsed?.command || '';
        if (cmd && typeof cmd === 'string') return cmd;
      } catch {}
    }
  }
  return '';
}

function extractCommandsFromSteps(steps = []) {
  const counts = {};
  let totalCommands = 0;

  for (const s of Array.isArray(steps) ? steps : []) {
    const raw = getCommandTextFromStep(s);
    if (!raw || typeof raw !== 'string') continue;

    const segments = splitShellSegments(raw);
    for (let seg of segments) {
      seg = seg.trim().replace(/^[\(\{\!\s]+/, '');
      if (!seg || seg.startsWith('#')) continue;
      if (/^\$[A-Za-z0-9_:]+\s*=/.test(seg)) continue;

      const tokens = tokenizeSegmentHead(seg);
      let idx = 0;
      while (idx < tokens.length) {
        const tok = tokens[idx];
        if (!tok) { idx++; continue; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || /^\$[A-Za-z0-9_:]+\s*=/.test(tok)) { idx++; continue; }
        const clean = tok.replace(/^["'`&]+|["'`,;\)\}]+$/g, '');
        if (!clean) { idx++; continue; }
        const normPath = clean.replace(/\\/g, '/');
        let base = normPath.split('/').pop();
        if (!base) { idx++; continue; }
        base = base.replace(/\.(exe|cmd|bat|ps1)$/i, '');
        const lowerBase = base.toLowerCase();
        if (SHELL_WRAPPERS.has(lowerBase)) { idx++; continue; }
        if (SHELL_SKIP_WORDS.has(lowerBase) || /^[\[\]\(\)\{\}<>0-9$&|]+$/.test(base)) {
          break;
        }
        if (/^[A-Za-z][A-Za-z0-9._+-]*$/.test(base)) {
          counts[base] = (counts[base] || 0) + 1;
          totalCommands++;
        }
        break;
      }
    }
  }

  return { counts, totalCommands };
}

function extractProjectBaseFromUriOrPath(raw) {
  const norm = normalizeFsPath(raw).replace(/\/+$/, '');
  if (!norm) return '';
  const base = path.posix.basename(norm);
  if (!base || base === '/' || base === '.' || /^[a-zA-Z]:$/.test(base)) return '';
  if (IGNORED_PROJECT_DIRS.has(base.toLowerCase())) return '';
  return base;
}

function detectProjectName(summary, steps = []) {
  const workspaces = [
    ...(Array.isArray(summary?.workspaces) ? summary.workspaces : []),
    ...(Array.isArray(summary?.trajectoryMetadata?.workspaces) ? summary.trajectoryMetadata.workspaces : [])
  ];
  for (const ws of workspaces) {
    const uri = ws?.workspaceFolderAbsoluteUri || ws?.gitRootAbsoluteUri || ws?.rootUri || ws?.path || '';
    const base = extractProjectBaseFromUriOrPath(uri);
    if (base) return base;
  }

  const wsUris = Array.isArray(summary?.trajectoryMetadata?.workspaceUris) ? summary.trajectoryMetadata.workspaceUris : [];
  for (const uri of wsUris) {
    const base = extractProjectBaseFromUriOrPath(uri);
    if (base) return base;
  }

  const pid = String(summary?.trajectoryMetadata?.projectId || '').trim();
  if (pid && pid !== 'outside-of-project' && !/^[a-f\d-]{36}$/i.test(pid)) {
    return pid;
  }

  const dirCounts = {};
  const homeRaw = os.homedir() || process.env.HOME || process.env.USERPROFILE || '';
  const homeNorm = normalizeFsPath(homeRaw).replace(/\/+$/, '');
  for (const s of Array.isArray(steps) ? steps : []) {
    const p = extractPathFromStep(s);
    if (!p || p.includes('/.gemini/') || p.startsWith('/tmp/') || p.startsWith('/var/')) continue;
    let rel = p;
    if (homeNorm && p.toLowerCase().startsWith((homeNorm + '/').toLowerCase())) {
      rel = p.slice(homeNorm.length + 1);
    } else {
      rel = p.replace(/^[a-zA-Z]:\/+/, '').replace(/^\/+/, '');
    }
    const segs = rel.split('/').filter(Boolean);
    for (const seg of segs.slice(0, -1)) {
      if (!seg || seg.startsWith('.') || /^[a-zA-Z]:$/.test(seg)) continue;
      if (IGNORED_PROJECT_DIRS.has(seg.toLowerCase())) continue;
      dirCounts[seg] = (dirCounts[seg] || 0) + 1;
      break;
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

function cleanSearchSegment(raw, maxLen) {
  const txt = String(raw || '')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!txt) return '';
  return txt.length > maxLen ? txt.slice(0, maxLen).trimEnd() : txt;
}

function pickBalancedSegments(segments, budget) {
  if (!segments.length || budget <= 0) return '';
  const deduped = [];
  for (const seg of segments) {
    if (!seg || seg === deduped[deduped.length - 1]) continue;
    deduped.push(seg);
  }
  const joinedAll = deduped.join(' \n ');
  if (joinedAll.length <= budget) return joinedAll;

  const head = [];
  const tail = [];
  let left = 0;
  let right = deduped.length - 1;
  let used = 0;
  while (left <= right) {
    const h = deduped[left++];
    if (used + h.length + 3 <= budget || head.length === 0) {
      head.push(h);
      used += h.length + 3;
    } else {
      break;
    }
    if (left <= right) {
      const t = deduped[right--];
      if (used + t.length + 3 <= budget) {
        tail.unshift(t);
        used += t.length + 3;
      } else {
        break;
      }
    }
  }
  const combined = [...head, ...tail].join(' \n ');
  return combined.length > budget ? combined.slice(0, budget).trimEnd() : combined;
}

function buildConversationSearchText(steps = [], maxChars = 6000) {
  const userSegs = [];
  const otherSegs = [];

  for (const s of Array.isArray(steps) ? steps : []) {
    if (!s || typeof s !== 'object') continue;
    if (s.userInput) {
      const raw = s.userInput.userResponse || (s.userInput.items || []).map(x => x?.text || '').join(' ');
      const seg = cleanSearchSegment(raw, 600);
      if (seg) userSegs.push(seg);
    }
    if (s.plannerResponse) {
      const raw = s.plannerResponse.modifiedResponse || s.plannerResponse.response || '';
      const seg = cleanSearchSegment(raw, 400);
      if (seg) otherSegs.push(seg);
    }
    if (s.taskBoundary) {
      const raw = [s.taskBoundary.taskName, s.taskBoundary.taskSummary].filter(Boolean).join(' ');
      const seg = cleanSearchSegment(raw, 240);
      if (seg) otherSegs.push(seg);
    }
  }

  const rawOtherLen = otherSegs.join(' \n ').length;
  const minUserBudget = Math.floor(maxChars * 0.65);
  const userBudget = rawOtherLen < (maxChars - minUserBudget)
    ? Math.max(0, maxChars - rawOtherLen - 3)
    : minUserBudget;

  const userPart = pickBalancedSegments(userSegs, userBudget);
  const remBudget = Math.max(0, maxChars - (userPart ? userPart.length + 3 : 0));
  const otherPart = pickBalancedSegments(otherSegs, remBudget);
  return [userPart, otherPart].filter(Boolean).join(' \n ').slice(0, maxChars).trim();
}

function midTokNum(range) {
  if (!range) return 0;
  return Math.max(0, Math.round(((Number(range.low) || 0) + (Number(range.high) || 0)) / 2));
}

function resolveConversationTitle(summary, session = null, id = '') {
  const tm = summary?.trajectoryMetadata || {};
  const spec = tm.subagentSpec || {};
  const candidates = [
    summary?.annotations?.title,
    summary?.summary,
    summary?.title,
    spec.role,
    spec.displayName,
    spec.name,
    spec.typeName,
    session?.firstUserTitle
  ];
  for (const cand of candidates) {
    const text = String(cand || '').trim();
    if (text) return text;
  }
  return id ? String(id).slice(0, 8) : '未命名对话';
}

function buildStepIndexMap(steps = []) {
  const map = new Map();
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!s || typeof s !== 'object') continue;
    const gIdx = getStepGlobalIndex(s, i);
    map.set(gIdx, s);
    if (!map.has(i)) map.set(i, s);
  }
  return map;
}

function isSkillStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.viewFile?.isSkillFile === true) return true;
  const p = extractPathFromStep(step);
  return Boolean(p && /(?:^|\/)skills\/([^\/]+)\/SKILL\.md$/i.test(p));
}

function isInjectedUserMessage(mp, step) {
  if (step?.checkpoint || step?.systemMessage) return true;
  const txt = String(mp?.prompt || '');
  if (!txt) return false;
  return txt.startsWith('<CONTEXT_SUMMARY>') || txt.includes('<SYSTEM_MESSAGE>') || txt.startsWith('The following is a <SYSTEM_MESSAGE>');
}

function measureMessagePromptWeights(richGm, steps = []) {
  const cm = richGm?.chatModel;
  const prompts = Array.isArray(cm?.messagePrompts) ? cm.messagePrompts : [];
  if (!prompts.length) return null;

  const stepByIdx = buildStepIndexMap(steps);
  const weights = {
    system: 0,
    definitions: 0,
    user: 0,
    injected: 0,
    skill: 0,
    tools: 0,
    thinking: 0,
    assistant: 0
  };

  let msgPromptTokensSum = 0;
  for (const mp of prompts) {
    if (!mp || typeof mp !== 'object') continue;
    const numTok = Math.max(0, Number(mp.numTokens || 0) || 0);
    if (numTok <= 0) continue;
    msgPromptTokensSum += numTok;

    const stepIdx = mp.stepIdx !== undefined && mp.stepIdx !== null ? Number(mp.stepIdx) : null;
    const step = Number.isInteger(stepIdx) ? stepByIdx.get(stepIdx) : null;
    const src = String(mp.source || '');

    if (src === 'CHAT_MESSAGE_SOURCE_USER') {
      if (isInjectedUserMessage(mp, step)) {
        weights.injected += numTok;
      } else {
        weights.user += numTok;
      }
    } else if (src === 'CHAT_MESSAGE_SOURCE_TOOL') {
      if (isSkillStep(step)) {
        weights.skill += numTok;
      } else {
        weights.tools += numTok;
      }
    } else if (src === 'CHAT_MESSAGE_SOURCE_SYSTEM') {
      const thinkChars = String(mp.thinking || '').length;
      const respChars = String(mp.prompt || '').length;
      const toolChars = Array.isArray(mp.toolCalls) && mp.toolCalls.length > 0
        ? JSON.stringify(mp.toolCalls).length
        : 0;
      const charSum = thinkChars + respChars + toolChars;
      if (charSum > 0) {
        weights.thinking += numTok * (thinkChars / charSum);
        weights.assistant += numTok * (respChars / charSum);
        weights.tools += numTok * (toolChars / charSum);
      } else {
        weights.assistant += numTok;
      }
    } else {
      weights.injected += numTok;
    }
  }

  const sysMid = midTokNum(
    core.measure((cm.promptSections || []).map(p => p.content || '').join('\n') || cm.systemPrompt || '')
  );
  const defMid = midTokNum(core.measure(JSON.stringify(cm.tools || [])));
  const sysDefSum = sysMid + defMid;

  const u = cm.usage || (Array.isArray(cm.retryInfos) && cm.retryInfos.length ? cm.retryInfos[cm.retryInfos.length - 1]?.usage : null) || {};
  const actualInput = Math.max(0, Number(u.inputTokens || 0) || 0) +
    Math.max(0, Number(u.cacheReadTokens || 0) || 0) +
    Math.max(0, Number(u.cacheCreationInputTokens ?? u.cacheWriteTokens ?? u.cacheWriteInputTokens ?? 0) || 0);

  if (actualInput > 0 && sysDefSum > 0) {
    const overhead = Math.max(0, actualInput - msgPromptTokensSum);
    if (overhead > 0) {
      weights.system = Math.round(overhead * (sysMid / sysDefSum));
      weights.definitions = Math.max(0, Math.round(overhead - weights.system));
    } else {
      weights.system = sysMid;
      weights.definitions = defMid;
    }
  } else {
    weights.system = sysMid;
    weights.definitions = defMid;
  }

  for (const cat of TOKEN_CATEGORIES) {
    weights[cat.key] = Math.round(weights[cat.key] || 0);
  }
  return weights;
}

function computeConversationInsights(summary, steps = [], gmRows = [], options = {}) {
  const id = String(options.id || summary?.trajectoryId || '');
  const list = Array.isArray(steps) ? steps : [];
  const rows = Array.isArray(gmRows) ? gmRows : [];
  const fallbackDate = summary?.lastModifiedTime || summary?.createdTime || summary?.trajectoryMetadata?.createdAt || new Date().toISOString();

  const session = core.analyzeSteps(list);
  const resolved = resolveLatestAndCalls(rows, id, session, { steps: list, fallbackDate });
  const latest = resolved.latest;

  let richGm = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const cm = rows[i]?.chatModel;
    if (cm && (cm.messagePrompts?.length || cm.promptSections?.length || cm.tools?.length)) {
      richGm = rows[i];
      break;
    }
  }
  const systemSourceModel = richGm?.chatModel || resolved.referenceChatModel || resolved.latestModel;
  const systemRange = systemSourceModel
    ? core.measure((systemSourceModel.promptSections || []).map(p => p.content || '').join('\n') || systemSourceModel.systemPrompt || '')
    : core.empty();
  const defRange = systemSourceModel ? core.measure(JSON.stringify(systemSourceModel.tools || [])) : core.empty();

  const skillStats = extractSkillLoadsFromSteps(list);
  const toolStats = extractToolCallsFromSteps(list);
  const commandStats = extractCommandsFromSteps(list);

  let tokenWeights = measureMessagePromptWeights(richGm, list);
  if (!tokenWeights) {
    // Fallback heuristic breakdown when messagePrompts are unavailable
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

    tokenWeights = {
      system: midTokNum(systemRange),
      definitions: midTokNum(defRange),
      user: midTokNum(session.groups.user),
      injected: injectedTextTokens,
      skill: skillTokens,
      tools: remainingToolTokens,
      thinking: midTokNum(session.groups.thinking),
      assistant: midTokNum(session.groups.assistant)
    };
  }

  // Timing breakdown across gmRows and steps
  const stepByIdx = buildStepIndexMap(list);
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
      const genIntervals = [];
      let gmToolCalls = 0;
      let toolArgsMeasureTok = 0;
      for (const idx of indices) {
        const iv = toolStats.genIntervalsByStep.get(Number(idx));
        if (iv) genIntervals.push(iv);
        const st = stepByIdx.get(Number(idx)) || list[idx];
        if (Array.isArray(st?.plannerResponse?.toolCalls)) {
          gmToolCalls += st.plannerResponse.toolCalls.length;
          for (const tc of st.plannerResponse.toolCalls) {
            if (tc?.argumentsJson) {
              toolArgsMeasureTok += midTokNum(core.measure(tc.argumentsJson));
            }
          }
        }
        if (st?.metadata?.toolCall?.argumentsJson) {
          toolArgsMeasureTok += midTokNum(core.measure(st.metadata.toolCall.argumentsJson));
        }
      }

      const realToolArgsSec = genIntervals.length ? core.mergeTimeIntervals(genIntervals) : 0;
      if (realToolArgsSec > 0) {
        const boundedArgsSec = Math.min(sSec, realToolArgsSec);
        toolArgsSec += boundedArgsSec;
        const remStreamSec = Math.max(0, sSec - boundedArgsSec);
        const textDenom = thinkTok + respTok;
        if (textDenom > 0) {
          thinkingSec += remStreamSec * (thinkTok / textDenom);
          responseSec += remStreamSec * (respTok / textDenom);
        } else if (remStreamSec > 0) {
          responseSec += remStreamSec;
        }
      } else {
        const toolArgWeight = toolArgsMeasureTok > 0 ? toolArgsMeasureTok : (gmToolCalls > 0 ? gmToolCalls * 40 : 0);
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
  }

  // Active wall intervals (excluding passive wait tools & bounded per step to <= 600s)
  const activeIntervals = [];
  for (const s of list) {
    const m = s?.metadata || {};
    const toolName = m.toolCall?.name ? String(m.toolCall.name).trim() : (STEP_TYPE_TOOL_MAP[s.type] || '');
    if (toolName && PASSIVE_WAIT_TOOLS.has(toolName)) continue;
    const st = core.parseTimestampMs(m.startedAt) ?? core.parseTimestampMs(m.createdAt);
    const ed = core.parseTimestampMs(m.completedAt) ?? core.parseTimestampMs(m.finishedGeneratingAt);
    if (st !== null && ed !== null && ed > st) {
      const boundedEnd = Math.min(ed, st + MAX_STEP_ACTIVE_SEC * 1000);
      activeIntervals.push([st, boundedEnd]);
    }
  }
  const mergedWall = core.mergeTimeIntervals(activeIntervals);
  const effectiveToolExecSec = toolStats.mergedExecSec;
  const measuredSum = waitSec + thinkingSec + responseSec + toolArgsSec + effectiveToolExecSec;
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
      thinkingTokens: c.thinkingTokens || 0,
      responseTokens: c.responseTokens || 0,
      totalTokens: c.totalTokens,
      hasInputCacheFields: c.hasInputCacheFields,
      dateKey: dk,
      costUsd: costInfo.costUsd,
      priced: costInfo.priced
    });
  }

  const sessionTotals = core.summarizeSessionTotals(enrichedCalls);
  const sessionCache = core.summarizeCacheReadStats(resolved.calls);
  const title = resolveConversationTitle(summary, session, id);
  const tm = summary?.trajectoryMetadata || {};
  const spec = tm.subagentSpec || null;
  const subagentRole = String(spec?.role || spec?.displayName || spec?.name || spec?.typeName || '').trim();
  const parentConversationId = String(tm.parentConversationId || '').trim() || null;
  const rootConversationId = String(tm.rootConversationId || '').trim() || null;
  const isSubagent = Boolean(spec || parentConversationId);
  const projectId = String(tm.projectId || '').trim() || null;
  const createdTime = String(summary?.createdTime || tm.createdAt || fallbackDate);
  const lastModifiedTime = String(summary?.lastModifiedTime || createdTime);
  const dateKey = core.formatLocalDateKey(lastModifiedTime) || core.formatLocalDateKey(createdTime);

  return {
    id,
    title,
    isRemote: Boolean(options.isRemote),
    remoteHost: String(options.remoteHost || '').trim(),
    fromLedger: Boolean(options.fromLedger),
    isSubagent,
    subagentRole,
    parentConversationId,
    rootConversationId,
    projectId,
    hasSubagentCalls: Boolean(toolStats.hasSubagentCalls),
    sideQuestionCascadeIds: Array.isArray(summary?.annotations?.sideQuestionCascadeIds)
      ? summary.annotations.sideQuestionCascadeIds.filter(Boolean)
      : [],
    projectName: detectProjectName(summary, list),
    archived: Boolean(summary?.annotations?.archived),
    status: summary?.status || null,
    createdTime,
    lastModifiedTime,
    dateKey,
    turns: session.userMessages,
    steps: Number(summary?.stepCount ?? list.length),
    lastMessage: getStepLastMessagePreview(list),
    searchText: buildConversationSearchText(list),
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
      toolExecSec: effectiveToolExecSec,
      toolExecCount: toolStats.totalCalls,
      otherSec: Number(otherSec.toFixed(2)),
      activeDurationSec: Number(activeDurationSec.toFixed(2)),
      outputTokens: totalOutputTokens,
      streamingSec: Number(totalStreamingSec.toFixed(2))
    },
    skills: skillStats,
    tools: {
      counts: toolStats.counts,
      totalCalls: toolStats.totalCalls,
      totalExecSec: toolStats.totalExecSec,
      mergedExecSec: toolStats.mergedExecSec
    },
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

function mergeCountsMap(target, src) {
  for (const [k, v] of Object.entries(src || {})) {
    const n = Number(v || 0);
    if (n > 0) target[k] = (target[k] || 0) + n;
  }
}

function resolveRootConversationId(conv, byId, parentBySideQuestion = null) {
  if (!conv || !conv.id) return null;
  if (conv.rootConversationId && conv.rootConversationId !== conv.id && byId.has(conv.rootConversationId)) {
    return conv.rootConversationId;
  }
  let cur = conv;
  let topId = null;
  const visited = new Set([conv.id]);
  while (cur) {
    const pid = (cur.parentConversationId && cur.parentConversationId !== cur.id)
      ? cur.parentConversationId
      : (parentBySideQuestion?.get(cur.id) || null);
    if (!pid || visited.has(pid) || !byId.has(pid)) break;
    visited.add(pid);
    topId = pid;
    cur = byId.get(pid);
  }
  return topId;
}

function mergeSingleDayBucket(targetByDay, dk, srcBucket) {
  if (!srcBucket) return;
  if (!targetByDay[dk]) {
    targetByDay[dk] = {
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
  const b = targetByDay[dk];
  b.totalTokens += Number(srcBucket.totalTokens || 0);
  b.totalInput += Number(srcBucket.totalInput || 0);
  b.uncachedInput += Number(srcBucket.uncachedInput || 0);
  b.cacheRead += Number(srcBucket.cacheRead || 0);
  b.cacheWrite += Number(srcBucket.cacheWrite || 0);
  b.totalOutput += Number(srcBucket.totalOutput || 0);
  b.callCount += Number(srcBucket.callCount || 0);
  b.costUsd += Number(srcBucket.costUsd || 0);
  b.pricedCalls += Number(srcBucket.pricedCalls || 0);
  if (Array.isArray(srcBucket.calls) && srcBucket.calls.length) {
    const seen = new Set(b.calls.map(c => c?.callId).filter(Boolean));
    for (const c of srcBucket.calls) {
      if (c?.callId && seen.has(c.callId)) continue;
      if (c?.callId) seen.add(c.callId);
      b.calls.push(c);
    }
  }
}

function mergeSubagentsIntoRootRecords(convRecords = []) {
  const valid = (Array.isArray(convRecords) ? convRecords : []).filter(c => c && c.id);
  const byId = new Map(valid.map(c => [c.id, c]));
  const parentBySideQuestion = new Map();
  for (const conv of valid) {
    for (const sqId of Array.isArray(conv.sideQuestionCascadeIds) ? conv.sideQuestionCascadeIds : []) {
      if (sqId && sqId !== conv.id && !parentBySideQuestion.has(sqId)) {
        parentBySideQuestion.set(sqId, conv.id);
      }
    }
  }
  const childrenByRoot = new Map();
  const rootEntries = [];

  for (const conv of valid) {
    const rootId = resolveRootConversationId(conv, byId, parentBySideQuestion);
    if (rootId && byId.has(rootId)) {
      if (!childrenByRoot.has(rootId)) childrenByRoot.set(rootId, []);
      childrenByRoot.get(rootId).push(conv);
    } else {
      rootEntries.push(conv);
    }
  }

  return rootEntries.map(root => {
    const children = childrenByRoot.get(root.id) || [];
    if (!children.length) {
      return { ...root, _mergedChildren: [] };
    }

    const allGroup = [root, ...children];
    const mergedByDay = {};
    for (const rec of allGroup) {
      for (const [dk, bucket] of Object.entries(rec.byDay || {})) {
        mergeSingleDayBucket(mergedByDay, dk, bucket);
      }
    }

    const totals = {
      totalTokens: 0,
      totalInput: 0,
      uncachedInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalOutput: 0,
      thinkingTokens: 0,
      callCount: 0,
      cacheReadPct: null,
      costUsd: null,
      priced: false
    };
    let sumCostUsd = 0;
    for (const rec of allGroup) {
      const t = rec.totals || {};
      totals.totalTokens += Number(t.totalTokens || 0);
      totals.totalInput += Number(t.totalInput || 0);
      totals.uncachedInput += Number(t.uncachedInput || 0);
      totals.cacheRead += Number(t.cacheRead || 0);
      totals.cacheWrite += Number(t.cacheWrite || 0);
      totals.totalOutput += Number(t.totalOutput || 0);
      totals.thinkingTokens += Number(t.thinkingTokens || 0);
      totals.callCount += Number(t.callCount || 0);
      if (t.priced && t.costUsd !== null && t.costUsd !== undefined) {
        sumCostUsd += Number(t.costUsd || 0);
        totals.priced = true;
      }
    }
    totals.cacheReadPct = totals.totalInput > 0
      ? Number(((totals.cacheRead / totals.totalInput) * 100).toFixed(2))
      : null;
    totals.costUsd = totals.priced ? Number(sumCostUsd.toFixed(6)) : null;

    const tokenWeights = {};
    for (const cat of TOKEN_CATEGORIES) tokenWeights[cat.key] = 0;
    for (const rec of allGroup) {
      for (const cat of TOKEN_CATEGORIES) {
        tokenWeights[cat.key] += Number(rec.tokenWeights?.[cat.key] || 0);
      }
    }

    const timing = {
      waitSec: 0, modelCalls: 0,
      thinkingSec: 0, thinkingBlocks: 0,
      responseSec: 0, responseBlocks: 0,
      toolArgsSec: 0, toolArgBlocks: 0,
      toolExecSec: 0, toolExecCount: 0,
      otherSec: 0, activeDurationSec: 0,
      outputTokens: 0, streamingSec: 0
    };
    for (const rec of allGroup) {
      for (const k of Object.keys(timing)) {
        timing[k] += Number(rec.timing?.[k] || 0);
      }
    }
    for (const k of ['waitSec', 'thinkingSec', 'responseSec', 'toolArgsSec', 'toolExecSec', 'otherSec', 'activeDurationSec', 'streamingSec']) {
      timing[k] = Number(timing[k].toFixed(2));
    }

    const skillCounts = {};
    let totalLoads = 0;
    let skillTokensEstimate = 0;
    const toolCounts = {};
    let totalToolCalls = 0;
    let totalToolExecSec = 0;
    let mergedToolExecSec = 0;
    const commandCounts = {};
    let totalCommands = 0;
    let totalTurns = 0;
    let totalSteps = 0;

    for (const rec of allGroup) {
      mergeCountsMap(skillCounts, rec.skills?.counts);
      totalLoads += Number(rec.skills?.totalLoads || 0);
      skillTokensEstimate += Number(rec.skills?.textTokensEstimate || 0);
      mergeCountsMap(toolCounts, rec.tools?.counts);
      totalToolCalls += Number(rec.tools?.totalCalls || 0);
      totalToolExecSec += Number(rec.tools?.totalExecSec || 0);
      mergedToolExecSec += Number(rec.tools?.mergedExecSec || 0);
      mergeCountsMap(commandCounts, rec.commands?.counts);
      totalCommands += Number(rec.commands?.totalCommands || 0);
      totalTurns += Number(rec.turns || 0);
      totalSteps += Number(rec.steps || 0);
    }

    let minCreatedMs = Infinity;
    let minCreatedIso = root.createdTime;
    let maxModMs = -Infinity;
    let maxModIso = root.lastModifiedTime;
    for (const rec of allGroup) {
      const cMs = core.parseTimestampMs(rec.createdTime);
      if (cMs !== null && cMs < minCreatedMs) {
        minCreatedMs = cMs;
        minCreatedIso = rec.createdTime;
      }
      const mMs = core.parseTimestampMs(rec.lastModifiedTime);
      if (mMs !== null && mMs > maxModMs) {
        maxModMs = mMs;
        maxModIso = rec.lastModifiedTime;
      }
    }

    const fallbackMsg = root.lastMessage || children
      .slice()
      .sort((a, b) => (Date.parse(b.lastModifiedTime || '') || 0) - (Date.parse(a.lastModifiedTime || '') || 0))
      .find(c => c.lastMessage)?.lastMessage || '';

    const mergedSearchText = [
      String(root.searchText || '').slice(0, 7000),
      ...children.map(c => c.searchText).filter(Boolean)
    ].filter(Boolean).join(' \n ').slice(0, 10000);

    const isAnyRunning = allGroup.some(r => r.status === 'CASCADE_RUN_STATUS_RUNNING');
    const hasSubagentCalls = allGroup.some(r => r.hasSubagentCalls);
    const isRemote = Boolean(root.isRemote || children.some(c => c.isRemote));
    const remoteHost = String(root.remoteHost || children.find(c => c.remoteHost)?.remoteHost || '').trim();
    const fromLedger = Boolean(root.fromLedger && children.every(c => c.fromLedger));
    const resolvedProjectName = (root.projectName && root.projectName !== '默认项目')
      ? root.projectName
      : (allGroup.find(r => r.projectName && r.projectName !== '默认项目')?.projectName || root.projectName || '默认项目');

    return {
      ...root,
      isRemote,
      remoteHost,
      fromLedger,
      projectName: resolvedProjectName,
      hasSubagentCalls,
      status: isAnyRunning ? 'CASCADE_RUN_STATUS_RUNNING' : root.status,
      createdTime: minCreatedIso,
      lastModifiedTime: maxModIso,
      dateKey: core.formatLocalDateKey(maxModIso) || root.dateKey,
      turns: totalTurns,
      steps: totalSteps,
      lastMessage: fallbackMsg,
      searchText: mergedSearchText,
      latestContext: root.latestContext,
      totals,
      tokenWeights,
      timing,
      skills: {
        counts: skillCounts,
        totalLoads,
        textTokensEstimate: skillTokensEstimate
      },
      tools: {
        counts: toolCounts,
        totalCalls: totalToolCalls,
        totalExecSec: Number(totalToolExecSec.toFixed(2)),
        mergedExecSec: Number(mergedToolExecSec.toFixed(2))
      },
      commands: {
        counts: commandCounts,
        totalCommands
      },
      byDay: mergedByDay,
      _mergedChildren: children.slice()
    };
  });
}

function aggregateInsightsOverview(convRecords = [], options = {}) {
  const list = mergeSubagentsIntoRootRecords(Array.isArray(convRecords) ? convRecords : []);
  const projectNameByProjectId = new Map();
  for (const conv of list) {
    const candidates = [conv, ...(Array.isArray(conv._mergedChildren) ? conv._mergedChildren : [])];
    for (const item of candidates) {
      if (item?.projectId && item.projectId !== 'outside-of-project' && item.projectName && item.projectName !== '默认项目') {
        if (!projectNameByProjectId.has(item.projectId)) {
          projectNameByProjectId.set(item.projectId, item.projectName);
        }
      }
    }
  }
  for (const conv of list) {
    if ((!conv.projectName || conv.projectName === '默认项目') && conv.projectId && projectNameByProjectId.has(conv.projectId)) {
      conv.projectName = projectNameByProjectId.get(conv.projectId);
    }
  }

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
  const titleById = new Map(list.map(c => [c.id, c.title]));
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
          const outTok = Math.max(0, Number(c.outputTokens || 0));
          const thinkTok = Math.max(0, Number(c.thinkingTokens || 0));
          const respTok = Math.max(0, c.responseTokens != null ? Number(c.responseTokens) : (outTok - thinkTok));
          scopedApiOutputSum += outTok;
          scopedApiThinkingSum += thinkTok;
          scopedApiResponseSum += respTok;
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

    // Distribute scoped tokens using conversation's 8-category weights (anchoring output when API output is known)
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

    const rootTitle = conv.rootConversationId && conv.rootConversationId !== conv.id ? titleById.get(conv.rootConversationId) : '';
    const immediateParentTitle = conv.parentConversationId && conv.parentConversationId !== conv.id ? titleById.get(conv.parentConversationId) : '';
    const parentTitle = String(rootTitle || immediateParentTitle || '').trim();

    const subagents = [];
    let subagentTokens = 0;
    let subagentCostUsd = 0;
    let subagentPriced = false;
    for (const ch of Array.isArray(conv._mergedChildren) ? conv._mergedChildren : []) {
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

  // Build dailySeries aligned with selected range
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

  // 8-category token breakdown (anchor thinking/assistant to exact API output when available)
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
  resolveConversationTitle,
  buildConversationSearchText,
  mergeSubagentsIntoRootRecords,
  computeConversationInsights,
  aggregateInsightsOverview
};
