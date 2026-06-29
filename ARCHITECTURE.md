# GroomTrack Cockpit — Architecture & Decisions

_Last updated 2026-06-23. Reconstruction of v0.3.0 + the GroomTrack auth/cred seam._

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
   │ (= faithful as-built v0.3.0) │ (= production path, scaffold) │ │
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
login(email, password)     -> raw user { id, name, email, role, companies[] }
logout()
companiesForUser(user)     -> [ company ]   (local: incl. MoeGo keys)
listLeads(user, companyId) -> { leads[], mode: 'live'|'mock'|'error', error? }
```

The renderer and the entire pane / audio-focus / ticker layer are identical in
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

## TODO before GroomTrack mode goes live

- [ ] Validate `GroomTrackProvider` against a reachable GroomTrack instance with real test credentials.
- [ ] **GroomTrack backend:** add a per-company MoeGo **`app_url`** and return it on the companies endpoint; then `resolveAppUrl()` uses it for pane `src` (today it falls back to config / a shared MoeGo URL).
- [ ] **GroomTrack backend:** enforce user↔company assignment server-side on `api.php?resource=leads` (today any authenticated user can pass any `company` id). Cockpit's main-process gate blocks it client-side, but that's UX, not enforcement.
- [ ] Map GroomTrack idle/absolute session expiry and revocation to a clean re-login prompt in the renderer.

## Other known open items (carried from the original docs)

- **Auth** in local mode is demo-only (config email/password). Production = GroomTrack mode.
- **CSP** is set on the renderer document; do a full webview/web-contents security review before fleet rollout.
- **Code signing** (`win.certificateFile`) to avoid SmartScreen; consider electron-updater + mac notarization.
- MoeGo adapter: pagination beyond page 1; appointment-based conversion detection; caching.
- Roles are coarse (manager/scheduler) and not yet differentiated in cockpit behavior — tie to the web app RBAC matrix.

## Security notes (project-wide, not Cockpit code)

- MoeGo API key + GroomTrack admin token are flagged **unrotated** — rotate (server-side) before production data.
- `Site Files/GSLA Config.txt` holds live Google LSA OAuth secrets in plaintext — move to a vault; never commit.
