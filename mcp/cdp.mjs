import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const CDP_PORT = Number(process.env.CHROME_CDP_PORT || 9222);
export const CDP_HOST = process.env.CHROME_CDP_HOST || '127.0.0.1';
export const CDP_BASE = process.env.CHROME_CDP_URL || `http://${CDP_HOST}:${CDP_PORT}`;

function resolveDefaultProfileDir() {
  if (process.env.CHROME_PROFILE_DIR) return process.env.CHROME_PROFILE_DIR;
  try {
    const cfgPath = join(homedir(), '.fast-chrome', 'config.json');
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      if (cfg && typeof cfg.chromeProfileDir === 'string' && cfg.chromeProfileDir.trim()) {
        return cfg.chromeProfileDir.trim();
      }
    }
  } catch {}
  return join(homedir(), '.fast-chrome', 'chrome-profile');
}

export const PROFILE_DIR = resolveDefaultProfileDir();
export const AUTO_LAUNCH = process.env.AUTO_LAUNCH_CHROME !== '0';
export const CHROME_HEADLESS = process.env.CHROME_HEADLESS === '1';
export const DEFAULT_BLOCK_MEDIA = process.env.BLOCK_MEDIA === '1';
export const ENABLE_HUD = process.env.FAST_CHROME_HUD !== '0';

const BLOCKED_MEDIA_PATTERNS = [
  '*.png', '*.jpg', '*.jpeg', '*.gif', '*.webp', '*.avif', '*.ico',
  '*.woff', '*.woff2', '*.ttf', '*.otf', '*.eot',
  '*.mp4', '*.webm', '*.mp3', '*.wav', '*.m3u8',
  '*google-analytics.com*', '*googletagmanager.com*', '*doubleclick.net*',
  '*hm.baidu.com*', '*cnzz.com*', '*sentry.io*',
];

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA
    ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`
    : null,
].filter(Boolean);

export function findChromePath() {
  for (const p of CHROME_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return null;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    signal: AbortSignal.timeout(opts.timeoutMs || 5000),
  });
  if (!res.ok) {
    throw new Error(`CDP HTTP ${res.status} for ${url}`);
  }
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function isCdpAlive() {
  try {
    await fetchJson(`${CDP_BASE}/json/version`, { timeoutMs: 1200 });
    return true;
  } catch {
    return false;
  }
}

export async function getActiveTabSnapshot() {
  try {
    const list = await fetchJson(`${CDP_BASE}/json/list`, { timeoutMs: 1200 });
    if (!Array.isArray(list)) return null;
    const pages = list.filter(
      (t) =>
        t.type === 'page' &&
        t.webSocketDebuggerUrl &&
        !t.url?.startsWith('devtools://') &&
        !t.url?.startsWith('chrome-extension://')
    );
    if (pages.length === 0) return null;
    const cur = pages[0];
    return {
      id: cur.id.slice(0, 8),
      title: (cur.title || '').slice(0, 60),
      url: (cur.url || '').slice(0, 140),
      count: pages.length,
    };
  } catch {
    return null;
  }
}

/**
 * Direct CDP emergency abort across all open page tabs.
 * Works even when MCP is busy or invoked directly by the standalone capsule bridge.
 */
export async function abortAllActivePages() {
  let pages = [];
  try {
    const list = await fetchJson(`${CDP_BASE}/json/list`, { timeoutMs: 1200 });
    if (Array.isArray(list)) {
      pages = list.filter(
        (t) =>
          t.type === 'page' &&
          t.webSocketDebuggerUrl &&
          !t.url?.startsWith('devtools://') &&
          !t.url?.startsWith('chrome-extension://')
      );
    }
  } catch {
    return 0;
  }

  let aborted = 0;
  await Promise.all(
    pages.slice(0, 8).map(
      (page) =>
        new Promise((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            try { ws.close(); } catch {}
            resolve();
          };
          let ws;
          const timer = setTimeout(done, 1000);
          try {
            ws = new WebSocket(page.webSocketDebuggerUrl);
          } catch {
            clearTimeout(timer);
            return resolve();
          }
          ws.addEventListener('open', () => {
            try {
              ws.send(
                JSON.stringify({
                  id: 1,
                  method: 'Runtime.evaluate',
                  params: {
                    expression: `if (window.__fc_live) { window.__fc_live.aborted = true; window.__fcHud?.status('⛔ 已急停', true); }`,
                    awaitPromise: false,
                    returnByValue: true,
                  },
                })
              );
              aborted++;
            } catch {}
            setTimeout(() => {
              clearTimeout(timer);
              done();
            }, 120);
          });
          ws.addEventListener('error', () => {
            clearTimeout(timer);
            done();
          });
        })
    )
  );
  return aborted;
}

export async function ensureChromeRunning() {
  if (await isCdpAlive()) return;
  if (!AUTO_LAUNCH) {
    throw new Error(
      `Chrome CDP (${CDP_BASE}) 未启动。请先运行 start-chrome-debug.bat，或将 AUTO_LAUNCH_CHROME 设为 1。`
    );
  }
  const chromeExe = findChromePath();
  if (!chromeExe) {
    throw new Error(
      `未找到 Chrome 可执行文件，且 ${CDP_BASE} 不可达。请设置 CHROME_PATH 或手动运行 start-chrome-debug.bat。`
    );
  }

  mkdirSync(PROFILE_DIR, { recursive: true });

  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-crash-restore-bubble',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
  ];
  if (CHROME_HEADLESS) {
    args.push('--headless=new', '--no-sandbox');
  }
  const homeUrl = (process.env.CHROME_HOME_URL || '').trim();
  if (homeUrl) {
    args.push(homeUrl);
  } else if (CHROME_HEADLESS) {
    args.push('about:blank');
  }

  const child = spawn(chromeExe, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await isCdpAlive()) return;
    await sleep(200);
  }
  throw new Error(
    `已尝试启动 Chrome (${chromeExe})，但 10 秒内未能连接到 ${CDP_BASE}。请检查端口 ${CDP_PORT} 或运行 start-chrome-debug.bat。`
  );
}

/**
 * Focus the isolated debug Chrome window (never steals focus during MCP calls).
 * If the only open page is a blank `about:blank`, navigate it to the Chrome new tab page.
 */
export async function focusChromeWindow() {
  let pages = [];
  try {
    const list = await fetchJson(`${CDP_BASE}/json/list`, { timeoutMs: 1500 });
    if (Array.isArray(list)) {
      pages = list.filter(
        (t) =>
          t.type === 'page' &&
          t.webSocketDebuggerUrl &&
          !t.url?.startsWith('devtools://') &&
          !t.url?.startsWith('chrome-extension://')
      );
    }
  } catch {
    return { ok: false, focused: false, navigatedNewTab: false };
  }

  let navigatedNewTab = false;
  let target = pages[0] || null;
  if (pages.length === 1 && (!pages[0].url || pages[0].url === 'about:blank')) {
    try {
      const s = new CdpPageSession(pages[0].id, pages[0].webSocketDebuggerUrl);
      await s.connect();
      await s.send('Page.navigate', { url: 'chrome://newtab/' }, 4000);
      s.close();
      navigatedNewTab = true;
    } catch {}
  } else if (pages.length === 0) {
    try {
      target = await fetchJson(`${CDP_BASE}/json/new?chrome%3A%2F%2Fnewtab%2F`, { method: 'PUT' });
      navigatedNewTab = true;
    } catch {
      try {
        target = await fetchJson(`${CDP_BASE}/json/new?chrome%3A%2F%2Fnewtab%2F`, { method: 'GET' });
        navigatedNewTab = true;
      } catch {}
    }
  }

  if (target?.id) {
    await fetchJson(`${CDP_BASE}/json/activate/${target.id}`, { timeoutMs: 1200 }).catch(() => {});
  }

  let focused = false;
  if (process.platform === 'win32') {
    const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$portFlag = '--remote-debugging-port=${CDP_PORT}'
$procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*$portFlag*" }
$targetPid = 0
foreach ($p in $procs) {
  $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
  if ($gp -and $gp.MainWindowHandle -ne 0) { $targetPid = $gp.Id; break }
}
if ($targetPid -gt 0) {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class FcWin {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@
  $h = (Get-Process -Id $targetPid).MainWindowHandle
  if ([FcWin]::IsIconic($h)) { [FcWin]::ShowWindowAsync($h, 9) | Out-Null }
  [FcWin]::SetForegroundWindow($h) | Out-Null
  Write-Output 'FOCUSED'
}
`;
    focused = await new Promise((resolve) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      let out = '';
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve(false);
      }, 3000);
      child.stdout?.on('data', (d) => { out += String(d); });
      child.on('exit', () => {
        clearTimeout(timer);
        resolve(out.includes('FOCUSED'));
      });
      child.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
  }

  return { ok: true, focused, navigatedNewTab };
}

/**
 * Low-level CDP WebSocket session for a single page target.
 */
export class CdpPageSession {
  constructor(targetId, wsUrl) {
    this.targetId = targetId;
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    this.domainsEnabled = false;
    this.networkEnabled = false;
    this.mediaBlocked = false;
  }

  isOpen() {
    return !this.closed && this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  async connect() {
    if (this.isOpen()) return;
    this.closed = false;
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error(`CDP WebSocket connect timeout: ${this.wsUrl}`));
      }, 5000);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });

      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${ev?.message || 'connection failed'}`));
      });

      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
        } catch {
          return;
        }
        if (msg.id) {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) {
              entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
            } else {
              entry.resolve(msg.result);
            }
          }
        } else if (msg.method) {
          const set = this.listeners.get(msg.method);
          if (set) {
            for (const fn of [...set]) {
              try { fn(msg.params || {}); } catch {}
            }
          }
        }
      });

      ws.addEventListener('close', () => {
        this.closed = true;
        this.domainsEnabled = false;
        this.networkEnabled = false;
        this.mediaBlocked = false;
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('CDP session closed'));
        }
        this.pending.clear();
      });
    });

    if (!this.domainsEnabled) {
      await Promise.all([
        this.send('Page.enable'),
        this.send('Runtime.enable'),
      ]);
      this.domainsEnabled = true;
    }

    if (DEFAULT_BLOCK_MEDIA && !this.mediaBlocked) {
      await this.setBlockMedia(true);
    }
  }

  async setBlockMedia(enable) {
    const want = Boolean(enable);
    if (this.mediaBlocked === want) return;
    if (!this.networkEnabled) {
      await this.send('Network.enable');
      this.networkEnabled = true;
    }
    await this.send('Network.setBlockedURLs', {
      urls: want ? BLOCKED_MEDIA_PATTERNS : [],
    });
    this.mediaBlocked = want;
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP session not open for ${method}`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(event, fn) {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  once(event, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timeout waiting for ${event}`));
      }, timeoutMs);
      const off = this.on(event, (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  async eval(expression, { awaitPromise = true, returnByValue = true, timeoutMs = 15000 } = {}) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise,
        returnByValue,
        userGesture: true,
      },
      timeoutMs
    );
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'JS evaluation error';
      throw new Error(desc);
    }
    return res.result?.value;
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch {}
    this.ws = null;
  }
}

/**
 * High-level browser manager with zero-HTTP cached WS fast path & lock-free parallel tab access.
 */
export class ChromeManager {
  constructor() {
    this.sessions = new Map();
    this.baselines = new Map();
    this.targetCache = new Map();
    this.targetOrder = [];
    this.activeTargetId = null;
  }

  async listPages() {
    await ensureChromeRunning();
    const list = await fetchJson(`${CDP_BASE}/json/list`);
    const pages = list.filter(
      (t) =>
        t.type === 'page' &&
        t.webSocketDebuggerUrl &&
        !t.url?.startsWith('devtools://') &&
        !t.url?.startsWith('chrome-extension://')
    );
    this.targetCache.clear();
    this.targetOrder = [];
    for (const p of pages) {
      this.targetCache.set(p.id, p);
      this.targetOrder.push(p.id);
    }
    return pages;
  }

  _tryCachedTarget(tabHint) {
    if (!tabHint) {
      if (this.activeTargetId) {
        const s = this.sessions.get(this.activeTargetId);
        const t = this.targetCache.get(this.activeTargetId);
        if (s && s.isOpen() && t) return { session: s, target: t };
      }
      return null;
    }

    const hint = String(tabHint).trim();
    let id = null;
    if (/^\d+$/.test(hint)) {
      id = this.targetOrder[Number(hint) - 1] || null;
    } else {
      for (const tid of this.targetOrder) {
        if (tid === hint || tid.startsWith(hint)) {
          id = tid;
          break;
        }
      }
    }
    if (id) {
      const s = this.sessions.get(id);
      const t = this.targetCache.get(id);
      if (s && s.isOpen() && t) return { session: s, target: t };
    }
    return null;
  }

  async resolveTarget(tabHint) {
    const pages = await this.listPages();
    if (pages.length === 0) {
      return await this.createTab('about:blank');
    }

    if (tabHint) {
      const hint = String(tabHint).trim();
      if (/^\d+$/.test(hint)) {
        const idx = Number(hint) - 1;
        if (pages[idx]) return pages[idx];
      }
      const exact = pages.find((p) => p.id === hint || p.id.startsWith(hint));
      if (exact) return exact;
      throw new Error(`未找到标签页 "${hint}"。请先调用 tabs 查看当前标签列表。`);
    }

    if (this.activeTargetId) {
      const cur = pages.find((p) => p.id === this.activeTargetId);
      if (cur) return cur;
    }

    this.activeTargetId = pages[0].id;
    return pages[0];
  }

  async getSession(tabHint) {
    const cached = this._tryCachedTarget(tabHint);
    if (cached) return cached;

    const target = await this.resolveTarget(tabHint);
    if (!tabHint && !this.activeTargetId) {
      this.activeTargetId = target.id;
    }
    let session = this.sessions.get(target.id);
    if (!session || session.closed) {
      session = new CdpPageSession(target.id, target.webSocketDebuggerUrl);
      this.sessions.set(target.id, session);
    }
    await session.connect();
    return { session, target };
  }

  async createTab(url = 'about:blank', { makeActive = true } = {}) {
    await ensureChromeRunning();
    const encoded = encodeURIComponent(url || 'about:blank');
    let target;
    try {
      target = await fetchJson(`${CDP_BASE}/json/new?${encoded}`, { method: 'PUT' });
    } catch {
      target = await fetchJson(`${CDP_BASE}/json/new?${encoded}`, { method: 'GET' });
    }
    if (makeActive) this.activeTargetId = target.id;
    this.targetCache.set(target.id, target);
    if (!this.targetOrder.includes(target.id)) this.targetOrder.push(target.id);
    return target;
  }

  async createManyTabs(urls = []) {
    await ensureChromeRunning();
    const cleanUrls = urls.slice(0, 10);
    const created = await Promise.all(
      cleanUrls.map((u) => this.createTab(u, { makeActive: false }))
    );
    await this.listPages();
    return created;
  }

  async activateTab(tabHint) {
    const target = await this.resolveTarget(tabHint);
    await fetchJson(`${CDP_BASE}/json/activate/${target.id}`).catch(() => {});
    this.activeTargetId = target.id;
    return target;
  }

  async closeTab(tabHint) {
    const target = await this.resolveTarget(tabHint);
    const s = this.sessions.get(target.id);
    if (s) {
      s.close();
      this.sessions.delete(target.id);
    }
    this.baselines.delete(target.id);
    this.targetCache.delete(target.id);
    this.targetOrder = this.targetOrder.filter((id) => id !== target.id);
    await fetchJson(`${CDP_BASE}/json/close/${target.id}`).catch(() => {});
    if (this.activeTargetId === target.id) {
      this.activeTargetId = null;
    }
    return target;
  }

  getBaseline(targetId) {
    return this.baselines.get(targetId) || null;
  }

  setBaseline(targetId, baseline) {
    this.baselines.set(targetId, baseline);
  }
}

export async function waitDomQuiet(session, quietMs = 50, maxMs = 600) {
  if (maxMs <= 0) return { navigated: false };
  const q = Math.max(16, quietMs);
  const cap = Math.max(q, maxMs);
  const expr = `new Promise((resolve) => {
    let done = false;
    let qTimer = null;
    const finish = (reason) => {
      if (done) return;
      done = true;
      if (qTimer) clearTimeout(qTimer);
      clearTimeout(mTimer);
      try { obs.disconnect(); } catch {}
      resolve(reason);
    };
    const arm = (ms) => {
      if (qTimer) clearTimeout(qTimer);
      qTimer = setTimeout(() => finish('quiet'), ms);
    };
    const obs = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.target?.id === '__fc_hud_host') continue;
        arm(${q});
        break;
      }
    });
    const root = document.documentElement || document.body;
    if (root) {
      obs.observe(root, { childList: true, subtree: true, attributes: true, characterData: false });
    }
    const mTimer = setTimeout(() => finish('cap'), ${cap});
    requestAnimationFrame(() => arm(${q}));
  })`;

  try {
    await session.eval(expr, { awaitPromise: true, returnByValue: true, timeoutMs: cap + 1500 });
    return { navigated: false };
  } catch (err) {
    const msg = String(err?.message || '');
    if (
      msg.includes('Execution context was destroyed') ||
      msg.includes('Inspected target navigated') ||
      msg.includes('Cannot find context')
    ) {
      return { navigated: true };
    }
    return { navigated: false };
  }
}

export async function waitPageReady(session, settleMs = 200, loadTimeoutMs = 8000) {
  const readyPromise = session.once('Page.domContentEventFired', loadTimeoutMs).catch(() => {});
  const pollPromise = (async () => {
    const start = Date.now();
    while (Date.now() - start < loadTimeoutMs) {
      try {
        const state = await session.eval('document.readyState', {
          awaitPromise: false,
          timeoutMs: 1200,
        });
        if (state === 'interactive' || state === 'complete') return;
      } catch {
        // Context transitioning during navigation; retry briefly
      }
      await sleep(50);
    }
  })();

  await Promise.race([readyPromise, pollPromise]);
  if (settleMs > 0) {
    await waitDomQuiet(session, Math.min(60, settleMs), settleMs);
  }
}

export const KEY_MAP = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Esc: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
};
