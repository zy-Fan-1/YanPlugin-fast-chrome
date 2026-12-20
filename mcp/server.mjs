import { ChromeManager, DEFAULT_BLOCK_MEDIA, ENABLE_HUD, waitPageReady } from './cdp.mjs';
import { captureSnapshot, ensureLiveHooks, executeBatch } from './dom.mjs';
import { reportMcpBusy, reportMcpDone, reportMcpTabChange } from './bridge-client.mjs';

const manager = new ChromeManager();
const runtimeState = {
  hudEnabled: ENABLE_HUD,
  blockMedia: DEFAULT_BLOCK_MEDIA,
};

const TOOLS = [
  {
    name: 'nav',
    description:
      'Navigate tab to URL or "back"|"fwd"|"reload". Auto-returns viewport-first @e snapshot. Tip: prefer batch(nav+wait_for+fill+click) for multi-step flows.',
    inputSchema: {
      type: 'object',
      properties: {
        u: { type: 'string', description: 'URL or "back"|"fwd"|"reload"' },
        snap: { type: 'boolean', description: 'Return UI snapshot (default true)' },
        vp: { type: 'boolean', description: 'Viewport-only snapshot (default true)' },
        wait: { type: 'number', description: 'Post-load settle cap ms (default 200)' },
        block: { type: 'boolean', description: 'Block images/fonts/media/trackers on this tab (optional)' },
        tab: { type: 'string', description: 'Tab index/id (optional, supports parallel multi-tab)' },
      },
      required: ['u'],
    },
  },
  {
    name: 'batch',
    description:
      'FASTEST WAY: combine nav/wait_for/fill/click/drag/select/check/press/scroll/loop into 1 call. Supports real CDP click & drag, container scroll(id), @eN, t:LabelText semantic locator, opt:true (skip missing popups), auto-retry, and Esc×2 user brake.',
    inputSchema: {
      type: 'object',
      properties: {
        ops: {
          type: 'array',
          description: 'Ordered actions',
          items: {
            type: 'object',
            properties: {
              a: {
                type: 'string',
                enum: ['nav', 'wait_for', 'click', 'drag', 'fill', 'select', 'check', 'press', 'scroll', 'loop', 'wait'],
                description: 'Action type',
              },
              id: { type: 'string', description: '@e12, t:LabelText, or CSS selector (source for drag, container for scroll)' },
              to: { description: 'Target selector or [x, y] coordinate (for drag / scroll into view)' },
              from: { description: 'Start coordinate [x, y] or {x, y} (for drag)' },
              dx: { type: 'number', description: 'Horizontal offset px (for drag/scroll)' },
              dy: { type: 'number', description: 'Vertical offset px (for drag)' },
              steps: { type: 'number', description: 'For drag: pointer move steps (default 10, 2-40)' },
              v: { description: 'Value: URL/text/option/bool/key/scroll-px/wait-ms' },
              opt: { type: 'boolean', description: 'Optional op: skip in 0ms if missing (e.g. close popup)' },
              until: { type: 'string', description: 'For loop: stop when text or selector appears' },
              times: { type: 'number', description: 'For loop: max iterations (default 5, max 20)' },
              ms: { type: 'number', description: 'Optional timeout/settle/duration ms (0=no wait on click/loop)' },
              clr: { type: 'boolean', description: 'Clear before fill (default true)' },
            },
            required: ['a'],
          },
        },
        stop_on_nav: { type: 'boolean', description: 'Stop if click/press navigates (default true)' },
        snap: { type: 'boolean', description: 'Return snapshot/diff at end (default true)' },
        diff: { type: 'boolean', description: 'Incremental DOM diff on same URL (default true)' },
        vp: { type: 'boolean', description: 'Viewport-only snapshot (default true)' },
        tab: { type: 'string', description: 'Tab index/id (optional)' },
      },
      required: ['ops'],
    },
  },
  {
    name: 'observe',
    description:
      'Inspect page (uses 0ms background pre-baked cache when fresh): viewport-first @e list (mode="ui"), clean Markdown/text (mode="text"), or "both".',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['ui', 'text', 'both'], description: 'Default "ui"' },
        vp: { type: 'boolean', description: 'Viewport-only elements (default true, false=full page)' },
        diff: { type: 'boolean', description: 'Only UI changes since last snapshot (default false)' },
        max: { type: 'number', description: 'Max @e items (default 80)' },
        chars: { type: 'number', description: 'Max text chars (default 6000)' },
        q: { type: 'string', description: 'Filter substring (case-insensitive)' },
        tab: { type: 'string', description: 'Tab index/id (optional)' },
      },
    },
  },
  {
    name: 'eval',
    description:
      'Run lightweight JS in page context (supports await/return). Prefer eval for bulk list extraction or batch DOM operations.',
    inputSchema: {
      type: 'object',
      properties: {
        js: { type: 'string', description: 'JS expression or async body' },
        tab: { type: 'string', description: 'Tab index/id (optional)' },
      },
      required: ['js'],
    },
  },
  {
    name: 'shot',
    description:
      'On-demand compressed JPEG screenshot (skip on routine tasks; use for captchas/charts/layout). Set mark:true to overlay @eN Set-of-Mark badges.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'number', description: 'JPEG quality 10-95 (default 60)' },
        mark: { type: 'boolean', description: 'Overlay temporary @eN visual badges (default false)' },
        full: { type: 'boolean', description: 'Full-page capture (default false)' },
        tab: { type: 'string', description: 'Tab index/id (optional)' },
      },
    },
  },
  {
    name: 'tabs',
    description:
      'Manage Chrome tabs: list, new, open_many (parallel pre-open URLs array), use, or close.',
    inputSchema: {
      type: 'object',
      properties: {
        a: { type: 'string', enum: ['list', 'new', 'open_many', 'use', 'close'], description: 'Default "list"' },
        id: { type: 'string', description: 'Tab 1-based index or id prefix (for use/close)' },
        u: { type: 'string', description: 'URL for "new" (default about:blank)' },
        urls: { type: 'array', items: { type: 'string' }, description: 'URLs array for "open_many" (max 10)' },
      },
    },
  },
];

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (/^(https?|about|chrome|file|data):/i.test(s)) return s;
  return `https://${s}`;
}

async function handleToolCall(name, args = {}) {
  const t0 = Date.now();

  if (name === 'tabs') {
    const action = (args.a || 'list').toLowerCase();
    if (action === 'new') {
      const target = await manager.createTab(args.u ? normalizeUrl(args.u) : 'about:blank');
      reportMcpTabChange();
      return {
        content: [
          {
            type: 'text',
            text: `NEW tab ${target.id.slice(0, 8)} | ${target.url || 'about:blank'} (${Date.now() - t0}ms)`,
          },
        ],
      };
    }
    if (action === 'open_many') {
      if (!Array.isArray(args.urls) || args.urls.length === 0) {
        throw new Error('tabs open_many 需要非空数组 urls');
      }
      const normUrls = args.urls.map(normalizeUrl);
      const created = await manager.createManyTabs(normUrls);
      const pages = await manager.listPages();
      reportMcpTabChange();
      const lines = created.map((c) => {
        const idx = pages.findIndex((p) => p.id === c.id) + 1;
        return `[${idx || '?'}] ${c.id.slice(0, 8)} | ${c.url}`;
      });
      return {
        content: [
          {
            type: 'text',
            text: `OPENED ${created.length} tabs in parallel (${Date.now() - t0}ms):\n${lines.join('\n')}`,
          },
        ],
      };
    }
    if (action === 'use') {
      if (!args.id) throw new Error('tabs use 需要提供 id（序号或标签 ID）');
      const target = await manager.activateTab(args.id);
      reportMcpTabChange();
      return {
        content: [
          {
            type: 'text',
            text: `ACTIVE ${target.id.slice(0, 8)} | ${target.title || ''} | ${target.url} (${Date.now() - t0}ms)`,
          },
        ],
      };
    }
    if (action === 'close') {
      const target = await manager.closeTab(args.id);
      reportMcpTabChange();
      return {
        content: [
          {
            type: 'text',
            text: `CLOSED ${target.id.slice(0, 8)} | ${target.url} (${Date.now() - t0}ms)`,
          },
        ],
      };
    }
    const pages = await manager.listPages();
    const lines = pages.map((p, idx) => {
      const active = p.id === manager.activeTargetId ? ' *' : '';
      return `[${idx + 1}] ${p.id.slice(0, 8)}${active} | ${(p.title || '').slice(0, 50)} | ${p.url}`;
    });
    return {
      content: [
        {
          type: 'text',
          text: lines.length ? lines.join('\n') : '(no open tabs)',
        },
      ],
    };
  }

  const { session, target } = await manager.getSession(args.tab);

  if (name === 'nav') {
    const raw = String(args.u || '').trim();
    if (!raw) throw new Error('nav 需要参数 u');
    if (args.block !== undefined) {
      runtimeState.blockMedia = Boolean(args.block);
      await session.setBlockMedia(runtimeState.blockMedia);
    } else if (runtimeState.blockMedia) {
      await session.setBlockMedia(true);
    }
    const settleMs = Math.max(0, Math.min(3000, args.wait == null ? 200 : Number(args.wait)));
    const lower = raw.toLowerCase();

    reportMcpBusy(`打开 ${raw.replace(/^https?:\/\//i, '').slice(0, 26)}`);
    try {
      if (lower === 'back') {
        await session.eval('history.back()', { awaitPromise: false });
        await waitPageReady(session, settleMs, 6000);
      } else if (lower === 'fwd' || lower === 'forward') {
        await session.eval('history.forward()', { awaitPromise: false });
        await waitPageReady(session, settleMs, 6000);
      } else if (lower === 'reload') {
        await session.send('Page.reload', { ignoreCache: false });
        await waitPageReady(session, settleMs, 8000);
      } else {
        const url = normalizeUrl(raw);
        const navRes = await session.send('Page.navigate', { url });
        if (navRes.errorText) {
          throw new Error(`导航失败: ${navRes.errorText}`);
        }
        await waitPageReady(session, settleMs, 10000);
      }
      await ensureLiveHooks(session);
      if (!runtimeState.hudEnabled) {
        await session.eval('window.__fcHud?.setEnabled(false)', { awaitPromise: false }).catch(() => {});
      }
    } finally {
      reportMcpDone('页面已就绪');
    }

    const wantSnap = args.snap !== false;
    if (!wantSnap) {
      const url = await session.eval('location.href').catch(() => raw);
      const title = await session.eval('document.title').catch(() => '');
      return {
        content: [{ type: 'text', text: `OK (${Date.now() - t0}ms)\nURL: ${url}\nTITLE: ${title}` }],
      };
    }
    const snapText = await captureSnapshot(manager, session, target.id, {
      mode: 'ui',
      diff: false,
      vp: args.vp !== false,
    });
    return {
      content: [{ type: 'text', text: `OK (${Date.now() - t0}ms)\n${snapText}` }],
    };
  }

  if (name === 'observe') {
    const text = await captureSnapshot(manager, session, target.id, {
      mode: args.mode || 'ui',
      vp: args.vp !== false,
      diff: Boolean(args.diff),
      max: args.max,
      chars: args.chars,
      q: args.q,
    });
    return {
      content: [{ type: 'text', text: `(${Date.now() - t0}ms)\n${text}` }],
    };
  }

  if (name === 'batch') {
    if (!Array.isArray(args.ops) || args.ops.length === 0) {
      throw new Error('batch 需要非空数组 ops');
    }
    const stopOnNav =
      args.stop_on_nav !== undefined
        ? Boolean(args.stop_on_nav)
        : args.stop_on_navigation !== undefined
          ? Boolean(args.stop_on_navigation)
          : true;

    let results;
    try {
      const out = await executeBatch(session, args.ops, {
        stopOnNav,
        onStep: (label) => reportMcpBusy(label),
      });
      results = out.results;
    } finally {
      reportMcpDone('执行完成');
    }

    const header = `BATCH (${Date.now() - t0}ms):\n${results.join('\n')}`;

    if (args.snap === false) {
      return { content: [{ type: 'text', text: header }] };
    }
    const snapText = await captureSnapshot(manager, session, target.id, {
      mode: 'ui',
      diff: args.diff !== false,
      vp: args.vp !== false,
    });
    return {
      content: [{ type: 'text', text: `${header}\n---\n${snapText}` }],
    };
  }

  if (name === 'eval') {
    const code = String(args.js || '').trim();
    if (!code) throw new Error('eval 需要参数 js');
    const stripped = code.replace(/;\s*$/, '');
    let isSingleExpr = false;
    try {
      new Function(`return (async () => (\n${stripped}\n))`);
      isSingleExpr = true;
    } catch {}
    const expr = isSingleExpr
      ? `(async () => (\n${stripped}\n))()`
      : `(async () => {\n${code}\n})()`;
    const val = await session.eval(expr, { awaitPromise: true, returnByValue: true, timeoutMs: 20000 });
    let out =
      val === undefined
        ? 'undefined'
        : typeof val === 'string'
          ? val
          : JSON.stringify(val, null, 2);
    if (out.length > 12000) {
      out = out.slice(0, 12000) + `\n...[truncated, total ${out.length} chars]`;
    }
    return {
      content: [{ type: 'text', text: `(${Date.now() - t0}ms)\n${out}` }],
    };
  }

  if (name === 'shot') {
    const quality = Math.max(10, Math.min(95, Number(args.q) || 60));
    const wantMark = Boolean(args.mark);
    let markCount = 0;

    await ensureLiveHooks(session);
    if (wantMark) {
      markCount = await session.eval('window.__fcHud ? window.__fcHud.showMarks() : 0', { awaitPromise: false }).catch(() => 0);
    } else {
      await session.eval('window.__fcHud?.hideForShot()', { awaitPromise: false }).catch(() => {});
    }

    let res;
    try {
      res = await session.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality,
        fromSurface: true,
        captureBeyondViewport: Boolean(args.full),
      });
    } finally {
      if (wantMark) {
        await session.eval('window.__fcHud?.clearMarks()', { awaitPromise: false }).catch(() => {});
      } else {
        await session.eval('window.__fcHud?.restoreAfterShot()', { awaitPromise: false }).catch(() => {});
      }
    }

    const kb = Math.round((res.data.length * 3) / 4 / 1024);
    const markNote = wantMark ? `, marked=${markCount}` : '';
    return {
      content: [
        { type: 'image', data: res.data, mimeType: 'image/jpeg' },
        { type: 'text', text: `JPEG q=${quality}${markNote}, ~${kb}KB (${Date.now() - t0}ms)` },
      ],
    };
  }

  throw new Error(`未知工具: ${name}`);
}

// --- Zero-dependency MCP JSON-RPC 2.0 over stdio ---

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleRpc(req) {
  if (!req || typeof req !== 'object') return;
  const { id, method, params } = req;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const clientVersion = params?.protocolVersion || '2024-11-05';
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fast-chrome-mcp', version: '3.0.5' },
        },
      });
      return;
    }

    if (method === 'ping') {
      writeMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'resources/list') {
      writeMessage({ jsonrpc: '2.0', id, result: { resources: [] } });
      return;
    }

    if (method === 'prompts/list') {
      writeMessage({ jsonrpc: '2.0', id, result: { prompts: [] } });
      return;
    }

    if (method === 'tools/call') {
      try {
        const result = await handleToolCall(params?.name, params?.arguments || {});
        writeMessage({ jsonrpc: '2.0', id, result });
      } catch (toolErr) {
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${toolErr?.message || String(toolErr)}` }],
          },
        });
      }
      return;
    }

    writeMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    writeMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err?.message || String(err) },
    });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      handleRpc(msg);
    } catch (err) {
      process.stderr.write(`[fast-chrome-mcp] invalid JSON: ${err.message}\n`);
    }
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});
process.on('uncaughtException', (err) => {
  process.stderr.write(`[fast-chrome-mcp] uncaughtException: ${err.stack || err.message}\n`);
});
process.on('unhandledRejection', (err) => {
  process.stderr.write(`[fast-chrome-mcp] unhandledRejection: ${err?.stack || err}\n`);
});
