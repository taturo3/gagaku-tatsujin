"""音: 伴奏と、ユーザが吹く楽器(笙・竜笛・篳篥)・鞨鼓の打音を1本のステレオに混ぜてスピーカーへ出す。
演奏の時計も持つ。

吹く楽器と鞨鼓は、ユーザの操作(握る・踏む)でしか鳴らない。
"""
from __future__ import annotations

import collections
import threading
import time

import numpy as np

from gagaku import synth
from gagaku.live import _soft_clip

from .song import make_live

SR = synth.SR


class AudioEngine:
    def __init__(self, cfg: dict):
        import sounddevice as sd  # type: ignore

        self.cfg = cfg
        self.instrument = "sho"
        self.voice = self._make_voice("sho")   # 吹く楽器のリアルタイムの音源(LiveSho / LiveWind)
        self.live_scale = 1.0         # 曲ごとに決まる(Chart.live_scale)
        self.sho_volume = 0.0         # 吹く楽器の音量 0〜1(握る力から)
        self._sho_gain = 0.0          # いま掛けている倍率(ブロックの中でなめらかに近づける)
        self.chart = None
        self.playing = False
        self.pos = 0                  # 曲の頭からのサンプル数(カウントイン中は負)
        self._start_cmd = None
        self.generation = 0           # 何回目の開始まで時計に反映したか
        self._voices: list[list] = []  # [波形, 次に読む位置]
        self._new_voices: collections.deque = collections.deque()
        self._block_pos = 0
        self._block_wall = time.perf_counter()
        self.peak = 0.0
        self._lock = threading.Lock()
        dev = cfg["device"]
        if isinstance(dev, str) and dev.isdigit():
            dev = int(dev)
        self.stream = sd.OutputStream(samplerate=SR, channels=2, dtype="float32",
                                      blocksize=int(cfg["blocksize"]), latency="low", device=dev,
                                      callback=self._callback)
        self.stream.start()

    # ------------------------------------------------------------ 操作(どのスレッドからでも)
    def _make_voice(self, instrument: str):
        return make_live(instrument, reverb=float(self.cfg["reverb"]), block=int(self.cfg["blocksize"]))

    def set_chart(self, chart):
        voice = self._make_voice(chart.instrument) if chart.instrument != self.instrument else None
        with self._lock:
            self.playing = False
            self.chart = chart
            self.live_scale = chart.live_scale
            if voice is not None:   # 吹く楽器が替わった
                self.voice.silence()
                self.voice, self.instrument = voice, chart.instrument

    def start(self, count_in: float) -> int:
        """曲の頭から流し始める。返す番号と self.generation が同じになったら、時計が頭に戻っている。

        (時計はオーディオスレッドが次のブロックで戻すので、それまでの time は前の演奏の続きのまま)
        """
        gen = self._requested = getattr(self, "_requested", 0) + 1
        self._start_cmd = (gen, -int(count_in * SR))
        return gen

    def stop(self):
        self._start_cmd = None
        self.playing = False

    def trigger(self, wave: np.ndarray):
        self._new_voices.append(wave)

    def set_chord(self, chord, mode):
        """吹く楽器の合竹(笙)か譜字(竜笛・篳篥)。None なら止める。"""
        if chord is None:
            self.voice.silence()
        else:
            self.voice.set_chord(chord, mode)

    @property
    def latency(self) -> float:
        lat = self.stream.latency
        return float(lat[1] if isinstance(lat, (tuple, list)) else lat)

    def time_at(self, wall: float) -> float:
        """wall(time.perf_counter())の瞬間に耳に届いている、曲の頭からの秒数。"""
        return self._block_pos / SR + (wall - self._block_wall) - self.latency

    @property
    def time(self) -> float:
        return self.time_at(time.perf_counter())

    # ------------------------------------------------------------ オーディオスレッド
    def _callback(self, outdata, frames, time_info, status):
        try:
            cmd = self._start_cmd
            if cmd is not None:
                self._start_cmd = None
                self.pos = cmd[1]
                self.playing = True
            self._block_pos, self._block_wall = self.pos, time.perf_counter()
            if cmd is not None:
                self.generation = cmd[0]   # 時計を戻してから知らせる
            voice = self.voice
            g1 = self.sho_volume * self.live_scale * float(self.cfg["melody_level"])
            if self._sho_gain <= 1e-6 < g1 and hasattr(voice, "onset"):
                voice.onset()          # 吹き始め(竜笛・篳篥は下からすくい上げて入る)
            out = voice.process(frames).astype(np.float64)
            ramp = np.linspace(self._sho_gain, g1, frames, endpoint=False)
            out *= ramp[:, None]
            self._sho_gain = g1
            chart = self.chart
            if self.playing and chart is not None:
                p = self.pos
                n = len(chart.background)
                a, b = max(p, 0), min(p + frames, n)
                if b > a:
                    o = a - p
                    out[o : o + (b - a)] += chart.background[a:b] * float(self.cfg["background_volume"])
                self.pos = p + frames
            while self._new_voices:
                self._voices.append([self._new_voices.popleft(), 0])
            alive = []
            for v in self._voices:
                w, i = v
                k = min(frames, len(w) - i)
                out[:k] += w[i : i + k]
                v[1] = i + k
                if v[1] < len(w):
                    alive.append(v)
            self._voices = alive
            self.peak = max(self.peak * 0.9, float(np.max(np.abs(out))) if frames else 0.0)
            outdata[:] = _soft_clip(out, 0.9).astype(np.float32)
        except Exception:  # オーディオスレッドで落ちると音が止まるので、無音で続ける
            outdata.fill(0)

    def close(self):
        self.voice.silence()
        time.sleep(0.2)
        self.stream.stop()
        self.stream.close()
