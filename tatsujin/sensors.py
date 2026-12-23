"""センサーの値を受け取り、合竹・音量・足の踏み込みに変える。

マイコンからは 1 行に 1 組の値が届く。既定の並びは

    角度, 握る力, スイッチ, 左足, 右足        例) 93.5,1820,0,0,2400

で、config.json の "fields" で並びを変えられる。"a=93.5 p=1820 s=0 l=0 r=2400" のような
名前つきの行でもよい(名前は "aliases" で決める)。JSON の行もそのまま読める:

    {"roll":0.63,"force":97.2,"fsrRaw":3111}   ← 笙などのデバイス。roll(-90〜90度)は傾き、force(0〜100)は握る力

"cal"(0度合わせのボタン)と "thr"(足の閾値を決める筐体の可変抵抗)は、届けば使う。
知らない名前の値(fsrRaw など)は、画面の「いまの値」に出すだけで使わない。
"""
from __future__ import annotations

import collections
import math
import re
import threading
import time

from gagaku.live import ChordMapper

_NUM = r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?"
_NUM_RE = re.compile(_NUM)
# a=10 / a:10 / "a":10(JSON)。名前は、"…" で囲まれているか、前が区切りのものだけ
# (行の頭が欠けた `l":0.6` のような、名前の切れ端は読まない)
_NAMED_RE = re.compile(rf"(?:\"([A-Za-z_][A-Za-z_0-9]*)\"|(?<![\w\"])([A-Za-z_][A-Za-z_0-9]*))\s*[:=]\s*({_NUM})")
_TEXT_RE = re.compile(r"[A-Za-z\"{}]")


class LineParser:
    """1 行を {"angle": 93.5, "grip": 1820, ...} にする。読めない行は None。"""

    def __init__(self, fields, aliases=None):
        self.fields = list(fields)
        self.aliases = {k.lower(): v for k, v in (aliases or {}).items()}

    def parse(self, line: str) -> dict[str, float] | None:
        # JSON の行は、{ と } がそろった完全な行だけ使う(シリアルで欠けた行の値を取り違えない)
        if ("{" in line or "}" in line) and not ("{" in line and "}" in line):
            return None
        named = _NAMED_RE.findall(line)
        if named:
            out = {}
            for k1, k2, v in named:
                k = (k1 or k2).lower()
                out[self.aliases.get(k, k)] = float(v)
            return out or None
        if _TEXT_RE.search(line):   # 名前つきの行の切れ端。数字だけを並び順で読むと、別の値を角度などと取り違える
            return None
        nums = _NUM_RE.findall(line)
        if not nums:
            return None
        return {name: float(v) for name, v in zip(self.fields, nums)}


def _norm(v: float, lo: float, hi: float) -> float:
    if hi == lo:
        return 0.0
    return min(1.0, max(0.0, (v - lo) / (hi - lo)))


class InputProcessor:
    """生の値から、演奏に使う状態(合竹・音量・足)を作る。feed() はどのスレッドから呼んでもよい。

    コールバック(すべて feed を呼んだスレッドで呼ばれる):
      on_chord(合竹 or None)   選んでいる合竹が替わったとき
      on_hit(lane, 時刻)       足を踏んだとき(lane は "left" / "right"、時刻は time.perf_counter())
    """

    def __init__(self, cfg: dict, on_chord=None, on_hit=None):
        self.cfg = cfg
        self.on_chord = on_chord
        self.on_hit = on_hit
        self._lock = threading.RLock()
        self.choices: list[str] = list(cfg["chords"])   # 傾きで選ぶもの(笙の合竹、竜笛・篳篥の譜字)
        self.reset_mapper()
        self.raw: dict[str, float] = {}
        self.zero: float | None = None          # 0度合わせした向き(relative のとき)
        self._zero_samples: list[float] = []
        self._window: collections.deque = collections.deque(maxlen=max(1, int(cfg["angle_average"])))
        self.angle: float | None = None         # 針の角度 0〜180(左が 0)
        self.pointed: str | None = None         # 傾きが指している合竹
        self.chord: str | None = None           # 選んでいる合竹(スイッチで固定されることがある)
        self.grip = 0.0                         # 握る力 0〜1
        self.volume = 0.0                       # 笙の音量 0〜1
        self._has_grip = False
        self.switch = False
        self.feet = {"left": False, "right": False}
        self.foot_level = {"left": 0.0, "right": 0.0}
        self._cal_prev = False
        self._commit = False
        self._count = 0
        self.rate = 0.0
        self._rate_t = time.monotonic()

    def reset_mapper(self):
        c = self.cfg
        self.mapper = ChordMapper(self.choices, 0.0, 180.0, smooth=0, hysteresis=c["hysteresis"], hold=c["hold"])

    def set_choices(self, choices):
        """傾きで選ぶものを替える(吹く楽器・曲が替わったとき)。選んでいたものは忘れ、次の値から選び直す。"""
        with self._lock:
            self.choices = list(choices)
            self.reset_mapper()
            self.pointed = None
            self.chord = None

    # ------------------------------------------------------------ 0度合わせ
    def calibrate(self):
        """次に届く angle_average 個の平均を、0度(針の真ん中 = 90度)にする。"""
        with self._lock:
            self.zero = None
            self._zero_samples = []

    @property
    def calibrating(self) -> bool:
        return self.cfg["angle_mode"] == "relative" and self.zero is None

    # ------------------------------------------------------------ 値を受け取る
    def feed(self, values: dict[str, float], now: float | None = None):
        now = time.perf_counter() if now is None else now
        events = []
        with self._lock:
            self.raw.update(values)
            self._count += 1
            if "cal" in values:
                pressed = values["cal"] > 0.5
                if pressed and not self._cal_prev:
                    self.calibrate()
                self._cal_prev = pressed
            if "angle" in values:
                self._feed_angle(values["angle"], now)
            if "switch" in values:
                sw = values["switch"] > 0.5
                if self.cfg["switch_invert"]:
                    sw = not sw
                self._set_switch(sw)
            if "grip" in values:
                self._has_grip = True
                c = self.cfg
                self.grip = _norm(values["grip"], c["grip_min"], c["grip_max"])
            if "force" in values:   # 握る力を 0〜force_max(既定 100)で送るデバイス
                self._has_grip = True
                self.grip = _norm(values["force"], 0.0, self.cfg["force_max"])
            self._update_volume()
            for lane in ("left", "right"):
                if lane in values:
                    if self._feed_foot(lane, values[lane]):
                        events.append(lane)
            chord_changed = self._select()
        if chord_changed is not False and self.on_chord:
            self.on_chord(self.chord)
        for lane in events:
            if self.on_hit:
                self.on_hit(lane, now)

    def _feed_angle(self, raw: float, now: float):
        c = self.cfg
        if c["angle_mode"] == "absolute":
            meter = raw
        else:
            if self.zero is None:   # 0度を決めているあいだは合竹を替えない
                self._zero_samples.append(raw)
                if len(self._zero_samples) >= max(1, int(c["angle_average"])):
                    self.zero = sum(self._zero_samples) / len(self._zero_samples)
                    self._window.clear()
                return
            rel = (raw - self.zero + 180) % 360 - 180   # 359度→1度 のような折り返しも +2度として扱う
            meter = 90 + rel
        if c["angle_invert"]:
            meter = 180 - meter
        meter = min(180.0, max(0.0, meter))
        self._window.append(meter)
        self.angle = sum(self._window) / len(self._window)
        self.mapper.update(self.angle, now)
        if self.mapper.index is not None:
            self.pointed = self.mapper.chords[self.mapper.index]

    def _set_switch(self, sw: bool):
        mode = self.cfg["switch_mode"]
        if mode == "commit" and sw and not self.switch:
            self._commit = True
        self.switch = sw

    def _select(self):
        """スイッチの決まりに従って、選んでいる合竹を決める。替わったら新しい合竹、替わらなければ False。"""
        mode = self.cfg["switch_mode"]
        new = self.chord
        if mode == "sustain":   # 選ぶ合竹は傾きどおり(音を伸ばすのは game.py が鳴らすときにする)
            new = self.pointed
        elif mode == "hold":
            if not self.switch:
                new = self.pointed
        elif mode == "commit":
            if self._commit or self.chord is None:
                new = self.pointed
                self._commit = False
        else:
            new = self.pointed
        if new != self.chord:
            self.chord = new
            return new
        return False

    def _update_volume(self):
        c = self.cfg
        if not self._has_grip:   # 握る力のセンサーがないときは、いつも鳴らす
            self.volume = 1.0
            return
        dz = c["grip_deadzone"]
        g = self.grip
        self.volume = 0.0 if g < dz else ((g - dz) / (1 - dz)) ** c["grip_curve"]

    def _foot_threshold(self) -> float:
        c = self.cfg
        if c["thr_from_device"] and "thr" in self.raw:
            return max(0.02, _norm(self.raw["thr"], c["foot_min"], c["foot_max"]))
        return c["foot_threshold"]

    def _feed_foot(self, lane: str, raw: float) -> bool:
        c = self.cfg
        level = _norm(raw, c["foot_min"], c["foot_max"])
        self.foot_level[lane] = level
        thr = self._foot_threshold()
        was = self.feet[lane]
        if not was and level >= thr:
            self.feet[lane] = True
            return True
        if was and level < thr * 0.7:
            self.feet[lane] = False
        return False

    # ------------------------------------------------------------ 画面用
    def snapshot(self) -> dict:
        with self._lock:
            t = time.monotonic()
            if t - self._rate_t >= 1.0:
                self.rate = self._count / (t - self._rate_t)
                self._count, self._rate_t = 0, t
            return {
                "angle": self.angle, "pointed": self.pointed, "chord": self.chord,
                "grip": self.grip, "volume": self.volume, "has_grip": self._has_grip,
                "switch": self.switch, "feet": dict(self.feet), "foot_level": dict(self.foot_level),
                "foot_threshold": self._foot_threshold(), "calibrating": self.calibrating,
                "raw": dict(self.raw), "rate": round(self.rate, 1),
            }


# ================================================================ マイコンとのやりとり

class SerialLink:
    """シリアルから 1 行ずつ読み、on_line(行) を呼ぶ。切れたら 1 秒ごとにつなぎ直す。send() で筐体へ書く。"""

    PREFER = ("usb", "cp210", "ch340", "ch910", "uart", "esp", "arduino", "silicon labs", "wch")

    def __init__(self, port: str, baud: int, on_line):
        self.port = port
        self.baud = baud
        self.on_line = on_line
        self.status = "接続していません"
        self.connected = False
        self._ser = None
        self._wlock = threading.Lock()
        self._running = True
        threading.Thread(target=self._run, daemon=True, name="serial").start()

    @classmethod
    def find_port(cls) -> str | None:
        from serial.tools import list_ports  # type: ignore
        ports = [p for p in list_ports.comports() if "bluetooth" not in (p.description or "").lower()]
        for p in ports:
            text = f"{p.description} {p.manufacturer or ''}".lower()
            if any(k in text for k in cls.PREFER):
                return p.device
        return ports[0].device if ports else None

    def _run(self):
        try:
            import serial  # type: ignore
        except ImportError:
            self.status = "pyserial がありません (pip install pyserial)"
            return
        while self._running:
            port = self.port if self.port and self.port != "auto" else self.find_port()
            if port is None:
                self.status = "シリアルポートが見つかりません(マイコンをつないでください)"
                time.sleep(1.0)
                continue
            try:
                with serial.Serial(port, self.baud, timeout=0.2) as ser:
                    self._ser, self.connected = ser, True
                    self.status = f"{port} 接続中"
                    pending = b""   # 改行がまだ来ていない行の頭(readline は待ちきれないと途中で返すので、つなげる)
                    while self._running:
                        raw = ser.readline()
                        if not raw:
                            continue
                        if not raw.endswith(b"\n"):
                            pending = (pending + raw)[-4096:]
                            continue
                        line, pending = pending + raw, b""
                        self.on_line(line.decode("utf-8", errors="ignore").strip())
            except Exception as e:  # 抜けた・開けないなど
                self.status = f"{port} に接続できません(1秒ごとにつなぎ直します): {e}"
            finally:
                self._ser, self.connected = None, False
            time.sleep(1.0)

    def send(self, text: str):
        ser = self._ser
        if ser is None:
            return
        try:
            with self._wlock:
                ser.write((text + "\n").encode("ascii", errors="ignore"))
        except Exception:
            pass

    def stop(self):
        self._running = False


class SimSource:
    """センサーの代わり(--sim)。画面のキー操作で値を変え、100Hz で processor に流す。"""

    def __init__(self, processor: InputProcessor, cfg: dict):
        self.p = processor
        self.cfg = cfg
        self.status = "シミュレーション(キーボードで操作)"
        self.connected = True
        self.values = {"angle": 90.0, "grip": 0.0, "switch": 0.0, "left": 0.0, "right": 0.0}
        self._lock = threading.Lock()
        self._running = True
        threading.Thread(target=self._run, daemon=True, name="sim").start()

    def _raw(self) -> dict:
        c, v = self.cfg, self.values
        meter = v["angle"]
        if c["angle_invert"]:
            meter = 180 - meter
        angle = meter if c["angle_mode"] == "absolute" else meter - 90 + (self.p.zero or 0.0)
        span = lambda lo, hi, x: lo + (hi - lo) * x
        return {
            "angle": angle + 0.3 * math.sin(time.monotonic() * 7),   # センサーらしい小さな揺れ
            "grip": span(c["grip_min"], c["grip_max"], v["grip"]),
            "switch": float(bool(v["switch"]) != bool(c["switch_invert"])),
            "left": span(c["foot_min"], c["foot_max"], v["left"]),
            "right": span(c["foot_min"], c["foot_max"], v["right"]),
        }

    def set(self, **kw):
        with self._lock:
            for k, val in kw.items():
                if k in self.values and val is not None:
                    self.values[k] = float(val)
            raw = self._raw()
        self.p.feed(raw)   # 足を踏んだ瞬間をすぐ伝える

    def _run(self):
        while self._running:
            with self._lock:
                raw = self._raw()
            self.p.feed(raw)
            time.sleep(0.01)

    def send(self, text: str):
        pass

    def stop(self):
        self._running = False
