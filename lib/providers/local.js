'use strict';

/**
 * LocalConfigProvider — the faithful as-built v0.3.0 behavior.
 * ----------------------------------------------------------
 * Identity comes from config.users (demo auth: email + password). MoeGo lead
 * data comes from lib/moego.js: a live leads:list call when the company has a
 * Base64 key, otherwise deterministic mock data. Keys never leave the main
 * process; this provider runs entirely in main.
 */

const moego = require('../moego');

class LocalConfigProvider {
  constructor(config) {
    this.config = config;
    this.mode = 'local';
  }

  /** Returns the raw user (incl. password) or throws. Caller sanitizes. */
  async login(email, password) {
    const e = String(email || '').trim().toLowerCase();
    const user = this.config.users.find((u) => String(u.email || '').toLowerCase() === e);
    if (!user || String(user.password) !== String(password)) {
      throw new Error('Invalid email or password');
    }
    return { ...user };
  }

  async logout() {
    /* stateless — nothing to clear server-side */
  }

  /** Raw company objects (incl. moego keys) for the user's assignments. */
  async companiesForUser(user) {
    const ids = (user && user.companies) || [];
    return this.config.companies.filter((c) => ids.includes(c.id)).map((c) => {
      const out = { ...c };
      // Optional per-company pane auto-login (config.json `webLogin`). Attached for
      // the MAIN process only; publicCompany strips it before it can cross.
      if (c.webLogin && (c.webLogin.email || c.webLogin.password)) {
        out.login = {
          email: c.webLogin.email || '',
          password: c.webLogin.password || '',
          selectors: c.webLogin.selectors || null
        };
      }
      return out;
    });
  }

  /**
   * { leads, mode: 'live'|'mock'|'error', error? } for one company.
   * On a live-call error, falls back to mock so the ticker keeps working.
   */
  async listLeads(user, companyId) {
    const company = this.config.companies.find((c) => c.id === companyId);
    if (!company) return { leads: [], mode: 'error', error: 'Unknown company' };

    const key = company.moego && company.moego.apiKeyBase64;
    if (!key) {
      return { leads: moego.mockLeads(companyId), mode: 'mock' };
    }

    try {
      const leads = await moego.listLeads(company.moego);
      return { leads, mode: 'live' };
    } catch (err) {
      console.error(`[local] live MoeGo failed for ${companyId}, falling back to mock:`, err.message);
      return { leads: moego.mockLeads(companyId), mode: 'error', error: err.message };
    }
  }
}

module.exports = LocalConfigProvider;
