# App icons

electron-builder expects these before `npm run dist`:

- `build/icon.ico` — Windows. Multi-resolution .ico (include 256×256).
- `build/icon.png` — macOS / Linux. 512×512 or 1024×1024 PNG.

These are intentionally not committed yet (binary placeholders add noise). For
internal pilots electron-builder will fall back to a default Electron icon if
they're missing; add branded icons before a polished release.

Generate from a square master PNG with e.g. `electron-icon-builder`, or any
icon tool. Keep the GroomTrack mark consistent with the web app brand.
