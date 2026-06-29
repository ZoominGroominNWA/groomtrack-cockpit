@echo off
REM GroomTrack Cockpit - quick pilot installer launcher.
REM Runs the PowerShell installer next to this file with an unblocked policy.
setlocal
echo Installing GroomTrack Cockpit...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-windows.ps1"
if %ERRORLEVEL% NEQ 0 (
  echo.
  echo Install failed with error %ERRORLEVEL%. See the messages above.
)
echo.
pause
