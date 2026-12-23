"""演奏のまとめ役: センサー → 音、譜面との照合と採点、筐体への指令、画面へ渡す状態。

状態の流れ:
    loading(曲を準備中) → ready ─開始→ countin → playing → result
                              └─自由演奏の開始→ free ─終了→ ready
"""
from __future__ import annotations

import bisect
import collections
import threading
import time

from . import config as config_mod
from .audio import AudioEngine
from .sensors import InputProcessor, LineParser, SerialLink, SimSource
from .song import PLAYABLE, Chart, list_songs, load_chart

GRADES = ("優", "良", "不可")


class Game:
    def __init__(self, cfg: dict, sim: bool = False):
        self.cfg = cfg
        self.sim = sim
        self.mode = "game"               # game / free
        self.state = "loading"
        self.progress = 0.0
        self.error: str | None = None
        self.chart: Chart | None = None
        self.result: dict | None = None
        self._lock = threading.RLock()
        self._sounding = None            # 吹く楽器にいま鳴らさせている合竹・譜字(持ち替えの間は、選んでいるものと違うことがある)
        self.sho_volume = 0.0            # 吹く楽器にいま鳴らさせている音量(持ち替えの間は、握る力より大きいことがある)
        self._load_seq = 0
        self._held_volume = None         # 持ち替えの間に保っている音量(間の外では None)
        self._switches: list = []        # 持ち替えの間 (始まり, 終わり, 次の合竹)
        self._switch_starts: list[float] = []
        self.engine = AudioEngine(cfg)
        self.parser = LineParser(cfg["fields"], cfg["aliases"])
        self.proc = InputProcessor(cfg, on_chord=self._on_chord, on_hit=self._on_hit)
        if sim:
            self.link = SimSource(self.proc, cfg)
        else:
            self.link = SerialLink(cfg["port"], int(cfg["baud"]), self._on_line)
        self._reset_scores()
        self._last_vol_sent = -1
        self._last_vol_t = 0.0
        self._running = True
        threading.Thread(target=self._loop, daemon=True, name="game").start()
        self.load_song(cfg["song"])

    # ================================================================ 曲
    def load_song(self, name: str, instrument: str | None = None):
        """曲を読み込む。instrument を渡すと、吹く楽器も替える(読み込めたときだけ替わる)。"""
        instrument = instrument or self.cfg["instrument"]
        with self._lock:
            self.stop()
            self.state, self.progress, self.error = "loading", 0.0, None
            self._load_seq += 1
            seq = self._load_seq

        def work():
            try:
                chart = load_chart(name, dict(self.cfg, instrument=instrument),
                                   progress=lambda f: setattr(self, "progress", f))
            except Exception as e:  # 譜面の誤り・その楽器のパートがないなど
                with self._lock:
                    if seq == self._load_seq:
                        self.error = f"{name} を読み込めません: {e}"
                        self.state = "ready" if self.chart else "error"
                return
            with self._lock:
                if seq != self._load_seq:   # 読み込んでいる間に、別の曲・楽器が選ばれた
                    return
                self.chart = chart
                self.cfg["song"], self.cfg["instrument"] = name, instrument
                self.engine.set_chart(chart)
                self._index_chart()
                self.proc.set_choices(self.choices())
                self._sounding = None     # 音源が替わったかもしれないので、次に鳴らし直す
                self.state = "ready"

        threading.Thread(target=work, daemon=True, name="load").start()

    def set_instrument(self, instrument: str):
        if instrument not in PLAYABLE:
            raise ValueError(f"吹ける楽器は {', '.join(PLAYABLE)} です")
        name = self.chart.name if self.chart else self.cfg["song"]
        self.load_song(name, instrument)

    def choices(self) -> list[str]:
        """傾きで選ぶもの: 笙は設定の合竹、竜笛・篳篥は曲に出てくる譜字(低い順)。"""
        ch = self.chart
        if ch is not None and ch.choices is not None:
            return list(ch.choices)
        return list(self.cfg["chords"])

    def _index_chart(self):
        ch = self.chart
        self._starts = [s.start for s in ch.melody]
        # 持ち替えの間: 合竹が替わる前の switch_gap 秒(前の合竹の長さの半分まで)。楽譜ではその合竹を
        # そこで打ち切って(cut)空白にし、その間は照合せず、直前に鳴らしていた合竹を鳴らし続ける
        gap = max(0.0, float(self.cfg["switch_gap"])) if self.cfg["switch_gap_enabled"] else 0.0
        self._cuts = [s.end for s in ch.melody]
        self._switches = []
        for i in range(1, len(ch.melody)):
            a, b = ch.melody[i - 1], ch.melody[i]
            if gap <= 0 or a.chord == b.chord:
                continue
            s0 = max(b.start - gap, (a.start + a.end) / 2)
            if s0 < b.start:
                self._cuts[i - 1] = min(a.end, s0)
                self._switches.append((s0, b.start, b))
        self._switch_starts = [w[0] for w in self._switches]
        self._lane_notes = {lane: [n for n in ch.kakko if n.lane == lane] for lane in ("left", "right")}
        self._lane_times = {lane: [n.t for n in ns] for lane, ns in self._lane_notes.items()}

    # ================================================================ 開始・停止
    def set_mode(self, mode: str):
        if mode not in ("game", "free"):
            raise ValueError("mode は game か free です")
        with self._lock:
            self.stop()
            self.mode = mode

    def start(self):
        with self._lock:
            if self.state in ("loading", "error"):
                raise RuntimeError("曲を準備しています")
            self.stop()
            self._reset_scores()
            self.result = None
            if self.mode == "game":
                self._gen = self.engine.start(float(self.cfg["count_in"]))
                self.state = "countin"
            else:
                self.state = "free"
            self._send("G,1")

    def stop(self):
        with self._lock:
            if self.state in ("countin", "playing", "free"):
                self.engine.stop()
                self.state = "ready"
                self._send("G,0")

    def _finish(self):
        self.engine.stop()
        r = self.score()
        self.result = r
        self.state = "result"
        self._send("G,0")
        self._send(f"R,{r['points']}")

    # ================================================================ 採点
    def _reset_scores(self):
        self.judged_time = 0.0       # 笙: 照合した秒数(演奏時間)
        self.match_time = 0.0        # そのうち合竹が合っていた秒数(一致時間)
        self.note_grade: dict[int, str] = {}
        self.counts = collections.Counter()
        self.judgments: collections.deque = collections.deque(maxlen=40)
        self._seq = 0
        self._last_t = None
        self.matching = False

    def score(self) -> dict:
        ch = self.chart
        total = len(ch.kakko) if ch else 0
        ok = self.counts["優"] + self.counts["良"]
        m = self.match_time / self.judged_time if self.judged_time > 0 else 0.0
        h = ok / total if total else None
        points = round(100 * ((m + h) / 2 if h is not None else m))
        return {"points": points, "match": m, "match_time": self.match_time, "judged_time": self.judged_time,
                "hits": ok, "total": total, "counts": {g: self.counts[g] for g in GRADES}}

    def _judge(self, note, grade: str, t: float):
        self.note_grade[note.id] = grade
        self.counts[grade] += 1
        self._seq += 1
        self.judgments.append({"seq": self._seq, "id": note.id, "lane": note.lane, "grade": grade,
                               "dt": None if grade == "不可" else round(t - note.t, 3)})

    # ================================================================ 入力
    def _on_line(self, line: str):
        vals = self.parser.parse(line)
        if vals:
            self.proc.feed(vals)

    def _on_chord(self, chord):
        choices = self.proc.choices
        self._send(f"C,{choices.index(chord) if chord in choices else -1}")
        self._sync_sho()

    def _sync_sho(self, holding: bool | None = None):
        """選んでいる合竹を笙に鳴らさせる。ただし持ち替えの間は、その前に鳴らしていた合竹のままにする
        (手を回す途中の合竹を鳴らさない)。間が終わると、そのとき選んでいる合竹に替わる。"""
        with self._lock:
            if self._holding() if holding is None else holding:
                return
            chord = self.proc.chord
            if chord != self._sounding:
                self._sounding = chord
                self.engine.set_chord(chord, self.chart.mode if self.chart else "平調")

    def _apply_volume(self, holding: bool):
        """握る力から笙の音量を決める。持ち替えの間は、手を離しても(握りを弱めても)離す前の音量を保つ:
        間に入る直前の音量と、間の中で握った一番大きい音量のうち大きいほう。間が終わると握る力どおりに戻る。"""
        vol = self.proc.volume
        if holding:
            if self._held_volume is None:
                self._held_volume = self.sho_volume   # 間に入る直前に鳴っていた大きさ
            vol = self._held_volume = max(vol, self._held_volume)
        else:
            self._held_volume = None
        self.sho_volume = vol
        self.engine.sho_volume = vol

    def _holding(self) -> bool:
        """いま鳴っている音を保つか: スイッチで音を伸ばしている間と、持ち替えの間。"""
        if self.cfg["switch_mode"] == "sustain" and self.proc.switch:
            return True
        return (self.mode == "game" and self.chart is not None and self._clock_ready()
                and self.switch_at(self.engine.time) is not None)

    def _on_hit(self, lane: str, wall: float):
        """足を踏んだ: 踏んだ側の桴で1打だけ鳴らし、ゲーム中なら譜面と照らし合わせる。"""
        self._send("K," + ("L" if lane == "left" else "R"))
        ch = self.chart
        if ch is None:
            return
        self.engine.trigger(ch.strokes[lane])
        with self._lock:
            if self.mode != "game" or not self._clock_ready():
                return
            t = self.engine.time_at(wall) - float(self.cfg["input_latency_ms"]) / 1000
            note = self._nearest(lane, t)
            if note is not None:
                dt = abs(t - note.t)
                self._judge(note, "優" if dt <= self.cfg["great_window"] else "良", t)
            else:   # 近くにノートがない(連打の続きなど)。数えない
                self._seq += 1
                self.judgments.append({"seq": self._seq, "id": None, "lane": lane, "grade": "空", "dt": None})

    def _nearest(self, lane: str, t: float):
        times, notes = self._lane_times[lane], self._lane_notes[lane]
        win = float(self.cfg["good_window"])
        i = bisect.bisect_left(times, t - win)
        best = None
        while i < len(times) and times[i] <= t + win:
            n = notes[i]
            if n.id not in self.note_grade and (best is None or abs(n.t - t) < abs(best.t - t)):
                best = n
            i += 1
        return best

    # ================================================================ 毎フレームの処理
    def _loop(self):
        while self._running:
            try:
                self._tick()
            except Exception as e:  # 1回の失敗で止めない
                self.error = f"内部エラー: {e}"
            time.sleep(0.01)

    def _tick(self):
        with self._lock:
            holding = self._holding()
            self._sync_sho(holding)      # 持ち替えの間が終わったら、選んでいる合竹へ
            self._apply_volume(holding)
        self._send_volume()
        with self._lock:
            ch = self.chart
            if ch is None or not self._clock_ready():
                self.matching = False
                return
            t = self.engine.time
            if self.state == "countin" and t >= 0:
                self.state = "playing"
            last = self._last_t
            self._last_t = t
            if last is not None and t > 0:
                dt = min(max(t - last, 0.0), 0.1)
                tg = self.target_at(t)
                self.matching = bool(tg and self._sounding == tg.chord and self.sho_volume > 0)
                if tg is not None and t >= tg.start + float(self.cfg["grace"]):
                    self.judged_time += dt
                    if self.matching:
                        self.match_time += dt
            # 通り過ぎた鞨鼓は「不可」
            win = float(self.cfg["good_window"])
            for n in ch.kakko:
                if n.t + win < t and n.id not in self.note_grade:
                    self._judge(n, "不可", t)
            if t >= ch.length:
                self._finish()

    def _clock_ready(self) -> bool:
        """演奏中で、しかも時計がこの演奏の頭に戻っている(オーディオスレッドが開始を反映した)。"""
        return self.state in ("countin", "playing") and self.engine.generation == getattr(self, "_gen", -1)

    def target_at(self, t: float):
        """t に鳴らすべき合竹。持ち替えの間(楽譜の空白)と休みは None。"""
        ch = self.chart
        i = bisect.bisect_right(self._starts, t) - 1
        if i >= 0 and self._cuts[i] > t:
            return ch.melody[i]
        return None

    def switch_at(self, t: float):
        """t を含む持ち替えの間 (始まり, 終わり, 次の合竹)。なければ None。"""
        i = bisect.bisect_right(self._switch_starts, t) - 1
        if i >= 0 and t < self._switches[i][1]:
            return self._switches[i]
        return None

    def next_target(self, t: float):
        """いまの合竹と違う、次に鳴らす合竹。"""
        ch = self.chart
        cur = self.target_at(t)
        i = bisect.bisect_right(self._starts, t)
        while i < len(ch.melody):
            s = ch.melody[i]
            if cur is None or s.chord != cur.chord or s.start > cur.end + 1e-6:
                return s
            i += 1
        return None

    # ================================================================ 筐体への指令
    def _send(self, text: str):
        if self.cfg["send_commands"]:
            self.link.send(text)

    def _send_volume(self):
        v = round(self.sho_volume * 100)
        now = time.monotonic()
        if abs(v - self._last_vol_sent) >= 3 and now - self._last_vol_t >= 0.1:
            self._last_vol_sent, self._last_vol_t = v, now
            self._send(f"V,{v}")

    # ================================================================ 設定
    def calibrate(self):
        self.proc.calibrate()

    def update_settings(self, changes: dict, save: bool = False) -> dict:
        unknown = set(changes) - set(config_mod.DEFAULTS)
        if unknown:
            raise ValueError(f"知らない設定です: {', '.join(sorted(unknown))}")
        changes = dict(changes)
        instrument = changes.pop("instrument", None)
        if instrument is not None and instrument != self.cfg["instrument"]:
            self.set_instrument(instrument)   # 曲を読み直してから替わる
        reload_song = False
        with self._lock:
            for k, v in changes.items():
                old, d = self.cfg[k], config_mod.DEFAULTS[k]
                if isinstance(d, bool):
                    v = bool(v)
                elif isinstance(d, float):
                    v = float(v)
                elif isinstance(d, int):
                    v = int(v)
                self.cfg[k] = v
                if k in ("player_gain", "reverb") and v != old:
                    reload_song = True
            if "chords" in changes:
                self.proc.set_choices(self.choices())
            elif {"hysteresis", "hold"} & set(changes):
                self.proc.reset_mapper()
            if {"switch_gap", "switch_gap_enabled"} & set(changes) and self.chart is not None:
                self._index_chart()
        if save:
            config_mod.save(self.cfg)
        if reload_song and self.chart is not None:
            self.load_song(self.chart.name)
        return self.cfg

    def sim_input(self, values: dict):
        if not isinstance(self.link, SimSource):
            raise RuntimeError("シミュレーションではありません(--sim で起動してください)")
        self.link.set(**values)

    def foot_input(self, lane: str, down: bool):
        """画面のキー(F / J)やクリックで鞨鼓を打つ。足のデバイスがまだないときの代わり。"""
        if lane not in ("left", "right"):
            raise ValueError("lane は left か right です")
        if isinstance(self.link, SimSource):
            self.link.set(**{lane: 1.0 if down else 0.0})
            return
        c = self.cfg
        self.proc.feed({lane: c["foot_max"] if down else c["foot_min"]})

    # ================================================================ 画面へ渡す状態
    def snapshot(self) -> dict:
        with self._lock:
            ch = self.chart
            t = None
            target = nxt = switch = None
            if ch is not None and self._clock_ready():
                t = self.engine.time
                tg = self.target_at(t)
                nx = self.next_target(t)
                sw = self.switch_at(t) if self.mode == "game" else None
                target = tg and {"chord": tg.chord, "start": tg.start, "end": tg.end}
                nxt = nx and {"chord": nx.chord, "start": nx.start}
                switch = sw and {"to": sw[2].chord, "start": sw[0], "end": sw[1]}
            elif ch is not None and self.state in ("ready", "result") and self.mode == "game" and ch.melody:
                nxt = {"chord": ch.melody[0].chord, "start": ch.melody[0].start}
            sc = self.score() if ch is not None else None
            return {
                "state": self.state, "mode": self.mode, "progress": round(self.progress, 3),
                "error": self.error, "t": t, "song": ch and {"name": ch.name, "title": ch.title, "length": ch.length},
                "input": self.proc.snapshot(), "target": target, "next": nxt, "matching": self.matching,
                "switch": switch, "sounding": self._sounding, "sho_volume": round(self.sho_volume, 3),
                "instrument": {"key": self.cfg["instrument"], "name": PLAYABLE[self.cfg["instrument"]]},
                "instruments": [{"key": k, "name": v} for k, v in PLAYABLE.items()],
                "choices": self.proc.choices,
                "stats": sc, "result": self.result, "judgments": list(self.judgments),
                "link": {"status": self.link.status, "connected": self.link.connected, "sim": self.sim},
                "settings": {k: self.cfg[k] for k in (
                    "switch_mode", "angle_invert", "angle_mode", "grip_min", "grip_max", "grip_deadzone",
                    "foot_min", "foot_max", "foot_threshold", "background_volume", "melody_level",
                    "player_gain", "input_latency_ms", "chords", "switch_gap", "switch_gap_enabled")},
                "peak": round(self.engine.peak, 3),
            }

    def chart_json(self) -> dict | None:
        """画面に渡す譜面。吹く楽器の合竹・譜字ごとに、楽譜で打ち切る時刻 cut(この後が持ち替えの間)をつける。"""
        with self._lock:
            ch = self.chart
            if ch is None:
                return None
            j = ch.to_json()
            for s, cut in zip(j["melody"], self._cuts):
                s["cut"] = cut
            return j

    def songs(self):
        return list_songs()

    def close(self):
        self._running = False
        self.link.stop()
        self.engine.close()
