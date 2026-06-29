'use strict';

/**
 * MoeGo Data Adapter & Credential Proxy (LOCAL provider path)
 * -----------------------------------------------------------
 * Pulls leads from MoeGo per company IN THE MAIN PROCESS (the Base64 key never
 * leaves main), normalizes them, and falls back to deterministic mock data when
 * no key is set — so the cockpit is fully usable without live credentials.
 *
 * Only used by the LocalConfigProvider. In GroomTrack mode the backend owns the
 * MoeGo key and proxies leads itself, so this file is bypassed entirely.
 */

const MOEGO_BASE = 'https://openapi.moego.pet';

/**
 * Call MoeGo leads:list for one company. `moego` is the RAW company.moego block
 * (includes apiKeyBase64). Returns an array of normalized leads.
 */
async function listLeads(moego, pageSize = 100) {
  const url = `${MOEGO_BASE}/v1/leads:list`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Authorization': 'Basic ' + moego.apiKeyBase64
    },
    body: JSON.stringify({
      companyId: moego.companyId,
      pagination: { pageSize }
    })
  });

  if (!res.ok) {
    const snippet = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`MoeGo leads:list ${res.status} ${res.statusText} — ${snippet}`);
  }

  const json = await res.json();
  const rawLeads = json.leads || json.data || [];
  return rawLeads.map(normalize);
}

/** Map a raw MoeGo lead -> { id, name, phone, pets[], source, createdTime }. */
function normalize(l) {
  const first = l.firstName || l.first_name || '';
  const last = l.lastName || l.last_name || '';
  const name = (l.name || `${first} ${last}`).trim() || 'Unknown';
  const pets = Array.isArray(l.pets)
    ? l.pets.map((p) => (typeof p === 'string' ? p : p.name || p.petName || 'Pet'))
    : [];
  const createdTime = toMillis(l.createdTime || l.created_time || l.createdAt || l.created_at);
  return {
    id: String(l.id || l.leadId || l.lead_id || cryptoId(name, createdTime)),
    name,
    phone: l.phone || l.phoneNumber || l.phone_number || '',
    pets,
    source: l.source || l.channel || 'moego',
    createdTime
  };
}

function toMillis(v) {
  if (!v) return Date.now();
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v; // seconds vs ms
  const t = Date.parse(v);
  return Number.isNaN(t) ? Date.now() : t;
}

function cryptoId(name, ts) {
  let h = 0;
  const s = `${name}:${ts}`;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return 'lead' + Math.abs(h);
}

/**
 * Deterministic-per-company mock generator. Produces 4–7 leads with age buckets
 * that surface a mix of NEW + SEV tiers, so the ticker is meaningful offline.
 * `nowMs` is injected so callers control "now" (and tests stay deterministic).
 */
function mockLeads(companyId, nowMs) {
  const now = nowMs || Date.now();
  const seed = hashStr(companyId || 'co');
  const count = 4 + (seed % 4); // 4..7
  const MIN = 60 * 1000;
  // Age buckets (minutes ago) chosen to land across NEW / SEV-1 / SEV-2 / SEV-3.
  const ageMinsPool = [5, 18, 90, 300, 800, 1500, 3000, 45];
  const sources = ['Website', 'Google', 'Facebook', 'Referral', 'MoeGo', 'Walk-in'];
  const names = ['Riley P.', 'Casey W.', 'Morgan T.', 'Jamie L.', 'Avery K.', 'Quinn D.', 'Skyler M.'];
  const petNames = ['Buddy', 'Bella', 'Max', 'Luna', 'Charlie', 'Daisy', 'Rocky'];

  const leads = [];
  for (let i = 0; i < count; i++) {
    const k = (seed + i * 7) % ageMinsPool.length;
    const ageMins = ageMinsPool[k];
    const nm = names[(seed + i) % names.length];
    leads.push({
      id: `mock-${companyId}-${i}`,
      name: nm,
      phone: `555-01${String((seed + i) % 100).padStart(2, '0')}`,
      pets: [petNames[(seed + i) % petNames.length]],
      source: sources[(seed + i * 3) % sources.length],
      createdTime: now - ageMins * MIN
    });
  }
  return leads;
}

function hashStr(s) {
  let h = 0;
  for (let i = 0; i < String(s).length; i++) h = (h * 31 + String(s).charCodeAt(i)) | 0;
  return Math.abs(h);
}

module.exports = { listLeads, normalize, mockLeads };
