# Deploy Runbook — Cockpit pane auto-login + desktop-app distribution

Two features ship together here:
- **Pane auto-login** — per-company MoeGo site URL + login configured in GroomTrack, pulled by the Cockpit to auto-fill each pane.
- **Desktop-app distribution** — signed-in download of the Windows installer + auto-update.

**Deploy branch:** `main` (both environments). The shared `.cpanel.yml` deploys to whichever docroot the clone's untracked `.deploypath` names:
- **stage** docroot: `/home1/weirdads/data.sbcapets.com`
- **prod**  docroot: `/home1/weirdads/groomtrackpro.com`

**One small DB migration is required** — `sql/cockpit_pane.sql` adds three nullable columns to `companies` (`pane_url`, `pane_login_email`, `pane_login_password`). Run it on **each** database (local WAMP, stage, prod). It's idempotent (safe to re-run).

The per-company **Cockpit pane auto-login** fields (web app URL + login + password, system-agnostic) live on the **Add/Edit Company** profile form — *not* inside "Configure MoeGo".

> ⚠️ The `.cpanel.yml` rsync step **excludes `config.php` and every `.htaccess`**, and a 75 MB installer should not go in git. So part of this deploy is **manual file upload to each server**. Do the manual steps on **both** stage and prod.

---

## PART 1 — Code (deploys via git on `main`)

These four files carry all the PHP/JS logic and deploy normally.

| File | Change | Action |
|---|---|---|
| `index.php` | "Cockpit pane auto-login" fields on the **Add/Edit Company** form; new "Download App" sidebar item + modal; version echo at top | already modified — commit |
| `src/api.php` | new `resource=pane_config` endpoint (reads the `companies` pane columns); added `require lib_crypto.php` | already modified — commit |
| `src/companies.php` | `saveCompany` stores `pane_url`/`pane_login_email` + encrypted `pane_login_password`; `cmp_list` returns them | already modified — commit |
| `src/app_download.php` | **NEW** — streams the installer to signed-in users | `git add` then commit |
| `sql/cockpit_pane.sql` | **NEW** — migration adding the 3 `companies` pane columns | `git add`, commit, **and run on each DB** |

**Steps:**
1. From `www/`:
   ```
   git add index.php src/api.php src/companies.php src/app_download.php sql/cockpit_pane.sql
   git commit -m "Cockpit: per-company pane auto-login + signed-in desktop-app download"
   git push origin main
   ```
2. **Run the migration** `sql/cockpit_pane.sql` on the target DB (phpMyAdmin → that database → SQL tab → paste → Go). Do this for local WAMP, then stage, then prod.
3. **Stage:** in cPanel → Git Version Control → the *stage* clone → **Update from Remote**, then **Deploy HEAD Commit**; run the migration on the stage DB.
4. Validate stage (see Part 3).
5. **Prod:** repeat steps 3–4 on the *prod* clone + prod DB.

---

## PART 2 — Manual uploads (do on BOTH stage and prod)

### 2a. The installer + update feed → `<docroot>/public/updates/`
Create `public/updates/` in the docroot if it doesn't exist, then upload these **4 files** from your machine
(`…\Site Files\www\public\updates\`) into it:

| Upload this | To |
|---|---|
| `GroomTrack Cockpit Setup 0.3.0.exe` (75 MB) | `<docroot>/public/updates/` |
| `GroomTrack Cockpit Setup 0.3.0.exe.blockmap` | `<docroot>/public/updates/` |
| `latest.yml` | `<docroot>/public/updates/` |
| `.htaccess` (token-gates the feed) | `<docroot>/public/updates/` |

Use cPanel **File Manager** (Upload) or FTP. All four must sit **together** — `latest.yml` references the `.exe` by name + hash.

- prod path: `/home1/weirdads/groomtrackpro.com/public/updates/`
- stage path: `/home1/weirdads/data.sbcapets.com/public/updates/`

> The `.htaccess` is a hidden file — enable "Show Hidden Files (dotfiles)" in cPanel File Manager settings before uploading it.

### 2b. `config.php` — add the `desktop_app` block (optional, cosmetic)
`config.php` is per-environment (gitignored + deploy-excluded). Edit each server's `config.php` and add this
before the closing `];` (it only drives the version label in the download modal — the feature works without it):
```php
    'desktop_app' => [
        'version'      => '0.3.0',
        'update_token' => 'f278317453b3265829a5dd7dde8c6a588f2488e6b9d78e84',
    ],
```

---

## PART 3 — Verify (per environment)

1. **Download page:** sign in to the site → sidebar **Download App** → **Download for Windows** starts a 75 MB download. (Signed out, `…/src/app_download.php?platform=win` returns 401.)
2. **Feed gate:**
   ```
   curl -I https://<host>/public/updates/latest.yml                          # expect 403
   curl -I -H "X-Updater-Token: f278317453b3265829a5dd7dde8c6a588f2488e6b9d78e84" https://<host>/public/updates/latest.yml   # expect 200
   ```
   (`<host>` = data.sbcapets.com for stage, groomtrackpro.com for prod.)
3. **Auto-update:** an installed copy of the app, on launch, logs to `%APPDATA%\groomtrack-cockpit\updater.log` — should read "up to date" once the feed is live (no more 404).
4. **Pane auto-login:** GroomTrack → Companies → **Edit a company** → in the **Cockpit pane — auto-login** section fill **Web app URL**, **Login email/username**, **Login password**, Save. Launch the Cockpit, sign in → that company's pane loads that URL and signs in automatically. (Requires the migration to have run on that DB.)

---

## Notes
- **Token consistency:** `f278317453b3265829a5dd7dde8c6a588f2488e6b9d78e84` is embedded in the installer, in the feed `.htaccess`, and in `config.php`. Don't change it without rebuilding the installer (`npm run dist:win`) and re-uploading.
- **macOS:** the download modal shows "macOS — coming soon" (no `.dmg` built yet). When ready: `npm run dist:mac` on a Mac, then add `*.dmg` / `*.zip` / `latest-mac.yml` to `public/updates/`.
- **Future app versions:** bump `package.json` version + `config.php desktop_app.version`, `npm run dist:win`, upload the new `.exe`/`.blockmap`/`latest.yml` to each `public/updates/`. Installed apps update themselves on next launch.
- **SmartScreen:** the unsigned installer triggers a "unknown publisher" warning — users click **More info → Run anyway**. A code-signing cert removes this later.
