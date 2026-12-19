# Fast Chrome for Yan Agent (v3.0.2)

本插件通过 CDP（Chrome DevTools Protocol）零依赖直连本机独立隔离的 Chrome（默认端口 `9222`，默认 Profile 位于 `~/.fast-chrome/chrome-profile`，支持通过环境变量 `CHROME_PROFILE_DIR` 或 `~/.fast-chrome/config.json` 自定义），专为高速与强代码模型优化。

## 路由边界
- **优先使用 Fast Chrome**：需要真实 Chrome、保留常用网站登录态、高频填表/批量操作、JS 数据抓取、或多标签并发检索的网页任务。
- **使用 Yan 内置浏览器**：本地 `file://` 静态页预览、简单前端视口验收等无需登录态的轻量任务。

## 首次使用
- 可双击 `scripts/start-chrome-debug.bat` 启动隔离 Chrome 并登录常用站点（登录态持久化保存，不影响日常个人 Chrome）。
- 若未提前启动，首次调用工具或点击桌面灵动胶囊「启动 Chrome」时默认也会自动拉起隔离 Chrome（可通过环境变量 `AUTO_LAUNCH_CHROME=0` 关闭）。

## 安全与人机协作
- 执行 `batch` 时在网页中按 **两次 `Esc`**，或在独立桌面灵动胶囊上点击**急停键**，均可立即急停（返回 `USER_ABORTED`）。
- 遇到登录验证、滑块/图形验证码、付款或不可逆提交时，请暂停交由用户手动处理；用户操作后下一轮会自动同步最新页面状态。
