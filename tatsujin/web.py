"""画面の配信: 標準ライブラリだけの HTTP サーバー。LAN 内のブラウザで開く。

各自の端末で演奏する画面(何人でも、一人ずつ別々に演奏できる。音も判定も各端末で):
    GET  /                画面
    GET  /api/songs       曲の一覧
    GET  /api/prepare?song=曲&instrument=楽器      素材の準備(state: loading / ready / error と progress)
    GET  /api/song-chart?song=曲&instrument=楽器   譜面
    GET  /api/background.wav?song=曲&instrument=楽器  伴奏
    GET  /api/voice.bin?song=曲&instrument=楽器    リアルタイムの音源の素材(assets.py)

筐体(センサー)で演奏する画面(PC の1人ぶん。音は PC のスピーカーから):
    GET  /cabinet         画面
    GET  /events          状態を 30 回/秒 送り続ける(Server-Sent Events)
    GET  /api/state       状態を1回だけ
    GET  /api/chart       いまの曲の譜面
    POST /api/<操作>      mode / song / instrument / start / stop / calibrate / settings / sim / foot
"""
from __future__ import annotations

import json
import mimetypes
import socket
import threading
import time
from urllib.parse import parse_qs
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

STATIC = Path(__file__).resolve().parent / "static"
FPS = 30


def make_server(game, host: str, port: int, store=None) -> ThreadingHTTPServer:
    """game は筐体の演奏(Game)、store は各自の端末に配る素材(assets.AssetStore)。"""
    class Handler(BaseHTTPRequestHandler):
        server_version = "GagakuTatsujin/1.0"

        def log_message(self, fmt, *args):  # アクセスのたびに出さない
            pass

        # ------------------------------------------------------------ 返す
        def _send(self, code: int, body: bytes, ctype: str):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, obj, code: int = 200):
            self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def _error(self, msg: str, code: int = 400):
            self._json({"error": msg}, code)

        # ------------------------------------------------------------ GET
        def _asset(self, query: str, what: str):
            q = parse_qs(query)
            song, inst = q.get("song", [""])[0], q.get("instrument", ["sho"])[0]
            try:
                e = store.get(song, inst)
            except ValueError as ex:
                return self._error(str(ex))
            if what == "prepare":
                return self._json({"state": e.state, "progress": round(e.progress, 3), "error": e.error})
            if e.state != "ready":
                return self._error(e.error or "準備しています", HTTPStatus.CONFLICT)
            if what == "chart":
                return self._json(e.chart)
            if what == "wav":
                return self._send(200, e.wav, "audio/wav")
            return self._send(200, e.voice, "application/octet-stream")

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if path in ("/", "/cabinet"):
                path = "/index.html"
            assets = {"/api/prepare": "prepare", "/api/song-chart": "chart",
                      "/api/background.wav": "wav", "/api/voice.bin": "voice"}
            if path in assets and store is not None:
                return self._asset(query, assets[path])
            if path == "/favicon.ico":   # 古いブラウザ・ブックマーク用(画面は favicon.svg を指定している)
                path = "/apple-touch-icon.png"
            if path == "/events":
                return self._events()
            if path == "/api/state":
                return self._json(game.snapshot())
            if path == "/api/chart":
                return self._json(game.chart_json())
            if path == "/api/songs":
                return self._json(game.songs())
            f = (STATIC / path.lstrip("/")).resolve()
            if STATIC not in f.parents or not f.is_file():
                return self._error("見つかりません", HTTPStatus.NOT_FOUND)
            # Windows の登録によっては .js が text/plain になり、ブラウザがモジュールとして読まないので決め打ちする
            ctype = {".js": "text/javascript", ".css": "text/css", ".html": "text/html",
                     ".svg": "image/svg+xml", ".png": "image/png"}.get(
                f.suffix, mimetypes.guess_type(f.name)[0] or "application/octet-stream")
            if ctype.startswith("text/") or ctype.endswith("javascript"):
                ctype += "; charset=utf-8"
            self._send(200, f.read_bytes(), ctype)

        def _events(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            try:
                while True:
                    data = json.dumps(game.snapshot(), ensure_ascii=False)
                    self.wfile.write(f"data: {data}\n\n".encode("utf-8"))
                    self.wfile.flush()
                    time.sleep(1 / FPS)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                return

        # ------------------------------------------------------------ POST
        def do_POST(self):
            path = self.path.split("?", 1)[0]
            if not path.startswith("/api/"):
                return self._error("見つかりません", HTTPStatus.NOT_FOUND)
            n = int(self.headers.get("Content-Length") or 0)
            try:
                body = json.loads(self.rfile.read(n) or b"{}") if n else {}
            except ValueError:
                return self._error("JSON が読めません")
            action = path[len("/api/"):]
            try:
                if action == "mode":
                    game.set_mode(body.get("mode", "game"))
                elif action == "song":
                    game.load_song(body["name"])
                elif action == "instrument":
                    game.set_instrument(body.get("instrument", "sho"))
                elif action == "start":
                    game.start()
                elif action == "stop":
                    game.stop()
                elif action == "calibrate":
                    game.calibrate()
                elif action == "settings":
                    game.update_settings(body.get("changes", {}), save=bool(body.get("save")))
                elif action == "sim":
                    game.sim_input(body)
                elif action == "foot":
                    game.foot_input(body.get("lane", ""), bool(body.get("down")))
                else:
                    return self._error(f"知らない操作です: {action}", HTTPStatus.NOT_FOUND)
            except (ValueError, KeyError, RuntimeError) as e:
                return self._error(str(e))
            self._json({"ok": True})

    # そのポートが使えないとき(ほかのソフトが使っている・Windows が Hyper-V や WSL 用に予約しているなど。
    # WinError 10013 / 10048)は、次の番号を順に試す。実際の番号は srv.server_address[1]
    last = None
    for p in range(port, port + 30):
        try:
            return _bind(host, p, Handler)
        except OSError as e:
            last = e
            if p == port:
                print(f"ポート {port} は使えないので、ほかの番号を探します({e})")
    raise OSError(f"ポート {port}〜{port + 29} がどれも使えません。--http-port 9000 のように別の番号を指定してください") from last


def _bind(host: str, port: int, Handler) -> ThreadingHTTPServer:
    if host in ("0.0.0.0", "::"):
        # IPv4 と IPv6 の両方で待つ。IPv4 だけだと、Windows で http://localhost/ を開いたとき
        # IPv6(::1)を先に試して 2 秒ほど待たされることがある
        try:
            srv = _DualStackServer(("::", port), Handler)
            srv.daemon_threads = True
            return srv
        except OSError:
            pass
    srv = ThreadingHTTPServer((host, port), Handler)
    srv.daemon_threads = True
    return srv


class _DualStackServer(ThreadingHTTPServer):
    address_family = socket.AF_INET6

    def server_bind(self):
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        super().server_bind()


def serve_in_background(srv: ThreadingHTTPServer):
    threading.Thread(target=srv.serve_forever, daemon=True, name="http").start()
