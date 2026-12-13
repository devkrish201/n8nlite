@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 18+ is required: https://nodejs.org & pause & exit /b 1)
echo Starting n8n-lite at http://localhost:5678
node server.js
pause
