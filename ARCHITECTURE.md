# GroomTrack Cockpit — Architecture & Decisions

_Last updated 2026-06-29. v0.4.0 — GroomTrack auth wired live + set as default,
backend authz gap closed, existing-install config migration._

## The trust boundary

The **main process** is the only place that holds identity and credentials. The
renderer talks to it through a narrow preload bridge (`window.cockpit`) and never
sees a password, a MoeGo key, or a GroomTrack session cookie.

```
Renderer (UI)
  │  window.cockpit  (preload: auth, companies.forUser, data.leads, meta.info)
  ▼
Main process  ── IdentityProvider + DataProvider (one interface) ──┐
                                                                    │
   ┌────────────────────────────────────────────────────────────┐ │
   │ LocalConfigProvider          │ GroomTrackProvider            │ │
   │ (= faithful as-built v0.3.0) │ (= production path, LIVE —    │ │
   │                              │    default authMode)          │ │
   │ • demo users in config.json  │ • POST auth.php?action=login  │ │
   │ • lib/moego.js: live key call │   → LFSES cookie, held in main│ │
   │   or deterministic mock       │ • GET auth.php?action=me      │ │
   │ • MoeGo key in main only      │   → user + companies          │ │
   │                               │ • GET api.php?resource=leads  │ │
   │                               │   → server-proxied leads,     │ │
   │                               │     NO key on this machine    │ │
   └────────────────────────────────────────────────────────────┘ │
                       selected by config.authMode ◄────────────────┘
```

## Why a provider seam (the one deliberate change from as-built)

The original cockpit was self-contained: its own demo auth **and** its own
per-company MoeGo keys. The requirement is for Cockpit to take **authentication
and credentials from GroomTrack**. Those are different credential-custody
models, so rather than hard-code either one, both live behind a single
interface:

```
login(email, password)          -> raw user { id, name, email, role, companies[] }
logout()
companiesForUser(user)          -> [ company ]   (local: incl. MoeGo keys)
listLeads(user, companyId)      -> { leads[], mode: 'live'|'mock'|'error', error? }
listNotes(user, companyId)      -> { notes[], error?, code? }
saveNote(user, companyId, note) -> { ok, note }      (no note.id = create)
deleteNote(user, companyId, id) -> { ok }
```

The renderer and the entire pane / audio-focus / ticker / notes layer are identical in
both modes. Switching is a one-line config flag. This is exactly the "swap
adapters behind the same interface; nothing is throwaway" path the original
docs anticipated.

## GroomTrack backend facts the seam targets (verified from PHP source)

- **Auth** = PHP session cookie `LFSES` (not JWT). `POST /src/auth.php?action=login`
  {email,password} → Set-Cookie + `{ok, user}`. `GET /src/auth.php?action=me`
  → `{authenticated, user{id, role, …}, companies:[id…]}`.
- **Roles** = Owner / Manager / Scheduler. **Assignment** = `user_companies` join
  table; the user's company ids come back on `?action=me`.
- **MoeGo is already proxied server-side**: `GET /src/api.php?resource=leads&company=<id>`
  decrypts the company's MoeGo key (AES-256-GCM via `app_key`) on the server and
  returns flattened lead rows — the key never reaches a client.
- **No CORS headers** on the backend → a renderer `fetch()` would be blocked.
  Irrelevant here: the GroomTrack provider runs in the **main process** (Node /
  Electron `net`), which isn't subject to CORS, and holds the cookie in a
  dedicated `persist:groomtrack-api` session.
- **Company notes** = `src/cockpit_notes.php` + the `cockpit_notes` table
  (`sql/cockpit_notes.sql`). GET returns the company's `shared` notes plus the
  caller's own `private` ones (another user's private notes never leave the
  server); POST `{action:'save'|'delete'}` mutates. Company scope =
  `lf_scope_companies` (same authority as the api.php data resources); only a
  note's author may flip its visibility. In `local` mode the same rules run
  against `<userData>/cockpit_notes.json` instead.

## GroomTrack mode status

**Wired live and set as the default `authMode` (v0.4.0).** `GroomTrackProvider`
implements all four interface methods against the verified backend shapes
(`src/auth.php`, `src/api.php`): login → `LFSES` cookie held in the
`persist:groomtrack-api` session, `?action=me` for identity + assigned companies,
`?resource=companies` + `?resource=pane_config` for the company list / pane URLs /
auto-login, and `?resource=leads&company=<id>` for server-proxied leads. A 401
(expired/revoked session) is tagged `code:'auth'` by `_req()`. **Validation =
manual `npm start`** against a reachable instance with a real GroomTrack login
(no headless harness for the Electron shell); login confirmed working 2026-06-29.

### Gaps closed in v0.4.0

- [x] **Backend authz (`api.php?resource=leads`):** now rejects with **403** when a
  caller scopes to a `company` they aren't assigned to (`company ∉
  lf_user_company_ids($me['id'])`), with Owner + admin-token/CLI bypass. The web
  dashboard passes no `company`, so it's unaffected; the Cockpit's main-process
  `assignedTo` gate is now backed by real server enforcement, not just UX.
- [x] **Backend `api.php?resource=companies`:** returns `pane_url AS app_url`
  (defensive fallback to the minimal projection if the column predates
  `cockpit_pane.sql`), so `resolveAppUrl()` can read it directly. `pane_config`
  still overlays the per-user pane URL/auto-login.
- [x] **Renderer re-login:** `pollLeads()` detects `code:'auth'` from any company
  and calls `handleSessionExpired()` — tears down the session and shows a clean
  "session expired — please sign in again" prompt instead of stale counts.
- [x] **Existing-install migration:** `lib/config.js` carries a `configVersion`
  (now 2). A code-only auto-update leaves an install's `config.json` untouched, so
  v1 configs (seeded with the old `local` default) are one-time-migrated to
  `groomtrack` on launch and the version stamped, so the release actually takes
  effect for already-installed agents (and a later manual `local` choice sticks).

## Other known open items (carried from the original docs)

- **Auth** in local mode is demo-only (config email/password). Production = GroomTrack mode.
- **CSP** is set on the renderer document; do a full webview/web-contents security review before fleet rollout.
- **Code signing** (`win.certificateFile`) to avoid SmartScreen; consider electron-updater + mac notarization.
- MoeGo adapter: pagination beyond page 1; appointment-based conversion detection; caching.
- Roles are coarse (manager/scheduler) and not yet differentiated in cockpit behavior — tie to the web app RBAC matrix.

## Security notes (project-wide, not Cockpit code)

- MoeGo API key + GroomTrack admin token are flagged **unrotated** — rotate (server-side) before production data.
- `Site Files/GSLA Config.txt` holds live Google LSA OAuth secrets in plaintext — move to a vault; never commit.
