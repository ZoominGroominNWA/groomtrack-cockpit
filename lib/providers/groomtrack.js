'use strict';

/**
 * GroomTrackProvider — SCAFFOLDED, NOT YET WIRED LIVE.
 * ---------------------------------------------------
 * Production path: identity, company assignment, and MoeGo lead data all come
 * from the GroomTrack backend. The MoeGo key NEVER lives on this machine — the
 * backend decrypts it server-side and proxies leads. This provider only holds a
 * GroomTrack session cookie (LFSES), and only inside the main process.
 *
 * Verified backend shapes (from the GroomTrack PHP source) the seam targets:
 *   - POST {base}/src/auth.php?action=login   body {email,password}
 *                                             -> Set-Cookie: LFSES=...; {ok, user}
 *   - GET  {base}/src/auth.php?action=me      -> {authenticated, user{id,role,...}, companies:[id...]}
 *   - GET  {base}/src/api.php?resource=companies          -> active companies
 *   - GET  {base}/src/api.php?resource=leads&company=<id> -> {rows:[...], count}
 *
 * The cookie is managed by the Electron `session` passed in (a dedicated
 * persist:groomtrack-api partition), so net requests send/store LFSES
 * automatically. CORS is irrelevant here — these calls run from the main
 * process (Node), not the renderer.
 *
 * TODO before going live (tracked in ARCHITECTURE.md):
 *   [ ] Validate against a reachable GroomTrack instance with real test creds.
 *   [ ] GroomTrack: add per-company MoeGo `app_url` and return it on the
 *       companies endpoint, then use it for pane.appUrl (see resolveAppUrl()).
 *   [ ] GroomTrack: enforce user<->company assignment server-side on
 *       api.php?resource=leads (currently any authed user can pass any company).
 *   [ ] Map GroomTrack idle/absolute session expiry -> a clean re-login prompt.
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
    const fallback = this.config.companies.find((c) => c.id === (company.id || company.company_id));
    return (fallback && fallback.appUrl) || 'https://go.moego.pet/';
  }

  async listLeads(user, companyId) {
    try {
      const res = await this._req('GET', `/src/api.php?resource=leads&company=${encodeURIComponent(companyId)}`);
      const rows = (res.json && (res.json.rows || res.json.leads)) || [];
      return { leads: rows.map(normalizeBackendLead), mode: 'live' };
    } catch (err) {
      return { leads: [], mode: 'error', error: err.message };
    }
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
            // Prefer the backend's own message (e.g. auth.php's "Invalid email or
            // password.") over a generic status line, so the login UI is friendly.
            const msg = (json && (json.error || json.message)) || `${method} ${pathQ} -> ${response.statusCode}`;
            const err = new Error(msg);
            err.status = response.statusCode;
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
