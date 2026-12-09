@echo off
rem Gagaku Tatsujin launcher (without sensors).
rem Setup (venv, libraries) and all messages are handled by launch.py.
rem Keep this file ASCII-only with CRLF line endings: cmd.exe misreads UTF-8 / LF batch files.
cd /d "%~dp0"
where py >nul 2>nul
if not errorlevel 1 (
  py -3 launch.py --sim %*
  goto done
)
where python >nul 2>nul
if not errorlevel 1 (
  python launch.py --sim %*
  goto done
)
echo.
echo Python was not found.
echo Install Python 3.10 or later from https://www.python.org/
echo (turn on "Add python.exe to PATH" in the installer), then run this file again.
echo.
pause
exit /b 1
:done
if not "%errorlevel%"=="0" pause
