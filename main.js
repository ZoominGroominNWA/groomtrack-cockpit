'use strict';

/**
 * Electron Shell & Main Process — the app bootstrap and the trust boundary.
 * -------------------------------------------------------------------------
 * Creates the window, hosts the webview panes, grants media ONCE per session
 * (including each persist:<companyId> partition), and owns config/auth/data IPC.
 * Identity lives here; the renderer only ever holds sanitized data.
 */

const { app, BrowserWindow, ipcMain, session, webContents } = require('electron');
const path = require('path');

const { loadConfig, publicCompany, publicUser, assignedTo } = require('./lib/config');
const { makeProvider } = require('./lib/providers');

// Auto-update feed token: the app sends it as a header; the GroomTrack feed
// (public/updates/.htaccess) and config.php (desktop_app.update_token) must match.
// Embedded in the shipped app, so it's a gate against casual access, not a secret.
const UPDATE_TOKEN = 'f278317453b3265829a5dd7dde8c6a588f2488e6b9d78e84';

let mainWindow = null;
let config = null;
let provider = null;
let currentUser = null; // RAW user (incl. password for local) — never sent as-is
// Per-company pane logins { email, password, selectors }. Lives ONLY in main and
// is injected straight into the pane's webContents — never sent to the renderer.
const paneLogins = new Map();
const autoFillAt = new Map(); // companyId -> last fill ts (debounce repeated dom-ready)

// ---------------------------------------------------------------------------
// Media grant: allow mic/camera once per session so the app prompts once, not
// six times. Covers the default session + each persist:<companyId> webview
// partition created on web-contents-created.
// ---------------------------------------------------------------------------
function grantMedia(sess) {
  if (!sess || sess.__cockpitMediaGranted) return;
  sess.__cockpitMediaGranted = true;
  sess.setPermissionRequestHandler((_wc, permission, callback) => {
    // Only 'media' (mic) is auto-allowed; everything else is denied.
    callback(permission === 'media');
  });
  // Some Chromium paths consult the check handler synchronously.
  sess.setPermissionCheckHandler((_wc, permission) => permission === 'media');
  if (typeof sess.setDevicePermissionHandler === 'function') {
    sess.setDevicePermissionHandler(() => true);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1680,
    height: 1040,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#11131a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false // keep background panes/audio alive
    }
  });

  mainWindow.loadFile('index.html');
  mainWindow.on('closed', () => { mainWindow = null; });

  // Keep the renderer's full-screen button in sync when the OS toggles it.
  const sendFS = (on) => { if (mainWindow) mainWindow.webContents.send('window:fullscreen-changed', on); };
  mainWindow.on('enter-full-screen', () => sendFS(true));
  mainWindow.on('leave-full-screen', () => sendFS(false));
}

// ---------------------------------------------------------------------------
// Auto-update: poll the GroomTrack feed (generic provider) and install on quit.
// Only runs in a packaged build — `npm start` has no feed. Sends the shared
// token header so the feed's .htaccess admits the request.
// ---------------------------------------------------------------------------
function setupAutoUpdate() {
  if (!app.isPackaged) return;
  let autoUpdater;
  try { ({ autoUpdater } = require('electron-updater')); } catch (_) { return; }
  const fs = require('fs');
  const logPath = path.join(app.getPath('userData'), 'updater.log');
  const log = (m) => { try { fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${m}\n`); } catch (_) {} };
  try {
    autoUpdater.requestHeaders = { 'X-Updater-Token': UPDATE_TOKEN };
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('checking-for-update', () => log('checking for update'));
    autoUpdater.on('update-available', (i) => log('update available: ' + (i && i.version)));
    autoUpdater.on('update-not-available', () => log('up to date'));
    autoUpdater.on('download-progress', (p) => log('downloading ' + Math.round(p.percent) + '%'));
    autoUpdater.on('update-downloaded', (i) => {
      log('downloaded ' + (i && i.version) + ' — installs on quit');
      try { if (mainWindow) mainWindow.webContents.send('update:ready', i && i.version); } catch (_) {}
    });
    // Renderer's "restart to apply" chip. Registered here (not registerIpc) so it
    // only exists when the updater does; in dev the chip never shows anyway.
    ipcMain.handle('update:restart', () => {
      log('restart-to-apply clicked');
      try { autoUpdater.quitAndInstall(); } catch (e) { log('quitAndInstall failed: ' + (e && e.message)); }
    });
    autoUpdater.on('error', (e) => log('error: ' + (e && (e.stack || e.message || e))));
    autoUpdater.checkForUpdatesAndNotify();
    // Re-check every 6h for long-running sessions.
    setInterval(() => { try { autoUpdater.checkForUpdates(); } catch (_) {} }, 6 * 60 * 60 * 1000);
  } catch (e) { log('setup error: ' + (e && e.message)); }
}

// Grant media on each webview's session (covers persist:<companyId> partitions)
// and allow window-open inside panes.
app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() === 'webview') {
    grantMedia(contents.session);
    contents.setWindowOpenHandler(() => ({ action: 'allow' }));
  }
});

app.whenReady().then(() => {
  config = loadConfig(app);

  // Dedicated session for GroomTrack API calls so the LFSES cookie persists
  // and lives ONLY in main (never in a renderer-reachable place).
  const apiSession = session.fromPartition('persist:groomtrack-api');
  provider = makeProvider(config, { apiSession, userDataPath: app.getPath('userData') });

  grantMedia(session.defaultSession);
  registerIpc();
  createWindow();
  setupAutoUpdate();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ---------------------------------------------------------------------------
// Pane auto-login: fill + submit a login form inside a pane's webContents.
// Default selectors target MoeGo's email/password form; a company can override
// them via login.selectors ({ email, password, submit } — comma-separated
// candidate selectors). If no login form is present (already authenticated via
// the persisted partition), the script no-ops so live sessions aren't disturbed.
// ---------------------------------------------------------------------------
// MoeGo's form is <input type=text id=email>, <input type=password id=password>,
// <button type=submit>Login</button>. The #email/#password ids come first; the
// generic fallbacks keep this working for other sites a company might point at.
const DEFAULT_LOGIN_SELECTORS = {
  email: '#email, input[type="email"], input[name="email"], input[autocomplete="username"], input[autocomplete="email"]',
  password: '#password, input[type="password"], input[autocomplete="current-password"]',
  submit: 'button[type="submit"], button[data-testid*="login"], button[data-testid*="signin"]'
};

function autoFillPane(wc, login) {
  if (!wc || wc.isDestroyed()) return;
  const sel = Object.assign({}, DEFAULT_LOGIN_SELECTORS, login.selectors || {});
  // Poll for up to ~6s: the login form is a JS-rendered SPA and may mount after
  // dom-ready. Resolve as soon as we fill+submit, or 'no-form' if it never shows
  // (already authenticated → leave the live session untouched).
  const script = `(() => new Promise((resolve) => {
    const pick = (s) => { for (const part of String(s).split(',')) { const el = document.querySelector(part.trim()); if (el) return el; } return null; };
    const setVal = (el, val) => {
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')
             || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      d.set.call(el, val);
      el.dispatchEvent(new Event('input',  { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const deadline = Date.now() + 6000;
    const tick = () => {
      try {
        const email = pick(${JSON.stringify(sel.email)});
        const pass  = pick(${JSON.stringify(sel.password)});
        if (email && pass) {
          setVal(email, ${JSON.stringify(login.email || '')});
          setVal(pass,  ${JSON.stringify(login.password || '')});
          const btn = pick(${JSON.stringify(sel.submit)});
          if (btn) { btn.click(); return resolve('submitted'); }
          if (pass.form && typeof pass.form.requestSubmit === 'function') { pass.form.requestSubmit(); return resolve('submitted-form'); }
          return resolve('filled-no-submit');
        }
      } catch (e) { return resolve('error: ' + (e && e.message)); }
      if (Date.now() > deadline) return resolve('no-form');
      setTimeout(tick, 300);
    };
    tick();
  }))()`;
  wc.executeJavaScript(script, true).catch(() => {});
}

// ---------------------------------------------------------------------------
// IPC — the only surface the renderer can touch (via the preload bridge).
// ---------------------------------------------------------------------------
function registerIpc() {
  ipcMain.handle('auth:login', async (_e, { email, password }) => {
    try {
      const user = await provider.login(email, password);
      currentUser = user;
      return { ok: true, user: publicUser(user) };
    } catch (err) {
      currentUser = null;
      return { ok: false, error: err.message || 'Login failed' };
    }
  });

  ipcMain.handle('auth:logout', async () => {
    try { await provider.logout(); } catch (_) { /* ignore */ }
    currentUser = null;
    paneLogins.clear();
    autoFillAt.clear();
    return { ok: true };
  });

  ipcMain.handle('auth:current', async () => {
    return { user: publicUser(currentUser) };
  });

  ipcMain.handle('companies:forUser', async () => {
    if (!currentUser) return [];
    const raw = await provider.companiesForUser(currentUser);
    // Stash pane logins main-side, then strip everything secret before crossing.
    paneLogins.clear();
    autoFillAt.clear();
    for (const c of raw) {
      if (c.login && (c.login.email || c.login.password)) paneLogins.set(c.id, c.login);
    }
    return raw.map(publicCompany); // strip MoeGo keys + login before crossing
  });

  ipcMain.handle('data:leads', async (_e, { companyId }) => {
    if (!currentUser) return { companyId, leads: [], mode: 'error', error: 'Not signed in' };
    // The real security boundary: reject any company the user isn't assigned to,
    // even if the renderer asks for it.
    if (!assignedTo(currentUser, companyId)) {
      return { companyId, leads: [], mode: 'error', error: 'Access denied' };
    }
    const result = await provider.listLeads(currentUser, companyId);
    return { companyId, ...result };
  });

  // Per-company agent notes ("post-its"). Same security boundary as data:leads:
  // main rejects any company the signed-in user isn't assigned to, and the
  // provider/backend enforces the shared-vs-private visibility rules.
  ipcMain.handle('notes:list', async (_e, { companyId }) => {
    if (!currentUser) return { companyId, notes: [], error: 'Not signed in' };
    if (!assignedTo(currentUser, companyId)) return { companyId, notes: [], error: 'Access denied' };
    const result = await provider.listNotes(currentUser, companyId);
    return { companyId, ...result };
  });

  ipcMain.handle('notes:save', async (_e, { companyId, note }) => {
    if (!currentUser) return { ok: false, error: 'Not signed in' };
    if (!assignedTo(currentUser, companyId)) return { ok: false, error: 'Access denied' };
    try { return await provider.saveNote(currentUser, companyId, note || {}); }
    catch (err) { return { ok: false, error: err.message, code: err.code || null }; }
  });

  ipcMain.handle('notes:delete', async (_e, { companyId, id }) => {
    if (!currentUser) return { ok: false, error: 'Not signed in' };
    if (!assignedTo(currentUser, companyId)) return { ok: false, error: 'Access denied' };
    try { return await provider.deleteNote(currentUser, companyId, id); }
    catch (err) { return { ok: false, error: err.message, code: err.code || null }; }
  });

  ipcMain.handle('meta:info', async () => ({
    version: '0.4.2',
    authMode: config.authMode,
    pollIntervalMs: config.poll.leadsIntervalMs
  }));

  // Native OS full-screen for the whole window (reclaims the title bar for the
  // panes). Returns the resulting state so the renderer can sync its button.
  ipcMain.handle('window:toggleFullScreen', async () => {
    if (!mainWindow) return false;
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return next;
  });
  ipcMain.handle('window:setFullScreen', async (_e, on) => {
    if (!mainWindow) return false;
    mainWindow.setFullScreen(!!on);
    return mainWindow.isFullScreen();
  });
  ipcMain.handle('window:isFullScreen', async () => !!(mainWindow && mainWindow.isFullScreen()));

  // A pane finished (re)loading. If we hold a login for it and the page is showing
  // a login form, auto-fill + submit. Credentials are looked up here in main and
  // injected straight into the pane's webContents — they never touch the renderer.
  ipcMain.handle('pane:ready', (_e, payload) => {
    const companyId = payload && payload.companyId;
    const wcId = payload && payload.webContentsId;
    const login = companyId ? paneLogins.get(companyId) : null;
    if (!login || (!login.email && !login.password)) return { ok: false, reason: 'no-login' };
    const wc = wcId != null ? webContents.fromId(wcId) : null;
    if (!wc || wc.isDestroyed()) return { ok: false, reason: 'no-webcontents' };
    // Debounce: one navigation can fire dom-ready several times, and each fill
    // polls for up to 6s — keep the window above that to avoid overlapping polls.
    const now = Date.now();
    if (now - (autoFillAt.get(companyId) || 0) < 7000) return { ok: true, reason: 'debounce' };
    autoFillAt.set(companyId, now);
    autoFillPane(wc, login);
    return { ok: true };
  });
}
