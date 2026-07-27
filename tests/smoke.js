'use strict';

/* Mock-mode smoke test for the core data path — runs in plain Node (no Electron,
 * no network). Exercises LocalConfigProvider + the secret-stripping helpers
 * against config.sample.json. Run: node tests/smoke.js */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const LocalConfigProvider = require('../lib/providers/local');
const { publicCompany, publicUser, assignedTo } = require('../lib/config');

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (e) { failures++; console.error(`FAIL  ${name}\n      ${e.message}`); }
}

(async () => {
  const config = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'config.sample.json'), 'utf8')
  );
  const provider = new LocalConfigProvider(config);

  console.log('Config + provider');
  await check('sample config has users and companies', () => {
    assert(config.users.length >= 1, 'no users');
    assert(config.companies.length >= 1, 'no companies');
  });

  console.log('Auth (demo)');
  let alex;
  await check('login with correct demo creds succeeds', async () => {
    alex = await provider.login('alex@example.com', 'demo');
    assert.strictEqual(alex.role, 'manager');
    assert(Array.isArray(alex.companies) && alex.companies.length === 6);
  });
  await check('login is case-insensitive on email', async () => {
    const u = await provider.login('ALEX@example.com', 'demo');
    assert.strictEqual(u.id, 'u-alex');
  });
  await check('login with wrong password rejects', async () => {
    let threw = false;
    try { await provider.login('alex@example.com', 'nope'); } catch (_) { threw = true; }
    assert(threw, 'expected rejection');
  });

  console.log('Company assignment + access gate');
  let companies;
  await check('companiesForUser returns the user\'s assigned companies', async () => {
    companies = await provider.companiesForUser(alex);
    assert.strictEqual(companies.length, 6);
  });
  await check('assignedTo enforces membership', () => {
    assert(assignedTo(alex, 'co-downtown') === true);
    assert(assignedTo({ companies: ['co-north'] }, 'co-downtown') === false);
  });
  await check('a scheduler sees only their subset', async () => {
    const jordan = await provider.login('jordan@example.com', 'demo');
    const cos = await provider.companiesForUser(jordan);
    assert.strictEqual(cos.length, 2);
  });

  console.log('Secret stripping (trust boundary)');
  await check('publicCompany never exposes apiKeyBase64', () => {
    const raw = config.companies.find((c) => c.id === 'co-downtown');
    const pub = publicCompany(raw);
    assert(!('apiKeyBase64' in (pub.moego || {})), 'apiKeyBase64 leaked');
    assert.strictEqual(pub.moego.companyId, 'cop53IK');
    assert(pub.appUrl && pub.sla, 'appUrl/sla missing');
  });
  await check('publicUser strips the password', () => {
    const pub = publicUser(alex);
    assert(!('password' in pub), 'password leaked');
    assert.strictEqual(pub.email, 'alex@example.com');
  });

  console.log('Mock lead data path (no keys set)');
  await check('listLeads returns mock leads in mock mode', async () => {
    const res = await provider.listLeads(alex, 'co-downtown');
    assert.strictEqual(res.mode, 'mock');
    assert(res.leads.length >= 4 && res.leads.length <= 7, `lead count ${res.leads.length}`);
    const l = res.leads[0];
    assert(l.id && l.name && typeof l.createdTime === 'number' && Array.isArray(l.pets),
      'lead shape invalid');
  });
  await check('mock generator is deterministic per company', async () => {
    const a = await provider.listLeads(alex, 'co-north');
    const b = await provider.listLeads(alex, 'co-north');
    assert.strictEqual(a.leads.length, b.leads.length);
    assert.strictEqual(a.leads[0].id, b.leads[0].id);
  });

  console.log('Company notes (local store + visibility rules)');
  // Isolated throwaway store so runs never touch a real userData notes file.
  const os = require('os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-smoke-'));
  const notesProvider = new LocalConfigProvider(config, { userDataPath: tmpDir });
  const sam = await notesProvider.login('sam@example.com', 'demo');
  let sharedNote, privateNote;
  await check('create shared + private notes', async () => {
    sharedNote = (await notesProvider.saveNote(alex, 'co-downtown', {
      category: 'Pricing', title: 'Deshed is $25', body: 'Not $20.', color: 'blue'
    })).note;
    privateNote = (await notesProvider.saveNote(alex, 'co-downtown', {
      category: 'Reminders', title: 'My shorthand', visibility: 'private'
    })).note;
    assert(sharedNote.id && sharedNote.visibility === 'shared' && sharedNote.mine);
    assert(privateNote.visibility === 'private');
  });
  await check('author sees both; another user sees only shared', async () => {
    const mine = await notesProvider.listNotes(alex, 'co-downtown');
    assert.strictEqual(mine.notes.length, 2);
    const theirs = await notesProvider.listNotes(sam, 'co-downtown');
    assert.strictEqual(theirs.notes.length, 1);
    assert.strictEqual(theirs.notes[0].id, sharedNote.id);
    assert.strictEqual(theirs.notes[0].mine, false);
  });
  await check('non-author can edit a shared note but not flip visibility', async () => {
    const upd = await notesProvider.saveNote(sam, 'co-downtown', { ...sharedNote, body: 'Updated by Sam' });
    assert.strictEqual(upd.note.body, 'Updated by Sam');
    let threw = false;
    try { await notesProvider.saveNote(sam, 'co-downtown', { ...sharedNote, visibility: 'private' }); }
    catch (_) { threw = true; }
    assert(threw, 'expected visibility change to be rejected');
  });
  await check('another user cannot touch a private note', async () => {
    let threw = false;
    try { await notesProvider.saveNote(sam, 'co-downtown', { ...privateNote, body: 'hacked' }); }
    catch (_) { threw = true; }
    assert(threw, 'expected private update to be rejected');
    threw = false;
    try { await notesProvider.deleteNote(sam, 'co-downtown', privateNote.id); }
    catch (_) { threw = true; }
    assert(threw, 'expected private delete to be rejected');
  });
  await check('delete removes the note', async () => {
    await notesProvider.deleteNote(alex, 'co-downtown', sharedNote.id);
    const left = await notesProvider.listNotes(alex, 'co-downtown');
    assert.strictEqual(left.notes.length, 1);
  });

  console.log('');
  if (failures) { console.error(`SMOKE FAILED — ${failures} check(s) failed`); process.exit(1); }
  console.log('SMOKE PASSED — all checks green');
})().catch((e) => { console.error('SMOKE CRASHED:', e); process.exit(1); });
