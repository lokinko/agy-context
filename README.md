# Antigravity Context Viewer

专注、轻量的 Antigravity 桌面端上下文洞察看板与实时用量监控插件，提供**原生 MCP App 侧边看板（零改盘、免注入）**与**对话栏胶囊（Inline Pill，可选）**两种使用方式。

## 效果预览

![Context Viewer 侧边洞察看板预览](./docs/preview-mcp-app.png)

> 看板自上而下依次呈现 **6 项核心 KPI**、**近 30 天用量双柱图 + 12 周活跃度热力图**、**Token 拆分 / 耗时拆分 / 按模型消耗三列环状图**、**技能加载 / 工具调用 / 命令执行工程排行** 以及 **两排滚动限高 + 全文关键字检索会话浏览器**。

---

## 两种形态对比

| 特性 | 原生 MCP App 侧边插件（推荐） | 对话栏实时胶囊 Inline Pill（可选） |
| :--- | :--- | :--- |
| **宿主修改** | **零修改**，无需补丁 `app.asar` | 通过 `app.asar` 补丁或 CDP 热注入 |
| **客户端升级** | 升级客户端后无需重新注入 | 升级客户端覆盖 `app.asar` 后需重跑一次安装 |
| **展示位置** | Antigravity 原生侧边面板（`Context Viewer`） | 对话输入框模型选择器右侧胶囊 + 向上展开详情 |
| **核心能力** | 跨会话全局洞察、近 30 天趋势与热力图、三列环状图、Swarm 归并、历史 `.db` 补全、全文关键字搜索、单会话下钻弹窗 | 对话过程中低延迟实时显示上下文百分比、生成速率（`tok/s`）、缓存命中率、5h/周额度 |
| **依赖要求** | Node.js >= 22.4（首次需在 `mcp-app` 安装构建依赖） | 零第三方 npm 依赖，Windows / macOS 一键脚本自动复用内置运行时 |

---

## 核心功能

### 一、Context Viewer 原生侧边洞察看板（MCP App 插件）

- **全局 KPI 与时间窗口筛选**：支持切换 `今日 / 近 7 天 / 近 30 天 / 全部`，直观汇总全部会话数（含已归档数）、Token 总消耗与轮次、CNY/USD 预估费用、加权缓存命中率、工具调用次数与活跃时长；右上角支持自定义上下文预算、汇率及 `10s` 自动/手动刷新。
- **近 30 天用量与 12 周活跃度联动**：左侧双柱图同时展示每日 Token 与预估费用走势，右侧热力图支持切换按「会话数 / Token 消耗」着色；点击柱状图或热力图任意日期格子，即可联动筛选当天会话与各项统计。
- **三列环状图精准拆分**：
  - `🪙 Token 统计`：基于真实 `messagePrompts` 与 API 账单拆分 8 类构成（系统提示词、工具定义、用户消息、注入内容、技能注入、工具调用、模型思考、模型回复）。
  - `⏱ 耗时统计`：按模型等待（TTFT）、模型思考、模型回复、工具参数生成、工具执行与其他开销 6 维拆解，并展示平均输出速度（`tok/s`）。
  - `🤖 按模型消耗统计`：环状图直观对比各模型占比，右侧可滚动查看每个模型的累计 Token、预估费用、调用次数与缓存命中率，并自动聚合 `codex-api` 等外部模型 API 消耗。
- **工程行为排行**：同排呈现 `📚 技能加载`、`</> 工具调用`、`>_ 命令执行` Top 排行及占比进度条（准确解析管道、`cd && ...` 等复合命令行）。
- **增强会话浏览器与下钻详情**：
  - **两排限高 + 滚轮浏览**：默认紧凑展示两排会话卡片，其余通过纵向滑轮查找。
  - **标题与历史内容全文检索**：支持输入多个空格分隔关键字（AND 匹配）检索标题、目录、子代理及历史对话正文，命中卡片实时高亮标题或「匹配内容」上下文片段。
  - **Swarm / 子代理自动归并**：自动将 Swarm 与子代理会话消耗归并至主会话卡片（显示 `含 N 个子代理` 标签，保留主会话自身上下文占比），并在详情弹窗内支持下钻查看子代理消耗。
  - **全量本地历史发现**：自动只读扫描本机 `~/.gemini/antigravity/conversations/*.db` 与 `conversation_summaries.db`，补全未加载在内存中的历史会话并按文件修改时间/大小增量缓存。

### 二、对话栏实时监控胶囊（Inline Pill，可选）

- **轻量内联胶囊**：嵌在输入框模型选择器右侧（在非对话 Dashboard 页面自动隐藏），按需展示 `context` 占比、`decode` 速率（`tok/s`）、`kv-cache` 命中率、匹配的 `5h / weekly` 剩余额度，支持极简模式与单项开关。
- **向上展开详情面板**：实时查看当前窗口各段 Token 构成（缓存读 / 新输入 / 写缓存 / 输出）、压缩回落估算、首字延迟与均速、两组配额重置倒计时，以及近 14 天每日用量趋势。
- **全环境统一监控（含 SSH Remote）**：兼容本机与 **SSH Remote** 远端工作区窗口（自动复用 Antigravity 的 SSH SOCKS5 会话隧道），远端对话用量自动按唯一会话 UUID 去重合并至本机统一的每日用量账本。
- **双模式注入**：
  - **ASAR 持久化注入（`install` / `restore`）**：原生 `app.asar` 补丁，附带 SHA-256 备份校验与无损还原；安装时自动清洗旧版残留并适配 Antigravity 2.34+ `loadHubWindowUrl`。
  - **CDP 免改盘热注入（`live` / `watch`）**：通过 DevTools 端口实时注入并附带 `live-host` 本地桥接服务，适合免改盘试用与 macOS 签名校验环境。

---

## 快速安装

### 方式 A：安装原生 MCP App 侧边插件（推荐・无需改盘）

适合希望零修改宿主文件、随时在侧边栏打开完整全局统计面板的用户（要求 **Node.js >= 22.4**）：

```bash
git clone https://github.com/lokinko/antigravity-context-viewer.git
cd antigravity-context-viewer

# 1. 安装 mcp-app 构建/运行时依赖（仅首次需要）
npm --prefix mcp-app ci

# 2. 构建并安装到 ~/.gemini/config/plugins/context-viewer
npm run install:mcp-plugin
```

安装完成后：
1. 在 Antigravity 的 **插件管理（Plugins Manager）** 中确认启用 **Context Viewer**；
2. 安装器会自动适配平台启动配置（Windows 使用 `node.exe` 启动 `server.cjs`，macOS / Linux 使用 `bash` 启动 `context-viewer-mcp`）；
3. 重载插件或从右侧边栏直接打开 **Context Viewer** 即可使用。

> [!TIP]
> 该模式不修改 `resources/app.asar`，Antigravity 客户端更新后也无需重新注入；若更新了本仓库代码，只需重新执行一次 `npm run install:mcp-plugin` 并刷新 MCP 服务即可。

---

### 方式 B：安装对话栏实时胶囊（可选・ASAR / CDP 注入）

> [!IMPORTANT]
> **请勿让 Antigravity 对话框中的 AI 助手代为执行 ASAR 安装。**
> Antigravity 的安全护栏通常会拒绝修改宿主自身的 `app.asar`，且对话中的 AI 无法自行关闭正在运行的 Antigravity 主进程。
> 如需安装对话栏胶囊，请在**系统外部终端**或**资源管理器中直接双击脚本**，并在安装前**完全退出 Antigravity（注意检查系统托盘图标并右键退出）**。

#### Windows 一键安装 / 卸载

1. 使用 `git clone https://github.com/lokinko/antigravity-context-viewer.git` 获取仓库，或下载 ZIP 后**完整解压到独立文件夹**（切勿直接在压缩包预览窗口中双击运行）。
2. **完全退出 Antigravity**（点击窗口右上角 `×` 可能会最小化到系统托盘，请右键点击系统托盘中的 Antigravity 图标 -> 退出）。
3. 双击 [install.bat](./install.bat) 完成安装。
   - **自定义安装路径**：若 Antigravity 安装在非默认目录，可在外部终端执行：
     ```bat
     install.bat --path "D:\your\path\to\resources\app.asar"
     ```
4. 重新打开 Antigravity，即可在输入框模型选择器右侧看到监控胶囊。

**卸载还原**：完全退出 Antigravity 后，双击 [uninstall.bat](./uninstall.bat) 即可通过备份与 SHA-256 校验无损还原原始 `app.asar`。

> [!NOTE]
> `install.bat` 与 `uninstall.bat` 会自动检测解压完整性与本机依赖：优先使用 Node.js 18+；若本机未单独安装 Node.js，会**自动复用 Antigravity 内置 Node 运行时（无需额外下载）**；若均未找到且系统自带 `winget`，会询问是否一键安装 Node.js LTS；若检测到 `app.asar` 被占用或需要管理员权限，会交互提示退出后重试或一键 UAC 提权。

#### macOS / Linux 一键安装 / 卸载

```bash
chmod +x install.sh uninstall.sh
./install.sh     # macOS 若开启 ElectronAsarIntegrity 会提示改用 watch 模式
./uninstall.sh
```

脚本同样会自动查找本机 Node.js（18+）或回退复用 Antigravity 内置 Electron 运行时。

---

## 运行环境要求

| 使用方式 | 依赖要求 | 说明 |
| :--- | :--- | :--- |
| **MCP App 侧边插件（`install:mcp-plugin`）** | **Node.js >= 22.4** + `mcp-app` 依赖 | 需支持内置 `node:sqlite` 与 `@modelcontextprotocol/ext-apps` |
| **一键注入脚本（`install.bat` / `install.sh`）** | 无需手动安装依赖 | 优先使用 Node.js 18+，缺失时自动复用 Antigravity 内置运行时 |
| **手动注入 CLI（`check` / `install` / `restore` / `status`）** | Node.js >= 18（建议 22.4+） | 零第三方 npm 依赖，无需 `npm install` |
| **免改盘热注入（`live` / `watch`）** | **Node.js >= 22.4** | 依赖内置 `WebSocket` 与 CDP 调试端口 |

---

## 手动 CLI 用法（注入模式）

在项目根目录的外部终端中运行：

```bash
# 1. 环境预检（探测 app.asar 路径、补丁状态、CDP 端口与本地进程）
node cli.js check

# 2. ASAR 持久化安装（同时尝试对运行中的窗口热注入）
node cli.js install
# 如需指定非默认位置的 app.asar：
node cli.js install --path "/path/to/resources/app.asar"

# 3. 免改盘热注入 / 后台守护自动重挂（需要 Node.js >= 22.4）
node cli.js live
node cli.js watch
node cli.js stop-watch

# 4. 查看当前安装状态、版本匹配与运行窗口信息
node cli.js status

# 5. 无损还原原始 app.asar
node cli.js restore
```

---

## Antigravity 客户端更新后

- **若使用 MCP App 侧边插件**：客户端更新通常**不影响** `~/.gemini/config/plugins/context-viewer` 中的插件，直接使用即可。
- **若使用对话栏 ASAR 注入**：客户端自动更新会覆盖替换宿主原有的 `resources/app.asar`。更新后只需**完全退出 Antigravity 并重新运行一次 [install.bat](./install.bat)（或 `./install.sh`）**即可恢复胶囊显示；个人设置与历史每日用量账本均保存在本地独立目录，不会随更新丢失。

---

## 常见问题排查（FAQ）

- **MCP App 插件提示无法连接或旧版本缓存未更新**
  打开后可点击看板右上角或会话工具栏的 **刷新** 按钮强制重新采集；若升级插件后界面布局未变化，请在 Antigravity 插件管理中关闭再重新开启 **Context Viewer** 重载页面，并确认宿主已运行对应版本的 Antigravity 语言服务。
- **首次打开侧边看板时历史会话数量仍在增加**
  首次同步会自动遍历本机 `~/.gemini/antigravity/conversations/*.db`（每轮 12 秒增量时间预算），顶部提示栏会显示同步进度并自动分批补全；后续刷新将命中缓存秒开。
- **安装胶囊提示 `app.asar` 被锁定 / `EBUSY` / 被占用**
  Antigravity 进程仍在后台驻留。请右键系统托盘中的 Antigravity 图标彻底退出（或在任务管理器中确认无残留 `Antigravity.exe`），在 `install.bat` 提示处输入 `Y` 回车即可重试。
- **提示权限不足 / `EPERM` / `EACCES`**
  常见于安装在 `C:\Program Files` 等受保护目录的场景。在 `install.bat` 提示处输入 `Y` 允许 UAC 提权，或以管理员身份运行外部终端后重试。
- **双击 `install.bat` 提示找不到 `cli.js` 或闪退**
  通常是因为在压缩包管理器中直接双击运行，请先将整个压缩包解压到本地磁盘目录后再运行。
- **提示找不到 `app.asar`（`Could not auto-detect Antigravity installation`）**
  请通过 `--path "<app.asar 完整路径>"` 参数或环境变量 `AG_ASAR_PATH` 手动指定宿主 `resources/app.asar` 位置。
- **SSH Remote 远端窗口连接报错**
  对话栏胶囊已原生支持 **SSH Remote** 远端工作区窗口：会自动识别远端窗口并复用 Antigravity 的 SSH SOCKS5 隧道与会话鉴权，并将远端用量合并统计到本地每日用量账本。若网络波动导致短暂报错（如 `ERR_PROXY_CONNECTION_FAILED`），待 Antigravity 的 SSH 自动重连完成后点击刷新图标即可恢复。

---

## 隐私、备份与本地状态目录

本工具所有采集与统计均在**本地闭环运行**，不向任何第三方服务器上报数据（MCP App 插件仅以只读方式访问本机语言服务接口及 `~/.gemini/antigravity/` 下的本地会话与索引文件）。
原始 `app.asar` 备份、校验清单、个人设置、每日用量账本与洞察分析缓存均保存在仓库之外的本地状态目录中（可通过 `AG_METER_STATE_DIR` 覆盖）：

- **Windows**：`%LOCALAPPDATA%\AntigravityContextMeter`
- **macOS**：`~/Library/Application Support/AntigravityContextMeter`
- **Linux**：`~/.local/state/AntigravityContextMeter`（或 `$XDG_STATE_HOME/AntigravityContextMeter`）

主要包含文件：
- 原始 `app.asar` 备份及安装清单（供 `restore` / `uninstall` SHA-256 校验无损还原）
- `settings.json`：展示项与自定义预算、币种汇率配置
- `usage-ledger.json`：跨会话持久化每日用量账本（及外部日志 `external-api-usage.jsonl`）
- `insights-cache.json`：MCP App 侧边看板按会话 `mtime`/`size` 增量生成的洞察缓存

---

## 开发与测试

- **构建 / 重新安装 MCP App 侧边插件**（源码位于 [mcp-app/src/](./mcp-app/src/)）：
  ```bash
  npm run build:mcp-app        # 打包 mcp-app/dist/{app.html,server.cjs}
  npm run install:mcp-plugin   # 打包并安装到本地 ~/.gemini/config/plugins/context-viewer
  ```
- **构建对话栏胶囊渲染产物**（源码位于 [src/renderer/](./src/renderer/)，产物为 [meter-renderer.js](./meter-renderer.js)）：
  ```bash
  npm run build:renderer
  ```
- **运行全量单元测试**（`pretest` 会自动构建渲染层，所有测试均在系统临时隔离目录运行）：
  ```bash
  npm test
  ```

---

## 致谢与说明

- 本项目的 UI 风格与设计思路受到以下开源项目的启发与学习：
  - [bowenliang123/dsh-context](https://github.com/bowenliang123/dsh-context)
  - [elviscjn-cjn/antigravity-context-viewer](https://github.com/elviscjn-cjn/antigravity-context-viewer)
