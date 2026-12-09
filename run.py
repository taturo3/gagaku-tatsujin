"""雅楽の達人を起動する:  python run.py   (センサーなしで試すなら  python run.py --sim)

ライブラリの準備から自動でするなら、start.bat / start_sim.bat(または python launch.py)を使う。
"""
import sys

try:
    import numpy  # noqa: F401
    import serial  # noqa: F401
    import sounddevice  # noqa: F401
except ImportError as e:
    print(f"必要なライブラリが入っていません({e.name})。次のどちらかをしてください:")
    print("  ・start.bat(センサーなしなら start_sim.bat)をダブルクリックする(自動で入れて起動します)")
    print(f"  ・{sys.executable} -m pip install -r requirements.txt を実行してから、もう一度起動する")
    sys.exit(1)

from tatsujin.__main__ import main

if __name__ == "__main__":
    main()
