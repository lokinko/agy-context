'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function parseTargetDir(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || '');
    if (a.startsWith('--target-dir=')) {
      return path.resolve(a.slice('--target-dir='.length).trim());
    }
    if (a === '--target-dir' && argv[i + 1]) {
      return path.resolve(String(argv[++i]).trim());
    }
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'context-viewer');
}

function installPlugin(options = {}) {
  const rootDir = __dirname;
  const repoRoot = path.resolve(rootDir, '..');
  const targetDir = options.targetDir || parseTargetDir();
  const platform = options.platform || process.platform;
  const distDir = path.join(rootDir, 'dist');
  const appHtmlSrc = path.join(distDir, 'app.html');
  const serverSrc = path.join(distDir, 'server.cjs');
  const logoSrc = path.join(rootDir, 'assets', 'logo.svg');
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

  if (!fs.existsSync(appHtmlSrc) || !fs.existsSync(serverSrc)) {
    throw new Error('Missing mcp-app/dist artifacts. Run `node mcp-app/build.js` first.');
  }

  const binDir = path.join(targetDir, 'bin');
  const assetsDir = path.join(targetDir, 'assets');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  const pluginJson = {
    name: 'context-viewer',
    displayName: 'Context Viewer',
    version: rootPkg.version || '1.0.0',
    description: '上下文洞察看板：汇总多会话 Token 与费用估算、耗时分布、按模型消耗、5h/周额度、活跃度热力图及技能/工具/命令统计。',
    logo: 'assets/logo.svg',
    repository: 'https://github.com/lokinko/antigravity-context-viewer',
    suggestedPrompts: [
      '打开 Context Viewer 查看近 30 天上下文洞察与按模型消耗统计',
      '查看当前账号 5 小时与每周额度余量及今日 Token 费用估算',
      '分析最近会话的技能加载、工具调用与命令执行分布'
    ]
  };
  fs.writeFileSync(path.join(targetDir, 'plugin.json'), JSON.stringify(pluginJson, null, 2) + '\n', 'utf8');

  let mcpServerEntry;
  if (platform === 'win32') {
    const nodeCommand = options.nodeExecPath
      || (!process.versions?.electron && process.execPath ? process.execPath : 'node');
    mcpServerEntry = {
      command: nodeCommand,
      args: ['${PLUGIN_ROOT}/bin/server.cjs'],
      ...(process.versions?.electron && !options.nodeExecPath ? { env: { ELECTRON_RUN_AS_NODE: '1' } } : {})
    };
  } else {
    mcpServerEntry = {
      command: 'bash',
      args: ['${PLUGIN_ROOT}/bin/context-viewer-mcp']
    };
  }

  const mcpConfig = {
    mcpServers: {
      'context-viewer': mcpServerEntry
    }
  };
  fs.writeFileSync(path.join(targetDir, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');

  const launcherScript = `#!/usr/bin/env bash
set -euo pipefail
PLUGIN_DIR="$(cd "$(dirname "$0")/.." && pwd)"

find_node() {
  for cand in "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$HOME"/.nvm/versions/node/*/bin/node; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      ver=$("$cand" -p "process.versions.node" 2>/dev/null || true)
      maj=\${ver%%.*}
      if [ -n "$maj" ] && [ "$maj" -ge 18 ] 2>/dev/null; then
        echo "$cand"
        return 0
      fi
    fi
  done
  return 1
}

NODE_EXE="$(find_node || true)"
if [ -z "$NODE_EXE" ]; then
  echo "Context Viewer MCP error: Node.js >= 18 not found in PATH or standard Homebrew/NVM locations." >&2
  exit 1
fi

exec "$NODE_EXE" "$PLUGIN_DIR/bin/server.cjs" "$@"
`;
  const launcherPath = path.join(binDir, 'context-viewer-mcp');
  fs.writeFileSync(launcherPath, launcherScript, { encoding: 'utf8', mode: 0o755 });
  try { fs.chmodSync(launcherPath, 0o755); } catch {}

  fs.copyFileSync(serverSrc, path.join(binDir, 'server.cjs'));
  fs.copyFileSync(appHtmlSrc, path.join(assetsDir, 'app.html'));
  if (fs.existsSync(logoSrc)) {
    fs.copyFileSync(logoSrc, path.join(assetsDir, 'logo.svg'));
  }

  console.log(`[install:mcp-plugin] installed plugin to ${targetDir}`);
  return {
    targetDir,
    files: [
      path.join(targetDir, 'plugin.json'),
      path.join(targetDir, 'mcp_config.json'),
      launcherPath,
      path.join(binDir, 'server.cjs'),
      path.join(assetsDir, 'app.html'),
      path.join(assetsDir, 'logo.svg')
    ]
  };
}

if (require.main === module) {
  try {
    installPlugin();
  } catch (err) {
    console.error('[install:mcp-plugin] failed:', err?.stack || err?.message || err);
    process.exit(1);
  }
}

module.exports = { installPlugin, parseTargetDir };
