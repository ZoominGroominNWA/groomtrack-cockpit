'use strict';

/**
 * Provider factory — selects the identity + data provider by config.authMode.
 * Both providers expose the same interface, so the renderer and the whole
 * pane/audio/ticker/notes layer are identical regardless of which one is active:
 *
 *   login(email, password)             -> raw user { id, name, email, role, companies[] }
 *   logout()
 *   companiesForUser(user)             -> [ company ]  (local: incl. moego keys)
 *   listLeads(user, companyId)         -> { leads[], mode: 'live'|'mock'|'error', error? }
 *   listNotes(user, companyId)         -> { notes[], error?, code? }
 *   saveNote(user, companyId, note)    -> { ok, note }   (no note.id = create; throws on failure)
 *   deleteNote(user, companyId, id)    -> { ok }         (throws on failure)
 *
 * Note shape (both providers): { id, companyId, category, title, body, color,
 * visibility: 'shared'|'private', author, mine, createdAt, updatedAt } — ms
 * timestamps, `mine` computed per caller. Private notes never reach other users.
 */

const LocalConfigProvider = require('./local');
const GroomTrackProvider = require('./groomtrack');

function makeProvider(config, deps = {}) {
  if (config.authMode === 'groomtrack') {
    return new GroomTrackProvider(config, deps.apiSession);
  }
  return new LocalConfigProvider(config, { userDataPath: deps.userDataPath });
}

module.exports = { makeProvider };
