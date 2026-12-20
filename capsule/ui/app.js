'use strict';

(() => {
  const VOICE_STOP_RE = /^(停|停止|急停|停下|别动|暂停|取消|stop|abort|cancel)$/i;

  const stage = document.getElementById('stage');
  const pill = document.getElementById('pill');
  const statusLabel = document.getElementById('statusLabel');
  const cmdInput = document.getElementById('cmdInput');
  const actionBtn = document.getElementById('actionBtn');
  const stopBtn = document.getElementById('stopBtn');
  const sessionDock = document.getElementById('sessionDock');
  const sessionBar = document.getElementById('sessionBar');
  const sessionToggleBtn = document.getElementById('sessionToggleBtn');
  const sessionDropdown = document.getElementById('sessionDropdown');
  const sessionName = document.getElementById('sessionName');
  const sessionProject = document.getElementById('sessionProject');
  const pinBtn = document.getElementById('pinBtn');
  const ctxMenu = document.getElementById('ctxMenu');
  const ctxThemeLabel = document.getElementById('ctxThemeLabel');
  const microToast = document.getElementById('microToast');

  const state = {
    mode: 'idle', // 'idle' | 'live' | 'command'
    menuOpen: false,
    dropdownOpen: false,
    dropUp: false,
    topTight: false,
    edgeDocked: false,
    listening: false,
    voiceStarting: false,
    voiceInterim: '',
    doneFlash: '',
    toastText: '',
    toastErr: false,

    bridgeOnline: false,
    cdpAlive: false,
    yanOnline: false,
    yanRunning: false,
    busyText: '',
    sessions: [],
    activeSessionId: '',
    pinnedSessionId: '',
    hotkey: 'Alt+Space',
    theme: localStorage.getItem('fc.capsule.theme') || 'dark',
    lang: 'zh-CN',
    autoSend: true,
  };

  let es = null;
  let reconnectTimer = null;
  let doneTimer = null;
  let toastTimer = null;
  let edgeDimTimer = null;
  let blurCloseTimer = null;
  let lastActiveState = false;
  let lastSessionsSig = '';
  let lastHitSig = '';
  let hitSyncTimer = null;
  let hitSyncTimerLate = null;

  // ── Native IPC Bridge ──
  function ipcSend(payload) {
    try {
      if (window.ipc && typeof window.ipc.postMessage === 'function') {
        window.ipc.postMessage(JSON.stringify(payload));
      }
    } catch {}
  }

  function applyTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    try { localStorage.setItem('fc.capsule.theme', state.theme); } catch {}
    if (ctxThemeLabel) {
      ctxThemeLabel.textContent = state.theme === 'dark' ? '凝霜明' : '曜石暗';
    }
  }
  applyTheme(state.theme);

  async function apiPost(path, body) {
    try {
      const r = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      const data = await r.json().catch(() => ({ ok: r.ok }));
      if (data && data.ok && typeof data.bridgeOnline === 'boolean') {
        applyStatus(data);
      }
      return data;
    } catch {
      return { ok: false, offline: true };
    }
  }

  // ── Toast & Done Flash ──
  function showToast(msg, isErr = false, ms = 1800) {
    state.toastText = String(msg || '');
    state.toastErr = Boolean(isErr);
    if (toastTimer) clearTimeout(toastTimer);
    render();
    toastTimer = setTimeout(() => {
      state.toastText = '';
      state.toastErr = false;
      render();
    }, ms);
  }

  function triggerDoneFlash(text = '完成') {
    state.doneFlash = text;
    if (doneTimer) clearTimeout(doneTimer);
    render();
    doneTimer = setTimeout(() => {
      state.doneFlash = '';
      render();
    }, 1250);
  }

  // ── Edge Auto-Dim ──
  function resetEdgeDim() {
    stage.classList.remove('is-edge-dim');
    if (edgeDimTimer) clearTimeout(edgeDimTimer);
    if (state.edgeDocked && state.mode === 'idle' && !state.menuOpen && !state.toastText) {
      edgeDimTimer = setTimeout(() => {
        if (state.edgeDocked && state.mode === 'idle' && !state.menuOpen && !state.listening) {
          stage.classList.add('is-edge-dim');
        }
      }, 4000);
    }
  }

  stage.addEventListener('pointerenter', () => {
    stage.classList.remove('is-edge-dim');
    if (edgeDimTimer) clearTimeout(edgeDimTimer);
  });
  stage.addEventListener('pointerleave', () => resetEdgeDim());

  // ── Fixed-Canvas Hit-Region Reporting (Click-Through Outside Capsule) ──
  function updateDropDirection() {
    const availTop = window.screen?.availTop || 0;
    const pillCenterY = (window.screenY || 0) + (window.innerHeight || 520) / 2;
    state.topTight = (pillCenterY - availTop) < 88;
    if (!state.dropdownOpen) {
      state.dropUp = false;
      return;
    }
    const needBelow = 248; // session bar + dropdown + breathing margin
    const availBottom = availTop + (window.screen?.availHeight || window.screen?.height || 900);
    const spaceBelow = availBottom - pillCenterY;
    state.dropUp = spaceBelow > 0 && spaceBelow < needBelow;
  }

  function pushHitRects() {
    const rects = [];
    const addEl = (el) => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width > 1 && r.height > 1) {
        rects.push({
          x: Math.round(r.left),
          y: Math.round(r.top),
          w: Math.round(r.width),
          h: Math.round(r.height),
        });
      }
    };

    const effMode = computeEffectiveMode();
    if (effMode === 'command') {
      rects.push({ x: 16, y: (window.innerHeight || 520) / 2 - 24, w: 352, h: 48 });
      if (shouldShowSessionBar()) {
        addEl(sessionBar);
        if (state.dropdownOpen) addEl(sessionDropdown);
      }
    } else {
      addEl(pill);
    }
    if (state.menuOpen) addEl(ctxMenu);

    const sig = JSON.stringify(rects);
    if (sig !== lastHitSig) {
      lastHitSig = sig;
      ipcSend({ type: 'hit_rects', rects });
    }
  }

  function scheduleHitRects() {
    pushHitRects();
    if (hitSyncTimer) clearTimeout(hitSyncTimer);
    if (hitSyncTimerLate) clearTimeout(hitSyncTimerLate);
    hitSyncTimer = setTimeout(() => {
      hitSyncTimer = null;
      pushHitRects();
    }, 180);
    hitSyncTimerLate = setTimeout(() => {
      hitSyncTimerLate = null;
      pushHitRects();
    }, 350);
  }

  function syncFocus(effMode) {
    const wantActive = effMode === 'command' || state.menuOpen;
    if (wantActive !== lastActiveState) {
      lastActiveState = wantActive;
      ipcSend({ type: wantActive ? 'activate' : 'deactivate' });
    }
  }

  function applyVisualDom(effMode, orbState, hasText, showSessions) {
    stage.dataset.mode = effMode;
    stage.dataset.orb = orbState;
    stage.classList.toggle('is-running', isBusy() || state.listening);
    stage.classList.toggle('show-sessions', showSessions);
    stage.classList.toggle('dropdown-open', showSessions && state.dropdownOpen);
    stage.classList.toggle('drop-up', showSessions && state.dropdownOpen && state.dropUp);
    stage.classList.toggle('top-tight', Boolean(state.topTight));
    stage.classList.toggle('menu-open', state.menuOpen);

    statusLabel.textContent = computeLabel();

    actionBtn.setAttribute('aria-pressed', state.listening ? 'true' : 'false');
    actionBtn.classList.toggle('is-send', hasText && !state.listening);
    actionBtn.title = state.listening
      ? '关闭语音'
      : hasText
        ? '发送指令 (Enter)'
        : `语音指令 (${state.hotkey})`;

    cmdInput.placeholder = state.voiceStarting
      ? '正在准备麦克风…'
      : state.listening
        ? (state.voiceInterim || '正在聆听… 说「停止」可急停')
        : `输入指令… (${state.hotkey})`;

    const target = getTargetSession();
    sessionName.textContent = target ? target.title : '当前会话';
    if (sessionProject) {
      if (target && target.project) {
        sessionProject.textContent = target.project;
        sessionProject.hidden = false;
      } else {
        sessionProject.textContent = '';
        sessionProject.hidden = true;
      }
    }
    if (sessionToggleBtn) {
      sessionToggleBtn.setAttribute('aria-expanded', showSessions && state.dropdownOpen ? 'true' : 'false');
    }
    pinBtn.setAttribute('aria-pressed', state.pinnedSessionId ? 'true' : 'false');
    pinBtn.title = state.pinnedSessionId ? '已钉选此会话，点击取消锁定' : '钉选锁定此会话';
    if (sessionDock) sessionDock.setAttribute('aria-hidden', showSessions ? 'false' : 'true');
    if (sessionDropdown) {
      sessionDropdown.setAttribute('aria-hidden', showSessions && state.dropdownOpen ? 'false' : 'true');
      if (showSessions && state.dropdownOpen) renderSessionDropdown();
    }
    ctxMenu.setAttribute('aria-hidden', state.menuOpen ? 'false' : 'true');

    microToast.textContent = state.toastText;
    microToast.classList.toggle('show', Boolean(state.toastText));
    microToast.classList.toggle('is-err', state.toastErr);
  }

  // ── Derived Helpers ──
  function isBusy() {
    return Boolean(state.busyText || state.yanRunning);
  }

  function shouldShowSessionBar() {
    return state.sessions.length > 0 || Boolean(state.pinnedSessionId);
  }

  function renderSessionDropdown() {
    if (!sessionDropdown) return;
    const sig = JSON.stringify({
      s: state.sessions,
      a: state.activeSessionId,
      p: state.pinnedSessionId,
    });
    if (sig === lastSessionsSig) return;
    lastSessionsSig = sig;

    const frag = document.createDocumentFragment();
    const makeCheckSvg = () => {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('class', 'session-option-check');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2.6');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      const poly = document.createElementNS(ns, 'polyline');
      poly.setAttribute('points', '20 6 9 17 4 12');
      svg.appendChild(poly);
      return svg;
    };

    const autoBtn = document.createElement('button');
    autoBtn.type = 'button';
    autoBtn.role = 'option';
    autoBtn.dataset.sessionId = '';
    const isAuto = !state.pinnedSessionId;
    autoBtn.className = 'session-option' + (isAuto ? ' is-selected' : '');
    autoBtn.setAttribute('aria-selected', isAuto ? 'true' : 'false');
    const autoDot = document.createElement('span');
    autoDot.className = 'session-option-dot';
    const autoTitle = document.createElement('span');
    autoTitle.className = 'session-option-title';
    autoTitle.textContent = '自动跟随当前会话';
    const autoMeta = document.createElement('span');
    autoMeta.className = 'session-option-meta';
    autoMeta.textContent = '自动';
    autoBtn.append(autoDot, autoTitle, autoMeta, makeCheckSvg());
    frag.appendChild(autoBtn);

    if (state.sessions.length > 0) {
      const div = document.createElement('div');
      div.className = 'session-divider';
      frag.appendChild(div);
    }

    for (const s of state.sessions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'option';
      btn.dataset.sessionId = s.id;
      const isPinned = state.pinnedSessionId === s.id;
      const isCurrent = s.active || s.id === state.activeSessionId;
      btn.className = 'session-option' + (isPinned ? ' is-selected' : '');
      btn.setAttribute('aria-selected', isPinned ? 'true' : 'false');
      btn.title = s.project ? `${s.title} · ${s.project}` : s.title;

      const dot = document.createElement('span');
      dot.className = 'session-option-dot' + (isCurrent ? ' is-active' : '');
      const title = document.createElement('span');
      title.className = 'session-option-title';
      title.textContent = s.title;
      btn.append(dot, title);

      if (s.project) {
        const proj = document.createElement('span');
        proj.className = 'session-option-project';
        proj.textContent = s.project;
        btn.appendChild(proj);
      } else if (isCurrent) {
        const meta = document.createElement('span');
        meta.className = 'session-option-meta';
        meta.textContent = '当前';
        btn.appendChild(meta);
      }
      btn.appendChild(makeCheckSvg());
      frag.appendChild(btn);
    }

    sessionDropdown.replaceChildren(frag);
  }

  function getTargetSession() {
    if (state.pinnedSessionId) {
      return state.sessions.find((s) => s.id === state.pinnedSessionId) || null;
    }
    return state.sessions.find((s) => s.id === state.activeSessionId)
      || state.sessions.find((s) => s.active)
      || state.sessions[0]
      || null;
  }

  function computeEffectiveMode() {
    if (state.mode === 'command' || state.listening || state.voiceStarting) return 'command';
    if (isBusy() || state.doneFlash) return 'live';
    return 'idle';
  }

  function computeOrbState() {
    if (state.listening || state.voiceStarting) return 'listening';
    if (isBusy()) return 'busy';
    if (state.doneFlash) return 'done';
    if (!state.bridgeOnline) return 'offline';
    if (state.cdpAlive || state.yanOnline) return 'ready';
    return 'offline';
  }

  function computeLabel() {
    if (state.doneFlash) return state.doneFlash;
    if (state.busyText) return state.busyText;
    if (state.yanRunning) return 'Yan 思考中…';
    if (!state.bridgeOnline) return '重连中';
    if (state.cdpAlive) return '就绪';
    if (state.yanOnline) return '就绪';
    return '待连';
  }

  function render() {
    const effMode = computeEffectiveMode();
    const prevMode = stage.dataset.mode;
    const orbState = computeOrbState();
    const hasText = Boolean(cmdInput.value.trim());
    const showSessions = effMode === 'command' && shouldShowSessionBar();
    if (!showSessions && state.dropdownOpen) state.dropdownOpen = false;
    updateDropDirection();

    stage.classList.toggle('is-shrinking', prevMode === 'command' && effMode !== 'command');
    applyVisualDom(effMode, orbState, hasText, showSessions);
    syncFocus(effMode);
    scheduleHitRects();
    resetEdgeDim();
  }

  // ── Mode Transitions ──
  function enterCommand(focusInput = true) {
    if (blurCloseTimer) {
      clearTimeout(blurCloseTimer);
      blurCloseTimer = null;
    }
    state.menuOpen = false;
    state.mode = 'command';
    render();
    if (focusInput) {
      requestAnimationFrame(() => {
        try {
          cmdInput.focus();
          cmdInput.select();
        } catch {}
      });
    }
  }

  function exitCommand() {
    if (state.listening || state.voiceStarting) return;
    state.mode = 'idle';
    state.menuOpen = false;
    state.dropdownOpen = false;
    try { cmdInput.blur(); } catch {}
    render();
  }

  // ── Command Dispatch ──
  async function sendCommand(rawText, source = 'capsule-text') {
    const text = String(rawText || '').trim();
    if (!text) return;
    cmdInput.value = '';

    if (VOICE_STOP_RE.test(text)) {
      triggerAbort('已急停');
      return;
    }

    const res = await apiPost('/command', {
      text,
      source,
      targetSessionId: state.pinnedSessionId || '',
      autoSend: state.autoSend,
    });

    if (res && res.ok) {
      if (res.yanClients > 0) {
        triggerDoneFlash('已发送');
      } else {
        showToast('未检测到 Yan Agent 扩展在线', true, 2200);
      }
      if (!state.listening) {
        state.mode = 'idle';
      }
      render();
    } else {
      showToast('桥接未连接，请稍后重试', true, 2200);
    }
  }

  async function triggerAbort(toastMsg = '已急停') {
    stopVoice();
    await apiPost('/action', { type: 'abort', source: 'capsule' });
    showToast(toastMsg, true, 1600);
  }

  // ── Offline Bridge Speech Recognition (Windows System.Speech) ──
  function stopVoice(notifyBridge = true) {
    const wasActive = state.listening || state.voiceStarting;
    state.listening = false;
    state.voiceStarting = false;
    state.voiceInterim = '';
    if (notifyBridge && wasActive) {
      fetch('/voice/stop', { method: 'POST' }).catch(() => {});
    }
    actionBtn.style.removeProperty('--mic-lvl');
    render();
  }

  async function toggleVoice() {
    if (state.listening || state.voiceStarting) {
      stopVoice(true);
      if (!cmdInput.value.trim()) state.mode = 'idle';
      render();
      return;
    }
    if (!state.bridgeOnline) {
      enterCommand(true);
      showToast('桥接未连接，请稍后重试', true, 2000);
      return;
    }

    enterCommand(false);
    state.voiceStarting = true;
    state.listening = false;
    render();

    const res = await apiPost('/voice/start', { lang: state.lang || 'zh-CN' });
    if (!res || !res.ok) {
      state.voiceStarting = false;
      state.listening = false;
      showToast(res?.error || '语音引擎启动失败，请直接打字', true, 2400);
      render();
    }
  }

  // ── SSE Bridge Sync ──
  function applyStatus(snap) {
    if (!snap || typeof snap !== 'object') return;
    state.bridgeOnline = true;
    state.cdpAlive = Boolean(snap.cdpAlive);
    state.yanOnline = Boolean(snap.yanOnline);
    state.yanRunning = Boolean(snap.yanRunning);
    state.busyText = snap.busyText || '';
    if (Array.isArray(snap.sessions)) state.sessions = snap.sessions;
    if (typeof snap.activeSessionId === 'string') state.activeSessionId = snap.activeSessionId;
    if (typeof snap.pinnedSessionId === 'string') state.pinnedSessionId = snap.pinnedSessionId;
    if (typeof snap.hotkey === 'string' && snap.hotkey) state.hotkey = snap.hotkey;
    if (snap.theme === 'light' || snap.theme === 'dark') applyTheme(snap.theme);
    if (snap.lang === 'zh-CN' || snap.lang === 'en-US') state.lang = snap.lang;
    if (typeof snap.autoSend === 'boolean') state.autoSend = snap.autoSend;
    render();
  }

  function connectSSE() {
    if (es) {
      try { es.close(); } catch {}
      es = null;
    }
    try {
      es = new EventSource('/events?role=capsule');
      es.addEventListener('status', (ev) => {
        try { applyStatus(JSON.parse(ev.data)); } catch {}
      });
      es.addEventListener('done', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          triggerDoneFlash(data?.text || '完成');
        } catch {
          triggerDoneFlash('完成');
        }
      });
      es.addEventListener('abort', () => {
        stopVoice(false);
        state.busyText = '';
        showToast('已急停', true, 1400);
      });
      es.addEventListener('voice', (ev) => {
        try {
          const msg = JSON.parse(ev.data || '{}');
          if (msg.type === 'ready') {
            state.voiceStarting = false;
            state.listening = true;
            state.mode = 'command';
            render();
          } else if (msg.type === 'interim') {
            if (msg.text === '正在识别…') {
              state.voiceInterim = '正在聆听并识别…';
            } else if (typeof msg.text === 'string' && msg.text) {
              state.voiceInterim = '';
              cmdInput.value = msg.text;
              cmdInput.scrollLeft = cmdInput.scrollWidth;
            } else {
              state.voiceInterim = '';
            }
            render();
          } else if (msg.type === 'level') {
            const lvl = Math.max(0, Math.min(100, Number(msg.level || 0)));
            const scale = (0.35 + (lvl / 100) * 1.15).toFixed(2);
            actionBtn.style.setProperty('--mic-lvl', scale);
          } else if (msg.type === 'final' && msg.text) {
            state.voiceInterim = '';
            cmdInput.value = msg.text;
            cmdInput.scrollLeft = cmdInput.scrollWidth;
            render();
            const finalTxt = msg.text;
            if (state.autoSend) {
              setTimeout(() => sendCommand(finalTxt, 'capsule-voice'), 320);
            } else {
              // Keep recognized text visible in input box for user review/edit
              stopVoice(true);
            }
          } else if (msg.type === 'error') {
            state.voiceStarting = false;
            state.listening = false;
            showToast(msg.message || '语音识别异常', true, 2400);
            render();
          } else if (msg.type === 'stopped') {
            state.voiceStarting = false;
            state.listening = false;
            render();
          }
        } catch {}
      });
      es.addEventListener('show-capsule', (ev) => {
        ipcSend({ type: 'show' });
        try {
          const data = JSON.parse(ev.data || '{}');
          if (data.focus) enterCommand(true);
        } catch {}
      });
      es.addEventListener('hide-capsule', () => {
        stopVoice();
        state.menuOpen = false;
        state.mode = 'idle';
        render();
        ipcSend({ type: 'hide' });
      });
      es.addEventListener('reset-pos', () => {
        ipcSend({ type: 'reset_pos' });
      });
      es.onerror = () => {
        state.bridgeOnline = false;
        render();
        try { es.close(); } catch {}
        es = null;
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectSSE();
          }, 2500);
        }
      };
    } catch {
      state.bridgeOnline = false;
      render();
    }
  }

  // ── Native Drag + Click-to-Expand ──
  let pointerDownInfo = null;
  pill.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, input, .ctx-menu, .session-dock')) return;
    if (state.dropdownOpen) {
      state.dropdownOpen = false;
      render();
    }
    pointerDownInfo = { x: e.screenX, y: e.screenY, dragged: false };
  });

  window.addEventListener('pointermove', (e) => {
    if (!pointerDownInfo) return;
    const dx = Math.abs(e.screenX - pointerDownInfo.x);
    const dy = Math.abs(e.screenY - pointerDownInfo.y);
    if (!pointerDownInfo.dragged && (dx > 4 || dy > 4)) {
      pointerDownInfo.dragged = true;
      state.menuOpen = false;
      ipcSend({ type: 'start_drag' });
      pointerDownInfo = null;
    }
  });

  window.addEventListener('pointerup', () => {
    if (pointerDownInfo && !pointerDownInfo.dragged) {
      if (state.mode !== 'command') {
        enterCommand(true);
      } else {
        cmdInput.focus();
      }
    }
    pointerDownInfo = null;
  });

  // Right-click compact menu
  pill.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    state.menuOpen = !state.menuOpen;
    render();
  });

  ctxMenu.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    state.menuOpen = false;
    render();
    if (act === 'theme') {
      const next = state.theme === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      apiPost('/action', { type: 'set-theme', theme: next });
    } else if (act === 'chrome') {
      showToast('正在启动独立 Chrome…', false, 2000);
      const res = await apiPost('/action', { type: 'launch' });
      if (res && res.ok) showToast('Chrome 已就绪', false, 1600);
      else showToast(res?.error || '启动 Chrome 失败', true, 2400);
    } else if (act === 'reset') {
      ipcSend({ type: 'reset_pos' });
    } else if (act === 'hide') {
      ipcSend({ type: 'hide' });
    }
  });

  // ── Button & Input Handlers ──
  actionBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!state.listening && cmdInput.value.trim()) {
      sendCommand(cmdInput.value, 'capsule-text');
    } else {
      toggleVoice();
    }
  });

  stopBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    triggerAbort('已急停');
  });

  cmdInput.addEventListener('input', () => render());
  cmdInput.addEventListener('focus', () => {
    if (state.dropdownOpen) {
      state.dropdownOpen = false;
      render();
    }
  });
  cmdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (cmdInput.value.trim()) sendCommand(cmdInput.value, 'capsule-text');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (state.dropdownOpen) {
        state.dropdownOpen = false;
        render();
        return;
      }
      stopVoice();
      exitCommand();
    }
  });

  sessionToggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    state.menuOpen = false;
    state.dropdownOpen = !state.dropdownOpen;
    if (state.dropdownOpen) lastSessionsSig = '';
    render();
  });

  sessionDropdown.addEventListener('click', (e) => {
    e.stopPropagation();
    const opt = e.target.closest('[data-session-id]');
    if (!opt) return;
    const nextId = String(opt.dataset.sessionId || '');
    state.dropdownOpen = false;
    apiPost('/action', { type: 'set-pin', sessionId: nextId });
    render();
    setTimeout(() => {
      try { cmdInput.focus(); } catch {}
    }, 40);
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.dropdownOpen) {
      e.preventDefault();
      state.dropdownOpen = false;
      render();
      try { cmdInput.focus(); } catch {}
    }
  });

  pinBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.pinnedSessionId) {
      apiPost('/action', { type: 'set-pin', sessionId: '' });
    } else {
      const cur = getTargetSession();
      if (cur) apiPost('/action', { type: 'set-pin', sessionId: cur.id });
    }
  });

  // Collapse when clicking transparent canvas outside pill/popovers (race guard for 16ms hit-test)
  document.addEventListener('pointerdown', (e) => {
    if (e.target === document.documentElement || e.target === document.body || e.target === stage) {
      if (state.menuOpen || state.dropdownOpen || state.mode === 'command') {
        state.menuOpen = false;
        state.dropdownOpen = false;
        if (!state.listening && !state.voiceStarting) {
          exitCommand();
        } else {
          render();
        }
      }
    }
  });

  // Collapse gracefully on focus loss
  window.addEventListener('blur', () => {
    if (blurCloseTimer) clearTimeout(blurCloseTimer);
    blurCloseTimer = setTimeout(() => {
      if (state.menuOpen) state.menuOpen = false;
      if (state.dropdownOpen) state.dropdownOpen = false;
      if (state.mode === 'command' && !state.listening && !state.voiceStarting && !cmdInput.value.trim()) {
        state.mode = 'idle';
      }
      render();
    }, 180);
  });

  window.addEventListener('focus', () => {
    if (blurCloseTimer) {
      clearTimeout(blurCloseTimer);
      blurCloseTimer = null;
    }
  });

  // ── Hooks called by Native Rust Shell ──
  window.__fcOnHotkey = () => {
    if (state.mode === 'command' && document.hasFocus()) {
      stopVoice();
      exitCommand();
    } else {
      enterCommand(true);
    }
  };

  window.__fcSetEdgeDocked = (docked) => {
    state.edgeDocked = Boolean(docked);
    resetEdgeDim();
  };

  window.__fcSetHotkey = (hk) => {
    if (typeof hk === 'string' && hk) {
      state.hotkey = hk;
      render();
    }
  };

  render();
  connectSSE();
})();
