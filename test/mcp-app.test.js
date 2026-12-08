'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('os');
const path = require('path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const { resolveLsConnection, normalizeLsAddress, fetchInsightsOverview, fetchConversationDetail, discoverDiskConversations } = require('../mcp-app/src/ls-client');
const { sanitizeRemoteSshHosts, listSshConfigHosts } = require('../mcp-app/src/remote-ssh');
const { recordCallsToLedger, loadLedger } = require('../meter-collector');
const { installPlugin } = require('../mcp-app/install-plugin');
const { lookupModelPricing, estimateCallCostUsd, formatCurrency } = require('../mcp-app/src/pricing');
const {
  isStandaloneProject,
  groupSessionsByProject
} = require('../mcp-app/src/overview-client-aggregator');
const {
  extractSkillLoadsFromSteps,
  extractToolCallsFromSteps,
  extractCommandsFromSteps,
  buildConversationSearchText,
  computeConversationInsights,
  mergeSubagentsIntoRootRecords,
  buildCompactOverviewDataset,
  aggregateFromCompactDataset,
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
    if (process.platform === 'win32') {
      assert.equal(typeof mcpConfig.mcpServers['context-viewer'].command, 'string');
      assert.ok(mcpConfig.mcpServers['context-viewer'].command.length > 0);
      assert.deepEqual(mcpConfig.mcpServers['context-viewer'].args, ['${PLUGIN_ROOT}/bin/server.cjs']);
    } else {
      assert.equal(mcpConfig.mcpServers['context-viewer'].command, 'bash');
      assert.deepEqual(mcpConfig.mcpServers['context-viewer'].args, ['${PLUGIN_ROOT}/bin/context-viewer-mcp']);
      const launcher = path.join(targetDir, 'bin', 'context-viewer-mcp');
      execFileSync('bash', ['-n', launcher]);
    }

    const darwinDir = path.join(tmpDir, 'plugin-context-viewer-darwin');
    installPlugin({ targetDir: darwinDir, platform: 'darwin' });
    const darwinMcpConfig = JSON.parse(fs.readFileSync(path.join(darwinDir, 'mcp_config.json'), 'utf8'));
    assert.equal(darwinMcpConfig.mcpServers['context-viewer'].command, 'bash');
    assert.deepEqual(darwinMcpConfig.mcpServers['context-viewer'].args, ['${PLUGIN_ROOT}/bin/context-viewer-mcp']);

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

  it('merges Swarm/subagent sessions into root conversation totals while keeping root context and surfacing subagent names', () => {
    const rootId = 'dc3dca11-2892-44c3-b4fe-d9b79538cad3';
    const child1Id = '537c0082-1111-2222-3333-444444444444';
    const child2Id = '31160545-1111-2222-3333-555555555555';
    const orphanId = '99999999-aaaa-bbbb-cccc-dddddddddddd';
    const iso = new Date().toISOString();

    const makeGm = (invId, inputTokens, cacheReadTokens, outputTokens) => ([{
      invocationId: invId,
      stepIndices: [0],
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (High)',
        timeToFirstToken: '0.4s',
        streamingDuration: '1.0s',
        usage: { inputTokens, cacheReadTokens, outputTokens },
        chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 100000 } }
      }
    }]);

    const rootRec = computeConversationInsights(
      {
        trajectoryId: rootId,
        annotations: { title: 'Root HTML Dashboard' },
        stepCount: 10,
        createdTime: iso,
        lastModifiedTime: iso
      },
      [{ userInput: { userResponse: 'Build dashboard' }, metadata: { createdAt: iso } }],
      makeGm('r1', 1000, 4000, 200)
    );
    const child1Rec = computeConversationInsights(
      {
        trajectoryId: child1Id,
        stepCount: 20,
        createdTime: iso,
        lastModifiedTime: iso,
        trajectoryMetadata: {
          parentConversationId: rootId,
          rootConversationId: rootId,
          subagentSpec: { role: 'Swarm Worker (verifier)', typeName: 'worker' }
        }
      },
      [{ systemMessage: { message: '[swarm] task' }, metadata: { createdAt: iso } }],
      makeGm('c1', 2000, 6000, 300)
    );
    const child2Rec = computeConversationInsights(
      {
        trajectoryId: child2Id,
        stepCount: 15,
        createdTime: iso,
        lastModifiedTime: iso,
        trajectoryMetadata: {
          parentConversationId: child1Id,
          rootConversationId: rootId,
          subagentSpec: { role: 'Dashboard Improvement Worker', typeName: 'DeepCoderImprovementWorker' }
        }
      },
      [{ systemMessage: { message: '[subagent] task' }, metadata: { createdAt: iso } }],
      makeGm('c2', 500, 1500, 100)
    );
    const orphanRec = computeConversationInsights(
      {
        trajectoryId: orphanId,
        stepCount: 5,
        createdTime: iso,
        lastModifiedTime: iso,
        trajectoryMetadata: {
          parentConversationId: '00000000-0000-0000-0000-000000000000',
          subagentSpec: { role: 'Orphan Worker' }
        }
      },
      [{ systemMessage: { message: 'orphan' }, metadata: { createdAt: iso } }],
      makeGm('o1', 100, 200, 50)
    );

    assert.equal(child1Rec.title, 'Swarm Worker (verifier)');
    assert.equal(child2Rec.title, 'Dashboard Improvement Worker');
    assert.equal(orphanRec.title, 'Orphan Worker');

    const overview = aggregateInsightsOverview([rootRec, child1Rec, child2Rec, orphanRec], { range: '30d' });
    // Root + 2 descendants merge into 1 main session; orphan stays standalone -> 2 total sessions
    assert.equal(overview.kpis.totalSessions, 2);
    assert.equal(overview.conversations.length, 2);

    const rootView = overview.conversations.find(c => c.id === rootId);
    assert.ok(rootView);
    // Tokens: root (5200) + child1 (8300) + child2 (2100) = 15600
    assert.equal(rootView.totalTokens, 15600);
    assert.equal(rootView.steps, 45);
    // Context window stays strictly on the main conversation (5200), not summed with subagents
    assert.equal(rootView.latestContext.used, 5200);
    assert.equal(rootView.subagentCount, 2);
    assert.equal(rootView.subagentTokens, 10400);
    assert.deepEqual(rootView.subagents.map(s => s.title), ['Swarm Worker (verifier)', 'Dashboard Improvement Worker']);
    // Global KPI totalTokens = merged root (15600) + orphan (350) = 15950 (zero double-counting)
    assert.equal(overview.kpis.totalTokens, 15950);

    const distHtml = fs.readFileSync(path.join(__dirname, '..', 'mcp-app', 'dist', 'app.html'), 'utf8');
    assert.ok(distHtml.includes('id="btn-refresh"'));
    assert.ok(distHtml.includes('id="btn-sessions-refresh"'));
    assert.ok(distHtml.includes('id="detail-subagents-card"'));
    assert.ok(distHtml.includes('>刷新<'));
  });

  it('discovers historical disk conversations omitted by GetAllCascadeTrajectories and caches by mtime/size', async () => {
    const diskId = 'dddddddd-1111-2222-3333-444444444444';
    const convDir = path.join(tmpDir, 'conversations');
    const annDir = path.join(tmpDir, 'annotations');
    const stateDir = path.join(tmpDir, 'disk-state');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(annDir, { recursive: true });

    fs.writeFileSync(path.join(convDir, `${diskId}.db`), 'dummy-sqlite-content');
    fs.writeFileSync(
      path.join(annDir, `${diskId}.pbtxt`),
      'title:"Historical Offline Session"\nlast_user_view_time:{seconds:1796000000}\n'
    );

    const diskMap = discoverDiskConversations({ conversationsDir: convDir, annotationsDir: annDir, stateDir });
    assert.equal(diskMap.has(diskId), true);
    assert.equal(diskMap.get(diskId).annotation.title, 'Historical Offline Session');

    let diskTrajectoryCalls = 0;
    const diskServer = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.startsWith('/exa.language_server_pb.LanguageServerService/')) {
        res.writeHead(404);
        return res.end();
      }
      const method = req.url.split('/').pop();
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (method === 'GetAllCascadeTrajectories') {
          // Intentionally omit diskId from in-memory LS list!
          return res.end(JSON.stringify({ trajectorySummaries: {} }));
        }
        if (method === 'GetCascadeTrajectory' && parsed.cascadeId === diskId) {
          diskTrajectoryCalls++;
          const iso = new Date().toISOString();
          return res.end(JSON.stringify({
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastModifiedTime: iso,
            numTotalSteps: 2,
            numTotalGeneratorMetadata: 1,
            trajectory: {
              steps: [
                { userInput: { userResponse: 'historical question' }, metadata: { createdAt: iso } },
                { plannerResponse: { response: 'historical answer' }, metadata: { createdAt: iso, completedAt: iso } }
              ],
              generatorMetadata: [
                {
                  invocationId: 'disk-gm-1',
                  stepIndices: [1],
                  chatModel: {
                    modelDisplayName: 'Gemini 4 Neon (High)',
                    usage: { inputTokens: 1200, cacheReadTokens: 3000, outputTokens: 200 },
                    chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 100000 } }
                  }
                }
              ]
            }
          }));
        }
        if (method === 'RetrieveUserQuotaSummary') {
          return res.end(JSON.stringify({ response: { groups: [] } }));
        }
        return res.end('{}');
      });
    });

    await new Promise(r => diskServer.listen(0, '127.0.0.1', r));
    const port = diskServer.address().port;
    try {
      const commonOpts = {
        env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: 'tok-disk' },
        conversationsDir: convDir,
        annotationsDir: annDir,
        stateDir,
        syncBudgetMs: 0
      };

      const pass1 = await fetchInsightsOverview({ range: '30d' }, commonOpts);
      assert.equal(pass1.payload.ok, true);
      assert.equal(pass1.payload.overview.kpis.totalSessions, 1);
      assert.equal(pass1.payload.overview.conversations[0].id, diskId);
      assert.equal(pass1.payload.overview.conversations[0].title, 'Historical Offline Session');
      assert.equal(pass1.payload.overview.conversations[0].totalTokens, 4400);
      assert.equal(pass1.payload.syncStatus.pending, 0);
      assert.equal(diskTrajectoryCalls, 1);

      // Second call hits disk (mtime, size) cache cleanly with 0 extra GetCascadeTrajectory RPCs
      const pass2 = await fetchInsightsOverview({ range: '30d' }, commonOpts);
      assert.equal(pass2.payload.overview.kpis.totalSessions, 1);
      assert.equal(diskTrajectoryCalls, 1);
    } finally {
      await new Promise(r => diskServer.close(r));
    }
  });

  it('discovers archived and subagent conversations via ConversationService and falls back cleanly on 404', async () => {
    const rootId = 'aaaaaaaa-1111-2222-3333-444444444444';
    const archId = 'bbbbbbbb-1111-2222-3333-444444444444';
    const subId = 'cccccccc-1111-2222-3333-444444444444';
    const projUuid = '29bbd502-3996-4d81-b43c-5d6a0fd9ee2f';
    const iso = new Date().toISOString();
    const stateDir = path.join(tmpDir, 'convsvc-state');

    const svcServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (parsed.parentConversationId === rootId) {
            return res.end(JSON.stringify({
              conversations: [{
                id: subId,
                metadata: { createTime: iso, projectId: projUuid, parentConversationId: rootId, rootConversationId: rootId },
                annotations: {},
                state: { runState: 'RUN_STATE_IDLE', updateTime: iso }
              }]
            }));
          }
          return res.end(JSON.stringify({
            conversations: [
              {
                id: rootId,
                metadata: { createTime: iso, projectId: projUuid, rootConversationId: rootId },
                annotations: { title: 'Root Active Session' },
                state: { runState: 'RUN_STATE_IDLE', updateTime: iso }
              },
              {
                id: archId,
                metadata: { createTime: iso, projectId: projUuid, rootConversationId: archId },
                annotations: { title: 'Archived Historical Session', archived: true },
                state: { runState: 'RUN_STATE_IDLE', updateTime: iso }
              }
            ]
          }));
        }
        if (req.url.startsWith('/exa.language_server_pb.LanguageServerService/')) {
          const method = req.url.split('/').pop();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (method === 'GetAllCascadeTrajectories') {
            return res.end(JSON.stringify({
              trajectorySummaries: {
                [rootId]: {
                  summary: 'Root Active Session',
                  status: 'CASCADE_RUN_STATUS_IDLE',
                  stepCount: 2,
                  lastModifiedTime: iso,
                  workspaces: [{ workspaceFolderAbsoluteUri: 'file:///d:/code/my-real-repo' }]
                }
              }
            }));
          }
          if (method === 'GetCascadeTrajectory') {
            const cid = parsed.cascadeId;
            if (cid === rootId) {
              return res.end(JSON.stringify({
                status: 'CASCADE_RUN_STATUS_IDLE',
                lastModifiedTime: iso,
                numTotalSteps: 2,
                numTotalGeneratorMetadata: 1,
                trajectory: {
                  metadata: { projectId: projUuid, rootConversationId: rootId },
                  steps: [
                    { userInput: { userResponse: 'spawn child' }, metadata: { createdAt: iso } },
                    {
                      type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
                      metadata: {
                        createdAt: iso,
                        startedAt: iso,
                        completedAt: iso,
                        toolCall: { name: 'invoke_subagent', argumentsJson: '{}' }
                      }
                    }
                  ],
                  generatorMetadata: [{
                    invocationId: 'gm-root',
                    stepIndices: [1],
                    chatModel: {
                      modelDisplayName: 'Gemini 4 Carbon (Medium)',
                      usage: { inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 150, thinkingOutputTokens: 50, responseOutputTokens: 100 },
                      chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 100000 } }
                    }
                  }]
                }
              }));
            }
            if (cid === archId) {
              return res.end(JSON.stringify({
                status: 'CASCADE_RUN_STATUS_IDLE',
                lastModifiedTime: iso,
                numTotalSteps: 1,
                numTotalGeneratorMetadata: 1,
                trajectory: {
                  metadata: { projectId: projUuid, rootConversationId: archId },
                  steps: [{ userInput: { userResponse: 'archived prompt' }, metadata: { createdAt: iso } }],
                  generatorMetadata: [{
                    invocationId: 'gm-arch',
                    stepIndices: [0],
                    chatModel: {
                      modelDisplayName: 'Gemini 4 Neon (High)',
                      usage: { inputTokens: 500, cacheReadTokens: 1000, outputTokens: 100 }
                    }
                  }]
                }
              }));
            }
            if (cid === subId) {
              return res.end(JSON.stringify({
                status: 'CASCADE_RUN_STATUS_IDLE',
                lastModifiedTime: iso,
                numTotalSteps: 1,
                numTotalGeneratorMetadata: 1,
                trajectory: {
                  metadata: {
                    projectId: projUuid,
                    parentConversationId: rootId,
                    rootConversationId: rootId,
                    subagentSpec: { role: 'Child Verifier' }
                  },
                  steps: [{ systemMessage: { message: 'verify' }, metadata: { createdAt: iso } }],
                  generatorMetadata: [{
                    invocationId: 'gm-sub',
                    stepIndices: [0],
                    chatModel: {
                      modelDisplayName: 'Gemini 4 Carbon (Medium)',
                      usage: { inputTokens: 300, cacheReadTokens: 700, outputTokens: 80 }
                    }
                  }]
                }
              }));
            }
          }
          if (method === 'RetrieveUserQuotaSummary') {
            return res.end(JSON.stringify({ response: { groups: [] } }));
          }
          return res.end('{}');
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise(r => svcServer.listen(0, '127.0.0.1', r));
    const port = svcServer.address().port;
    try {
      const { payload } = await fetchInsightsOverview(
        { range: '30d' },
        {
          env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: 'tok-svc' },
          stateDir,
          disableDiskScan: true,
          syncBudgetMs: 0
        }
      );
      assert.equal(payload.ok, true);
      assert.equal(payload.overview.kpis.totalSessions, 2);
      assert.equal(payload.overview.kpis.archivedSessions, 1);
      const archConv = payload.overview.conversations.find(c => c.id === archId);
      assert.ok(archConv);
      assert.equal(archConv.archived, true);
      // Inherited project name across shared projectId!
      assert.equal(archConv.projectName, 'my-real-repo');
      const rootConv = payload.overview.conversations.find(c => c.id === rootId);
      assert.equal(rootConv.subagentCount, 1);
      assert.equal(rootConv.subagents[0].title, 'Child Verifier');
      // Gemini 4 Carbon is now priced and thinkingTokens is preserved on modelUsage
      const carbonModel = payload.overview.modelUsage.find(m => m.model === 'Gemini 4 Carbon (Medium)');
      assert.ok(carbonModel);
      assert.equal(carbonModel.priced, true);
      assert.equal(carbonModel.thinkingTokens, 50);
    } finally {
      await new Promise(r => svcServer.close(r));
    }
  });

  it('uses real messagePrompts, step timings, heredoc-safe command parsing, skillMetadata, and dynamic chart days', () => {
    assert.equal(lookupModelPricing('Gemini 4 Carbon (Medium)').id, 'gemini-4-carbon');
    assert.equal(lookupModelPricing('Gemini 4 Argon (Low)').id, 'gemini-4-argon');
    assert.equal(lookupModelPricing('GPT-OSS 120B').id, 'gpt-oss');

    const t0 = '2026-11-30T10:00:00.000Z';
    const tGenEnd = '2026-11-30T10:00:01.200Z';
    const tExecEnd = '2026-11-30T10:00:04.200Z';
    const steps = [
      { userInput: { userResponse: 'audit scripts' }, metadata: { createdAt: t0 } },
      {
        type: 'CORTEX_STEP_TYPE_VIEW_FILE',
        viewFile: {
          absolutePathUri: 'file:///C:/Users/demo/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md',
          isSkillFile: true,
          skillMetadata: { name: 'swarm' },
          numBytes: 7000
        },
        metadata: { createdAt: t0, finishedGeneratingAt: tGenEnd, startedAt: tGenEnd, completedAt: tExecEnd, toolCall: { name: 'read_file' } }
      },
      {
        type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
        runCommand: {
          commandLine: [
            'node -e "const x = 1; const y = 2;"',
            'python3 - <<\'EOF\'\nfrom os import path\nimport sys\ndef foo():\n  return 1\nEOF',
            'git status && npm.cmd test'
          ].join('\n')
        },
        metadata: { createdAt: t0, finishedGeneratingAt: tGenEnd, startedAt: tGenEnd, completedAt: tExecEnd, toolCall: { name: 'run_command' } }
      },
      {
        type: 'CORTEX_STEP_TYPE_GENERIC',
        metadata: {
          createdAt: t0,
          startedAt: t0,
          completedAt: '2026-11-30T12:00:00.000Z',
          toolCall: { name: 'schedule' }
        }
      },
      {
        plannerResponse: { response: 'verified', thinking: 'checked', toolCalls: [{ id: 'a' }] },
        metadata: { createdAt: t0, completedAt: tExecEnd }
      }
    ];

    const skills = extractSkillLoadsFromSteps(steps);
    assert.equal(skills.counts.swarm, 1);
    assert.equal(skills.textTokensEstimate, 2000);

    const cmds = extractCommandsFromSteps(steps);
    assert.equal(cmds.counts.node, 1);
    assert.equal(cmds.counts.python3, 1);
    assert.equal(cmds.counts.git, 1);
    assert.equal(cmds.counts.npm, 1);
    assert.equal(cmds.counts.const, undefined);
    assert.equal(cmds.counts.from, undefined);
    assert.equal(cmds.counts.import, undefined);
    assert.equal(cmds.counts.def, undefined);
    assert.equal(cmds.counts.return, undefined);

    const tools = extractToolCallsFromSteps(steps);
    // Overlapping [tGenEnd, tExecEnd] (3s each) merge to 3s; passive 2h schedule timer is excluded from exec time
    assert.equal(tools.mergedExecSec, 3);

    const gmRows = [{
      invocationId: 'gm-real-1',
      stepIndices: [1, 2, 4],
      createdAt: t0,
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (High)',
        timeToFirstToken: '1.0s',
        streamingDuration: '4.2s',
        promptSections: [{ title: 'identity', content: 'You are Antigravity.' }],
        tools: [{ name: 'read_file' }],
        messagePrompts: [
          { source: 'CHAT_MESSAGE_SOURCE_USER', prompt: '<USER_REQUEST>hi</USER_REQUEST>', numTokens: 50, stepIdx: 0 },
          { source: 'CHAT_MESSAGE_SOURCE_USER', prompt: 'The following is a <SYSTEM_MESSAGE>', numTokens: 150 },
          { source: 'CHAT_MESSAGE_SOURCE_TOOL', prompt: 'skill', numTokens: 1200, stepIdx: 1 },
          { source: 'CHAT_MESSAGE_SOURCE_TOOL', prompt: 'ok', numTokens: 300, stepIdx: 2 },
          { source: 'CHAT_MESSAGE_SOURCE_SYSTEM', prompt: 'verified', thinking: 'checked', toolCalls: [{ name: 'read_file' }], numTokens: 400, stepIdx: 4 }
        ],
        usage: {
          inputTokens: 1000,
          cacheReadTokens: 3000,
          outputTokens: 400,
          thinkingOutputTokens: 150,
          responseOutputTokens: 250
        },
        chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } }
      }
    }];

    const conv = computeConversationInsights(
      {
        trajectoryId: 'eeeeeeee-1111-2222-3333-444444444444',
        createdTime: t0,
        lastModifiedTime: tExecEnd,
        trajectoryMetadata: {
          workspaceUris: ['file:///d%3A/Users/Desktop/home/code/coding_space/antigravity-context-viewer']
        }
      },
      steps,
      gmRows
    );

    assert.equal(conv.projectName, 'antigravity-context-viewer');
    assert.equal(conv.timing.toolArgsSec, 1.2);
    assert.equal(conv.timing.toolExecSec, 3);
    assert.equal(conv.tokenWeights.user, 50);
    assert.equal(conv.tokenWeights.injected, 150);
    assert.equal(conv.tokenWeights.skill, 1200);
    assert.ok(conv.tokenWeights.system + conv.tokenWeights.definitions > 0);

    const ov30 = aggregateInsightsOverview([conv], { range: '30d', todayKey: '2026-11-30' });
    assert.equal(ov30.dailySeries.length, 30);
    assert.equal(ov30.tokenBreakdown.items.find(i => i.key === 'thinking').tokens, 150);
    assert.equal(ov30.tokenBreakdown.items.find(i => i.key === 'assistant').tokens, 250);

    const ov1 = aggregateInsightsOverview([conv], { range: 'today', todayKey: '2026-11-30' });
    assert.equal(ov1.dailySeries.length, 1);
  });

  it('indexes cleaned user and assistant content into searchText across merged subagents', () => {
    const t0 = '2026-11-30T10:00:00Z';
    const rootSteps = [
      {
        userInput: {
          userResponse: '<CONTEXT_SUMMARY>old summary noise</CONTEXT_SUMMARY><SYSTEM_MESSAGE>hidden sys noise</SYSTEM_MESSAGE><USER_REQUEST>如何修复 SSH 远端账本去重问题</USER_REQUEST>'
        },
        metadata: { createdAt: t0 }
      },
      {
        plannerResponse: { response: '可以通过 originScopeKey 隔离远端缓存并合并到 ledger' },
        metadata: { createdAt: t0 }
      }
    ];
    const rawSearch = buildConversationSearchText(rootSteps);
    assert.ok(!rawSearch.includes('old summary noise'));
    assert.ok(!rawSearch.includes('hidden sys noise'));
    assert.ok(rawSearch.includes('SSH 远端账本去重问题'));
    assert.ok(rawSearch.includes('originScopeKey'));

    const rootConv = computeConversationInsights(
      { trajectoryId: 'aaaaaaaa-0000-0000-0000-000000000001', summary: 'SSH Support', createdTime: t0, lastModifiedTime: t0 },
      rootSteps,
      []
    );
    const childConv = computeConversationInsights(
      {
        trajectoryId: 'aaaaaaaa-0000-0000-0000-000000000002',
        createdTime: t0,
        lastModifiedTime: t0,
        trajectoryMetadata: {
          parentConversationId: rootConv.id,
          subagentSpec: { role: 'Verifier' }
        }
      },
      [{ userInput: { userResponse: '检查 electron sessionFetch 超时重试' }, metadata: { createdAt: t0 } }],
      []
    );

    const ov = aggregateInsightsOverview([rootConv, childConv], { range: '30d', todayKey: '2026-11-30' });
    assert.equal(ov.conversations.length, 1);
    assert.ok(ov.conversations[0].searchText.includes('SSH 远端账本去重问题'));
    assert.ok(ov.conversations[0].searchText.includes('sessionFetch 超时重试'));
  });

  it('merges unified ledger bi-directionally, syncs SSH remote hosts via tunnel, falls back to cache offline, and resolves remote details', async () => {
    const sshCfgPath = path.join(tmpDir, 'ssh_config');
    fs.writeFileSync(sshCfgPath, [
      '# sample ssh config',
      'Host *',
      '  ServerAliveInterval 60',
      'Host gpu-box -badflag',
      '  HostName 10.0.0.8',
      'Host pai-dev staging-box',
      '  User demo'
    ].join('\n'), 'utf8');

    assert.deepEqual(listSshConfigHosts({ sshConfigPath: sshCfgPath }), ['gpu-box', 'pai-dev', 'staging-box']);
    assert.deepEqual(sanitizeRemoteSshHosts('gpu-box, -evil, gpu-box, pai-dev;bad host'), ['gpu-box', 'pai-dev', 'bad', 'host']);

    // Create a mock remote LS HTTP server
    const remoteCid = '33333333-4444-5555-6666-777777777777';
    const capsuleRemoteCid = '44444444-5555-6666-7777-888888888888';
    const nowIso = new Date().toISOString();
    const todayKey = nowIso.slice(0, 10);

    const remoteServer = http.createServer((req, res) => {
      if (req.headers['x-codeium-csrf-token'] !== 'remote-tok-999') {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }
      const method = req.url.split('/').pop();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (method === 'GetAllCascadeTrajectories') {
        res.end(JSON.stringify({
          trajectorySummaries: {
            [remoteCid]: {
              summary: 'Direct SSH Training Run',
              status: 'CASCADE_RUN_STATUS_IDLE',
              stepCount: 2,
              lastModifiedTime: nowIso,
              createdTime: nowIso,
              workspaces: [{ workspaceFolderAbsoluteUri: 'file:///home/demo/gpu-trainer' }]
            }
          }
        }));
      } else if (method === 'GetCascadeTrajectory') {
        res.end(JSON.stringify({
          status: 'CASCADE_RUN_STATUS_IDLE',
          lastModifiedTime: nowIso,
          numTotalSteps: 2,
          numTotalGeneratorMetadata: 1,
          trajectory: {
            steps: [
              { userInput: { userResponse: 'launch distributed job' }, metadata: { createdAt: nowIso } },
              { plannerResponse: { response: 'remote training started' }, metadata: { createdAt: nowIso } }
            ],
            generatorMetadata: [
              {
                invocationId: 'rem-inv-1',
                stepIndices: [1],
                createdAt: nowIso,
                chatModel: {
                  modelDisplayName: 'Gemini 4 Hydrogen (High)',
                  timeToFirstToken: '0.4s',
                  streamingDuration: '1.5s',
                  usage: {
                    inputTokens: 2000,
                    cacheCreationInputTokens: 0,
                    cacheReadTokens: 18000,
                    outputTokens: 500,
                    thinkingOutputTokens: 200,
                    responseOutputTokens: 300
                  },
                  chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } }
                }
              }
            ]
          }
        }));
      } else {
        res.end('{}');
      }
    });
    await new Promise(r => remoteServer.listen(0, '127.0.0.1', r));
    const remotePort = remoteServer.address().port;

    try {
      // Seed usage-ledger.json with a capsule-recorded SSH Remote session not present on local/direct-SSH
      recordCallsToLedger(
        [
          {
            callId: `${capsuleRemoteCid}#0`,
            dateKey: todayKey,
            inputTokens: 500,
            cacheWriteTokens: 0,
            cacheReadTokens: 4500,
            outputTokens: 250,
            thinkingTokens: 50,
            model: 'Claude Opus 5.5'
          }
        ],
        {
          stateDir: tmpDir,
          isRemote: true,
          remoteHost: 'capsule-box',
          trajectoryMeta: {
            [capsuleRemoteCid]: {
              stepCount: 4,
              updatedAt: nowIso,
              title: 'Capsule SSH Session',
              projectName: 'remote-web',
              isRemote: true,
              remoteHost: 'capsule-box'
            }
          }
        }
      );

      let tunnelClosed = false;
      const { payload } = await fetchInsightsOverview(
        { range: '30d', force: true },
        {
          stateDir: tmpDir,
          env: {
            ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${mockPort}`,
            ANTIGRAVITY_CSRF_TOKEN: 'mock-csrf-123'
          },
          sshConfigPath: sshCfgPath,
          remoteSshHosts: ['gpu-box'],
          execSsh: async () => ({
            hubs: [{ pid: 100, httpPort: remotePort, csrfToken: 'remote-tok-999' }],
            diskConversations: []
          }),
          openTunnel: async () => ({
            localPort: remotePort,
            origin: `http://127.0.0.1:${remotePort}`,
            close: () => { tunnelClosed = true; }
          })
        }
      );

      assert.equal(tunnelClosed, true);
      assert.deepEqual(payload.availableSshHosts, ['gpu-box', 'pai-dev', 'staging-box']);
      assert.equal(payload.overview.kpis.localSessions, 1);
      assert.equal(payload.overview.kpis.remoteSessions, 2);
      assert.equal(payload.overview.remoteSummary.sessions, 2);
      assert.equal(payload.overview.remoteSummary.hosts.length, 2);

      const directRec = payload.overview.conversations.find(c => c.id === remoteCid);
      assert.equal(directRec.isRemote, true);
      assert.equal(directRec.remoteHost, 'gpu-box');
      assert.equal(directRec.totals?.totalTokens ?? directRec.totalTokens, 20500);

      const capRec = payload.overview.conversations.find(c => c.id === capsuleRemoteCid);
      assert.equal(capRec.isRemote, true);
      assert.equal(capRec.remoteHost, 'capsule-box');
      assert.equal(capRec.fromLedger, true);

      // Verify Sync OUT wrote local & direct-SSH calls back into usage-ledger.json (with conversationId even when invocationId is used)
      const { data: syncedLedger } = loadLedger({ stateDir: tmpDir });
      assert.ok(Object.entries(syncedLedger.calls).some(([k, v]) => v?.conversationId === cascadeId || k.startsWith(cascadeId)));
      assert.ok(Object.entries(syncedLedger.calls).some(([k, v]) => v?.conversationId === remoteCid || k.startsWith(remoteCid)));
      assert.equal(syncedLedger.syncedTrajectories[remoteCid].isRemote, true);
      assert.equal(syncedLedger.syncedTrajectories[remoteCid].remoteHost, 'gpu-box');

      // Verify remote detail modal fallback works when local LS is unreachable/does not have remoteCid or capsuleRemoteCid
      const closedPort = remoteServer.address().port;
      const remoteDetail = await fetchConversationDetail(remoteCid, {
        stateDir: tmpDir,
        env: {
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${closedPort}`,
          ANTIGRAVITY_CSRF_TOKEN: 'wrong-token'
        }
      });
      assert.equal(remoteDetail.payload.scan.isRemote, true);
      assert.equal(remoteDetail.payload.scan.remoteHost, 'gpu-box');
      assert.equal(remoteDetail.payload.scan.sessionTotals.totalTokens, 20500);

      const capDetail = await fetchConversationDetail(capsuleRemoteCid, {
        stateDir: tmpDir,
        env: {
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${closedPort}`,
          ANTIGRAVITY_CSRF_TOKEN: 'wrong-token'
        }
      });
      assert.equal(capDetail.payload.scan.isRemote, true);
      assert.equal(capDetail.payload.scan.remoteHost, 'capsule-box');
      assert.equal(capDetail.payload.scan.sessionTotals.totalTokens, 5250);

      // Verify offline SSH fallback reuses cached remote records seamlessly on force refresh
      const offlineRes = await fetchInsightsOverview(
        { range: '30d', force: true },
        {
          stateDir: tmpDir,
          env: {
            ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${mockPort}`,
            ANTIGRAVITY_CSRF_TOKEN: 'mock-csrf-123'
          },
          sshConfigPath: sshCfgPath,
          remoteSshHosts: ['gpu-box'],
          execSsh: async () => { throw new Error('ssh host unreachable'); }
        }
      );
      assert.equal(offlineRes.payload.overview.kpis.remoteSessions, 2);
      assert.equal(offlineRes.payload.remoteSyncStatus[0].status, 'cached-fallback');
    } finally {
      await new Promise(r => remoteServer.close(r));
    }
  });

  it('maintains exact parity between aggregateFromCompactDataset and aggregateInsightsOverview across ranges and dateFilters', () => {
    const tToday = '2026-11-30T10:00:00Z';
    const t5d = '2026-11-25T10:00:00Z';
    const t20d = '2026-11-10T10:00:00Z';

    const makeConv = (id, ts, model, inTok, readTok, outTok, isRemote = false) => computeConversationInsights(
      {
        trajectoryId: id,
        summary: `Session ${id.slice(0, 4)}`,
        createdTime: ts,
        lastModifiedTime: ts,
        workspaces: [{ workspaceFolderAbsoluteUri: 'file:///workspace/demo' }]
      },
      [
        { userInput: { userResponse: 'run build' }, metadata: { createdAt: ts } },
        {
          type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
          runCommand: { commandLine: 'npm test' },
          metadata: { createdAt: ts, startedAt: ts, completedAt: ts, toolCall: { name: 'run_command' } }
        },
        { plannerResponse: { response: 'ok', thinking: 'hmm', toolCalls: [{ id: 't1' }] }, metadata: { createdAt: ts } }
      ],
      [
        {
          invocationId: `gm-${id.slice(0, 8)}`,
          stepIndices: [2],
          createdAt: ts,
          chatModel: {
            modelDisplayName: model,
            timeToFirstToken: '0.5s',
            streamingDuration: '2.0s',
            usage: { inputTokens: inTok, cacheReadTokens: readTok, outputTokens: outTok, thinkingOutputTokens: Math.round(outTok / 2), responseOutputTokens: Math.floor(outTok / 2) },
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 200000 } }
          }
        }
      ],
      { id, isRemote, remoteHost: isRemote ? 'dev-ssh' : '' }
    );

    const records = [
      makeConv('11111111-1111-1111-1111-111111111111', tToday, 'Gemini 4 Hydrogen (High)', 1200, 8800, 300, false),
      makeConv('22222222-2222-2222-2222-222222222222', t5d, 'Claude Opus 5.5', 800, 4200, 200, true),
      makeConv('33333333-3333-3333-3333-333333333333', t20d, 'Gemini 4 Neon (High)', 600, 3400, 150, false)
    ];
    const ext = [
      {
        callId: 'ext:standalone-1',
        dateKey: '2026-11-30',
        model: 'codex/gpt-6.2-sol',
        isExternal: true,
        source: 'codex-api',
        inputTokens: 500,
        cacheWriteTokens: 0,
        cacheReadTokens: 1500,
        totalInput: 2000,
        outputTokens: 400,
        thinkingTokens: 100,
        totalTokens: 2400
      }
    ];

    const dataset = buildCompactOverviewDataset(mergeSubagentsIntoRootRecords(records), {
      todayKey: '2026-11-30',
      externalCalls: ext
    });

    for (const q of [
      { range: 'today' },
      { range: '7d' },
      { range: '30d' },
      { range: 'all' },
      { range: '30d', dateFilter: '2026-11-25' },
      { range: '30d', startDate: '2026-11-24', endDate: '2026-11-26' },
      { range: '30d', startDate: '2026-11-26', endDate: '2026-11-10' }
    ]) {
      const a = aggregateInsightsOverview(records, { ...q, todayKey: '2026-11-30', externalCalls: ext });
      const b = aggregateFromCompactDataset(dataset, { ...q, todayKey: '2026-11-30' });
      assert.deepEqual(b, a);
    }

    const singleDay = aggregateFromCompactDataset(dataset, { range: '30d', dateFilter: '2026-11-25', todayKey: '2026-11-30' });
    assert.equal(singleDay.dailySeries.length, 1);
    assert.equal(singleDay.dailySeries[0].date, '2026-11-25');
    assert.equal(singleDay.kpis.totalSessions, 1);

    const swappedCustom = aggregateFromCompactDataset(dataset, { range: '30d', startDate: '2026-11-26', endDate: '2026-11-10', todayKey: '2026-11-30' });
    assert.equal(swappedCustom.dateRange.customRange, true);
    assert.equal(swappedCustom.dateRange.startDate, '2026-11-10');
    assert.equal(swappedCustom.dateRange.endDate, '2026-11-26');
    assert.equal(swappedCustom.dailySeries.length, 17);
    assert.equal(swappedCustom.kpis.totalSessions, 2);
  });

  it('caches unchanged RUNNING trajectories and throttles ConversationService on non-forced refreshes', async () => {
    const runningCid = '55555555-6666-7777-8888-999999999999';
    let stepCount = 2;
    let modIso = '2026-11-30T10:00:00Z';
    let trajFetchCount = 0;
    let convSvcFetchCount = 0;

    const srv = http.createServer((req, res) => {
      if (req.headers['x-codeium-csrf-token'] !== 'tok-cache') {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }
      const method = req.url.split('/').pop();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (method === 'GetAllCascadeTrajectories') {
        res.end(JSON.stringify({
          trajectorySummaries: {
            [runningCid]: {
              summary: 'Running Task',
              status: 'CASCADE_RUN_STATUS_RUNNING',
              stepCount,
              lastModifiedTime: modIso,
              createdTime: modIso
            }
          }
        }));
      } else if (method === 'ListConversations') {
        convSvcFetchCount++;
        res.end(JSON.stringify({ conversations: [] }));
      } else if (method === 'GetCascadeTrajectory') {
        trajFetchCount++;
        res.end(JSON.stringify({
          status: 'CASCADE_RUN_STATUS_RUNNING',
          lastModifiedTime: modIso,
          numTotalSteps: stepCount,
          numTotalGeneratorMetadata: 1,
          trajectory: {
            steps: [
              { userInput: { userResponse: 'hello' }, metadata: { createdAt: modIso } },
              { plannerResponse: { response: `step-${stepCount}` }, metadata: { createdAt: modIso } }
            ],
            generatorMetadata: [
              {
                invocationId: 'inv-run-1',
                stepIndices: [1],
                createdAt: modIso,
                chatModel: {
                  modelDisplayName: 'Gemini 4 Hydrogen (High)',
                  usage: { inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 200 },
                  chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 200000 } }
                }
              }
            ]
          }
        }));
      } else {
        res.end('{}');
      }
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    try {
      const baseOpts = {
        stateDir: tmpDir,
        disableDiskScan: true,
        env: {
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
          ANTIGRAVITY_CSRF_TOKEN: 'tok-cache'
        }
      };

      const res1 = await fetchInsightsOverview({ range: '30d', force: false }, baseOpts);
      assert.ok(res1.payload.overviewDataset);
      assert.equal(trajFetchCount, 1);
      assert.equal(convSvcFetchCount, 1);

      // Second warm call with unchanged stepCount & lastModifiedTime: must reuse RUNNING cache and throttled ConversationService
      await fetchInsightsOverview({ range: '7d', force: false }, baseOpts);
      assert.equal(trajFetchCount, 1);
      assert.equal(convSvcFetchCount, 1);

      // When the running trajectory actually advances, stepCount changes and must re-fetch immediately
      stepCount = 4;
      modIso = '2026-11-30T10:01:00Z';
      await fetchInsightsOverview({ range: '30d', force: false }, baseOpts);
      assert.equal(trajFetchCount, 2);
      assert.equal(convSvcFetchCount, 1);

      // Forced refresh bypasses both caches
      await fetchInsightsOverview({ range: '30d', force: true }, baseOpts);
      assert.equal(trajFetchCount, 3);
      assert.equal(convSvcFetchCount, 2);
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  it('groups real projects with aggregated usage and keeps no-project sessions standalone', () => {
    assert.equal(isStandaloneProject('默认项目'), true);
    assert.equal(isStandaloneProject(''), true);
    assert.equal(isStandaloneProject('未分组'), true);
    assert.equal(isStandaloneProject('ProjectA'), false);

    const sampleConvs = [
      {
        id: 'c1',
        title: 'Build auth module',
        projectName: 'ProjectA',
        turns: 4,
        steps: 12,
        totalTokens: 1000,
        costUsd: 0.12,
        priced: true,
        isRemote: false,
        archived: false,
        subagentCount: 2,
        latestContext: { used: 30000 },
        lastModifiedTime: '2026-11-30T10:00:00Z',
        dateKey: '2026-11-30'
      },
      {
        id: 'c2',
        title: 'Fix auth retry',
        projectName: 'ProjectA',
        turns: 2,
        steps: 6,
        totalTokens: 2000,
        costUsd: 0.24,
        priced: true,
        isRemote: true,
        archived: false,
        subagentCount: 1,
        latestContext: { used: 50000 },
        lastModifiedTime: '2026-11-30T12:00:00Z',
        dateKey: '2026-11-30'
      },
      {
        id: 'c3',
        title: 'Tune shaders',
        projectName: 'ProjectB',
        turns: 5,
        steps: 15,
        totalTokens: 5000,
        costUsd: 0.5,
        priced: true,
        isRemote: false,
        archived: true,
        subagentCount: 0,
        latestContext: { used: 90000 },
        lastModifiedTime: '2026-11-29T09:00:00Z',
        dateKey: '2026-11-29'
      },
      {
        id: 'c4',
        title: 'Quick question',
        projectName: '默认项目',
        turns: 1,
        steps: 2,
        totalTokens: 1200,
        costUsd: 0.05,
        priced: true,
        isRemote: false,
        archived: false,
        latestContext: { used: 10000 },
        lastModifiedTime: '2026-11-30T11:00:00Z',
        dateKey: '2026-11-30'
      },
      {
        id: 'c5',
        title: 'Scratchpad chat',
        projectName: '',
        turns: 3,
        steps: 7,
        totalTokens: 800,
        costUsd: 0.03,
        priced: true,
        isRemote: true,
        archived: false,
        latestContext: { used: 25000 },
        lastModifiedTime: '2026-11-30T13:00:00Z',
        dateKey: '2026-11-30'
      }
    ];

    const byRecent = groupSessionsByProject(sampleConvs, { sortBy: 'recent' });
    assert.equal(byRecent.totalConversations, 5);
    assert.equal(byRecent.grandTotalTokens, 10000);
    assert.equal(byRecent.projects.length, 2);
    assert.equal(byRecent.standalone.length, 2);
    assert.deepEqual(byRecent.projects.map(p => p.name), ['ProjectA', 'ProjectB']);
    assert.deepEqual(byRecent.standalone.map(c => c.id), ['c5', 'c4']);

    const projA = byRecent.projects[0];
    assert.equal(projA.count, 2);
    assert.equal(projA.turns, 6);
    assert.equal(projA.steps, 18);
    assert.equal(projA.totalTokens, 3000);
    assert.equal(projA.costUsd, 0.36);
    assert.equal(projA.priced, true);
    assert.equal(projA.remoteCount, 1);
    assert.equal(projA.localCount, 1);
    assert.equal(projA.subagentCount, 3);
    assert.equal(projA.sharePct, 30);
    assert.equal(projA.latestTitle, 'Fix auth retry');
    assert.deepEqual(projA.conversations.map(c => c.id), ['c2', 'c1']);

    const projB = byRecent.projects[1];
    assert.equal(projB.count, 1);
    assert.equal(projB.archivedCount, 1);
    assert.equal(projB.sharePct, 50);

    const byTokens = groupSessionsByProject(sampleConvs, { sortBy: 'tokens' });
    assert.deepEqual(byTokens.projects.map(p => p.name), ['ProjectB', 'ProjectA']);
    assert.deepEqual(byTokens.standalone.map(c => c.id), ['c4', 'c5']);

    const byContext = groupSessionsByProject(sampleConvs, { sortBy: 'context' });
    assert.deepEqual(byContext.projects.map(p => p.name), ['ProjectB', 'ProjectA']);
    assert.deepEqual(byContext.standalone.map(c => c.id), ['c5', 'c4']);
  });

  it('orders Gemini pricing tiers accurately and avoids broad gemini.*pro hijacking', () => {
    assert.equal(lookupModelPricing('gemini-pro-orchestrator-argon')?.id, 'gemini-4-argon');
    assert.equal(lookupModelPricing('gemini-pro-orchestrator-carbon')?.id, 'gemini-4-carbon');
    assert.equal(lookupModelPricing('gemini-pro-orchestrator')?.id, 'gemini-4-carbon');
    assert.equal(lookupModelPricing('Orchestrator Gemini 4 Neon Extra High')?.id, 'gemini-4-neon');
    assert.equal(lookupModelPricing('Orchestrator Gemini 4 Hydrogen')?.id, 'gemini-4-hydrogen');
    assert.equal(lookupModelPricing('gemini-flash-worker')?.id, 'gemini-flash');
  });

  it('scopes KPIs, timing, turns, tools, skills, and commands strictly to the active date window and dedups external calls across roots', () => {
    const dayOld = '2026-11-28T10:00:00Z';
    const dayToday = '2026-11-30T10:00:00Z';
    const dayTodayEnd = '2026-11-30T10:00:05Z';

    const convMultiDay = computeConversationInsights(
      {
        trajectoryId: '77777777-1111-2222-3333-444444444444',
        summary: 'Multi-day session',
        createdTime: dayOld,
        lastModifiedTime: dayTodayEnd
      },
      [
        { userInput: { userResponse: 'day1 turn 1' }, metadata: { createdAt: dayOld } },
        { userInput: { userResponse: 'day1 turn 2' }, metadata: { createdAt: dayOld } },
        {
          type: 'CORTEX_STEP_TYPE_VIEW_FILE',
          viewFile: { absolutePathUri: 'file:///demo/skills/beluga/SKILL.md', isSkillFile: true },
          metadata: { createdAt: dayOld, startedAt: dayOld, completedAt: '2026-11-28T10:00:04Z', toolCall: { name: 'read_file' } }
        },
        {
          type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
          runCommand: { commandLine: 'python train.py' },
          metadata: { createdAt: dayOld, startedAt: dayOld, completedAt: '2026-11-28T10:00:03Z', toolCall: { name: 'run_command' } }
        },
        {
          runCommand: {
            commandLine: 'node codex_api.mjs --prompt test',
            combinedOutput: {
              full: 'Done\n---\nresponse_id: resp_shared_ext\nmodel: codex/gpt-6.2-sol\neffort: high\nelapsed_s: 3.0\nusage: in=1000 out=100 reasoning=20\n'
            }
          },
          metadata: { createdAt: dayOld }
        },
        { userInput: { userResponse: 'today turn 1' }, metadata: { createdAt: dayToday } },
        {
          type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
          runCommand: { commandLine: 'git status' },
          metadata: { createdAt: dayToday, startedAt: dayToday, completedAt: '2026-11-30T10:00:02Z', toolCall: { name: 'run_command' } }
        },
        { plannerResponse: { response: 'today done', thinking: 'ok' }, metadata: { createdAt: dayToday, completedAt: dayTodayEnd } }
      ],
      [
        {
          invocationId: 'md-old',
          stepIndices: [4],
          createdAt: dayOld,
          chatModel: {
            modelDisplayName: 'Gemini 4 Carbon (Medium)',
            timeToFirstToken: '1.0s',
            streamingDuration: '9.0s',
            usage: { inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 200 }
          }
        },
        {
          invocationId: 'md-today',
          stepIndices: [7],
          createdAt: dayToday,
          chatModel: {
            modelDisplayName: 'Orchestrator Gemini 4 Neon Extra High',
            timeToFirstToken: '0.5s',
            streamingDuration: '2.0s',
            usage: { inputTokens: 500, cacheReadTokens: 1500, outputTokens: 100, thinkingOutputTokens: 40, responseOutputTokens: 60 }
          }
        }
      ]
    );

    // Session updated today (metadata touched) whose calls were ONLY on 2026-11-28
    const convTouchedTodayNoCalls = computeConversationInsights(
      {
        trajectoryId: '88888888-1111-2222-3333-444444444444',
        summary: 'Old calls touched today',
        createdTime: dayOld,
        lastModifiedTime: dayToday
      },
      [
        { userInput: { userResponse: 'old' }, metadata: { createdAt: dayOld } },
        {
          runCommand: {
            commandLine: 'node codex_api.mjs --prompt dup',
            combinedOutput: {
              full: 'Done\n---\nresponse_id: resp_shared_ext\nmodel: codex/gpt-6.2-sol\neffort: high\nelapsed_s: 3.0\nusage: in=1000 out=100 reasoning=20\n'
            }
          },
          metadata: { createdAt: dayOld }
        }
      ],
      [
        {
          invocationId: 'old-only-call',
          stepIndices: [1],
          createdAt: dayOld,
          chatModel: {
            modelDisplayName: 'Gemini 4 Hydrogen (High)',
            usage: { inputTokens: 9000, cacheReadTokens: 0, outputTokens: 1000 }
          }
        }
      ]
    );

    const ds = buildCompactOverviewDataset([convMultiDay, convTouchedTodayNoCalls], { todayKey: '2026-11-30' });
    const todayOv = aggregateFromCompactDataset(ds, { range: 'today', todayKey: '2026-11-30' });
    const directToday = aggregateInsightsOverview([convMultiDay, convTouchedTodayNoCalls], { range: 'today', todayKey: '2026-11-30' });
    assert.deepEqual(todayOv, directToday);

    // Only convMultiDay has activity today -> old-only-call session excluded completely
    assert.equal(todayOv.kpis.totalSessions, 1);
    assert.equal(todayOv.kpis.totalTokens, 2100);
    assert.equal(todayOv.kpis.totalModelCalls, 1);
    assert.equal(todayOv.kpis.totalTurns, 1);
    assert.equal(todayOv.kpis.totalToolCalls, 1);
    assert.equal(todayOv.skills.totalLoads, 0);
    assert.deepEqual(todayOv.tools.items, [{ name: 'run_command', count: 1 }]);
    assert.deepEqual(todayOv.commands.items, [{ name: 'git', count: 1 }]);
    assert.equal(todayOv.conversations[0].turns, 1);
    assert.equal(todayOv.dailySeries[0].totalTokens, todayOv.kpis.totalTokens);
    assert.equal(todayOv.modelUsage.reduce((a, m) => a + m.totalTokens, 0), todayOv.kpis.totalTokens);

    // Across 30d window, external call resp_shared_ext appears in BOTH sessions' steps but must be counted ONCE
    const monthOv = aggregateFromCompactDataset(ds, { range: '30d', todayKey: '2026-11-30' });
    const extModel = monthOv.modelUsage.find(m => m.isExternal);
    assert.ok(extModel);
    assert.equal(extModel.callCount, 1);
    assert.equal(extModel.totalTokens, 1100);
    assert.equal(monthOv.modelUsage.reduce((a, m) => a + m.totalTokens, 0), monthOv.kpis.totalTokens);
  });

  it('refreshes RUNNING entries on TTL/WAL changes, recurses depth>=2 subagents & side questions, and supports knownDatasetRev', async () => {
    const { clearCachesForTest } = require('../mcp-app/src/ls-client');
    clearCachesForTest();

    const stateDir = fs.mkdtempSync(path.join(tmpDir, 'wal-state-'));
    const convDir = fs.mkdtempSync(path.join(tmpDir, 'wal-conv-'));
    const annDir = fs.mkdtempSync(path.join(tmpDir, 'wal-ann-'));

    const idleId = '10101010-1111-2222-3333-444444444444';
    const runId = '20202020-1111-2222-3333-444444444444';
    const childId = '30303030-1111-2222-3333-444444444444';
    const grandId = '40404040-1111-2222-3333-444444444444';
    const sideQId = '50505050-1111-2222-3333-444444444444';
    const nowIso = new Date().toISOString();

    fs.writeFileSync(path.join(convDir, `${runId}.db`), 'db-base');
    fs.writeFileSync(path.join(convDir, `${runId}.db-wal`), 'wal-v1');
    fs.writeFileSync(path.join(annDir, `${runId}.pbtxt`), `title:"Running Root"\nside_question_cascade_ids:"${sideQId}"\n`);

    let runOutTokens = 100;
    let idleFetchCount = 0;
    let runFetchCount = 0;

    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (parsed.parentConversationId === runId) {
            return res.end(JSON.stringify({
              conversations: [{
                id: childId,
                metadata: { createTime: nowIso, parentConversationId: runId, rootConversationId: runId },
                annotations: { title: 'Level-1 Child' },
                state: { runState: 'RUN_STATE_IDLE', updateTime: nowIso }
              }]
            }));
          }
          if (parsed.parentConversationId === childId) {
            return res.end(JSON.stringify({
              conversations: [{
                id: grandId,
                metadata: { createTime: nowIso, parentConversationId: childId, rootConversationId: runId },
                annotations: { title: 'Level-2 Grandchild' },
                state: { runState: 'RUN_STATE_IDLE', updateTime: nowIso }
              }]
            }));
          }
          return res.end(JSON.stringify({ conversations: [] }));
        }
        const method = req.url.split('/').pop();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (method === 'GetAllCascadeTrajectories') {
          return res.end(JSON.stringify({
            trajectorySummaries: {
              [idleId]: { summary: 'Idle Root', status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 1, lastModifiedTime: nowIso },
              [runId]: { summary: 'Running Root', status: 'CASCADE_RUN_STATUS_RUNNING', stepCount: 2, lastModifiedTime: nowIso }
            }
          }));
        }
        if (method === 'GetCascadeTrajectory') {
          const cid = parsed.cascadeId;
          if (cid === idleId) idleFetchCount++;
          if (cid === runId) runFetchCount++;
          const baseGm = (inv, tok, model = 'Gemini 4 Carbon (Medium)') => [{
            invocationId: inv,
            stepIndices: [0],
            createdAt: nowIso,
            chatModel: { modelDisplayName: model, usage: { inputTokens: 1000, cacheReadTokens: 0, outputTokens: tok } }
          }];
          if (cid === idleId) {
            return res.end(JSON.stringify({
              status: 'CASCADE_RUN_STATUS_IDLE',
              lastModifiedTime: nowIso,
              numTotalSteps: 1,
              trajectory: { steps: [{ userInput: { userResponse: 'hi' }, metadata: { createdAt: nowIso } }], generatorMetadata: baseGm('g-idle', 50) }
            }));
          }
          if (cid === runId) {
            return res.end(JSON.stringify({
              status: 'CASCADE_RUN_STATUS_RUNNING',
              lastModifiedTime: nowIso,
              numTotalSteps: 2,
              trajectory: {
                metadata: { rootConversationId: runId },
                steps: [
                  { userInput: { userResponse: 'run' }, metadata: { createdAt: nowIso } },
                  { type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT', metadata: { createdAt: nowIso, toolCall: { name: 'invoke_subagent', argumentsJson: '{}' } } }
                ],
                generatorMetadata: baseGm('g-run', runOutTokens, 'Orchestrator Gemini 4 Neon Extra High')
              }
            }));
          }
          if (cid === childId) {
            return res.end(JSON.stringify({
              status: 'CASCADE_RUN_STATUS_IDLE',
              lastModifiedTime: nowIso,
              numTotalSteps: 2,
              trajectory: {
                metadata: { parentConversationId: runId, rootConversationId: runId, subagentSpec: { role: 'Level-1 Child' } },
                steps: [
                  { systemMessage: { message: 'child' }, metadata: { createdAt: nowIso } },
                  { type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT', metadata: { createdAt: nowIso, toolCall: { name: 'invoke_subagent', argumentsJson: '{}' } } }
                ],
                generatorMetadata: baseGm('g-ch', 100)
              }
            }));
          }
          if (cid === grandId || cid === sideQId) {
            const pId = cid === grandId ? childId : runId;
            return res.end(JSON.stringify({
              status: 'CASCADE_RUN_STATUS_IDLE',
              lastModifiedTime: nowIso,
              numTotalSteps: 1,
              trajectory: {
                metadata: { parentConversationId: pId, rootConversationId: runId, subagentSpec: { role: cid === grandId ? 'Level-2 Grandchild' : 'Side Question' } },
                steps: [{ userInput: { userResponse: cid === sideQId ? 'side q' : 'grand' }, metadata: { createdAt: nowIso } }],
                generatorMetadata: baseGm(`g-${cid.slice(0, 4)}`, 200)
              }
            }));
          }
        }
        return res.end('{}');
      });
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const opts = {
      stateDir,
      conversationsDir: convDir,
      annotationsDir: annDir,
      forceConvSvc: true,
      runningCacheTtlMs: 25,
      syncBudgetMs: 0,
      env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: 'tok-wal' }
    };

    try {
      const p1 = await fetchInsightsOverview({ range: '30d', force: false }, opts);
      assert.equal(idleFetchCount, 1);
      assert.equal(runFetchCount, 1);
      // Root (1100) + Level-1 child (1100) + Level-2 grandchild (1200) + Side Question (1200) = 4600
      const runConv = p1.payload.overview.conversations.find(c => c.id === runId);
      assert.ok(runConv);
      assert.equal(runConv.subagentCount, 3);
      assert.equal(runConv.totalTokens, 4600);

      // Unchanged knownDatasetRev returns lightweight unchanged payload
      const fast = await fetchInsightsOverview({ range: '30d', force: false, knownDatasetRev: p1.payload.datasetRev }, { ...opts, runningCacheTtlMs: 60000 });
      assert.equal(fast.payload.unchanged, true);
      assert.equal(fast.payload.overviewDataset, undefined);

      // Writing .db-wal immediately invalidates RUNNING entry even when stepCount/lastModifiedTime didn't change
      runOutTokens = 300;
      fs.writeFileSync(path.join(convDir, `${runId}.db-wal`), 'wal-v2-grown-content');
      const p2 = await fetchInsightsOverview({ range: '30d', force: false }, { ...opts, runningCacheTtlMs: 60000 });
      assert.equal(runFetchCount, 2);
      assert.equal(idleFetchCount, 1);
      assert.equal(p2.payload.overview.conversations.find(c => c.id === runId).totalTokens, 4800);

      // Force refresh refetches RUNNING without refetching unchanged IDLE; hardRefresh refetches IDLE too
      runOutTokens = 400;
      await fetchInsightsOverview({ range: '30d', force: true }, opts);
      assert.equal(runFetchCount, 3);
      assert.equal(idleFetchCount, 1);

      await fetchInsightsOverview({ range: '30d', force: true, hardRefresh: true }, opts);
      assert.equal(idleFetchCount, 2);
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  it('syncs across multiple remote SSH hubs (hub_*.json and ls_*.json with httpsPort fallback)', async () => {
    const { clearCachesForTest } = require('../mcp-app/src/ls-client');
    clearCachesForTest();
    const stateDir = fs.mkdtempSync(path.join(tmpDir, 'ssh-multihub-'));
    const nowIso = new Date().toISOString();
    const cidHub = '61616161-1111-2222-3333-444444444444';
    const cidLs = '71717171-1111-2222-3333-444444444444';

    const makeHubSrv = (tok, cid, title) => http.createServer((req, res) => {
      if (req.headers['x-codeium-csrf-token'] !== tok) {
        res.writeHead(401);
        return res.end('unauthorized');
      }
      const method = req.url.split('/').pop();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (method === 'GetAllCascadeTrajectories') {
        return res.end(JSON.stringify({
          trajectorySummaries: {
            [cid]: { summary: title, status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 1, lastModifiedTime: nowIso, createdTime: nowIso }
          }
        }));
      }
      if (method === 'GetCascadeTrajectory') {
        return res.end(JSON.stringify({
          status: 'CASCADE_RUN_STATUS_IDLE',
          lastModifiedTime: nowIso,
          numTotalSteps: 1,
          trajectory: {
            steps: [{ userInput: { userResponse: title }, metadata: { createdAt: nowIso } }],
            generatorMetadata: [{
              invocationId: `gm-${cid.slice(0, 6)}`,
              stepIndices: [0],
              createdAt: nowIso,
              chatModel: { modelDisplayName: 'Gemini 4 Neon (High)', usage: { inputTokens: 400, cacheReadTokens: 600, outputTokens: 100 } }
            }]
          }
        }));
      }
      return res.end('{}');
    });

    const srvHub = makeHubSrv('tok-h1', cidHub, 'Remote Hub Session');
    const srvLs = makeHubSrv('tok-l2', cidLs, 'Remote LS Session');
    await new Promise(r => srvHub.listen(0, '127.0.0.1', r));
    await new Promise(r => srvLs.listen(0, '127.0.0.1', r));
    const p1 = srvHub.address().port;
    const p2 = srvLs.address().port;
    const protocolsSeen = [];

    try {
      const { payload } = await fetchInsightsOverview(
        { range: '30d', force: true },
        {
          stateDir,
          disableDiskScan: true,
          env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${mockPort}`, ANTIGRAVITY_CSRF_TOKEN: 'mock-csrf-123' },
          remoteSshHosts: ['multi-box'],
          execSsh: async () => ({
            hubs: [
              { pid: 101, kind: 'hub', httpPort: p1, csrfToken: 'tok-h1' },
              { pid: 202, kind: 'ls', httpsPort: p2, csrfToken: 'tok-l2' }
            ],
            diskConversations: []
          }),
          openTunnel: async (_host, port, tunnelOpts) => {
            protocolsSeen.push({ port, protocol: tunnelOpts.protocol });
            // Mock server listens on HTTP even when verifying httpsPort selection
            return { localPort: port, origin: `http://127.0.0.1:${port}`, close: () => {} };
          }
        }
      );

      assert.deepEqual(protocolsSeen, [
        { port: p1, protocol: 'http' },
        { port: p2, protocol: 'https' }
      ]);
      assert.ok(payload.overview.conversations.some(c => c.id === cidHub && c.remoteHost === 'multi-box'));
      assert.ok(payload.overview.conversations.some(c => c.id === cidLs && c.remoteHost === 'multi-box'));
    } finally {
      await new Promise(r => srvHub.close(r));
      await new Promise(r => srvLs.close(r));
    }
  });

  it('merges calls sharing responseModel across different display names into one priced model bucket', () => {
    const iso = '2026-12-08T10:00:00Z';
    const conv = computeConversationInsights(
      { trajectoryId: '91919191-1111-2222-3333-444444444444', createdTime: iso, lastModifiedTime: iso },
      [
        { userInput: { userResponse: 'step 1' }, metadata: { createdAt: iso } },
        { plannerResponse: { response: 'done' }, metadata: { createdAt: iso } }
      ],
      [
        {
          invocationId: 'inv-hi',
          stepIndices: [1],
          createdAt: iso,
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            responseModel: 'gemini-4-neon',
            usage: { inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 100 }
          }
        },
        {
          invocationId: 'inv-xhi',
          stepIndices: [1],
          createdAt: iso,
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (XHigh)',
            responseModel: 'gemini-4-neon',
            usage: { inputTokens: 2000, cacheReadTokens: 4000, outputTokens: 200 }
          }
        }
      ]
    );
    const ov = aggregateInsightsOverview([conv], { range: '30d', todayKey: '2026-12-08' });
    assert.equal(ov.modelUsage.length, 1);
    assert.equal(ov.modelUsage[0].model, 'gemini-4-neon');
    assert.equal(ov.modelUsage[0].callCount, 2);
    assert.equal(ov.modelUsage[0].totalTokens, 9300);
    assert.equal(ov.modelUsage[0].priced, true);
  });
});
