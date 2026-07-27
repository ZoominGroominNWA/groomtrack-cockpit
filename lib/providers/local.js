'use strict';

/**
 * LocalConfigProvider — the faithful as-built v0.3.0 behavior.
 * ----------------------------------------------------------
 * Identity comes from config.users (demo auth: email + password). MoeGo lead
 * data comes from lib/moego.js: a live leads:list call when the company has a
 * Base64 key, otherwise deterministic mock data. Keys never leave the main
 * process; this provider runs entirely in main.
 */

const fs = require('fs');
const path = require('path');
const moego = require('../moego');

class LocalConfigProvider {
  constructor(config, opts = {}) {
    this.config = config;
    this.mode = 'local';
    // Per-company notes live in a local JSON file (offline-usable, like the rest
    // of local mode). Falls back next to config.json if no userData path given.
    this.notesPath = opts.userDataPath
      ? path.join(opts.userDataPath, 'cockpit_notes.json')
      : (config.__path ? path.join(path.dirname(config.__path), 'cockpit_notes.json') : null);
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

  // -------------------------------------------------------------------------
  // Per-company agent notes ("post-its") — same visibility semantics as the
  // GroomTrack backend: 'shared' notes belong to the company, 'private' notes
  // are returned only to their author. All users of this machine share the
  // store file; the per-user filtering happens here on read.
  // -------------------------------------------------------------------------
  _loadNotes() {
    try {
      if (this.notesPath && fs.existsSync(this.notesPath)) {
        const data = JSON.parse(fs.readFileSync(this.notesPath, 'utf8'));
        if (data && Array.isArray(data.notes)) return data;
      }
    } catch (err) {
      console.error('[local] failed to read notes store:', err.message);
    }
    return { seq: 0, notes: [] };
  }

  _saveNotes(store) {
    if (!this.notesPath) throw new Error('Notes storage unavailable (no userData path)');
    fs.writeFileSync(this.notesPath, JSON.stringify(store, null, 2));
  }

  _noteOut(n, userId) {
    return { ...n, mine: n.authorUserId === userId, authorUserId: undefined };
  }

  async listNotes(user, companyId) {
    const store = this._loadNotes();
    const uid = String(user.id);
    const notes = store.notes
      .filter((n) => n.companyId === companyId && (n.visibility === 'shared' || n.authorUserId === uid))
      .sort((a, b) => a.category.localeCompare(b.category) || (b.updatedAt - a.updatedAt))
      .map((n) => this._noteOut(n, uid));
    return { notes };
  }

  async saveNote(user, companyId, note) {
    const store = this._loadNotes();
    const uid = String(user.id);
    const clean = {
      category: String(note.category || '').trim().slice(0, 80) || 'Uncategorized',
      title: String(note.title || '').trim().slice(0, 200),
      body: String(note.body || '').slice(0, 20000),
      color: ['yellow', 'pink', 'blue', 'green'].includes(note.color) ? note.color : 'yellow',
      visibility: ['shared', 'private'].includes(note.visibility) ? note.visibility : null
    };
    let row;
    if (note.id) {
      row = store.notes.find((n) => n.id === note.id && n.companyId === companyId);
      const isMine = row && row.authorUserId === uid;
      if (!row || (row.visibility === 'private' && !isMine)) throw new Error('Note not found');
      if (clean.visibility && clean.visibility !== row.visibility && !isMine) {
        throw new Error("Only the note's author can change who sees it.");
      }
      Object.assign(row, {
        category: clean.category, title: clean.title, body: clean.body,
        color: clean.color, visibility: clean.visibility || row.visibility, updatedAt: Date.now()
      });
    } else {
      row = {
        id: ++store.seq, companyId,
        authorUserId: uid, author: user.name || user.email || uid,
        visibility: clean.visibility || 'shared',
        category: clean.category, title: clean.title, body: clean.body, color: clean.color,
        createdAt: Date.now(), updatedAt: Date.now()
      };
      store.notes.push(row);
    }
    this._saveNotes(store);
    return { ok: true, note: this._noteOut(row, uid) };
  }

  async deleteNote(user, companyId, noteId) {
    const store = this._loadNotes();
    const uid = String(user.id);
    const i = store.notes.findIndex((n) => n.id === noteId && n.companyId === companyId);
    const row = i >= 0 ? store.notes[i] : null;
    if (!row || (row.visibility === 'private' && row.authorUserId !== uid)) {
      throw new Error('Note not found');
    }
    store.notes.splice(i, 1);
    this._saveNotes(store);
    return { ok: true };
  }
}

module.exports = LocalConfigProvider;
