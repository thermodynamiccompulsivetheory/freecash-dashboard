/**
 * Freecash Control Center — Enterprise UI layer
 * Theme, command palette, toasts, analytics panel, keyboard shortcuts.
 * Loads after dashboard-v2.js and preserves all existing features.
 */
(function () {
  'use strict';

  // ── Theme ────────────────────────────────────────────────────────────
  const THEME_KEY = 'fc_theme';
  function systemTheme() {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  function applyTheme(mode) {
    const resolved = mode === 'system' ? systemTheme() : mode;
    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.setAttribute('data-theme-mode', mode);
    localStorage.setItem(THEME_KEY, mode);
    const btn = document.getElementById('theme-toggle-label');
    if (btn) btn.textContent = mode === 'system' ? 'Auto' : mode === 'light' ? 'Light' : 'Dark';
  }
  function cycleTheme() {
    const cur = localStorage.getItem(THEME_KEY) || 'system';
    const next = cur === 'system' ? 'dark' : cur === 'dark' ? 'light' : 'system';
    applyTheme(next);
    toast('Theme: ' + next, 'info');
  }
  applyTheme(localStorage.getItem(THEME_KEY) || 'system');
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if ((localStorage.getItem(THEME_KEY) || 'system') === 'system') applyTheme('system');
  });
  window.cycleTheme = cycleTheme;
  window.applyTheme = applyTheme;

  // ── Toasts ───────────────────────────────────────────────────────────
  let toastHost = null;
  function ensureToastHost() {
    if (toastHost) return toastHost;
    toastHost = document.createElement('div');
    toastHost.id = 'toast-host';
    toastHost.setAttribute('aria-live', 'polite');
    toastHost.setAttribute('aria-relevant', 'additions');
    document.body.appendChild(toastHost);
    return toastHost;
  }
  function toast(message, type) {
    type = type || 'info';
    const host = ensureToastHost();
    const el = document.createElement('div');
    el.className = 'toast toast-' + type;
    el.setAttribute('role', 'status');
    el.textContent = message;
    host.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 280);
    }, 3600);
  }
  window.toast = toast;

  // ── Command Palette ──────────────────────────────────────────────────
  const COMMANDS = [
    { id: 'overview', label: 'Go to Overview', run: () => switchTabSafe('overview') },
    { id: 'agents', label: 'Go to Agents', run: () => switchTabSafe('agents') },
    { id: 'swarm', label: 'Go to Swarm', run: () => switchTabSafe('swarm') },
    { id: 'devices', label: 'Go to Devices', run: () => switchTabSafe('devices') },
    { id: 'wallet', label: 'Go to Wallet', run: () => switchTabSafe('wallet') },
    { id: 'gateway', label: 'Go to Gateway', run: () => switchTabSafe('gateway') },
    { id: 'bus-craze', label: 'Go to Bus Craze', run: () => switchTabSafe('bus-craze') },
    { id: 'settings', label: 'Go to Settings', run: () => switchTabSafe('settings') },
    { id: 'analytics', label: 'Go to Analytics', run: () => switchTabSafe('analytics') },
    { id: 'refresh', label: 'Refresh all data', run: () => typeof refreshAll === 'function' && refreshAll() },
    { id: 'theme', label: 'Cycle theme (Auto / Dark / Light)', run: cycleTheme },
    { id: 'logout', label: 'Log out', run: () => typeof doLogout === 'function' && doLogout() },
  ];

  function switchTabSafe(name) {
    if (typeof switchTab === 'function') switchTab(name);
    else {
      document.querySelectorAll('.nav-tab').forEach(t => {
        t.classList.toggle('active', t.dataset.tab === name);
      });
      document.querySelectorAll('.tab-panel').forEach(p => {
        p.classList.toggle('active', p.id === 'tab-' + name);
      });
    }
  }

  function openCommandPalette() {
    let overlay = document.getElementById('cmd-palette');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'cmd-palette';
      overlay.className = 'cmd-palette';
      overlay.innerHTML = `
        <div class="cmd-palette-dialog" role="dialog" aria-modal="true" aria-label="Command palette">
          <input type="search" id="cmd-input" class="cmd-input" placeholder="Type a command…" autocomplete="off" />
          <ul id="cmd-list" class="cmd-list" role="listbox"></ul>
          <div class="cmd-hint">↑↓ navigate · Enter run · Esc close</div>
        </div>`;
      document.body.appendChild(overlay);
      overlay.addEventListener('click', (e) => { if (e.target === overlay) closeCommandPalette(); });
    }
    overlay.classList.add('open');
    const input = document.getElementById('cmd-input');
    const list = document.getElementById('cmd-list');
    let filtered = COMMANDS.slice();
    let idx = 0;
    function render() {
      list.innerHTML = filtered.map((c, i) =>
        `<li role="option" class="cmd-item ${i === idx ? 'active' : ''}" data-i="${i}">${escHtml(c.label)}</li>`
      ).join('') || '<li class="cmd-empty">No matches</li>';
    }
    function escHtml(s) {
      const d = document.createElement('div');
      d.textContent = s;
      return d.innerHTML;
    }
    input.value = '';
    filtered = COMMANDS.slice();
    idx = 0;
    render();
    input.focus();
    input.oninput = () => {
      const q = input.value.toLowerCase().trim();
      filtered = COMMANDS.filter(c => c.label.toLowerCase().includes(q));
      idx = 0;
      render();
    };
    input.onkeydown = (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); idx = Math.min(idx + 1, filtered.length - 1); render(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); idx = Math.max(idx - 1, 0); render(); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        if (filtered[idx]) { filtered[idx].run(); closeCommandPalette(); }
      } else if (e.key === 'Escape') { closeCommandPalette(); }
    };
    list.onclick = (e) => {
      const li = e.target.closest('[data-i]');
      if (!li) return;
      const i = Number(li.dataset.i);
      if (filtered[i]) { filtered[i].run(); closeCommandPalette(); }
    };
  }
  function closeCommandPalette() {
    const overlay = document.getElementById('cmd-palette');
    if (overlay) overlay.classList.remove('open');
  }
  window.openCommandPalette = openCommandPalette;

  // ── Keyboard shortcuts ───────────────────────────────────────────────
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target.isContentEditable) {
      if (e.key === 'Escape') closeCommandPalette();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openCommandPalette();
    }
    if (e.key === '?' && !e.metaKey && !e.ctrlKey) {
      toast('Shortcuts: Ctrl/⌘K command palette · T theme', 'info');
    }
    if (e.key.toLowerCase() === 't' && !e.metaKey && !e.ctrlKey) cycleTheme();
  });

  // ── Fix Settings menu → switchTab ────────────────────────────────────
  window.openSettingsModal = function () {
    switchTabSafe('settings');
    const menu = document.getElementById('user-dropdown');
    if (menu) menu.classList.remove('open');
  };

  // ── Analytics panel loader ───────────────────────────────────────────
  async function loadAnalyticsEnterprise() {
    if (typeof window.loadAnalytics === 'function') {
      return window.loadAnalytics();
    }
    const root = document.getElementById('analytics-root');
    if (!root) return;
    root.innerHTML = '<div class="empty-state">Analytics module not loaded.</div>';
  }

  // Hook tab switch for analytics (dashboard-v2.js owns loadAnalytics when present)
  const _origSwitch = window.switchTab;
  if (typeof _origSwitch === 'function') {
    window.switchTab = function (name) {
      _origSwitch(name);
      if (name === 'analytics' && typeof window.loadAnalytics !== 'function') loadAnalyticsEnterprise();
    };
  }

  // ── Inject chrome upgrades on DOM ready ──────────────────────────────
  function enhanceChrome() {
    // Theme button
    const headerRight = document.querySelector('.header-right');
    if (headerRight && !document.getElementById('theme-toggle-btn')) {
      const themeBtn = document.createElement('button');
      themeBtn.id = 'theme-toggle-btn';
      themeBtn.className = 'btn btn-sm';
      themeBtn.type = 'button';
      themeBtn.title = 'Cycle theme (T)';
      themeBtn.setAttribute('aria-label', 'Cycle color theme');
      themeBtn.innerHTML = '<span id="theme-toggle-label">Auto</span>';
      themeBtn.onclick = cycleTheme;
      headerRight.insertBefore(themeBtn, headerRight.firstChild);

      const cmdBtn = document.createElement('button');
      cmdBtn.className = 'btn btn-sm';
      cmdBtn.type = 'button';
      cmdBtn.title = 'Command palette (Ctrl+K)';
      cmdBtn.setAttribute('aria-label', 'Open command palette');
      cmdBtn.textContent = '⌘K';
      cmdBtn.onclick = openCommandPalette;
      headerRight.insertBefore(cmdBtn, themeBtn.nextSibling);
    }

    // Analytics nav tab (skip if already in index.html sidebar)
    const sidebar = document.getElementById('sidebar');
    if (sidebar && !sidebar.querySelector('[data-tab="analytics"]')) {
      const btn = document.createElement('button');
      btn.className = 'nav-tab';
      btn.dataset.tab = 'analytics';
      btn.type = 'button';
      btn.innerHTML = '<span class="nav-icon" aria-hidden="true">◈</span> Analytics';
      btn.addEventListener('click', () => {
        if (typeof switchTab === 'function') switchTab('analytics');
        else switchTabSafe('analytics');
      });
      const settingsTab = sidebar.querySelector('[data-tab="settings"]');
      if (settingsTab) sidebar.insertBefore(btn, settingsTab);
      else sidebar.appendChild(btn);
    }

    // Analytics panel (skip if already in index.html)
    const content = document.getElementById('content-area');
    if (content && !document.getElementById('tab-analytics')) {
      const section = document.createElement('section');
      section.className = 'tab-panel';
      section.id = 'tab-analytics';
      section.setAttribute('role', 'tabpanel');
      section.setAttribute('aria-label', 'Analytics');
      section.innerHTML = `
        <div class="section-header">
          <h2>Analytics</h2>
          <p class="section-sub">Revenue, success rates, and agent health</p>
        </div>
        <div id="analytics-root"></div>`;
      content.appendChild(section);
    }

    // Sidebar ARIA
    if (sidebar) {
      sidebar.setAttribute('role', 'tablist');
      sidebar.setAttribute('aria-label', 'Primary');
      sidebar.querySelectorAll('.nav-tab').forEach(t => {
        t.setAttribute('role', 'tab');
        t.setAttribute('aria-selected', t.classList.contains('active') ? 'true' : 'false');
      });
    }

    // Connection offline detection
    window.addEventListener('offline', () => toast('You are offline', 'warn'));
    window.addEventListener('online', () => toast('Back online', 'success'));

    // Sync CSRF from /api/me if missing
    if (!window.__CSRF_TOKEN) {
      fetch('/api/csrf').then(r => r.json()).then(j => {
        if (j.csrf_token) window.__CSRF_TOKEN = j.csrf_token;
      }).catch(() => {});
    }

    applyTheme(localStorage.getItem(THEME_KEY) || 'system');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', enhanceChrome);
  } else {
    enhanceChrome();
  }
})();
