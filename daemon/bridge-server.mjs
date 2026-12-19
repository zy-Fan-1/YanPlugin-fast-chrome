import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CDP_PORT,
  abortAllActivePages,
  ensureChromeRunning,
  getActiveTabSnapshot,
  isCdpAlive,
} from '../mcp/cdp.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = dirname(__dirname);
const UI_DIR = join(ROOT_DIR, 'capsule', 'ui');
const LAUNCHER_VBS = join(__dirname, 'start-capsule.vbs');

export const BRIDGE_PORT = Number(process.env.FAST_CHROME_BRIDGE_PORT || 19222);
const VERSION = '3.0.0';

const state = {
  cdpAlive: false,
  activeTab: null,
  blockMedia: false,
  busyText: '',
  busySource: '',
  yanRunning: false,
  sessions: [],
  activeSessionId: '',
  pinnedSessionId: '',
  hotkey: 'Alt+Space',
  theme: 'dark',
  lang: 'zh-CN',
  autoSend: true,
};

let busyClearTimer = null;
const sseClients = new Map(); // res -> { role: 'capsule' | 'yan' | 'other' }

function countRole(role) {
  let n = 0;
  for (const meta of sseClients.values()) {
    if (meta.role === role) n++;
  }
  return n;
}

function getStatusSnapshot() {
  return {
    ok: true,
    version: VERSION,
    bridgeOnline: true,
    cdpPort: CDP_PORT,
    cdpAlive: state.cdpAlive,
    activeTab: state.activeTab,
    blockMedia: state.blockMedia,
    busyText: state.busyText,
    busySource: state.busySource,
    yanRunning: state.yanRunning,
    capsuleOnline: countRole('capsule') > 0,
    yanOnline: countRole('yan') > 0,
    sessions: state.sessions,
    activeSessionId: state.activeSessionId,
    pinnedSessionId: state.pinnedSessionId,
    hotkey: state.hotkey,
    theme: state.theme,
    lang: state.lang,
    autoSend: state.autoSend,
    launcherPath: existsSync(LAUNCHER_VBS) ? LAUNCHER_VBS : '',
  };
}

function broadcast(event, data, targetRole = null) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const [res, meta] of [...sseClients.entries()]) {
    if (targetRole && meta.role !== targetRole) continue;
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function broadcastStatus() {
  broadcast('status', getStatusSnapshot());
}

function setBusy(text, source = 'mcp') {
  state.busyText = String(text || '').slice(0, 60);
  state.busySource = state.busyText ? source : '';
  if (busyClearTimer) {
    clearTimeout(busyClearTimer);
    busyClearTimer = null;
  }
  if (state.busyText) {
    busyClearTimer = setTimeout(() => {
      state.busyText = '';
      state.busySource = '';
      busyClearTimer = null;
      broadcastStatus();
    }, 20000);
  }
}

async function refreshCdpStatus(notifyIfChanged = false) {
  const prevAlive = state.cdpAlive;
  const prevTabJson = JSON.stringify(state.activeTab);
  const alive = await isCdpAlive();
  const tab = alive ? await getActiveTabSnapshot() : null;
  state.cdpAlive = alive;
  state.activeTab = tab;
  if (notifyIfChanged && (prevAlive !== alive || prevTabJson !== JSON.stringify(tab))) {
    broadcastStatus();
  }
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 131072) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function serveStatic(res, filePath, contentType) {
  if (!existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  try {
    const content = readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    });
    res.end(content);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(err?.message || 'Read error');
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsed = new URL(req.url || '/', `http://127.0.0.1:${BRIDGE_PORT}`);
  const pathname = parsed.pathname;

  // --- Capsule Web UI Static Hosting ---
  if (req.method === 'GET' && (pathname === '/' || pathname === '/capsule' || pathname === '/capsule/')) {
    serveStatic(res, join(UI_DIR, 'index.html'), 'text/html; charset=utf-8');
    return;
  }
  if (req.method === 'GET' && pathname === '/capsule/style.css') {
    serveStatic(res, join(UI_DIR, 'style.css'), 'text/css; charset=utf-8');
    return;
  }
  if (req.method === 'GET' && pathname === '/capsule/app.js') {
    serveStatic(res, join(UI_DIR, 'app.js'), 'application/javascript; charset=utf-8');
    return;
  }

  // --- Health & Status ---
  if (req.method === 'GET' && pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      service: 'fast-chrome-bridge',
      version: VERSION,
      pid: process.pid,
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/status') {
    await refreshCdpStatus(false);
    sendJson(res, 200, getStatusSnapshot());
    return;
  }

  // --- SSE Events ---
  if (req.method === 'GET' && pathname === '/events') {
    const rawRole = (parsed.searchParams.get('role') || 'other').toLowerCase();
    const role = rawRole === 'capsule' || rawRole === 'yan' ? rawRole : 'other';

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    sseClients.set(res, { role });

    refreshCdpStatus(false)
      .then(() => {
        try {
          res.write(`event: status\ndata: ${JSON.stringify(getStatusSnapshot())}\n\n`);
        } catch {}
        broadcastStatus();
      })
      .catch(() => {});

    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(ping);
        sseClients.delete(res);
      }
    }, 18000);

    req.on('close', () => {
      clearInterval(ping);
      sseClients.delete(res);
      broadcastStatus();
    });
    return;
  }

  // --- Command Dispatch (Capsule -> Yan Agent) ---
  if (req.method === 'POST' && pathname === '/command') {
    const body = await readJsonBody(req);
    const text = String(body.text || '').trim();
    if (!text) {
      sendJson(res, 400, { ok: false, error: 'empty text' });
      return;
    }
    const targetSessionId =
      body.targetSessionId !== undefined && body.targetSessionId !== null && body.targetSessionId !== ''
        ? String(body.targetSessionId)
        : state.pinnedSessionId || '';
    const yanClients = countRole('yan');
    broadcast(
      'command',
      {
        text,
        source: body.source || 'capsule',
        targetSessionId,
        autoSend: body.autoSend !== undefined ? Boolean(body.autoSend) : state.autoSend,
        ts: Date.now(),
      },
      'yan'
    );
    sendJson(res, 200, { ok: true, yanClients, targetSessionId });
    return;
  }

  // --- Yan Agent Session & Run State Sync ---
  if (req.method === 'POST' && pathname === '/yan-sync') {
    const body = await readJsonBody(req);
    if (Array.isArray(body.sessions)) {
      state.sessions = body.sessions
        .slice(0, 30)
        .map((s) => ({
          id: String(s?.id || ''),
          title: String(s?.title || '未命名会话').slice(0, 48),
          active: Boolean(s?.active),
        }))
        .filter((s) => s.id);
    }
    if (typeof body.activeSessionId === 'string') {
      state.activeSessionId = body.activeSessionId;
    }
    if (typeof body.yanRunning === 'boolean') {
      state.yanRunning = body.yanRunning;
    }
    if (state.pinnedSessionId && state.sessions.length > 0) {
      const stillExists = state.sessions.some((s) => s.id === state.pinnedSessionId);
      if (!stillExists) state.pinnedSessionId = '';
    }
    broadcastStatus();
    sendJson(res, 200, { ok: true });
    return;
  }

  // --- MCP Progress Events (Non-blocking telemetry) ---
  if (req.method === 'POST' && pathname === '/mcp-event') {
    const body = await readJsonBody(req);
    const type = String(body.type || '').toLowerCase();
    if (type === 'busy') {
      setBusy(body.text || '执行中…', 'mcp');
      broadcastStatus();
    } else if (type === 'done') {
      setBusy('', '');
      broadcast('done', { text: String(body.text || '完成').slice(0, 32), ts: Date.now() });
      broadcastStatus();
    } else if (type === 'tab') {
      await refreshCdpStatus(false);
      broadcastStatus();
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  // --- Control Actions ---
  if (req.method === 'POST' && pathname === '/action') {
    const body = await readJsonBody(req);
    const type = String(body.type || '').toLowerCase();
    try {
      if (type === 'launch') {
        await ensureChromeRunning();
        await refreshCdpStatus(false);
      } else if (type === 'abort') {
        setBusy('', '');
        broadcast('abort', { source: body.source || 'capsule', ts: Date.now() });
        await abortAllActivePages().catch(() => 0);
      } else if (type === 'toggle-block') {
        state.blockMedia =
          body.value !== undefined ? Boolean(body.value) : !state.blockMedia;
      } else if (type === 'set-pin') {
        state.pinnedSessionId = body.sessionId ? String(body.sessionId) : '';
      } else if (type === 'set-theme') {
        state.theme = body.theme === 'light' ? 'light' : 'dark';
      } else if (type === 'set-settings') {
        if (body.theme === 'light' || body.theme === 'dark') state.theme = body.theme;
        if (body.lang === 'zh-CN' || body.lang === 'en-US') state.lang = body.lang;
        if (typeof body.autoSend === 'boolean') state.autoSend = body.autoSend;
      } else if (type === 'show-capsule') {
        broadcast('show-capsule', { focus: Boolean(body.focus), ts: Date.now() }, 'capsule');
      } else if (type === 'hide-capsule') {
        broadcast('hide-capsule', { ts: Date.now() }, 'capsule');
      } else if (type === 'reset-pos') {
        broadcast('reset-pos', { ts: Date.now() }, 'capsule');
      } else if (type === 'capsule-hotkey') {
        if (typeof body.hotkey === 'string' && body.hotkey.trim()) {
          state.hotkey = body.hotkey.trim();
        }
      }
      const snap = getStatusSnapshot();
      broadcast('status', snap);
      sendJson(res, 200, snap);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

// Lightweight background CDP poller (only when someone is listening)
const pollTimer = setInterval(() => {
  if (sseClients.size === 0) return;
  refreshCdpStatus(true).catch(() => {});
}, 4000);
pollTimer.unref?.();

server.on('error', async (err) => {
  if (err && err.code === 'EADDRINUSE') {
    try {
      const r = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      const data = await r.json().catch(() => null);
      if (data && data.service === 'fast-chrome-bridge') {
        process.stdout.write(`[fast-chrome-bridge] already running on 127.0.0.1:${BRIDGE_PORT} (pid ${data.pid})\n`);
        process.exit(0);
      }
    } catch {}
  }
  process.stderr.write(`[fast-chrome-bridge] failed on port ${BRIDGE_PORT}: ${err.message}\n`);
  process.exit(1);
});

server.listen(BRIDGE_PORT, '127.0.0.1', () => {
  process.stdout.write(`[fast-chrome-bridge] v${VERSION} listening on http://127.0.0.1:${BRIDGE_PORT}\n`);
  refreshCdpStatus(true).catch(() => {});
});
