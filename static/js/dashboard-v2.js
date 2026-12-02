/**
 * Freecash Family Dashboard v2 — Frontend Logic
 * Skill tree visualization, agent grid, wallet charts, SSE, modals.
 */

// ── Global State ──────────────────────────────────────────────────────
const S = {
  accounts: {},
  agents: {},
  wallets: {},
  summary: {},
  skillTree: null,
  selectedAccount: null,
  agentFilter: 'all',
  walletAccount: null,
  currentUser: null,
};

// Connection / offline state
const Conn = { online: true, sse: null, sseTimer: null };

function setConnectionState(online, message) {
  Conn.online = online;
  const dot = document.getElementById('connection-dot');
  const banner = document.getElementById('offline-banner');
  const msg = document.getElementById('offline-banner-msg');
  if (dot) {
    dot.textContent = online ? '● live' : '● offline';
    dot.classList.toggle('disconnected', !online);
    dot.classList.toggle('pulse-green', online);
  }
  if (banner) banner.classList.toggle('show', !online);
  if (msg && message) msg.textContent = message;
  document.body.classList.toggle('is-offline', !online);
}

function isNetworkError(err) {
  return err && (err.name === 'TypeError' || String(err.message || '').includes('Failed to fetch'));
}

function panelLoading(id, text) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = `<div class="panel-loading"><div class="spinner" aria-hidden="true"></div><p>${esc(text || 'Loading…')}</p></div>`;
}

function panelEmpty(id, title, hint, actionHtml) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = `<div class="empty-state-panel"><h3>${esc(title)}</h3><p>${esc(hint || '')}</p>${actionHtml || ''}</div>`;
}

function panelOffline(id) {
  panelEmpty(id, 'Backend offline', 'Start the server: python app.py --host 127.0.0.1 --port 5050', '<button type="button" class="btn btn-sm" onclick="retryConnection()">Retry connection</button>');
}

async function retryConnection() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (res.ok) {
      setConnectionState(true);
      if (typeof toast === 'function') toast('Connected', 'success');
      await refreshAll();
      pollSystem();
      connectSSE();
      const active = document.querySelector('.nav-tab.active')?.dataset?.tab;
      if (active === 'devices') refreshVMOS();
      if (active === 'swarm') loadSwarmSchedules();
      return;
    }
  } catch (e) {}
  setConnectionState(false, 'Still offline. Run: python app.py --host 127.0.0.1 --port 5050');
  if (typeof toast === 'function') toast('Server still unreachable', 'warn');
}

window.retryConnection = retryConnection;
window.setConnectionState = setConnectionState;

// ── Helpers ───────────────────────────────────────────────────────────
const esc = (s) => { const d = document.createElement('div'); d.textContent = String(s||''); return d.innerHTML; };
const fmtEur = (n) => '€' + Number(n||0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const fmtNum = (n, digits = 2) => { const v = Number(n); return Number.isFinite(v) ? v.toFixed(digits) : (0).toFixed(digits); };
const fmtTime = (ts) => { if (!ts) return '--'; try { return new Date(ts).toLocaleString('de-DE', {day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}); } catch(e) { return ts; } };
const nowISO = () => new Date().toISOString().replace('T',' ').slice(0,19) + 'Z';
const isTabActive = (name) => document.getElementById(`tab-${name}`)?.classList.contains('active') || false;

function normalizeAgent(agent) {
  if (!agent) return {};
  const a = { ...agent };
  a.id = a.id || a.agent_id || '';
  a.account_id = a.account_id || a.account || '';
  a.offer_name = a.offer_name || a.name || a.skill || a.id || 'Agent';
  a.task_description = a.task_description || a.skill || a.offer_name || '';
  a.current_step = a.current_step || a.step || '';
  a.progress = Number(a.progress ?? 0) || 0;
  a.reward_amount = Number(a.reward_amount ?? a.reward ?? a.reward_eur ?? 0) || 0;
  a.reward_currency = a.reward_currency || 'EUR';
  a.cycle_count = Number(a.cycle_count ?? 0) || 0;
  a.error_count = Number(a.error_count ?? 0) || 0;
  return a;
}

async function authFetch(url, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (!headers['X-CSRF-Token'] && window.__CSRF_TOKEN) {
    headers['X-CSRF-Token'] = window.__CSRF_TOKEN;
  }
  if (opts.body && !headers['Content-Type'] && typeof opts.body === 'string') {
    headers['Content-Type'] = 'application/json';
  }
  try {
    const res = await fetch(url, { ...opts, headers });
    const csrf = res.headers.get('X-CSRF-Token');
    if (csrf) window.__CSRF_TOKEN = csrf;
    if (res.status === 401) { window.location.href = '/login'; throw new Error('unauthorized'); }
    if (res.status === 403) {
      const data = await res.clone().json().catch(() => ({}));
      if (data.error === 'csrf_failed') {
        try {
          const c = await fetch('/api/csrf');
          const j = await c.json();
          window.__CSRF_TOKEN = j.csrf_token;
        } catch (e) {}
      }
    }
    if (Conn.online === false && url !== '/api/health') setConnectionState(true);
    return res;
  } catch (e) {
    if (isNetworkError(e)) {
      setConnectionState(false, 'Server unreachable. Run: python app.py --host 127.0.0.1 --port 5050');
    }
    throw e;
  }
}

// ── INIT ──────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  if (window.__FC_USER && window.__FC_USER.username) {
    S.currentUser = window.__FC_USER;
    renderUserPill();
  } else {
    try {
      const meRes = await fetch('/api/me');
      if (meRes.ok) {
        const data = await meRes.json();
        if (data.authenticated) { S.currentUser = data; renderUserPill(); }
      }
    } catch(e) {}
    if (!S.currentUser) { if (!window.location.pathname.startsWith('/login')) window.location.href = '/login'; return; }
  }

  if (window.__SKILL_TREE) {
    try { S.skillTree = typeof window.__SKILL_TREE === 'string' ? JSON.parse(window.__SKILL_TREE) : window.__SKILL_TREE; } catch(e) {}
  }

  renderSkillTree();
  connectSSE();
  await refreshAll();
  renderCrypto();
  pollSystem();
  loadMonitoring();
  autoRefreshBalances();
  // Load OpenRouter config for ZETA agent model selection
  await loadOpenRouterConfig();
  setInterval(pollSystem, 30000);
  setInterval(() => { if (isTabActive('overview')) loadMonitoring(); }, 90000);
  setInterval(updateClock, 1000);
  setInterval(pollRunningAgents, 25000);
  pollRunningAgents();
  updateClock();

  document.querySelectorAll('#agent-filter .tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('#agent-filter .tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      S.agentFilter = tab.dataset.filter;
      renderAgents();
    });
  });

  // ── Sidebar Tab Navigation ──
  document.querySelectorAll('.nav-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const tabName = tab.dataset.tab;
      switchTab(tabName);
    });
  });

  // ── Device Subtabs ──
  document.querySelectorAll('.subtab').forEach(st => {
    st.addEventListener('click', () => {
      document.querySelectorAll('.subtab').forEach(s => s.classList.remove('active'));
      st.classList.add('active');
      document.querySelectorAll('.device-section').forEach(s => s.classList.remove('active'));
      document.getElementById(st.dataset.subtab).classList.add('active');
      if (st.dataset.subtab === 'vmos-section') refreshVMOS();
      if (st.dataset.subtab === 'screen-section') loadScreenDevices();
      if (st.dataset.subtab === 'zeta-section') refreshZetaAgents();
    });
  });
});

// ── Tab Switching ──────────────────────────────────────────────────────
function switchTab(tabName) {
  // Update sidebar
  document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
  const navTab = document.querySelector(`.nav-tab[data-tab="${tabName}"]`);
  if (navTab) navTab.classList.add('active');

  // Update content panels
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  const panel = document.getElementById(`tab-${tabName}`);
  if (panel) panel.classList.add('active');

  // Load tab-specific data lazily
  if (tabName === 'overview') loadMonitoring();
  if (tabName === 'agents') refreshAll();
  if (tabName === 'swarm') loadSwarmSchedules();
  if (tabName === 'devices') { refreshVMOS(); loadScreenDevices(); }
  if (tabName === 'wallet') { refreshAll(); renderCrypto(); renderRewardTracking(); renderMiningPools(); }
  if (tabName === 'analytics') loadAnalytics();
  if (tabName === 'gateway') refreshGatewayAll();
  if (tabName === 'bus-craze') bcRefresh();
}

// ── Screen Devices Loader ──────────────────────────────────────────────
function loadScreenDevices() {
  const sel = document.getElementById('screen-device-select');
  if (!sel) return;
  authFetch('/api/system')
    .then(r => r.json())
    .then(data => {
      sel.innerHTML = '<option value="">Select device...</option>';
      const devices = data.devices || data.adb_devices || [];
      devices.forEach(d => {
        const opt = document.createElement('option');
        opt.value = d.serial || d;
        opt.textContent = d.model ? `${d.serial} (${d.model})` : (d.serial || d);
        sel.appendChild(opt);
      });
    })
    .catch(() => {
      sel.innerHTML = '<option value="">No devices (offline)</option>';
    });
}

// ── SSE ───────────────────────────────────────────────────────────────
function connectSSE() {
  if (Conn.sse) {
    try { Conn.sse.close(); } catch (e) {}
    Conn.sse = null;
  }
  if (Conn.sseTimer) {
    clearTimeout(Conn.sseTimer);
    Conn.sseTimer = null;
  }
  const es = new EventSource('/api/stream');
  Conn.sse = es;
  es.onopen = () => setConnectionState(true);
  es.onerror = () => {
    setConnectionState(false, 'Live stream disconnected. Retrying…');
    try { es.close(); } catch (e) {}
    Conn.sse = null;
    Conn.sseTimer = setTimeout(connectSSE, 5000);
  };
  es.addEventListener('account_updated', () => scheduleRefreshAll());
  es.addEventListener('agent_updated', () => scheduleRefreshAll());
  es.addEventListener('agent_log', () => scheduleRefreshAll());
  es.addEventListener('wallet_updated', () => scheduleRefreshAll());
  es.addEventListener('freecash_updated', () => scheduleRefreshAll());
  es.addEventListener('crypto_updated', () => { pollSystem(); renderCrypto(); });
  es.addEventListener('vmos_updated', () => { refreshVMOS(); refreshAll(); });
  es.addEventListener('action_queued', () => { if (isTabActive('swarm')) loadSwarmSchedules(); });
  es.addEventListener('action_removed', () => { if (isTabActive('swarm')) loadSwarmSchedules(); });
  es.addEventListener('action_completed', () => { if (isTabActive('swarm')) loadSwarmSchedules(); });
  es.addEventListener('actions_deployed', () => { if (isTabActive('swarm')) loadSwarmSchedules(); });
  es.addEventListener('actions_cleared', () => { if (isTabActive('swarm')) loadSwarmSchedules(); });
  es.addEventListener('gateway_hermes', () => { if (isTabActive('gateway')) refreshGatewayAll(); });
  es.addEventListener('gateway_notification', (e) => {
    const data = JSON.parse(e.data);
    if (isTabActive('gateway')) {
      document.getElementById('gw-notify-status').innerHTML = `<span style="color:var(--green);">✅ Sent: ${esc(data.message)}</span>`;
    }
  });
  es.addEventListener('gateway_cmd_queued', () => { if (document.getElementById('gateway-panel').classList.contains('open')) refreshGatewayQueue(); });
  es.addEventListener('gateway_result', () => { if (document.getElementById('gateway-panel').classList.contains('open')) refreshGatewayQueue(); });
}

// ── User / Clock ──────────────────────────────────────────────────────
function renderUserPill() {
  const el = document.getElementById('user-pill-text');
  const ddUser = document.getElementById('dd-username');
  const ddRole = document.getElementById('dd-role');
  if (!el || !S.currentUser) return;
  const name = esc(S.currentUser.display_name);
  el.textContent = `👤 ${name}`;
  if (ddUser) ddUser.textContent = name;
  if (ddRole) {
    ddRole.textContent = S.currentUser.role === 'admin' ? '🔧 Admin' : '👤 User';
    ddRole.style.color = S.currentUser.role === 'admin' ? 'var(--accent)' : 'var(--text-muted)';
  }
}

function toggleUserMenu() {
  const dd = document.getElementById('user-dropdown');
  dd.classList.toggle('open');
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('#user-menu')) {
    document.getElementById('user-dropdown').classList.remove('open');
  }
});
async function doLogout() { await fetch('/api/logout', { method: 'POST' }); window.location.href = '/login'; }
function updateClock() {
  document.getElementById('clock').textContent = new Date().toLocaleTimeString('de-DE', {hour:'2-digit',minute:'2-digit',second:'2-digit'});
}

// ── System Poller ─────────────────────────────────────────────────────
let systemState = {};
async function pollSystem() {
  try {
    const res = await authFetch('/api/system');
    if (!res.ok) return;
    systemState = await res.json();
    renderSystemIndicators();
    if (isTabActive('overview')) {
      monitoringState.sys = systemState;
      renderAutomationMonitor();
      renderTaskMonitor();
      renderSystemStatusBar();
    }
  } catch (e) {
    if (isNetworkError(e)) setConnectionState(false);
  }
}
function renderSystemIndicators() {
  const s = systemState.summary || {};
  const devEl = document.getElementById('sys-devices');
  const procEl = document.getElementById('sys-processes');
  const activityEl = document.getElementById('sys-activity');

  // Devices
  if (devEl) {
    const online = s.devices_online || 0;
    devEl.innerHTML = `📱 ${online} dev`;
    devEl.style.color = online > 0 ? 'var(--green)' : 'var(--red)';
  }

  // Processes — count agent_runner and other automation procs
  if (procEl) {
    const procs = systemState.processes || [];
    const runners = procs.filter(p => p.name === 'agent_runner');
    const others = procs.filter(p => p.name !== 'agent_runner');
    const total = runners.length + others.length;
    if (runners.length > 0) {
      const labels = runners.map(r => r.detail || r.label).join(', ');
      procEl.innerHTML = `⚙ ${runners.length} running: ${labels}`;
      procEl.style.color = 'var(--green)';
    } else if (others.length > 0) {
      procEl.innerHTML = `⚙ ${total} proc`;
      procEl.style.color = 'var(--green)';
    } else {
      procEl.innerHTML = '⚙ idle';
      procEl.style.color = 'var(--text-muted)';
    }
  }

  // Device activity — what game is on screen right now
  if (activityEl) {
    const games = s.active_device_games || [];
    if (games.length > 0) {
      const parts = games.map(g => `${g.emoji||'📱'} ${g.label}`);
      activityEl.innerHTML = `▶ ${parts.join(' · ')}`;
      activityEl.style.color = 'var(--accent)';
      activityEl.title = games.map(g => `${g.serial}: ${g.package}`).join('\n');
    } else if (s.devices_online > 0) {
      activityEl.innerHTML = '▶ home screen';
      activityEl.style.color = 'var(--text-muted)';
    } else {
      activityEl.innerHTML = '▶ no device';
      activityEl.style.color = 'var(--red)';
    }
  }
}

// ── Running Agents Poller ────────────────────────────────────────────
let runningAgentIds = new Set();
async function pollRunningAgents() {
  try {
    const res = await authFetch('/api/agents/running');
    if (!res.ok) return;
    const running = await res.json();
    runningAgentIds = new Set(running.map(r => r.agent_id));
    renderAgents();
  } catch(e) {}
}

// ── SKILL TREE RENDERING ──────────────────────────────────────────────
function _treeTruncateLabel(text, maxLen = 16) {
  const s = String(text || '').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function _layoutSkillTree(rootId, branches) {
  const layout = {};
  let leafX = 0;
  let maxDepth = 0;

  function walk(id, depth) {
    const node = branches[id];
    if (!node) return;
    maxDepth = Math.max(maxDepth, depth);
    const children = node.children || [];
    if (!children.length) {
      layout[id] = { depth, xIndex: leafX++ };
      return;
    }
    children.forEach(childId => walk(childId, depth + 1));
    const xs = children.map(childId => layout[childId]?.xIndex).filter(v => v !== undefined);
    layout[id] = {
      depth,
      xIndex: xs.length ? (Math.min(...xs) + Math.max(...xs)) / 2 : leafX++,
    };
  }

  walk(rootId, 0);
  return { layout, maxDepth, leafCount: Math.max(leafX, 1) };
}

function renderSkillTree() {
  const container = document.getElementById('skill-tree-svg-container');
  if (!S.skillTree || !container) return;

  const branches = S.skillTree.branches;
  if (!branches) return;

  const rootId = S.skillTree.root;
  const root = branches[rootId];
  if (!root) return;

  const NODE_W = 128;
  const NODE_H = 50;
  const GAP_X = 18;
  const LAYER_H = 78;
  const PAD_X = 28;
  const PAD_Y = 20;

  const { layout, maxDepth, leafCount } = _layoutSkillTree(rootId, branches);
  const W = Math.max(320, leafCount * (NODE_W + GAP_X) + PAD_X * 2);
  const totalH = PAD_Y * 2 + (maxDepth + 1) * LAYER_H;
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${totalH}`);
  svg.setAttribute('width', W);
  svg.setAttribute('height', totalH);
  svg.setAttribute('preserveAspectRatio', 'xMidYMin meet');
  svg.style.display = 'block';
  svg.style.margin = '0 auto';
  svg.style.minWidth = `${Math.min(W, 900)}px`;

  const nodePositions = {};
  Object.entries(layout).forEach(([id, pos]) => {
    nodePositions[id] = {
      x: PAD_X + pos.xIndex * (NODE_W + GAP_X),
      y: PAD_Y + pos.depth * LAYER_H,
      w: NODE_W,
      h: NODE_H,
    };
  });

  // Draw edges (parent -> each child)
  Object.entries(branches).forEach(([pid, parentNode]) => {
    const parentPos = nodePositions[pid];
    if (!parentPos) return;
    (parentNode.children || []).forEach(cid => {
      const childPos = nodePositions[cid];
      const childNode = branches[cid];
      if (!childPos || !childNode) return;

      const x1 = parentPos.x + NODE_W / 2;
      const y1 = parentPos.y + NODE_H;
      const x2 = childPos.x + NODE_W / 2;
      const y2 = childPos.y;
      const midY = (y1 + y2) / 2;

      const edge = document.createElementNS(svgNS, 'path');
      edge.setAttribute('d', `M${x1},${y1} C${x1},${midY} ${x2},${midY} ${x2},${y2}`);
      const status = childNode.live_status || childNode.status || 'pending';
      const cls = status === 'in_progress' ? 'tree-edge active'
        : status === 'completed' ? 'tree-edge completed' : 'tree-edge';
      edge.setAttribute('class', cls);
      svg.appendChild(edge);
    });
  });

  // Draw nodes
  Object.entries(nodePositions).forEach(([nid, pos]) => {
    const node = branches[nid];
    if (!node) return;
    const { x, y } = pos;

    const g = document.createElementNS(svgNS, 'g');
    g.setAttribute('class', 'tree-node');
    g.setAttribute('data-node-id', nid);
    g.addEventListener('click', () => onSkillTreeNodeClick(nid));

    const status = node.live_status || node.status || 'pending';
    let fill, stroke;
    if (status === 'in_progress') { fill = 'rgba(63,185,80,0.15)'; stroke = '#3fb950'; }
    else if (status === 'completed') { fill = 'rgba(88,166,255,0.15)'; stroke = '#58a6ff'; }
    else if (status === 'paused') { fill = 'rgba(210,153,29,0.12)'; stroke = '#d2991d'; }
    else { fill = 'rgba(24,32,43,0.9)'; stroke = '#353e4d'; }

    const title = document.createElementNS(svgNS, 'title');
    title.textContent = `${node.icon || ''} ${node.name || nid}`.trim();
    g.appendChild(title);

    const rect = document.createElementNS(svgNS, 'rect');
    rect.setAttribute('x', x);
    rect.setAttribute('y', y);
    rect.setAttribute('width', NODE_W);
    rect.setAttribute('height', NODE_H);
    rect.setAttribute('rx', 6);
    rect.setAttribute('fill', fill);
    rect.setAttribute('stroke', stroke);
    rect.setAttribute('stroke-width', status === 'in_progress' ? '1.5' : '1');
    g.appendChild(rect);

    const iconText = document.createElementNS(svgNS, 'text');
    iconText.setAttribute('x', x + NODE_W / 2);
    iconText.setAttribute('y', y + 18);
    iconText.setAttribute('class', 'tree-node-text');
    iconText.setAttribute('font-size', '11');
    iconText.textContent = `${node.icon || ''} ${_treeTruncateLabel(node.name, 15)}`.trim();
    g.appendChild(iconText);

    if (node.type === 'offer' && Number(node.live_progress) > 0) {
      const pbW = NODE_W - 8;
      const pbH = 3;
      const pbY = y + 28;
      const pbBg = document.createElementNS(svgNS, 'rect');
      pbBg.setAttribute('x', x + 4);
      pbBg.setAttribute('y', pbY);
      pbBg.setAttribute('width', pbW);
      pbBg.setAttribute('height', pbH);
      pbBg.setAttribute('rx', 1.5);
      pbBg.setAttribute('fill', '#2a3240');
      g.appendChild(pbBg);

      const pbFill = document.createElementNS(svgNS, 'rect');
      pbFill.setAttribute('x', x + 4);
      pbFill.setAttribute('y', pbY);
      pbFill.setAttribute('width', pbW * Math.min(Number(node.live_progress) || 0, 100) / 100);
      pbFill.setAttribute('height', pbH);
      pbFill.setAttribute('rx', 1.5);
      pbFill.setAttribute('fill', status === 'completed' ? '#58a6ff' : '#3fb950');
      g.appendChild(pbFill);
    }

    const reward = Number(node.reward ?? 0);
    if (reward > 0) {
      const rewardText = document.createElementNS(svgNS, 'text');
      rewardText.setAttribute('x', x + NODE_W / 2);
      rewardText.setAttribute('y', y + 42);
      rewardText.setAttribute('class', 'tree-node-reward');
      rewardText.setAttribute('fill', status === 'completed' ? '#58a6ff' : '#3fb950');
      rewardText.textContent = `${node.reward_currency === 'USD' ? '$' : '€'}${fmtNum(reward, 0)}`;
      g.appendChild(rewardText);
    }

    if (status === 'in_progress') {
      const dot = document.createElementNS(svgNS, 'circle');
      dot.setAttribute('cx', x + NODE_W - 8);
      dot.setAttribute('cy', y + 8);
      dot.setAttribute('r', 3);
      dot.setAttribute('fill', '#3fb950');
      dot.innerHTML = '<animate attributeName="opacity" values="1;0.3;1" dur="1.5s" repeatCount="indefinite"/>';
      g.appendChild(dot);
    }

    svg.appendChild(g);
  });

  container.innerHTML = '';
  container.appendChild(svg);

  const legend = document.getElementById('skill-tree-legend');
  if (legend) {
    legend.innerHTML = `
      <span class="tree-legend-item"><span class="tree-legend-dot legend-running"></span> Running</span>
      <span class="tree-legend-item"><span class="tree-legend-dot legend-completed"></span> Done</span>
      <span class="tree-legend-item"><span class="tree-legend-dot legend-paused"></span> Paused</span>
      <span class="tree-legend-item"><span class="tree-legend-dot legend-pending"></span> Pending</span>
    `;
  }
}

function onSkillTreeNodeClick(nodeId) {
  if (S.agentFilter !== 'all') {
    document.querySelectorAll('#agent-filter .tab').forEach(t => t.classList.remove('active'));
    document.querySelector('#agent-filter .tab[data-filter="all"]')?.classList.add('active');
    S.agentFilter = 'all';
  }
  const node = S.skillTree?.branches?.[nodeId];
  if (!node) return;
  // If it's an offer with agents, filter to those agents
  if (node.agents && node.agents.length > 0) {
    renderAgents();
    // Scroll to first matching agent
    setTimeout(() => {
      const card = document.querySelector(`.agent-card[data-agent-id="${node.agents[0]}"]`);
      card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 100);
  }
}

// ── DATA FETCHING ─────────────────────────────────────────────────────
let _refreshTimer = null;
function scheduleRefreshAll(delayMs) {
  if (_refreshTimer) clearTimeout(_refreshTimer);
  _refreshTimer = setTimeout(() => {
    _refreshTimer = null;
    refreshAll();
  }, delayMs == null ? 400 : delayMs);
}

async function refreshAll() {
  try {
    const [accRes, agtRes, walRes, sumRes] = await Promise.all([
      authFetch('/api/accounts'),
      authFetch('/api/agents'),
      authFetch('/api/wallets'),
      authFetch('/api/summary'),
    ]);
    S.accounts = ((await accRes.json()).accounts || {});
    S.agents = ((await agtRes.json()).agents || {});
    S.wallets = ((await walRes.json()).wallets || {});
    S.summary = (await sumRes.json());
    renderHeader();
    renderAccounts();
    renderAgents();
    renderWallet();
    renderOverviewStats();
    renderActivityFeed();
    loadOverviewOffers();
  } catch(e) { console.error('refresh error:', e); }
}

// ── HEADER (Session-aware) ────────────────────────────────────────────
function _loadSession() {
  try {
    const raw = localStorage.getItem('fc_session_start');
    if (raw) {
      const s = JSON.parse(raw);
      if (s.ts && Date.now() - s.ts < 86400000) return s; // 24h expiry
    }
  } catch(e) {}
  return null;
}
function _saveSession(s) { localStorage.setItem('fc_session_start', JSON.stringify(s)); }
function _initSession() {
  let s = _loadSession();
  if (!s) {
    s = { ts: Date.now(), balance: S.summary?.current_balance || 0, earned: S.summary?.total_earned || 0, crypto_ltc: 0 };
    _saveSession(s);
  }
  return s;
}
function resetSession() {
  localStorage.removeItem('fc_session_start');
  _initSession();
  renderHeader();
  renderOverviewStats();
  renderCrypto();
}

function renderHeader() {
  const s = S.summary;
  const sess = _initSession();
  
  // Session delta
  const currentBal = s.current_balance || 0;
  const sessionDelta = currentBal - (sess.balance || 0);
  const deltaEl = document.getElementById('stat-session');
  deltaEl.textContent = fmtEur(sessionDelta);
  deltaEl.style.color = sessionDelta >= 0 ? 'var(--green)' : 'var(--red)';
  
  // Earned (all-time from summary)
  document.getElementById('stat-earned').textContent = fmtEur(s.total_earned || 0);
  
  // Pending (from crypto + wallet)
  const pendingEur = (s.total_pending || 0) + (S._cryptoPendingEur || 0);
  document.getElementById('stat-pending-hdr').textContent = fmtEur(pendingEur);
  
  // Crypto balance
  const cryptoLtc = S._cryptoLtc || 0;
  document.getElementById('stat-crypto-hdr').textContent = cryptoLtc > 0 ? `${cryptoLtc.toFixed(4)} LTC` : '0 LTC';
  
  // Agents
  const running = Object.values(S.agents).filter(a => a.status === 'in_progress').length;
  const total = Object.values(S.agents).length;
  document.getElementById('stat-agents').textContent = `${running}/${total}`;
}

// ── OVERVIEW TAB ───────────────────────────────────────────────────────
function renderOverviewStats() {
  const s = S.summary;
  document.getElementById('ov-balance').textContent = fmtEur(s.current_balance || 0);
  document.getElementById('ov-earned').textContent = fmtEur(s.total_earned || 0);
  const running = Object.values(S.agents).filter(a => a.status === 'in_progress').length;
  document.getElementById('ov-agents').textContent = running;
  document.getElementById('ov-devices').textContent = (systemState.adb_devices || []).filter(d => d.status === 'online').length;
  updateNavBadges();
}

function updateNavBadges() {
  const agentCount = Object.values(S.agents).filter(a => a.status === 'in_progress').length;
  const agentBadge = document.getElementById('nav-agent-count');
  if (agentBadge) agentBadge.textContent = agentCount;
  const devBadge = document.getElementById('nav-device-count');
  if (devBadge) {
    const online = (systemState.adb_devices || []).filter(d => d.status === 'online').length;
    devBadge.textContent = online;
  }
  const swarmBadge = document.getElementById('nav-swarm-count');
  if (swarmBadge) {
    const cronCount = (systemState.cron_jobs || []).length + (monitoringState.running || []).length;
    swarmBadge.textContent = cronCount;
  }
}

// ── MONITORING (Overview) ─────────────────────────────────────────────
let monitoringState = { running: [], vmos: {}, hermes: {}, analytics: {}, crypto: {}, ts: 0 };

async function loadMonitoring() {
  const statusBar = document.getElementById('system-status-bar');
  if (statusBar && !monitoringState.ts) {
    statusBar.innerHTML = '<div class="status-indicator loading"><span class="status-dot"></span><span class="status-label">Checking services…</span></div>';
  }
  try {
    const results = await Promise.allSettled([
      authFetch('/api/system?force=1').then(r => r.ok ? r.json() : {}),
      authFetch('/api/agents/running').then(r => r.ok ? r.json() : []),
      authFetch('/api/vmos/health').then(r => r.ok ? r.json() : { ok: false }),
      authFetch('/api/vmos/devices').then(r => r.ok ? r.json() : { devices: {} }),
      authFetch('/api/crypto').then(r => r.ok ? r.json() : {}),
      authFetch('/api/gateway/hermes/status').then(r => r.ok ? r.json() : { running: false }),
      authFetch('/api/analytics/overview').then(r => r.ok ? r.json() : {}),
      authFetch('/api/automation/status').then(r => r.ok ? r.json() : {}),
    ]);
    const sys = results[0].status === 'fulfilled' ? results[0].value : {};
    if (sys && sys.adb_devices) systemState = sys;

    monitoringState = {
      sys,
      running: results[1].status === 'fulfilled' ? (results[1].value || []) : [],
      vmos: {
        health: results[2].status === 'fulfilled' ? results[2].value : { ok: false },
        devices: results[3].status === 'fulfilled' ? (results[3].value?.devices || results[3].value || []) : [],
      },
      crypto: results[4].status === 'fulfilled' ? results[4].value : {},
      hermes: results[5].status === 'fulfilled' ? results[5].value : { running: false },
      analytics: results[6].status === 'fulfilled' ? results[6].value : {},
      automation: results[7].status === 'fulfilled' ? results[7].value : {},
      ts: Date.now(),
    };

    renderSystemStatusBar();
    renderAutomationMonitor();
    renderTaskMonitor();
    renderVMMonitor();
    renderRewardTracking();
    renderOverviewStats();
  } catch (e) {
    console.error('monitoring error:', e);
  }
}

function _statusClass(ok, warn) {
  if (ok) return 'ok';
  if (warn) return 'warn';
  return 'err';
}

function renderSystemStatusBar() {
  const bar = document.getElementById('system-status-bar');
  const meta = document.getElementById('system-status-meta');
  if (!bar) return;

  const sys = monitoringState.sys || systemState || {};
  const summary = sys.summary || {};
  const adbOnline = summary.devices_online || 0;
  const electrumOk = !!(monitoringState.crypto?.electrum);
  const vmosOk = !!(monitoringState.vmos?.health?.ok);
  const hermesOk = !!(monitoringState.hermes?.running);
  const agentsRunning = (monitoringState.running || []).length;

  const items = [
    { label: 'Backend', ok: true, detail: 'Flask API' },
    { label: 'ADB', ok: adbOnline > 0, warn: adbOnline === 0, detail: `${adbOnline} online` },
    { label: 'Electrum', ok: electrumOk, warn: !electrumOk, detail: electrumOk ? 'Connected' : 'Explorer fallback' },
    { label: 'VMOS API', ok: vmosOk, warn: monitoringState.vmos?.health?.configured === false, detail: vmosOk ? 'Connected' : (monitoringState.vmos?.health?.error || 'Offline') },
    { label: 'Hermes', ok: hermesOk, warn: !hermesOk, detail: hermesOk ? 'Running' : 'Stopped' },
    { label: 'Agents', ok: agentsRunning > 0, warn: agentsRunning === 0, detail: `${agentsRunning} running` },
  ];

  bar.innerHTML = items.map(it => `
    <div class="status-indicator ${_statusClass(it.ok, it.warn)}" title="${esc(it.detail)}">
      <span class="status-dot"></span>
      <span class="status-label">${esc(it.label)}</span>
    </div>`).join('');

  if (meta) {
    const ts = sys.timestamp || monitoringState.sys?.timestamp;
    const games = (summary.active_device_games || []).map(g => g.label).join(', ');
    meta.textContent = [
      ts ? `Last scan: ${fmtTime(ts)}` : '',
      games ? `Active: ${games}` : '',
    ].filter(Boolean).join(' · ') || 'Status refreshed';
  }
}

function renderAutomationMonitor() {
  const el = document.getElementById('automation-monitor');
  if (!el) return;

  const auto = monitoringState.automation || {};
  const pending = auto.pending_retries || {};
  const pendingKeys = Object.keys(pending);

  const rows = [];
  if (auto.supervisor !== false) {
    rows.push({
      title: 'Supervisor',
      sub: `Auto-retry: ${auto.auto_retry ? 'on' : 'off'} · max ${auto.max_retries || 0} · delay ${auto.retry_delay_sec || 0}s`,
      badge: 'running',
      badgeText: pendingKeys.length ? `Retry in ${pendingKeys.length}` : 'Active',
    });
  }

  (monitoringState.running || []).forEach(r => {
    const ag = normalizeAgent(S.agents[r.agent_id] || {});
    rows.push({
      title: ag.offer_name || r.agent_id,
      sub: `PID ${r.pid || '?'} · ${ag.skill || ag.account_id || ''}`,
      badge: 'running',
      badgeText: '▶ Running',
    });
  });

  const launcherProcs = (monitoringState.sys?.launcher_processes || systemState.launcher_processes || []);
  launcherProcs.forEach(p => {
    if ((monitoringState.running || []).some(r => r.agent_id === p.agent_id)) return;
    rows.push({
      title: p.agent_id || 'Agent',
      sub: `PID ${p.pid || '?'}`,
      badge: 'running',
      badgeText: '▶ Process',
    });
  });

  const processes = (monitoringState.sys?.processes || systemState.processes || []);
  processes.filter(p => p.name !== 'agent_runner').slice(0, 6).forEach(p => {
    rows.push({
      title: p.label || p.name || 'Process',
      sub: p.detail || '',
      badge: 'running',
      badgeText: '⚙ Active',
    });
  });

  Object.values(S.agents).map(normalizeAgent).filter(a => a.status === 'failed').slice(0, 4).forEach(a => {
    rows.push({
      title: a.offer_name,
      sub: (a.last_error || a.current_step || 'Failed').slice(0, 80),
      badge: 'error',
      badgeText: '❌ Failed',
    });
  });

  if (!rows.length) {
    el.innerHTML = '<div class="empty-state-panel"><p>No automation running. Start an agent from the Agents tab.</p></div>';
    return;
  }

  el.innerHTML = rows.map(r => `
    <div class="monitor-row">
      <div class="monitor-row-main">
        <div class="monitor-row-title">${esc(r.title)}</div>
        <div class="monitor-row-sub">${esc(r.sub)}</div>
      </div>
      <span class="monitor-badge ${esc(r.badge)}">${esc(r.badgeText)}</span>
    </div>`).join('');
}

function renderTaskMonitor() {
  const el = document.getElementById('task-monitor');
  if (!el) return;

  const cronJobs = monitoringState.sys?.cron_jobs || systemState.cron_jobs || [];
  const rows = cronJobs.slice(0, 12).map(j => ({
    title: (j.command || '').split('/').pop()?.split(' ')[0] || 'Cron job',
    sub: j.schedule || '',
    badge: 'idle',
    badgeText: '⏰ Scheduled',
  }));

  Object.values(S.agents).map(normalizeAgent).filter(a => a.status === 'in_progress').slice(0, 6).forEach(a => {
    rows.unshift({
      title: a.offer_name,
      sub: a.current_step || `${a.progress}% complete`,
      badge: 'running',
      badgeText: `${a.progress}%`,
    });
  });

  if (!rows.length) {
    el.innerHTML = '<div class="empty-state-panel"><p>No cron jobs detected. Configure Hermes schedules in Swarm tab.</p></div>';
    return;
  }

  el.innerHTML = rows.map(r => `
    <div class="monitor-row">
      <div class="monitor-row-main">
        <div class="monitor-row-title">${esc(r.title)}</div>
        <div class="monitor-row-sub">${esc(r.sub)}</div>
      </div>
      <span class="monitor-badge ${esc(r.badge)}">${esc(r.badgeText)}</span>
    </div>`).join('');
}

function renderVMMonitor() {
  const el = document.getElementById('vm-monitor');
  if (!el) return;

  const health = monitoringState.vmos?.health || {};
  const rawDev = monitoringState.vmos?.devices;
  let devices = [];
  if (Array.isArray(rawDev)) {
    devices = rawDev;
  } else if (rawDev?.devices && typeof rawDev.devices === 'object') {
    devices = Object.entries(rawDev.devices).map(([code, d]) => ({ ...d, pad_code: d.pad_code || code }));
  } else if (rawDev && typeof rawDev === 'object') {
    devices = Object.entries(rawDev).filter(([k]) => k !== 'ok' && k !== 'count' && k !== 'cached').map(([code, d]) => (
      typeof d === 'object' ? { ...d, pad_code: d.pad_code || code } : null
    )).filter(Boolean);
  }

  const online = devices.filter(d => (d.adb_connected || d.status === 'online' || d.tunnel_active)).length;
  const total = devices.length;
  const tunnels = devices.filter(d => d.tunnel_active || d.local_adb).length;

  el.innerHTML = `
    <div class="vm-monitor-grid">
      <div class="vm-monitor-tile">
        <div class="vm-val">${health.ok ? '✓' : '✗'}</div>
        <div class="vm-lbl">VMOS API</div>
      </div>
      <div class="vm-monitor-tile">
        <div class="vm-val">${total}</div>
        <div class="vm-lbl">Total VMs</div>
      </div>
      <div class="vm-monitor-tile">
        <div class="vm-val">${online}</div>
        <div class="vm-lbl">ADB Connected</div>
      </div>
      <div class="vm-monitor-tile">
        <div class="vm-val">${tunnels}</div>
        <div class="vm-lbl">Active Tunnels</div>
      </div>
    </div>
    ${devices.length ? `
      <div style="margin-top:0.5rem;">
        ${devices.slice(0, 8).map(d => {
          const name = d.pad_code || d.padCode || d.device_id || d.serial || '?';
          const st = d.adb_connected || d.tunnel_active ? 'running' : 'idle';
          const stText = d.adb_connected ? 'ADB' : d.tunnel_active ? 'Tunnel' : 'Offline';
          return `<div class="monitor-row">
            <div class="monitor-row-main">
              <div class="monitor-row-title">${esc(name)}</div>
              <div class="monitor-row-sub">${esc(d.skill || d.assigned_skill || d.model || '')}</div>
            </div>
            <span class="monitor-badge ${st}">${esc(stText)}</span>
          </div>`;
        }).join('')}
      </div>` : '<div class="empty-state-panel" style="margin-top:0.5rem;"><p>No VMOS devices synced. Open Devices tab to connect.</p></div>'}
  `;
}

// ── REWARD TRACKING ───────────────────────────────────────────────────
async function renderRewardTracking() {
  const k = monitoringState.analytics?.kpis || {};
  const netEl = document.getElementById('rw-net-profit');
  const todayEl = document.getElementById('rw-today');
  const pendingEl = document.getElementById('rw-pending');
  const successEl = document.getElementById('rw-success');
  if (!netEl) return;

  if (!monitoringState.analytics?.kpis) {
    try {
      const res = await authFetch('/api/analytics/overview');
      if (res.ok) monitoringState.analytics = await res.json();
    } catch (e) { /* silent */ }
  }

  const kpis = monitoringState.analytics?.kpis || k;
  netEl.textContent = fmtEur(kpis.net_profit_eur || 0);
  netEl.style.color = (kpis.net_profit_eur || 0) >= 0 ? 'var(--green)' : 'var(--red)';
  pendingEl.textContent = fmtEur(kpis.pending_eur || S.summary?.total_pending || 0);
  successEl.textContent = `${kpis.success_rate_pct || 0}%`;

  try {
    const tlRes = await authFetch('/api/analytics/timeline?days=1');
    if (tlRes.ok) {
      const tl = await tlRes.json();
      const today = (tl.series || []).slice(-1)[0];
      todayEl.textContent = fmtEur(today?.earned || 0);
    }
  } catch (e) {
    todayEl.textContent = fmtEur(0);
  }

  if (isTabActive('wallet')) renderWalletTimeline();
}

async function renderWalletTimeline() {
  const chart = document.getElementById('wallet-timeline-chart');
  if (!chart) return;
  try {
    const res = await authFetch('/api/analytics/timeline?days=14');
    if (!res.ok) throw new Error('timeline unavailable');
    const tl = await res.json();
    const series = tl.series || [];
    const maxEarned = Math.max(1, ...series.map(s => s.earned || 0));
    chart.innerHTML = series.map(s => {
      const h = Math.round(((s.earned || 0) / maxEarned) * 100);
      const spent = s.spent ? ` · spent €${Number(s.spent).toFixed(2)}` : '';
      return `<div class="spark-bar" style="height:${Math.max(4, h)}%" title="${esc(s.date)}: €${Number(s.earned || 0).toFixed(2)}${spent}"></div>`;
    }).join('') || '<div class="empty-state-panel"><p>No transaction history yet.</p></div>';
  } catch (e) {
    chart.innerHTML = '<div class="empty-state-panel"><p>Timeline unavailable.</p></div>';
  }
}

// ── MINING POOL DASHBOARDS (MaxPool + Abel Nakamoto) ──────────────────
let _miningCache = { ts: 0, data: null };

function _fmtHashrate(value, unit) {
  const v = Number(value);
  if (!Number.isFinite(v) || v <= 0) return '—';
  const u = unit || 'H/s';
  if (v >= 1e12) return `${(v / 1e12).toFixed(2)} TH/s`;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)} GH/s`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)} MH/s`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(2)} kH/s`;
  return `${v.toFixed(0)} ${u}`;
}

function _miningStatusBadge(status) {
  const map = {
    active: { cls: 'running', label: '▶ Mining' },
    idle: { cls: 'idle', label: '⏸ Idle' },
    offline: { cls: 'error', label: '● Offline' },
    error: { cls: 'error', label: '❌ Error' },
    not_configured: { cls: 'idle', label: '○ Not configured' },
  };
  return map[status] || { cls: 'idle', label: status || 'Unknown' };
}

function _renderMiningPanel(el, snap) {
  if (!el || !snap) return;

  if (!snap.configured) {
    const envHint = snap.provider === 'maxpool'
      ? 'MAXPOOL_API_URL'
      : 'ABEL_NAKAMOTO_API_URL / ABEL_RPC_URL';
    el.innerHTML = `
      <div class="mining-not-configured">
        <p>${esc(snap.message || 'Not configured')}</p>
        <code>Set ${esc(envHint)} in .env</code>
      </div>`;
    return;
  }

  if (snap.error) {
    el.innerHTML = `
      <div class="mining-not-configured">
        <p style="color:var(--red);">${esc(snap.error)}</p>
        <p>${esc(snap.message || '')}</p>
      </div>`;
    return;
  }

  const badge = _miningStatusBadge(snap.mining_status);
  const balanceUnit = snap.balance_unit || snap.reward_unit || '';
  const rewardUnit = snap.reward_unit || balanceUnit || '';

  el.innerHTML = `
    <div class="mining-status-line">
      <span class="monitor-badge ${badge.cls}">${badge.label}</span>
      <span style="color:var(--text-muted);">${snap.connected ? 'Connected' : 'Disconnected'}</span>
    </div>
    <div class="mining-kpi-row">
      <div class="mining-kpi">
        <div class="mining-kpi-label">Balance</div>
        <div class="mining-kpi-value">${snap.balance != null ? `${Number(snap.balance).toFixed(4)} ${esc(balanceUnit)}` : '—'}</div>
      </div>
      <div class="mining-kpi">
        <div class="mining-kpi-label">Hashrate</div>
        <div class="mining-kpi-value">${_fmtHashrate(snap.hashrate, snap.hashrate_unit)}</div>
      </div>
      <div class="mining-kpi">
        <div class="mining-kpi-label">Pending rewards</div>
        <div class="mining-kpi-value">${snap.rewards_pending != null ? `${Number(snap.rewards_pending).toFixed(4)} ${esc(rewardUnit)}` : '—'}</div>
      </div>
      <div class="mining-kpi">
        <div class="mining-kpi-label">Total paid</div>
        <div class="mining-kpi-value">${snap.rewards_total != null ? `${Number(snap.rewards_total).toFixed(4)} ${esc(rewardUnit)}` : '—'}</div>
      </div>
    </div>
    ${(snap.workers || []).length ? `
      <div class="mining-workers">
        <div style="font-size:0.6rem;font-weight:600;color:var(--text-muted);margin-bottom:0.25rem;">Workers (${snap.worker_count || snap.workers.length})</div>
        ${snap.workers.slice(0, 6).map(w => `
          <div class="mining-worker-row">
            <span>${esc(w.name || 'worker')}</span>
            <span>
              <span class="monitor-badge ${w.status === 'active' ? 'running' : 'idle'}">${esc(w.status || '—')}</span>
              ${_fmtHashrate(w.hashrate, w.hashrate_unit)}
            </span>
          </div>`).join('')}
      </div>` : '<div class="mining-meta">No worker data reported</div>'}
    <div class="mining-meta">Updated: ${fmtTime(snap.last_updated)}${snap.source ? ` · ${esc(String(snap.source).slice(0, 48))}` : ''}</div>
  `;
}

async function renderMiningPools(force) {
  const maxEl = document.getElementById('maxpool-panel');
  const abelEl = document.getElementById('abel-panel');
  if (!maxEl && !abelEl) return;

  const stale = !_miningCache.data || Date.now() - _miningCache.ts > 45000;
  if (!force && !stale && _miningCache.data) {
    _renderMiningPanel(maxEl, _miningCache.data.maxpool);
    _renderMiningPanel(abelEl, _miningCache.data.abel_nakamoto);
    return;
  }

  if (force || stale) {
    if (maxEl) maxEl.innerHTML = '<div class="panel-loading"><div class="spinner"></div><p>Loading MaxPool…</p></div>';
    if (abelEl) abelEl.innerHTML = '<div class="panel-loading"><div class="spinner"></div><p>Loading Abel Nakamoto…</p></div>';
  }

  try {
    const res = await authFetch('/api/mining/status');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    _miningCache = { ts: Date.now(), data };
    _renderMiningPanel(maxEl, data.maxpool);
    _renderMiningPanel(abelEl, data.abel_nakamoto);
  } catch (e) {
    const errSnap = {
      configured: true,
      connected: false,
      mining_status: 'error',
      error: e.message || 'Failed to load mining data',
      message: 'Check server logs and .env configuration',
      last_updated: new Date().toISOString(),
    };
    if (maxEl) _renderMiningPanel(maxEl, { ...errSnap, provider: 'maxpool', label: 'MaxPool' });
    if (abelEl) _renderMiningPanel(abelEl, { ...errSnap, provider: 'abel_nakamoto', label: 'Abel Nakamoto' });
  }
}
window.renderMiningPools = renderMiningPools;

// ── ANALYTICS TAB ─────────────────────────────────────────────────────
async function loadAnalytics() {
  const root = document.getElementById('analytics-root');
  if (!root) return;
  root.innerHTML = '<div class="panel-loading"><div class="spinner"></div><p>Loading analytics…</p></div>';
  try {
    const [ov, tl, hl] = await Promise.all([
      authFetch('/api/analytics/overview').then(r => r.json()),
      authFetch('/api/analytics/timeline?days=14').then(r => r.json()),
      authFetch('/api/analytics/agents/health').then(r => r.json()),
    ]);
    monitoringState.analytics = ov;
    const k = ov.kpis || {};
    const maxEarned = Math.max(1, ...(tl.series || []).map(s => s.earned || 0));
    const maxSpent = Math.max(1, ...(tl.series || []).map(s => s.spent || 0));

    root.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card"><div class="kpi-label">Net profit</div><div class="kpi-value">${fmtEur(k.net_profit_eur || 0)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Total earned</div><div class="kpi-value earn">${fmtEur(k.total_earned_eur || 0)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Total spent</div><div class="kpi-value">${fmtEur(k.total_spent_eur || 0)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Pending</div><div class="kpi-value">${fmtEur(k.pending_eur || 0)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Success rate</div><div class="kpi-value">${k.success_rate_pct || 0}%</div></div>
        <div class="kpi-card"><div class="kpi-label">Agents running</div><div class="kpi-value">${k.agents_running || 0}<span class="kpi-sub">/ ${k.agents_total || 0}</span></div></div>
      </div>
      <div class="tab-grid-2col">
        <div class="panel-card card">
          <h3 class="panel-title">📈 Revenue (14 days)</h3>
          <div class="spark-bars" role="img" aria-label="Earned per day chart">
            ${(tl.series || []).map(s => {
              const h = Math.round(((s.earned || 0) / maxEarned) * 100);
              return `<div class="spark-bar" style="height:${Math.max(4, h)}%" title="${esc(s.date)}: earned €${Number(s.earned || 0).toFixed(2)}"></div>`;
            }).join('')}
          </div>
        </div>
        <div class="panel-card card">
          <h3 class="panel-title">📉 Expenses (14 days)</h3>
          <div class="spark-bars" role="img" aria-label="Spent per day chart">
            ${(tl.series || []).map(s => {
              const h = Math.round(((s.spent || 0) / maxSpent) * 100);
              return `<div class="spark-bar spark-bar-spent" style="height:${Math.max(4, h)}%" title="${esc(s.date)}: spent €${Number(s.spent || 0).toFixed(2)}"></div>`;
            }).join('')}
          </div>
        </div>
      </div>
      <div class="panel-card card">
        <h3 class="panel-title">🤖 Agent health</h3>
        <div class="data-table-wrap">
          <table class="data-table">
            <thead><tr><th>Agent</th><th>Status</th><th>Progress</th><th>Skill</th><th>Device</th><th>Updated</th></tr></thead>
            <tbody>
              ${(hl.agents || []).slice(0, 50).map(a => `
                <tr>
                  <td>${esc(a.name)}</td>
                  <td><span class="status-pill status-${esc(a.status || 'idle')}">${esc(a.status || '—')}</span></td>
                  <td>${Number(a.progress || 0)}%</td>
                  <td class="mono">${esc(a.skill || '—')}</td>
                  <td class="mono">${esc(a.device_id || '—')}</td>
                  <td>${fmtTime(a.updated_at)}</td>
                </tr>`).join('') || '<tr><td colspan="6">No agents yet</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;

    renderRewardTracking();
  } catch (e) {
    root.innerHTML = '<div class="empty-state-panel"><h3>Analytics unavailable</h3><p>Could not load statistics. Check that you are signed in.</p></div>';
  }
}
window.loadAnalytics = loadAnalytics;

function renderActivityFeed() {
  const feed = document.getElementById('activity-feed');
  if (!feed) return;
  
  // Gather recent events from agents and transactions
  const items = [];
  const now = Date.now();
  
  // Agent events
  Object.values(S.agents).map(normalizeAgent).forEach(a => {
    const ts = a.updated_at || a.created_at;
    if (ts) items.push({ time: new Date(ts), text: `${a.status === 'in_progress' ? '▶' : a.status === 'completed' ? '✅' : a.status === 'failed' ? '❌' : '⏸'} ${a.offer_name || 'Agent'}: ${a.status}`, ts });
  });
  
  // Sort by time, newest first, take 20
  items.sort((a,b) => b.time - a.time);
  const recent = items.slice(0, 20);
  
  if (!recent.length) {
    feed.innerHTML = '<div class="feed-item"><span class="feed-time">--</span> No activity yet. Start an agent to see progress.</div>';
    return;
  }
  
  feed.innerHTML = recent.map(i => {
    const t = i.time;
    const timeStr = t.toLocaleTimeString('de-DE', {hour:'2-digit',minute:'2-digit'});
    return `<div class="feed-item"><span class="feed-time">${timeStr}</span> ${esc(i.text)}</div>`;
  }).join('');
}

function normalizeOffersList(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.offers)) return data.offers;
  if (typeof data === 'object') {
    return Object.entries(data)
      .filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v))
      .map(([key, o]) => ({
        ...o,
        id: o.id || key,
        title: o.title || o.name || key,
        game_name: o.game_name || o.name || key,
        reward_eur: Number(o.reward_eur ?? o.reward_value ?? 0) || 0,
      }));
  }
  return [];
}

async function loadOverviewOffers() {
  const el = document.getElementById('overview-offers');
  if (!el) return;
  el.innerHTML = '<div class="panel-loading"><div class="spinner"></div><p>Loading offers…</p></div>';
  try {
    const res = await authFetch('/api/offers');
    const data = await res.json();
    const offers = normalizeOffersList(data);
    if (!offers.length) {
      el.innerHTML = '<div class="empty-state-panel"><h3>No offers loaded</h3><p>Run a Freecash scan or import offers to populate this panel.</p></div>';
      return;
    }
    const top = offers.sort((a, b) => (b.reward_eur || 0) - (a.reward_eur || 0)).slice(0, 10);
    el.innerHTML = top.map(o => `
      <div class="offer-row">
        <div class="offer-row-main">
          <span class="offer-name">${esc(o.game_name || o.title || '?')}</span>
          <span class="offer-type">${esc(o.type || o.category || '')}</span>
        </div>
        <span class="offer-reward">${fmtEur(o.reward_eur || 0)}</span>
      </div>
    `).join('');
  } catch (e) {
    if (isNetworkError(e)) {
      panelOffline('overview-offers');
    } else {
      el.innerHTML = '<div class="empty-state-panel"><h3>Offers unavailable</h3><p>Could not load offer catalog.</p></div>';
    }
  }
}

function renderAccounts() {
  const list = document.getElementById('account-list');
  const accounts = Object.values(S.accounts);
  if (!accounts.length) {
    list.innerHTML = '<div style="padding:1rem;color:var(--text-muted);text-align:center;">No accounts</div>';
    return;
  }
  list.innerHTML = accounts.map(a => {
    const wallet = S.wallets[a.id];
    const balance = wallet ? wallet.current_balance : (a.current_balance || 0);
    const earned = wallet ? wallet.total_earned : (a.total_earned || 0);
    const spent = wallet ? wallet.total_spent : 0;
    const myAgents = Object.values(S.agents).map(normalizeAgent).filter(ag => ag.account_id === a.id);
    const dots = myAgents.map(ag => {
      let cls = 'dot-running';
      if (ag.status === 'completed') cls = 'dot-completed';
      else if (ag.status === 'paused') cls = 'dot-paused';
      else if (ag.status === 'failed') cls = 'dot-failed';
      return `<span class="acct-agent-dot ${cls}" title="${esc(ag.offer_name)}: ${ag.status}"></span>`;
    }).join('');
    const sel = S.selectedAccount === a.id ? ' selected' : '';
    const roi = earned > 0 ? ((balance / earned)*100).toFixed(0) : 0;

    return `
      <div class="account-card${sel}" onclick="selectAccount('${a.id}')">
        <div class="acct-header">
          <div>
            <div class="acct-name">${esc(a.name)}</div>
            <div class="acct-device">📱 ${esc(a.device_name)}</div>
          </div>
          <span class="acct-status status-${a.status}">${a.status}</span>
        </div>
        <div class="acct-balance">
          <span class="bal-label">Balance: </span>
          <span class="bal-value">${fmtEur(balance)}</span>
        </div>
        <div class="acct-meta-grid">
          <span class="meta-label">Earned</span><span class="meta-value earn">${fmtEur(earned)}</span>
          <span class="meta-label">Spent</span><span class="meta-value spend">-${fmtEur(spent)}</span>
          <span class="meta-label">ROI</span><span class="meta-value">${roi}%</span>
        </div>
        <div class="acct-agents">${dots || '<span style="font-size:0.55rem;color:var(--text-dim);">no agents</span>'}</div>
      </div>`;
  }).join('');
}

function selectAccount(id) {
  S.selectedAccount = S.selectedAccount === id ? null : id;
  renderAccounts();
  if (S.selectedAccount) {
    document.getElementById('wallet-account-select').value = id;
    S.walletAccount = id;
    renderWallet();
  }
  renderAgents();
}

// ── AGENTS ────────────────────────────────────────────────────────────
function renderAgents() {
  const grid = document.getElementById('agent-grid');
  if (!grid) return;
  let agents = Object.values(S.agents).map(normalizeAgent);
  if (S.selectedAccount) agents = agents.filter(a => a.account_id === S.selectedAccount);
  if (S.agentFilter !== 'all') agents = agents.filter(a => a.status === S.agentFilter);
  if (!agents.length) {
    grid.innerHTML = '<div style="padding:2rem;color:var(--text-muted);text-align:center;">No agents</div>';
    return;
  }

  // sort
  agents.sort((a, b) => {
    const o = { in_progress: 0, failed: 1, paused: 2, stopped: 3, completed: 4 };
    return (o[a.status] ?? 5) - (o[b.status] ?? 5);
  });

  grid.innerHTML = agents.map(a => {
    const acct = S.accounts[a.account_id];
    const statusCls = a.status || 'idle';
    const statusEmoji = { in_progress: '🟢 ', completed: '✅ ', paused: '⏸ ', failed: '🔴 ', stopped: '⏹ ' }[a.status] || '⚪ ';
    const fillCls = a.status === 'completed' ? 'completed' : a.status === 'paused' ? 'paused' : a.status === 'failed' ? 'failed' : 'running';
    const rewardIcon = a.reward_currency === 'USD' ? '$' : '€';

    let timeInfo = '';
    if (a.time_remaining_hours > 0) timeInfo = `<span class="meta-item">⏱ ${Math.floor(a.time_remaining_hours)}h left</span>`;
    if (a.estimated_completion && a.status === 'in_progress') timeInfo += `<span class="meta-item">📅 ${fmtTime(a.estimated_completion)}</span>`;

    const errorBanner = a.error_count > 0 && a.last_error
      ? `<div class="agent-error-banner" title="${esc(a.last_error)}">⚠ ${a.error_count}: ${esc(a.last_error)}</div>` : '';

    return `
      <div class="agent-card ${statusCls}" data-agent-id="${a.id}" onclick="openAgentDetail('${a.id}')">
        <div class="agent-live-dot${runningAgentIds.has(a.id) ? ' visible' : ''}"></div>
        <div class="agent-top-row">
          <div class="agent-offer">
            <span class="agent-offer-icon">${statusEmoji}</span>
            ${esc(a.offer_name)}
          </div>
          <span class="agent-reward-pill">${rewardIcon}${fmtNum(a.reward_amount)}</span>
        </div>
        <div class="agent-task-row">
          <span>${esc(a.task_description)}</span>
          <span class="agent-account-tag">${esc(acct?.name || a.account_id || '—')}</span>
        </div>
        <div class="agent-step-row">▸ ${esc(a.current_step || '—')}</div>
        <div class="progress-bar">
          <div class="progress-fill ${fillCls}" style="width:${Math.max(0, Math.min(100, a.progress))}%"></div>
        </div>
        <div class="agent-meta-row">
          <span class="meta-item">📊 ${a.progress}%</span>
          <span class="meta-item">🔁 ${a.cycle_count || 0}</span>
          ${a.cards_drawn > 0 ? `<span class="meta-item">🃏 ${a.cards_drawn}</span>` : ''}
          ${a.stars_earned > 0 ? `<span class="meta-item">⭐ ${a.stars_earned}</span>` : ''}
          ${timeInfo}
        </div>
        ${errorBanner}
      </div>`;
  }).join('');
}

// ── AGENT DETAIL MODAL ────────────────────────────────────────────────
function openAgentDetail(id) {
  const a = normalizeAgent(S.agents[id]);
  if (!a.id) return;
  const acct = S.accounts[a.account_id];
  const wallet = S.wallets[a.account_id];
  const earned = wallet?.total_earned || 0;
  const spent = wallet?.total_spent || 0;

  document.getElementById('modal-title').innerHTML = `${a.status === 'in_progress' ? '🟢' : a.status === 'completed' ? '✅' : '⏸'} ${esc(a.offer_name)}`;
  document.getElementById('modal-body').innerHTML = `
    <div class="detail-grid">
      <div class="detail-item"><label>Status</label><span>${a.status.replace('_',' ')}</span></div>
      <div class="detail-item"><label>Progress</label><span>${a.progress}%</span></div>
      <div class="detail-item"><label>Account</label><span>${esc(acct?.name || a.account_id)}</span></div>
      <div class="detail-item"><label>Device</label><span>${esc(a.device_id || 'N/A')}</span></div>
      <div class="detail-item"><label>Skill</label><span style="font-family:var(--font-mono);font-size:0.7rem;">${esc(a.skill)}</span></div>
      <div class="detail-item"><label>Reward</label><span style="color:var(--green)">${a.reward_currency==='USD'?'$':'€'} ${fmtNum(a.reward_amount)}</span></div>
      <div class="detail-item"><label>Cycles</label><span>${a.cycle_count}</span></div>
      <div class="detail-item"><label>Cards/Stars</label><span>${a.cards_drawn||0} 🃏 / ${a.stars_earned||0} ⭐</span></div>
      <div class="detail-item"><label>Errors</label><span style="color:${a.error_count>0?'var(--red)':'var(--green)'}">${a.error_count}</span></div>
      <div class="detail-item"><label>Started</label><span>${fmtTime(a.started_at)}</span></div>
      <div class="detail-item"><label>Updated</label><span>${fmtTime(a.updated_at)}</span></div>
      ${a.time_remaining_hours > 0 ? `<div class="detail-item"><label>Time Left</label><span>${Math.floor(a.time_remaining_hours)}h</span></div>` : ''}
    </div>
    <div class="progress-bar" style="height:8px;margin-bottom:0.8rem;">
      <div class="progress-fill ${a.status==='completed'?'completed':'running'}" style="width:${a.progress}%"></div>
    </div>
    <div class="detail-item" style="margin-bottom:0.4rem;"><label>Current Step</label><span style="color:var(--accent)">▸ ${esc(a.current_step)}</span></div>
    ${a.last_action ? `<div class="detail-item" style="margin-bottom:0.4rem;"><label>Last Action</label><span>${esc(a.last_action)}</span></div>` : ''}
    ${a.last_error ? `<div class="agent-error-banner" style="margin-bottom:0.5rem;">Last error: ${esc(a.last_error)}</div>` : ''}
    <h4 style="font-size:0.7rem;margin-bottom:0.4rem;">📋 Log (${(a.logs||[]).length} entries)</h4>
    <div class="log-list">${(a.logs||[]).slice(-20).reverse().map(l => `
      <div class="log-entry">
        <span class="log-time">${fmtTime(l.timestamp)}</span>
        <span class="log-level log-${l.level}">${l.level}</span>
        <span class="log-msg">${esc(l.message)}</span>
      </div>`).join('') || '<div style="color:var(--text-muted);font-size:0.7rem;">No entries</div>'}</div>
  `;

  const footer = document.getElementById('modal-footer');
  let btns = '';
  if (a.status === 'in_progress') {
    btns += `<button class="btn btn-yellow" onclick="agentAction('${id}','pause')">⏸ Pause</button>`;
    btns += `<button class="btn btn-red" onclick="agentAction('${id}','stop')">⏹ Stop</button>`;
  } else if (a.status === 'paused') {
    btns += `<button class="btn btn-green" onclick="agentAction('${id}','start')">▶ Resume</button>`;
    btns += `<button class="btn btn-red" onclick="agentAction('${id}','stop')">⏹ Stop</button>`;
  } else if (a.status === 'stopped' || a.status === 'failed') {
    btns += `<button class="btn btn-green" onclick="agentAction('${id}','start')">▶ Restart</button>`;
  }
  footer.innerHTML = btns;

  document.getElementById('agent-modal').classList.add('open');
}

function closeAgentModal(e) {
  if (e && e.target !== document.getElementById('agent-modal')) return;
  document.getElementById('agent-modal').classList.remove('open');
}

async function agentAction(id, action) {
  try {
    const res = await authFetch(`/api/agents/${id}/${action}`, { method: 'POST' });
    if (res.ok) {
      await refreshAll();
      openAgentDetail(id);
    }
  } catch(e) { console.error('agent action:', e); }
}

// ── WALLET ────────────────────────────────────────────────────────────
function renderWallet() {
  const sel = document.getElementById('wallet-account-select');
  const walletIds = Object.keys(S.wallets);

  if (sel.children.length === 0) {
    sel.innerHTML = walletIds.map(id => {
      const w = S.wallets[id];
      return `<option value="${id}">${esc(w.account_name)}</option>`;
    }).join('');
    if (walletIds.length > 0) S.walletAccount = walletIds[0];
  }
  if (!S.walletAccount && walletIds.length > 0) S.walletAccount = walletIds[0];
  sel.value = S.walletAccount || '';

  const wallet = S.wallets[S.walletAccount];
  if (!wallet) {
    document.getElementById('wallet-summary').innerHTML = '<div style="padding:1rem;color:var(--text-muted);text-align:center;">No wallet</div>';
    document.getElementById('tx-list').innerHTML = '';
    return;
  }

  const net = wallet.current_balance || 0;
  const earned = wallet.total_earned || 0;
  const spent = wallet.total_spent || 0;
  const pending = wallet.pending_rewards || 0;

  // Wallet summary
  document.getElementById('wallet-summary').innerHTML = `
    <div class="wallet-stat net-row">
      <div class="ws-label">Net Balance</div>
      <div class="ws-value net" style="color:${net>=0?'var(--green)':'var(--red)'}">${fmtEur(net)}</div>
    </div>
    <div class="wallet-stat"><div class="ws-label">Earned</div><div class="ws-value earn">${fmtEur(earned)}</div></div>
    <div class="wallet-stat"><div class="ws-label">Spent</div><div class="ws-value spend">-${fmtEur(spent)}</div></div>
    <div class="wallet-stat"><div class="ws-label">Pending</div><div class="ws-value" style="color:var(--yellow);">${fmtEur(pending)}</div></div>
  `;

  // Mini chart
  drawWalletChart(earned, spent, net);
  renderWalletTimeline();

  // Transactions list
  const txs = (wallet.transactions || []).slice(0, 10);
  document.getElementById('tx-list').innerHTML = txs.map(tx => {
    const cls = tx.type === 'reward' ? 'tx-reward' : 'tx-purchase';
    const amtCls = tx.type === 'reward' ? 'earn' : 'spend';
    const icon = tx.type === 'reward' ? '💰' : '🛒';
    const sign = tx.type === 'reward' ? '+' : '-';
    return `
      <div class="tx-item ${cls}">
        <div class="tx-icon">${icon}</div>
        <div class="tx-details">
          <div class="tx-source">${esc(tx.source)}</div>
          <div class="tx-meta">${fmtTime(tx.timestamp)} · ${esc(tx.skill||'manual')} · ${tx.status}</div>
        </div>
        <div class="tx-amount ${amtCls}">${sign}${Math.abs(tx.amount).toFixed(2)} ${tx.currency||'EUR'}</div>
      </div>`;
  }).join('') || '<div style="padding:1rem;color:var(--text-muted);text-align:center;font-size:0.7rem;">No transactions</div>';
}

function drawWalletChart(earned, spent, net) {
  const canvas = document.getElementById('wallet-chart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;

  ctx.clearRect(0, 0, W, H);

  // Bar chart: earned (green bar), spent (red bar), net (blue line)
  const maxVal = Math.max(earned, spent, 1);
  const barW = 50;
  const gap = 20;
  const startX = (W - barW*2 - gap) / 2;
  const scale = (H - 30) / maxVal;

  // Earned bar
  const earnedH = earned * scale;
  ctx.fillStyle = 'rgba(63,185,80,0.6)';
  ctx.fillRect(startX, H - 15 - earnedH, barW, earnedH);
  ctx.fillStyle = '#3fb950';
  ctx.font = '9px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Earned', startX + barW/2, H - 2);
  ctx.fillText(fmtEur(earned), startX + barW/2, H - 18 - earnedH);

  // Spent bar
  const spentH = spent * scale;
  ctx.fillStyle = 'rgba(248,81,73,0.6)';
  ctx.fillRect(startX + barW + gap, H - 15 - spentH, barW, spentH);
  ctx.fillStyle = '#f85149';
  ctx.fillText('Spent', startX + barW + gap + barW/2, H - 2);
  ctx.fillText('-' + fmtEur(spent), startX + barW + gap + barW/2, H - 18 - spentH);

  // Net line
  const netY = Math.max(0, H - 15 - (net * scale));
  ctx.strokeStyle = '#58a6ff';
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 2]);
  ctx.beginPath();
  ctx.moveTo(0, netY);
  ctx.lineTo(W, netY);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#58a6ff';
  ctx.fillText('Net: ' + fmtEur(net), W/2, Math.max(12, netY - 4));
}

// ── GENERIC MODALS ────────────────────────────────────────────────────
function showModal(id) {
  const el = document.getElementById(id);
  if (el) {
    el.classList.add('open');
    el.style.display = '';
  }
}

function hideModal(id, e) {
  if (e && e.target !== e.currentTarget) return;
  const el = document.getElementById(id);
  if (el) {
    el.classList.remove('open');
    el.style.display = 'none';
  }
}
window.showModal = showModal;
window.hideModal = hideModal;

function openAddAccountModal() {
  const name = document.getElementById('new-acc-name');
  const email = document.getElementById('new-acc-email');
  const device = document.getElementById('new-acc-device');
  if (name) name.value = '';
  if (email) email.value = '';
  if (device) device.value = '';
  showModal('add-account-modal');
}
window.openAddAccountModal = openAddAccountModal;

async function addAccount() {
  const name = (document.getElementById('new-acc-name')?.value || '').trim();
  const email = (document.getElementById('new-acc-email')?.value || '').trim();
  const deviceId = (document.getElementById('new-acc-device')?.value || '').trim();
  if (!name) {
    if (typeof toast === 'function') toast('Account name is required', 'warn');
    return;
  }
  try {
    const res = await authFetch('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ name, email, device_id: deviceId }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    hideModal('add-account-modal');
    if (typeof toast === 'function') toast(`Account "${name}" created`, 'success');
    await refreshAll();
  } catch (e) {
    console.error('addAccount:', e);
    if (typeof toast === 'function') toast(e.message || 'Could not create account', 'warn');
  }
}
window.addAccount = addAccount;

// ── TRANSACTION MODAL ─────────────────────────────────────────────────
function openTxModal() {
  const sel = document.getElementById('tx-account');
  sel.innerHTML = Object.entries(S.wallets).map(([id, w]) =>
    `<option value="${id}">${esc(w.account_name)}</option>`
  ).join('');
  document.getElementById('tx-form').reset();
  document.getElementById('tx-modal').classList.add('open');
}
function closeTxModal(e) {
  if (e && e.target !== document.getElementById('tx-modal')) return;
  document.getElementById('tx-modal').classList.remove('open');
}
async function submitTransaction(e) {
  e.preventDefault();
  const accountId = document.getElementById('tx-account').value;
  const type = document.getElementById('tx-type').value;
  const amount = parseFloat(document.getElementById('tx-amount').value);
  const source = document.getElementById('tx-source').value;
  const skill = document.getElementById('tx-skill').value;
  const agent = document.getElementById('tx-agent').value;

  if (!accountId || isNaN(amount)) return;
  const body = {
    type, amount, source, currency: 'EUR',
    skill: skill || null, agent_id: agent || null,
  };
  try {
    await authFetch(`/api/wallets/${accountId}/transaction`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    closeTxModal();
    await refreshAll();
  } catch(e) { console.error('tx error:', e); }
}

// ── OFFERS MODAL ──────────────────────────────────────────────────────
async function openOffersModal() {
  document.getElementById('offers-modal').classList.add('open');
  try {
    const res = await authFetch('/api/offers');
    const data = await res.json();
    const offers = data.offers || data || [];
    const body = document.getElementById('offers-body');

    if (!offers.length && !data.supported_skills) {
      body.innerHTML = '<div style="padding:2rem;text-align:center;color:var(--text-muted);">No offer data loaded yet. Run freecash_scraper.py first.</div>';
      return;
    }

    // Build from skill tree
    const skills = [
      { name: 'Big Farm Homestead', skill: 'big-farm-homestead-automation', reward: 96.37, currency: 'EUR', device: 'cb39e2e9', time: '7d', status: 'active' },
      { name: 'Disney Solitaire', skill: 'disney-solitaire-vision-automation', reward: 952.00, currency: 'EUR', device: 'cb39e2e9', time: '90d', status: 'active' },
      { name: 'Sicodice Faucet', skill: 'dice-faucet', reward: 33.00, currency: 'USD', device: 'web', time: 'ongoing', status: 'active' },
      { name: 'Bitvest Dice', skill: 'bitvest-dice', reward: 15.00, currency: 'USD', device: 'vmos', time: 'ongoing', status: 'paused' },
      { name: 'Dice Dreams', skill: 'dice-dreams-continuous', reward: 35.45, currency: 'EUR', device: 'cb39e2e9', time: '3d', status: 'completed' },
      { name: 'Monopoly Go', skill: 'mobile-collection-gaming', reward: 120.00, currency: 'EUR', device: 'RF8M705VHEL', time: '14d', status: 'pending' },
    ];

    body.innerHTML = `
      <table class="offers-table">
        <thead><tr><th>Offer</th><th>Skill</th><th>Reward</th><th>Device</th><th>Time</th><th>Status</th></tr></thead>
        <tbody>${skills.map(s => {
          const stCls = s.status === 'active' ? 'status-active' : s.status === 'completed' ? 'status-active' : 'status-paused';
          return `<tr>
            <td><strong>${esc(s.name)}</strong></td>
            <td style="font-family:var(--font-mono);font-size:0.7rem;">${esc(s.skill)}</td>
            <td style="color:var(--green);font-weight:600;">${s.currency==='USD'?'$':'€'}${s.reward.toFixed(2)}</td>
            <td>${esc(s.device)}</td>
            <td>${esc(s.time)}</td>
            <td><span class="acct-status ${stCls}">${s.status}</span></td>
          </tr>`;
        }).join('')}</tbody>
      </table>
    `;
  } catch(e) {
    document.getElementById('offers-body').innerHTML = '<div style="padding:2rem;color:var(--red);">Failed to load offers</div>';
  }
}
function closeOffersModal(e) {
  if (e && e.target !== document.getElementById('offers-modal')) return;
  document.getElementById('offers-modal').classList.remove('open');
}

// ── CRYPTO ────────────────────────────────────────────────────────────
async function renderCrypto() {
  try {
    const [walRes, rateRes] = await Promise.all([
      authFetch('/api/crypto/wallets'),
      authFetch('/api/crypto/rate'),
    ]);
    const wallets = await walRes.json();
    const rate = await rateRes.json();
    document.getElementById('crypto-rate').textContent = `1 LTC = €${(rate.ltc_eur||0).toFixed(2)}`;

    // Electrum status + mnemonic
    try {
      const snapRes = await authFetch('/api/crypto');
      const snap = await snapRes.json();
      const elStatus = document.getElementById('electrum-status');
      if (snap.electrum) {
        const el = snap.electrum;
        elStatus.innerHTML = `🔌 Electrum v${el.version||'?'} · ${el.address_count||0} addr · ${el.confirmed_ltc?.toFixed(8)||0} LTC · synced @ ${el.blockchain_height||'?'}`;
        elStatus.style.color = 'var(--green)';
        
        // ── Pending Transactions ──
        const pendingEl = document.getElementById('pending-txs-section');
        if (pendingEl) {
          const pending = el.pending_txs || [];
          if (pending.length) {
            const ltcRate = snap.ltc_eur_rate || 46;
            pendingEl.innerHTML = `
              <div style="border-top:1px solid var(--border);padding-top:0.4rem;margin-top:0.4rem;">
                <div style="font-size:0.65rem;font-weight:600;margin-bottom:0.3rem;">⏳ Pending (${pending.length})</div>
                ${pending.map(tx => {
                  const dir = tx.incoming ? '📥' : '📤';
                  const cls = tx.incoming ? 'var(--green)' : 'var(--red)';
                  const amt = tx.amount_ltc.toFixed(8);
                  const eur = (tx.amount_ltc * ltcRate).toFixed(2);
                  // Estimate: LTC block time ~2.5 min, 6 conf for final
                  const estMins = tx.incoming ? '~2-15 min' : '~10-60 min';
                  const feeInfo = tx.fee_sat ? ` · fee: ${tx.fee_sat} sat` : '';
                  return `
                    <div style="font-size:0.6rem;padding:0.25rem;margin-bottom:1px;background:var(--bg-elevated);border-radius:3px;display:flex;justify-content:space-between;align-items:center;">
                      <span>${dir} <span style="color:${cls};font-weight:600;">${amt} LTC</span> (€${eur})</span>
                      <span style="color:var(--text-muted);font-size:0.55rem;">${estMins}${feeInfo}</span>
                    </div>
                    <div style="font-size:0.5rem;color:var(--text-muted);padding:0 0.25rem 0.25rem;word-break:break-all;">${tx.txid.slice(0,24)}…</div>
                  `;
                }).join('')}
              </div>`;
          } else {
            pendingEl.innerHTML = '';
          }
        }
      } else {
        elStatus.innerHTML = '🔌 Electrum offline · using block explorer';
        elStatus.style.color = 'var(--yellow)';
      }

      // Seed status only — mnemonic never rendered in DOM
      const seedInfo = snap.seed || snap.mnemonic || {};
      const seedEl = document.getElementById('mnemonic-section');
      if (seedEl) {
        const configured = seedInfo.configured || seedInfo.ok;
        seedEl.innerHTML = `
          <div class="mnemonic-box" style="opacity:0.9;">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0.3rem;">
              <span style="font-weight:700;font-size:0.75rem;">Wallet seed</span>
              <span class="badge ${configured ? 'badge-success' : 'badge-muted'}">${configured ? 'secured offline' : 'not configured'}</span>
            </div>
            <div style="font-size:0.65rem;color:var(--text-muted);line-height:1.5;">
              Seed phrases are never exposed through the dashboard API. Recover offline from your Electrum backup only.
            </div>
          </div>`;
        const addr = (snap.electrum?.addresses?.[0]) || '';
        if (addr) generateQR(addr);
      }

      const cryptoWallets = document.getElementById('crypto-wallets');
      const tracked = snap.wallets || [];
      if (tracked.length) {
        cryptoWallets.innerHTML = tracked.map(w => `
          <div class="crypto-wallet-row">
            <div class="crypto-info">
              <div class="crypto-label">${esc(w.label)} (${w.coin})</div>
              <div class="crypto-addr" title="${esc(w.address)}">${esc(w.address.slice(0,16))}…</div>
            </div>
            <div class="crypto-balance">
              <div style="font-weight:700;">${w.balance_ltc?.toFixed(8)||0} LTC</div>
              <div style="font-size:0.55rem;color:var(--text-muted);">€${w.balance_eur?.toFixed(2)||0}</div>
            </div>
            <button class="crypto-remove" onclick="removeCryptoWallet('${esc(w.name)}')" title="Remove">✕</button>
          </div>
        `).join('');
      } else {
        cryptoWallets.innerHTML = '<div style="font-size:0.65rem;color:var(--text-muted);padding:0.3rem;">No crypto wallets tracked</div>';
      }
      document.getElementById('crypto-total').textContent = `Total: ${snap.total_ltc?.toFixed(8)||0} LTC (€${snap.total_eur?.toFixed(2)||0})`;
      
      // Feed header stats
      S._cryptoLtc = snap.total_ltc || 0;
      S._cryptoPendingEur = (snap.electrum?.pending_incoming_ltc || 0) * snap.ltc_eur_rate;
      renderHeader();
    } catch(e) {}
  } catch(e) {}
}

function toggleMnemonic() {
  const words = document.getElementById('mnemonic-words');
  const btn = document.getElementById('mnemonic-toggle');
  if (!words || !btn) return;
  if (words.style.display === 'none') {
    words.style.display = 'block';
    btn.textContent = '🙈 Hide';
  } else {
    words.style.display = 'none';
    btn.textContent = '👁 Show';
  }
}

// ── QR Code (Modal) ────────────────────────────────────────────────────
let _qrAddress = '';

function generateQR(address) {
  if (!address || address === 'ltc1q...') return;
  _qrAddress = address;
  
  // Update inline address display
  const addrEl = document.getElementById('receive-addr');
  if (addrEl) addrEl.textContent = address;
}

function showQRModal() {
  if (!_qrAddress) return;
  
  // Update modal address
  document.getElementById('qr-modal-addr').textContent = _qrAddress;
  document.getElementById('qr-modal').style.display = 'flex';
  
  // Generate QR in modal
  const container = document.getElementById('qr-modal-container');
  if (!container) return;
  container.innerHTML = ''; // clear
  
  try {
    if (typeof QRCode !== 'undefined') {
      new QRCode(container, {
        text: _qrAddress,
        width: 256,
        height: 256,
        colorDark: '#000000',
        colorLight: '#ffffff',
        correctLevel: QRCode.CorrectLevel.M
      });
    } else {
      container.innerHTML = `<div style="width:256px;height:256px;display:flex;align-items:center;justify-content:center;background:#fff;color:#000;font-size:12px;text-align:center;padding:8px;">QR library not loaded</div>`;
    }
  } catch(e) {
    container.innerHTML = `<div style="width:256px;height:256px;display:flex;align-items:center;justify-content:center;background:#fff;color:red;">QR error</div>`;
  }
}

function closeQRModal(e) {
  if (e && e.target !== document.getElementById('qr-modal')) return;
  document.getElementById('qr-modal').style.display = 'none';
}

function copyAddressFromModal() {
  if (!_qrAddress) return;
  navigator.clipboard.writeText(_qrAddress).then(() => {
    const el = document.getElementById('qr-modal-copied');
    if (el) { el.style.display = 'block'; setTimeout(() => { el.style.display = 'none'; }, 2000); }
  }).catch(() => {
    const ta = document.createElement('textarea');
    ta.value = _qrAddress;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    alert('Copied: ' + _qrAddress.slice(0,20) + '...');
  });
}

function copyAddress() {
  const addr = document.getElementById('receive-addr')?.textContent;
  if (!addr || addr === 'ltc1q...') return;
  navigator.clipboard.writeText(addr).then(() => {
    const btn = document.querySelector('#receive-addr + button, button[onclick*=\"copyAddress\"]');
    if (btn) {
      const orig = btn.textContent;
      btn.textContent = '✅ Copied!';
      setTimeout(() => { btn.textContent = orig; }, 2000);
    }
  }).catch(() => {
    // Fallback for non-HTTPS
    const ta = document.createElement('textarea');
    ta.value = addr;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    alert('Address copied: ' + addr.slice(0,20) + '...');
  });
}

async function sendLTC() {
  const address = document.getElementById('send-address')?.value?.trim();
  const amount = document.getElementById('send-amount')?.value;
  const statusEl = document.getElementById('send-status');
  
  if (!address) { statusEl.innerHTML = '<span style=\"color:var(--red);\">Enter destination address</span>'; return; }
  if (!amount || parseFloat(amount) <= 0) { statusEl.innerHTML = '<span style=\"color:var(--red);\">Enter valid amount</span>'; return; }
  
  statusEl.innerHTML = '<span style=\"color:var(--yellow);\">⏳ Sending...</span>';
  
  try {
    const res = await authFetch('/api/crypto/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address, amount: parseFloat(amount) })
    });
    const data = await res.json();
    if (data.ok) {
      statusEl.innerHTML = `<span style=\"color:var(--green);\">✅ Sent! TXID: ${(data.txid||'?').slice(0,16)}...</span>`;
      setTimeout(() => renderCrypto(), 3000);
    } else {
      statusEl.innerHTML = `<span style=\"color:var(--red);\">❌ ${esc(data.error||'Failed')}</span>`;
    }
  } catch(e) {
    statusEl.innerHTML = `<span style=\"color:var(--red);\">❌ ${esc(e.message)}</span>`;
  }
}

function openCryptoAdd() {
  const name = prompt('Wallet label (e.g. "main-wallet"):');
  if (!name) return;
  const address = prompt('LTC address:');
  if (!address) return;
  authFetch('/api/crypto/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, address, coin: 'LTC' })
  }).then(() => renderCrypto());
}

async function removeCryptoWallet(name) {
  if (!confirm(`Remove wallet "${name}"?`)) return;
  await authFetch('/api/crypto/remove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name })
  });
  renderCrypto();
}

// ══════════════════════════════════════════════════════════════════════════
//  VMOS Cloud Device Management
// ══════════════════════════════════════════════════════════════════════════
S.vmos = { devices: {}, loaded: false, summonPadCode: null };

function toggleVMOSPanel() { switchTab('devices'); }
function toggleScreenPanel() { switchTab('devices'); }
async function toggleSwarmPanel() { switchTab('swarm'); }
async function toggleGatewayPanel() { switchTab('gateway'); }

function refreshVMOS(forceCloud = false) {
  const grid = document.getElementById('vmos-device-grid');
  if (!grid) return;
  panelLoading('vmos-device-grid', 'Loading VMOS devices…');

  authFetch('/api/vmos/health').then(r => r.json()).then(h => {
    const dot = document.getElementById('vmos-status-dot');
    if (dot) {
      if (h.ok) {
        dot.textContent = '●';
        dot.style.color = 'var(--green)';
        dot.title = `VMOS API connected, ${h.device_count || 0} devices`;
      } else if (h.configured) {
        dot.textContent = '●';
        dot.style.color = 'var(--yellow)';
        dot.title = h.error || 'VMOS auth issue';
      } else {
        dot.textContent = '●';
        dot.style.color = 'var(--red)';
        dot.title = 'VMOS not configured — add keys in Settings';
      }
    }
    const url = forceCloud ? '/api/vmos/devices?refresh=1' : '/api/vmos/devices';
    return authFetch(url);
  }).then(r => r.json()).then(data => {
    S.vmos.devices = data.devices || {};
    S.vmos.loaded = true;
    renderVMOSDevices();
  }).catch(e => {
    if (isNetworkError(e)) {
      panelOffline('vmos-device-grid');
    } else {
      panelEmpty('vmos-device-grid', 'Could not load devices', e.message || 'Check VMOS configuration in Settings', '<button type="button" class="btn btn-sm" onclick="refreshVMOS(true)">Retry</button>');
    }
  });
}

function renderVMOSDevices() {
  const grid = document.getElementById('vmos-device-grid');
  const devices = Object.values(S.vmos.devices);
  const countEl = document.getElementById('vmos-toggle-count') || document.getElementById('nav-device-count');
  if (countEl) countEl.textContent = devices.length;

  if (!devices.length) {
    grid.innerHTML = `<div class="empty-state-panel">
      <h3>No cloud phones yet</h3>
      <p>Connect VMOS in Settings, then sync or purchase a cloud device.</p>
      <div style="display:flex;gap:0.5rem;justify-content:center;margin-top:0.75rem;flex-wrap:wrap;">
        <button type="button" class="btn btn-sm btn-green" onclick="openVMOSPurchase()">Buy Cloud Phone</button>
        <button type="button" class="btn btn-sm" onclick="refreshVMOS(true)">Sync from Cloud</button>
      </div>
    </div>`;
    return;
  }

  grid.innerHTML = devices.map(dev => {
    const padCode = dev.pad_code || dev.id || '';
    const name = dev.name || dev.pad_code || 'Unknown';
    const status = dev.status || 'unknown';
    const model = dev.model || '';
    const android = dev.android_version || '';
    const tunnelActive = dev.tunnel_active || false;
    const serial = dev.local_serial || '';
    const assignedSkill = dev.assigned_skill || '';
    const assignedOffer = dev.assigned_offer || '';

    const statusIcon = {
      online: '🟢', running: '🟢', active: '🟢',
      offline: '🔴', stopped: '🔴', error: '🔴',
      booting: '🟡', starting: '🟡', unknown: '⚫',
    }[status] || '⚫';

    const adbStatusCls = tunnelActive ? 'connected' : 'disconnected';
    const adbLabel = tunnelActive ? `🔗 ${serial}` : '🔌 No ADB';

    return `
    <div class="vmos-device-card" data-pad-code="${esc(padCode)}">
      <div class="vmos-card-top">
        <div class="vmos-device-name">
          <span class="vmos-status-icon">${statusIcon}</span>
          ${esc(name)}
        </div>
        <span class="vmos-device-status">${esc(status)}</span>
      </div>
      <div class="vmos-device-meta">
        ${model ? `<span>📱 ${esc(model)}</span>` : ''}
        ${android ? `<span>🤖 ${esc(android)}</span>` : ''}
      </div>
      <div class="vmos-adb-bar ${adbStatusCls}">
        <span>${adbLabel}</span>
        ${tunnelActive ? `<span class="vmos-pulse"></span>` : ''}
      </div>
      ${assignedSkill ? `<div class="vmos-assigned">⚡ ${esc(assignedSkill)} → ${esc(assignedOffer)}</div>` : ''}
      <div class="vmos-screenshot-preview" id="vmos-ss-${esc(padCode)}">
        <button class="btn btn-sm" onclick="takeVMOSScreenshot('${esc(padCode)}')" style="width:100%;">📸 Screenshot</button>
      </div>
      <div class="vmos-actions">
        <button class="btn btn-sm btn-green" onclick="summonVMOSAgent('${esc(padCode)}')" title="Summon device + launch agent">⚡ Summon</button>
        ${!tunnelActive
          ? `<button class="btn btn-sm" onclick="enableVMOSADB('${esc(padCode)}')">🔗 ADB</button>`
          : `<button class="btn btn-sm btn-yellow" onclick="teardownVMOSTunnel('${esc(padCode)}')">⏏ Disconnect</button>`
        }
        <button class="btn btn-sm" onclick="rebootVMOSDevice('${esc(padCode)}')">🔄 Reboot</button>
        ${assignedSkill
          ? `<button class="btn btn-sm btn-green" onclick="launchVMOSAgent('${esc(padCode)}', '${esc(assignedSkill)}')">▶ Run</button>`
          : ''
        }
      </div>
    </div>`;
  }).join('');
}

function summonVMOSAgent(padCode) {
  // Populate account dropdown in summon modal
  const sel = document.getElementById('vmos-summon-account');
  sel.innerHTML = Object.values(S.accounts).map(a =>
    `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.device_id||'no device')})</option>`
  ).join('');

  document.getElementById('vmos-summon-device').textContent = padCode;
  S.vmos.summonPadCode = padCode;
  document.getElementById('vmos-summon-modal').classList.add('open');
}

function closeVMOSSummon(e) {
  if (e && e.target !== e.currentTarget) return;
  document.getElementById('vmos-summon-modal').classList.remove('open');
}

function submitVMOSSummon(e) {
  e.preventDefault();
  const padCode = S.vmos.summonPadCode;
  const body = {
    skill: document.getElementById('vmos-summon-skill').value,
    offer_name: document.getElementById('vmos-summon-offer').value,
    task_description: document.getElementById('vmos-summon-desc').value,
    reward_amount: parseFloat(document.getElementById('vmos-summon-reward').value) || 0,
    reward_currency: 'EUR',
    account_id: document.getElementById('vmos-summon-account').value,
  };

  if (!body.skill) { alert('Please select a skill'); return; }

  document.getElementById('vmos-summon-modal').classList.remove('open');

  const grid = document.getElementById('vmos-device-grid');
  const card = grid.querySelector(`[data-pad-code="${padCode}"]`);
  if (card) card.style.opacity = '0.6';

  authFetch(`/api/vmos/devices/${encodeURIComponent(padCode)}/summon`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(r => r.json()).then(result => {
    if (result.ok) {
      // Update local device data
      if (S.vmos.devices[padCode]) {
        S.vmos.devices[padCode].assigned_skill = body.skill;
        S.vmos.devices[padCode].assigned_offer = body.offer_name || body.skill;
        S.vmos.devices[padCode].tunnel_active = true;
        S.vmos.devices[padCode].local_serial = result.device_serial || '';
      }
      renderVMOSDevices();
      refreshAll(); // reload agents list
      alert(`✅ Device ${padCode} summoned!\nSerial: ${result.device_serial}\nAgent: ${result.agent?.agent_id || 'N/A'}`);
    } else {
      if (card) card.style.opacity = '1';
      alert(`❌ Summon failed: ${result.error}\n${result.detail?.error || ''}`);
    }
  }).catch(e => {
    if (card) card.style.opacity = '1';
    alert(`Network error: ${e.message}`);
  });
}

function enableVMOSADB(padCode) {
  const grid = document.getElementById('vmos-device-grid');
  const card = grid.querySelector(`[data-pad-code="${padCode}"]`);
  if (card) card.style.opacity = '0.5';

  authFetch(`/api/vmos/devices/${encodeURIComponent(padCode)}/enable-adb`, { method: 'POST' })
    .then(r => r.json()).then(result => {
      if (result.ok) {
        alert(`✅ ADB enabled for ${padCode}\nHost: ${result.ssh_host || 'N/A'}\nPort: ${result.ssh_port || 'N/A'}`);
      } else {
        alert(`❌ ADB enable failed: ${result.error}`);
      }
      if (card) card.style.opacity = '1';
      refreshVMOS();
    });
}

function teardownVMOSTunnel(padCode) {
  if (!confirm(`Disconnect ADB tunnel for ${padCode}?`)) return;

  authFetch(`/api/vmos/devices/${encodeURIComponent(padCode)}/teardown`, { method: 'POST' })
    .then(r => r.json()).then(result => {
      if (S.vmos.devices[padCode]) {
        S.vmos.devices[padCode].tunnel_active = false;
        S.vmos.devices[padCode].local_serial = '';
      }
      renderVMOSDevices();
    });
}

function rebuildVMOSTunnel(padCode) {
  authFetch(`/api/vmos/devices/${encodeURIComponent(padCode)}/tunnel`, { method: 'POST' })
    .then(r => r.json()).then(result => {
      if (result.ok) {
        if (S.vmos.devices[padCode]) {
          S.vmos.devices[padCode].tunnel_active = true;
          S.vmos.devices[padCode].local_serial = result.device_serial || '';
        }
        renderVMOSDevices();
      }
    });
}

function rebootVMOSDevice(padCode) {
  if (!confirm(`Reboot VMOS device ${padCode}?`)) return;
  authFetch(`/api/vmos/devices/${encodeURIComponent(padCode)}/reboot`, { method: 'POST' })
    .then(r => r.json()).then(result => {
      alert(result.ok ? `✅ Reboot initiated for ${padCode}` : `❌ ${result.error}`);
      setTimeout(() => refreshVMOS(true), 15000);
    });
}

function launchVMOSAgent(padCode, skill) {
  const offer = S.vmos.devices[padCode]?.assigned_offer || skill;
  if (!confirm(`Launch "${skill}" agent on ${padCode}?`)) return;

  authFetch(`/api/vmos/devices/${encodeURIComponent(padCode)}/launch-agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      skill,
      offer_name: offer,
      task_description: `Automated ${offer} completion`,
      reward_amount: 0,
      reward_currency: 'EUR',
    }),
  }).then(r => r.json()).then(result => {
    if (result.ok) {
      alert(`✅ Agent ${result.agent_id} launched!\n\nRun the cron job with this prompt:\n${result.prompt}`);
      refreshAll();
    } else {
      alert(`❌ Launch failed: ${result.error}\n${result.hint || ''}`);
    }
  });
}

function takeVMOSScreenshot(padCode) {
  const container = document.getElementById(`vmos-ss-${esc(padCode)}`);
  container.innerHTML = '<div style="padding:0.5rem;color:var(--text-muted);">📸 Capturing...</div>';

  authFetch(`/api/vmos/devices/${encodeURIComponent(padCode)}/screenshot`, { method: 'POST' })
    .then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.blob();
    })
    .then(blob => {
      const url = URL.createObjectURL(blob);
      container.innerHTML = `
        <div class="vmos-ss-wrapper">
          <img src="${url}" class="vmos-ss-img" onclick="this.classList.toggle('zoomed')" title="Click to zoom">
          <button class="btn btn-sm" onclick="takeVMOSScreenshot('${esc(padCode)}')" style="margin-top:0.3rem;">📸 Refresh</button>
        </div>`;
    })
    .catch(e => {
      container.innerHTML = `<div style="color:var(--red);font-size:0.65rem;">❌ ${e.message}</div>`;
    });
}

// VMOS Login Modal
function openVMOSLogin() {
  document.getElementById('vmos-login-modal').classList.add('open');
}

function closeVMOSLogin(e) {
  if (e && e.target !== e.currentTarget) return;
  document.getElementById('vmos-login-modal').classList.remove('open');
}

function submitVMOSLogin(e) {
  e.preventDefault();
  const body = {
    username: document.getElementById('vmos-username').value,
    password: document.getElementById('vmos-password').value,
  };
  const sessionToken = document.getElementById('vmos-session-token').value.trim();
  if (sessionToken) body.session_token = sessionToken;

  document.getElementById('vmos-login-modal').classList.remove('open');

  authFetch('/api/vmos/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(r => r.json()).then(result => {
    if (result.ok) {
      alert(`✅ VMOS login successful!\nSession: ${result.session_token || 'saved'}`);
      refreshVMOS(true);
    } else {
      alert(`❌ VMOS login failed: ${result.error}`);
    }
  });
}

// ══════════════════════════════════════════════════════════════════════════
//  VMOS Account Creator Integration
// ══════════════════════════════════════════════════════════════════════════

function toggleVMOSSection(section) {
  if (section === 'accounts') {
    const panel = document.getElementById('vmos-accounts-panel');
    const isVisible = panel.style.display !== 'none';
    panel.style.display = isVisible ? 'none' : 'block';
    if (!isVisible) refreshVMOSAccounts();
  }
}

function refreshVMOSAccounts() {
  authFetch('/api/vmos/accounts').then(r => r.json()).then(data => {
    S.vmos.accounts = data.accounts || {};
    document.getElementById('vmos-account-count').textContent = data.count || 0;
    renderVMOSAccounts();
  });
}

function renderVMOSAccounts() {
  const grid = document.getElementById('vmos-accounts-grid');
  const accounts = Object.entries(S.vmos.accounts || {});

  if (!accounts.length) {
    grid.innerHTML = `<div style="padding:0.75rem;color:var(--text-muted);font-size:0.7rem;">
      No VMOS accounts created yet.<br>
      <button class="btn btn-sm btn-green" onclick="createVMOSAccount()" style="margin-top:0.5rem;">➕ Create VMOS Account</button>
    </div>`;
    return;
  }

  grid.innerHTML = accounts.map(([email, acc]) => {
    const statusCls = acc.status === 'active' ? 'active' : 'inactive';
    const lastUsed = acc.last_used ? fmtTime(acc.last_used) : 'never';
    const created = acc.created_at ? fmtTime(acc.created_at) : 'unknown';
    const token = acc.session_token ? acc.session_token.substring(0, 16) + '...' : 'none';

    return `
    <div class="vmos-account-card ${statusCls}">
      <div class="vmos-acct-email">📧 ${esc(email)}</div>
      <div class="vmos-acct-meta">
        <span>🟢 ${esc(acc.status || 'active')}</span>
        <span>📅 Created: ${created}</span>
        <span>🕐 Last used: ${lastUsed}</span>
      </div>
      <div class="vmos-acct-token">🔑 ${esc(token)}</div>
      <div class="vmos-acct-actions">
        <button class="btn btn-sm btn-green" onclick="useVMOSAccount('${esc(email)}')">✅ Use</button>
        <button class="btn btn-sm btn-red" onclick="deleteVMOSAccount('${esc(email)}')">🗑 Delete</button>
      </div>
    </div>`;
  }).join('');
}

function createVMOSAccount() {
  if (!confirm('Create a new VMOS Cloud account? This runs in the background and may take 1-2 minutes.')) return;

  const grid = document.getElementById('vmos-accounts-grid');
  grid.innerHTML = '<div style="padding:1rem;color:var(--accent);">⏳ Creating VMOS account... (check back in 1-2 min)</div>';

  authFetch('/api/vmos/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ headless: true }),
  }).then(r => r.json()).then(result => {
    if (result.ok) {
      // Poll for results
      let attempts = 0;
      const poll = setInterval(() => {
        attempts++;
        authFetch('/api/vmos/accounts').then(r => r.json()).then(data => {
          if (Object.keys(data.accounts || {}).length > (Object.keys(S.vmos.accounts || {}).length)) {
            clearInterval(poll);
            refreshVMOSAccounts();
          } else if (attempts > 24) {
            clearInterval(poll);
            grid.innerHTML = '<div style="padding:1rem;color:var(--yellow);">⏰ Still waiting... Click refresh.</div>';
          }
        });
      }, 5000);
    } else {
      grid.innerHTML = `<div style="color:var(--red);">❌ ${result.error}</div>`;
    }
  });
}

function useVMOSAccount(email) {
  if (!confirm(`Switch VMOS session to ${email}?`)) return;

  authFetch(`/api/vmos/accounts/${encodeURIComponent(email)}/use`, { method: 'POST' })
    .then(r => r.json()).then(result => {
      if (result.ok) {
        alert(`✅ Now using VMOS account: ${email}`);
        refreshVMOS(true);
        refreshVMOSAccounts();
      } else {
        alert(`❌ ${result.error}`);
      }
    });
}

function deleteVMOSAccount(email) {
  if (!confirm(`Delete VMOS account ${email}? This only removes from local store.`)) return;

  authFetch(`/api/vmos/accounts/${encodeURIComponent(email)}`, { method: 'DELETE' })
    .then(r => r.json()).then(result => {
      if (result.ok) refreshVMOSAccounts();
    });
}

// ══════════════════════════════════════════════════════════════════════════
//  Unified Registration Modal (Freecash + VMOS)
// ══════════════════════════════════════════════════════════════════════════

function openRegisterModal() {
  document.getElementById('register-modal').classList.add('open');
  switchRegisterTab('freecash');
  refreshRegFreecashAccounts();
  refreshRegVMOSAccounts();
}

function closeRegisterModal(e) {
  if (e && e.target !== e.currentTarget) return;
  document.getElementById('register-modal').classList.remove('open');
}

function switchRegisterTab(platform) {
  document.querySelectorAll('.reg-tab').forEach(t => t.classList.remove('active'));
  document.querySelector(`.reg-tab[data-platform="${platform}"]`).classList.add('active');
  document.getElementById('reg-freecash').style.display = platform === 'freecash' ? 'block' : 'none';
  document.getElementById('reg-vmos').style.display = platform === 'vmos' ? 'block' : 'none';
}

// ── Freecash Registration ─────────────────────────────────────────────

function submitRegisterFreecash(e) {
  e.preventDefault();
  const prefix = document.getElementById('reg-fc-prefix').value.trim();
  const status = document.getElementById('reg-status');
  status.style.display = 'block';
  status.innerHTML = '<div style="color:var(--accent);">⏳ Creating Freecash account in background... (1-2 min)</div>';

  authFetch('/api/freecash/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ headless: true, email_prefix: prefix || null }),
  }).then(r => r.json()).then(result => {
    if (result.ok) {
      status.innerHTML = '<div style="color:var(--green);">✅ Account creation started! Polling for results...</div>';
      pollFreecashAccounts(0);
    } else {
      status.innerHTML = `<div style="color:var(--red);">❌ ${result.error}</div>`;
    }
  });
}

function pollFreecashAccounts(attempts) {
  if (attempts > 30) {
    document.getElementById('reg-status').innerHTML = '<div style="color:var(--yellow);">⏰ Still waiting... Click refresh.</div>';
    return;
  }
  setTimeout(() => {
    authFetch('/api/freecash/accounts').then(r => r.json()).then(data => {
      const prevCount = Object.keys(S.reg?.freecashAccounts || {}).length;
      const newCount = Object.keys(data.accounts || {}).length;
      if (newCount > prevCount) {
        S.reg.freecashAccounts = data.accounts || {};
        refreshRegFreecashAccounts();
        document.getElementById('reg-status').innerHTML = '<div style="color:var(--green);">✅ Freecash account created!</div>';
      } else {
        pollFreecashAccounts(attempts + 1);
      }
    });
  }, 5000);
}

function refreshRegFreecashAccounts() {
  authFetch('/api/freecash/accounts').then(r => r.json()).then(data => {
    S.reg = S.reg || {};
    S.reg.freecashAccounts = data.accounts || {};
    renderRegFreecashAccounts();
  });
}

function renderRegFreecashAccounts() {
  const container = document.getElementById('reg-freecash-accounts');
  const accounts = Object.entries(S.reg?.freecashAccounts || {});
  if (!accounts.length) {
    container.innerHTML = '<div style="font-size:0.65rem;color:var(--text-muted);margin-top:0.5rem;">No Freecash accounts yet</div>';
    return;
  }
  container.innerHTML = '<h4 style="font-size:0.7rem;margin-top:0.75rem;">📋 Created Accounts</h4>' +
    accounts.map(([email, acc]) => `
    <div class="reg-account-row">
      <span>📧 ${esc(email)}</span>
      <span>🔒 ${esc((acc.password||'').substring(0,8))}...</span>
      <span>📅 ${fmtTime(acc.created_at)}</span>
      <button class="btn btn-sm btn-red" onclick="deleteRegFreecashAccount('${esc(email)}')">🗑</button>
    </div>`).join('');
}

function deleteRegFreecashAccount(email) {
  if (!confirm(`Delete Freecash account ${email}?`)) return;
  authFetch(`/api/freecash/accounts/${encodeURIComponent(email)}`, { method: 'DELETE' })
    .then(r => r.json()).then(result => {
      if (result.ok) refreshRegFreecashAccounts();
    });
}

// ── VMOS Registration ──────────────────────────────────────────────────

function submitRegisterVMOS(e) {
  e.preventDefault();
  const prefix = document.getElementById('reg-vmos-prefix').value.trim();
  const status = document.getElementById('reg-status');
  status.style.display = 'block';
  status.innerHTML = '<div style="color:var(--accent);">⏳ Creating VMOS account in background... (1-2 min)</div>';

  authFetch('/api/vmos/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ headless: true, email_prefix: prefix || null }),
  }).then(r => r.json()).then(result => {
    if (result.ok) {
      status.innerHTML = '<div style="color:var(--green);">✅ VMOS account creation started! Polling...</div>';
      pollVMOSAccounts(0);
    } else {
      status.innerHTML = `<div style="color:var(--red);">❌ ${result.error}</div>`;
    }
  });
}

function pollVMOSAccounts(attempts) {
  if (attempts > 30) {
    document.getElementById('reg-status').innerHTML = '<div style="color:var(--yellow);">⏰ Still waiting...</div>';
    return;
  }
  setTimeout(() => {
    authFetch('/api/vmos/accounts').then(r => r.json()).then(data => {
      const prevCount = Object.keys(S.reg?.vmosAccounts || {}).length;
      const newCount = Object.keys(data.accounts || {}).length;
      if (newCount > prevCount) {
        S.reg.vmosAccounts = data.accounts || {};
        refreshRegVMOSAccounts();
        document.getElementById('reg-status').innerHTML = '<div style="color:var(--green);">✅ VMOS account created!</div>';
      } else {
        pollVMOSAccounts(attempts + 1);
      }
    });
  }, 5000);
}

function refreshRegVMOSAccounts() {
  authFetch('/api/vmos/accounts').then(r => r.json()).then(data => {
    S.reg = S.reg || {};
    S.reg.vmosAccounts = data.accounts || {};
    renderRegVMOSAccounts();
  });
}

function renderRegVMOSAccounts() {
  const container = document.getElementById('reg-vmos-accounts');
  const accounts = Object.entries(S.reg?.vmosAccounts || {});
  if (!accounts.length) {
    container.innerHTML = '<div style="font-size:0.65rem;color:var(--text-muted);margin-top:0.5rem;">No VMOS accounts yet</div>';
    return;
  }
  container.innerHTML = '<h4 style="font-size:0.7rem;margin-top:0.75rem;">📋 Created Accounts</h4>' +
    accounts.map(([email, acc]) => `
    <div class="reg-account-row">
      <span>📧 ${esc(email)}</span>
      <span>🔑 ${esc((acc.session_token||'').substring(0,12))}...</span>
      <span>📅 ${fmtTime(acc.created_at)}</span>
      <button class="btn btn-sm btn-green" onclick="useVMOSAccount('${esc(email)}')">✅ Use</button>
      <button class="btn btn-sm btn-red" onclick="deleteRegVMOSAccount('${esc(email)}')">🗑</button>
    </div>`).join('');
}

function deleteRegVMOSAccount(email) {
  if (!confirm(`Delete VMOS account ${email}?`)) return;
  authFetch(`/api/vmos/accounts/${encodeURIComponent(email)}`, { method: 'DELETE' })
    .then(r => r.json()).then(result => {
      if (result.ok) refreshRegVMOSAccounts();
    });
}

// VMOS Login form handler (shared by legacy and unified modals)
function submitVMOSLoginForm(e) {
  e.preventDefault();
  const form = e.target;
  const userField = form.querySelector('input[id*="vmos-user"]') || form.querySelector('#vmos-username');
  const passField = form.querySelector('input[id*="vmos-pass"]') || form.querySelector('#vmos-password');
  const tokenField = form.querySelector('input[id*="vmos-token"]') || form.querySelector('#vmos-session-token');

  const body = {
    username: userField ? userField.value.trim() : '',
    password: passField ? passField.value.trim() : '',
  };
  const sessionToken = tokenField ? tokenField.value.trim() : '';
  if (sessionToken) body.session_token = sessionToken;
  if (!body.username && !sessionToken) { alert('Enter username or session token'); return; }

  document.getElementById('vmos-login-modal').classList.remove('open');
  document.getElementById('register-modal').classList.remove('open');

  authFetch('/api/vmos/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(r => r.json()).then(result => {
    if (result.ok) {
      alert(`✅ VMOS login successful!`);
      refreshVMOS(true);
    } else {
      alert(`❌ VMOS login failed: ${result.error}`);
    }
  });
}

// ══════════════════════════════════════════════════════════════════════════
//  Settings Modal
// ══════════════════════════════════════════════════════════════════════════

function openSettingsModal() {
  document.getElementById('settings-modal').classList.add('open');
  document.getElementById('user-dropdown').classList.remove('open');
  switchSettingsTab('profile');
  loadSettingsData();
}

function closeSettingsModal(e) {
  if (e && e.target !== e.currentTarget) return;
  document.getElementById('settings-modal').classList.remove('open');
}

function switchSettingsTab(tab) {
  document.querySelectorAll('#settings-tabs .reg-tab').forEach(t => t.classList.remove('active'));
  document.querySelector(`#settings-tabs .reg-tab[data-stab="${tab}"]`).classList.add('active');
  ['profile','apikeys','notifications'].forEach(t => {
    document.getElementById('stab-'+t).style.display = t === tab ? 'block' : 'none';
  });
}

function loadSettingsData() {
  authFetch('/api/system').then(r => r.json()).then(sys => {
    const cfg = sys.config || {};
    if (cfg.vmos) {
      document.getElementById('set-vmos-apikey').value = cfg.vmos.api_key || '';
      document.getElementById('set-vmos-session').value = cfg.vmos.session_token || '';
      document.getElementById('set-vmos-payaddr').value = cfg.vmos.payment_address || '';
    }
    if (cfg['2captcha']) {
      document.getElementById('set-2captcha-key').value = cfg['2captcha'].api_key || '';
    }
    if (cfg.openrouter) {
      document.getElementById('set-openrouter-key').value = cfg.openrouter.api_key || '';
    }
    if (cfg.freecash) {
      document.getElementById('set-freecash-cookies').value = JSON.stringify(cfg.freecash.cookies || {});
    }
    if (cfg.notifications) {
      document.getElementById('set-notif-enabled').checked = cfg.notifications.enabled !== false;
      document.getElementById('set-notif-complete').checked = cfg.notifications.on_agent_complete !== false;
      document.getElementById('set-notif-error').checked = cfg.notifications.on_agent_error !== false;
      document.getElementById('set-notif-reward').checked = cfg.notifications.on_reward_claimed !== false;
      document.getElementById('set-notif-balance').checked = cfg.notifications.on_balance_threshold || false;
      document.getElementById('set-balance-threshold').value = cfg.notifications.balance_threshold_eur || 100;
    }
  }).catch(() => {});
}

function submitChangePassword(e) {
  e.preventDefault();
  const current = document.getElementById('set-current-pw').value;
  const newPw = document.getElementById('set-new-pw').value;
  const confirm = document.getElementById('set-confirm-pw').value;
  const status = document.getElementById('set-pw-status');
  if (newPw !== confirm) { status.innerHTML = '<span style="color:var(--red);">Passwords do not match</span>'; return; }

  status.innerHTML = '<span style="color:var(--accent);">Changing...</span>';
  authFetch('/api/change-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ current_password: current, new_password: newPw }),
  }).then(r => r.json()).then(result => {
    status.innerHTML = result.ok ? '<span style="color:var(--green);">✅ Password changed!</span>'
      : `<span style="color:var(--red);">❌ ${result.message || 'Failed'}</span>`;
    if (result.ok) document.getElementById('settings-password-form').reset();
  });
}

function submitSaveAPIKeys(e) {
  e.preventDefault();
  const status = document.getElementById('set-apikeys-status');
  status.innerHTML = '<span style="color:var(--accent);">Saving...</span>';
  authFetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      '2captcha': { api_key: document.getElementById('set-2captcha-key').value.trim() },
      openrouter: {
        api_key: document.getElementById('set-openrouter-key').value.trim(),
        policy_model: document.getElementById('set-openrouter-policy-model').value || '',
        brain_model: document.getElementById('set-openrouter-brain-model').value || '',
        policy_api_url: document.getElementById('set-openrouter-policy-url').value.trim() || '',
        brain_api_url: document.getElementById('set-openrouter-brain-url').value.trim() || '',
      },
      vmos: {
        api_key: document.getElementById('set-vmos-apikey').value.trim(),
        session_token: document.getElementById('set-vmos-session').value.trim(),
        payment_address: document.getElementById('set-vmos-payaddr').value.trim(),
      },
      freecash_cookies: document.getElementById('set-freecash-cookies').value.trim(),
    }),
  }).then(r => r.json()).then(result => {
    status.innerHTML = result.ok ? '<span style="color:var(--green);">✅ API keys saved!</span>'
      : `<span style="color:var(--red);">❌ ${result.error || 'Failed'}</span>`;
  }).catch(() => {
    status.innerHTML = '<span style="color:var(--yellow);">⚠ Saved to server config</span>';
  });
}

function submitSaveNotifications(e) {
  e.preventDefault();
  const status = document.getElementById('set-notif-status');
  authFetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notifications: {
      enabled: document.getElementById('set-notif-enabled').checked,
      on_agent_complete: document.getElementById('set-notif-complete').checked,
      on_agent_error: document.getElementById('set-notif-error').checked,
      on_reward_claimed: document.getElementById('set-notif-reward').checked,
      on_balance_threshold: document.getElementById('set-notif-balance').checked,
      balance_threshold_eur: parseInt(document.getElementById('set-balance-threshold').value) || 100,
    }}),
  }).then(r => r.json()).then(result => {
    status.innerHTML = result.ok ? '<span style="color:var(--green);">✅ Notifications saved!</span>'
      : `<span style="color:var(--red);">❌ ${result.error || 'Failed'}</span>`;
  }).catch(() => {
    status.innerHTML = '<span style="color:var(--yellow);">⚠ Saved to server config</span>';
  });
}

// ══════════════════════════════════════════════════════════════
//  VMOS Purchase — Plan Browser + LTC Payment
// ══════════════════════════════════════════════════════════════

let _vmosPurchasePlan = null;         // selected plan
let _vmosPurchasePlans = [];         // all loaded plans
let _vmosPurchaseWallet = null;      // wallet snapshot

function openVMOSPurchase() {
  document.getElementById('vmos-purchase-modal').style.display = 'flex';
  document.getElementById('vmos-purchase-confirm').style.display = 'none';
  document.getElementById('vmos-purchase-result').style.display = 'none';
  _vmosPurchasePlan = null;
  _vmosPurchasePlans = [];
  _vmosPurchaseWallet = null;

  // Load wallet + plans in parallel
  loadVMOSPurchaseWallet();
  loadVMOSPurchasePlans();
}

function closeVMOSPurchase(e) {
  if (e && e.target !== document.getElementById('vmos-purchase-modal')) return;
  document.getElementById('vmos-purchase-modal').style.display = 'none';
  _vmosPurchasePlan = null;
}

async function loadVMOSPurchaseWallet() {
  const el = document.getElementById('vmos-purchase-wallet');
  try {
    const r = await authFetch('/api/crypto');
    const data = await r.json();
    _vmosPurchaseWallet = data;
    const bal = (data.electrum || {}).confirmed_ltc || 0;
    const eur = (data.electrum || {}).eur_value || 0;
    const rate = (data.electrum || {}).rate_eur || 0;
    const synced = (data.electrum || {}).synced ? '✅' : '⚠';
    el.innerHTML = `<span>₿ Electrum:</span> ${synced} <span class="bal">${bal.toFixed(6)} LTC</span> <span class="eur">≈ €${eur.toFixed(2)}</span> <span style="color:var(--text-muted);font-size:0.6rem;">1 LTC = €${rate.toFixed(2)}</span>`;
  } catch(e) {
    el.innerHTML = '<span style="color:var(--red);">⚠ Wallet offline — check Electrum daemon</span>';
  }
}

async function loadVMOSPurchasePlans() {
  const grid = document.getElementById('vmos-purchase-plans');
  try {
    const r = await authFetch('/api/vmos/plans');
    const data = await r.json();
    if (!data.ok) {
      grid.innerHTML = `<div style="padding:2rem;color:var(--text-muted);">${data.error || 'Plans unavailable'}</div>`;
      return;
    }
    _vmosPurchasePlans = data.plans || [];
    if (_vmosPurchasePlans.length === 0) {
      grid.innerHTML = '<div style="padding:2rem;color:var(--text-muted);">No plans available</div>';
      return;
    }
    renderPlansGrid();
  } catch(e) {
    grid.innerHTML = '<div style="padding:2rem;color:var(--red);">Failed to load plans</div>';
  }
}

function renderPlansGrid() {
  const grid = document.getElementById('vmos-purchase-plans');
  grid.innerHTML = _vmosPurchasePlans.map(p => {
    const cny = p.price.toFixed(2);
    const orig = p.original_price > p.price ? `<div class="plan-original">${p.original_price} ${p.currency}</div>` : '';
    const desc = p.description ? `<div class="plan-desc">${p.description.substring(0,60)}</div>` : '';
    return `<div class="purchase-plan-card" data-plan-id="${p.id}" onclick="selectPurchasePlan('${p.id}')" id="plan-${p.id}">
      <div class="plan-name">${p.name}</div>
      <div class="plan-price">${cny}&nbsp;${p.currency}</div>
      ${orig}
      ${desc}
      <div class="plan-meta">⏱ ${p.duration_days} days</div>
    </div>`;
  }).join('');
}

function selectPurchasePlan(planId) {
  // Deselect all
  document.querySelectorAll('.purchase-plan-card').forEach(c => c.classList.remove('selected'));
  // Select this one
  const card = document.getElementById('plan-' + planId);
  if (card) card.classList.add('selected');

  _vmosPurchasePlan = _vmosPurchasePlans.find(p => p.id === planId);
  if (!_vmosPurchasePlan) return;

  // Show confirm section with summary
  const plan = _vmosPurchasePlan;
  const wallet = _vmosPurchaseWallet || {};
  const electrum = wallet.electrum || {};
  const rate = electrum.rate_eur || 0;
  const price = plan.price;
  const currency = plan.currency || 'USD';
  const eurPerUnit = currency === 'CNY' ? 0.13 : 0.92;
  const eur = (price * eurPerUnit).toFixed(2);
  const ltcNeeded = rate > 0 ? eur / rate : 0;
  const ltc = rate > 0 ? ltcNeeded.toFixed(6) : '--';
  const bal = parseFloat(electrum.confirmed_ltc) || 0;
  const sufficient = rate > 0 && bal >= ltcNeeded;

  document.getElementById('vmos-purchase-summary').innerHTML = `
    <div class="row"><span>Plan</span><span><strong>${plan.name}</strong></span></div>
    <div class="row"><span>Duration</span><span>${plan.duration_days} days</span></div>
    <div class="row"><span>Price</span><span>${price} ${currency}</span></div>
    <div class="row"><span>≈ EUR</span><span>€${eur}</span></div>
    <div class="row"><span>≈ LTC</span><span>${ltc} LTC</span></div>
    <div class="row"><span>Your Balance</span><span>${bal.toFixed(6)} LTC</span></div>
    <div class="row total"><span>${sufficient ? '✅ Balance sufficient' : '❌ Insufficient balance'}</span>
      <span style="color:${sufficient ? 'var(--green)' : 'var(--red)'};">${sufficient ? '✓' : '✗'}</span></div>
  `;

  document.getElementById('vmos-purchase-confirm').style.display = 'block';
  document.getElementById('vmos-purchase-result').style.display = 'none';
}

async function confirmVMOSPurchase() {
  if (!_vmosPurchasePlan) {
    alert('Please select a plan first');
    return;
  }

  const btn = document.getElementById('vmos-purchase-btn');
  btn.disabled = true;
  btn.textContent = '⏳ Processing...';

  const resultEl = document.getElementById('vmos-purchase-result');
  resultEl.style.display = 'block';
  resultEl.className = 'purchase-result';
  resultEl.innerHTML = '<span style="color:var(--accent);">Processing payment...</span>';

  const plan = _vmosPurchasePlan;
  try {
    const r = await authFetch('/api/vmos/purchase', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plan_id: plan.id,
        plan_name: plan.name,
        amount_cny: plan.price,
        currency: plan.currency || 'USD',
        duration_days: plan.duration_days,
        payment_method: 'ltc_wallet',
      }),
    });
    const data = await r.json();

    const crypto = data.crypto || {};
    if (crypto.ok) {
      resultEl.className = 'purchase-result success';
      resultEl.innerHTML = `
        <div><strong>✅ Payment sent!</strong></div>
        <div>TXID: <code style="font-size:0.55rem;">${crypto.txid || 'N/A'}</code></div>
        <div>Amount: ${crypto.amount_ltc} LTC (≈ €${crypto.eur_value || 0})</div>
        <div>Fee: ${crypto.fee_ltc || 0} LTC</div>
      `;
      // Refresh wallet after a moment
      setTimeout(() => { renderCrypto(); loadVMOSPurchaseWallet(); }, 3000);
    } else {
      resultEl.className = 'purchase-result error';
      resultEl.innerHTML = `<strong>❌ Payment failed</strong><br><span>${crypto.error || 'Unknown error'}</span>`;
    }
  } catch(e) {
    resultEl.className = 'purchase-result error';
    resultEl.innerHTML = `<strong>❌ Error</strong><br>${e.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '💳 Buy with LTC Wallet';
  }
}

// ═══════════ DEVICE SCREEN VIEWER ═══════════
let _screenInterval = null;
let _screenSerial = '';
let _screenRefresh = 3;
let _screenImg = null;

function toggleScreenPanel() { switchTab('devices'); }

function populateScreenDevices() {
  const sel = document.getElementById('screen-device-select');
  const current = sel.value;
  sel.innerHTML = '<option value="">Select device...</option>';
  (systemState.adb_devices || []).forEach(d => {
    if (d.status === 'online') {
      const label = `${d.model || d.serial} (${d.serial})`;
      sel.innerHTML += `<option value="${d.serial}">${label}</option>`;
    }
  });
  if (current) sel.value = current;
}

function selectScreenDevice() {
  const sel = document.getElementById('screen-device-select');
  _screenSerial = sel.value;
  if (_screenSerial) startScreenStream();
  else stopScreenStream();
}

function setScreenRefresh() {
  const sel = document.getElementById('screen-refresh-select');
  _screenRefresh = parseInt(sel.value);
  if (_screenSerial) {
    stopScreenStream();
    if (_screenRefresh > 0) startScreenStream();
  }
}

function startScreenStream() {
  stopScreenStream();
  if (!_screenSerial || _screenRefresh <= 0) return;

  const viewer = document.getElementById('screen-viewer');
  if (!_screenImg) {
    _screenImg = document.createElement('img');
    _screenImg.alt = 'Device screen';
    _screenImg.style.cursor = 'crosshair';
    _screenImg.title = 'Click to tap on device';
    _screenImg.onerror = () => {
      _screenImg.style.display = 'none';
      viewer.querySelector('.screen-placeholder') ||
        (viewer.innerHTML = '<div class="screen-placeholder">Device disconnected</div>');
    };
    _screenImg.onload = () => {
      _screenImg.style.display = '';
      viewer.querySelector('.screen-placeholder')?.remove();
      updateScreenInfo();
    };
    _screenImg.addEventListener('click', handleScreenClick);
  }
  viewer.innerHTML = '';
  viewer.appendChild(_screenImg);

  refreshScreenNow();
  _screenInterval = setInterval(refreshScreenNow, _screenRefresh * 1000);

  // Update badge
  const badge = document.getElementById('screen-toggle-badge');
  if (badge) badge.style.display = '';
}

function stopScreenStream() {
  if (_screenInterval) { clearInterval(_screenInterval); _screenInterval = null; }
  const badge = document.getElementById('screen-toggle-badge');
  if (badge) badge.style.display = 'none';
  const info = document.getElementById('screen-info');
  if (info) info.innerHTML = '';
}

function refreshScreenNow() {
  if (!_screenSerial) return;
  if (_screenImg) {
    _screenImg.src = `/api/devices/${encodeURIComponent(_screenSerial)}/screenshot?t=${Date.now()}`;
  }
}

// ── Tap on screen → ADB tap on device ─────────────────────────────────

async function handleScreenClick(e) {
  if (!_screenSerial || !_screenImg) return;

  const img = _screenImg;
  const rect = img.getBoundingClientRect();

  // Map click position to image natural coordinates (device resolution)
  const scaleX = img.naturalWidth / rect.width;
  const scaleY = img.naturalHeight / rect.height;
  const devX = Math.round((e.clientX - rect.left) * scaleX);
  const devY = Math.round((e.clientY - rect.top) * scaleY);

  // Clamp to device bounds
  const x = Math.max(0, Math.min(devX, img.naturalWidth - 1));
  const y = Math.max(0, Math.min(devY, img.naturalHeight - 1));

  // Show ripple at click position
  showTapRipple(e.clientX - rect.left, e.clientY - rect.top, img);

  // Send tap via API
  try {
    const res = await authFetch(`/api/devices/${encodeURIComponent(_screenSerial)}/tap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x, y }),
    });
    const data = await res.json();
    updateScreenInfo(x, y, data.ok);

    // Refresh screen after short delay
    setTimeout(refreshScreenNow, 400);
  } catch(err) {
    updateScreenInfo(x, y, false);
  }
}

function showTapRipple(px, py, img) {
  // Remove old ripple
  const old = document.querySelector('.screen-tap-ripple');
  if (old) old.remove();

  const ripple = document.createElement('div');
  ripple.className = 'screen-tap-ripple';
  ripple.style.left = px + 'px';
  ripple.style.top = py + 'px';
  img.parentElement.appendChild(ripple);

  // Trigger animation
  requestAnimationFrame(() => ripple.classList.add('active'));
  setTimeout(() => ripple.remove(), 600);
}

function updateScreenInfo(tapX, tapY, tapOk) {
  const info = document.getElementById('screen-info');
  if (!info) return;
  const now = new Date().toLocaleTimeString('de-DE', {hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const activity = (systemState.device_activity || []).find(d => d.serial === _screenSerial);
  const label = activity?.foreground_label || 'unknown';
  const emoji = activity?.foreground_emoji || '';
  let tapStatus = '';
  if (tapX !== undefined) {
    tapStatus = tapOk
      ? `<span style="color:var(--accent);margin-left:0.5rem;">👆 (${tapX},${tapY})</span>`
      : `<span style="color:var(--red);margin-left:0.5rem;">❌ tap failed</span>`;
  }
  info.innerHTML = `<span>${emoji} ${label} · ${_screenSerial}${tapStatus}</span><span class="fps">${now}</span>`;
}

// ── TIMETABLE MODAL ──────────────────────────────────────────────────

async function openTimetableModal() {
  document.getElementById('timetable-modal').classList.add('open');
  const body = document.getElementById('timetable-body');

  try {
    const res = await authFetch('/api/timetable');
    if (!res.ok) {
      body.innerHTML = '<div style="padding:1rem;color:var(--red);">Timetable not available. Run generation first.</div>';
      return;
    }
    const data = await res.json();
    body.innerHTML = renderTimetable(data);
  } catch(e) {
    body.innerHTML = `<div style="padding:1rem;color:var(--red);">Error: ${e.message}</div>`;
  }
}

function closeTimetableModal(e) {
  if (e && e.target !== document.getElementById('timetable-modal')) return;
  document.getElementById('timetable-modal').classList.remove('open');
}

function renderTimetable(data) {
  const accounts = data.accounts || {};
  let html = '';

  for (const [accId, acc] of Object.entries(accounts)) {
    html += `<div style="background:var(--bg-card);border-radius:10px;padding:0.8rem;margin-bottom:1rem;">`;
    html += `<div style="font-size:0.85rem;font-weight:700;color:var(--accent);margin-bottom:0.6rem;">${escHtml(acc.name)} — ${escHtml(acc.device)}</div>`;

    for (const t of (acc.tasks || [])) {
      const statusColor = t.status === 'in_progress' ? 'var(--green)' :
                          t.status === 'paused' ? 'var(--yellow)' :
                          t.status === 'completed' ? 'var(--green)' : 'var(--text-muted)';
      const statusIcon = {in_progress:'🟢', paused:'⏸', completed:'✅', failed:'🔴'}[t.status] || '⚪';

      html += `<div style="padding:0.4rem 0;border-top:1px solid var(--border);">`;
      html += `<div style="font-weight:600;">${statusIcon} ${escHtml(t.task)}</div>`;
      html += `<div style="color:var(--text-muted);margin:0.2rem 0;">`;
      html += `Status: <span style="color:${statusColor}">${(t.status||'').replace(/_/g,' ')} (${t.progress_pct}%)</span>`;
      html += ` · Current: ${escHtml(t.current||'')}</div>`;
      html += `<div style="color:var(--text-muted);">ETA: <span style="color:var(--accent);">${escHtml(t.eta_display||'N/A')}</span>`;
      if (t.hours_remaining != null) html += ` · ${t.hours_remaining}h remaining`;
      if (t.note) html += `<br><span style="font-size:0.65rem;opacity:0.7;">${escHtml(t.note)}</span>`;
      html += `</div>`;

      // Milestone list
      if (t.milestones && t.milestones.length > 0) {
        html += `<div style="margin-top:0.3rem;padding-left:0.8rem;font-size:0.65rem;color:var(--text-muted);">`;
        for (const m of t.milestones) {
          html += `<div>┣ K${m.kingdom} → ${m.eta ? fmtTime(m.eta) : '?'} (+${m.hours_from_now}h)</div>`;
        }
        html += `</div>`;
      }
      html += `</div>`;
    }
    html += `</div>`;
  }
  return html;
}

function escHtml(s) {
  if (!s) return '';
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// ═══════════ SWARM ACTION PANEL ═══════════
let _swarmActions = {};
let _swarmSchedules = {};

async function toggleSwarmPanel() { switchTab('swarm'); }

// ── Account-organized schedule view ────────────────────────

async function loadSwarmSchedules() {
  const container = document.getElementById('swarm-accounts');
  if (!container) return;
  panelLoading('swarm-accounts', 'Loading swarm schedules…');
  try {
    const res = await authFetch('/api/swarm/schedules');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    _swarmSchedules = await res.json();
  } catch (e) {
    if (isNetworkError(e)) {
      panelOffline('swarm-accounts');
    } else {
      panelEmpty('swarm-accounts', 'Schedules unavailable', e.message || 'Could not load swarm data', '<button type="button" class="btn btn-sm" onclick="loadSwarmSchedules()">Retry</button>');
    }
    return;
  }

  container.innerHTML = '';

  const accounts = _swarmSchedules.accounts || {};
  let html = '';

  for (const [accKey, acc] of Object.entries(accounts)) {
    const statusColor = acc.status === 'active' ? 'var(--green)' :
                        acc.status === 'paused' ? 'var(--yellow)' : 'var(--text-muted)';
    const devices = acc.devices || {};

    html += `<div class="swarm-account-card">
      <div class="swarm-account-header">
        <div>
          <span class="swarm-account-name">${escHtml(acc.account_name || accKey)}</span>
          <span style="color:${statusColor};font-size:0.7rem;margin-left:0.5rem;">● ${acc.status || '?'}</span>
        </div>
        <span style="color:var(--text-muted);font-size:0.7rem;">${Object.keys(devices).length} device(s)</span>
      </div>`;

    for (const [devSerial, dev] of Object.entries(devices)) {
      const schedules = dev.schedules || [];
      const swarmActions = dev.swarm_actions || [];

      html += `<div class="swarm-device-row">
        <div class="swarm-device-label">📱 ${escHtml(devSerial)} <span style="color:var(--text-muted);font-size:0.65rem;">${escHtml(dev.model || '')}</span></div>
        <div class="swarm-schedules">`;

      if (schedules.length === 0 && swarmActions.length === 0) {
        html += `<span style="color:var(--text-muted);font-size:0.65rem;">No active schedules</span>`;
      }

      for (const s of schedules) {
        const sc = s.last_status === 'ok' ? 'var(--green)' :
                   s.last_status === 'error' ? 'var(--red)' : 'var(--text-muted)';
        html += `<span class="swarm-schedule-badge" title="${escHtml(s.name)} — next: ${s.next_run || '?'}">
          ${s.emoji} ${escHtml(s.game)} <span style="color:var(--text-muted);">${escHtml(s.schedule)}</span>
          <span style="color:${sc};">●</span>
        </span>`;
      }

      for (const a of swarmActions) {
        const ac = a.status === 'running' ? 'var(--accent)' :
                    a.status === 'dispatched' ? 'var(--yellow)' : 'var(--text-muted)';
        html += `<span class="swarm-schedule-badge" style="border-color:var(--accent);">
          📋 #${a.id} <span style="color:${ac};">${a.status}</span>
        </span>`;
      }

      html += `</div></div>`;
    }

    html += `</div>`;
  }

  container.innerHTML = html || '<div style="padding:1rem;color:var(--text-muted);text-align:center;">No accounts configured</div>';

  // Also load quick-actions below
  loadSwarmActions();
}

async function loadSwarmActions() {
  try {
    const res = await authFetch('/api/actions');
    if (!res.ok) return;
    _swarmActions = await res.json();
    renderSwarmColumns();
  } catch(e) { console.error('swarm load:', e); }
}

function renderSwarmColumns() {
  const cols = document.getElementById('swarm-columns');
  const byDevice = _swarmActions.by_device || {};

  // Get known devices from systemState or fallback
  const devices = systemState.adb_devices || [];
  const knownSerials = devices.map(d => d.serial);

  // Ensure all known devices have entries
  for (const s of knownSerials) {
    if (!byDevice[s]) byDevice[s] = [];
  }
  // Add any unknown devices from actions
  for (const k of Object.keys(byDevice)) {
    if (!knownSerials.includes(k) && k !== 'unknown') knownSerials.push(k);
  }

  if (knownSerials.length === 0) {
    cols.innerHTML = '<div style="padding:2rem;color:var(--text-muted);text-align:center;grid-column:1/-1;">No devices connected</div>';
    return;
  }

  cols.innerHTML = knownSerials.map(serial => {
    const actions = byDevice[serial] || [];
    const dev = devices.find(d => d.serial === serial);
    const label = dev ? `${dev.model || serial}` : serial;
    const activity = (systemState.device_activity || []).find(d => d.serial === serial);
    const gameEmoji = activity?.foreground_emoji || '📱';
    const gameLabel = activity?.foreground_label || 'unknown';
    const pendingCount = actions.filter(a => a.status === 'pending').length;

    return `
    <div class="swarm-device-col" data-device="${serial}">
      <div class="swarm-device-header">
        <span>📱 ${escHtml(label)}</span>
        <span style="font-size:0.65rem;color:var(--text-muted);">${pendingCount} queued</span>
      </div>
      <div class="swarm-device-game">${gameEmoji} ${gameLabel}</div>
      <div class="swarm-add-form">
        <select id="swarm-game-${serial}" style="width:100%;">
          <option value="dice-dreams">🎲 Dice Dreams</option>
          <option value="disney-solitaire">🃏 Disney Solitaire</option>
          <option value="big-farm">🌾 Big Farm</option>
          <option value="bus-craze">🚌 Bus Craze</option>
        </select>
        <input type="text" id="swarm-prompt-${serial}" placeholder="e.g. Roll dice until energy=0 then build..." 
               onkeydown="if(event.key==='Enter') queueSwarmAction('${serial}')">
        <button class="btn btn-sm btn-accent" onclick="queueSwarmAction('${serial}')" style="width:100%;">+ Queue</button>
      </div>
      <div class="swarm-actions-list">
        ${actions.length === 0 
          ? '<div style="font-size:0.65rem;color:var(--text-muted);padding:0.5rem;text-align:center;">No actions queued</div>'
          : actions.map(a => renderSwarmAction(a)).join('')}
      </div>
      <button class="swarm-deploy-btn" onclick="deploySwarmDevice('${serial}')" 
              ${pendingCount === 0 ? 'disabled' : ''}>
        🚀 Deploy ${pendingCount > 0 ? `(${pendingCount})` : ''}
      </button>
    </div>`;
  }).join('');
}

function renderSwarmAction(a) {
  const statusIcon = {pending:'🟡', running:'🔵', completed:'✅', failed:'❌'}[a.status] || '⚪';
  const gameIcon = { 'dice-dreams':'🎲', 'disney-solitaire':'🃏', 'big-farm':'🌾', 'dice-faucet':'🎰' }[a.game] || '';
  return `
    <div class="swarm-action-item ${a.status}">
      <span class="swarm-action-status">${statusIcon}</span>
      <span class="swarm-action-prompt">${gameIcon} ${escHtml(a.prompt.substring(0, 80))}${a.prompt.length > 80 ? '...' : ''}</span>
      ${a.status === 'pending' ? `<span class="swarm-action-del" onclick="deleteSwarmAction(${a.id})" title="Remove">✕</span>` : ''}
      ${a.result ? `<div style="font-size:0.6rem;color:var(--text-muted);">${escHtml(a.result.substring(0,60))}</div>` : ''}
    </div>`;
}

async function queueSwarmAction(serial) {
  const gameEl = document.getElementById(`swarm-game-${serial}`);
  const promptEl = document.getElementById(`swarm-prompt-${serial}`);
  const prompt = promptEl.value.trim();
  if (!prompt) return;

  try {
    const res = await authFetch('/api/actions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: serial, game: gameEl.value, prompt }),
    });
    if (res.ok) {
      promptEl.value = '';
      await loadSwarmActions();
    }
  } catch(e) { console.error('queue:', e); }
}

async function deleteSwarmAction(id) {
  try {
    await authFetch(`/api/actions/${id}`, { method: 'DELETE' });
    await loadSwarmActions();
  } catch(e) { console.error('delete action:', e); }
}

async function deploySwarmDevice(serial) {
  try {
    const res = await authFetch('/api/actions/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: serial }),
    });
    const data = await res.json();
    if (data.ok) {
      await loadSwarmActions();
    }
  } catch(e) { console.error('deploy device:', e); }
}

async function deploySwarm() {
  try {
    const res = await authFetch('/api/actions/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await res.json();
    if (data.ok) {
      await loadSwarmActions();
    }
  } catch(e) { console.error('deploy all:', e); }
}

async function clearSwarmDone() {
  try {
    await authFetch('/api/actions/clear', { method: 'POST' });
    await loadSwarmActions();
  } catch(e) { console.error('clear:', e); }
}

// ── HERMES GATEWAY PANEL ────────────────────────────────────────────
let _gwInterval = null;

async function toggleGatewayPanel() { switchTab('gateway'); }

async function refreshGatewayAll() {
  await Promise.all([refreshGatewayStatus(), refreshGatewayQueue(), refreshGatewayMessages()]);
}

async function refreshGatewayStatus() {
  try {
    const res = await authFetch('/api/gateway/hermes/status');
    const data = await res.json();

    const badge = document.getElementById('gateway-badge');
    const dot = document.getElementById('gateway-dot');
    const btnStart = document.getElementById('gw-btn-start');
    const btnStop = document.getElementById('gw-btn-stop');

    if (data.running) {
      badge.textContent = '● Running';
      badge.style.background = 'var(--green)';
      badge.style.color = '#000';
      if (dot) { dot.style.color = 'var(--green)'; dot.textContent = '●'; }
      if (btnStart) btnStart.disabled = true;
      if (btnStop) btnStop.disabled = false;
    } else {
      badge.textContent = '○ Stopped';
      badge.style.background = 'var(--red)';
      badge.style.color = '#fff';
      if (dot) { dot.style.color = 'var(--red)'; dot.textContent = '○'; }
      if (btnStart) btnStart.disabled = false;
      if (btnStop) btnStop.disabled = true;
    }

    document.getElementById('gw-service').textContent = `Service: ${data.service || 'unknown'}${data.note ? ' (' + data.note + ')' : ''}`;
    document.getElementById('gw-pids').textContent = `Processes: ${(data.pids || []).length > 0 ? (data.pids || []).join(', ') : 'none'}`;

    // Memory usage from ps
    if (data.pids && data.pids.length > 0) {
      try {
        const memRes = await fetch('/api/system');
        const sysData = await memRes.json();
        document.getElementById('gw-memory').textContent = `Memory: ${sysData.processes?.length || 0} total processes tracked`;
      } catch(e) {
        document.getElementById('gw-memory').textContent = 'Memory: --';
      }
    } else {
      document.getElementById('gw-memory').textContent = 'Memory: N/A (gateway stopped)';
    }

    // Platforms
    await refreshGatewayPlatforms();

  } catch(e) {
    console.error('gateway status:', e);
    document.getElementById('gateway-badge').textContent = '⚠ Error';
  }
}

async function refreshGatewayPlatforms() {
  try {
    const res = await authFetch('/api/gateway/hermes/platforms');
    const data = await res.json();
    const list = document.getElementById('gw-platforms-list');

    const platforms = data.platforms || {};
    const entries = Object.entries(platforms);

    if (entries.length === 0) {
      list.innerHTML = '<div style="color:var(--text-muted);font-size:0.75rem;">No platforms configured</div>';
      return;
    }

    list.innerHTML = entries.map(([name, cfg]) => {
      const connected = cfg.connected;
      const dot = connected ? '<span style="color:var(--green);">●</span>' : '<span style="color:var(--red);">○</span>';
      const statusCls = connected ? 'connected' : 'disconnected';
      return `<div class="gw-platform-item ${statusCls}">
        <span class="gw-plat-name">${dot} ${esc(name)}</span>
        <span class="gw-plat-status">${connected ? 'connected' : 'disconnected'}</span>
      </div>`;
    }).join('');
  } catch(e) {
    console.error('gateway platforms:', e);
    document.getElementById('gw-platforms-list').innerHTML = '<div style="color:var(--red);">Failed to load</div>';
  }
}

async function gatewayAction(action) {
  const endpoint = `/api/gateway/hermes/${action}`;
  const statusEl = document.getElementById('gateway-badge');
  statusEl.textContent = '⏳ Working...';

  try {
    const res = await authFetch(endpoint, { method: 'POST' });
    const data = await res.json();

    // Wait a moment then refresh
    setTimeout(async () => {
      await refreshGatewayAll();
    }, action === 'restart' ? 5000 : 2000);
  } catch(e) {
    console.error(`gateway ${action}:`, e);
    statusEl.textContent = '⚠ Failed';
  }
}

async function sendGatewayNotification() {
  const msg = document.getElementById('gw-notify-msg').value.trim();
  if (!msg) return;

  const statusEl = document.getElementById('gw-notify-status');
  statusEl.innerHTML = '<span style="color:var(--yellow);">⏳ Sending...</span>';

  try {
    const res = await authFetch('/api/gateway/hermes/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: msg, priority: 'normal' }),
    });
    const data = await res.json();
    if (data.ok) {
      statusEl.innerHTML = `<span style="color:var(--green);">✅ Queued: ${data.id}</span>`;
      document.getElementById('gw-notify-msg').value = '';
    } else {
      statusEl.innerHTML = `<span style="color:var(--red);">❌ ${data.error || 'Failed'}</span>`;
    }
  } catch(e) {
    statusEl.innerHTML = `<span style="color:var(--red);">❌ Error: ${e.message}</span>`;
  }
}

async function refreshGatewayQueue() {
  try {
    const res = await authFetch('/api/gateway/status');
    const data = await res.json();
    document.getElementById('gw-queue-stats').innerHTML = `
      <div style="display:flex;gap:1rem;flex-wrap:wrap;">
        <div><span style="color:var(--yellow);">⏳ ${data.pending || 0}</span> pending</div>
        <div><span style="color:var(--accent);">▶ ${data.running || 0}</span> running</div>
        <div><span style="color:var(--green);">✅ ${data.completed || 0}</span> done</div>
        <div><span style="color:var(--red);">❌ ${data.failed || 0}</span> failed</div>
      </div>
      <div style="margin-top:0.3rem;font-size:0.7rem;color:var(--text-muted);">Total: ${data.total || 0} commands</div>
    `;
  } catch(e) {
    console.error('gateway queue:', e);
    document.getElementById('gw-queue-stats').innerHTML = '<div style="color:var(--red);">Failed</div>';
  }
}

async function refreshGatewayMessages() {
  try {
    const res = await authFetch('/api/gateway/hermes/messages');
    const data = await res.json();
    const msgs = data.messages || [];
    const list = document.getElementById('gw-messages-list');

    if (msgs.length === 0) {
      list.innerHTML = '<div style="color:var(--text-muted);padding:0.5rem;">No messages yet</div>';
      return;
    }

    const platformIcons = { telegram: '📡', whatsapp: '💬', discord: '🎮', api_server: '🔌' };

    list.innerHTML = msgs.slice(0, 30).map(m => {
      const icon = platformIcons[m.platform] || '📨';
      const dir = m.direction === 'in' ? '←' : '→';
      const color = m.direction === 'in' ? 'var(--accent)' : 'var(--green)';
      const time = m.time ? m.time.slice(11, 19) : '';
      const user = m.user || m.chat || '';
      const text = m.text || '';
      return `<div style="padding:0.2rem 0;border-bottom:1px solid var(--border);">
        <span style="color:var(--text-muted);">${time}</span>
        <span style="color:${color};"> ${dir}</span>
        <span> ${icon} <b>${esc(user.substring(0,20))}</b></span>
        <span style="color:var(--text-muted);"> ${esc(text.substring(0, 120))}${text.length > 120 ? '...' : ''}</span>
      </div>`;
    }).join('');

  } catch(e) {
    console.error('gateway messages:', e);
    document.getElementById('gw-messages-list').innerHTML = '<div style="color:var(--red);">Failed to load</div>';
  }
}

// ═══════════ VMOS WALLET RECHARGE ═══════════
function openVMOSRecharge() {
  document.getElementById('vmos-recharge-modal').style.display = 'flex';
  document.getElementById('vmos-recharge-status').innerHTML = '';
  updateVMOSRechargeEstimate();
}

function closeVMOSRecharge(e) {
  if (e && e.target !== document.getElementById('vmos-recharge-modal')) return;
  document.getElementById('vmos-recharge-modal').style.display = 'none';
}

function updateVMOSRechargeEstimate() {
  const amount = parseFloat(document.getElementById('vmos-recharge-amount').value) || 0;
  const rate = (S._cryptoLtcRate || 46);
  const ltc = rate > 0 ? (amount / rate) : 0;
  document.getElementById('vmos-recharge-ltc-estimate').textContent = 
    `≈ ${ltc.toFixed(6)} LTC (1 LTC = €${rate.toFixed(2)})`;
}

async function submitVMOSRecharge() {
  const amount = parseFloat(document.getElementById('vmos-recharge-amount').value);
  if (!amount || amount < 1) {
    document.getElementById('vmos-recharge-status').innerHTML = 
      '<span style="color:var(--red);">Minimum $1.00</span>';
    return;
  }
  if (!document.getElementById('vmos-recharge-agree').checked) {
    document.getElementById('vmos-recharge-status').innerHTML = 
      '<span style="color:var(--red);">Please agree to terms</span>';
    return;
  }
  
  const status = document.getElementById('vmos-recharge-status');
  status.innerHTML = '<span style="color:var(--accent);">Creating recharge order on VMOS Cloud...</span>';
  
  try {
    const r = await authFetch('/api/vmos/recharge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount_usd: amount, payment_method: 'ltc_wallet' })
    });
    const data = await r.json();
    
    if (data.ok) {
      const crypto = data.crypto || {};
      if (crypto.ok) {
        status.innerHTML = `
          <div style="color:var(--green);"><strong>✅ Payment Sent!</strong></div>
          <div style="font-size:0.6rem;">TXID: ${crypto.txid || 'N/A'}</div>
          <div>${crypto.amount_ltc} LTC sent</div>
          <div style="font-size:0.6rem;color:var(--text-muted);">VMOS wallet will credit in 10-30 min</div>`;
        setTimeout(() => { renderCrypto(); renderVMOSWallet(); }, 5000);
      } else {
        status.innerHTML = `<span style="color:var(--yellow);">Order created but payment: ${crypto.error || 'check manually'}</span>`;
      }
    } else {
      status.innerHTML = `<span style="color:var(--red);">${data.error || 'Recharge failed'}</span>`;
    }
  } catch(e) {
    status.innerHTML = `<span style="color:var(--red);">Error: ${e.message}</span>`;
  }
}

async function renderVMOSWallet() {
  try {
    const r = await authFetch('/api/vmos/wallet');
    const data = await r.json();
    document.getElementById('vmos-balance').textContent = 
      data.balance_usd !== undefined ? `US$ ${data.balance_usd.toFixed(2)}` : 'US$ --';
    document.getElementById('vmos-pending-count').innerHTML = 
      `<strong>${data.pending_count || 0}</strong> pending`;
  } catch(e) {
    // VMOS API might be down, show cached or empty
    document.getElementById('vmos-balance').textContent = 'US$ --';
  }
}

// ═══════════ AUTO-TUNNEL + SCREEN STREAM ═══════════
let _autoTunnelTimer = null;

function startAutoTunnel() {
  if (_autoTunnelTimer) return;
  _autoTunnelTimer = setInterval(autoTunnelTick, 30000); // every 30s
  autoTunnelTick(); // run immediately
}

function stopAutoTunnel() {
  if (_autoTunnelTimer) { clearInterval(_autoTunnelTimer); _autoTunnelTimer = null; }
}

async function autoTunnelTick() {
  try {
    // Check VMOS devices and establish tunnels for any without one
    const r = await authFetch('/api/vmos/devices');
    const data = await r.json();
    const devices = data.devices || {};
    
    for (const [padCode, dev] of Object.entries(devices)) {
      if (!dev.tunnel || !dev.tunnel.connected) {
        // Try to establish tunnel
        try {
          await authFetch(`/api/vmos/devices/${padCode}/tunnel`, { method: 'POST' });
        } catch(e) { /* tunnel might fail silently */ }
      }
    }
  } catch(e) { /* VMOS might be offline */ }
  
  // Also refresh screen devices list
  try { loadScreenDevices(); } catch(e) {}
}

function loadScreenDevices() {
  // Called by devices tab; also populates screen viewer dropdown
  populateScreenDevices();
}

// Start auto-tunnel when page loads
document.addEventListener('DOMContentLoaded', () => {
  setTimeout(startAutoTunnel, 2000);
});

// Update recharge estimate on amount change
document.addEventListener('DOMContentLoaded', () => {
  const amountInput = document.getElementById('vmos-recharge-amount');
  if (amountInput) {
    amountInput.addEventListener('input', updateVMOSRechargeEstimate);
  }
});

// Render VMOS wallet when Wallet tab is shown
const origRenderWallet = renderWallet;
renderWallet = function() {
  origRenderWallet();
  renderVMOSWallet();
};

// ═══════════ AUTO-REFRESH BALANCES ═══════════
let _balanceRefreshTimer = null;

function startBalanceAutoRefresh() {
  if (_balanceRefreshTimer) return;
  _balanceRefreshTimer = setInterval(autoRefreshBalances, 15000); // every 15s
}

function stopBalanceAutoRefresh() {
  if (_balanceRefreshTimer) { clearInterval(_balanceRefreshTimer); _balanceRefreshTimer = null; }
}

async function autoRefreshBalances() {
  // Refresh crypto snapshot
  try {
    const r = await authFetch('/api/crypto');
    const snap = await r.json();
    
    // Update top bar LTC
    if (snap.total_ltc !== undefined) {
      S._cryptoLtc = snap.total_ltc;
      document.getElementById('stat-crypto-hdr').textContent = 
        snap.total_ltc > 0 ? `${snap.total_ltc.toFixed(4)} LTC` : '0 LTC';
    }
    if (snap.ltc_eur_rate) {
      S._cryptoLtcRate = snap.ltc_eur_rate;
    }
    if (snap.total_eur !== undefined) {
      S._cryptoEur = snap.total_eur;
    }
    
    // Update crypto panel if on wallet tab
    if (isTabActive('wallet')) {
      renderCrypto();
    }
  } catch(e) { /* silent */ }
  
  // Refresh VMOS wallet
  try {
    await renderVMOSWallet();
  } catch(e) { /* silent */ }
  
  // Refresh wallet balances
  try {
    await renderOverviewStats();
  } catch(e) { /* silent */ }
}

// Start balance refresh on load
document.addEventListener('DOMContentLoaded', () => {
  setTimeout(startBalanceAutoRefresh, 5000);
});

// ═══════════ ZETA AGENT — Android Game Automation ═══════════
let ZetaState = {
  selectedAgentId: null,
  autoplayEnabled: false,
  autoplayTimer: null,
  screenshotTimer: null,
  historyTimer: null,
  promptPresets: [
    "Tap the collect button at bottom right",
    "Swipe left to open inventory",
    "Tap the play/continue button",
    "Swipe up to scroll",
    "Tap the settings gear icon",
    "Hold the attack button for 2 seconds",
    "Tap the back button",
    "Swipe right to go back"
  ]
};

async function refreshZetaAgents() {
  try {
    const res = await authFetch('/api/zeta/agents');
    const data = await res.json();
    const select = document.getElementById('zeta-agent-select');
    if (!select) return;
    
    const currentValue = select.value;
    select.innerHTML = '<option value="">Select or create agent...</option>';
    
    (data.agents || []).forEach(agent => {
      const opt = document.createElement('option');
      opt.value = agent.task_id;
      opt.textContent = `${agent.task_name} (${agent.device_serial}) [${agent.status}]`;
      select.appendChild(opt);
    });
    
    if (currentValue) select.value = currentValue;
  } catch (e) {
    console.error('Failed to refresh ZETA agents:', e);
  }
}

function selectZetaAgent() {
  const select = document.getElementById('zeta-agent-select');
  const taskId = select.value;
  ZetaState.selectedAgentId = taskId || null;

  const cards = ['zeta-status-card', 'zeta-screenshot-card', 'zeta-history-card'];
  cards.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = taskId ? 'block' : 'none';
  });

  // Show/hide Edit button
  const editBtn = document.getElementById('zeta-edit-btn');
  if (editBtn) editBtn.style.display = taskId ? 'inline-block' : 'none';

  if (taskId) {
    loadZetaAgentStatus(taskId);
    startZetaScreenshotPolling(taskId);
    startZetaHistoryPolling(taskId);
  } else {
    stopZetaPolling();
  }
}

async function loadZetaAgentStatus(taskId) {
  try {
    const res = await authFetch(`/api/zeta/agents/${taskId}`);
    const agent = await res.json();
    renderZetaAgentStatus(agent);
  } catch (e) {
    console.error('Failed to load ZETA agent status:', e);
  }
}

function renderZetaAgentStatus(agent) {
  // Update title
  document.getElementById('zeta-agent-title').textContent = agent.task_name || 'ZETA Agent';
  
  // Status badge
  const badge = document.getElementById('zeta-status-badge');
  badge.textContent = agent.status;
  badge.className = 'badge ' + getStatusClass(agent.status);
  
  // Stats
  document.getElementById('zeta-display-task-name').textContent = agent.task_name || '--';
  document.getElementById('zeta-display-device').textContent = agent.device_serial || '--';
  document.getElementById('zeta-display-game').textContent = agent.game_package || '--';
  document.getElementById('zeta-display-cadence').textContent = `${agent.cadence_ms || 200}ms`;
  
  const total = agent.total_actions || 0;
  const success = agent.successful_actions || 0;
  const failed = agent.failed_actions || 0;
  document.getElementById('zeta-actions').textContent = `${total} (${success}✅/${failed}❌)`;
  
  // Runtime
  const runtimeMs = agent.runtime_ms || 0;
  const runtimeSec = Math.floor(runtimeMs / 1000);
  const mins = Math.floor(runtimeSec / 60);
  const secs = runtimeSec % 60;
  document.getElementById('zeta-runtime').textContent = `${mins}m ${secs}s`;
  
  // Memory panels
  document.getElementById('zeta-stage-instruction').textContent = agent.stage_instruction || 'Initialize and assess current screen';
  document.getElementById('zeta-task-memory').textContent = agent.task_memory || '(empty)';
  document.getElementById('zeta-local-reasoning').textContent = agent.local_reasoning || '(empty)';
  
  // Control buttons visibility
  const isRunning = agent.status === 'running' || agent.status === 'in_progress';
  const isPaused = agent.status === 'paused';
  const isTerminal = agent.status === 'completed' || agent.status === 'failed' || agent.status === 'stopped';
  
  document.getElementById('zeta-start-btn').style.display = isRunning || isPaused ? 'none' : 'inline-block';
  document.getElementById('zeta-pause-btn').style.display = isRunning ? 'inline-block' : 'none';
  document.getElementById('zeta-resume-btn').style.display = isPaused ? 'inline-block' : 'none';
  document.getElementById('zeta-stop-btn').style.display = isRunning || isPaused ? 'inline-block' : 'none';
  
  // Update autoplay toggle
  const autoplayToggle = document.getElementById('zeta-autoplay-toggle');
  autoplayToggle.checked = ZetaState.autoplayEnabled;
  
  // Prompt presets
  renderZetaPromptPresets();
}

function getStatusClass(status) {
  switch (status) {
    case 'running': case 'in_progress': return 'status-running';
    case 'paused': return 'status-paused';
    case 'completed': return 'status-completed';
    case 'failed': return 'status-failed';
    case 'stopped': return 'status-stopped';
    default: return 'status-pending';
  }
}

function renderZetaPromptPresets() {
  const container = document.getElementById('zeta-prompt-presets');
  if (!container) return;
  
  container.innerHTML = ZetaState.promptPresets.map((preset, i) => 
    `<button type="button" class="btn btn-sm preset-btn" onclick="setZetaPromptPreset(${i})">${esc(preset)}</button>`
  ).join(' ');
}

function setZetaPromptPreset(index) {
  const input = document.getElementById('zeta-prompt-input');
  if (input && ZetaState.promptPresets[index]) {
    input.value = ZetaState.promptPresets[index];
  }
}

// Control Functions
async function startZetaAgent() {
  if (!ZetaState.selectedAgentId) return;
  try {
    const res = await authFetch(`/api/zeta/agents/${ZetaState.selectedAgentId}/start`, { method: 'POST' });
    const data = await res.json();
    if (data.ok) {
      toast('ZETA agent started', 'success');
      loadZetaAgentStatus(ZetaState.selectedAgentId);
      if (ZetaState.autoplayEnabled) startZetaAutoplay();
    } else {
      toast('Failed to start: ' + (data.status?.last_error || 'Unknown error'), 'error');
    }
  } catch (e) {
    toast('Error starting agent: ' + e.message, 'error');
  }
}

async function pauseZetaAgent() {
  if (!ZetaState.selectedAgentId) return;
  try {
    const res = await authFetch(`/api/zeta/agents/${ZetaState.selectedAgentId}/pause`, { method: 'POST' });
    const data = await res.json();
    if (data.ok) {
      toast('ZETA agent paused', 'success');
      loadZetaAgentStatus(ZetaState.selectedAgentId);
      stopZetaAutoplay();
    } else {
      toast('Failed to pause', 'error');
    }
  } catch (e) {
    toast('Error pausing agent: ' + e.message, 'error');
  }
}

async function resumeZetaAgent() {
  if (!ZetaState.selectedAgentId) return;
  try {
    const res = await authFetch(`/api/zeta/agents/${ZetaState.selectedAgentId}/resume`, { method: 'POST' });
    const data = await res.json();
    if (data.ok) {
      toast('ZETA agent resumed', 'success');
      loadZetaAgentStatus(ZetaState.selectedAgentId);
      if (ZetaState.autoplayEnabled) startZetaAutoplay();
    } else {
      toast('Failed to resume', 'error');
    }
  } catch (e) {
    toast('Error resuming agent: ' + e.message, 'error');
  }
}

async function stopZetaAgent() {
  if (!ZetaState.selectedAgentId) return;
  try {
    const res = await authFetch(`/api/zeta/agents/${ZetaState.selectedAgentId}/stop`, { method: 'POST' });
    const data = await res.json();
    if (data.ok) {
      toast('ZETA agent stopped', 'success');
      loadZetaAgentStatus(ZetaState.selectedAgentId);
      stopZetaAutoplay();
    } else {
      toast('Failed to stop', 'error');
    }
  } catch (e) {
    toast('Error stopping agent: ' + e.message, 'error');
  }
}

// Autoplay
function toggleZetaAutoplay() {
  ZetaState.autoplayEnabled = document.getElementById('zeta-autoplay-toggle').checked;
  if (ZetaState.autoplayEnabled) {
    startZetaAutoplay();
    toast('Autoplay enabled', 'info');
  } else {
    stopZetaAutoplay();
    toast('Autoplay disabled', 'info');
  }
}

function startZetaAutoplay() {
  if (!ZetaState.selectedAgentId || !ZetaState.autoplayEnabled) return;
  stopZetaAutoplay();
  
  ZetaState.autoplayTimer = setInterval(async () => {
    if (!ZetaState.autoplayEnabled || !ZetaState.selectedAgentId) {
      stopZetaAutoplay();
      return;
    }
    
    try {
      const res = await authFetch(`/api/zeta/agents/${ZetaState.selectedAgentId}`);
      const agent = await res.json();
      
      // If agent is still running, continue
      if (agent.status === 'running' || agent.status === 'in_progress') {
        // Optionally send a generic "continue" prompt
        return;
      }
      
      // If agent stopped/paused/failed, stop autoplay
      if (['paused', 'stopped', 'completed', 'failed'].includes(agent.status)) {
        stopZetaAutoplay();
        toast(`Autoplay stopped: agent ${agent.status}`, 'warn');
      }
    } catch (e) {
      stopZetaAutoplay();
      toast('Autoplay error: ' + e.message, 'error');
    }
  }, 5000); // Check every 5 seconds
}

function stopZetaAutoplay() {
  if (ZetaState.autoplayTimer) {
    clearInterval(ZetaState.autoplayTimer);
    ZetaState.autoplayTimer = null;
  }
}

// Prompt sending
async function sendZetaPrompt() {
  if (!ZetaState.selectedAgentId) {
    toast('Select an agent first', 'warn');
    return;
  }
  const input = document.getElementById('zeta-prompt-input');
  const prompt = input.value.trim();
  if (!prompt) {
    toast('Enter a prompt first', 'warn');
    return;
  }

  try {
    const res = await authFetch(`/api/zeta/agents/${ZetaState.selectedAgentId}/prompt`, {
      method: 'POST',
      body: JSON.stringify({ prompt })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    toast(`Directive queued for next Policy step (${data.queued ?? 1} pending)`, 'success');
    input.value = '';
  } catch (e) {
    toast('Error sending prompt: ' + e.message, 'error');
  }
}

// Screenshot polling
function startZetaScreenshotPolling(taskId) {
  stopZetaScreenshotPolling();
  
  const refreshSelect = document.getElementById('zeta-screenshot-refresh');
  const getInterval = () => parseInt(refreshSelect?.value || '3') * 1000;
  
  const poll = async () => {
    if (!ZetaState.selectedAgentId) return;
    
    try {
      const res = await authFetch(`/api/zeta/agents/${taskId}/screenshot`);
      const data = await res.json();
      
      if (data.screenshot) {
        const img = document.getElementById('zeta-screenshot-img');
        const placeholder = document.getElementById('zeta-screenshot-placeholder');
        img.src = 'data:image/png;base64,' + data.screenshot;
        img.style.display = 'block';
        placeholder.style.display = 'none';
        
        const now = new Date().toLocaleTimeString('de-DE');
        document.getElementById('zeta-screenshot-info').textContent = `Updated: ${now}`;
      }
    } catch (e) {
      console.error('Screenshot poll error:', e);
    }
  };
  
  poll();
  ZetaState.screenshotTimer = setInterval(poll, getInterval());
}

function stopZetaScreenshotPolling() {
  if (ZetaState.screenshotTimer) {
    clearInterval(ZetaState.screenshotTimer);
    ZetaState.screenshotTimer = null;
  }
}

function setZetaScreenshotRefresh() {
  if (ZetaState.selectedAgentId) {
    startZetaScreenshotPolling(ZetaState.selectedAgentId);
  }
}

// History polling
function startZetaHistoryPolling(taskId) {
  stopZetaHistoryPolling();
  
  const poll = async () => {
    if (!ZetaState.selectedAgentId) return;
    
    try {
      const res = await authFetch(`/api/zeta/agents/${taskId}`);
      const agent = await res.json();
      
      // Render history from last_policy_response or receipts
      renderZetaHistory(agent);
    } catch (e) {
      console.error('History poll error:', e);
    }
  };
  
  poll();
  ZetaState.historyTimer = setInterval(poll, 3000);
}

function stopZetaHistoryPolling() {
  if (ZetaState.historyTimer) {
    clearInterval(ZetaState.historyTimer);
    ZetaState.historyTimer = null;
  }
}

function renderZetaHistory(agent) {
  const container = document.getElementById('zeta-history-list');
  if (!container) return;
  
  // Build history from last_policy_response and receipts
  let html = '';
  
  if (agent.last_policy_response) {
    const policy = agent.last_policy_response;
    html += `<div style="color:var(--accent);margin-bottom:4px;">🧠 Policy: ${esc(policy.judgment || '')}</div>`;
    html += `<div style="color:var(--text-muted);font-size:0.6rem;margin-bottom:4px;">${esc(policy.local_reasoning || '')}</div>`;
    
    if (policy.actions && policy.actions.length) {
      policy.actions.forEach((action, i) => {
        const desc = `${action.action_type}${action.x !== undefined ? `(${action.x},${action.y})` : ''}${action.x2 !== undefined ? `->(${action.x2},${action.y2})` : ''} ${action.duration_ms}ms`;
        html += `<div style="margin-left:8px;margin-bottom:2px;">${i+1}. ${esc(desc)}</div>`;
      });
    }
  }
  
  if (agent.last_brain_response) {
    const brain = agent.last_brain_response;
    html += `<div style="color:var(--gold);margin:8px 0 4px;">🧠 Brain Review</div>`;
    html += `<div style="color:var(--text-muted);font-size:0.6rem;margin-bottom:4px;">Stage: ${esc(brain.stage_instruction || '')}</div>`;
    html += `<div style="color:var(--text-muted);font-size:0.6rem;margin-bottom:4px;">Memory: ${esc(brain.task_memory || '')}</div>`;
  }
  
  if (!html) {
    html = '<div style="color:var(--text-muted);text-align:center;padding:1rem;">No history yet</div>';
  }
  
  container.innerHTML = html;
}

// Cleanup when leaving tab
function stopZetaPolling() {
  stopZetaAutoplay();
  stopZetaScreenshotPolling();
  stopZetaHistoryPolling();
}

// Modal functions
function openCreateZetaAgentModal() {
  showModal('create-zeta-agent-modal');
  // Pre-fill device serial from connected devices
  const select = document.getElementById('zeta-device-serial');
  if (select && systemState.devices && systemState.devices.length) {
    select.value = systemState.devices[0].serial || systemState.devices[0];
  }
}

function closeCreateZetaAgentModal() {
  hideModal('create-zeta-agent-modal');
  document.getElementById('create-zeta-status').textContent = '';
}

async function submitCreateZetaAgent(event) {
  event.preventDefault();
  
  const statusEl = document.getElementById('create-zeta-status');
  statusEl.textContent = 'Creating agent...';
  statusEl.style.color = 'var(--accent)';
  
  const payload = {
    task_name: document.getElementById('zeta-task-name').value,
    device_serial: document.getElementById('zeta-device-serial').value,
    game_package: document.getElementById('zeta-game-package').value,
    objective: document.getElementById('zeta-objective').value,
    policy_api_url: document.getElementById('zeta-policy-url').value,
    policy_model: document.getElementById('zeta-policy-model').value,
    brain_api_url: document.getElementById('zeta-brain-url').value,
    brain_model: document.getElementById('zeta-brain-model').value,
    cadence_ms: parseInt(document.getElementById('zeta-cadence').value),
    brain_interval_ms: parseInt(document.getElementById('zeta-brain-interval').value),
    max_duration_ms: parseInt(document.getElementById('zeta-max-duration').value)
  };
  
  try {
    const res = await authFetch('/api/zeta/agents', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    
    if (data.task_id) {
      statusEl.textContent = '✅ Agent created!';
      statusEl.style.color = 'var(--green)';
      toast('ZETA agent created', 'success');
      setTimeout(() => {
        closeCreateZetaAgentModal();
        refreshZetaAgents();
        // Auto-select the new agent
        setTimeout(() => {
          const select = document.getElementById('zeta-agent-select');
          if (select) {
            select.value = data.task_id;
            selectZetaAgent();
          }
        }, 100);
      }, 1000);
    } else {
      statusEl.textContent = '❌ ' + (data.error || 'Failed to create agent');
      statusEl.style.color = 'var(--red)';
    }
  } catch (e) {
    statusEl.textContent = '❌ ' + e.message;
    statusEl.style.color = 'var(--red)';
  }
}

// Edit ZETA Agent Modal functions
function openEditZetaAgentModal() {
  const taskId = ZetaState.selectedAgentId;
  if (!taskId) return;

  // Load agent data first
  authFetch(`/api/zeta/agents/${taskId}`)
    .then(r => r.json())
    .then(agent => {
      document.getElementById('edit-zeta-task-id').value = taskId;
      document.getElementById('edit-zeta-task-name').value = agent.task_name || '';
      document.getElementById('edit-zeta-device-serial').value = agent.device_serial || '';
      document.getElementById('edit-zeta-game-package').value = agent.game_package || '';
      document.getElementById('edit-zeta-objective').value = agent.objective || '';
      document.getElementById('edit-zeta-policy-url').value = agent.policy_api_url || '';
      document.getElementById('edit-zeta-policy-model').value = agent.policy_model || '';
      document.getElementById('edit-zeta-brain-url').value = agent.brain_api_url || '';
      document.getElementById('edit-zeta-brain-model').value = agent.brain_model || '';
      document.getElementById('edit-zeta-cadence').value = agent.cadence_ms || 200;
      document.getElementById('edit-zeta-brain-interval').value = agent.brain_interval_ms || 10000;
      document.getElementById('edit-zeta-max-duration').value = agent.max_duration_ms || 2400000;

      // Set provider based on URL
      const providerSelect = document.getElementById('edit-zeta-provider');
      if (agent.policy_api_url?.includes('openrouter.ai') || agent.brain_api_url?.includes('openrouter.ai')) {
        providerSelect.value = 'openrouter';
      } else if (agent.policy_api_url?.includes('localhost') || agent.brain_api_url?.includes('localhost')) {
        providerSelect.value = 'local';
      }
      onZetaProviderChange('edit'); // Populate model dropdowns

      // Set model selects
      setTimeout(() => {
        document.getElementById('edit-zeta-policy-model-select').value = agent.policy_model || '';
        document.getElementById('edit-zeta-brain-model-select').value = agent.brain_model || '';
      }, 100);

      // Populate device/package dropdowns
      refreshZetaDeviceDropdown('edit');
      refreshZetaPackageDropdown('edit');

      document.getElementById('edit-zeta-status').textContent = '';
      showModal('edit-zeta-agent-modal');
    })
    .catch(e => {
      console.error('Failed to load agent for edit:', e);
      toast('Failed to load agent data', 'error');
    });
}

function closeEditZetaAgentModal() {
  hideModal('edit-zeta-agent-modal');
  document.getElementById('edit-zeta-status').textContent = '';
}

async function submitEditZetaAgent(event) {
  event.preventDefault();

  const taskId = document.getElementById('edit-zeta-task-id').value;
  if (!taskId) return;

  const statusEl = document.getElementById('edit-zeta-status');
  statusEl.textContent = 'Saving changes...';
  statusEl.style.color = 'var(--accent)';

  const payload = {
    task_name: document.getElementById('edit-zeta-task-name').value,
    device_serial: document.getElementById('edit-zeta-device-serial').value,
    game_package: document.getElementById('edit-zeta-game-package').value,
    objective: document.getElementById('edit-zeta-objective').value,
    policy_api_url: document.getElementById('edit-zeta-policy-url').value,
    policy_model: document.getElementById('edit-zeta-policy-model').value,
    brain_api_url: document.getElementById('edit-zeta-brain-url').value,
    brain_model: document.getElementById('edit-zeta-brain-model').value,
    cadence_ms: parseInt(document.getElementById('edit-zeta-cadence').value),
    brain_interval_ms: parseInt(document.getElementById('edit-zeta-brain-interval').value),
    max_duration_ms: parseInt(document.getElementById('edit-zeta-max-duration').value)
  };

  try {
    const res = await authFetch(`/api/zeta/agents/${taskId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    });
    const data = await res.json();

    if (data.ok) {
      statusEl.textContent = '✅ Settings saved!';
      statusEl.style.color = 'var(--green)';
      toast('ZETA agent settings updated', 'success');
      setTimeout(() => {
        closeEditZetaAgentModal();
        refreshZetaAgents();
        loadZetaAgentStatus(taskId);
      }, 1000);
    } else {
      statusEl.textContent = '❌ ' + (data.error || 'Failed to update agent');
      statusEl.style.color = 'var(--red)';
    }
  } catch (e) {
    statusEl.textContent = '❌ ' + e.message;
    statusEl.style.color = 'var(--red)';
  }
}

// Make functions global
window.refreshZetaAgents = refreshZetaAgents;
window.selectZetaAgent = selectZetaAgent;
window.loadZetaAgentStatus = loadZetaAgentStatus;
window.startZetaAgent = startZetaAgent;
window.pauseZetaAgent = pauseZetaAgent;
window.resumeZetaAgent = resumeZetaAgent;
window.stopZetaAgent = stopZetaAgent;
window.toggleZetaAutoplay = toggleZetaAutoplay;
window.sendZetaPrompt = sendZetaPrompt;
window.setZetaScreenshotRefresh = setZetaScreenshotRefresh;
window.setZetaPromptPreset = setZetaPromptPreset;
window.openCreateZetaAgentModal = openCreateZetaAgentModal;
window.closeCreateZetaAgentModal = closeCreateZetaAgentModal;
window.submitCreateZetaAgent = submitCreateZetaAgent;
window.openEditZetaAgentModal = openEditZetaAgentModal;
window.closeEditZetaAgentModal = closeEditZetaAgentModal;
window.submitEditZetaAgent = submitEditZetaAgent;

// Add CSS for ZETA agent styles
const zetaStyles = document.createElement('style');
zetaStyles.textContent = `
  .zeta-status-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 0.5rem; margin: 0.5rem 0; }
  .zeta-stat { background: var(--bg); padding: 0.5rem; border-radius: 6px; border: 1px solid var(--border); }
  .zeta-stat-label { display: block; font-size: 0.6rem; color: var(--text-muted); text-transform: uppercase; margin-bottom: 0.2rem; }
  .zeta-stat-value { font-size: 0.85rem; font-weight: 600; color: var(--text); }
  
  .zeta-memory-panel { margin: 1rem 0; }
  .memory-row { margin-bottom: 0.75rem; }
  .memory-row label { display: block; font-size: 0.65rem; font-weight: 600; color: var(--text-muted); margin-bottom: 0.25rem; }
  .memory-content { background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 0.5rem; font-size: 0.7rem; line-height: 1.4; min-height: 2.5rem; white-space: pre-wrap; font-family: var(--font-mono); }
  
  .zeta-controls { display: flex; gap: 0.5rem; flex-wrap: wrap; margin: 0.5rem 0; }
  
  .zeta-autoplay { margin: 0.5rem 0; }
  .toggle-switch { display: flex; align-items: center; gap: 0.5rem; cursor: pointer; }
  .toggle-switch input { display: none; }
  .toggle-slider { width: 44px; height: 24px; background: var(--border); border-radius: 12px; position: relative; transition: background 0.2s; }
  .toggle-slider::after { content: ''; position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; background: white; border-radius: 50%; transition: transform 0.2s; box-shadow: 0 1px 3px rgba(0,0,0,0.2); }
  .toggle-switch input:checked + .toggle-slider { background: var(--accent); }
  .toggle-switch input:checked + .toggle-slider::after { transform: translateX(20px); }
  .toggle-label { font-size: 0.75rem; color: var(--text); }
  
  .zeta-prompt-section { margin-top: 1rem; padding-top: 1rem; border-top: 1px solid var(--border); }
  .zeta-prompt-section h4 { font-size: 0.75rem; margin-bottom: 0.5rem; }
  .prompt-input-group { display: flex; gap: 0.5rem; margin-bottom: 0.5rem; }
  .prompt-input-group textarea { flex: 1; min-height: 60px; padding: 0.5rem; background: var(--bg); border: 1px solid var(--border); color: var(--text); border-radius: 6px; font-size: 0.75rem; resize: vertical; }
  .prompt-presets { display: flex; flex-wrap: wrap; gap: 0.25rem; }
  .preset-btn { font-size: 0.6rem !important; padding: 0.2rem 0.4rem !important; white-space: nowrap; }
  
  .zeta-screenshot-viewer { text-align: center; min-height: 200px; display: flex; align-items: center; justify-content: center; background: var(--bg); border-radius: 8px; }
  .zeta-screenshot-info { font-size: 0.6rem; color: var(--text-muted); margin-top: 0.5rem; text-align: center; }
  
  .badge.status-running { background: var(--green); color: white; }
  .badge.status-paused { background: var(--warning); color: var(--bg); }
  .badge.status-completed { background: var(--blue); color: white; }
  .badge.status-failed { background: var(--red); color: white; }
  .badge.status-stopped { background: var(--text-muted); color: white; }
  .badge.status-pending { background: var(--border); color: var(--text); }
`;
document.head.appendChild(zetaStyles);

// ZETA Help Modal & Dropdowns
const knownPackages = {
  "com.freecash.app": "💰 Freecash",
  "com.freecash.app2": "💰 Freecash (v2)",
  "com.freecash.bigfarm": "🌾 Big Farm Homestead",
  "com.freecash.disneysolitaire": "🃏 Disney Solitaire",
  "com.freecash.dicedreams": "🎲 Dice Dreams",
  "com.freecash.monopolygo": "🎩 Monopoly Go",
  "com.freecash.buscraze": "🚌 Bus Craze",
  "com.sicodice.app": "🎰 Sicodice",
  "com.bitvest.app": "💎 Bitvest",
  "com.example.game": "📱 Example Game"
};

// Provider configurations for auto-fill (fallback defaults)
const zetaProviders = {
  openrouter: {
    label: "☁ OpenRouter (Cloud API)",
    policyUrl: "https://openrouter.ai/api/v1",
    brainUrl: "https://openrouter.ai/api/v1",
    policyModels: [
      { value: "openrouter/qwen-2.5-7b-instruct", label: "Qwen 2.5 7B Instruct" },
      { value: "openrouter/qwen-2.5-14b-instruct", label: "Qwen 2.5 14B Instruct" },
      { value: "openrouter/qwen-2.5-32b-instruct", label: "Qwen 2.5 32B Instruct" },
      { value: "openrouter/phi-3.5-mini-instruct", label: "Phi-3.5 Mini Instruct" },
      { value: "openrouter/gemma-2-2b-it", label: "Gemma 2 2B IT" },
      { value: "openrouter/llama-3.1-8b-instruct", label: "Llama 3.1 8B Instruct" },
      { value: "openrouter/nemotron-3-ultra", label: "Nemotron 3 Ultra" },
      { value: "openrouter/mistral-7b-instruct", label: "Mistral 7B Instruct" },
      { value: "openrouter/zephyr-7b-beta", label: "Zephyr 7B Beta" }
    ],
    brainModels: [
      { value: "openrouter/qwen-2.5-32b-instruct", label: "Qwen 2.5 32B Instruct" },
      { value: "openrouter/qwen-2.5-72b-instruct", label: "Qwen 2.5 72B Instruct" },
      { value: "openrouter/llama-3.1-70b-instruct", label: "Llama 3.1 70B Instruct" },
      { value: "openrouter/llama-3.1-405b-instruct", label: "Llama 3.1 405B Instruct" },
      { value: "openrouter/nemotron-3-ultra", label: "Nemotron 3 Ultra" },
      { value: "openrouter/claude-3.5-sonnet", label: "Claude 3.5 Sonnet" },
      { value: "openrouter/gpt-4o", label: "GPT-4o" },
      { value: "openrouter/gpt-4o-mini", label: "GPT-4o Mini" }
    ]
  },
  local: {
    label: "💻 Local llama.cpp Server",
    policyUrl: "http://localhost:8080/v1",
    brainUrl: "http://localhost:8081/v1",
    policyModels: [
      { value: "qwen2.5-7b-instruct", label: "Qwen 2.5 7B Instruct" },
      { value: "qwen2.5-14b-instruct", label: "Qwen 2.5 14B Instruct" },
      { value: "phi-3.5-mini-instruct", label: "Phi-3.5 Mini Instruct" },
      { value: "gemma-2-2b-it", label: "Gemma 2 2B IT" },
      { value: "llama-3.1-8b-instruct", label: "Llama 3.1 8B Instruct" },
      { value: "mistral-7b-instruct", label: "Mistral 7B Instruct" },
      { value: "zephyr-7b-beta", label: "Zephyr 7B Beta" }
    ],
    brainModels: [
      { value: "qwen2.5-32b-instruct", label: "Qwen 2.5 32B Instruct" },
      { value: "qwen2.5-72b-instruct", label: "Qwen 2.5 72B Instruct" },
      { value: "llama-3.1-70b-instruct", label: "Llama 3.1 70B Instruct" },
      { value: "llama-3.1-405b-instruct", label: "Llama 3.1 405B Instruct" },
      { value: "nemotron-3-ultra", label: "Nemotron 3 Ultra" }
    ]
  }
};

// Fetch OpenRouter config from API and update zetaProviders
async function loadOpenRouterConfig() {
  try {
    const res = await authFetch('/api/config/openrouter');
    const data = await res.json();
    if (data.policy_models && data.brain_models) {
      zetaProviders.openrouter.policyModels = data.policy_models;
      zetaProviders.openrouter.brainModels = data.brain_models;
      zetaProviders.openrouter.policyUrl = data.policy_api_url;
      zetaProviders.openrouter.brainUrl = data.brain_api_url;
    }
    if (data.local) {
      zetaProviders.local.policyModels = data.local.policy_models;
      zetaProviders.local.brainModels = data.local.brain_models;
      zetaProviders.local.policyUrl = data.local.policy_api_url;
      zetaProviders.local.brainUrl = data.local.brain_api_url;
    }
    // Set saved model preferences as defaults in ZETA modals
    if (data.policy_model) {
      document.getElementById('zeta-policy-model').value = data.policy_model;
      document.getElementById('edit-zeta-policy-model').value = data.policy_model;
    }
    if (data.brain_model) {
      document.getElementById('zeta-brain-model').value = data.brain_model;
      document.getElementById('edit-zeta-brain-model').value = data.brain_model;
    }
    // Update URL inputs in ZETA modals
    if (data.policy_api_url) {
      document.getElementById('zeta-policy-url').value = data.policy_api_url;
      document.getElementById('edit-zeta-policy-url').value = data.policy_api_url;
    }
    if (data.brain_api_url) {
      document.getElementById('zeta-brain-url').value = data.brain_api_url;
      document.getElementById('edit-zeta-brain-url').value = data.brain_api_url;
    }
    // Populate settings modal dropdowns
    const policyModelSelect = document.getElementById('set-openrouter-policy-model');
    const brainModelSelect = document.getElementById('set-openrouter-brain-model');
    if (policyModelSelect && data.policy_models) {
      const current = policyModelSelect.value;
      policyModelSelect.innerHTML = '<option value="">-- Select from config --</option>';
      data.policy_models.forEach(m => {
        const opt = document.createElement('option');
        opt.value = m.value;
        opt.textContent = m.label;
        policyModelSelect.appendChild(opt);
      });
      if (current) policyModelSelect.value = current;
      else if (data.policy_model) policyModelSelect.value = data.policy_model;
    }
    if (brainModelSelect && data.brain_models) {
      const current = brainModelSelect.value;
      brainModelSelect.innerHTML = '<option value="">-- Select from config --</option>';
      data.brain_models.forEach(m => {
        const opt = document.createElement('option');
        opt.value = m.value;
        opt.textContent = m.label;
        brainModelSelect.appendChild(opt);
      });
      if (current) brainModelSelect.value = current;
      else if (data.brain_model) brainModelSelect.value = data.brain_model;
    }
    // Populate settings modal URL inputs
    if (data.policy_api_url) {
      document.getElementById('set-openrouter-policy-url').value = data.policy_api_url;
    }
    if (data.brain_api_url) {
      document.getElementById('set-openrouter-brain-url').value = data.brain_api_url;
    }
  } catch (e) {
    console.warn('Failed to load OpenRouter config:', e);
  }
}

function refreshZetaDeviceDropdown(prefix = '') {
  const selectId = prefix ? `edit-zeta-device-select` : 'zeta-device-select';
  const select = document.getElementById(selectId);
  if (!select) return;

  const current = select.value;
  select.innerHTML = '<option value="">-- Select known device --</option>';

  if (systemState.devices && systemState.devices.length) {
    systemState.devices.forEach(d => {
      const serial = d.serial || d;
      const model = d.model ? ` (${d.model})` : '';
      const status = d.status === 'device' ? ' ✅' : ' ⚠️';
      const opt = document.createElement('option');
      opt.value = serial;
      opt.textContent = `${serial}${model}${status}`;
      select.appendChild(opt);
    });
  }

  if (current) select.value = current;
}

function refreshZetaPackageDropdown(prefix = '') {
  const selectId = prefix ? `edit-zeta-package-select` : 'zeta-package-select';
  const select = document.getElementById(selectId);
  if (!select) return;

  const current = select.value;
  select.innerHTML = '<option value="">-- Select known game --</option>';

  Object.entries(knownPackages).forEach(([pkg, label]) => {
    const opt = document.createElement('option');
    opt.value = pkg;
    opt.textContent = `${label} (${pkg})`;
    select.appendChild(opt);
  });

  if (current) select.value = current;
}

function applyZetaDeviceSelect(prefix = '') {
  const selectId = prefix ? `edit-zeta-device-select` : 'zeta-device-select';
  const inputId = prefix ? `edit-zeta-device-serial` : 'zeta-device-serial';
  const select = document.getElementById(selectId);
  const input = document.getElementById(inputId);
  if (select && input && select.value) {
    input.value = select.value;
  }
}

function applyZetaPackageSelect(prefix = '') {
  const selectId = prefix ? `edit-zeta-package-select` : 'zeta-package-select';
  const inputId = prefix ? `edit-zeta-game-package` : 'zeta-game-package';
  const select = document.getElementById(selectId);
  const input = document.getElementById(inputId);
  if (select && input && select.value) {
    input.value = select.value;
  }
}

// Provider handler functions
function onZetaProviderChange(prefix = '') {
  const providerSelectId = prefix ? 'edit-zeta-provider' : 'zeta-provider';
  const providerSelect = document.getElementById(providerSelectId);
  const provider = providerSelect ? providerSelect.value : 'openrouter';
  const config = zetaProviders[provider] || zetaProviders.openrouter;

  // Update Policy URL dropdown
  const policyUrlSelectId = prefix ? 'edit-zeta-policy-url-select' : 'zeta-policy-url-select';
  const policyUrlInputId = prefix ? 'edit-zeta-policy-url' : 'zeta-policy-url';
  const policyUrlSelect = document.getElementById(policyUrlSelectId);
  const policyUrlInput = document.getElementById(policyUrlInputId);
  if (policyUrlSelect && policyUrlInput) {
    policyUrlSelect.innerHTML = '<option value="">-- Auto-fill from provider --</option>';
    const opt = document.createElement('option');
    opt.value = config.policyUrl;
    opt.textContent = config.policyUrl;
    policyUrlSelect.appendChild(opt);
    policyUrlInput.value = config.policyUrl;
  }

  // Update Brain URL dropdown
  const brainUrlSelectId = prefix ? 'edit-zeta-brain-url-select' : 'zeta-brain-url-select';
  const brainUrlInputId = prefix ? 'edit-zeta-brain-url' : 'zeta-brain-url';
  const brainUrlSelect = document.getElementById(brainUrlSelectId);
  const brainUrlInput = document.getElementById(brainUrlInputId);
  if (brainUrlSelect && brainUrlInput) {
    brainUrlSelect.innerHTML = '<option value="">-- Auto-fill from provider --</option>';
    const opt = document.createElement('option');
    opt.value = config.brainUrl;
    opt.textContent = config.brainUrl;
    brainUrlSelect.appendChild(opt);
    brainUrlInput.value = config.brainUrl;
  }

  // Update Policy Model dropdown
  const policyModelSelectId = prefix ? 'edit-zeta-policy-model-select' : 'zeta-policy-model-select';
  const policyModelInputId = prefix ? 'edit-zeta-policy-model' : 'zeta-policy-model';
  const policyModelSelect = document.getElementById(policyModelSelectId);
  const policyModelInput = document.getElementById(policyModelInputId);
  if (policyModelSelect && policyModelInput) {
    policyModelSelect.innerHTML = '<option value="">-- Select model for provider --</option>';
    config.policyModels.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m.value;
      opt.textContent = m.label;
      policyModelSelect.appendChild(opt);
    });
    if (config.policyModels.length > 0) {
      policyModelInput.value = config.policyModels[0].value;
    }
  }

  // Update Brain Model dropdown
  const brainModelSelectId = prefix ? 'edit-zeta-brain-model-select' : 'zeta-brain-model-select';
  const brainModelInputId = prefix ? 'edit-zeta-brain-model' : 'zeta-brain-model';
  const brainModelSelect = document.getElementById(brainModelSelectId);
  const brainModelInput = document.getElementById(brainModelInputId);
  if (brainModelSelect && brainModelInput) {
    brainModelSelect.innerHTML = '<option value="">-- Select model for provider --</option>';
    config.brainModels.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m.value;
      opt.textContent = m.label;
      brainModelSelect.appendChild(opt);
    });
    if (config.brainModels.length > 0) {
      brainModelInput.value = config.brainModels[0].value;
    }
  }
}

function applyZetaPolicyUrlSelect(prefix = '') {
  const selectId = prefix ? 'edit-zeta-policy-url-select' : 'zeta-policy-url-select';
  const inputId = prefix ? 'edit-zeta-policy-url' : 'zeta-policy-url';
  const select = document.getElementById(selectId);
  const input = document.getElementById(inputId);
  if (select && input && select.value) {
    input.value = select.value;
  }
}

function applyZetaBrainUrlSelect(prefix = '') {
  const selectId = prefix ? 'edit-zeta-brain-url-select' : 'zeta-brain-url-select';
  const inputId = prefix ? 'edit-zeta-brain-url' : 'zeta-brain-url';
  const select = document.getElementById(selectId);
  const input = document.getElementById(inputId);
  if (select && input && select.value) {
    input.value = select.value;
  }
}

function applyZetaPolicyModelSelect(prefix = '') {
  const selectId = prefix ? 'edit-zeta-policy-model-select' : 'zeta-policy-model-select';
  const inputId = prefix ? 'edit-zeta-policy-model' : 'zeta-policy-model';
  const select = document.getElementById(selectId);
  const input = document.getElementById(inputId);
  if (select && input && select.value) {
    input.value = select.value;
  }
}

function applyZetaBrainModelSelect(prefix = '') {
  const selectId = prefix ? 'edit-zeta-brain-model-select' : 'zeta-brain-model-select';
  const inputId = prefix ? 'edit-zeta-brain-model' : 'zeta-brain-model';
  const select = document.getElementById(selectId);
  const input = document.getElementById(inputId);
  if (select && input && select.value) {
    input.value = select.value;
  }
}

// Update openCreateZetaAgentModal to also refresh provider dropdowns
const origOpenCreateZetaAgentModal = openCreateZetaAgentModal;
openCreateZetaAgentModal = async function() {
  origOpenCreateZetaAgentModal();
  await loadOpenRouterConfig();
  refreshZetaDeviceDropdown('');
  refreshZetaPackageDropdown('');
  onZetaProviderChange(''); // Initialize with default provider
};

// Make global
window.showZetaHelpModal = showZetaHelpModal;
window.applyZetaDeviceSelect = applyZetaDeviceSelect;
window.applyZetaPackageSelect = applyZetaPackageSelect;
window.applyZetaPolicyUrlSelect = applyZetaPolicyUrlSelect;
window.applyZetaBrainUrlSelect = applyZetaBrainUrlSelect;
window.applyZetaPolicyModelSelect = applyZetaPolicyModelSelect;
window.applyZetaBrainModelSelect = applyZetaBrainModelSelect;
window.onZetaProviderChange = onZetaProviderChange;
window.refreshZetaDeviceDropdown = refreshZetaDeviceDropdown;
window.refreshZetaPackageDropdown = refreshZetaPackageDropdown;

// Add CSS for new styles
const zetaExtraStyles = document.createElement('style');
zetaExtraStyles.textContent = `
  .input-with-select { display: flex; flex-direction: column; gap: 0.25rem; }
  .input-with-select select { padding: 0.4rem; background: var(--bg); border: 1px solid var(--border); color: var(--text); border-radius: 4px; font-size: 0.75rem; }
  .input-with-select input { padding: 0.4rem; background: var(--bg); border: 1px solid var(--border); color: var(--text); border-radius: 4px; font-size: 0.75rem; }
  
  .help-inline { cursor: pointer; color: var(--accent); font-size: 0.7rem; margin-left: 0.25rem; vertical-align: middle; }
  .help-inline:hover { text-decoration: underline; }
  
  .help-section { margin-bottom: 1.5rem; padding-bottom: 1rem; border-bottom: 1px solid var(--border); }
  .help-section:last-child { border-bottom: none; }
  .help-section h4 { margin: 0 0 0.5rem; font-size: 0.85rem; color: var(--accent); }
  .help-section p { margin: 0 0 0.5rem; font-size: 0.75rem; color: var(--text); }
  .help-section ul { margin: 0.5rem 0 0 1rem; padding: 0; }
  .help-section li { margin: 0.25rem 0; }
  .help-section code { background: var(--bg); padding: 0.1rem 0.3rem; border-radius: 3px; font-size: 0.7rem; }
  .help-section pre { margin: 0.5rem 0; white-space: pre-wrap; }
  .help-section table { font-size: 0.7rem; }
  .help-section th, .help-section td { padding: 0.3rem 0.5rem; text-align: left; }
  .help-section th { color: var(--text-muted); font-weight: 600; }
`;
document.head.appendChild(zetaExtraStyles);

// ── Bus Craze Progress ─────────────────────────────────────────────────
async function bcRefresh() {
  try {
    const res = await authFetch('/api/bus-craze/progress');
    const data = await res.json();
    document.getElementById('bc-level').textContent = data.current_level || '--';
    document.getElementById('bc-coins').textContent = (data.coins || 0).toLocaleString();
    document.getElementById('bc-time').textContent = data.est_time_remaining || '--';
    document.getElementById('bc-device-coins').textContent = (data.coins || 0).toLocaleString();
    const pct = Math.min(100, Math.round((data.current_level / data.target_level) * 100));
    document.getElementById('bc-progress-bar').style.width = pct + '%';
    const progressText = document.querySelector('#tab-bus-craze .progress-text');
    if (progressText) progressText.textContent = `Level ${data.current_level} / ${data.target_level} (${pct}%)`;

    if (data.level_history && data.level_history.length) {
      let html = '';
      data.level_history.forEach(l => {
        html += `<tr style="cursor:pointer" data-lvl="${l.level}">
          <td>${l.level}</td><td>${l.links || '--'}</td><td>${l.time || '--'}</td>
          <td>${l.coins_earned || '--'}</td>
          <td><span class="reward">${l.difficulty || '--'}</span></td>
          <td>${l.notes || '--'}</td></tr>`;
      });
      document.getElementById('bc-history-body').innerHTML = html;
      // Click to show layout
      document.querySelectorAll('#bc-history-body tr').forEach((row, i) => {
        row.addEventListener('click', () => {
          const lvl = data.level_history[i];
          document.getElementById('bc-layout').textContent = lvl.layout || 'No layout data.';
        });
      });
    }
  } catch(e) {
    console.error('Bus Craze refresh:', e);
  }
}

