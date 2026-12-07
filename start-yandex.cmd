@echo off
setlocal
cd /d "%~dp0"
if not exist "node_modules" call npm install
echo Old mode: panel, fon.bet and Telegram Web as tabs in Yandex Browser.
node server.js
