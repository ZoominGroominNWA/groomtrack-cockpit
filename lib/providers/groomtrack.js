'use strict';

/**
 * GroomTrackProvider — LIVE PROVIDER (default authMode='groomtrack').
 * ------------------------------------------------------------------
 * Production path: identity, company assignment, and MoeGo lead data all come
 * from the GroomTrack backend. The MoeGo key NEVER lives on this machine — the
 * backend decrypts it server-side and proxies leads. This provider only holds a
 * GroomTrack session cookie (LFSES), and only inside the main process.
 *
 * Verified backend shapes (from the GroomTrack PHP source — src/auth.php +
 * src/api.php) the seam targets:
 *   - POST {base}/src/auth.php?action=login   body {email,password}
 *                                             -> Set-Cookie: LFSES=...; {ok, user}
 *   - GET  {base}/src/auth.php?action=me      -> {authenticated, user{id,role,...}, companies:[id...]}
 *   - GET  {base}/src/api.php?resource=companies          -> {companies:[{id,name,status}]}
 *   - GET  {base}/src/api.php?resource=pane_config        -> {companies:[{id,site_url,login_*}]}
 *   - GET  {base}/src/api.php?resource=leads&company=<id> -> {rows:[...], count}
 *   - GET  {base}/src/cockpit_notes.php?company=<id>      -> {notes:[...]} (shared + own private)
 *   - POST {base}/src/cockpit_notes.php  body {action:'save'|'delete', company, ...}
 *
 * The cookie is managed by the Electron `session` passed in (a dedicated
 * persist:groomtrack-api partition), so net requests send/store LFSES
 * automatically. CORS is irrelevant here — these calls run from the main
 * process (Node), not the renderer. On an expired/revoked session the backend
 * replies 401; _req() tags those errors `code:'auth'` so callers can surface a
 * clean re-login signal instead of a cryptic failure.
 *
 * Open backend-side items (flagged, NOT done — tracked in ARCHITECTURE.md):
 *   [ ] GroomTrack backend: add a per-company MoeGo `app_url` and return it on
 *       api.php?resource=companies, then resolveAppUrl() can prefer it (today the
 *       pane URL comes from pane_config.site_url; companies returns only id/name/status).
 *   [ ] GroomTrack backend: enforce user<->company assignment server-side on
 *       api.php?resource=leads (currently any authed user can pass any `company`;
 *       this provider + main.js gate it client-side, which is UX, not enforcement).
 */

const { net } = require('electron');

class GroomTrackProvider {
  constructor(config, apiSession) {
    this.config = config;
    this.session = apiSession; // Electron session holding the LFSES cookie jar
    this.base = (config.backend && config.backend.baseUrl) || '';
    this.mode = 'groomtrack';
    this._me = null;
  }

  async login(email, password) {
    if (!this.base) throw new Error('backend.baseUrl is not configured');
    const res = await this._req('POST', '/src/auth.php?action=login', { email, password });
    if (!res.json || res.json.ok !== true) {
      throw new Error((res.json && res.json.error) || 'Login failed');
    }
    // Pull identity + assigned companies from ?action=me (companies live there).
    const me = await this._req('GET', '/src/auth.php?action=me');
    if (!me.json || !me.json.authenticated) throw new Error('Session not established');
    this._me = me.json;
    const u = me.json.user || {};
    return {
      id: u.id,
      name: u.full_name || u.display_name || u.email,
      email: u.email,
      role: String(u.role || '').toLowerCase(), // Owner/Manager/Scheduler -> lowercase
      companies: me.json.companies || []
    };
  }

  async logout() {
    try { await this._req('POST', '/src/auth.php?action=logout'); } catch (_) { /* best-effort */ }
    try { if (this.session) await this.session.clearStorageData({ storages: ['cookies'] }); } catch (_) {}
    this._me = null;
  }

  async companiesForUser(user) {
    const ids = (user && user.companies) || [];
    const res = await this._req('GET', '/src/api.php?resource=companies');
    const all = (res.json && (res.json.rows || res.json.companies || res.json)) || [];
    const companies = all
      .filter((c) => ids.includes(c.id || c.company_id))
      .map((c) => ({
        id: c.id || c.company_id,
        name: c.name || c.company_name || c.id,
        appUrl: this.resolveAppUrl(c),
        sla: c.sla || { sev1Mins: 240, sev2Mins: 1440, sev3Mins: 2880 },
        moego: { companyId: c.moego_company_id || '', businessId: '' }
      }));

    // Overlay per-company pane config: the site URL the pane loads and the MoeGo
    // web login the app auto-fills. `login` is attached for the MAIN process only
    // (publicCompany strips it — it never crosses to the renderer).
    try {
      const pc = await this._req('GET', '/src/api.php?resource=pane_config');
      const byId = new Map(((pc.json && pc.json.companies) || []).map((p) => [p.id, p]));
      for (const c of companies) {
        const p = byId.get(c.id);
        if (!p) continue;
        if (p.site_url) c.appUrl = p.site_url;
        if (p.login_email || p.login_password) {
          c.login = {
            email: p.login_email || '',
            password: p.login_password || '',
            selectors: p.login_selectors || null
          };
        }
      }
    } catch (_) { /* pane_config unavailable (pre-deploy) — panes load default URL, manual login */ }
    return companies;
  }

  /** Per-company MoeGo web app URL. Server field preferred; fall back for now. */
  resolveAppUrl(company) {
    if (company && company.app_url) return company.app_url;
    const cid = company && (company.id || company.company_id);
    const fallback = (this.config.companies || []).find((c) => c.id === cid);
    return (fallback && fallback.appUrl) || 'https://go.moego.pet/';
  }

  async listLeads(user, companyId) {
    try {
      const res = await this._req('GET', `/src/api.php?resource=leads&company=${encodeURIComponent(companyId)}`);
      const rows = (res.json && (res.json.rows || res.json.leads)) || [];
      return { leads: rows.map(normalizeBackendLead), mode: 'live' };
    } catch (err) {
      // Carry the 'auth' tag (set by _req on a 401) so the renderer can tell a
      // genuine session expiry apart from a transient/network error and prompt a
      // clean re-login instead of just showing stale counts.
      return { leads: [], mode: 'error', error: err.message, code: err.code || null };
    }
  }

  // ---- Per-company agent notes ("post-its") — backed by src/cockpit_notes.php.
  // The server owns the visibility rules: it returns shared notes + only the
  // caller's private ones, and stamps `mine` per note.

  async listNotes(user, companyId) {
    try {
      const res = await this._req('GET', `/src/cockpit_notes.php?company=${encodeURIComponent(companyId)}`);
      return { notes: (res.json && res.json.notes) || [] };
    } catch (err) {
      return { notes: [], error: err.message, code: err.code || null };
    }
  }

  /** Create (no note.id) or update. Resolves the server's {ok, note}. */
  async saveNote(user, companyId, note) {
    const res = await this._req('POST', '/src/cockpit_notes.php', {
      action: 'save', company: companyId, note
    });
    return res.json || { ok: false, error: 'Empty response' };
  }

  async deleteNote(user, companyId, noteId) {
    const res = await this._req('POST', '/src/cockpit_notes.php', {
      action: 'delete', company: companyId, id: noteId
    });
    return res.json || { ok: false, error: 'Empty response' };
  }

  /** Minimal net.request wrapper that uses the session cookie jar. */
  _req(method, pathQ, body) {
    return new Promise((resolve, reject) => {
      const request = net.request({
        method,
        url: this.base + pathQ,
        session: this.session,
        useSessionCookies: true
      });
      request.setHeader('Accept', 'application/json');
      if (body) request.setHeader('Content-Type', 'application/json');
      let chunks = '';
      request.on('response', (response) => {
        response.on('data', (d) => { chunks += d.toString(); });
        response.on('end', () => {
          let json = null;
          try { json = JSON.parse(chunks); } catch (_) { /* non-JSON */ }
          if (response.statusCode >= 400) {
            // Prefer the backend's own message (auth.php's "Invalid email or
            // password.", api.php's session_expired note) over a generic status
            // line, so the login UI is friendly. A bare 401 (expired/revoked
            // session) gets a clean re-login message rather than "unauthenticated".
            const friendly = (json && (json.message || json.error));
            const msg = (response.statusCode === 401 && (!friendly || friendly === 'unauthenticated'))
              ? 'Your GroomTrack session expired — please sign in again.'
              : (friendly || `${method} ${pathQ} -> ${response.statusCode}`);
            const err = new Error(msg);
            err.status = response.statusCode;
            if (response.statusCode === 401) err.code = 'auth'; // callers can branch on re-login
            err.json = json;
            return reject(err);
          }
          resolve({ status: response.statusCode, json, text: chunks });
        });
      });
      request.on('error', reject);
      if (body) request.write(JSON.stringify(body));
      request.end();
    });
  }
}

/** GroomTrack lead row -> the cockpit's normalized lead shape. */
function normalizeBackendLead(r) {
  const pets = Array.isArray(r.pets) ? r.pets.map((p) => (p && p.name) || p) : [];
  // api.php (resource=leads) emits the created timestamp as `createdAt`; keep the
  // older keys as fallbacks. Missing it would make every lead read as brand-new
  // and silently break the SLA ticker.
  const created = r.createdAt || r.createdTime || r.created_at || r.created || Date.now();
  const ms = typeof created === 'number' ? created : Date.parse(created) || Date.now();
  return {
    id: String(r.id),
    name: r.n || r.name || `${r.firstName || ''} ${r.lastName || ''}`.trim() || 'Unknown',
    phone: r.phone || '',
    pets,
    source: r.sourceLabel || r.source || 'moego',
    createdTime: ms
  };
}

module.exports = GroomTrackProvider;
