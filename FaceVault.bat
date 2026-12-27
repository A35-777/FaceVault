@echo off
rem Launch FaceVault from source (native window, or browser fallback).
cd /d "%~dp0"
python app.py %*
if errorlevel 1 pause
