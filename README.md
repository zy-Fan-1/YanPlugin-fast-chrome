# Fast Chrome v3.0.3 (`YanPlugin-fast-chrome`)

**解耦式 Windows 真透明置顶桌面灵动胶囊 + 本地 19222 桥接中心 + 零冲突高速 Chrome CDP MCP + Yan Agent 多会话路由扩展。**

> 告别“被困在宿主窗口内”、“风格廉价遮挡网页”、“跟 MCP 强绑定导致失联”三大痛点。
> 现在它是一个独立于任何应用之外、可跨屏拖拽置顶的光学玻璃灵动胶囊，平时小到几乎隐形，干活时丝滑舒展，并能精准路由到任意会话。

---

## ✨ v3.0 核心升级

1. **真透明无边框系统置顶桌面胶囊（Rust + `tao` + `wry`）**
   - 零 Electron 膨胀：复用 Windows 10/11 系统内置 Edge WebView2 运行时，编译为单文件无黑框 `.exe`。
   - **三态流体变形**：
     - **静默微光态（Idle）**：`118 × 36px` 极简胶囊（极光光珠 + 极简状态词 + 麦标）；贴边静置 4 秒自动淡化至 62% 透明度，悬停即亮。
     - **执行监控态（Live）**：`242 × 38px` 实时展开（旋转极光光珠 + 单行动作 + 珊瑚红急停键），完成闪现柔绿后自动收回。
     - **指令舒展态（Command）**：`352 × 46px` 无边框输入 + 5 柱声波 + 智能单键（有字发送 / 无字语音）；多会话或已钉选时上方淡入 `24px` 路由微条。
   - **双主题光学玻璃**：内置 **曜石暗（默认）** 与 **凝霜明**，右键胶囊随时切换；1px 顶部高光描边 + 双层柔光投影。
   - **不抢焦点 & 全局热键**：Idle/Live 态自动启用 `WS_EX_NOACTIVATE`；全局 `Alt + Space`（被占用自动回退 `Ctrl + Shift + Space`）随时唤起输入。
   - **全区域拖拽 & 多屏记忆**：按住任意非交互区跨屏拖动，位置持久化于 `%LOCALAPPDATA%\FastChromeCapsule\window-state.json`。

2. **彻底解耦的三端星型架构**
   - **`daemon/bridge-server.mjs`（独立本地中心 `127.0.0.1:19222`）**：由桌面胶囊自动托管拉起；同时托管胶囊 UI、SSE 状态流、指令路由、Chrome CDP 探活/启动与双保险急停。
   - **`mcp/`（纯粹化 `fast-chrome-mcp` v3.0）**：不再监听 `19222` 端口，多会话并发零冲突；仅以 400ms 非阻塞方式上报进度；**彻底移除 Chrome 网页端注入的重复胶囊**，网页只留极轻点击穿透操作光圈与瞬时 Set-of-Mark 标记。
   - **`yan-extension/`（Yan Agent 会话路由扩展 v3.0）**：移除窗口内旧胶囊；同步会话列表并支持「自动跟随 / 钉选锁定」目标会话；侧边栏提供精简控制面板。

3. **MCP 面板直接可见、零冲突**
   - 推荐直接注册到 Yan Agent 的 `mcp/user-servers.json`（由 `scripts/sync-to-yan.mjs` 一键完成并自动停用旧插件），随时开关、免重打包即刻生效。
   - 同时保留 `scripts/pack-plugin.mjs` 支持打包标准 `.yan-plugin` 用于分发。

---

## 🏗️ 架构总览

```text
               ┌──────────────────────────────────────┐
               │   fast-chrome-capsule.exe (置顶透明)  │
               │   内置/托管 :19222 Bridge Daemon      │
               │   · Alt+Space 全局唤起 · 全区拖拽     │
               │   · 曜石暗 / 凝霜明 · 直连 Chrome:9222│
               └───────────┬──────────────┬───────────┘
                           │              │
             SSE / HTTP 路由│              │ 非阻塞进度上报
                           ▼              ▼
       ┌──────────────────────┐        ┌────────────────────────┐
       │ yan-extension (v3.0) │        │ mcp/server.mjs (v3.0)  │
       │ · 无窗口内旧胶囊      │        │ · 零端口冲突（不占19222）│
       │ · 多会话跟随 / 钉选   │        │ · 网页仅留点击光圈      │
       │ · 侧栏精简控制面板    │        │ · 6 个高速 CDP 工具     │
       └──────────────────────┘        └────────────────────────┘
```

---

## 🚀 快速开始

### 环境要求
- Windows 10/11（系统已内置 Edge WebView2 Runtime）
- Node.js `>= 22.0.0`
- 如需自行编译桌面胶囊壳：Rust stable（MSVC 工具链）

### 方式一：Yan Agent 插件市场一键安装（推荐）
本仓库已符合 Yan Agent 社区插件市场规范（仓库名 `YanPlugin-fast-chrome`，根目录 `yan-plugin.json` 且 `id` 与仓库名一致）：
1. 打开 Yan Agent → **扩展 → 插件 → 插件市场**，刷新即可发现 **Fast Chrome**；
2. 若 GitHub 搜索限流或延迟，可直接粘贴仓库地址安装：
   ```text
   zy-Fan-1/YanPlugin-fast-chrome
   ```
3. 如需同时使用独立置顶桌面灵动胶囊，请下载 Release 便携包并双击 `daemon/start-capsule.vbs`（或运行 `fast-chrome-capsule.exe`）。

### 方式二：下载 Release 便携包
1. 前往 GitHub Releases 下载 `YanPlugin-fast-chrome-v3.0.3-win-x64.zip` 并解压（或单独下载 `fast-chrome-capsule-win-x64.exe`）。
2. 双击 `daemon/start-capsule.vbs` 或 `fast-chrome-capsule.exe` 即可弹出真透明置顶灵动胶囊（会自动拉起本地 `19222` 桥接）。
3. 接入 Yan Agent（如改为自定义 MCP 方式挂载）：
   ```bash
   node scripts/sync-to-yan.mjs
   ```
   （若你的 `YanData` 在自定义路径，加上 `--yan-data "<path-to-YanData>"`。）
4. 在 Yan Agent 中重载 UI 扩展并刷新 MCP 列表。

### 方式三：从源码构建
```bash
git clone https://github.com/zy-Fan-1/YanPlugin-fast-chrome.git
cd YanPlugin-fast-chrome

# 编译真透明桌面胶囊 (输出至 capsule/target/release/fast-chrome-capsule.exe)
npm run build:capsule

# 一键同步到本机 Yan Agent（UI 扩展 + user-servers.json + 停用旧插件）
npm run sync:yan

# 启动桌面胶囊
scripts\start-capsule.bat
```

### Chrome 登录态配置
默认隔离 Chrome Profile 位于 `~/.fast-chrome/chrome-profile`（与个人日常 Chrome 完全隔离）。可通过以下任意方式自定义目录：
- 环境变量：`CHROME_PROFILE_DIR`
- 配置文件：`~/.fast-chrome/config.json` 中设置 `{ "chromeProfileDir": "你的目录" }`
- `scripts/sync-to-yan.mjs --chrome-profile "你的目录"`

---

## ⌨️ 快捷键与交互

| 操作 | 效果 |
| :--- | :--- |
| `Alt + Space`（冲突时自动回退 `Ctrl + Shift + Space`） | 全局唤起 / 收起指令舒展态 |
| 单击胶囊非按钮区 | 展开输入指令 |
| 按住胶囊任意非按钮区拖动 | 跨屏移动，自动记住锚点 |
| 拖近屏幕边缘（≤ 20px） | 静默 4 秒后自动柔和半隐，悬停即亮 |
| 右键胶囊 | 打开紧凑玻璃快捷条（切主题 / 启 Chrome / 复位 / 隐藏） |
| 语音说「停止 / 急停 / stop」或点击珊瑚红急停键 | 双保险急停（Yan Agent + Chrome CDP） |
| 网页内按 `Esc × 2` | 网页侧急停并同步通知桌面胶囊 |

---

## 🛠️ 常用脚本 & 测试

```bash
npm run start:daemon   # 单独启动 19222 桥接中心
npm run start:mcp      # 单独启动 MCP stdio 服务
npm test               # 运行端到端冒烟测试（需要 Chrome 或允许自动拉起）
npm run pack:plugin    # 打包分发用 dist/YanPlugin-fast-chrome-3.0.3.yan-plugin
```

---

## 📂 目录结构

```text
YanPlugin-fast-chrome/
├── yan-plugin.json           # Yan 插件市场根目录清单 (id = YanPlugin-fast-chrome)
├── instructions.md           # 插件指令说明
├── skills/
│   └── fast-chrome/SKILL.md  # 配套高速操控技能
├── capsule/
│   ├── Cargo.toml
│   ├── src/main.rs           # Rust 真透明置顶原生壳（单实例 / 热键 / 无焦点 / 拖拽）
│   └── ui/                   # 三态光学玻璃前端（由桥接中心直接托管）
│       ├── index.html
│       ├── style.css
│       └── app.js
├── daemon/
│   ├── bridge-server.mjs     # 独立本地 HTTP/SSE 桥接中心 (:19222)
│   └── start-capsule.vbs     # 静默无黑框启动器
├── mcp/
│   ├── server.mjs            # 纯粹化 fast-chrome MCP v3.0.3 (6 个工具)
│   ├── cdp.mjs               # CDP 连接管理、多标签并发与直接急停
│   ├── dom.mjs               # 观察/批处理引擎（仅留点击光圈，无重复胶囊）
│   ├── bridge-client.mjs     # 非阻塞进度上报客户端
│   ├── launch-chrome.mjs
│   └── test-smoke.mjs
├── yan-extension/            # Yan Agent UI 扩展（会话路由 + 侧栏设置）
└── scripts/                  # 同步部署、插件打包与启动脚本
```

## 📄 License

[MIT](./LICENSE) © 2026 zy-Fan-1
