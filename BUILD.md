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

Output: `dist/GroomTrack Cockpit Setup 0.3.0.exe` — a single NSIS installer
(non-one-click, lets the user choose the install dir, creates desktop + Start
Menu shortcuts, clean uninstaller). Distribute that one file.

> Building the Windows installer on Linux/macOS is not supported here (it would
> need Wine + Mono and can't reach Electron's binary hosts in our build env).

## macOS

```bash
npm run dist:mac   # -> dist/GroomTrack Cockpit-0.3.0.dmg
```

Notarization is not configured yet (see ARCHITECTURE.md TODO).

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
`<userData>/config.json` (Windows: `%APPDATA%\GroomTrack Cockpit\config.json`).
Edit that file to add real MoeGo keys (local mode) or set `authMode` to
`groomtrack` and `backend.baseUrl`. Never commit a real `config.json`.
