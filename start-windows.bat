@echo off
cd /d "%~dp0"
if not exist node_modules\pdfjs-dist (
  echo Installing PDF processing dependency...
  call npm install
  if errorlevel 1 (
    echo Installation failed. Check internet connection and Node.js 24+.
    pause
    exit /b 1
  )
)
node server.mjs
pause
