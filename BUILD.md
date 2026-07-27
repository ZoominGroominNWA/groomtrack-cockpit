# Building & Distributing GroomTrack Cockpit

A packaged Electron app bundles its own Node runtime, so agent machines need
nothing pre-installed.

## Prerequisites

- Node.js LTS (18+ recommended) and npm.
- `npm install` once in this folder.

## Run from source

```bash
npm start
```

## Build the Windows installer (recommended path)

**Build on a Windows machine** — electron-builder needs to fetch Windows binaries
and (for signing) Windows tooling. From this folder:

```bash
npm run dist:win
```

Output: `dist/GroomTrack Cockpit Setup 0.4.0.exe` — a single NSIS installer
(non-one-click, lets the user choose the install dir, creates desktop + Start
Menu shortcuts, clean uninstaller). electron-builder also emits the
`.exe.blockmap` and `latest.yml` next to it — all three are needed to publish an
auto-update (see "Publishing an update" below).

> Building the Windows installer on Linux/macOS is not supported here (it would
> need Wine + Mono and can't reach Electron's binary hosts in our build env).

## macOS

```bash
npm run dist:mac   # -> dist/GroomTrack Cockpit-0.4.0.dmg
```

Notarization is not configured yet (see ARCHITECTURE.md TODO).

## Publishing an update — replacing the download at GroomTrack

The desktop app both **downloads** (humans, via `/src/app_download.php`, GroomTrack-
login-gated) and **auto-updates** (the app itself, via electron-updater) from the
same feed on the GroomTrack host: **`/public/updates/`** (in the `www` repo /
docroot). That folder holds the installer `.exe`, its `.blockmap`, and `latest.yml`.
The auto-updater sends a shared `X-Updater-Token` header that the feed's
`.htaccess` requires (so the installers aren't publicly listable); the human
download endpoint streams the **newest** `.exe` by mtime to a signed-in user.

**Backend prerequisite (one-time, companion to v0.4.0).** v0.4.0 relies on
server changes in the GroomTrack `www` repo: `src/api.php` (the `resource=leads`
per-company authz guard and `resource=companies` returning `app_url`) and the
new **company notes** endpoint `src/cockpit_notes.php` with its migration
`sql/cockpit_notes.sql` (run on each DB — idempotent). Deploy those to the
GroomTrack host(s) the Cockpit points at (prod `groomtrackpro.com`, and stage
`data.sbcapets.com` if used) **before or with** the app publish. All changes are
backward-compatible — the existing 0.3.0 app keeps working against them — so
there's no ordering risk, and the notes UI degrades to "no notes yet" if the
endpoint/table isn't there.

To replace the currently-published version (0.3.0) with a new build:

1. **Bump the version** in `package.json` (already `0.4.0` here). Keep `preload.js`
   `VERSION` and `main.js` `meta:info.version` in sync (also done). The auto-updater
   only offers an update when `latest.yml`'s `version` is **higher** than what's
   installed, so this bump is what triggers existing installs to update.
2. **Build on Windows:** `npm run dist:win`. This produces three files in `dist/`:
   - `GroomTrack Cockpit Setup 0.4.0.exe`
   - `GroomTrack Cockpit Setup 0.4.0.exe.blockmap`
   - `latest.yml`
3. **Upload all three** to `public/updates/` on the GroomTrack host (cPanel File
   Manager or SFTP), into the same folder as the old build. `latest.yml` must be
   overwritten (it's the manifest the updater reads); the new `.exe` + `.blockmap`
   sit alongside it.
4. **Leave the old `.exe` or delete it** — your call. The human download
   (`app_download.php`) serves the newest by mtime, so a freshly-uploaded 0.4.0 is
   served even if 0.3.0 is still present. Deleting the old `.exe`/`.blockmap` keeps
   the folder tidy; **do not** delete `latest.yml`.
5. **Don't touch `.htaccess`** unless the `UPDATE_TOKEN` changed. It must keep
   matching `main.js`'s `UPDATE_TOKEN` and `config.php`'s `desktop_app.update_token`.
6. **Verify:**
   - Human download: sign in to GroomTrack → trigger the desktop-app download → you
     should get `…0.4.0.exe`.
   - Auto-update: launch an existing **installed** 0.3.0 app; within a few minutes
     it logs `update available: 0.4.0` (see `%APPDATA%\GroomTrack Cockpit\updater.log`)
     and installs on next quit. (Auto-update only runs in a packaged build, not
     `npm start`.)

### What existing installs do on update

A code-only update does **not** rewrite a user's `config.json`
(`%APPDATA%\GroomTrack Cockpit\config.json`). v0.4.0 handles this with a config
migration: on first launch of the new code, a pre-v2 config seeded with the old
`authMode:"local"` default is flipped to `"groomtrack"` and stamped
`configVersion: 2`. So already-installed agents move to GroomTrack auth
automatically. If anyone deliberately wants demo/`local` mode afterward, they set
`authMode` back — the stamp makes that choice persist.

> **Code signing:** the installers are currently unsigned, so SmartScreen warns on
> first run (users click "More info → Run anyway"). Sign before a wide rollout
> (see "Code signing" below). Auto-update works unsigned, but signing avoids the
> warning on every fresh install.

## Quick pilot (no installer build)

Copy this folder to the target machine and double-click
**`Install GroomTrack Cockpit (Windows).bat`**. It uses winget to install Node LTS
if missing, copies the app to `%LOCALAPPDATA%\Programs\GroomTrack Cockpit`, runs
`npm install`, and drops a desktop shortcut.

## Icons

`build/icon.ico` (Windows) and `build/icon.png` (macOS, 512×512+) must exist
before `dist`. See `build/ICONS.md`. Placeholders are fine for internal pilots;
real icons are needed for a polished release.

## Code signing (before real rollout)

Unsigned installers trigger SmartScreen warnings. Add a cert via
`build.win.certificateFile` / `certificatePassword` (or env vars) in
`package.json` once you have one.

## Troubleshooting: Electron binary not installed after `npm install`

Symptom: `npm install` succeeds but `node_modules/electron/dist/electron.exe`
is missing (and `npm start` errors with "Electron failed to install"). Seen on
this project because it lives in a **OneDrive-synced folder** — OneDrive can lock
files mid-unzip, so Electron's postinstall downloads the (valid) zip to its cache
but fails to extract it, leaving only a partial `dist/`.

Fixes, easiest first:
1. Extract the cached zip manually (the download itself is fine):
   ```powershell
   $zip  = (Get-ChildItem -Recurse "$env:LOCALAPPDATA\electron\Cache" -Filter *.zip | Select-Object -First 1).FullName
   $dist = "node_modules\electron\dist"
   Remove-Item -Recurse -Force $dist -ErrorAction SilentlyContinue
   Expand-Archive -Path $zip -DestinationPath $dist -Force
   "electron.exe" | Out-File -Encoding ascii "node_modules\electron\path.txt" -NoNewline
   ```
2. Or pause OneDrive sync, delete `node_modules` + `%LOCALAPPDATA%\electron\Cache`, and re-run `npm install`.
3. Or develop from a non-synced path (e.g. `C:\dev\groomtrack-cockpit`).

## Verifying without a GUI

`npm test` runs `tests/smoke.js` — a network-free, Electron-free check of the
core data path (demo login, company access gate, secret-stripping, mock leads).
Good for CI and quick sanity checks.

## First-run config

On first launch the app copies `config.sample.json` to
`<userData>/config.json` (packaged install: `%APPDATA%\GroomTrack Cockpit\config.json`;
`npm start` dev run: `%APPDATA%\groomtrack-cockpit\config.json` — different folders,
because the dev run uses the package `name` and the packaged build uses the
`productName`). The default `authMode` is **`groomtrack`** — sign in with GroomTrack
credentials; only `backend.baseUrl` matters (prod `https://groomtrackpro.com`, stage
`https://data.sbcapets.com`). For the offline demo, set `authMode` to `local` and
optionally add real MoeGo keys per company. Never commit a real `config.json`.
