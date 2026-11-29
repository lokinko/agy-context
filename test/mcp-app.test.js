'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('os');
const path = require('path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const { resolveLsConnection, normalizeLsAddress } = require('../mcp-app/src/ls-client');
const { installPlugin } = require('../mcp-app/install-plugin');
const { lookupModelPricing, estimateCallCostUsd, formatCurrency } = require('../mcp-app/src/pricing');
const {
  extractSkillLoadsFromSteps,
  extractToolCallsFromSteps,
  extractCommandsFromSteps,
  computeConversationInsights,
  aggregateInsightsOverview
} = require('../mcp-app/src/insights-aggregator');

function createJsonRpcClient(child) {
  let buf = '';
  let nextId = 1;
  const pending = new Map();

  child.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
    }
  });

  return {
    request(method, params = {}, timeoutMs = 5000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            reject(new Error(`Timeout waiting for ${method}`));
          }
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    }
  };
}

describe('MCP App plugin (context-viewer)', () => {
  let tmpDir;
  let mockServer;
  let mockPort;
  const cascadeId = '11111111-2222-3333-4444-555555555555';

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mcp-app-'));
    const nowIso = new Date().toISOString();
    mockServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url.startsWith('/exa.language_server_pb.LanguageServerService/')) {
        if (req.headers['x-codeium-csrf-token'] !== 'mock-csrf-123') {
          res.writeHead(401);
          res.end('unauthorized');
          return;
        }
        const rpcMethod = req.url.split('/').pop();
        let body = '';
        req.on('data', d => { body += d; });
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (rpcMethod === 'GetAllCascadeTrajectories') {
            res.end(JSON.stringify({
              trajectorySummaries: {
                [cascadeId]: {
                  summary: 'Mock Insights Session',
                  status: 'CASCADE_RUN_STATUS_IDLE',
                  stepCount: 4,
                  lastModifiedTime: nowIso,
                  createdTime: nowIso,
                  workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/demo/my-project' }]
                }
              }
            }));
          } else if (rpcMethod === 'GetCascadeTrajectory') {
            res.end(JSON.stringify({
              status: 'CASCADE_RUN_STATUS_IDLE',
              lastModifiedTime: nowIso,
              numTotalSteps: 4,
              numTotalGeneratorMetadata: 1,
              trajectory: {
                steps: [
                  { userInput: { userResponse: 'hello world' }, metadata: { createdAt: nowIso } },
                  {
                    type: 'CORTEX_STEP_TYPE_VIEW_FILE',
                    viewFile: { absolutePathUri: 'file:///Users/demo/.gemini/skills/plugin/SKILL.md' },
                    metadata: {
                      createdAt: nowIso,
                      startedAt: nowIso,
                      completedAt: new Date(Date.now() + 2000).toISOString(),
                      toolCall: { name: 'read_file', argumentsJson: '{"Path":"/Users/demo/.gemini/skills/plugin/SKILL.md"}' }
                    }
                  },
                  {
                    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
                    runCommand: { commandLine: 'cd /Users/demo && git status | head -n 5 && node -v' },
                    metadata: {
                      createdAt: nowIso,
                      startedAt: nowIso,
                      completedAt: new Date(Date.now() + 3000).toISOString(),
                      toolCall: { name: 'run_command' }
                    }
                  },
                  {
                    plannerResponse: {
                      response: 'done',
                      thinking: 'reasoning',
                      toolCalls: [{ id: 't1' }]
                    },
                    metadata: { createdAt: nowIso }
                  }
                ],
                generatorMetadata: [
                  {
                    invocationId: 'inv-1',
                    stepIndices: [3],
                    createdAt: nowIso,
                    chatModel: {
                      modelDisplayName: 'Gemini 4 Neon (High)',
                      timeToFirstToken: '0.5s',
                      streamingDuration: '2.0s',
                      usage: {
                        inputTokens: 1500,
                        cacheCreationInputTokens: 500,
                        cacheReadTokens: 8000,
                        outputTokens: 300,
                        thinkingOutputTokens: 100,
                        responseOutputTokens: 200
                      },
                      chatStartMetadata: {
                        contextWindowMetadata: { maxContextTokens: 100000 }
                      }
                    }
                  }
                ]
              }
            }));
          } else if (rpcMethod === 'GetCascadeTrajectoryGeneratorMetadata') {
            res.end(JSON.stringify({
              numTotalGeneratorMetadata: 1,
              generatorMetadata: [
                {
                  invocationId: 'inv-1',
                  stepIndices: [3],
                  createdAt: nowIso,
                  chatModel: {
                    modelDisplayName: 'Gemini 4 Neon (High)',
                    timeToFirstToken: '0.5s',
                    streamingDuration: '2.0s',
                    usage: {
                      inputTokens: 1500,
                      cacheCreationInputTokens: 500,
                      cacheReadTokens: 8000,
                      outputTokens: 300,
                      thinkingOutputTokens: 100,
                      responseOutputTokens: 200
                    },
                    chatStartMetadata: {
                      contextWindowMetadata: { maxContextTokens: 100000 }
                    }
                  }
                }
              ]
            }));
          } else if (rpcMethod === 'GetCascadeTrajectorySteps') {
            res.end(JSON.stringify({
              steps: [
                { userInput: { userResponse: 'hello world' }, metadata: { createdAt: nowIso } },
                { plannerResponse: { response: 'done' }, metadata: { createdAt: nowIso } }
              ]
            }));
          } else if (rpcMethod === 'RetrieveUserQuotaSummary') {
            res.end(JSON.stringify({
              response: {
                groups: [
                  {
                    displayName: 'Gemini Models',
                    description: 'Gemini 4 Neon',
                    buckets: [
                      { bucketId: 'g-5h', window: '5h', remainingFraction: 0.75, resetTime: new Date(Date.now() + 3600 * 1000).toISOString() },
                      { bucketId: 'g-w', window: 'weekly', remainingFraction: 0.9, resetTime: new Date(Date.now() + 86400 * 1000).toISOString() }
                    ]
                  }
                ]
              }
            }));
          } else {
            res.end('{}');
          }
        });
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
    mockPort = mockServer.address().port;
  });

  afterEach(async () => {
    await new Promise(r => mockServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('estimates model pricing and formats CNY/USD currency cleanly', () => {
    assert.equal(lookupModelPricing('Gemini 4 Neon (High)').id, 'gemini-4-neon');
    assert.equal(lookupModelPricing('Claude Opus 5.5').id, 'claude-opus');
    assert.equal(lookupModelPricing('Unknown Experimental Model'), null);

    const cost = estimateCallCostUsd({
      model: 'Gemini 4 Neon (High)',
      inputTokens: 1000000,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 1000000
    });
    assert.equal(cost.priced, true);
    assert.equal(cost.costUsd, 11.25);
    assert.equal(formatCurrency(10, { currency: 'USD' }), '$10.00');
    assert.equal(formatCurrency(10, { currency: 'CNY', usdToCny: 7.2 }), '¥72.00');
    assert.equal(formatCurrency(null, { currency: 'CNY' }), '—');
  });

  it('extracts skills, tools, shell commands, and aggregates insights overview with per-model stats', () => {
    const t0 = '2026-11-29T10:00:00Z';
    const t1 = '2026-11-29T10:00:05Z';
    const steps = [
      { userInput: { userResponse: 'run tests' }, metadata: { createdAt: t0 } },
      {
        type: 'CORTEX_STEP_TYPE_VIEW_FILE',
        viewFile: { absolutePathUri: 'file:///Users/demo/.gemini/skills/zhihu/SKILL.md' },
        metadata: { createdAt: t0, startedAt: t0, completedAt: t1, toolCall: { name: 'read_file' } }
      },
      {
        type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
        runCommand: { commandLine: 'cd /repo && ENV=1 python3 script.py | grep ok && git status' },
        metadata: { createdAt: t0, startedAt: t0, completedAt: t1, toolCall: { name: 'run_command' } }
      },
      {
        plannerResponse: { response: 'all good', thinking: 'hmm', toolCalls: [{ id: 'x' }] },
        metadata: { createdAt: t0, completedAt: t1 }
      }
    ];

    const skills = extractSkillLoadsFromSteps(steps);
    assert.equal(skills.totalLoads, 1);
    assert.equal(skills.counts.zhihu, 1);

    const tools = extractToolCallsFromSteps(steps);
    assert.equal(tools.totalCalls, 2);
    assert.equal(tools.counts.read_file, 1);
    assert.equal(tools.counts.run_command, 1);
    assert.equal(tools.totalExecSec, 10);

    const cmds = extractCommandsFromSteps(steps);
    assert.equal(cmds.totalCommands, 3);
    assert.equal(cmds.counts.python3, 1);
    assert.equal(cmds.counts.grep, 1);
    assert.equal(cmds.counts.git, 1);

    const gmRows = [
      {
        invocationId: 'c1',
        stepIndices: [3],
        createdAt: t0,
        chatModel: {
          modelDisplayName: 'Claude Opus 5.5',
          timeToFirstToken: '1.0s',
          streamingDuration: '2.0s',
          usage: {
            inputTokens: 1000,
            cacheCreationInputTokens: 500,
            cacheReadTokens: 8500,
            outputTokens: 200,
            thinkingOutputTokens: 100,
            responseOutputTokens: 100
          },
          chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 200000 } }
        }
      }
    ];

    const conv = computeConversationInsights(
      { trajectoryId: cascadeId, summary: 'Demo Session', createdTime: t0, lastModifiedTime: t1, workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/demo/zhihu-works' }] },
      steps,
      gmRows,
      { id: cascadeId }
    );
    assert.equal(conv.projectName, 'zhihu-works');
    assert.equal(conv.turns, 1);
    assert.equal(conv.totals.totalTokens, 10200);
    assert.equal(conv.totals.priced, true);

    const ov = aggregateInsightsOverview([conv], { range: '30d', todayKey: '2026-11-29' });
    assert.equal(ov.kpis.totalSessions, 1);
    assert.equal(ov.kpis.totalTokens, 10200);
    assert.equal(ov.kpis.totalToolCalls, 2);
    assert.equal(ov.tokenBreakdown.items.length, 8);
    assert.equal(ov.timingBreakdown.items.length, 6);
    assert.equal(ov.modelUsage.length, 1);
    assert.equal(ov.modelUsage[0].model, 'Claude Opus 5.5');
    assert.equal(ov.modelUsage[0].priced, true);
    assert.equal(ov.activityHeatmap.length, 84);
    assert.equal(ov.skills.items[0].name, 'zhihu');
    assert.equal(ov.tools.items.length, 2);
    assert.equal(ov.commands.items.length, 3);
  });

  it('resolves LS connection from env localhost address or daemon hub fallback', () => {
    assert.equal(normalizeLsAddress('localhost:5387'), 'http://127.0.0.1:5387');

    const fromEnv = resolveLsConnection({
      env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok-env' }
    });
    assert.deepEqual(fromEnv, {
      origin: 'http://127.0.0.1:5387',
      csrfToken: 'tok-env',
      source: 'env'
    });

    const daemonDir = path.join(tmpDir, 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(
      path.join(daemonDir, 'hub_12345.json'),
      JSON.stringify({ pid: process.pid, httpPort: 45123, csrfToken: 'tok-hub' }),
      'utf8'
    );
    const fromHub = resolveLsConnection({
      env: {},
      daemonDir,
      isPidAlive: pid => pid === process.pid
    });
    assert.equal(fromHub.origin, 'http://127.0.0.1:45123');
    assert.equal(fromHub.csrfToken, 'tok-hub');
    assert.equal(fromHub.source, 'daemon-hub');
  });

  it('installs a valid plugin directory with plugin.json, mcp_config.json, launcher, and UI bundle', () => {
    const targetDir = path.join(tmpDir, 'plugin-context-viewer');
    const res = installPlugin({ targetDir });
    for (const f of res.files) {
      assert.ok(fs.existsSync(f), `Expected installed file ${f}`);
    }

    const pluginManifest = JSON.parse(fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8'));
    assert.equal(pluginManifest.name, 'context-viewer');
    assert.equal(pluginManifest.displayName, 'Context Viewer');
    assert.equal(pluginManifest.logo, 'assets/logo.svg');
    assert.ok(Array.isArray(pluginManifest.suggestedPrompts) && pluginManifest.suggestedPrompts.length <= 3);

    const mcpConfig = JSON.parse(fs.readFileSync(path.join(targetDir, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(mcpConfig.mcpServers['context-viewer'].args, ['${PLUGIN_ROOT}/bin/context-viewer-mcp']);

    const launcher = path.join(targetDir, 'bin', 'context-viewer-mcp');
    execFileSync('bash', ['-n', launcher]);

    const appHtml = fs.readFileSync(path.join(targetDir, 'assets', 'app.html'), 'utf8');
    assert.ok(appHtml.includes('<!doctype html>'));
    assert.ok(appHtml.includes('上下文洞察'));
    assert.ok(Buffer.byteLength(appHtml, 'utf8') < 10 * 1024 * 1024);
  });

  it('serves MCP App insights tools, UI resource, detail view, and settings over stdio JSON-RPC', async () => {
    const stateDir = path.join(tmpDir, 'state');
    const serverPath = path.join(__dirname, '..', 'mcp-app', 'dist', 'server.cjs');
    const appHtmlPath = path.join(__dirname, '..', 'mcp-app', 'dist', 'app.html');
    const child = spawn(process.execPath, [serverPath, `--state-dir=${stateDir}`], {
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${mockPort}`,
        ANTIGRAVITY_CSRF_TOKEN: 'mock-csrf-123',
        ANTIGRAVITY_CONVERSATION_ID: cascadeId,
        CONTEXT_VIEWER_APP_HTML: appHtmlPath
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const rpc = createJsonRpcClient(child);
    try {
      const initRes = await rpc.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test-host', version: '1.0.0' }
      });
      assert.equal(initRes.serverInfo.name, 'context-viewer');
      rpc.notify('notifications/initialized', {});

      const toolsRes = await rpc.request('tools/list', {});
      const openTool = toolsRes.tools.find(t => t.name === 'open_context_viewer');
      assert.ok(openTool, 'open_context_viewer tool missing');
      assert.equal(openTool._meta?.ui?.resourceUri, 'ui://context-viewer/dashboard.html');
      assert.deepEqual(openTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
        { type: 'aux_pane', title: 'Context Viewer' },
        { type: 'global', title: 'Context Viewer' }
      ]);

      for (const appToolName of ['get_context_snapshot', 'get_conversation_detail', 'save_context_settings']) {
        const t = toolsRes.tools.find(x => x.name === appToolName);
        assert.ok(t, `${appToolName} missing`);
        assert.deepEqual(t._meta?.ui?.visibility, ['app']);
      }

      const resList = await rpc.request('resources/list', {});
      const uiRes = resList.resources.find(r => r.uri === 'ui://context-viewer/dashboard.html');
      assert.ok(uiRes, 'UI resource missing');
      assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');

      const readRes = await rpc.request('resources/read', { uri: 'ui://context-viewer/dashboard.html' });
      assert.equal(readRes.contents[0].mimeType, 'text/html;profile=mcp-app');
      assert.ok(readRes.contents[0].text.includes('<!doctype html>'));

      const openCall = await rpc.request('tools/call', { name: 'open_context_viewer', arguments: {} });
      assert.equal(openCall.structuredContent.ok, true);
      assert.equal(openCall.structuredContent.overview.kpis.totalSessions, 1);
      assert.equal(openCall.structuredContent.overview.kpis.totalTokens, 10300);
      assert.equal(openCall.structuredContent.overview.skills.items[0].name, 'plugin');
      assert.equal(openCall.structuredContent.overview.tools.totalCalls, 2);
      assert.equal(openCall.structuredContent.overview.commands.counts ? undefined : openCall.structuredContent.overview.commands.totalCommands, 3);
      assert.equal(openCall.structuredContent.overview.modelUsage[0].model, 'Gemini 4 Neon (High)');
      assert.equal(openCall.structuredContent.quota.groups.length, 1);

      const snapCall = await rpc.request('tools/call', {
        name: 'get_context_snapshot',
        arguments: { range: '7d', force: false }
      });
      assert.equal(snapCall.structuredContent.ok, true);
      assert.equal(snapCall.structuredContent.overview.dateRange.range, '7d');

      const detailCall = await rpc.request('tools/call', {
        name: 'get_conversation_detail',
        arguments: { conversationId: cascadeId }
      });
      assert.equal(detailCall.structuredContent.ok, true);
      assert.equal(detailCall.structuredContent.scan.latest.used, 10300);

      const saveCall = await rpc.request('tools/call', {
        name: 'save_context_settings',
        arguments: { customBudget: 150000, currency: 'USD', usdToCny: 7.1, autoRefresh: false }
      });
      assert.equal(saveCall.structuredContent.ok, true);
      assert.equal(saveCall.structuredContent.settings.customBudget, 150000);
      assert.equal(saveCall.structuredContent.settings.currency, 'USD');
      assert.equal(saveCall.structuredContent.settings.usdToCny, 7.1);
      assert.equal(saveCall.structuredContent.settings.autoRefresh, false);
    } finally {
      child.kill('SIGTERM');
    }
  });
});
