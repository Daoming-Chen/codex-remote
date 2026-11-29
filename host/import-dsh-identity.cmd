@echo off
setlocal
node --version >nul 2>&1
if errorlevel 1 (
  echo Node.js 24 or later is required.
  goto failed
)
if not exist "%~dp0daemon.mjs" (
  node "%~dp0..\scripts\build-host-daemon.mjs"
  if errorlevel 1 goto failed
)
node "%~dp0daemon.mjs" import-dsh-identity %*
if errorlevel 1 goto failed
echo.
pause
exit /b 0

:failed
set "HOST_DAEMON_EXIT=%errorlevel%"
pause
exit /b %HOST_DAEMON_EXIT%
