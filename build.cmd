@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found. Install it from https://nodejs.org/
  pause
  exit /b 1
)
call npm install
if errorlevel 1 (
  echo npm install failed.
  pause
  exit /b 1
)
call npm run build
if errorlevel 1 (
  echo Build failed.
  pause
  exit /b 1
)
echo.
echo Done: dist\win-unpacked\Fon Promo.exe
echo Settings: dist\win-unpacked\resources\app\config.json
explorer "dist\win-unpacked"
pause
