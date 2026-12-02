/**
 * Freecash Family Dashboard — Frontend Logic
 * SSE real-time updates, account/agent/wallet rendering, modals.
 */

// ── State ────────────────────────────────────────────────────────────────
let state = {
  accounts: {},
  agents: {},
  wallets: {},
  summary: {},
  selectedAccount: null,
  agentFilter: 'all',
  walletAccount: null,
  currentUser: null,
};

// ── Auth guard for fetch ────────────────────────────────────────────────
async function authFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  if (res.status === 401) {
    window.location.href = '/login';
    throw new Error('unauthorized');
  }
  return res;
}

// ── Init ─────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  // Use server-injected user data — no /api/me roundtrip needed
  if (window.__FC_USER && window.__FC_USER.username) {
    state.currentUser = window.__FC_USER;
    renderUserPill();
  } else {
    // Fallback: try /api/me, with retry
    let ok = false;
    for (let i = 0; i < 3; i++) {
      try {
        const meRes = await fetch('/api/me');
        if (meRes.ok) {
          const data = await meRes.json();
          if (data.authenticated) {
            state.currentUser = data;
            renderUserPill();
            ok = true;
            break;
          }
        }
      } catch(e) {}
      if (i < 2) await new Promise(r => setTimeout(r, 300));
    }
    if (!ok) {
      // only redirect if not already on login page
      if (!window.location.pathname.startsWith('/login')) {
        window.location.href = '/login';
      }
      return;
    }
  }

  connectSSE();
  refreshAll();
  renderCrypto();
  pollSystem();
  setInterval(pollSystem, 30000);  // every 30s
  setInterval(updateClock, 1000);
  updateClock();

  // filter tabs
  document.querySelectorAll('#agent-filter .tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('#agent-filter .tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      state.agentFilter = tab.dataset.filter;
      renderAgents();
    });
  });
});

// ── SSE (Server-Sent Events) ────────────────────────────────────────────
function connectSSE() {
  const es = new EventSource('/api/stream');
  const dot = document.getElementById('connection-dot');

  es.onopen = () => {
    dot.textContent = '● live';
    dot.classList.remove('disconnected');
  };

  es.onerror = (e) => {
    // EventSource doesn't give us status codes — if connection fails
    // after being open, it might be auth. Re-check /api/me.
    dot.textContent = '● offline';
    dot.classList.add('disconnected');
    es.close();
    // check if session still valid
    fetch('/api/me').then(r => r.json()).then(d => {
      if (!d.authenticated) window.location.href = '/login';
    });
    setTimeout(connectSSE, 5000);
  };

  es.addEventListener('account_updated', () => refreshAll());
  es.addEventListener('agent_updated', () => refreshAll());
  es.addEventListener('agent_log', () => refreshAll());
  es.addEventListener('wallet_updated', () => refreshAll());
  es.addEventListener('freecash_updated', () => refreshAll());
  es.addEventListener('crypto_updated', () => { pollSystem(); renderCrypto(); });
}

// ── User Pill / Logout ──────────────────────────────────────────────────
function renderUserPill() {
  const el = document.getElementById('user-pill');
  if (!el || !state.currentUser) return;
  const u = state.currentUser;
  el.innerHTML = `👤 ${esc(u.display_name)} <span style="font-size:0.6rem;color:var(--text-muted);">(${u.role})</span>`;
}

async function doLogout() {
  await fetch('/api/logout', { method: 'POST' });
  window.location.href = '/login';
}

// ── Live System Poller ──────────────────────────────────────────────────
let systemState = { devices_connected: 0, processes: [], sicodice: {} };

async function pollSystem() {
  try {
    const res = await authFetch('/api/system');
    if (!res.ok) return;
    const data = await res.json();
    systemState = data;
    renderSystemIndicators();
  } catch(e) {}
}

function renderSystemIndicators() {
  const s = systemState.summary || {};
  // device indicator
  const devEl = document.getElementById('sys-devices');
  if (devEl) {
    if (s.devices_online > 0) {
      devEl.innerHTML = `📱 ${s.devices_online} device${s.devices_online!==1?'s':''}`;
      devEl.style.color = 'var(--green)';
    } else {
      devEl.innerHTML = '📱 0 devices';
      devEl.style.color = 'var(--red)';
    }
  }
  // process indicator
  const procEl = document.getElementById('sys-processes');
  if (procEl) {
    const autoCount = (systemState.processes || []).filter(p => p.skill).length;
    if (autoCount > 0) {
      procEl.innerHTML = `⚙ ${autoCount} running`;
      procEl.style.color = 'var(--green)';
    } else {
      procEl.innerHTML = '⚙ idle';
      procEl.style.color = 'var(--text-muted)';
    }
  }
  // sicodice indicator
  const scEl = document.getElementById('sys-sicodice');
  if (scEl && systemState.sicodice?.available) {
    const sc = systemState.sicodice;
    const lastClaim = sc.last_claim ? new Date(sc.last_claim) : null;
    const ago = lastClaim ? Math.floor((Date.now() - lastClaim.getTime()) / 3600000) : null;
    scEl.innerHTML = `🎲 ${sc.successful}/${sc.total_claims} claims${ago !== null ? ' · ' + ago + 'h ago' : ''}`;
    scEl.style.color = 'var(--accent)';
  }

  // add live dots to agent cards
  if (systemState.agent_process_match) {
    systemState.agent_process_match.forEach(m => {
      const card = document.querySelector(`.agent-card[data-agent-id="${m.agent_id}"]`);
      if (card) {
        const dot = card.querySelector('.live-dot');
        if (m.process_running) {
          if (!dot) {
            const header = card.querySelector('.agent-header');
            header?.insertAdjacentHTML('beforeend', '<span class="live-dot pulse-dot" title="Process running live">🔴</span>');
          }
        } else {
          dot?.remove();
        }
      }
    });
  }
}

// ── Data Fetching ───────────────────────────────────────────────────────
async function refreshAll() {
  try {
    const [accRes, agtRes, walRes, sumRes] = await Promise.all([
      authFetch('/api/accounts'),
      authFetch('/api/agents'),
      authFetch('/api/wallets'),
      authFetch('/api/summary'),
    ]);
    const accounts = await accRes.json();
    const agents = await agtRes.json();
    const wallets = await walRes.json();
    const summary = await sumRes.json();

    state.accounts = accounts.accounts || {};
    state.agents = agents.agents || {};
    state.wallets = wallets.wallets || {};
    state.summary = summary;

    renderHeader();
    renderAccounts();
    renderAgents();
    renderWallet();
  } catch (e) {
    console.error('refresh error:', e);
  }
}

// ── Header Stats ────────────────────────────────────────────────────────
function renderHeader() {
  const s = state.summary;
  document.getElementById('stat-earned').textContent = fmtEur(s.total_earned || 0);
  document.getElementById('stat-spent').textContent = fmtEur(s.total_spent || 0);
  const net = s.net_profit || 0;
  const profitEl = document.getElementById('stat-profit');
  profitEl.textContent = fmtEur(Math.abs(net));
  profitEl.style.color = net >= 0 ? 'var(--green)' : 'var(--red)';
  document.getElementById('stat-profitsign')?.remove();
  if (net < 0) {
    profitEl.insertAdjacentHTML('beforebegin', '<span id="stat-profitsign" style="color:var(--red);font-weight:700;">-</span>');
  }
  document.getElementById('stat-pending').textContent = fmtEur(s.total_pending || 0);
  document.getElementById('stat-agents').textContent =
    `${s.agents_running || 0}/${s.agents_total || 0}`;
}

function updateClock() {
  const now = new Date();
  document.getElementById('clock').textContent =
    now.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// ── Accounts ────────────────────────────────────────────────────────────
function renderAccounts() {
  const list = document.getElementById('account-list');
  const accounts = Object.values(state.accounts);

  if (!accounts.length) {
    list.innerHTML = '<div style="padding:1rem;color:var(--text-muted);text-align:center;">No accounts configured</div>';
    return;
  }

  list.innerHTML = accounts.map(a => {
    const wallet = state.wallets[a.id];
    const balance = wallet ? wallet.current_balance : 0;
    const myAgents = Object.values(state.agents).filter(ag => ag.account_id === a.id);
    const dots = myAgents.map(ag => {
      let cls = 'dot-running';
      if (ag.status === 'completed') cls = 'dot-completed';
      else if (ag.status === 'paused') cls = 'dot-paused';
      else if (ag.status === 'failed') cls = 'dot-failed';
      return `<span class="acct-agent-dot ${cls}" title="${ag.offer_name}: ${ag.status}"></span>`;
    }).join('');

    const sel = state.selectedAccount === a.id ? ' selected' : '';
    return `
      <div class="account-card${sel}" onclick="selectAccount('${a.id}')">
        <div class="acct-header">
          <div>
            <div class="acct-name">${esc(a.name)}</div>
            <div class="acct-device">📱 ${esc(a.device_name)} (${esc(a.device_id)})</div>
          </div>
          <span class="acct-status status-${a.status}">${a.status}</span>
        </div>
        <div class="acct-balance">
          <span class="bal-label">Balance: </span>
          <span class="bal-value">${fmtEur(balance)}</span>
        </div>
        <div class="acct-agents">${dots || '<span style="font-size:0.6rem;color:var(--text-muted);">no agents</span>'}</div>
      </div>`;
  }).join('');
}

function selectAccount(id) {
  state.selectedAccount = state.selectedAccount === id ? null : id;
  renderAccounts();
  if (state.selectedAccount) {
    document.getElementById('wallet-account-select').value = id;
    state.walletAccount = id;
    renderWallet();
  }
  renderAgents();
}

// ── Agents ──────────────────────────────────────────────────────────────
function renderAgents() {
  const list = document.getElementById('agent-list');
  let agents = Object.values(state.agents);

  // filter by account
  if (state.selectedAccount) {
    agents = agents.filter(a => a.account_id === state.selectedAccount);
  }
  // filter by status
  if (state.agentFilter !== 'all') {
    agents = agents.filter(a => a.status === state.agentFilter);
  }

  if (!agents.length) {
    list.innerHTML = '<div style="padding:2rem;color:var(--text-muted);text-align:center;">No agents match filter</div>';
    return;
  }

  // sort: running first, then by updated_at desc
  agents.sort((a, b) => {
    const order = { in_progress: 0, failed: 1, paused: 2, completed: 3, stopped: 4 };
    return (order[a.status] ?? 5) - (order[b.status] ?? 5);
  });

  list.innerHTML = agents.map(a => {
    const acct = state.accounts[a.account_id];
    const acctName = acct ? acct.name : a.account_id;
    const statusIcon = statusEmoji(a.status);
    const fillCls = a.status === 'completed' ? 'completed' : a.status === 'paused' ? 'paused' : a.status === 'failed' ? 'failed' : 'running';
    const errorBlock = a.error_count > 0 && a.last_error
      ? `<div class="agent-error" title="${esc(a.last_error)}">⚠ ${a.error_count} error${a.error_count > 1 ? 's' : ''}: ${esc(a.last_error)}</div>`
      : '';

    let timeRemaining = '';
    if (a.time_remaining_hours > 0) {
      const h = Math.floor(a.time_remaining_hours);
      timeRemaining = `<span class="meta-item">⏱ ${h}h left</span>`;
    }

    return `
      <div class="agent-card" data-agent-id="${a.id}" onclick="openAgentDetail('${a.id}')">
        <div class="agent-header">
          <div class="agent-offer">${statusIcon} ${esc(a.offer_name)}</div>
          <div class="agent-reward">${esc(a.reward_currency === 'USD' ? '$' : '€')}${a.reward_amount.toFixed(2)}</div>
        </div>
        <div class="agent-task">${esc(a.task_description)} <span style="color:var(--text-muted);font-size:0.65rem;">— ${esc(acctName)}</span></div>
        <div class="agent-step">▸ ${esc(a.current_step)}</div>
        <div class="progress-bar">
          <div class="progress-fill ${fillCls}" style="width:${a.progress}%"></div>
        </div>
        <div class="agent-meta">
          <span class="meta-item">🔄 ${a.progress}%</span>
          <span class="meta-item">🔁 ${a.cycle_count} cycles</span>
          ${timeRemaining}
          ${a.cards_drawn > 0 ? `<span class="meta-item">🃏 ${a.cards_drawn}</span>` : ''}
        </div>
        ${errorBlock}
      </div>`;
  }).join('');
}

function statusEmoji(status) {
  switch (status) {
    case 'in_progress': return '🟢';
    case 'completed': return '✅';
    case 'paused': return '⏸';
    case 'failed': return '🔴';
    case 'stopped': return '⏹';
    default: return '⚪';
  }
}

// ── Agent Detail Modal ──────────────────────────────────────────────────
function openAgentDetail(id) {
  const a = state.agents[id];
  if (!a) return;

  const acct = state.accounts[a.account_id];
  const wallet = state.wallets[a.account_id];

  document.getElementById('modal-title').textContent = `${statusEmoji(a.status)} ${esc(a.offer_name)}`;
  document.getElementById('modal-body').innerHTML = `
    <div class="detail-grid">
      <div class="detail-item"><label>Status</label><span>${a.status.replace('_', ' ')}</span></div>
      <div class="detail-item"><label>Progress</label><span>${a.progress}%</span></div>
      <div class="detail-item"><label>Account</label><span>${esc(acct?.name || a.account_id)}</span></div>
      <div class="detail-item"><label>Device</label><span>${esc(a.device_id || 'N/A')}</span></div>
      <div class="detail-item"><label>Skill</label><span>${esc(a.skill)}</span></div>
      <div class="detail-item"><label>Reward</label><span style="color:var(--green)">${esc(a.reward_currency)} ${a.reward_amount?.toFixed(2)}</span></div>
      <div class="detail-item"><label>Cycles</label><span>${a.cycle_count}</span></div>
      <div class="detail-item"><label>Cards Drawn</label><span>${a.cards_drawn || 'N/A'}</span></div>
      <div class="detail-item"><label>Stars</label><span>${a.stars_earned || 'N/A'}</span></div>
      <div class="detail-item"><label>Errors</label><span style="color:${a.error_count > 0 ? 'var(--red)' : 'var(--green)'}">${a.error_count}</span></div>
      <div class="detail-item"><label>Started</label><span>${fmtTime(a.started_at)}</span></div>
      <div class="detail-item"><label>Updated</label><span>${fmtTime(a.updated_at)}</span></div>
      ${a.estimated_completion ? `<div class="detail-item"><label>Est. Completion</label><span>${fmtTime(a.estimated_completion)}</span></div>` : ''}
      ${a.time_remaining_hours > 0 ? `<div class="detail-item"><label>Time Left</label><span>${Math.floor(a.time_remaining_hours)}h</span></div>` : ''}
    </div>
    <div class="progress-bar" style="height:10px;margin-bottom:1rem;">
      <div class="progress-fill ${a.status === 'completed' ? 'completed' : 'running'}" style="width:${a.progress}%"></div>
    </div>
    <div class="detail-item" style="margin-bottom:0.5rem;">
      <label>Current Step</label>
      <span style="color:var(--accent);">▸ ${esc(a.current_step)}</span>
    </div>
    ${a.last_action ? `<div class="detail-item" style="margin-bottom:0.5rem;"><label>Last Action</label><span>${esc(a.last_action)}</span></div>` : ''}
    ${a.last_error ? `<div class="agent-error" style="margin-bottom:0.5rem;">Last error: ${esc(a.last_error)}</div>` : ''}
    <h4 style="font-size:0.75rem;margin-bottom:0.5rem;">📋 Log</h4>
    <div class="log-list">${(a.logs || []).slice(-20).reverse().map(l => `
      <div class="log-entry">
        <span class="log-time">${fmtTime(l.timestamp)}</span>
        <span class="log-level log-${l.level}">${l.level}</span>
        <span class="log-msg">${esc(l.message)}</span>
      </div>`).join('') || '<div style="color:var(--text-muted);">No log entries</div>'}</div>
  `;

  // footer buttons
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

function closeModal(e) {
  if (e && e.target !== document.getElementById('agent-modal')) return;
  document.getElementById('agent-modal').classList.remove('open');
}

async function agentAction(id, action) {
  try {
    const res = await authFetch(`/api/agents/${id}/${action}`, { method: 'POST' });
    if (res.ok) {
      await refreshAll();
      // re-open modal with fresh data
      openAgentDetail(id);
    }
  } catch (e) {
    console.error('agent action error:', e);
  }
}

// ── Wallet ──────────────────────────────────────────────────────────────
function renderWallet() {
  const sel = document.getElementById('wallet-account-select');
  const accountIds = Object.keys(state.wallets);

  // populate select
  if (sel.children.length === 0) {
    sel.innerHTML = accountIds.map(id => {
      const w = state.wallets[id];
      return `<option value="${id}">${esc(w.account_name)}</option>`;
    }).join('');
    if (accountIds.length > 0) state.walletAccount = accountIds[0];
  }

  if (!state.walletAccount && accountIds.length > 0) {
    state.walletAccount = accountIds[0];
  }

  sel.value = state.walletAccount || '';

  const wallet = state.wallets[state.walletAccount];
  if (!wallet) {
    document.getElementById('wallet-summary').innerHTML =
      '<div style="padding:1rem;color:var(--text-muted);text-align:center;">No wallet data</div>';
    document.getElementById('tx-list').innerHTML = '';
    return;
  }

  const net = wallet.current_balance;
  const liveBal = wallet.freecash_live_balance;
  const liveSync = wallet.freecash_last_sync;
  const liveAge = liveSync ? Math.floor((Date.now() - new Date(liveSync).getTime()) / 60000) : null;

  document.getElementById('wallet-summary').innerHTML = `
    <div class="wallet-stat">
      <div class="ws-label">Wallet Balance</div>
      <div class="ws-value" style="color:${net >= 0 ? 'var(--green)' : 'var(--red)'}">${fmtEur(net)}</div>
    </div>
    <div class="wallet-stat">
      <div class="ws-label">Freecash Live ${liveAge !== null ? '(' + liveAge + 'm ago)' : ''}</div>
      <div class="ws-value" style="color:var(--accent);font-size:0.85rem;">
        ${liveBal !== undefined ? '📱 ' + fmtEur(liveBal) : '<span style="color:var(--text-muted);">not synced</span>'}
      </div>
    </div>
    <div class="wallet-stat">
      <div class="ws-label">Earned</div>
      <div class="ws-value earn">${fmtEur(wallet.total_earned)}</div>
    </div>
    <div class="wallet-stat">
      <div class="ws-label">Spent</div>
      <div class="ws-value spend">${fmtEur(wallet.total_spent)}</div>
    </div>
    <div class="wallet-stat">
      <div class="ws-label">Pending</div>
      <div class="ws-value" style="color:var(--yellow)">${fmtEur(wallet.pending_rewards || 0)}</div>
    </div>
    <div class="wallet-actions">
      <button class="btn btn-sm btn-green" onclick="openTxModal()">➕ Add Tx</button>
      <button class="btn btn-sm" onclick="syncFreecash()" title="Sync balance from device">🔄 Sync</button>
    </div>
  `;

  const txList = document.getElementById('tx-list');
  const txs = wallet.transactions || [];
  if (!txs.length) {
    txList.innerHTML = '<div style="padding:1rem;color:var(--text-muted);text-align:center;">No transactions yet</div>';
    return;
  }

  txList.innerHTML = txs.map(tx => {
    const isReward = tx.type === 'reward';
    const cls = isReward ? 'tx-reward' : 'tx-purchase';
    const icon = isReward ? '💰' : '🛒';
    const sign = isReward ? '+' : '-';
    const amtCls = isReward ? 'earn' : 'spend';
    const amt = isReward ? tx.amount : Math.abs(tx.amount);
    return `
      <div class="tx-item ${cls}">
        <div class="tx-icon">${icon}</div>
        <div class="tx-details">
          <div class="tx-source">${esc(tx.source)}</div>
          <div class="tx-meta">${fmtTime(tx.timestamp)} ${tx.skill ? '· ' + esc(tx.skill) : ''}</div>
        </div>
        <div class="tx-amount ${amtCls}">${sign}${esc(tx.currency === 'USD' ? '$' : '€')}${amt.toFixed(2)}</div>
      </div>`;
  }).join('');
}

// ── Freecash Sync ───────────────────────────────────────────────────────
async function syncFreecash() {
  const btn = event?.target;
  if (btn) { btn.disabled = true; btn.textContent = '⏳'; }
  try {
    // Get instructions from server
    const res = await authFetch('/api/freecash/sync', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({device_id: 'cb39e2e9', mode: 'quick'}),
    });
    const data = await res.json();
    if (data.instructions?.screenshot) {
      // The agent takes over here — but in the UI we show a hint
      alert(`Sync requested. Screenshot at: ${data.instructions.screenshot}\nAgent will vision-analyze and post balance.`);
    } else if (data.saved) {
      await refreshAll();
    }
  } catch(e) {
    console.error('sync error:', e);
  }
  if (btn) { btn.disabled = false; btn.textContent = '🔄 Sync'; }
}

// ── Transaction Modal ───────────────────────────────────────────────────
function openTxModal() {
  // populate account select
  const sel = document.getElementById('tx-account');
  sel.innerHTML = Object.entries(state.wallets).map(([id, w]) =>
    `<option value="${id}" ${id === state.walletAccount ? 'selected' : ''}>${esc(w.account_name)}</option>`
  ).join('');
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
  const currency = document.getElementById('tx-currency').value;
  const source = document.getElementById('tx-source').value;
  const skill = document.getElementById('tx-skill').value || null;
  const agentId = document.getElementById('tx-agent').value || null;

  const finalAmount = type === 'purchase' ? -Math.abs(amount) : Math.abs(amount);

  try {
    const res = await authFetch(`/api/wallets/${accountId}/transaction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type, amount: finalAmount, currency, source, skill, agent_id: agentId
      }),
    });
    if (res.ok) {
      closeTxModal();
      await refreshAll();
      document.getElementById('tx-form').reset();
    } else {
      alert('Failed to record transaction');
    }
  } catch (e) {
    console.error('tx submit error:', e);
  }
}

// ── Offers Modal ────────────────────────────────────────────────────────
async function openOffersModal() {
  document.getElementById('offers-modal').classList.add('open');
  document.getElementById('offers-body').innerHTML = '<div style="text-align:center;padding:2rem;">Loading offers...</div>';
  try {
    const res = await authFetch('/api/offers');
    const data = await res.json();
    const offers = data.offers || [];
    const faucets = data.faucet_crypto_offers || [];
    const ranking = data.priority_ranking || [];

    let html = '';

    // Priority ranking summary
    html += '<div style="margin-bottom:1rem;padding:0.5rem;background:var(--bg-elevated);border-radius:6px;font-size:0.75rem;">';
    html += '<strong>🏆 Top 5 Priority:</strong> ';
    ranking.slice(0,5).forEach((r,i) => {
      html += `<span style="margin:0 4px;color:var(--accent);">#${i+1} ${esc(r.game)}</span>`;
    });
    html += '</div>';

    // Game offers table
    html += '<table style="width:100%;font-size:0.72rem;border-collapse:collapse;">';
    html += '<tr style="border-bottom:1px solid var(--border);color:var(--text-muted);">';
    html += '<th style="text-align:left;padding:4px;">Game</th>';
    html += '<th style="text-align:right;padding:4px;">€</th>';
    html += '<th style="text-align:left;padding:4px;">Tasks</th>';
    html += '<th style="text-align:right;padding:4px;">Hours</th>';
    html += '<th style="text-align:center;padding:4px;">Auto</th>';
    html += '</tr>';

    offers.forEach(o => {
      const tasks = o.tasks.map(t => `${t.task} (€${t.reward_eur})`).join('<br>');
      const totalHours = o.tasks.reduce((sum,t) => sum + (t.time_est_hours||0), 0);
      const autoIcon = o.automatable ? '<span style="color:var(--green);">✅</span>' : '<span style="color:var(--red);">❌</span>';
      const skill = o.automation_skill ? `<br><span style="font-size:0.6rem;color:var(--accent);">${o.automation_skill}</span>` : '';
      html += `<tr style="border-bottom:1px solid var(--border);">
        <td style="padding:4px;"><strong>${esc(o.game)}</strong>${skill}<br><span style="font-size:0.6rem;color:var(--text-muted);">${o.category} · ${o.publisher}</span></td>
        <td style="text-align:right;padding:4px;color:var(--green);font-weight:700;">€${o.total_reward_eur.toFixed(2)}</td>
        <td style="padding:4px;font-size:0.65rem;">${tasks}</td>
        <td style="text-align:right;padding:4px;">~${totalHours}h</td>
        <td style="text-align:center;padding:4px;">${autoIcon}</td>
      </tr>`;
    });
    html += '</table>';

    // Faucet section
    html += '<h4 style="margin-top:1rem;margin-bottom:0.5rem;">🎲 Crypto Faucets</h4>';
    faucets.forEach(f => {
      html += `<div style="padding:0.3rem 0;font-size:0.7rem;border-bottom:1px solid var(--border);">
        <strong>${esc(f.site)}</strong> — ${esc(f.reward)} · ${f.frequency} · max €${f.max_daily_eur}/day
        ${f.automatable ? '<span style="color:var(--green);margin-left:4px;">✅ auto</span>' : ''}
        <br><span style="color:var(--text-muted);">${f.strategy} · ${f.notes}</span>
      </div>`;
    });

    html += `<div style="margin-top:1rem;font-size:0.65rem;color:var(--text-muted);">Scraped from device + skills. ${data.scraped_at || ''}</div>`;
    document.getElementById('offers-body').innerHTML = html;
  } catch(e) {
    document.getElementById('offers-body').innerHTML = '<div style="color:var(--red);">Failed to load offers</div>';
  }
}

function closeOffersModal(e) {
  if (e && e.target !== document.getElementById('offers-modal')) return;
  document.getElementById('offers-modal').classList.remove('open');
}

// ── Crypto Wallet ───────────────────────────────────────────────────────
async function renderCrypto() {
  try {
    const res = await authFetch('/api/crypto');
    if (!res.ok) return;
    const data = await res.json();

    // Rate
    document.getElementById('crypto-rate').textContent =
      `1 LTC = €${(data.ltc_eur_rate || 0).toFixed(2)}`;

    // Electrum status
    const elec = data.electrum;
    const elecLine = document.getElementById('electrum-status');
    if (elecLine && elec) {
      const synced = elec.synced;
      const pct = elec.server_height ? Math.round(elec.blockchain_height / elec.server_height * 100) : 0;
      elecLine.innerHTML = `🔌 Electrum ${elec.version} · ${synced ? '✅ synced' : `⏳ ${pct}%`} · ${elec.confirmed_ltc} LTC`;
      elecLine.style.color = synced ? 'var(--green)' : 'var(--yellow)';
    }

    // Wallets
    const walletsEl = document.getElementById('crypto-wallets');
    const wallets = data.wallets || [];
    if (!wallets.length) {
      walletsEl.innerHTML = '<div style="padding:0.5rem;color:var(--text-muted);font-size:0.7rem;text-align:center;">No wallets tracked</div>';
      return;
    }

    walletsEl.innerHTML = wallets.map(w => `
      <div class="crypto-wallet-row">
        <div class="crypto-info">
          <div class="crypto-label">${esc(w.label || w.name)}</div>
          <div class="crypto-addr" title="${esc(w.address)}">${esc(w.address.slice(0,12))}...</div>
        </div>
        <div class="crypto-balance">
          <div style="font-weight:700;font-size:0.78rem;">${w.balance_ltc?.toFixed(6) || '0'} LTC</div>
          <div style="font-size:0.65rem;color:var(--green);">€${(w.balance_eur || 0).toFixed(2)}</div>
        </div>
        <button class="btn-close crypto-remove" onclick="removeCryptoWallet('${esc(w.name)}')" title="Remove">✕</button>
      </div>
    `).join('');

    document.getElementById('crypto-total').innerHTML =
      `Total: ${(data.total_ltc || 0).toFixed(6)} LTC (€${(data.total_eur || 0).toFixed(2)})`;
  } catch(e) {}
}

async function openCryptoAdd() {
  const addr = prompt('Enter LTC wallet address to track:');
  if (!addr) return;
  const name = prompt('Wallet name (e.g. "Sicodice Payouts"):', 'My LTC Wallet');
  if (!name) return;

  try {
    const res = await authFetch('/api/crypto/add', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name, address: addr, coin: 'LTC', label: name}),
    });
    if (res.ok) {
      await renderCrypto();
    } else {
      const d = await res.json();
      alert('Error: ' + (d.error || 'failed'));
    }
  } catch(e) {}
}

async function removeCryptoWallet(name) {
  if (!confirm(`Remove wallet "${name}"?`)) return;
  try {
    await authFetch('/api/crypto/remove', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name}),
    });
    await renderCrypto();
  } catch(e) {}
}

// ── Helpers ─────────────────────────────────────────────────────────────
function esc(s) {
  if (!s) return '';
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

function fmtEur(n) {
  return '€' + (n || 0).toFixed(2);
}

function fmtTime(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return d.toLocaleString('de-DE', {
      month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    });
  } catch { return iso; }
}


// ══════════════════════════════════════════════════════════════════════════
//  VMOS Screen Viewer (toggleable)
// ══════════════════════════════════════════════════════════════════════════
let vmosState = {
  visible: false,
  refreshInterval: null,
  refreshSeconds: 5,
  lastError: null,
};

function toggleVMOSPanel() {
  vmosState.visible = !vmosState.visible;
  const panel = document.getElementById('vmos-panel');
  const toggleBtn = document.getElementById('vmos-toggle-btn');

  if (vmosState.visible) {
    panel.style.display = 'block';
    toggleBtn.classList.add('active');
    startVMOSStream();
  } else {
    panel.style.display = 'none';
    toggleBtn.classList.remove('active');
    stopVMOSStream();
  }
}

function startVMOSStream() {
  // Check VMOS status first
  checkVMOSStatus().then(() => {
    refreshVMOSScreen();
    startVMOSRefreshTimer();
  });
}

function stopVMOSStream() {
  if (vmosState.refreshInterval) {
    clearInterval(vmosState.refreshInterval);
    vmosState.refreshInterval = null;
  }
}

function startVMOSRefreshTimer() {
  stopVMOSStream();
  if (vmosState.refreshSeconds > 0) {
    vmosState.refreshInterval = setInterval(refreshVMOSScreen, vmosState.refreshSeconds * 1000);
  }
}

function changeVMOSRefresh() {
  const sel = document.getElementById('vmos-refresh-select');
  vmosState.refreshSeconds = parseInt(sel.value);
  if (vmosState.visible) {
    startVMOSRefreshTimer();
    if (vmosState.refreshSeconds > 0) {
      refreshVMOSScreen();
    }
  }
}

async function checkVMOSStatus() {
  const badge = document.getElementById('vmos-status-badge');
  const deviceLabel = document.getElementById('vmos-device-label');
  const errorEl = document.getElementById('vmos-error');

  try {
    const res = await authFetch('/api/vmos/status');
    const data = await res.json();

    if (data.ok && data.configured) {
      badge.textContent = '● connected';
      badge.className = 'vmos-status connected';
      deviceLabel.textContent = data.device_id ? `Device: ${data.device_id}` : '';
      errorEl.style.display = 'none';
    } else {
      badge.textContent = '● error';
      badge.className = 'vmos-status error';
      deviceLabel.textContent = '';
      if (data.error) {
        errorEl.textContent = data.error;
        errorEl.style.display = 'block';
      }
    }
    return data;
  } catch (e) {
    badge.textContent = '● error';
    badge.className = 'vmos-status error';
    deviceLabel.textContent = '';
    errorEl.textContent = 'Failed to reach VMOS API';
    errorEl.style.display = 'block';
  }
}

function refreshVMOSScreen() {
  const img = document.getElementById('vmos-screen-img');
  const loading = document.getElementById('vmos-loading');
  const errorEl = document.getElementById('vmos-error');
  const badge = document.getElementById('vmos-status-badge');

  // Append cache-buster to avoid browser caching the error state
  const ts = Date.now();
  img.src = `/api/vmos/screen?t=${ts}`;

  // Show loading state
  if (!img.complete || img.naturalWidth === 0) {
    loading.style.display = 'flex';
  }
  errorEl.style.display = 'none';
  badge.textContent = '● refreshing';
  badge.className = 'vmos-status';
}

function onVMOSImageLoad() {
  const img = document.getElementById('vmos-screen-img');
  const loading = document.getElementById('vmos-loading');
  const badge = document.getElementById('vmos-status-badge');

  loading.style.display = 'none';
  img.style.display = 'block';
  badge.textContent = '● live';
  badge.className = 'vmos-status connected';
  vmosState.lastError = null;
}

function onVMOSImageError() {
  const img = document.getElementById('vmos-screen-img');
  const loading = document.getElementById('vmos-loading');
  const errorEl = document.getElementById('vmos-error');
  const badge = document.getElementById('vmos-status-badge');

  loading.style.display = 'none';
  img.style.display = 'none';
  badge.textContent = '● offline';
  badge.className = 'vmos-status error';

  if (!vmosState.lastError) {
    errorEl.textContent = 'VMOS device screenshot unavailable. The device may be offline or the API key may need refreshing.';
    errorEl.style.display = 'block';
  }
  vmosState.lastError = Date.now();
}

// ══════════════════════════════════════════════════════════════════════════
//  Gateway View — Hermes Gateway management
// ══════════════════════════════════════════════════════════════════════════

async function gatewayRefresh() {
  const btn = document.getElementById('gw-refresh-btn');
  btn.disabled = true; btn.textContent = '⏳ Loading...';
  const detail = document.getElementById('gateway-detail');

  try {
    const [statusRes, platformsRes] = await Promise.all([
      authFetch('/api/gateway/hermes/status'),
      authFetch('/api/gateway/hermes/platforms'),
    ]);

    const status = await statusRes.json();
    const platforms = await platformsRes.json();

    // Update stat cards — original endpoints return flat structure
    const gwRunning = status.running === true;
    const apiOk = status.api_server && status.api_server.reachable;
    const tgConn = platforms.platforms && platforms.platforms.telegram && platforms.platforms.telegram.connected;

    document.getElementById('gw-status').textContent = gwRunning ? '✅ Running' : '❌ Stopped';
    document.getElementById('gw-status').style.color = gwRunning ? 'var(--green)' : 'var(--red)';
    document.getElementById('gw-api').textContent = apiOk ? '✅ Healthy' : '❌ Down';
    document.getElementById('gw-api').style.color = apiOk ? 'var(--green)' : 'var(--red)';
    document.getElementById('gw-telegram').textContent = tgConn ? '✅ Connected' : '❌ Offline';
    document.getElementById('gw-telegram').style.color = tgConn ? 'var(--green)' : 'var(--red)';
    const sentCount = (status.notifications && status.notifications.sent_total) || '?';
    document.getElementById('gw-sent').textContent = sentCount;
    document.getElementById('gw-sent').style.color = 'var(--accent)';

    // Detail section
    const pids = (status.pids || []).join(', ');
    detail.innerHTML =
      `<strong>Gateway:</strong> ${gwRunning ? 'RUNNING (systemd, PID ' + pids + ')' : 'NOT RUNNING'}<br>` +
      `<strong>API Server:</strong> ${apiOk ? 'HEALTHY on port 8642' : 'UNREACHABLE'}<br>` +
      `<strong>Bridge:</strong> ${status.bridge_active ? 'Active' : 'Inactive'}<br>` +
      `<strong>Notifications:</strong> ${status.notifications ? status.notifications.sent_total : '?'} sent, ${status.notifications ? status.notifications.pending : '?'} pending<br>` +
      `<strong>Service:</strong> ${status.service || 'unknown'}<br>` +
      `<small>Last check: ${new Date().toLocaleTimeString()}</small>`;

    // Platforms table
    const ptBody = document.getElementById('gw-platforms-body');
    const pf = platforms.platforms || {};
    let ptRows = '';
    for (const [name, info] of Object.entries(pf)) {
      const connected = info.connected || info.enabled;
      const color = connected ? 'var(--green)' : 'var(--red)';
      const icon = connected ? '✅' : '❌';
      let details = [];
      if (info.state) details.push(info.state);
      if (info.config_keys && info.config_keys.length) details.push(info.config_keys.join(', '));
      ptRows += `<tr><td><strong>${name}</strong></td><td style="color:${color}">${icon} ${connected ? 'Connected' : 'Disconnected'}</td><td style="font-size:12px">${details.join(' | ') || '-'}</td></tr>`;
    }
    ptBody.innerHTML = ptRows || '<tr><td colspan="3" style="color:var(--text-muted)">No platforms found — check hermes config.yaml</td></tr>';

  } catch (e) {
    detail.innerHTML = `<span style="color:var(--red)">Error: ${e.message}</span>`;
  } finally {
    btn.disabled = false; btn.textContent = '🔄 Refresh';
  }
}

async function gatewayRestart() {
  if (!confirm('Restart the Hermes Gateway? This will briefly interrupt all messaging.')) return;
  const btn = event.target;
  btn.disabled = true; btn.textContent = '⏳ Restarting...';
  try {
    const res = await authFetch('/api/gateway/hermes/restart', { method: 'POST' });
    const data = await res.json();
    alert(data.ok ? 'Gateway restarted successfully!' : 'Restart failed: ' + (data.error || 'unknown'));
    setTimeout(gatewayRefresh, 3000);
  } catch (e) {
    alert('Error: ' + e.message);
  } finally {
    btn.disabled = false; btn.textContent = '♻ Restart Gateway';
  }
}

async function gatewayToggleNotify() {
  const btn = document.getElementById('gw-toggle-btn');
  btn.disabled = true;
  try {
    const res = await authFetch('/api/gateway/hermes/notifications/toggle', { method: 'POST' });
    const data = await res.json();
    btn.textContent = data.gateway_notify_enabled ? '🔔 Notify: ON' : '🔕 Notify: OFF';
    alert('Notifications ' + (data.gateway_notify_enabled ? 'ENABLED' : 'DISABLED'));
  } catch (e) {
    alert('Error: ' + e.message);
  } finally {
    btn.disabled = false;
  }
}

async function gatewayTestNotify() {
  const msg = prompt('Test notification message:', '🧪 Gateway test from Freecash Dashboard');
  if (!msg) return;
  try {
    const res = await authFetch('/api/gateway/hermes/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: msg, event: 'test' }),
    });
    const data = await res.json();
    alert(data.ok ? 'Test notification queued! (delivers within 1 min)' : 'Failed: ' + (data.error || ''));
  } catch (e) {
    alert('Error: ' + e.message);
  }
}

async function gatewayLoadNotifs() {
  const body = document.getElementById('gw-notifs-body');
  body.innerHTML = '<tr><td colspan="3">Loading...</td></tr>';
  try {
    const res = await authFetch('/api/gateway/hermes/notifications?limit=30');
    const data = await res.json();
    const notifs = data.notifications || [];
    if (notifs.length === 0) {
      body.innerHTML = '<tr><td colspan="3" style="color:var(--text-muted)">No notifications yet</td></tr>';
      return;
    }
    let rows = '';
    for (const n of notifs) {
      const ts = (n.timestamp || '').replace('T', ' ').substring(0, 19);
      const msg = (n.message || '').replace(/"/g, '&quot;');
      rows += `<tr><td style="font-size:11px">${ts}</td><td><span class="type-badge">${n.source || 'manual'}</span></td><td style="font-size:12px;max-width:400px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${msg}">${n.message || '(no message)'}</td></tr>`;
    }
    body.innerHTML = rows;
  } catch (e) {
    body.innerHTML = `<tr><td colspan="3" style="color:var(--red)">Error: ${e.message}</td></tr>`;
  }
}

// Auto-refresh gateway view when tab is clicked
(function() {
  // Set up nav button view switching (fix for all nav buttons)
  document.querySelectorAll('.nav-btn[data-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      const viewId = btn.dataset.view;
      // Update active nav button
      document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      // Show/hide views
      document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
      const viewEl = document.getElementById('view-' + viewId);
      if (viewEl) viewEl.classList.add('active');
      // Update page title
      const titles = {
        overview: 'Overview', accounts: 'Accounts', tasks: 'Subagents & Tasks',
        wallet: 'Smart Wallet', gateway: 'Hermes Gateway', 'bus-craze': 'Bus Craze', settings: 'Settings'
      };
      document.getElementById('page-title').textContent = titles[viewId] || viewId;
      // Auto-refresh on open
      if (viewId === 'gateway') setTimeout(gatewayRefresh, 100);
      if (viewId === 'bus-craze') setTimeout(bcRefresh, 100);
    });
  });

  // ── Bus Craze ────────────────────────────────────────────────────────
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
      document.querySelector('#view-bus-craze .progress-label').textContent = 
        `Level ${data.current_level} / ${data.target_level} (${pct}%)`;
      
      if (data.level_history && data.level_history.length) {
        let html = '';
        data.level_history.forEach(l => {
          html += `<tr><td>${l.level}</td><td>${l.links || '--'}</td><td>${l.time || '--'}</td><td>${l.coins_earned || '--'}</td>
            <td><span class="type-badge ${l.difficulty === 'Hard' ? 'reward' : 'reward'}">${l.difficulty || '--'}</span></td>
            <td>${l.notes || '--'}</td></tr>`;
        });
        document.getElementById('bc-history-body').innerHTML = html;
        // Show layout for most recent level on click
        document.querySelectorAll('#bc-history-body tr').forEach((row, i) => {
          row.style.cursor = 'pointer';
          row.addEventListener('click', () => {
            const lvl = data.level_history[i];
            document.getElementById('bc-layout').innerHTML = lvl.layout || 'No layout data for this level.';
            document.getElementById('bc-layout').style.color = 'var(--text)';
          });
        });
      }
    } catch(e) {
      console.error('Bus Craze refresh error:', e);
    }
  }
})();

// ══════════════════════════════════════════════════════════════════════════
//  Devices View — ADB Device Management
// ══════════════════════════════════════════════════════════════════════════

async function devicesRefresh() {
  try {
    const res = await authFetch('/api/system');
    const data = await res.json();
    const devices = data.adb_devices || [];
    const adbDevices = data.adb_devices || [];

    document.getElementById('devices-total').textContent = adbDevices.length;
    document.getElementById('devices-online').textContent = adbDevices.filter(d => d.status === 'device').length;
    document.getElementById('devices-offline').textContent = adbDevices.filter(d => d.status === 'offline').length;
    document.getElementById('devices-unauthorized').textContent = adbDevices.filter(d => d.status === 'unauthorized').length;

    const tbody = document.getElementById('devices-body');
    if (!adbDevices.length) {
      tbody.innerHTML = '<tr><td colspan="5" style="color:var(--text-muted);text-align:center;">No ADB devices connected</td></tr>';
      return;
    }

    tbody.innerHTML = adbDevices.map(d => {
      const statusClass = d.status === 'device' ? 'status-active' : d.status === 'unauthorized' ? 'status-warning' : 'status-inactive';
      const statusIcon = d.status === 'device' ? '✅' : d.status === 'unauthorized' ? '⚠️' : '❌';
      return `
        <tr>
          <td><code>${d.serial}</code></td>
          <td>${d.model || 'Unknown'}</td>
          <td><span class="status-badge ${statusClass}">${statusIcon} ${d.status}</span></td>
          <td>${d.transport_id || '-'}</td>
          <td>
            <button class="btn btn-sm" onclick="deviceScreenshot('${d.serial}')">📸</button>
            <button class="btn btn-sm" onclick="deviceTap('${d.serial}')">👆</button>
            ${d.status === 'unauthorized' ? `<button class="btn btn-sm btn-yellow" onclick="deviceAuthorize('${d.serial}')">✅ Auth</button>` : ''}
          </td>
        </tr>
      `;
    }).join('');
  } catch(e) {
    console.error('devicesRefresh error:', e);
    document.getElementById('devices-body').innerHTML = '<tr><td colspan="5" style="color:var(--red);">Error loading devices</td></tr>';
  }
}

async function deviceAuthorize(serial) {
  if (!confirm(`Authorize device ${serial}? This requires the device screen to show the USB debugging dialog.`)) return;
  try {
    const res = await authFetch(`/api/devices/${serial}/authorize`, { method: 'POST' });
    const data = await res.json();
    if (data.ok) {
      alert('Authorization request sent. Check device screen and tap "Allow".');
      setTimeout(devicesRefresh, 3000);
    } else {
      alert('Failed: ' + (data.error || 'unknown'));
    }
  } catch(e) {
    alert('Error: ' + e.message);
  }
}

async function deviceScreenshot(serial) {
  try {
    const res = await authFetch(`/api/devices/${serial}/screenshot`);
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error || 'screenshot failed');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank');
  } catch(e) {
    alert('Screenshot failed: ' + e.message);
  }
}

async function deviceTap(serial) {
  const x = prompt('X coordinate:');
  const y = prompt('Y coordinate:');
  if (!x || !y) return;
  try {
    const res = await authFetch(`/api/devices/${serial}/tap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: parseInt(x), y: parseInt(y) })
    });
    if (res.ok) alert('Tap sent');
    else {
      const err = await res.json();
      alert('Failed: ' + (err.error || 'unknown'));
    }
  } catch(e) {
    alert('Error: ' + e.message);
  }
}

async function deviceAuthorizeAll() {
  if (!confirm('Send authorization requests to ALL unauthorized devices?')) return;
  try {
    const res = await authFetch('/api/devices/authorize-all', { method: 'POST' });
    const data = await res.json();
    alert(`Authorization sent to ${data.count} devices. Check device screens and tap "Allow".`);
    setTimeout(devicesRefresh, 5000);
  } catch(e) {
    alert('Error: ' + e.message);
  }
}

async function deviceScreenshotAll() {
  try {
    const res = await authFetch('/api/devices/screenshot-all', { method: 'POST' });
    const data = await res.json();
    alert(`Screenshots captured for ${data.count} devices`);
  } catch(e) {
    alert('Error: ' + e.message);
  }
}

async function deviceDeployKlondike() {
  if (!confirm('Deploy Klondike Solitaire agent to device 99e01ba6?')) return;
  try {
    const res = await authFetch('/api/agents/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: 'klondike_001',
        skill: 'klondike',
        device: '99e01ba6',
        account_id: 'acc_main'
      })
    });
    const data = await res.json();
    alert(data.ok ? 'Klondike agent deployed!' : 'Failed: ' + (data.error || 'unknown'));
  } catch(e) {
    alert('Error: ' + e.message);
  }
}

async function deviceDeployFreecash() {
  if (!confirm('Push Freecash app + auth to device?')) return;
  try {
    const res = await authFetch('/api/freecash/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: '99e01ba6' })
    });
    const data = await res.json();
    alert(data.ok ? 'Freecash pushed to device!' : 'Failed: ' + (data.error || 'unknown'));
  } catch(e) {
    alert('Error: ' + e.message);
  }
}
