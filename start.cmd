@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found. Install it from https://nodejs.org/
  pause
  exit /b 1
)
if not exist "node_modules\electron" (
  echo Installing dependencies, first start takes a few minutes...
  call npm install
  if errorlevel 1 (
    echo npm install failed.
    pause
    exit /b 1
  )
)
echo Starting Fon Promo...
start "" "node_modules\.bin\electron.cmd" .
