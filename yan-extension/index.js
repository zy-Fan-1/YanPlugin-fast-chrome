'use strict';

/* Fast Chrome v3.0.1 — Yan Agent UI Extension (CSP-Safe Hidden Iframe Proxy + Session Router)
 * - Uses a hidden same-origin iframe (http://127.0.0.1:19222/yan-proxy.html) + postMessage
 *   so Yan Agent's connect-src CSP never blocks fetch / EventSource to localhost bridge.
 * - NO in-window floating capsule DOM (the capsule is an independent always-on-top desktop app).
 */

(() => {
  const EXT_ID = 'fast-chrome-capsule';
  const LAUNCHER_CACHE_KEY = 'yan.fastChromeCapsule.launcherPath.v3';
  const BRIDGE_PORT = 19222;
  const BRIDGE = ['http', '://127.0.0.1:', BRIDGE_PORT].join('');
  const PROXY_CHANNEL = 'fc-yan-proxy';
  const YAN = (typeof window !== 'undefined' && window.yan) || {};

  const state = {
    bridgeOnline: false,
    capsuleOnline: false,
    cdpAlive: false,
    activeTab: null,
    blockMedia: false,
    busyText: '',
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
    voiceBackend: 'system-speech',
    launcherPath: '',
  };

  try {
    state.launcherPath = localStorage.getItem(LAUNCHER_CACHE_KEY) || '';
  } catch {}

  let proxyFrame = null;
  let proxyReady = false;
  let proxyReqSeq = 1;
  const pendingReqs = new Map();
  let handshakeTimer = null;
  let reloadTimer = null;
  let syncTimer = null;
  let toastTimer = null;
  let toastEl = null;
  let panelHost = null;
  let sessionObserver = null;
  let lastSyncedSig = '';
  const disposers = [];

  function showToast(msg, isErr = false) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'fc-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.className = 'fc-toast show' + (isErr ? ' is-err' : '');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.className = 'fc-toast';
    }, isErr ? 2500 : 1800);
  }

  function getLocalLauncherPath() {
    if (state.launcherPath) return state.launcherPath;
    try {
      const cfg = window.__yanFastChromeLocalConfig;
      if (cfg && typeof cfg.launcherPath === 'string' && cfg.launcherPath) {
        return cfg.launcherPath;
      }
    } catch {}
    return '';
  }

  // ── Hidden Iframe Proxy Transport (CSP-safe) ──
  function clearProxyTimers() {
    if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
    if (reloadTimer) { clearTimeout(reloadTimer); reloadTimer = null; }
  }

  function scheduleProxyReload(delay = 3000) {
    if (reloadTimer) return;
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      if (!proxyReady) mountProxyFrame();
    }, delay);
  }

  function mountProxyFrame() {
    if (proxyFrame) {
      try { proxyFrame.remove(); } catch {}
      proxyFrame = null;
    }
    proxyReady = false;
    const frame = document.createElement('iframe');
    frame.id = 'fcYanProxyFrame';
    frame.title = 'Fast Chrome Bridge Proxy';
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;left:-9999px;top:-9999px;';
    frame.src = `${BRIDGE}/yan-proxy.html?t=${Date.now()}`;
    document.body.appendChild(frame);
    proxyFrame = frame;

    if (handshakeTimer) clearTimeout(handshakeTimer);
    handshakeTimer = setTimeout(() => {
      handshakeTimer = null;
      if (!proxyReady) {
        state.bridgeOnline = false;
        state.capsuleOnline = false;
        syncPanelUI();
        scheduleProxyReload(3000);
      }
    }, 2600);
  }

  function proxyFetch(path, body = {}, method = 'POST', timeoutMs = 4000) {
    return new Promise((resolve) => {
      if (!proxyFrame || !proxyFrame.contentWindow) {
        resolve({ ok: false, offline: true });
        return;
      }
      const reqId = `fc_${proxyReqSeq++}`;
      const timer = setTimeout(() => {
        pendingReqs.delete(reqId);
        resolve({ ok: false, timeout: true });
      }, timeoutMs);
      pendingReqs.set(reqId, { resolve, timer });
      try {
        proxyFrame.contentWindow.postMessage(
          {
            channel: PROXY_CHANNEL,
            type: 'fetch',
            reqId,
            path,
            method,
            body,
          },
          BRIDGE
        );
      } catch {
        clearTimeout(timer);
        pendingReqs.delete(reqId);
        resolve({ ok: false, offline: true });
      }
    });
  }

  async function apiPost(path, body) {
    const res = await proxyFetch(path, body, 'POST');
    const data = res && res.data ? res.data : { ok: Boolean(res && res.ok) };
    if (data && data.ok && typeof data.bridgeOnline === 'boolean') {
      applyStatus(data);
    }
    return data;
  }

  function onProxyMessage(ev) {
    if (!ev || ev.origin !== BRIDGE) return;
    const msg = ev.data;
    if (!msg || msg.channel !== PROXY_CHANNEL) return;

    if (msg.type === 'loaded' || msg.type === 'ready') {
      if (msg.type === 'ready') {
        const wasReady = proxyReady;
        proxyReady = true;
        state.bridgeOnline = true;
        clearProxyTimers();
        if (!wasReady) {
          pushYanSync(true);
        }
        syncPanelUI();
      }
      return;
    }

    if (msg.type === 'disconnected') {
      proxyReady = false;
      state.bridgeOnline = false;
      state.capsuleOnline = false;
      syncPanelUI();
      scheduleProxyReload(3200);
      return;
    }

    if (msg.type === 'fetch-result' && msg.reqId) {
      const entry = pendingReqs.get(msg.reqId);
      if (entry) {
        pendingReqs.delete(msg.reqId);
        clearTimeout(entry.timer);
        entry.resolve({ ok: msg.ok, status: msg.status, data: msg.data });
      }
      return;
    }

    if (msg.type === 'sse') {
      if (msg.event === 'status') {
        proxyReady = true;
        clearProxyTimers();
        applyStatus(msg.data);
      } else if (msg.event === 'command') {
        routeCommand(msg.data);
      } else if (msg.event === 'abort') {
        if (state.yanRunning) triggerYanStopButton();
        showToast('已执行双保险急停', true);
      }
    }
  }

  function applyStatus(snap) {
    if (!snap || typeof snap !== 'object') return;
    state.bridgeOnline = true;
    state.capsuleOnline = Boolean(snap.capsuleOnline);
    state.cdpAlive = Boolean(snap.cdpAlive);
    state.activeTab = snap.activeTab || null;
    state.blockMedia = Boolean(snap.blockMedia);
    state.busyText = snap.busyText || '';
    if (typeof snap.pinnedSessionId === 'string') state.pinnedSessionId = snap.pinnedSessionId;
    if (typeof snap.hotkey === 'string' && snap.hotkey) state.hotkey = snap.hotkey;
    if (snap.theme === 'light' || snap.theme === 'dark') state.theme = snap.theme;
    if (snap.lang === 'zh-CN' || snap.lang === 'en-US') state.lang = snap.lang;
    if (typeof snap.autoSend === 'boolean') state.autoSend = snap.autoSend;
    if (typeof snap.preferFastChrome === 'boolean') state.preferFastChrome = snap.preferFastChrome;
    if (typeof snap.defaultReasoning === 'string') state.defaultReasoning = snap.defaultReasoning;
    if (typeof snap.voiceBackend === 'string' && snap.voiceBackend) state.voiceBackend = snap.voiceBackend;
    if (typeof snap.launcherPath === 'string' && snap.launcherPath) {
      state.launcherPath = snap.launcherPath;
      try { localStorage.setItem(LAUNCHER_CACHE_KEY, snap.launcherPath); } catch {}
    }
    syncPanelUI();
  }

  // ── Session Discovery & Sync ──
  function normalizeSessionTitle(raw) {
    const firstLine = String(raw || '').split(/\r?\n/)[0] || '';
    const cleaned = firstLine.replace(/\s+/g, ' ').trim();
    if (!cleaned) return '未命名会话';
    // Collapse exact duplicated half like "新对话 新对话" or "D1管理 D1管理"
    const m = cleaned.match(/^(.+?)\s+\1$/);
    if (m && m[1]) return m[1].trim().slice(0, 42);
    // Collapse repeated prefix token when DOM concatenates title + truncated tooltip
    const parts = cleaned.split(' ');
    if (parts.length >= 2 && parts.length % 2 === 0) {
      const half = parts.length / 2;
      const a = parts.slice(0, half).join(' ');
      const b = parts.slice(half).join(' ');
      if (a === b) return a.slice(0, 42);
    }
    return cleaned.slice(0, 42);
  }

  function basenameFromPath(p) {
    const clean = String(p || '').replace(/[\\/]+$/, '');
    if (!clean) return '';
    const parts = clean.split(/[\\/]/);
    return (parts[parts.length - 1] || '').trim().slice(0, 24);
  }

  function buildSessionProjectMapFromState() {
    const map = new Map();
    try {
      const st = typeof state !== 'undefined' && state && Array.isArray(state.sessions)
        ? state
        : (typeof window !== 'undefined' && window.state && Array.isArray(window.state.sessions) ? window.state : null);
      if (!st) return map;
      for (const s of st.sessions) {
        if (!s || !s.id) continue;
        const raw = s.workspaceName || s.projectName || basenameFromPath(s.workspace || s.workspacePath || '');
        if (raw) map.set(String(s.id), String(raw).slice(0, 24));
      }
    } catch {}
    return map;
  }

  function readSessionsFromDom() {
    const stateProjectMap = buildSessionProjectMapFromState();
    const domProjectMap = new Map();
    const groups = [...document.querySelectorAll('#sessionList .workspace-group')];
    for (const grp of groups) {
      const nameEl = grp.querySelector('.workspace-header .workspace-name');
      const headerEl = grp.querySelector('.workspace-header');
      const label = normalizeSessionTitle(
        nameEl?.textContent || basenameFromPath(headerEl?.getAttribute('title') || '')
      );
      if (!label || label === '未命名会话') continue;
      for (const el of grp.querySelectorAll('.session-item[data-id]')) {
        const sid = String(el.dataset?.id || '');
        if (sid) domProjectMap.set(sid, label.slice(0, 24));
      }
    }

    const items = [...document.querySelectorAll('#sessionList .session-item')];
    const seen = new Set();
    const sessions = [];
    let activeId = '';
    for (const el of items) {
      const id = String(el.dataset?.id || '');
      if (!id) continue;
      const active = el.classList.contains('active');
      if (active) activeId = id;
      if (seen.has(id)) continue;
      seen.add(id);

      const titleTextNode = el.querySelector('.session-title-text, .session-title, .session-item-title, .session-name');
      let rawTitle = titleTextNode ? titleTextNode.textContent : (el.getAttribute('aria-label') || el.getAttribute('title') || '');
      if (!rawTitle) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const val = String(node.nodeValue || '').trim();
          if (val) {
            rawTitle = val;
            break;
          }
        }
      }
      const title = normalizeSessionTitle(rawTitle || el.textContent);
      const project = domProjectMap.get(id) || stateProjectMap.get(id) || '';
      sessions.push({ id, title, project, active });
      if (sessions.length >= 25) break;
    }
    return { sessions, activeSessionId: activeId };
  }

  function pushYanSync(force = false) {
    const { sessions, activeSessionId } = readSessionsFromDom();
    state.sessions = sessions;
    state.activeSessionId = activeSessionId;
    const payload = {
      sessions,
      activeSessionId,
      yanRunning: state.yanRunning,
    };
    const sig = JSON.stringify(payload);
    if (!force && sig === lastSyncedSig) return;
    if (!proxyReady && !force) return;
    lastSyncedSig = sig;
    proxyFetch('/yan-sync', payload, 'POST', 3000).catch(() => {});
  }

  function scheduleSync(delay = 140) {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      pushYanSync(false);
    }, delay);
  }

  // ── Command Routing into Yan Composer ──
  function isElementVisible(el) {
    if (!el || el.disabled) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 120 && r.height > 20 && r.bottom > 0 && r.top < window.innerHeight;
  }

  function findComposerInput() {
    const preferredSelectors = [
      '#composerInput',
      '#messageInput',
      '#chatInput',
      'textarea[placeholder*="协作"]',
      'textarea[placeholder*="输入"]',
      'textarea[placeholder*="消息"]',
      'textarea[data-testid*="composer"]',
      '[contenteditable="true"][role="textbox"]',
    ];
    for (const sel of preferredSelectors) {
      const nodes = [...document.querySelectorAll(sel)].filter(isElementVisible);
      if (nodes.length > 0) return nodes[nodes.length - 1];
    }

    const wrap = document.getElementById('composerUsageWrap');
    let scope = wrap ? wrap.parentElement : null;
    for (let i = 0; i < 4 && scope; i++) {
      const found = [...scope.querySelectorAll('textarea:not([disabled]), [contenteditable="true"]')].filter(isElementVisible);
      if (found.length > 0) return found[found.length - 1];
      scope = scope.parentElement;
    }

    const candidates = [...document.querySelectorAll('textarea:not([disabled]), [contenteditable="true"]')].filter(isElementVisible);
    if (candidates.length === 0) return null;
    // Prefer the lowest (bottom-most) visible wide composer in the main viewport
    candidates.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.bottom - ra.bottom || rb.width - ra.width;
    });
    return candidates[0];
  }

  function waitForComposerInput(timeoutMs = 1500) {
    return new Promise((resolve) => {
      const start = Date.now();
      const tick = () => {
        const el = findComposerInput();
        if (el) return resolve(el);
        if (Date.now() - start >= timeoutMs) return resolve(null);
        setTimeout(tick, 70);
      };
      setTimeout(tick, 90);
    });
  }

  function writeTextToComposer(inputEl, text) {
    inputEl.focus();
    if (inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT') {
      const proto = inputEl.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(inputEl, text);
      else inputEl.value = text;
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      return String(inputEl.value || '').includes(text);
    }
    inputEl.textContent = text;
    try {
      inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    } catch {
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return String(inputEl.textContent || '').includes(text);
  }

  function triggerSend(inputEl) {
    const scope = inputEl.closest('form') || inputEl.parentElement?.parentElement?.parentElement || document;
    const sendBtn =
      scope.querySelector('button[type="submit"]:not([disabled])') ||
      scope.querySelector(
        'button[aria-label*="发送"]:not([disabled]), button[title*="发送"]:not([disabled]), button[aria-label*="Send"]:not([disabled]), button[title*="Send"]:not([disabled]), #sendBtn:not([disabled])'
      );
    if (sendBtn) {
      sendBtn.click();
      return true;
    }
    inputEl.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true })
    );
    return true;
  }

  async function injectAndSend(rawText, autoSend = true, targetEl = null) {
    const text = String(rawText || '').trim();
    if (!text) return false;
    const inputEl = targetEl || findComposerInput();
    if (!inputEl) {
      showToast('未找到对话输入框，请先打开一个会话', true);
      return false;
    }
    const ok = writeTextToComposer(inputEl, text);
    if (!ok) {
      showToast('未能写入对话输入框', true);
      return false;
    }
    if (autoSend) {
      await new Promise((r) => setTimeout(r, 80));
      triggerSend(inputEl);
    }
    return true;
  }

  async function applySessionReasoning(mode) {
    const target = String(mode || '').trim().toLowerCase();
    if (!target) return false;
    try {
      // Omit `session` so renderer's default parameter resolves global `state.currentSession`
      // (avoiding shadowing by this extension's local `state` variable).
      if (typeof selectReasoningSpeed === 'function') {
        await Promise.resolve(selectReasoningSpeed(target, { notify: false }));
        return true;
      }
    } catch {}
    return false;
  }

  async function routeCommand(payload) {
    const text = String(payload?.text || '').trim();
    if (!text) return;
    const targetId = payload?.targetSessionId ? String(payload.targetSessionId) : '';
    const autoSend = payload?.autoSend !== false;
    const reasoningMode =
      payload?.reasoningMode !== undefined ? String(payload.reasoningMode || '') : state.defaultReasoning;
    let switched = false;

    if (targetId && targetId !== state.activeSessionId) {
      const targetItem = document.querySelector(`#sessionList .session-item[data-id="${CSS.escape(targetId)}"]`);
      if (targetItem) {
        targetItem.click();
        switched = true;
        const inputEl = await waitForComposerInput(1600);
        await applySessionReasoning(reasoningMode);
        const sent = await injectAndSend(text, autoSend, inputEl);
        if (sent) {
          showToast(autoSend ? '已路由至目标会话并发送' : '已路由并填入目标会话');
        }
        return;
      }
    }
    const inputEl = findComposerInput() || (await waitForComposerInput(800));
    await applySessionReasoning(reasoningMode);
    const sent = await injectAndSend(text, autoSend, inputEl);
    if (sent) {
      showToast(
        autoSend
          ? (switched ? '已路由至目标会话并发送' : '已接收并发送桌面胶囊指令')
          : '已填入当前会话输入框'
      );
    }
  }

  function triggerYanStopButton() {
    const stopBtn = document.querySelector(
      'button[aria-label*="停止"]:not([disabled]), button[title*="停止"]:not([disabled]), button[aria-label*="Stop"]:not([disabled]), button[title*="Stop"]:not([disabled])'
    );
    if (stopBtn) {
      try { stopBtn.click(); } catch {}
    }
  }

  // ── Sidebar Settings Panel ──
  function syncPanelUI() {
    if (!panelHost) return;
    const capBadge = panelHost.querySelector('#fcCapBadge');
    const capTxt = panelHost.querySelector('#fcCapText');
    const capBtn = panelHost.querySelector('#fcCapBtn');
    const chrBadge = panelHost.querySelector('#fcChrBadge');
    const chrTxt = panelHost.querySelector('#fcChrText');
    const chrBtn = panelHost.querySelector('#fcLaunchBtn');
    const tabTitle = panelHost.querySelector('#fcTabTitle');
    const tabUrl = panelHost.querySelector('#fcTabUrl');
    const swBlock = panelHost.querySelector('#fcSwBlock');
    const swAuto = panelHost.querySelector('#fcSwAuto');
    const swPrefer = panelHost.querySelector('#fcSwPrefer');
    const reasonSel = panelHost.querySelector('#fcReasonSel');
    const themeSel = panelHost.querySelector('#fcThemeSel');
    const langSel = panelHost.querySelector('#fcLangSel');
    const hkHint = panelHost.querySelector('#fcHotkeyHint');
    const voiceHint = panelHost.querySelector('#fcVoiceHint');

    if (capBadge && capTxt && capBtn) {
      if (state.capsuleOnline) {
        capBadge.className = 'fc-badge is-ok';
        capTxt.textContent = '桌面灵动胶囊在线';
        capBtn.textContent = '唤起聚焦';
      } else if (state.bridgeOnline) {
        capBadge.className = 'fc-badge is-warn';
        capTxt.textContent = '桥接在线 · 胶囊未启动';
        capBtn.textContent = '启动胶囊';
      } else {
        capBadge.className = 'fc-badge';
        capTxt.textContent = '独立胶囊未运行';
        capBtn.textContent = '启动胶囊';
      }
    }

    if (chrBadge && chrTxt && chrBtn) {
      if (state.cdpAlive) {
        chrBadge.className = 'fc-badge is-ok';
        chrTxt.textContent = 'Chrome 已连接 (:9222)';
        chrBtn.textContent = '唤起 Chrome';
      } else if (state.bridgeOnline) {
        chrBadge.className = 'fc-badge is-warn';
        chrTxt.textContent = 'Chrome 未启动';
        chrBtn.textContent = '启动 Chrome';
      } else {
        chrBadge.className = 'fc-badge';
        chrTxt.textContent = '等待胶囊/桥接启动';
        chrBtn.textContent = '启动 Chrome';
      }
    }

    if (tabTitle && tabUrl) {
      if (state.activeTab) {
        tabTitle.textContent = `${state.activeTab.title || '当前标签页'} (${state.activeTab.count} 个标签)`;
        tabUrl.textContent = state.activeTab.url || '';
      } else {
        tabTitle.textContent = '暂无活动标签页';
        tabUrl.textContent = '可随时点击右侧「启动 Chrome」独立打开';
      }
    }

    if (swBlock) swBlock.setAttribute('aria-checked', state.blockMedia ? 'true' : 'false');
    if (swAuto) swAuto.setAttribute('aria-checked', state.autoSend ? 'true' : 'false');
    if (swPrefer) swPrefer.setAttribute('aria-checked', state.preferFastChrome ? 'true' : 'false');
    if (reasonSel) reasonSel.value = state.defaultReasoning;
    if (themeSel) themeSel.value = state.theme;
    if (langSel) langSel.value = state.lang;
    if (voiceHint) {
      voiceHint.textContent = state.voiceBackend === 'sensevoice'
        ? '本机离线 SenseVoiceSmall 引擎'
        : '本机离线 System.Speech 引擎';
    }
    if (hkHint) {
      hkHint.textContent = `全局快捷键：${state.hotkey} 唤起输入 · 拖动胶囊可跨屏置顶 · Esc×2 急停`;
    }
  }

  function render(host) {
    panelHost = host;
    host.innerHTML = `
      <div class="fc-panel">
        <div class="fc-card">
          <div class="fc-status-row">
            <span class="fc-badge" id="fcCapBadge"><i></i><span id="fcCapText">检测中…</span></span>
            <button class="fc-mini-btn" id="fcCapBtn" type="button">启动胶囊</button>
          </div>
          <div class="fc-sub-actions">
            <button class="fc-link-btn" id="fcResetPosBtn" type="button">复位到顶部居中</button>
            <button class="fc-link-btn" id="fcHideCapBtn" type="button">暂时隐藏</button>
            <button class="fc-link-btn" id="fcReconnectBtn" type="button">重连桥接</button>
          </div>
        </div>

        <div class="fc-card">
          <div class="fc-status-row">
            <span class="fc-badge" id="fcChrBadge"><i></i><span id="fcChrText">检测中…</span></span>
            <button class="fc-mini-btn" id="fcLaunchBtn" type="button">启动 Chrome</button>
          </div>
          <div class="fc-tab-meta">
            <div class="fc-tab-title" id="fcTabTitle">—</div>
            <div class="fc-tab-url" id="fcTabUrl">—</div>
          </div>
        </div>

        <div class="fc-card">
          <div class="fc-row">
            <div class="fc-row-label">
              <span>胶囊外观材质</span>
              <small>同步切换曜石暗 / 凝霜明</small>
            </div>
            <select class="fc-select" id="fcThemeSel">
              <option value="dark">曜石暗</option>
              <option value="light">凝霜明</option>
            </select>
          </div>
          <div class="fc-row">
            <div class="fc-row-label">
              <span>极速省流模式</span>
              <small>屏蔽图片/字体/媒体与追踪脚本</small>
            </div>
            <button class="fc-switch" id="fcSwBlock" type="button" role="switch" aria-checked="false"></button>
          </div>
          <div class="fc-row">
            <div class="fc-row-label">
              <span>语音识别语言</span>
              <small id="fcVoiceHint">本机离线语音引擎</small>
            </div>
            <select class="fc-select" id="fcLangSel">
              <option value="zh-CN">中文 (zh-CN)</option>
              <option value="en-US">English (en-US)</option>
            </select>
          </div>
          <div class="fc-row">
            <div class="fc-row-label">
              <span>指令默认走 Fast Chrome</span>
              <small>关闭则原样发送，不附带路由提示</small>
            </div>
            <button class="fc-switch" id="fcSwPrefer" type="button" role="switch" aria-checked="true"></button>
          </div>
          <div class="fc-row">
            <div class="fc-row-label">
              <span>默认推理深度</span>
              <small>胶囊发指令前自动切换目标会话</small>
            </div>
            <select class="fc-select" id="fcReasonSel">
              <option value="low">轻度 (low)</option>
              <option value="medium">中 (medium)</option>
              <option value="high">高 (high)</option>
              <option value="">跟随会话</option>
            </select>
          </div>
          <div class="fc-row">
            <div class="fc-row-label">
              <span>指令自动发送</span>
              <small>关闭则仅填入会话输入框</small>
            </div>
            <button class="fc-switch" id="fcSwAuto" type="button" role="switch" aria-checked="true"></button>
          </div>
        </div>

        <div class="fc-actions">
          <button class="fc-btn-danger" id="fcAbortBtn" type="button">一键急停（Yan + Chrome）</button>
        </div>

        <div class="fc-hint" id="fcHotkeyHint">全局快捷键：Alt+Space 唤起输入 · 拖动胶囊可跨屏置顶 · Esc×2 急停</div>
      </div>
    `;

    host.querySelector('#fcCapBtn').addEventListener('click', async () => {
      if (state.capsuleOnline) {
        await apiPost('/action', { type: 'show-capsule', focus: true });
        return;
      }
      const launcher = getLocalLauncherPath();
      if (launcher && typeof YAN.openFileDefault === 'function') {
        showToast('正在启动独立桌面灵动胶囊…');
        try {
          await Promise.resolve(YAN.openFileDefault(launcher));
          setTimeout(() => mountProxyFrame(), 1200);
        } catch {
          showToast('启动失败，请双击仓库中的 daemon/start-capsule.vbs', true);
        }
      } else {
        showToast('请先运行 Fast Chrome 桌面胶囊程序或执行 scripts/sync-to-yan.mjs', true);
      }
    });

    host.querySelector('#fcResetPosBtn').addEventListener('click', () => {
      apiPost('/action', { type: 'reset-pos' });
    });
    host.querySelector('#fcHideCapBtn').addEventListener('click', () => {
      apiPost('/action', { type: 'hide-capsule' });
    });
    host.querySelector('#fcReconnectBtn').addEventListener('click', () => {
      showToast('正在重连本地桥接…');
      mountProxyFrame();
    });
    host.querySelector('#fcLaunchBtn').addEventListener('click', async () => {
      showToast(state.cdpAlive ? '正在唤起 Chrome 窗口…' : '正在启动独立 Chrome…');
      const r = await apiPost('/action', { type: 'launch' });
      if (r && r.ok) showToast(r.chromeWasAlive ? '已唤起 Chrome 窗口' : 'Chrome 已启动');
      else showToast('请先启动桌面胶囊或桥接服务', true);
    });
    host.querySelector('#fcThemeSel').addEventListener('change', (e) => {
      apiPost('/action', { type: 'set-settings', theme: e.target.value });
    });
    host.querySelector('#fcSwBlock').addEventListener('click', () => {
      apiPost('/action', { type: 'toggle-block', value: !state.blockMedia });
    });
    host.querySelector('#fcLangSel').addEventListener('change', (e) => {
      apiPost('/action', { type: 'set-settings', lang: e.target.value });
    });
    host.querySelector('#fcSwPrefer').addEventListener('click', () => {
      apiPost('/action', { type: 'set-settings', preferFastChrome: !state.preferFastChrome });
    });
    host.querySelector('#fcReasonSel').addEventListener('change', (e) => {
      apiPost('/action', { type: 'set-settings', defaultReasoning: e.target.value });
    });
    host.querySelector('#fcSwAuto').addEventListener('click', () => {
      apiPost('/action', { type: 'set-settings', autoSend: !state.autoSend });
    });
    host.querySelector('#fcAbortBtn').addEventListener('click', () => {
      if (state.yanRunning) triggerYanStopButton();
      apiPost('/action', { type: 'abort', source: 'yan-panel' });
      showToast('已发送双保险急停指令', true);
    });

    syncPanelUI();
    return () => {
      if (panelHost === host) panelHost = null;
    };
  }

  // ── Lifecycle Hooks ──
  function startObservers() {
    window.addEventListener('message', onProxyMessage);
    disposers.push(() => window.removeEventListener('message', onProxyMessage));

    const listEl = document.getElementById('sessionList');
    if (listEl) {
      sessionObserver = new MutationObserver(() => scheduleSync(120));
      sessionObserver.observe(listEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class'],
      });
    }
    if (typeof YAN.onOpenCodeEventBatch === 'function') {
      const off = YAN.onOpenCodeEventBatch((detail) => {
        if (detail && Array.isArray(detail.events) && detail.events.length > 0) {
          if (!state.yanRunning) {
            state.yanRunning = true;
            scheduleSync(80);
          }
        }
      });
      if (typeof off === 'function') disposers.push(off);
    }
    if (typeof YAN.onOpenCodeCompleted === 'function') {
      const off = YAN.onOpenCodeCompleted(() => {
        state.yanRunning = false;
        scheduleSync(120);
      });
      if (typeof off === 'function') disposers.push(off);
    }
    const poll = setInterval(() => scheduleSync(0), 2500);
    disposers.push(() => clearInterval(poll));
  }

  function dispose() {
    clearProxyTimers();
    for (const [, entry] of pendingReqs) {
      clearTimeout(entry.timer);
      try { entry.resolve({ ok: false, disposed: true }); } catch {}
    }
    pendingReqs.clear();
    if (sessionObserver) {
      try { sessionObserver.disconnect(); } catch {}
      sessionObserver = null;
    }
    for (const off of disposers.splice(0)) {
      try { off(); } catch {}
    }
    if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    if (proxyFrame) { try { proxyFrame.remove(); } catch {} proxyFrame = null; }
    if (toastEl) { toastEl.remove(); toastEl = null; }
    panelHost = null;
  }

  const reg = (window.__yanFastChromeCapsule = window.__yanFastChromeCapsule || {});
  if (typeof reg.dispose === 'function') {
    try { reg.dispose(); } catch {}
  }
  reg.dispose = dispose;

  startObservers();
  mountProxyFrame();

  if (window.YanExt && typeof window.YanExt.register === 'function') {
    window.YanExt.register({
      id: EXT_ID,
      title: 'Fast Chrome',
      render,
    });
  }
})();
