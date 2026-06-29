'use strict';

/* GroomTrack Cockpit — renderer. Login -> load assigned companies -> build
 * isolated webview panes + live ticker -> poll leads. Owns the audio-focus
 * state machine. Never sees secrets: talks only to window.cockpit. */

const C = window.cockpit;

// ---- App state ----
const state = {
  user: null,
  companies: [],          // sanitized companies
  panes: new Map(),       // companyId -> { company, el, webview, stateDot, countEl, takeBtn }
  liveId: null,           // soloed company (Take call) or null
  muteAllOn: false,
  manualMute: new Set(),  // companies manually muted while in "listen to all"
  cols: Number(localStorage.getItem('cockpit.cols')) || 3,
  pollTimer: null,
  pollIntervalMs: 25000,
  modeByCompany: new Map()
};

// ---- Elements ----
const $ = (id) => document.getElementById(id);
const loginEl = $('login');
const appEl = $('app');

// =========================================================================
// Boot
// =========================================================================
window.addEventListener('DOMContentLoaded', boot);

async function boot() {
  const info = await C.meta.info();
  state.pollIntervalMs = info.pollIntervalMs || 25000;
  $('login-hint').textContent =
    info.authMode === 'local'
      ? 'Demo accounts (password "demo"): alex@example.com · sam@example.com · jordan@example.com'
      : 'Sign in with your GroomTrack credentials.';

  const { user } = await C.auth.current();
  if (user) { state.user = user; await enterApp(); }
  else showLogin();
}

function showLogin() {
  loginEl.hidden = false;
  appEl.hidden = true;
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('login-btn');
  const errEl = $('login-error');
  errEl.hidden = true;
  btn.disabled = true; btn.textContent = 'Signing in…';
  const res = await C.auth.login($('login-email').value, $('login-password').value);
  btn.disabled = false; btn.textContent = 'Sign in';
  if (!res.ok) { errEl.textContent = res.error || 'Login failed'; errEl.hidden = false; return; }
  state.user = res.user;
  await enterApp();
});

$('btn-logout').addEventListener('click', async () => {
  stopPolling();
  await C.auth.logout();
  state.user = null; state.companies = []; state.panes.clear();
  state.liveId = null; state.muteAllOn = false; state.manualMute.clear();
  $('grid').innerHTML = '';
  $('login-email').value = ''; $('login-password').value = '';
  showLogin();
});

// Keyboard: F11 toggles OS full screen; Esc restores a maximized pane, or
// failing that, leaves OS full screen.
window.addEventListener('keydown', (e) => {
  if (e.key === 'F11') { e.preventDefault(); toggleFullScreen(); return; }
  if (e.key === 'Escape') {
    const grid = $('grid');
    if (grid.classList.contains('focus-mode')) {
      grid.classList.remove('focus-mode');
      state.panes.forEach((p) => p.el.classList.remove('maximized'));
      return;
    }
    C.win.isFullScreen().then((on) => { if (on) C.win.setFullScreen(false).then(setFullScreenBtn); }).catch(() => {});
  }
});

// =========================================================================
// Enter app
// =========================================================================
async function enterApp() {
  loginEl.hidden = true;
  appEl.hidden = false;

  $('who-name').textContent = state.user.name || state.user.email;
  $('who-role').textContent = state.user.role || '';

  state.companies = await C.companies.forUser();
  renderPanes();
  wireTopControls();
  checkMic();
  startPolling();
}

// =========================================================================
// Panes & session isolation
// =========================================================================
function renderPanes() {
  const grid = $('grid');
  grid.innerHTML = '';
  grid.className = `grid cols-${state.cols}`;
  state.panes.clear();

  // Up to 6 companies side-by-side.
  state.companies.slice(0, 6).forEach((company) => {
    const pane = createPaneEl(company);
    grid.appendChild(pane.el);
    state.panes.set(company.id, pane);
  });

  applyAudio();
}

function createPaneEl(company) {
  const el = document.createElement('section');
  el.className = 'pane';
  el.dataset.company = company.id;

  // Header
  const head = document.createElement('div');
  head.className = 'pane-head';

  const stateDot = document.createElement('span');
  stateDot.className = 'pane-state loading';

  const label = document.createElement('span');
  label.className = 'pane-label';
  label.textContent = company.name;

  const countEl = document.createElement('span');
  countEl.className = 'pane-count';
  countEl.textContent = '0';

  const takeBtn = document.createElement('button');
  takeBtn.className = 'pane-act take';
  takeBtn.textContent = 'Take call';
  takeBtn.addEventListener('click', () => takeCall(company.id));

  const muteBtn = document.createElement('button');
  muteBtn.className = 'pane-act';
  muteBtn.textContent = '🔇';
  muteBtn.title = 'Mute / unmute this pane';
  muteBtn.addEventListener('click', () => toggleManualMute(company.id));

  const maxBtn = document.createElement('button');
  maxBtn.className = 'pane-act';
  maxBtn.textContent = '⤢';
  maxBtn.title = 'Maximize / restore';
  maxBtn.addEventListener('click', () => setMaximize(company.id));

  const reloadBtn = document.createElement('button');
  reloadBtn.className = 'pane-act';
  reloadBtn.textContent = '⟳';
  reloadBtn.title = 'Reload pane';
  reloadBtn.addEventListener('click', () => { try { wv.reload(); } catch (_) {} });

  head.append(stateDot, label, countEl, takeBtn, muteBtn, maxBtn, reloadBtn);

  // Body + webview (the thing a browser can't do: 6 isolated logins to one origin)
  const body = document.createElement('div');
  body.className = 'pane-body';

  const wv = document.createElement('webview');
  wv.setAttribute('partition', `persist:${company.id}`); // own cookie jar per company
  wv.setAttribute('allowpopups', 'true');
  if (company.appUrl) wv.setAttribute('src', company.appUrl);

  wv.addEventListener('did-start-loading', () => { stateDot.className = 'pane-state loading'; });
  wv.addEventListener('did-stop-loading', () => { stateDot.className = 'pane-state ready'; });
  wv.addEventListener('dom-ready', () => {
    try { wv.setAudioMuted(effectiveMuted(company.id)); } catch (_) {}
    // Let main attempt auto-login on this pane (no-ops if already signed in or no
    // credentials configured). Pass the webview's webContents id for the lookup.
    try { C.panes.ready(company.id, wv.getWebContentsId()); } catch (_) {}
  });

  body.appendChild(wv);
  el.append(head, body);

  return { company, el, webview: wv, stateDot, countEl, takeBtn };
}

function setMaximize(companyId) {
  const grid = $('grid');
  const pane = state.panes.get(companyId);
  if (!pane) return;
  const already = pane.el.classList.contains('maximized');
  state.panes.forEach((p) => p.el.classList.remove('maximized'));
  if (already) {
    grid.classList.remove('focus-mode');
  } else {
    pane.el.classList.add('maximized');
    grid.classList.add('focus-mode');
  }
}

function flashPane(companyId) {
  const pane = state.panes.get(companyId);
  if (!pane) return;
  $('grid').classList.remove('focus-mode');
  state.panes.forEach((p) => p.el.classList.remove('maximized'));
  pane.el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  pane.el.classList.remove('flash');
  void pane.el.offsetWidth; // restart animation
  pane.el.classList.add('flash');
  setTimeout(() => pane.el.classList.remove('flash'), 1200);
}

// =========================================================================
// Audio-focus state machine
// =========================================================================
function effectiveMuted(companyId) {
  if (state.muteAllOn) return true;                       // 1. mute-all wins
  if (state.liveId !== null) return companyId !== state.liveId; // 2. solo the live pane
  return state.manualMute.has(companyId);                 // 3. default: listen to all
}

function applyAudio() {
  let liveName = '';
  state.panes.forEach((pane, id) => {
    const muted = effectiveMuted(id);
    try { pane.webview.setAudioMuted(muted); } catch (_) {}
    const isLive = state.liveId === id;
    pane.el.classList.toggle('live', isLive);
    pane.takeBtn.classList.toggle('on', isLive);
    pane.takeBtn.textContent = isLive ? 'On call · Release' : 'Take call';
    if (isLive) liveName = pane.company.name;
  });
  $('live-label').textContent = liveName ? `Live: ${liveName}` : '';
  syncTopButtons();
}

function takeCall(companyId) {
  state.liveId = state.liveId === companyId ? null : companyId;
  applyAudio();
}
function listenToAll() {
  state.liveId = null; state.muteAllOn = false; state.manualMute.clear();
  applyAudio();
}
function toggleMuteAll() { state.muteAllOn = !state.muteAllOn; applyAudio(); }
function toggleManualMute(companyId) {
  if (state.manualMute.has(companyId)) state.manualMute.delete(companyId);
  else state.manualMute.add(companyId);
  applyAudio();
}

// =========================================================================
// Top controls
// =========================================================================
function wireTopControls() {
  $('btn-cols').onclick = () => {
    state.cols = state.cols === 3 ? 2 : 3;
    localStorage.setItem('cockpit.cols', String(state.cols));
    // Preserve focus-mode if a pane is maximized.
    const focus = $('grid').classList.contains('focus-mode');
    $('grid').className = `grid cols-${state.cols}${focus ? ' focus-mode' : ''}`;
    $('btn-cols').textContent = `Cols: ${state.cols}`;
  };
  $('btn-cols').textContent = `Cols: ${state.cols}`;
  $('btn-listen').onclick = listenToAll;
  $('btn-muteall').onclick = toggleMuteAll;

  // Native OS full-screen (reclaims the title bar for maximum vertical space).
  $('btn-fullscreen').onclick = toggleFullScreen;
  C.win.isFullScreen().then(setFullScreenBtn).catch(() => {});
  C.win.onFullScreenChange(setFullScreenBtn);
}

async function toggleFullScreen() {
  try { setFullScreenBtn(await C.win.toggleFullScreen()); } catch (_) {}
}
function setFullScreenBtn(on) {
  const btn = $('btn-fullscreen');
  if (!btn) return;
  btn.classList.toggle('active', !!on);
  btn.textContent = on ? '⛶ Exit full screen' : '⛶ Full screen';
}

function syncTopButtons() {
  $('btn-muteall').classList.toggle('active', state.muteAllOn);
  const listening = !state.muteAllOn && state.liveId === null && state.manualMute.size === 0;
  $('btn-listen').classList.toggle('active', listening);
}

// =========================================================================
// Mic
// =========================================================================
async function checkMic() {
  const chip = $('mic-chip');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    chip.textContent = 'Mic: ready'; chip.className = 'chip mic-ok';
  } catch (_) {
    chip.textContent = 'Mic: blocked'; chip.className = 'chip mic-bad';
  }
}

// =========================================================================
// Live lead / SLA ticker
// =========================================================================
function severityOf(lead, sla, now) {
  const ageMin = (now - lead.createdTime) / 60000;
  if (ageMin <= 30) return 'new';
  if (ageMin > (sla.sev3Mins || 2880)) return 'sev3';
  if (ageMin > (sla.sev2Mins || 1440)) return 'sev2';
  if (ageMin > (sla.sev1Mins || 240)) return 'sev1';
  return null; // in-progress, not yet breached
}

function humanAge(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

const SEV_RANK = { sev3: 3, sev2: 2, sev1: 1, new: 0 };

async function pollLeads() {
  const now = Date.now();
  const items = [];
  const modes = [];

  const results = await Promise.all(
    state.companies.map((co) => C.data.leads(co.id).then((r) => ({ co, r })))
  );

  results.forEach(({ co, r }) => {
    modes.push(r.mode);
    const sla = co.sla || {};
    let actionable = 0, breach = 0;
    (r.leads || []).forEach((lead) => {
      const sev = severityOf(lead, sla, now);
      if (!sev) return;
      actionable++;
      if (sev !== 'new') breach++;
      items.push({
        sev, companyId: co.id, companyName: co.name,
        name: lead.name, ageMs: now - lead.createdTime
      });
    });
    const pane = state.panes.get(co.id);
    if (pane) {
      pane.countEl.textContent = String(actionable);
      pane.countEl.classList.toggle('breach', breach > 0);
    }
  });

  items.sort((a, b) => (SEV_RANK[b.sev] - SEV_RANK[a.sev]) || (b.ageMs - a.ageMs));
  renderTicker(items);
  renderDataMode(modes);
}

function renderTicker(items) {
  const ticker = $('ticker');
  if (!items.length) {
    ticker.style.animation = 'none';
    ticker.innerHTML = '<span class="ticker-empty">✓ All clear.</span>';
    return;
  }
  ticker.style.animation = '';
  const tagText = { new: 'NEW', sev1: 'SEV-1', sev2: 'SEV-2', sev3: 'SEV-3' };
  const build = (it) => {
    const span = document.createElement('span');
    span.className = `tick ${it.sev}`;
    span.title = `${it.companyName} — ${it.name} — ${humanAge(it.ageMs)} old`;
    span.innerHTML =
      `<span class="dot"></span><span class="tag">${tagText[it.sev]}</span>` +
      `<span class="nm"></span><span class="co"></span>`;
    span.querySelector('.nm').textContent = ` ${it.name}`;
    span.querySelector('.co').textContent = `· ${it.companyName} · ${humanAge(it.ageMs)}`;
    span.addEventListener('click', () => flashPane(it.companyId));
    return span;
  };
  ticker.innerHTML = '';
  // Duplicate the run for a seamless marquee loop.
  [...items, ...items].forEach((it) => ticker.appendChild(build(it)));
}

function renderDataMode(modes) {
  const chip = $('data-mode');
  const anyLive = modes.includes('live');
  const anyDemo = modes.some((m) => m === 'mock' || m === 'error');
  if (anyLive && !anyDemo) { chip.textContent = 'Live MoeGo'; chip.className = 'chip mode-live'; }
  else if (anyLive && anyDemo) { chip.textContent = 'Mixed (live + demo)'; chip.className = 'chip mode-mixed'; }
  else { chip.textContent = 'Demo data — add API keys to go live'; chip.className = 'chip mode-demo'; }
}

function startPolling() {
  stopPolling();
  pollLeads();
  state.pollTimer = setInterval(pollLeads, state.pollIntervalMs);
}
function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}
