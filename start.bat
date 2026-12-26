@echo off
setlocal enabledelayedexpansion
REM Booru server start script for Windows
REM Asks about LAN hosting, then starts the web server

cd /d "%~dp0"

REM Check if server is already running on port 8080 — via PowerShell so the
REM result doesn't depend on the display language (netstat prints "LISTENING"
REM in English but e.g. "ABHÖREN" on German Windows, which broke findstr)
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
if %errorlevel% equ 0 (
    echo === Booru Server ===
    echo.
    echo ERROR: Server is already running on port 8080!
    echo.
    echo To stop the existing server, run: taskkill /F /IM booru.exe
    echo Or find the process: netstat -ano ^| findstr :8080
    echo.
    pause
    exit /b 1
)

REM Detect local IP — use the interface with the default route (the real LAN
REM adapter), skipping link-local (169.254.*) and virtual adapters
set "LOCAL_IP="
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "(Get-NetIPConfiguration | Where-Object {$_.IPv4DefaultGateway -ne $null -and $_.IPv4Address.IPAddress -notlike '169.254.*'} | Select-Object -First 1).IPv4Address.IPAddress"`) do set "LOCAL_IP=%%i"
if not defined LOCAL_IP (
    REM Fallback: first IPv4 that isn't link-local
    for /f "tokens=2 delims=:" %%i in ('ipconfig ^| findstr /i "IPv4"') do (
        set "TMP_IP=%%i"
        set "TMP_IP=!TMP_IP: =!"
        if not "!TMP_IP:~0,8!"=="169.254." (
            set "LOCAL_IP=!TMP_IP!"
            goto :found_ip
        )
    )
)
:found_ip
if not defined LOCAL_IP set LOCAL_IP=127.0.0.1

echo === Booru Server ===
echo.
echo Local IP detected: %LOCAL_IP%
echo.
echo Host on LAN? (y/n)
echo   y = accessible from other devices on your network (http://%LOCAL_IP%:8080)
echo   n = localhost only (http://localhost:8080)
set "CHOICE="
set /p "CHOICE=Choice (y/n): "

if /i "!CHOICE!"=="y" (
    set BOORU_HOST=0.0.0.0
    set BOORU_PORT=8080
    echo Starting server on http://0.0.0.0:8080 (LAN accessible)
) else (
    set BOORU_HOST=127.0.0.1
    set BOORU_PORT=8080
    echo Starting server on http://127.0.0.1:8080 (localhost only)
)

echo.
echo Press Ctrl+C to stop the server
echo.

REM Start the e621 auto-tagger daemon in a minimized window.
REM The script guards itself with a pidfile, so double-starts exit immediately.
where python >nul 2>nul
if !errorlevel! equ 0 (
    start "Booru e621 tagger" /min cmd /c "python -I scripts\e621_tagger.py data\booru.db --watch --interval 30"
)

REM Start the server — prefer the prebuilt binary, fall back to cargo
if exist "target\release\booru.exe" (
    "%~dp0target\release\booru.exe"
) else (
    where cargo >nul 2>nul
    if !errorlevel! equ 0 (
        cargo run --release
    ) else (
        echo.
        echo ERROR: Neither target\release\booru.exe nor cargo found.
        echo Run "cargo build --release" first, or install Rust: https://rustup.rs
    )
)

REM Keep the window open so errors are visible
echo.
echo Server stopped.
pause