'use strict';

/**
 * Provider factory — selects the identity + data provider by config.authMode.
 * Both providers expose the same interface, so the renderer and the whole
 * pane/audio/ticker layer are identical regardless of which one is active:
 *
 *   login(email, password)        -> raw user { id, name, email, role, companies[] }
 *   logout()
 *   companiesForUser(user)        -> [ company ]  (local: incl. moego keys)
 *   listLeads(user, companyId)    -> { leads[], mode: 'live'|'mock'|'error', error? }
 */

const LocalConfigProvider = require('./local');
const GroomTrackProvider = require('./groomtrack');

function makeProvider(config, deps = {}) {
  if (config.authMode === 'groomtrack') {
    // Scaffolded; not wired live by default. See lib/providers/groomtrack.js.
    return new GroomTrackProvider(config, deps.apiSession);
  }
  return new LocalConfigProvider(config);
}

module.exports = { makeProvider };
