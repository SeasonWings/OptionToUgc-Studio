@echo off
chcp 65001 >nul
cd /d "%~dp0"

if exist "%~dp0OptionToUgc-Studio.exe" (
  start "" "%~dp0OptionToUgc-Studio.exe"
  exit /b 0
)

if exist "%~dp0src-tauri\target\release\option-to-ugc-studio.exe" (
  start "" "%~dp0src-tauri\target\release\option-to-ugc-studio.exe"
  exit /b 0
)

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] OptionToUgc-Studio.exe was not found and Node.js is not in PATH.
  echo Build the Tauri app with: cargo build --release --manifest-path src-tauri\Cargo.toml
  pause
  exit /b 1
)

echo Launching Web fallback mode...
node server.mjs --open %*
pause
