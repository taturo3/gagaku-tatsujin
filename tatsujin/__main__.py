"""起動: python run.py [--sim] [--port COM6]"""
from __future__ import annotations

import argparse
import socket
import sys
import time
import webbrowser

from . import config as config_mod


def lan_addresses() -> list[str]:
    try:
        names = socket.gethostbyname_ex(socket.gethostname())[2]
    except OSError:
        return []
    return [a for a in names if not a.startswith("127.")]


def main(argv=None):
    for s in (sys.stdout, sys.stderr):   # 日本語版 Windows の cp932 にない字(凢 など)で落ちないように
        if hasattr(s, "reconfigure"):
            s.reconfigure(errors="replace")
    ap = argparse.ArgumentParser(prog="python run.py", description="雅楽の達人 — 笙(竜笛・篳篥)と鞨鼓で越天楽を演奏する")
    ap.add_argument("--sim", action="store_true", help="センサーなしで試す(画面のキー操作で演奏する)")
    ap.add_argument("--port", help="マイコンのシリアルポート(例: COM6)。既定は config.json の port")
    ap.add_argument("--baud", type=int, help="ボーレート(既定 115200)")
    ap.add_argument("--http-port", type=int, help="画面を配信するポート(既定 8000)")
    ap.add_argument("--song", help="songs フォルダの曲のファイル名")
    ap.add_argument("--instrument", choices=["sho", "ryuteki", "hichiriki"],
                    help="吹く楽器(sho=笙 / ryuteki=竜笛 / hichiriki=篳篥。既定は config.json の instrument)")
    ap.add_argument("--device", help="音の出力デバイスの番号か名前")
    ap.add_argument("--no-browser", action="store_true", help="起動時にブラウザを開かない")
    ap.add_argument("--list-ports", action="store_true", help="シリアルポートの一覧を出して終わる")
    ap.add_argument("--list-devices", action="store_true", help="音の出力デバイスの一覧を出して終わる")
    args = ap.parse_args(argv)

    if args.list_ports:
        from serial.tools import list_ports  # type: ignore
        for p in list_ports.comports():
            print(f"{p.device}\t{p.description}")
        return
    if args.list_devices:
        import sounddevice as sd  # type: ignore
        print(sd.query_devices())
        return

    cfg = config_mod.load()
    for key, val in (("port", args.port), ("baud", args.baud), ("http_port", args.http_port),
                     ("song", args.song), ("device", args.device),
                     ("instrument", args.instrument)):
        if val is not None:
            cfg[key] = val

    from .assets import AssetStore
    from .game import Game
    from .web import make_server

    print("音の準備をしています…")
    game = Game(cfg, sim=args.sim)
    srv = make_server(game, cfg["host"], int(cfg["http_port"]), store=AssetStore(cfg))
    port = srv.server_address[1]
    print("\n雅楽の達人 を起動しました。ブラウザで開いてください。")
    print("各自の端末で演奏する(何人でも。一人ずつ別々に演奏でき、音もその端末から出る):")
    print(f"  このPC        http://localhost:{port}/")
    for a in lan_addresses():
        print(f"  LAN 内の端末  http://{a}:{port}/")
    print(f"筐体(センサー)で演奏する(音はこの PC のスピーカーから):  http://localhost:{port}/cabinet")
    print("終わるときは Ctrl+C\n")
    if not args.no_browser:   # センサーなし(--sim)なら各自の画面、センサーありなら筐体の画面を開く
        webbrowser.open(f"http://localhost:{port}/" + ("" if args.sim else "cabinet"))
    last = None
    try:
        import threading
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        while True:
            st = game.link.status
            if st != last:
                print(f"[入力] {st}")
                last = st
            time.sleep(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        srv.shutdown()
        game.close()


if __name__ == "__main__":
    main()
