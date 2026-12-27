@echo off
rem Start FaceVault as a web / PWA server on http://127.0.0.1:8765
cd /d "%~dp0"
python app.py --server --host 127.0.0.1 --port 8765 %*
