@echo off
REM Booru installer — runs install.ps1 with the execution policy bypassed
REM (double-click friendly wrapper). Pass through arguments, e.g.:
REM   install.bat -SkipBuild
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
echo.
pause