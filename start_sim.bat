@echo off
chcp 65001 > nul
cd /d "%~dp0"
if not exist "venv\Scripts\python.exe" (
  echo 初めての起動です。このフォルダに Python の仮想環境 venv を作り、必要なライブラリを入れます。数分かかります...
  py -3 -m venv venv 2> nul || python -m venv venv
  if not exist "venv\Scripts\python.exe" (
    echo.
    echo Python が見つかりません。https://www.python.org/ から Python 3.10 以上を入れてから、もう一度ダブルクリックしてください。
    pause
    exit /b 1
  )
  "venv\Scripts\python.exe" -m pip install --disable-pip-version-check -r requirements.txt
  if errorlevel 1 (
    rmdir /s /q venv
    echo.
    echo ライブラリを入れられませんでした。インターネットにつながっているか確かめて、もう一度ダブルクリックしてください。
    pause
    exit /b 1
  )
)
"venv\Scripts\python.exe" run.py --sim %*
if errorlevel 1 pause
