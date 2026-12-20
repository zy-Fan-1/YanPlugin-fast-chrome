---
name: fast-chrome
description: 用 Fast Chrome 高速操控本机隔离 Chrome：适合需要登录态、填表、批量抓取与多标签并发的网页任务；优先单轮 batch、eval 与 tabs open_many。
---

# Fast Chrome 高速操控指南

本插件提供 6 个极简 MCP 工具：`nav`、`batch`、`observe`、`eval`、`shot`、`tabs`。核心原则是**最大化单轮产出、最小化模型往返与快照 Token**。

## 5 条提速铁律

1. **优先 1 轮 `batch` 合并连续动作**：
   - 把 `nav` + `wait_for` + `fill` + `select` + `check` + `click` + `drag` + `scroll` + `loop` 合并进一次 `batch`，不要拆成多轮。
   - `click` 与 `loop`（点击模式）均走真实 CDP 指针事件（完整触发 `pointerdown`/`mousedown`/`mouseup`/`click`）；`loop` 传 `id` + `v` 可循环滚动指定内部容器。
   - 需要拖拽滑块或拖放元素时，直接用 `drag`（支持 `id` + `to` 元素/坐标、`from` + `to` 坐标、`dx`/`dy` 偏移与 `steps` 步数），走真实 CDP 鼠标拖拽。
   - 滚动独立滚动列表时，给 `scroll` 传 `id`（容器选择器）+ `v` 像素/`"top"`/`"bottom"`（或 `to` 直接把子项滚进视口），避免误滚 `window`。
   - 明确按钮/输入框优先用 **`t:文本`** 语义定位（如 `t:搜索`、`t:提交`），减少多余的 `observe`。
   - 可能出现也可能不出现的广告/Cookie 弹窗，加 **`opt: true`**（存在就点掉，不存在 0ms 跳过不报错）。
   - 翻页或滚屏加载列表直接用 **`a: "loop"`**（配合 `until` 文本/选择器条件与 `times` 上限），在浏览器本地跑完。
2. **批量抓取或批量勾选直接用 `eval`**：
   - 需要提取表格、商品列表、评论区或批量勾选多项时，直接写一段简短 JS 通过 `eval` 一次返回结构化 JSON（原生兼容单行/多行 IIFE `(() => { ... return ...; })()` 与 `return`/`await` 语句块），比逐个点击快一个数量级。
3. **默认 0 截图，按需才调 `shot`**：
   - 常规操作不要调用 `shot`；仅在需要看验证码、图表、排版或纯图标无文字按钮时才截图。
   - 遇到无文字标签的复杂按钮时，传 **`shot(mark: true)`** 叠加瞬时 `@eN` 视觉编号，看图后直接用 `@eN` 精准点击。
4. **多网页任务用无锁并发**：
   - 用 `tabs(a: "open_many", urls: [...])` 一次并行预打开多个网页，随后在**同一轮并发**调用 `observe` / `eval` / `nav`（传不同 `tab` 序号即可，互不干扰）。
   - 纯高速抓文本且不需要图片时，可在 `nav` 传 `block: true` 屏蔽图片、字体与统计脚本。
5. **尊重人工接管与急停**：
   - 若返回 `USER_ABORTED (Esc×2)`，立即停止自动化并询问用户下一步。
   - 若返回 `[NOTICE] 用户刚手动操作过页面`，直接基于最新快照/Diff 接着往下执行，不要重复用户刚做过的步骤。
