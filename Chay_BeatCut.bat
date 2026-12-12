@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
title BeatCut Studio - Launcher

echo ============================================================
echo   BEATCUT STUDIO - AI Auto-Clipper ^& CapCut PC Injector
echo ============================================================

where python >nul 2>nul
if errorlevel 1 (
    echo [LOI] Khong tim thay Python 3.10+ trong PATH. Hay cai Python 3.10+ va tich "Add to PATH".
    pause
    exit /b 1
)

for /f "tokens=2 delims= " %%v in ('python --version 2^>^&1') do set PYVER=%%v
echo [1/4] Phat hien Python %PYVER%

if not exist ".venv\Scripts\python.exe" (
    echo [2/4] Dang tao moi truong ao .venv ...
    python -m venv .venv
    if errorlevel 1 (
        echo [LOI] Khong tao duoc .venv.
        pause
        exit /b 1
    )
) else (
    echo [2/4] Da co .venv noi bo.
)

".venv\Scripts\python.exe" -c "import fastapi, uvicorn, librosa, cv2, psutil" >nul 2>nul
if errorlevel 1 (
    echo [3/4] Dang cai dat thu vien dependencies ...
    ".venv\Scripts\python.exe" -m pip install --upgrade pip
    ".venv\Scripts\pip.exe" install -r requirements.txt
    if errorlevel 1 (
        echo [LOI] Cai dat dependencies that bai.
        pause
        exit /b 1
    )
) else (
    echo [3/4] Dependencies da san sang.
)

echo [4/4] Kiem tra FFmpeg va khoi chay BeatCut Studio...
".venv\Scripts\python.exe" -m bootstrap.launcher
if errorlevel 1 (
    echo [LOI] Ung dung dung dot ngot.
    pause
)
endlocal
