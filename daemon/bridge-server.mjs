import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CDP_PORT,
  abortAllActivePages,
  ensureChromeRunning,
  focusChromeWindow,
  getActiveTabSnapshot,
  isCdpAlive,
} from '../mcp/cdp.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = dirname(__dirname);
const UI_DIR = join(ROOT_DIR, 'capsule', 'ui');
const LAUNCHER_VBS = join(__dirname, 'start-capsule.vbs');
const YAN_PROXY_HTML = join(__dirname, 'yan-proxy.html');
const VOICE_WORKER_PS1 = join(__dirname, 'voice-worker.ps1');
const SENSEVOICE_WORKER_PY = join(__dirname, 'sensevoice-worker.py');
const FC_HOME = join(homedir(), '.fast-chrome');
const SENSEVOICE_PYTHON = join(FC_HOME, 'asr-venv', 'Scripts', 'python.exe');
const SENSEVOICE_MODEL_DIR = join(FC_HOME, 'models', 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17');
const SILERO_VAD_PATH = join(FC_HOME, 'models', 'silero_vad.onnx');

function detectSenseVoice() {
  const modelInt8 = join(SENSEVOICE_MODEL_DIR, 'model.int8.onnx');
  const modelFp32 = join(SENSEVOICE_MODEL_DIR, 'model.onnx');
  const tokens = join(SENSEVOICE_MODEL_DIR, 'tokens.txt');
  const hasModel = existsSync(modelInt8) || existsSync(modelFp32);
  return (
    existsSync(SENSEVOICE_WORKER_PY) &&
    existsSync(SENSEVOICE_PYTHON) &&
    hasModel &&
    existsSync(tokens) &&
    existsSync(SILERO_VAD_PATH)
  );
}

export const BRIDGE_PORT = Number(process.env.FAST_CHROME_BRIDGE_PORT || 19222);
const VERSION = '3.0.5';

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
  preferFastChrome: true,
  defaultReasoning: 'low',
  voiceActive: false,
  voiceReady: false,
  voiceEngine: '',
};

let busyClearTimer = null;
let voiceProc = null;
let voiceStdoutBuf = '';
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
    preferFastChrome: state.preferFastChrome,
    defaultReasoning: state.defaultReasoning,
    voiceActive: state.voiceActive,
    voiceReady: state.voiceReady,
    voiceEngine: state.voiceEngine,
    voiceBackend: detectSenseVoice() ? 'sensevoice' : 'system-speech',
    launcherPath: existsSync(LAUNCHER_VBS) ? LAUNCHER_VBS : '',
  };
}

function stopVoiceWorker(notify = true) {
  const hadProc = Boolean(voiceProc);
  if (voiceProc) {
    const p = voiceProc;
    voiceProc = null;
    try {
      if (p.stdin && !p.stdin.destroyed) {
        p.stdin.write('stop\n');
        p.stdin.end();
      }
    } catch {}
    setTimeout(() => {
      try {
        if (!p.killed) p.kill();
      } catch {}
    }, 350).unref?.();
  }
  voiceStdoutBuf = '';
  state.voiceActive = false;
  state.voiceReady = false;
  state.voiceEngine = '';
  if (notify && hadProc) {
    broadcast('voice', { type: 'stopped', ts: Date.now() });
    broadcastStatus();
  }
}

function startVoiceWorker(lang = 'zh-CN') {
  stopVoiceWorker(false);
  const useSenseVoice = detectSenseVoice();
  if (!useSenseVoice && !existsSync(VOICE_WORKER_PS1)) {
    return { ok: false, error: '未找到可用的语音识别脚本' };
  }
  const safeLang = typeof lang === 'string' && lang.trim() ? lang.trim() : state.lang || 'zh-CN';
  state.voiceActive = true;
  state.voiceReady = false;
  state.voiceEngine = useSenseVoice ? 'SenseVoiceSmall' : '';
  voiceStdoutBuf = '';

  const proc = useSenseVoice
    ? spawn(
        SENSEVOICE_PYTHON,
        [SENSEVOICE_WORKER_PY, '--lang', safeLang],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        }
      )
    : spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          VOICE_WORKER_PS1,
          '-Lang',
          safeLang,
          '-MinConfidence',
          '0.25',
        ],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
  voiceProc = proc;

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    if (voiceProc !== proc) return;
    voiceStdoutBuf += chunk;
    let idx;
    while ((idx = voiceStdoutBuf.indexOf('\n')) !== -1) {
      const line = voiceStdoutBuf.slice(0, idx).trim();
      voiceStdoutBuf = voiceStdoutBuf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'ready') {
        state.voiceReady = true;
        state.voiceEngine = String(msg.engine || msg.lang || '');
        broadcast('voice', { type: 'ready', lang: msg.lang || safeLang, engine: state.voiceEngine, ts: Date.now() });
        broadcastStatus();
      } else if (msg.type === 'interim') {
        broadcast('voice', { type: 'interim', text: String(msg.text || ''), ts: Date.now() });
      } else if (msg.type === 'level') {
        broadcast('voice', { type: 'level', level: Math.max(0, Math.min(100, Number(msg.level || 0))), ts: Date.now() });
      } else if (msg.type === 'final') {
        broadcast('voice', {
          type: 'final',
          text: String(msg.text || ''),
          confidence: Number(msg.confidence || 0),
          ts: Date.now(),
        });
      } else if (msg.type === 'error') {
        broadcast('voice', { type: 'error', message: String(msg.message || '语音识别异常'), ts: Date.now() });
        stopVoiceWorker(false);
        broadcastStatus();
      }
    }
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    if (voiceProc !== proc) return;
    const text = String(chunk || '').trim();
    if (text) {
      process.stderr.write(`[fast-chrome-voice] ${text}\n`);
    }
  });

  proc.on('exit', () => {
    if (voiceProc === proc) {
      voiceProc = null;
      state.voiceActive = false;
      state.voiceReady = false;
      state.voiceEngine = '';
      broadcast('voice', { type: 'stopped', ts: Date.now() });
      broadcastStatus();
    }
  });

  broadcastStatus();
  return { ok: true, starting: true, lang: safeLang };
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
  if (req.method === 'GET' && pathname === '/yan-proxy.html') {
    serveStatic(res, YAN_PROXY_HTML, 'text/html; charset=utf-8');
    return;
  }

  // --- Offline System.Speech Voice Control ---
  if (req.method === 'POST' && pathname === '/voice/start') {
    const body = await readJsonBody(req);
    const result = startVoiceWorker(body.lang || state.lang || 'zh-CN');
    sendJson(res, result.ok ? 200 : 500, { ...result, ...getStatusSnapshot() });
    return;
  }
  if (req.method === 'POST' && pathname === '/voice/stop') {
    stopVoiceWorker(true);
    sendJson(res, 200, getStatusSnapshot());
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
  function applyFastChromeRoute(rawText, body = {}) {
    const text = String(rawText || '').trim();
    if (!text) return '';
    if (!state.preferFastChrome || body.raw === true) return text;
    if (text.startsWith('/')) return text;
    if (/fast[-\s]?chrome|内置浏览器|yan\s*浏览器/i.test(text)) return text;
    return `/fast-chrome ${text}（优先使用 fast-chrome 操作隔离 Chrome，不要用内置浏览器）`;
  }

  if (req.method === 'POST' && pathname === '/command') {
    const body = await readJsonBody(req);
    const text = String(body.text || '').trim();
    if (!text) {
      sendJson(res, 400, { ok: false, error: 'empty text' });
      return;
    }
    const routedText = applyFastChromeRoute(text, body);
    const targetSessionId =
      body.targetSessionId !== undefined && body.targetSessionId !== null && body.targetSessionId !== ''
        ? String(body.targetSessionId)
        : state.pinnedSessionId || '';
    const yanClients = countRole('yan');
    broadcast(
      'command',
      {
        text: routedText,
        rawText: text,
        source: body.source || 'capsule',
        targetSessionId,
        autoSend: body.autoSend !== undefined ? Boolean(body.autoSend) : state.autoSend,
        reasoningMode:
          body.reasoningMode !== undefined ? String(body.reasoningMode || '') : state.defaultReasoning,
        ts: Date.now(),
      },
      'yan'
    );
    sendJson(res, 200, { ok: true, yanClients, targetSessionId, routedText });
    return;
  }

  // --- Yan Agent Session & Run State Sync ---
  function normalizeSessionTitle(raw) {
    const cleaned = String(raw || '').split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
    if (!cleaned) return '未命名会话';
    const m = cleaned.match(/^(.+?)\s+\1$/);
    if (m && m[1]) return m[1].trim().slice(0, 42);
    const parts = cleaned.split(' ');
    if (parts.length >= 2 && parts.length % 2 === 0) {
      const half = parts.length / 2;
      const a = parts.slice(0, half).join(' ');
      const b = parts.slice(half).join(' ');
      if (a === b) return a.slice(0, 42);
    }
    return cleaned.slice(0, 42);
  }

  if (req.method === 'POST' && pathname === '/yan-sync') {
    const body = await readJsonBody(req);
    if (Array.isArray(body.sessions)) {
      state.sessions = body.sessions
        .slice(0, 30)
        .map((s) => ({
          id: String(s?.id || ''),
          title: normalizeSessionTitle(s?.title),
          project: String(s?.project || '').split(/\r?\n/)[0].replace(/\s+/g, ' ').trim().slice(0, 24),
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
        const wasAlive = await isCdpAlive();
        await ensureChromeRunning();
        await focusChromeWindow().catch(() => {});
        await refreshCdpStatus(false);
        const snap = getStatusSnapshot();
        snap.chromeWasAlive = wasAlive;
        broadcast('status', snap);
        sendJson(res, 200, snap);
        return;
      } else if (type === 'abort') {
        stopVoiceWorker(true);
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
        if (typeof body.preferFastChrome === 'boolean') state.preferFastChrome = body.preferFastChrome;
        if (typeof body.defaultReasoning === 'string') {
          const allowed = new Set(['', 'low', 'medium', 'high', 'xhigh', 'max']);
          const next = body.defaultReasoning.trim().toLowerCase();
          if (allowed.has(next)) state.defaultReasoning = next;
        }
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

process.on('exit', () => stopVoiceWorker(false));
process.on('SIGINT', () => {
  stopVoiceWorker(false);
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopVoiceWorker(false);
  process.exit(0);
});
