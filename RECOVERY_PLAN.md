# GroomTrack Cockpit — Recovery & Spin-Up Plan

_Drafted 2026-06-23. Status: planning only — no code written yet._

## Situation

- **Cockpit** = a separate Electron desktop app (`groomtrack-cockpit` v0.3.0) that pairs with the GroomTrack Pro PHP CRM. It hosts up to 6 MoeGo company logins side-by-side in isolated webview panes, owns centralized call audio focus, and runs a live lead/SLA ticker. It exists because MoeGo has no calling API and a browser can't do 6 isolated logins to one origin.
- Per ClickUp, all 9 components are marked **Built (v0.3.0)**.
- **But the source code is not on this machine.** Verified: the new `Site Files/Cockpit/` folder is empty; no `main.js`/`renderer.js`/`moego.js` on disk; no cockpit in the `www` git history. Only the PHP app (`www/`) is present locally. The code was produced in a prior session in a different (Linux) environment.
- ClickUp component docs are detailed enough to act as a near-complete build spec.

## Decision still open

Before reconstruction, confirm whether the **original v0.3.0 source exists elsewhere** (another machine, a zip, a different OneDrive path, a git remote). Recovering the original is preferable to a rebuild — it preserves exact as-built behavior. If it's genuinely gone, reconstruct from the spec below.

## Target file layout (Cockpit/)

| File | Role |
|---|---|
| `package.json` | Electron + electron-builder config; appId `io.groomtrack.cockpit`; scripts `start`/`pack`/`dist`/`dist:win`/`dist:mac` |
| `main.js` | Main process = trust boundary. BrowserWindow 1680×1040, `webviewTag:true`, `contextIsolation:true`, `nodeIntegration:false`, `backgroundThrottling:false`. IPC: `auth:*`, `companies:forUser`, `data:leads`. Grants media once per session/partition. |
| `preload.js` | Narrow IPC bridge `window.cockpit` (auth, companies.forUser, data.leads). No secrets cross it. **Reconcile version → 0.3.0** (was 0.2.0). |
| `renderer.js` | Login → load assigned companies → build webview panes + ticker → poll leads ~25s. Audio state machine (`effectiveMuted`, `applyAudio`, `takeCall`, `listenToAll`, `toggleMuteAll`). Pane grid (`createPaneEl`, `renderPanes`, `setCols`, `setMaximize`, `flashPane`). |
| `moego.js` | MoeGo data adapter: `listLeads()` → `POST openapi.moego.pet/v1/leads:list` (Basic auth), `normalize()`, `mockLeads()` fallback. |
| `index.html` | Login screen + cockpit chrome (ticker, pane grid). |
| `config.sample.json` | users[], companies[] (moego{apiKeyBase64, companyId, businessId, salesReportId, appointmentReportId, appUrl}, sla{sev1Mins 240, sev2Mins 1440, sev3Mins 2880}). Copied to `<userData>/config.json` on first run. Blank key ⇒ mock mode. |
| `BUILD.md` | Build/run instructions. |
| `Install GroomTrack Cockpit (Windows).bat` + `install-windows.ps1` | Quick-pilot installer (winget Node LTS → copy → npm install → shortcut). |
| `build/icon.ico`, `build/icon.png` | App icons. |

## Reconstruction sequence (if rebuilding)

1. **Scaffold** `package.json`, folder structure, electron-builder block, icons placeholder.
2. **Config system** — `config.sample.json` + `loadConfig` (sample→userData copy, mock-mode-on-blank-key).
3. **Main process trust boundary** — window, webview media grant per `persist:<companyId>` partition, IPC handlers, `assignedTo()` access gate, `publicCompany()` key-stripping.
4. **Preload bridge** — `window.cockpit` (version 0.3.0).
5. **MoeGo adapter** — `listLeads` + `normalize` + `mockLeads`.
6. **Renderer** — auth flow, pane grid + session isolation, audio-focus state machine, mic check.
7. **Ticker** — `pollLeads` (25s), `severityOf`, sort, marquee, click-to-flash-pane, data-mode chip.
8. **Packaging** — `dist:win` NSIS; document "build on Windows" requirement.
9. **Verify** against ClickUp docs; run `npm start` in mock mode (no keys) to smoke-test.

## Known open items to fold in (from ClickUp)

- **Demo auth only** → replace with real auth (reuse GroomTrack backend JWT/refresh) + server-side key vault.
- **Preload v0.2.0 vs package v0.3.0** — reconcile to 0.3.0.
- **CSP hardening** + webview/web-contents security review before fleet rollout.
- **Code signing** (`win.certificateFile`) to avoid SmartScreen; consider electron-updater auto-update + mac notarization.
- MoeGo adapter: pagination beyond page 1; appointments endpoint for conversion detection; caching.
- Roles (manager/scheduler) are coarse and not yet differentiated in cockpit behavior — tie to web app RBAC matrix.

## Security (separate from Cockpit, but blocking production)

- MoeGo API key + GroomTrack admin token **still unrotated** (flagged across many sessions). Rotate server-side before any production data.
- `Site Files/GSLA Config.txt` holds live Google LSA OAuth secrets in plaintext — move to vault, don't commit.

## Cross-references (ClickUp)

- Source of Truth doc `2kydep39-534` (Snapshot page `2kydep39-1694`).
- Project Documentation doc `2kydep39-514` (titled "LeadFlow — Project Documentation" in ClickUp; pending rename), Cockpit parent page `2kydep39-1474` + 9 component sub-pages (`-1494` … `-1654`).
