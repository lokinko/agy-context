'use strict';

const fs = require('fs');
const path = require('path');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { PROJECT_VERSION } = require('../../meter-collector');
const {
  fetchInsightsOverview,
  fetchConversationDetail,
  updateSettingsFromApp
} = require('./ls-client');

const APP_URI = 'ui://context-viewer/dashboard.html';
const APP_MIME = 'text/html;profile=mcp-app';

function parseServerArgs(argv = process.argv.slice(2)) {
  const out = { stateDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || '');
    if (a.startsWith('--state-dir=')) {
      out.stateDir = a.slice('--state-dir='.length).trim() || null;
    } else if (a === '--state-dir' && argv[i + 1]) {
      out.stateDir = String(argv[++i]).trim() || null;
    } else if (a.startsWith('--data-dir=')) {
      out.stateDir = a.slice('--data-dir='.length).trim() || null;
    } else if (a === '--data-dir' && argv[i + 1]) {
      out.stateDir = String(argv[++i]).trim() || null;
    }
  }
  return out;
}

function resolveAppHtmlPath() {
  if (process.env.CONTEXT_VIEWER_APP_HTML) {
    return path.resolve(process.env.CONTEXT_VIEWER_APP_HTML);
  }
  const candidates = [
    path.join(__dirname, '..', 'assets', 'app.html'),
    path.join(__dirname, '..', 'dist', 'app.html')
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return candidates[0];
}

function readAppHtml() {
  const htmlPath = resolveAppHtmlPath();
  return fs.readFileSync(htmlPath, 'utf8');
}

function createContextViewerServer(options = {}) {
  const stateDir = options.stateDir || null;
  const server = new McpServer({
    name: 'context-viewer',
    version: PROJECT_VERSION
  });

  server.registerResource(
    'context_viewer_ui',
    APP_URI,
    {
      title: 'Context Viewer Dashboard',
      description: 'Antigravity 上下文洞察：Token 分布、耗时分布、按模型消耗、额度余量、活跃热力图、技能/工具/命令统计与会话列表',
      mimeType: APP_MIME,
      _meta: {
        ui: {
          prefersBorder: false
        }
      }
    },
    async uri => ({
      contents: [
        {
          uri: uri.href,
          mimeType: APP_MIME,
          text: readAppHtml(),
          _meta: {
            ui: {
              prefersBorder: false
            }
          }
        }
      ]
    })
  );

  server.registerTool(
    'open_context_viewer',
    {
      title: 'Context Viewer',
      description: '打开 Antigravity 上下文洞察看板，查看会话汇总、每日用量趋势、Token/耗时分布、按模型消耗、额度余量、活跃度热力图与技能/工具/命令调用分析。',
      inputSchema: {
        range: z.enum(['today', '7d', '30d', 'all']).optional().describe('可选，时间范围：today | 7d | 30d | all'),
        conversationId: z.string().optional().describe('可选，指定高亮或默认查看的对话 UUID')
      },
      _meta: {
        ui: {
          resourceUri: APP_URI
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Context Viewer' },
            { type: 'global', title: 'Context Viewer' }
          ]
        }
      }
    },
    async args => {
      const { payload, summaryText } = await fetchInsightsOverview(args || {}, { stateDir });
      return {
        content: [{ type: 'text', text: summaryText }],
        structuredContent: payload
      };
    }
  );

  server.registerTool(
    'get_context_snapshot',
    {
      title: 'Get Context Snapshot',
      description: '供 Context Viewer UI 切换时间窗口、按日期筛选及定时刷新时拉取聚合洞察快照。',
      inputSchema: {
        range: z.enum(['today', '7d', '30d', 'all']).optional(),
        dateFilter: z.string().optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        force: z.boolean().optional(),
        hardRefresh: z.boolean().optional(),
        knownDatasetRev: z.string().optional()
      },
      _meta: {
        ui: {
          visibility: ['app']
        }
      }
    },
    async args => {
      const { payload, summaryText } = await fetchInsightsOverview(args || {}, { stateDir });
      return {
        content: [{ type: 'text', text: summaryText }],
        structuredContent: payload
      };
    }
  );

  server.registerTool(
    'get_conversation_detail',
    {
      title: 'Get Conversation Detail',
      description: '供 Context Viewer UI 点击单个会话卡片时拉取该对话的实时上下文、速度与缓存明细。',
      inputSchema: {
        conversationId: z.string()
      },
      _meta: {
        ui: {
          visibility: ['app']
        }
      }
    },
    async args => {
      const { payload, summaryText } = await fetchConversationDetail(args?.conversationId, { stateDir });
      return {
        content: [{ type: 'text', text: summaryText }],
        structuredContent: payload
      };
    }
  );

  server.registerTool(
    'save_context_settings',
    {
      title: 'Save Context Viewer Settings',
      description: '保存自定义上下文预算、货币单位、汇率与自动刷新设置。',
      inputSchema: {
        customBudget: z.number().int().min(1000).nullable().optional(),
        currency: z.enum(['CNY', 'USD']).optional(),
        usdToCny: z.number().min(0.1).max(100).optional(),
        autoRefresh: z.boolean().optional(),
        remoteSshHosts: z.array(z.string()).max(10).optional()
      },
      _meta: {
        ui: {
          visibility: ['app']
        }
      }
    },
    async args => {
      const res = updateSettingsFromApp(args || {}, { stateDir });
      return {
        content: [
          {
            type: 'text',
            text: `已保存设置：币种 ${res.settings.currency}（汇率 ${res.settings.usdToCny}）`
          }
        ],
        structuredContent: res
      };
    }
  );

  return server;
}

async function main() {
  const cli = parseServerArgs();
  const server = createContextViewerServer({ stateDir: cli.stateDir });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (require.main === module) {
  main().catch(err => {
    console.error('[context-viewer-mcp] fatal:', err?.stack || err?.message || err);
    process.exit(1);
  });
}

module.exports = {
  APP_URI,
  APP_MIME,
  parseServerArgs,
  resolveAppHtmlPath,
  createContextViewerServer
};
