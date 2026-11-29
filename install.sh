#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

find_node() {
  for cand in "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$HOME"/.nvm/versions/node/*/bin/node; do
    if [ -x "$cand" ]; then
      ver=$("$cand" -p "process.versions.node" 2>/dev/null || true)
      maj=${ver%%.*}
      if [ -n "$maj" ] && [ "$maj" -ge 18 ] 2>/dev/null; then
        NODE_EXE="$cand"
        USE_ELECTRON=0
        return 0
      fi
    fi
  done
  return 1
}

NODE_EXE=""
USE_ELECTRON=0
if ! find_node; then
  for ag_bin in \
    "/Applications/Antigravity.app/Contents/MacOS/Antigravity" \
    "/Applications/Antigravity.app/Contents/MacOS/Electron" \
    "$HOME/Applications/Antigravity.app/Contents/MacOS/Antigravity" \
    "$HOME/Applications/Antigravity.app/Contents/MacOS/Electron" \
    "/Applications/Antigravity IDE.app/Contents/MacOS/Antigravity IDE" \
    "/Applications/Antigravity IDE.app/Contents/MacOS/Electron" \
    "/Applications/Google Antigravity.app/Contents/MacOS/Google Antigravity" \
    "/Applications/Google Antigravity.app/Contents/MacOS/Electron" \
    "/opt/antigravity/antigravity" \
    "/usr/lib/antigravity/antigravity"; do
    if [ -x "$ag_bin" ]; then
      NODE_EXE="$ag_bin"
      USE_ELECTRON=1
      break
    fi
  done
fi

if [ -z "$NODE_EXE" ]; then
  echo "❌ [缺少依赖] 未检测到 Node.js (>=18) 或 Antigravity 运行时。"
  echo "请先安装 Node.js 22+ (https://nodejs.org/) 后再试。"
  exit 1
fi

run_js() {
  if [ "$USE_ELECTRON" = "1" ]; then
    ELECTRON_RUN_AS_NODE=1 "$NODE_EXE" "$@"
  else
    "$NODE_EXE" "$@"
  fi
}

if [ ! -f "meter-renderer.js" ] && [ -f "scripts/build-renderer.js" ]; then
  run_js scripts/build-renderer.js
fi

if [ "$(uname -s)" = "Darwin" ]; then
  for ag_app in \
    "/Applications/Antigravity.app" \
    "$HOME/Applications/Antigravity.app" \
    "/Applications/Antigravity IDE.app" \
    "/Applications/Google Antigravity.app"; do
    if [ -f "$ag_app/Contents/Info.plist" ] && grep -q "ElectronAsarIntegrity" "$ag_app/Contents/Info.plist" 2>/dev/null; then
      echo "⚠️  [macOS 预检] 检测到 $(basename "$ag_app") 已启用 ElectronAsarIntegrity (ASAR 完整性与官方签名校验)。"
      echo "    直接修改 app.asar 可能导致客户端无法启动或丢失 Keychain/TCC 授权。"
      echo "    👉 推荐改用免改盘守护模式（先完全退出 Antigravity，再运行）：node cli.js watch --relaunch"
      echo "    （若需测试强行写入 ASAR 并在自签环境自行重签，可追加参数 --force-mac-asar）"
      break
    fi
  done
fi

run_js cli.js install "$@"
