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

// Session ended server-side (expiry/revocation) while the app was open. Tear the
// session down locally and surface a clean re-login prompt. Mirrors the manual
// logout teardown, plus a hint in the login error slot.
function handleSessionExpired() {
  stopPolling();
  closeAllNotes();
  state.user = null; state.companies = []; state.panes.clear();
  state.liveId = null; state.muteAllOn = false; state.manualMute.clear();
  $('grid').innerHTML = '';
  showLogin();
  const errEl = $('login-error');
  if (errEl) {
    errEl.textContent = 'Your GroomTrack session expired — please sign in again.';
    errEl.hidden = false;
  }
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
  closeAllNotes();
  await C.auth.logout();
  state.user = null; state.companies = []; state.panes.clear();
  state.liveId = null; state.muteAllOn = false; state.manualMute.clear();
  $('grid').innerHTML = '';
  $('login-email').value = ''; $('login-password').value = '';
  showLogin();
});

// Update-ready chip: a new version downloaded in the background (packaged builds
// only). Two-step click so an agent can't accidentally bounce the app mid-call:
// first click arms "Restart now?", second click (within 5s) quits + installs.
C.updates.onReady((version) => {
  const chip = $('update-chip');
  chip.dataset.label = `⬆ ${version ? 'v' + version + ' ' : 'Update '}ready — restart to apply`;
  chip.textContent = chip.dataset.label;
  chip.hidden = false;
});
$('update-chip').addEventListener('click', () => {
  const chip = $('update-chip');
  if (chip.dataset.armed) {
    chip.textContent = 'Restarting…';
    C.updates.restart();
    return;
  }
  chip.dataset.armed = '1';
  chip.textContent = '⟳ Restart now? (click again)';
  setTimeout(() => { delete chip.dataset.armed; chip.textContent = chip.dataset.label; }, 5000);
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
  refreshAllNotes();
  maybeShowNotesIntro();
}

// One-time "what's new" walkthrough for the notes feature. Keyed in localStorage
// so each machine/profile sees it exactly once; bump the key if a later version
// ships another intro worth showing.
const NOTES_INTRO_KEY = 'cockpit.intro.notes-v0.4';
function maybeShowNotesIntro() {
  if (localStorage.getItem(NOTES_INTRO_KEY)) return;
  $('notes-intro').hidden = false;
}
$('notes-intro-ok').addEventListener('click', () => {
  localStorage.setItem(NOTES_INTRO_KEY, String(Date.now()));
  $('notes-intro').hidden = true;
  // Hand off: pulse the real 📝 buttons a few times so the eye lands on them.
  document.querySelectorAll('.pane-act.notes').forEach((btn) => {
    btn.classList.remove('intro-attn');
    void btn.offsetWidth; // restart the animation if it ever re-runs
    btn.classList.add('intro-attn');
    setTimeout(() => btn.classList.remove('intro-attn'), 3200);
  });
});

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

  const notesBtn = document.createElement('button');
  notesBtn.className = 'pane-act notes';
  notesBtn.textContent = '📝';
  notesBtn.title = 'Company notes';
  const notesBadge = document.createElement('span');
  notesBadge.className = 'nbadge';
  notesBtn.appendChild(notesBadge);
  notesBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleNotesPop(company.id, notesBtn); });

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

  head.append(stateDot, label, countEl, takeBtn, notesBtn, muteBtn, maxBtn, reloadBtn);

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

  return { company, el, webview: wv, stateDot, countEl, takeBtn, notesBadge };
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

  // GroomTrack session expired/revoked mid-session (backend 401, tagged by the
  // provider): stop polling and send the agent back to a clean sign-in screen
  // rather than leaving stale counts ticking.
  if (results.some(({ r }) => r && r.code === 'auth')) { handleSessionExpired(); return; }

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
    ticker.innerHTML = '<span class="ticker-empty">✓ All clear.</span>';
    return;
  }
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
  items.forEach((it) => ticker.appendChild(build(it)));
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

// =========================================================================
// Company notes ("post-its")
// -------------------------------------------------------------------------
// Per-company notes with categories + titles, listed in a popover off each
// pane's 📝 button; clicking a title opens a draggable post-it window. Shared
// notes are the company's team playbook; private ones only the author ever
// receives (enforced provider/server-side — the renderer just displays `mine`).
// All user content is rendered via textContent, never innerHTML.
// =========================================================================
const notesCache = new Map();   // companyId -> notes[]
const openPostits = new Map();  // noteId -> element
let notesPopCo = null;          // company the popover is showing (null = closed)
let postitZ = 1000, postitCascade = 0;

const CAT_PALETTE = ['#6c5ce7', '#4aa3ff', '#2ecc71', '#e67e22', '#e84393', '#f1c40f'];
function catColor(cat) {
  let h = 0;
  for (let i = 0; i < cat.length; i++) h = (h * 31 + cat.charCodeAt(i)) >>> 0;
  return CAT_PALETTE[h % CAT_PALETTE.length];
}

async function refreshNotes(companyId) {
  const r = await C.notes.list(companyId);
  if (r.code === 'auth') { handleSessionExpired(); return; }
  notesCache.set(companyId, r.notes || []);
  const pane = state.panes.get(companyId);
  if (pane && pane.notesBadge) {
    pane.notesBadge.textContent = (r.notes && r.notes.length) ? String(r.notes.length) : '';
  }
  if (notesPopCo === companyId) renderNotesPop();
}

function refreshAllNotes() {
  state.companies.forEach((co) => { refreshNotes(co.id); });
}

// ---- List popover -------------------------------------------------------
function toggleNotesPop(companyId, anchor) {
  if (notesPopCo === companyId) { closeNotesPop(); return; }
  notesPopCo = companyId;
  renderNotesPop();
  const pop = $('notes-pop');
  pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  pop.style.top = Math.min(r.bottom + 8, window.innerHeight - 430) + 'px';
  pop.style.left = Math.min(Math.max(8, r.right - 290), window.innerWidth - 298) + 'px';
  refreshNotes(companyId); // background re-fetch; re-renders when it lands
}
function closeNotesPop() { notesPopCo = null; $('notes-pop').hidden = true; }

$('np-close').addEventListener('click', closeNotesPop);
document.addEventListener('pointerdown', (e) => {
  if (notesPopCo !== null && !$('notes-pop').contains(e.target) && !e.target.closest('.pane-act.notes')) {
    closeNotesPop();
  }
});

function renderNotesPop() {
  const co = state.companies.find((c) => c.id === notesPopCo);
  if (!co) return;
  $('np-title').textContent = '📝 ' + co.name;
  const body = $('np-body');
  body.innerHTML = '';
  const notes = notesCache.get(co.id) || [];
  if (!notes.length) {
    const empty = document.createElement('div');
    empty.className = 'np-empty';
    empty.textContent = 'No notes yet for this company.';
    body.appendChild(empty);
    return;
  }
  const cats = [...new Set(notes.map((n) => n.category))];
  cats.forEach((cat) => {
    const h = document.createElement('div');
    h.className = 'np-cat';
    h.textContent = cat;
    body.appendChild(h);
    notes.filter((n) => n.category === cat).forEach((note) => {
      const b = document.createElement('button');
      b.className = 'np-item';
      const sq = document.createElement('span');
      sq.className = 'sq';
      sq.style.background = catColor(cat);
      const t = document.createElement('span');
      t.className = 't';
      t.textContent = note.title || '(untitled)';
      b.append(sq, t);
      if (note.visibility === 'private') {
        const lock = document.createElement('span');
        lock.className = 'lock';
        lock.textContent = '🔒';
        lock.title = 'Private — only you see this';
        b.appendChild(lock);
      }
      const when = document.createElement('span');
      when.className = 'when';
      when.textContent = humanAge(Date.now() - (note.updatedAt || Date.now()));
      b.appendChild(when);
      b.addEventListener('click', () => spawnPostit(note));
      body.appendChild(b);
    });
  });
}

$('np-new').addEventListener('click', async () => {
  const companyId = notesPopCo;
  if (!companyId) return;
  const btn = $('np-new');
  btn.disabled = true; btn.textContent = 'Creating…';
  const res = await C.notes.save(companyId, {
    category: 'Uncategorized', title: '', body: '', color: 'yellow', visibility: 'shared'
  });
  btn.disabled = false; btn.textContent = '＋ New note…';
  if (res.code === 'auth') { handleSessionExpired(); return; }
  if (!res.ok) {
    // Most likely cause: the GroomTrack server doesn't have the notes update
    // (cockpit_notes.php / its table) yet. Say so instead of failing silently.
    let err = $('np-body').querySelector('.np-error');
    if (!err) {
      err = document.createElement('div');
      err.className = 'np-empty np-error';
      $('np-body').appendChild(err);
    }
    err.textContent = '⚠ Couldn’t create the note: ' + (res.error || 'server unavailable') +
      ' — the GroomTrack server may not have the notes update deployed yet.';
    return;
  }
  closeNotesPop();
  refreshNotes(companyId);
  spawnPostit(res.note, true);
});

// ---- Post-it windows ----------------------------------------------------
function closeAllNotes() {
  openPostits.forEach((el) => el.remove());
  openPostits.clear();
  notesCache.clear();
  closeNotesPop();
  postitCascade = 0;
}

function spawnPostit(note, focusTitle) {
  if (openPostits.has(note.id)) {
    const el = openPostits.get(note.id);
    el.style.zIndex = ++postitZ;
    el.animate(
      [{ transform: 'rotate(0)' }, { transform: 'rotate(-1.6deg)' }, { transform: 'rotate(1.2deg)' }, { transform: 'rotate(0)' }],
      { duration: 260 }
    );
    return;
  }
  const co = state.companies.find((c) => c.id === note.companyId) || { name: note.companyId };
  const el = document.createElement('div');
  el.className = 'postit c-' + (note.color || 'yellow');
  el.style.top = (90 + (postitCascade % 5) * 34) + 'px';
  el.style.left = Math.min(window.innerWidth - 290, 340 + (postitCascade % 5) * 44) + 'px';
  postitCascade++;
  el.style.zIndex = ++postitZ;

  // Bar: grip + title + delete/close
  const bar = document.createElement('div'); bar.className = 'pi-bar';
  const grip = document.createElement('span'); grip.className = 'pi-grip'; grip.textContent = '⠿';
  const titleIn = document.createElement('input');
  titleIn.className = 'pi-title'; titleIn.placeholder = 'Title…'; titleIn.value = note.title || '';
  const delBtn = document.createElement('button'); delBtn.className = 'pi-btn'; delBtn.textContent = '🗑'; delBtn.title = 'Delete note';
  const closeBtn = document.createElement('button'); closeBtn.className = 'pi-btn'; closeBtn.textContent = '✕'; closeBtn.title = 'Close';
  bar.append(grip, titleIn, delBtn, closeBtn);

  // Meta: category chip + visibility + company/author
  const meta = document.createElement('div'); meta.className = 'pi-meta';
  const catBtn = document.createElement('button'); catBtn.className = 'pi-cat';
  catBtn.textContent = note.category;
  catBtn.style.background = catColor(note.category) + '33';
  catBtn.title = 'Click to change category — pick an existing one or type a new one';
  const visBtn = document.createElement('button'); visBtn.className = 'pi-vis';
  const coEl = document.createElement('span'); coEl.className = 'pi-co';
  coEl.textContent = note.mine ? co.name : `${co.name} · by ${note.author || '?'}`;
  meta.append(catBtn, visBtn, coEl);

  // Body + footer
  const bodyTa = document.createElement('textarea');
  bodyTa.className = 'pi-body'; bodyTa.placeholder = 'Type the note…'; bodyTa.value = note.body || '';
  const foot = document.createElement('div'); foot.className = 'pi-foot';
  ['yellow', 'pink', 'blue', 'green'].forEach((c) => {
    const d = document.createElement('button');
    d.className = 'pi-dot c-' + c; d.title = c;
    d.addEventListener('click', () => { note.color = c; el.className = 'postit c-' + c; touched(); });
    foot.appendChild(d);
  });
  const savedEl = document.createElement('span'); savedEl.className = 'pi-saved'; savedEl.textContent = 'saved ✓';
  foot.appendChild(savedEl);

  el.append(bar, meta, bodyTa, foot);
  document.body.appendChild(el);
  openPostits.set(note.id, el);

  // Drag by the bar (title input and buttons excluded)
  bar.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button') || e.target.closest('input')) return;
    const sx = e.clientX - el.offsetLeft, sy = e.clientY - el.offsetTop;
    el.style.zIndex = ++postitZ;
    const move = (ev) => {
      el.style.left = Math.max(0, Math.min(window.innerWidth - 60, ev.clientX - sx)) + 'px';
      el.style.top = Math.max(56, Math.min(window.innerHeight - 40, ev.clientY - sy)) + 'px';
    };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
  });
  el.addEventListener('pointerdown', () => { el.style.zIndex = ++postitZ; });

  // Debounced autosave; save failures stay visible until a later save succeeds.
  let saveTimer = null;
  const touched = () => {
    savedEl.textContent = 'saving…'; savedEl.classList.remove('err');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      const res = await C.notes.save(note.companyId, {
        id: note.id, category: note.category, title: note.title,
        body: note.body, color: note.color, visibility: note.visibility
      });
      if (res.code === 'auth') { handleSessionExpired(); return; }
      if (res.ok) {
        Object.assign(note, res.note);
        savedEl.textContent = 'saved ✓'; savedEl.classList.remove('err');
        refreshNotes(note.companyId);
      } else {
        savedEl.textContent = res.error || 'save failed'; savedEl.classList.add('err');
      }
    }, 700);
  };
  titleIn.addEventListener('input', () => { note.title = titleIn.value; touched(); });
  bodyTa.addEventListener('input', () => { note.body = bodyTa.value; touched(); });
  if (focusTitle) { titleIn.focus(); }

  // Category: click the chip to retype it, with this company's categories suggested
  catBtn.addEventListener('click', () => {
    const input = document.createElement('input');
    input.className = 'pi-cat-edit';
    input.value = note.category;
    input.setAttribute('list', 'note-cat-suggest');
    const dl = $('note-cat-suggest');
    dl.innerHTML = '';
    [...new Set((notesCache.get(note.companyId) || []).map((n) => n.category))].forEach((c) => {
      const opt = document.createElement('option');
      opt.value = c;
      dl.appendChild(opt);
    });
    catBtn.replaceWith(input);
    input.focus(); input.select();
    const commit = () => {
      note.category = input.value.trim() || 'Uncategorized';
      catBtn.textContent = note.category;
      catBtn.style.background = catColor(note.category) + '33';
      input.replaceWith(catBtn);
      touched();
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') input.blur();
      if (ev.key === 'Escape') { input.value = note.category; input.blur(); }
    });
  });

  // Visibility: 👥 shared / 🔒 only-me. Only the author may flip it.
  const paintVis = () => {
    const priv = note.visibility === 'private';
    visBtn.textContent = priv ? '🔒 Only me' : '👥 Shared';
    visBtn.disabled = !note.mine;
    visBtn.title = !note.mine
      ? "Only the note's author can change who sees it"
      : (priv
        ? 'Private — only you can see this note. Click to share it with everyone on this company.'
        : 'Shared — every agent on this company sees it. Click to make it private to you.');
  };
  paintVis();
  visBtn.addEventListener('click', () => {
    if (!note.mine) return;
    note.visibility = note.visibility === 'private' ? 'shared' : 'private';
    paintVis(); touched();
  });

  // Delete: two-step inline confirm (no blocking dialogs)
  let delArmed = null;
  delBtn.addEventListener('click', async () => {
    if (!delArmed) {
      delBtn.textContent = 'Delete?';
      delArmed = setTimeout(() => { delArmed = null; delBtn.textContent = '🗑'; }, 3000);
      return;
    }
    clearTimeout(delArmed); delArmed = null;
    const res = await C.notes.remove(note.companyId, note.id);
    if (res.code === 'auth') { handleSessionExpired(); return; }
    if (res.ok) { removePostit(); refreshNotes(note.companyId); }
    else { delBtn.textContent = '🗑'; savedEl.textContent = res.error || 'delete failed'; savedEl.classList.add('err'); }
  });

  const removePostit = () => { clearTimeout(saveTimer); el.remove(); openPostits.delete(note.id); };
  closeBtn.addEventListener('click', async () => {
    // A brand-new note left completely empty is discarded, not kept as junk.
    if (!String(note.title || '').trim() && !String(note.body || '').trim()) {
      clearTimeout(saveTimer);
      const res = await C.notes.remove(note.companyId, note.id);
      removePostit();
      if (res && res.ok) refreshNotes(note.companyId);
      return;
    }
    // Flush any pending edit so closing never loses the last keystrokes.
    if (saveTimer) {
      clearTimeout(saveTimer);
      C.notes.save(note.companyId, {
        id: note.id, category: note.category, title: note.title,
        body: note.body, color: note.color, visibility: note.visibility
      }).then(() => refreshNotes(note.companyId));
    }
    el.remove(); openPostits.delete(note.id);
  });
}
