<#
  GroomTrack Cockpit — quick pilot installer (Windows).
  Installs Node LTS via winget if missing, copies the app to
  %LOCALAPPDATA%\Programs\GroomTrack Cockpit, runs npm install, and creates a
  desktop shortcut. For a polished rollout, build the NSIS installer instead
  (see BUILD.md: npm run dist:win).
#>

$ErrorActionPreference = 'Stop'
$AppName = 'GroomTrack Cockpit'
$Source  = $PSScriptRoot
$Dest    = Join-Path $env:LOCALAPPDATA "Programs\$AppName"

Write-Host "== $AppName installer ==" -ForegroundColor Cyan

# 1. Ensure Node.js
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Host "Node.js not found. Installing Node LTS via winget..." -ForegroundColor Yellow
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  Write-Host "Node installed. You may need to reopen the terminal if 'node' isn't found below." -ForegroundColor Yellow
}

# 2. Copy app
Write-Host "Copying app to $Dest ..."
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
$exclude = @('node_modules', 'dist', '.git', 'config.json')
Get-ChildItem -Path $Source -Force | Where-Object { $exclude -notcontains $_.Name } | ForEach-Object {
  Copy-Item $_.FullName -Destination $Dest -Recurse -Force
}

# 3. Install dependencies
Write-Host "Installing dependencies (npm install)..."
Push-Location $Dest
try { & npm install --omit=dev } finally { Pop-Location }

# 4. Desktop shortcut -> npm start
$desktop  = [Environment]::GetFolderPath('Desktop')
$lnkPath  = Join-Path $desktop "$AppName.lnk"
$cmdExe   = "$env:SystemRoot\System32\cmd.exe"
$shell    = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($lnkPath)
$shortcut.TargetPath       = $cmdExe
$shortcut.Arguments        = "/c cd /d ""$Dest"" && npm start"
$shortcut.WorkingDirectory = $Dest
$shortcut.WindowStyle      = 7  # minimized launcher window
$shortcut.Description       = $AppName
$shortcut.Save()

Write-Host "Done. Launch '$AppName' from the desktop shortcut." -ForegroundColor Green
