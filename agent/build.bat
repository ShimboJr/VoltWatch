@echo off
rem VoltWatch Agent - PyInstaller build script
rem Run from the agent/ directory with:  build.bat
rem Requires: Python 3.11+, pip install -r requirements.txt pyinstaller

setlocal enabledelayedexpansion

rem -- Read version --
for /f "delims=" %%v in ('python -c "from voltwatch_agent.version import VERSION; print(VERSION)"') do (
    set VERSION=%%v
)
if "%VERSION%"=="" set VERSION=1.0.0

echo Building VoltWatch Agent v%VERSION%...

rem -- Stamp build date --
python -c "import datetime, pathlib, re; p = pathlib.Path('voltwatch_agent/version.py'); d = datetime.date.today().isoformat(); p.write_text(re.sub(r'BUILD_DATE\s*=\s*\".*?\"', f'BUILD_DATE = \"{d}\"', p.read_text(encoding='utf-8')), encoding='utf-8')"

rem -- Run tests before building --
echo.
echo Running tests...
python -m pytest tests/ -q --tb=short
if %errorlevel% neq 0 (
    echo.
    echo ERROR: Tests failed. Aborting build.
    exit /b 1
)

rem -- PyInstaller --
echo.
echo Packaging with PyInstaller...

python -m PyInstaller --noconfirm --onefile --noconsole --name VoltWatchAgent --icon assets\icon.ico --add-data "voltwatch_agent;voltwatch_agent" --add-data "assets;assets" --version-file version_info.txt --hidden-import keyring.backends.Windows --hidden-import pystray._win32 voltwatch_agent\main.py

if %errorlevel% neq 0 (
    echo.
    echo ERROR: PyInstaller failed.
    exit /b 1
)

echo.
echo ============================================================
echo  Build complete!
echo  Output: dist\VoltWatchAgent.exe
echo  Version: %VERSION%
echo ============================================================

endlocal
