'use strict';

/**
 * Config System
 * -------------
 * On first run, config.sample.json (shipped in the app) is copied to
 * <userData>/config.json. The app reads the LOCAL copy thereafter, so real
 * MoeGo keys never live in the source tree. Blank moego.apiKeyBase64 => that
 * company runs in mock mode.
 */

const fs = require('fs');
const path = require('path');

let cached = null;

function loadConfig(app) {
  if (cached) return cached;

  const userDataDir = app.getPath('userData');
  const localPath = path.join(userDataDir, 'config.json');
  const samplePath = path.join(__dirname, '..', 'config.sample.json');

  try {
    if (!fs.existsSync(localPath)) {
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.copyFileSync(samplePath, localPath);
      console.log('[config] seeded local config from sample at', localPath);
    }
    const raw = fs.readFileSync(localPath, 'utf8');
    cached = normalizeConfig(JSON.parse(raw));
    cached.__path = localPath;
  } catch (err) {
    console.error('[config] failed to load local config, falling back to sample:', err.message);
    const raw = fs.readFileSync(samplePath, 'utf8');
    cached = normalizeConfig(JSON.parse(raw));
    cached.__path = samplePath;
  }
  return cached;
}

function normalizeConfig(cfg) {
  cfg.authMode = cfg.authMode === 'groomtrack' ? 'groomtrack' : 'local';
  cfg.backend = cfg.backend || {};
  cfg.backend.baseUrl = (cfg.backend.baseUrl || '').replace(/\/+$/, '');
  cfg.poll = cfg.poll || {};
  cfg.poll.leadsIntervalMs = Number(cfg.poll.leadsIntervalMs) || 25000;
  cfg.users = Array.isArray(cfg.users) ? cfg.users : [];
  cfg.companies = Array.isArray(cfg.companies) ? cfg.companies : [];
  return cfg;
}

/** Strip secrets before a company object can cross to the renderer. */
function publicCompany(company) {
  if (!company) return null;
  const moego = company.moego || {};
  return {
    id: company.id,
    name: company.name,
    appUrl: company.appUrl || '',
    sla: company.sla || { sev1Mins: 240, sev2Mins: 1440, sev3Mins: 2880 },
    // Non-secret MoeGo identifiers are fine to expose; the key is NOT.
    moego: {
      companyId: moego.companyId || '',
      businessId: moego.businessId || ''
    }
    // NOTE: apiKeyBase64 intentionally omitted — never crosses the bridge.
  };
}

/** Does this (sanitized or raw) user have access to companyId? */
function assignedTo(user, companyId) {
  if (!user || !Array.isArray(user.companies)) return false;
  return user.companies.includes(companyId);
}

/** Strip the password before a user object can cross to the renderer. */
function publicUser(user) {
  if (!user) return null;
  const { password, ...safe } = user;
  return safe;
}

module.exports = { loadConfig, publicCompany, publicUser, assignedTo };
