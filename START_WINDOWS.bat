@echo off
setlocal DisableDelayedExpansion
if not exist "%~dp0RUN_WINDOWS.ps1" (
  echo Missing RUN_WINDOWS.ps1. Extract the complete OCC portable ZIP.
  pause
  exit /b 1
)
start "" /min "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0RUN_WINDOWS.ps1"
exit /b %ERRORLEVEL%
