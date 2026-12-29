@echo off
setlocal
cd /d "%~dp0"
set "NODE_EXE=%~dp0runtime\node.exe"
if exist "%NODE_EXE%" goto run
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js runtime not found. Keep the runtime folder or install Node.js 20+.
  pause
  exit /b 1
)
set "NODE_EXE=node"
:run
"%NODE_EXE%" "%~dp0grab.js" %*
exit /b %errorlevel%
