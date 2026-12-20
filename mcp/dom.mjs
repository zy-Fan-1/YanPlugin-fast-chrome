import { ENABLE_HUD, KEY_MAP, sleep, waitDomQuiet, waitPageReady } from './cdp.mjs';
import { BRIDGE_PORT } from './bridge-client.mjs';

const INTERACTIVE_SEL_LIST = [
  'a[href]', 'button', 'input', 'textarea', 'select', 'summary',
  '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
  '[role="checkbox"]', '[role="radio"]', '[role="switch"]',
  '[role="combobox"]', '[role="textbox"]', '[role="searchbox"]',
  '[role="option"]', '[role="slider"]', '[draggable="true"]',
  '[contenteditable="true"]', '[onclick]',
].join(',');

// v3.0.0: Chrome page runtime is completely clean — NO floating capsule, NO voice UI, NO Alt+Space hijack.
// Only pure click-through Shadow DOM pulse rings, transient Set-of-Mark badges, Esc×2 brake toast, and takeover detection.
const LIVE_RUNTIME_INSTALLER = `(() => {
  if (window.__fc_live_installed) return true;
  window.__fc_live_installed = true;

  if (!window.__fc_map) {
    window.__fc_map = new Map();
    window.__fc_rev = new WeakMap();
    window.__fc_seq = 1;
  }

  const SEL = ${JSON.stringify(INTERACTIVE_SEL_LIST)};
  const BRIDGE = ['http', '://127.0.0.1:', ${BRIDGE_PORT}].join('');

  const state = (window.__fc_live = {
    snap: null,
    dirty: true,
    ts: 0,
    url: location.href,
    aborted: false,
    lastEscAt: 0,
    agentActing: false,
    userTouched: false,
    asyncMutations: 0,
    hudEnabled: ${Boolean(ENABLE_HUD)},
  });

  function isVisibleFast(el) {
    if (!el || el.disabled) return false;
    if (el.id === '__fc_hud_host') return false;
    if (typeof el.checkVisibility === 'function') {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    } else {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    return r;
  }

  function clean(s, lim = 70) {
    if (!s) return '';
    return String(s).replace(/\\s+/g, ' ').trim().slice(0, lim);
  }

  function getRole(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'btn';
    if (tag === 'textarea') return 'textarea';
    if (tag === 'select') return 'select';
    if (tag === 'input') return 'in:' + (el.type || 'text').toLowerCase();
    const r = el.getAttribute('role');
    if (r) return r;
    if (el.getAttribute('draggable') === 'true') return 'draggable';
    if (el.isContentEditable) return 'editable';
    return tag;
  }

  function getLabel(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const lbId = el.getAttribute('aria-labelledby');
    if (lbId) {
      const t = lbId.split(/\\s+/).map(id => document.getElementById(id)?.innerText || '').join(' ');
      if (t.trim()) return clean(t);
    }
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl?.innerText) return clean(lbl.innerText);
    }
    const ph = el.getAttribute('placeholder');
    if (ph) return clean(ph);
    const title = el.getAttribute('title');
    if (title) return clean(title);
    const txt = clean(el.innerText || el.textContent || '');
    if (txt) return txt;
    const alt = el.querySelector('img[alt]')?.getAttribute('alt');
    if (alt) return clean(alt);
    const name = el.getAttribute('name');
    return name ? clean(name) : '';
  }

  function collectElements(root, out, depth = 0) {
    const nodes = root.querySelectorAll(SEL);
    for (let i = 0; i < nodes.length; i++) out.push(nodes[i]);
    if (depth >= 2) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let cur;
    while ((cur = walker.nextNode())) {
      if (cur.id === '__fc_hud_host') continue;
      if (cur.shadowRoot) collectElements(cur.shadowRoot, out, depth + 1);
    }
  }

  window.__fcScanUi = function ({ max = 80, q = '', vp = true } = {}) {
    const map = window.__fc_map;
    const rev = window.__fc_rev;
    const filterQ = (q || '').toLowerCase();
    const maxItems = Math.max(1, Math.min(500, Number(max) || 80));
    const vpOnly = Boolean(vp);
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;

    const raw = [];
    collectElements(document, raw, 0);
    const seen = new Set();
    const items = [];
    let totalVisible = 0;

    for (let i = 0; i < raw.length; i++) {
      const el = raw[i];
      if (seen.has(el)) continue;
      seen.add(el);
      if (el.tagName === 'INPUT' && el.type === 'hidden') continue;
      const rect = isVisibleFast(el);
      if (!rect) continue;
      totalVisible++;

      if (vpOnly && !filterQ) {
        if (rect.bottom < -120 || rect.top > vh + 240 || rect.right < -50 || rect.left > vw + 50) {
          continue;
        }
      }

      let ref = rev.get(el);
      if (!ref) {
        ref = '@e' + (window.__fc_seq++);
        rev.set(el, ref);
      }
      map.set(ref, el);

      const role = getRole(el);
      const label = getLabel(el);
      const extras = [];

      if (el.tagName === 'INPUT') {
        const t = (el.type || 'text').toLowerCase();
        if (t === 'checkbox' || t === 'radio') {
          extras.push(el.checked ? 'chk=1' : 'chk=0');
        } else if (t === 'range') {
          extras.push('val=' + JSON.stringify(el.value));
          extras.push('range=' + (el.min || '0') + '..' + (el.max || '100'));
        } else if (t !== 'password' && el.value) {
          extras.push('val=' + JSON.stringify(clean(el.value, 40)));
        } else if (t === 'password' && el.value) {
          extras.push('val="***"');
        }
      } else if (el.tagName === 'TEXTAREA' && el.value) {
        extras.push('val=' + JSON.stringify(clean(el.value, 40)));
      } else if (el.tagName === 'SELECT') {
        const opt = el.options[el.selectedIndex];
        if (opt) extras.push('sel=' + JSON.stringify(clean(opt.text || opt.value, 30)));
      } else if (el.getAttribute('aria-checked') != null) {
        extras.push('chk=' + (el.getAttribute('aria-checked') === 'true' ? '1' : '0'));
      } else if (el.getAttribute('aria-expanded') != null) {
        extras.push('exp=' + (el.getAttribute('aria-expanded') === 'true' ? '1' : '0'));
      }

      if (el.tagName === 'A' && el.getAttribute('href')) {
        const href = el.getAttribute('href');
        if (href && !href.startsWith('javascript:') && href !== '#') {
          extras.push('href=' + clean(href, 45));
        }
      }

      const line = ref + ' [' + role + '] ' + JSON.stringify(label) + (extras.length ? ' ' + extras.join(' ') : '');
      if (filterQ && !line.toLowerCase().includes(filterQ)) continue;

      items.push({ id: ref, line });
      if (items.length >= maxItems) break;
    }

    const res = {
      url: location.href,
      title: document.title || '',
      vp_only: vpOnly && !filterQ,
      total_visible: totalVisible,
      items,
    };

    if (vpOnly && !filterQ && maxItems === 80) {
      state.snap = res;
      state.dirty = false;
      state.ts = Date.now();
      state.url = location.href;
    }
    return res;
  };

  // --- Background passive pre-baker ---
  let prebakeTimer = null;
  function schedulePrebake() {
    state.dirty = true;
    if (prebakeTimer) clearTimeout(prebakeTimer);
    prebakeTimer = setTimeout(() => {
      try { window.__fcScanUi({ max: 80, q: '', vp: true }); } catch {}
    }, 90);
  }

  const bgObs = new MutationObserver((muts) => {
    let real = false;
    for (let i = 0; i < muts.length; i++) {
      if (muts[i].target?.id === '__fc_hud_host') continue;
      real = true;
      break;
    }
    if (!real) return;
    if (!state.agentActing) state.asyncMutations++;
    schedulePrebake();
  });
  const rootEl = document.documentElement || document.body;
  if (rootEl) {
    bgObs.observe(rootEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'disabled', 'aria-expanded', 'aria-checked', 'value'] });
  }
  window.addEventListener('scroll', () => { state.dirty = true; }, { passive: true });
  schedulePrebake();

  // --- Ultra-minimal click-through visual overlay (pulse rings + SoM + transient toast only) ---
  let hideToastTimer = null;

  function ensureHud() {
    let host = document.getElementById('__fc_hud_host');
    if (host && host.__fcShadow) return host.__fcShadow;
    host = document.createElement('div');
    host.id = '__fc_hud_host';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const sh = host.attachShadow({ mode: 'open' });
    sh.innerHTML = \`
      <style>
        :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
        .toast {
          position:fixed; left:50%; bottom:24px; transform:translate(-50%, 6px);
          background:rgba(15,23,42,0.88); color:#f8fafc;
          backdrop-filter:blur(14px); -webkit-backdrop-filter:blur(14px);
          font:500 12px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;
          padding:6px 14px; border-radius:999px;
          border:1px solid rgba(255,255,255,0.14);
          box-shadow:0 10px 26px rgba(2,6,23,0.32);
          opacity:0; pointer-events:none; transition:opacity 140ms ease, transform 160ms ease;
          max-width:360px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
        }
        .toast.show { opacity:1; transform:translate(-50%, 0); }
        .toast.abort { background:rgba(159,18,57,0.92); border-color:rgba(251,113,133,0.5); color:#fff; }
        .ring {
          position:fixed; border:2px solid #38bdf8; border-radius:6px; background:rgba(56,189,248,0.14);
          box-shadow:0 0 0 3px rgba(56,189,248,0.2), 0 0 18px rgba(56,189,248,0.35);
          pointer-events:none; transition:opacity 200ms ease, transform 220ms cubic-bezier(.22,1,.36,1);
        }
        .marks { position:fixed; inset:0; pointer-events:none; }
        .mk {
          position:fixed; background:#0f172a; color:#38bdf8; border:1px solid #38bdf8;
          font:700 10px/1.1 ui-monospace,Consolas,monospace; padding:1px 3px; border-radius:3px;
          box-shadow:0 1px 3px rgba(0,0,0,0.45);
        }
      </style>
      <div class="toast" id="toast"></div>
      <div class="marks" id="marks"></div>
    \`;
    (document.documentElement || document.body).appendChild(host);
    host.__fcShadow = sh;
    return sh;
  }

  function notifyBridgeAbort() {
    try {
      fetch(BRIDGE + '/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'abort', source: 'chrome-esc2' }),
      }).catch(() => {});
    } catch {}
  }

  window.__fcHud = {
    status(text, isAbort = false) {
      if (!isAbort) return;
      try {
        const sh = ensureHud();
        const toast = sh.getElementById('toast');
        toast.textContent = text;
        toast.className = 'toast show abort';
        if (hideToastTimer) clearTimeout(hideToastTimer);
        hideToastTimer = setTimeout(() => { toast.className = 'toast'; }, 2400);
      } catch {}
    },
    pulse(el) {
      if (!state.hudEnabled || !el) return;
      try {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return;
        const sh = ensureHud();
        const ring = document.createElement('div');
        ring.className = 'ring';
        ring.style.cssText = 'left:' + Math.max(0, r.left - 3) + 'px;top:' + Math.max(0, r.top - 3) + 'px;width:' + (r.width + 6) + 'px;height:' + (r.height + 6) + 'px;opacity:1;transform:scale(1);';
        sh.appendChild(ring);
        requestAnimationFrame(() => {
          ring.style.opacity = '0';
          ring.style.transform = 'scale(1.06)';
        });
        setTimeout(() => { ring.remove(); }, 340);
      } catch {}
    },
    setEnabled(on) {
      state.hudEnabled = Boolean(on);
    },
    hideForShot() {
      try {
        const sh = document.getElementById('__fc_hud_host')?.__fcShadow;
        if (sh) sh.getElementById('toast').className = 'toast';
      } catch {}
    },
    restoreAfterShot() {},
    showMarks() {
      const sh = ensureHud();
      sh.getElementById('toast').className = 'toast';
      const box = sh.getElementById('marks');
      box.innerHTML = '';
      const scan = window.__fcScanUi({ max: 80, q: '', vp: true });
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      let count = 0;
      for (const it of scan.items) {
        const el = window.__fc_map.get(it.id);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
        const tag = document.createElement('div');
        tag.className = 'mk';
        tag.textContent = it.id;
        tag.style.left = Math.max(0, Math.min(vw - 34, r.left)) + 'px';
        tag.style.top = Math.max(0, Math.min(vh - 14, r.top - 12 < 0 ? r.top : r.top - 12)) + 'px';
        box.appendChild(tag);
        count++;
      }
      return count;
    },
    clearMarks() {
      try {
        const host = document.getElementById('__fc_hud_host');
        if (host?.__fcShadow) host.__fcShadow.getElementById('marks').innerHTML = '';
      } catch {}
    },
  };

  // --- Double-Esc emergency brake & human takeover detection ---
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && e.isTrusted && !state.agentActing) {
      const now = Date.now();
      if (now - state.lastEscAt <= 550) {
        state.aborted = true;
        window.__fcHud.status('⛔ 已急停 (Esc×2)', true);
        notifyBridgeAbort();
      }
      state.lastEscAt = now;
    } else if (e.isTrusted && !state.agentActing) {
      state.userTouched = true;
    }
  }, true);

  window.addEventListener('pointerdown', (e) => {
    if (e.isTrusted && !state.agentActing) {
      state.userTouched = true;
    }
  }, true);

  return true;
})()`;

export async function ensureLiveHooks(session) {
  await session.eval(LIVE_RUNTIME_INSTALLER, { awaitPromise: false, timeoutMs: 3000 }).catch(() => {});
}

export function buildObserveTextScript({ chars = 6000, q = '' } = {}) {
  return `(() => {
    const limit = ${Math.max(200, Math.min(30000, Number(chars) || 6000))};
    const filterQ = ${JSON.stringify((q || '').toLowerCase())};
    const root = document.querySelector('main, article, [role="main"]') || document.body;
    if (!root) return { url: location.href, title: document.title || '', text: '' };

    const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'CANVAS', 'IFRAME', 'TEMPLATE']);
    const lines = [];

    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = node.nodeValue.replace(/\\s+/g, ' ').trim();
        if (t) lines.push(t);
        return;
      }
      if (node.nodeType !== 1) return;
      if (node.id === '__fc_hud_host') return;
      if (SKIP.has(node.tagName)) return;
      if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return;

      const tag = node.tagName;
      if (/^H[1-6]$/.test(tag)) {
        const txt = (node.innerText || '').replace(/\\s+/g, ' ').trim();
        if (txt) lines.push('\\n' + '#'.repeat(Number(tag[1])) + ' ' + txt + '\\n');
        return;
      }
      if (tag === 'LI') {
        const txt = (node.innerText || '').replace(/\\s+/g, ' ').trim();
        if (txt) lines.push('- ' + txt);
        return;
      }
      if (tag === 'P' || tag === 'TR' || tag === 'BLOCKQUOTE') {
        const txt = (node.innerText || '').replace(/\\s+/g, ' ').trim();
        if (txt) lines.push(txt);
        return;
      }
      for (const ch of node.childNodes) walk(ch);
    }

    walk(root);
    let out = lines.join('\\n').replace(/\\n{3,}/g, '\\n\\n').trim();

    if (filterQ) {
      const matched = out
        .split('\\n')
        .filter((l) => l.toLowerCase().includes(filterQ));
      out = matched.join('\\n');
    }

    const truncated = out.length > limit;
    if (truncated) out = out.slice(0, limit) + '\\n...[truncated]';

    return {
      url: location.href,
      title: document.title || '',
      truncated,
      text: out
    };
  })()`;
}

export async function captureSnapshot(manager, session, targetId, opts = {}) {
  const mode = opts.mode || 'ui';
  const wantDiff = Boolean(opts.diff);
  const max = opts.max || 80;
  const chars = opts.chars || 6000;
  const q = opts.q || '';
  const vp = opts.vp !== false;

  await ensureLiveHooks(session);

  const parts = [];

  if (mode === 'ui' || mode === 'both') {
    const snapRes = await session.eval(`(() => {
      const st = window.__fc_live;
      const useCache = ${Boolean(vp && !q && max === 80)} && st && st.snap && !st.dirty && st.url === location.href && (Date.now() - st.ts < 5000);
      const snap = useCache ? st.snap : window.__fcScanUi({ max: ${max}, q: ${JSON.stringify(q)}, vp: ${Boolean(vp)} });
      const userTouched = Boolean(st?.userTouched);
      const asyncMuts = Number(st?.asyncMutations || 0);
      if (st) { st.userTouched = false; st.asyncMutations = 0; }
      return { snap, cached: useCache, userTouched, asyncMuts };
    })()`);

    const { snap, cached, userTouched, asyncMuts } = snapRes;
    const prev = manager.getBaseline(targetId);
    const curMap = new Map(snap.items.map((it) => [it.id, it.line]));

    if (userTouched) {
      parts.push('[NOTICE] 用户刚手动操作过页面，已同步最新状态');
    } else if (asyncMuts > 0 && cached) {
      parts.push(`[LIVE] 后台捕获 ${asyncMuts} 次异步 DOM 更新（已命中预热缓存）`);
    }

    parts.push(`URL: ${snap.url}`);
    if (snap.title) parts.push(`TITLE: ${snap.title}`);

    if (wantDiff && prev && prev.url === snap.url && !q) {
      const added = [];
      const changed = [];
      const removed = [];

      for (const [id, line] of curMap) {
        if (!prev.items.has(id)) {
          added.push(`+ ${line}`);
        } else if (prev.items.get(id) !== line) {
          changed.push(`~ ${line}`);
        }
      }
      for (const [id] of prev.items) {
        if (!curMap.has(id)) {
          removed.push(`- ${id}`);
        }
      }

      if (added.length === 0 && changed.length === 0 && removed.length === 0) {
        parts.push(`DIFF: no UI change (${curMap.size}/${snap.total_visible})`);
      } else {
        parts.push(`DIFF (+${added.length} ~${changed.length} -${removed.length}, shown=${curMap.size}/${snap.total_visible}):`);
        parts.push(...added, ...changed, ...removed.slice(0, 30));
        if (removed.length > 30) parts.push(`... and ${removed.length - 30} more removed`);
      }
    } else {
      const scope = snap.vp_only ? 'vp ' : '';
      const tag = cached ? ' cached' : '';
      parts.push(`UI (${scope}${snap.items.length}/${snap.total_visible}${tag}):`);
      for (const it of snap.items) parts.push(it.line);
    }

    if (!q) {
      manager.setBaseline(targetId, { url: snap.url, items: curMap });
    }
  }

  if (mode === 'text' || mode === 'both') {
    const txt = await session.eval(buildObserveTextScript({ chars, q }));
    if (mode === 'text') {
      parts.push(`URL: ${txt.url}`);
      if (txt.title) parts.push(`TITLE: ${txt.title}`);
    }
    parts.push('TEXT:');
    parts.push(txt.text || '(empty)');
  }

  return parts.join('\n');
}

const RESOLVE_HELPER = `
function __fcResolve(ref, silent = false) {
  if (!ref) {
    if (silent) return null;
    throw new Error('missing id');
  }
  const s = String(ref).trim();
  const key = /^@?e\\d+$/.test(s) ? (s.startsWith('@') ? s : '@' + s) : null;
  if (key) {
    const el = window.__fc_map?.get(key);
    if (!el || !el.isConnected) {
      if (silent) return null;
      throw new Error('stale or unknown ref ' + key);
    }
    return el;
  }

  if (s.startsWith('t:') || s.startsWith('text:')) {
    const needle = s.slice(s.indexOf(':') + 1).trim().toLowerCase();
    if (!needle) {
      if (silent) return null;
      throw new Error('empty semantic locator');
    }
    const candidates = document.querySelectorAll(${JSON.stringify(INTERACTIVE_SEL_LIST)});
    let exact = null;
    let partial = null;
    const vh = window.innerHeight || 800;
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (el.disabled || el.id === '__fc_hud_host') continue;
      if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      let label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '';
      if (!label && el.id) {
        label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]')?.innerText || '';
      }
      if (!label) label = el.innerText || el.textContent || el.value || '';
      const norm = String(label).replace(/\\s+/g, ' ').trim().toLowerCase();
      if (!norm) continue;
      const inVp = r.bottom >= 0 && r.top <= vh;
      if (norm === needle) {
        if (!exact || inVp) { exact = el; if (inVp) break; }
      } else if (norm.includes(needle)) {
        if (!partial || inVp) partial = el;
      }
    }
    const found = exact || partial;
    if (!found && !silent) throw new Error('semantic target not found: ' + s);
    return found;
  }

  const el = document.querySelector(s);
  if (!el && !silent) throw new Error('selector not found: ' + s);
  return el;
}

function __fcResolveRetry(ref, retryMs = 600) {
  const direct = __fcResolve(ref, true);
  if (direct) return Promise.resolve(direct);
  if (retryMs <= 0) return Promise.reject(new Error('target not found: ' + ref));
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (el) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { obs.disconnect(); } catch {}
      if (el) resolve(el);
      else reject(new Error('target not found after ' + retryMs + 'ms: ' + ref));
    };
    const obs = new MutationObserver(() => {
      const el = __fcResolve(ref, true);
      if (el) finish(el);
    });
    const root = document.documentElement || document.body;
    if (root) obs.observe(root, { childList: true, subtree: true, attributes: true });
    const timer = setTimeout(() => finish(null), retryMs);
  });
}
`;

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (/^(https?|about|chrome|file|data):/i.test(s)) return s;
  return `https://${s}`;
}

async function checkUserAborted(session) {
  return await session
    .eval(`(() => {
      if (window.__fc_live?.aborted) {
        window.__fc_live.aborted = false;
        return true;
      }
      return false;
    })()`, { awaitPromise: false, timeoutMs: 1000 })
    .catch(() => false);
}

const ACTION_LABELS = {
  nav: '打开页面',
  wait_for: '等待元素',
  click: '点击',
  drag: '拖拽',
  fill: '填写',
  select: '选择',
  check: '勾选',
  press: '按键',
  scroll: '滚动页面',
  loop: '循环操作',
  wait: '等待',
};

function parsePoint(raw) {
  if (Array.isArray(raw) && raw.length >= 2) {
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  } else if (raw && typeof raw === 'object' && raw.x != null && raw.y != null) {
    const x = Number(raw.x);
    const y = Number(raw.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  }
  return null;
}

async function performCdpClick(session, ref, retryMs = 600) {
  const box = await session.eval(`(async () => {
    ${RESOLVE_HELPER}
    const el = ${retryMs > 0 ? `await __fcResolveRetry(${JSON.stringify(ref)}, ${retryMs})` : `__fcResolve(${JSON.stringify(ref)}, true)`};
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    window.__fcHud?.pulse(el);
    if (window.__fc_live) window.__fc_live.agentActing = true;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const inView = r.width > 0 && r.height > 0 && x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight;
    return { x, y, inView };
  })()`);

  if (!box) return false;

  try {
    if (box.inView) {
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
      await session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: box.x,
        y: box.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: box.x,
        y: box.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
    } else {
      await session.eval(`(() => {
        ${RESOLVE_HELPER}
        const el = __fcResolve(${JSON.stringify(ref)}, true);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const downOpts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0, buttons: 1 };
        const upOpts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0, buttons: 0 };
        if (typeof PointerEvent === 'function') el.dispatchEvent(new PointerEvent('pointerdown', downOpts));
        el.dispatchEvent(new MouseEvent('mousedown', downOpts));
        if (typeof PointerEvent === 'function') el.dispatchEvent(new PointerEvent('pointerup', upOpts));
        el.dispatchEvent(new MouseEvent('mouseup', upOpts));
        el.dispatchEvent(new MouseEvent('click', upOpts));
        return true;
      })()`);
    }
    return true;
  } finally {
    await session.eval('if (window.__fc_live) window.__fc_live.agentActing = false;', { awaitPromise: false }).catch(() => {});
  }
}

export async function executeBatch(session, ops, { stopOnNav = true, onStep } = {}) {
  await ensureLiveHooks(session);
  const results = [];
  let stoppedOnNav = false;
  let initialUrl = await session.eval('location.href').catch(() => '');

  for (let i = 0; i < ops.length; i++) {
    if (await checkUserAborted(session)) {
      results.push(`USER_ABORTED (Esc×2) before #${i + 1}, skipped ${ops.length - i} ops`);
      break;
    }

    const op = ops[i];
    const action = String(op.a || '').toLowerCase();
    const isOpt = Boolean(op.opt);
    const retryMs = isOpt ? 0 : op.retry_ms != null ? Math.min(3000, Number(op.retry_ms)) : 600;
    const t0 = Date.now();

    if (typeof onStep === 'function') {
      const targetTxt = String(op.id || op.v || '').replace(/^t:/, '').slice(0, 22);
      const label = `${ACTION_LABELS[action] || action}${targetTxt ? ` ${targetTxt}` : ''}`;
      try { onStep(label); } catch {}
    }

    try {
      if (action === 'nav') {
        const raw = String(op.v || op.u || '').trim();
        if (!raw) throw new Error('nav op requires v (URL)');
        const url = normalizeUrl(raw);
        const navRes = await session.send('Page.navigate', { url });
        if (navRes.errorText) throw new Error(`导航失败: ${navRes.errorText}`);
        const settleMs = op.ms != null ? Math.min(3000, Number(op.ms)) : 200;
        await waitPageReady(session, settleMs, 10000);
        await ensureLiveHooks(session);
        initialUrl = await session.eval('location.href').catch(() => url);
        results.push(`#${i + 1} nav ${url.slice(0, 60)} ok (${Date.now() - t0}ms)`);
      } else if (action === 'wait_for') {
        const timeoutMs = Math.max(100, Math.min(10000, Number(op.ms) || 3000));
        const targetId = op.id ? String(op.id) : '';
        const textNeedle = op.v != null ? String(op.v) : '';
        if (!targetId && !textNeedle) throw new Error('wait_for requires id or v (text)');

        const matched = await session.eval(`new Promise((resolve, reject) => {
          ${RESOLVE_HELPER}
          const check = () => {
            if (${JSON.stringify(targetId)}) {
              const el = __fcResolve(${JSON.stringify(targetId)}, true);
              if (el) return true;
            }
            if (${JSON.stringify(textNeedle)}) {
              const txt = (document.body?.innerText || '').toLowerCase();
              if (txt.includes(${JSON.stringify(textNeedle.toLowerCase())})) return true;
            }
            return false;
          };
          if (check()) return resolve(true);
          let done = false;
          const finish = (ok) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { obs.disconnect(); } catch {}
            if (ok) resolve(true);
            else reject(new Error('wait_for timeout (${timeoutMs}ms)'));
          };
          const obs = new MutationObserver(() => { if (check()) finish(true); });
          const root = document.documentElement || document.body;
          if (root) obs.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
          const timer = setTimeout(() => finish(false), ${timeoutMs});
        })`, { awaitPromise: true, timeoutMs: timeoutMs + 1500 });
        results.push(`#${i + 1} wait_for ${targetId || textNeedle} ok=${matched} (${Date.now() - t0}ms)`);
      } else if (action === 'loop') {
        const times = Math.max(1, Math.min(20, Number(op.times) || 5));
        const stepMs = op.ms === 0 ? 0 : Math.max(0, Math.min(2000, op.ms == null ? 80 : Number(op.ms)));
        const untilStr = op.until ? String(op.until) : '';
        let ran = 0;
        let stopReason = 'max_times';

        for (let k = 0; k < times; k++) {
          if (await checkUserAborted(session)) {
            stopReason = 'user_aborted';
            break;
          }
          if (untilStr) {
            const hit = await session.eval(`(() => {
              ${RESOLVE_HELPER}
              const u = ${JSON.stringify(untilStr)};
              if (u.startsWith('t:') || u.startsWith('#') || u.startsWith('.')) {
                if (__fcResolve(u, true)) return true;
              }
              return (document.body?.innerText || '').toLowerCase().includes(u.toLowerCase());
            })()`).catch(() => false);
            if (hit) {
              stopReason = 'until_matched';
              break;
            }
          }

          if (op.id && op.v === undefined) {
            const clicked = await performCdpClick(session, op.id, 0).catch(() => false);
            if (!clicked) {
              stopReason = 'target_gone';
              break;
            }
          } else if (op.id && op.v !== undefined) {
            const delta = Number(op.v) || 400;
            const moved = await session.eval(`(() => {
              ${RESOLVE_HELPER}
              const el = __fcResolve(${JSON.stringify(op.id)}, true);
              if (!el) return null;
              let box = el;
              const canScroll = (n) => n && (n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1);
              if (!canScroll(box)) {
                let p = box.parentElement;
                while (p && p !== document.body && p !== document.documentElement) {
                  if (canScroll(p)) { box = p; break; }
                  p = p.parentElement;
                }
              }
              const prevTop = box.scrollTop;
              const prevLeft = box.scrollLeft;
              box.scrollBy({ top: ${delta}, behavior: 'instant' });
              return box.scrollTop !== prevTop || box.scrollLeft !== prevLeft;
            })()`).catch(() => null);
            if (moved === null) {
              stopReason = 'target_gone';
              break;
            }
            if (!moved) {
              stopReason = 'reached_end';
              break;
            }
          } else {
            const delta = Number(op.v) || 800;
            const moved = await session.eval(`(() => {
              const prevY = window.scrollY;
              window.scrollBy(0, ${delta});
              return window.scrollY !== prevY;
            })()`).catch(() => false);
            if (!moved) {
              stopReason = 'reached_end';
              break;
            }
          }
          ran++;
          if (stepMs > 0) {
            await waitDomQuiet(session, Math.min(50, stepMs), stepMs);
          }
        }
        results.push(`#${i + 1} loop x${ran} (${stopReason}, ${Date.now() - t0}ms)`);
      } else if (action === 'fill') {
        const clr = op.clr !== false;
        const val = op.v == null ? '' : String(op.v);
        await session.eval(`(async () => {
          ${RESOLVE_HELPER}
          const el = await __fcResolveRetry(${JSON.stringify(op.id)}, ${retryMs});
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          window.__fcHud?.pulse(el);
          if (window.__fc_live) window.__fc_live.agentActing = true;
          try {
            el.focus();
            if (el.isContentEditable) {
              el.innerText = ${clr} ? ${JSON.stringify(val)} : (el.innerText + ${JSON.stringify(val)});
              el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(val)} }));
              return true;
            }
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            const next = ${clr} ? ${JSON.stringify(val)} : ((el.value || '') + ${JSON.stringify(val)});
            if (setter) setter.call(el, next);
            else el.value = next;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          } finally {
            if (window.__fc_live) window.__fc_live.agentActing = false;
          }
        })()`);
        results.push(`#${i + 1} fill ${op.id} ok (${Date.now() - t0}ms)`);
      } else if (action === 'check') {
        const desired = op.v === undefined ? true : Boolean(op.v);
        await session.eval(`(async () => {
          ${RESOLVE_HELPER}
          const el = await __fcResolveRetry(${JSON.stringify(op.id)}, ${retryMs});
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          window.__fcHud?.pulse(el);
          if (window.__fc_live) window.__fc_live.agentActing = true;
          try {
            if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
              if (el.checked !== ${desired}) el.click();
            } else {
              const cur = el.getAttribute('aria-checked') === 'true';
              if (cur !== ${desired}) el.click();
            }
            return true;
          } finally {
            if (window.__fc_live) window.__fc_live.agentActing = false;
          }
        })()`);
        results.push(`#${i + 1} check ${op.id}=${desired} ok (${Date.now() - t0}ms)`);
      } else if (action === 'select') {
        const val = op.v == null ? '' : String(op.v);
        const picked = await session.eval(`(async () => {
          ${RESOLVE_HELPER}
          const el = await __fcResolveRetry(${JSON.stringify(op.id)}, ${retryMs});
          if (el.tagName !== 'SELECT') throw new Error('target is not <select>');
          window.__fcHud?.pulse(el);
          const target = ${JSON.stringify(val)};
          let matched = null;
          for (const opt of el.options) {
            if (opt.value === target || opt.text.trim() === target) { matched = opt; break; }
          }
          if (!matched) {
            for (const opt of el.options) {
              if (opt.text.toLowerCase().includes(target.toLowerCase())) { matched = opt; break; }
            }
          }
          if (!matched) throw new Error('option not found: ' + target);
          el.value = matched.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return matched.text.trim() || matched.value;
        })()`);
        results.push(`#${i + 1} select ${op.id}="${picked}" ok (${Date.now() - t0}ms)`);
      } else if (action === 'click') {
        let navTriggered = false;
        const offNav = session.on('Page.frameStartedNavigating', () => {
          navTriggered = true;
        });
        try {
          const clicked = await performCdpClick(session, op.id, retryMs);
          if (!clicked) throw new Error(`target not found: ${op.id}`);

          const capMs = op.ms === 0 ? 0 : Math.min(1500, op.ms == null ? 250 : Number(op.ms));
          if (capMs > 0) {
            const settle = await waitDomQuiet(session, 50, capMs);
            if (settle.navigated) navTriggered = true;
          }
        } finally {
          offNav();
        }

        const curUrl = await session.eval('location.href').catch(() => '');
        if (navTriggered || (curUrl && initialUrl && curUrl !== initialUrl)) {
          await waitPageReady(session, 200, 6000);
          await ensureLiveHooks(session);
          initialUrl = await session.eval('location.href').catch(() => curUrl);
          results.push(`#${i + 1} click ${op.id} ok -> navigated (${Date.now() - t0}ms)`);
          if (stopOnNav && i < ops.length - 1) {
            stoppedOnNav = true;
            results.push(`STOPPED at #${i + 1} (stop_on_nav=true, skipped ${ops.length - 1 - i} ops)`);
            break;
          }
        } else {
          results.push(`#${i + 1} click ${op.id} ok (${Date.now() - t0}ms)`);
        }
      } else if (action === 'drag') {
        let startPt = parsePoint(op.from);
        if (!startPt) {
          if (!op.id) throw new Error('drag requires id (source selector) or from ([x, y])');
          startPt = await session.eval(`(async () => {
            ${RESOLVE_HELPER}
            const el = await __fcResolveRetry(${JSON.stringify(op.id)}, ${retryMs});
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            window.__fcHud?.pulse(el);
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          })()`);
        }

        let endPt = parsePoint(op.to);
        if (!endPt && typeof op.to === 'string' && op.to.trim()) {
          endPt = await session.eval(`(async () => {
            ${RESOLVE_HELPER}
            const el = await __fcResolveRetry(${JSON.stringify(op.to)}, ${retryMs});
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          })()`);
        }
        if (!endPt) {
          let dx = op.dx != null ? Number(op.dx) : NaN;
          let dy = op.dy != null ? Number(op.dy) : NaN;
          if (!Number.isFinite(dx) && !Number.isFinite(dy)) {
            if (Array.isArray(op.v) && op.v.length >= 2) {
              dx = Number(op.v[0]);
              dy = Number(op.v[1]);
            } else if (op.v && typeof op.v === 'object') {
              dx = Number(op.v.dx ?? op.v.x ?? 0);
              dy = Number(op.v.dy ?? op.v.y ?? 0);
            }
          }
          if (Number.isFinite(dx) || Number.isFinite(dy)) {
            endPt = {
              x: startPt.x + (Number.isFinite(dx) ? dx : 0),
              y: startPt.y + (Number.isFinite(dy) ? dy : 0),
            };
          }
        }
        if (!endPt) throw new Error('drag requires to (selector/[x,y]) or dx/dy offset');

        const steps = Math.max(2, Math.min(40, Number(op.steps) || 10));
        const durationMs = op.ms === 0 ? 0 : Math.max(0, Math.min(2000, op.ms == null ? 120 : Number(op.ms)));
        const stepDelay = Math.round(durationMs / steps);

        await session.eval('if (window.__fc_live) window.__fc_live.agentActing = true;', { awaitPromise: false }).catch(() => {});
        try {
          await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: startPt.x, y: startPt.y });
          await session.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: startPt.x,
            y: startPt.y,
            button: 'left',
            buttons: 1,
            clickCount: 1,
          });
          for (let s = 1; s <= steps; s++) {
            const ratio = s / steps;
            const xi = startPt.x + (endPt.x - startPt.x) * ratio;
            const yi = startPt.y + (endPt.y - startPt.y) * ratio;
            await session.send('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: xi,
              y: yi,
              button: 'left',
              buttons: 1,
            });
            if (stepDelay > 0) await sleep(stepDelay);
          }
          if (durationMs > 0) await sleep(16);
          await session.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: endPt.x,
            y: endPt.y,
            button: 'left',
            buttons: 0,
            clickCount: 1,
          });
        } finally {
          await session.eval('if (window.__fc_live) window.__fc_live.agentActing = false;', { awaitPromise: false }).catch(() => {});
        }
        await waitDomQuiet(session, 40, 180);
        results.push(`#${i + 1} drag ${op.id || `(${Math.round(startPt.x)},${Math.round(startPt.y)})`} -> (${Math.round(endPt.x)},${Math.round(endPt.y)}) ok (${Date.now() - t0}ms)`);
      } else if (action === 'press') {
        const keyName = String(op.v || 'Enter');
        if (op.id) {
          await session.eval(`(async () => { ${RESOLVE_HELPER} (await __fcResolveRetry(${JSON.stringify(op.id)}, ${retryMs})).focus(); })()`);
        }
        const def = KEY_MAP[keyName] || {
          key: keyName,
          code: keyName.length === 1 ? `Key${keyName.toUpperCase()}` : keyName,
          text: keyName.length === 1 ? keyName : undefined,
        };

        let navTriggered = false;
        const offNav = session.on('Page.frameStartedNavigating', () => {
          navTriggered = true;
        });
        try {
          await session.eval('if (window.__fc_live) window.__fc_live.agentActing = true;', { awaitPromise: false }).catch(() => {});
          await session.send('Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: def.key,
            code: def.code,
            windowsVirtualKeyCode: def.windowsVirtualKeyCode || 0,
            text: def.text,
          });
          await session.send('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: def.key,
            code: def.code,
            windowsVirtualKeyCode: def.windowsVirtualKeyCode || 0,
          });
          await session.eval('if (window.__fc_live) window.__fc_live.agentActing = false;', { awaitPromise: false }).catch(() => {});
          if (def.key === 'Enter') {
            const settle = await waitDomQuiet(session, 50, 600);
            if (settle.navigated) navTriggered = true;
          }
        } finally {
          offNav();
        }

        const curUrl = await session.eval('location.href').catch(() => '');
        if (navTriggered || (curUrl && initialUrl && curUrl !== initialUrl)) {
          await waitPageReady(session, 200, 6000);
          await ensureLiveHooks(session);
          initialUrl = await session.eval('location.href').catch(() => curUrl);
          results.push(`#${i + 1} press ${keyName} ok -> navigated (${Date.now() - t0}ms)`);
          if (stopOnNav && i < ops.length - 1) {
            stoppedOnNav = true;
            results.push(`STOPPED at #${i + 1} (stop_on_nav=true, skipped ${ops.length - 1 - i} ops)`);
            break;
          }
        } else {
          results.push(`#${i + 1} press ${keyName} ok (${Date.now() - t0}ms)`);
        }
      } else if (action === 'scroll') {
        const v = op.v ?? (op.dx != null ? 0 : 600);
        const dx = Number(op.dx) || 0;
        if (op.id) {
          const info = await session.eval(`(async () => {
            ${RESOLVE_HELPER}
            const el = await __fcResolveRetry(${JSON.stringify(op.id)}, ${retryMs});
            const toSel = ${JSON.stringify(typeof op.to === 'string' ? op.to : '')};
            if (toSel) {
              const target = await __fcResolveRetry(toSel, ${retryMs});
              target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
              const c = el;
              return { top: Math.round(c.scrollTop || 0), max: Math.max(0, Math.round((c.scrollHeight || 0) - (c.clientHeight || 0))), mode: 'into_view' };
            }
            const canScroll = (n) => n && (n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1);
            let box = canScroll(el) ? el : null;
            if (!box) {
              let p = el.parentElement;
              while (p && p !== document.body && p !== document.documentElement) {
                if (canScroll(p)) { box = p; break; }
                p = p.parentElement;
              }
            }
            const v = ${JSON.stringify(v)};
            const dx = ${dx};
            if (!box || v === 'into_view') {
              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
              const y = Math.round(window.scrollY || 0);
              const max = Math.max(0, Math.round((document.documentElement.scrollHeight || document.body.scrollHeight || 0) - window.innerHeight));
              return { top: y, max, mode: 'into_view' };
            }
            if (v === 'top') box.scrollTo({ top: 0, behavior: 'instant' });
            else if (v === 'bottom') box.scrollTo({ top: box.scrollHeight, behavior: 'instant' });
            else box.scrollBy({ left: dx, top: Number(v) || 0, behavior: 'instant' });
            return {
              top: Math.round(box.scrollTop || 0),
              max: Math.max(0, Math.round((box.scrollHeight || 0) - (box.clientHeight || 0))),
              mode: 'container',
            };
          })()`);
          results.push(`#${i + 1} scroll ${op.id} ${op.to || v} ok (top=${info.top}/${info.max}, ${Date.now() - t0}ms)`);
        } else if (typeof op.to === 'string' && op.to.trim()) {
          await session.eval(`(async () => {
            ${RESOLVE_HELPER}
            const target = await __fcResolveRetry(${JSON.stringify(op.to)}, ${retryMs});
            target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          })()`);
          results.push(`#${i + 1} scroll into_view ${op.to} ok (${Date.now() - t0}ms)`);
        } else {
          const y = await session.eval(`(() => {
            const v = ${JSON.stringify(v)};
            const dx = ${dx};
            if (v === 'top') window.scrollTo(0, 0);
            else if (v === 'bottom') window.scrollTo(0, document.body.scrollHeight);
            else window.scrollBy(dx, Number(v) || 0);
            return Math.round(window.scrollY || 0);
          })()`);
          results.push(`#${i + 1} scroll ${v} ok (y=${y}, ${Date.now() - t0}ms)`);
        }
      } else if (action === 'wait') {
        const ms = Math.max(0, Math.min(5000, Number(op.v) || 150));
        await sleep(ms);
        results.push(`#${i + 1} wait ${ms}ms ok`);
      } else {
        throw new Error(`unknown action "${action}"`);
      }
    } catch (err) {
      if (isOpt) {
        results.push(`#${i + 1} ${action} ${op.id || ''} skipped (opt)`);
        continue;
      }
      results.push(`#${i + 1} ${action} FAIL: ${err.message}`);
      break;
    }
  }

  return { results, stoppedOnNav };
}
