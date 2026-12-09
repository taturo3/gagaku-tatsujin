"""start.bat / start_sim.bat から呼ばれる起動の準備役(標準ライブラリだけで動く)。

    1. このフォルダに仮想環境 venv がなければ作る
    2. 必要なライブラリ(requirements.txt)が venv に入っていなければ入れる
    3. venv の Python で run.py を起動する(引数はそのまま渡す)

日本語の案内はここで出す(.bat に日本語を書くと、改行の形式や文字コードによっては
コマンドプロンプトが行を読み違えて、すぐ閉じてしまうため)。
"""
from __future__ import annotations

import os
import subprocess
import sys
import venv
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VENV = ROOT / "venv"
VPY = VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
NEEDED = "import numpy, sounddevice, serial"


def say(msg: str = ""):
    try:
        print(msg, flush=True)
    except UnicodeEncodeError:   # 日本語を出せない端末
        print(msg.encode("ascii", "replace").decode(), flush=True)


def main() -> int:
    for s in (sys.stdout, sys.stderr):
        if hasattr(s, "reconfigure"):
            s.reconfigure(errors="replace")
    if sys.version_info < (3, 10):
        say(f"Python {sys.version.split()[0]} では動きません。https://www.python.org/ から Python 3.10 以上を入れてください。")
        return 1

    broken = VPY.exists() and subprocess.call([str(VPY), "-c", "import sys"],
                                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) != 0
    if broken:   # ほかの PC からフォルダごと写した venv など(作った PC の Python を指しているので動かない)
        say("この venv はこの PC では使えないので、作り直します…")
    if not VPY.exists() or broken:
        if not broken:
            say("初めての起動です。このフォルダに仮想環境 venv を作り、必要なライブラリを入れます(数分かかります)…")
        try:
            venv.create(VENV, with_pip=True, clear=broken)
        except Exception as e:  # 権限・ディスクなど
            say(f"仮想環境 venv を作れませんでした: {e}")
            return 1

    if subprocess.call([str(VPY), "-c", NEEDED], stderr=subprocess.DEVNULL) != 0:
        say("必要なライブラリ(numpy・sounddevice・pyserial)を入れます。インターネットが必要です…")
        code = subprocess.call([str(VPY), "-m", "pip", "install", "--disable-pip-version-check",
                                "-r", str(ROOT / "requirements.txt")])
        if code != 0 or subprocess.call([str(VPY), "-c", NEEDED]) != 0:
            say()
            say("ライブラリを入れられませんでした。インターネットにつながっているか確かめて、もう一度実行してください。")
            say("直らないときは、このフォルダの venv フォルダを消してからもう一度実行してください。")
            return 1

    try:
        return subprocess.call([str(VPY), str(ROOT / "run.py"), *sys.argv[1:]], cwd=ROOT)
    except KeyboardInterrupt:   # Ctrl+C で止めたとき
        return 0


if __name__ == "__main__":
    sys.exit(main())
