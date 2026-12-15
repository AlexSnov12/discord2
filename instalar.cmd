@echo off
rem Doble clic para instalar Discord 2 en Windows (Docker Desktop). Ver docs\autoalojar.md.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0instalar.ps1" %*
pause
