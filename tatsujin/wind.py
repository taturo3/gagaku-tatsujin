"""リアルタイムの竜笛・篳篥(単音)。LiveSho と同じ使い方で、合竹の代わりに譜字を鳴らす。

    w = LiveWind("ryuteki")
    w.set_chord("中", "平調")     # 譜字(竜笛の「責夕」、オクターブ違いの「干,」なども可)
    out = w.process(512)          # (512, 2) のステレオ

音色は gagaku.synth の竜笛・篳篥(譜面からまとめて合成するもの)と同じ作りを、1周期の波形表と
ずっと続く息の音で、ブロックごとに作れるようにしたもの。
  - 譜字が替わると、指で移るように音の高さがなめらかに移る(篳篥は塩梅: 上行はいったん沈んでから押し上げる)
  - 吹き始め(onset)は、下からすくい上げて入る。竜笛は息の当たる音(チフ)も鳴る
  - 長く伸ばすと、遅れて小さく揺れ、吹き込むにつれて膨らむ
"""
from __future__ import annotations

import collections

import numpy as np

from gagaku import synth
from gagaku.instruments import INSTRUMENTS, hz
from gagaku.live import BlockConvolver, _soft_clip

SR = synth.SR
TABLE = 2048
NOISE = 1 << 17            # 息の音などの繰り返しの長さ(約 3 秒。スペクトルで作るので継ぎ目なくつながる)
START_TIME = 0.45          # 吹き始めのすくい上げの秒数(譜面の合成より短くして、遅れて聞こえないように)
GLIDE_MAX = 0.1            # 譜字が替わるときに高さが移る秒数の上限(篳篥の塩梅 0.2 秒は、手の動きに遅れて聞こえる)
SWELL_TIME = 1.5           # 吹き込むにつれて膨らみきるまでの秒数
KINDS = ("ryuteki", "hichiriki")


def split_label(label: str) -> tuple[str, int]:
    """「干,」→ ("干", -1)、「中'」→ ("中", 1)。末尾の ' と , でオクターブを表す。"""
    sym = label.rstrip("',")
    tail = label[len(sym):]
    return sym, tail.count("'") - tail.count(",")


def make_label(sym: str, octave: int) -> str:
    return sym + ("'" * octave if octave > 0 else "," * -octave)


def pitch(kind: str, label: str, mode: str = "平調") -> tuple[float, bool]:
    """譜字の (周波数, 責か)。"""
    inst = INSTRUMENTS[kind]
    sym, octave = split_label(label)
    if kind == "ryuteki":
        return inst._pitch(sym, octave, mode)
    return inst._pitch(sym, octave, mode), False


def _table(comps) -> np.ndarray:
    """[(倍音の番号, 振幅, 位相)] から1周期の波形表(補間用に1点余分)を作る。"""
    x = np.arange(TABLE + 1) * (2 * np.pi / TABLE)
    out = np.zeros(TABLE + 1)
    for k, a, p in comps:
        out += a * np.sin(k * x + p)
    return out


def ryuteki_table(high: bool) -> np.ndarray:
    P = synth.RYUTEKI
    h = lambda k: P[f"h{k}"] + (P[f"h{k}_seme"] if high else 0.0)
    t = _table([(1, 1.0, 0.0), (2, h(2), 0.3), (3, h(3), 1.1), (4, h(4), 0.0), (5, h(5), 0.7)])
    return t * (0.85 + 0.15 * high)


def hichiriki_table(f0: float) -> np.ndarray:
    """篳篥: 鼻声のフォルマント → ビリつき(息の強さ 1 のとき)→ 全体のローパス。高さごとに作る。"""
    P = synth.HICHIRIKI
    formant = synth._hichiriki_formant()
    boost = {1: P["boost1"], 2: P["boost2"], 3: P["boost3"]}
    comps = []
    for k in range(1, 30):
        if k * f0 > 10000:
            break
        w = float(np.interp(f0 * k, synth._HICHI_GRID, formant)) * boost.get(k, 1.0)
        comps.append((k, w / k ** P["tilt"], 0.0))
    t = _table(comps)[:TABLE]
    t /= np.max(np.abs(t)) + 1e-9
    drive = P["drive_base"] + P["drive_amp"]
    t = np.tanh(t * drive) / np.tanh(drive)
    spec = np.fft.rfft(t)
    fk = np.arange(len(spec)) * f0
    spec *= 1 / np.sqrt(1 + (fk / P["lowpass_hz"]) ** 4)   # 2次のローパス
    spec[fk > 16000] = 0                                     # 折り返し(エイリアス)を防ぐ
    t = np.fft.irfft(spec, TABLE)
    return np.append(t, t[0])


def glide_time(kind: str) -> float:
    """リアルタイムで譜字が替わるときに、高さが移る秒数。"""
    P = synth.RYUTEKI if kind == "ryuteki" else synth.HICHIRIKI
    return min(P["glide_time"], GLIDE_MAX)


def _glide(kind: str, interval: float) -> np.ndarray:
    """前の音(新しい音から interval セント下)から新しい音へ移る、高さのずれ(セント)のカーブ。"""
    P = synth.RYUTEKI if kind == "ryuteki" else synth.HICHIRIKI
    g = synth._n(glide_time(kind))
    if g < 2 or interval == 0:
        return np.zeros(0)
    x = np.linspace(0, 1, g)
    if kind == "hichiriki":
        if interval > 0:   # 上行: いったん前の音より下げてから押し上げる(塩梅)
            path = -interval - P["anbai_dip"] * np.sin(np.pi * np.clip(x / 0.45, 0, 1)) * (x < 0.45)
            return np.where(x < 0.45, path, -interval * (1 - synth.smoothstep((x - 0.45) / 0.55)))
        return -interval * (1 - synth.smoothstep(x)) - P["down_sink"] * np.sin(   # 下行: 少し沈んで戻る
            np.pi * np.clip((x - 0.5) / 0.5, 0, 1))
    return -interval * (1 - synth.smoothstep(x)) - P["glide_push"] * np.sin(np.pi * x)


class LiveWind:
    """リアルタイムの竜笛・篳篥。set_chord() / silence() / onset() は別スレッドから呼んでよい(次のブロックで反映)。"""

    def __init__(self, kind: str, reverb: float = 0.25, volume: float = 1.0, seed: int | None = None,
                 block: int = 512):
        if kind not in KINDS:
            raise ValueError(f"{kind} はリアルタイムで鳴らせません({', '.join(KINDS)} のどれか)")
        self.kind = kind
        self.P = synth.RYUTEKI if kind == "ryuteki" else synth.HICHIRIKI
        inst = INSTRUMENTS[kind]
        self.pan = (np.cos((inst.pan + 1) * np.pi / 4), np.sin((inst.pan + 1) * np.pi / 4))
        self.reverb = reverb
        self.volume = volume
        self.chord: str | None = None
        self._cmds: collections.deque = collections.deque()
        self._tables: dict = {}
        rng = np.random.default_rng(seed)
        saved, synth._rng = synth._rng, rng   # 息の音を seed で決まるようにする
        try:
            self._noise = self._make_noise()
        finally:
            synth._rng = saved
        self._npos = int(rng.integers(NOISE))
        self._freq = 0.0          # いまの譜字の高さ(Hz)
        self._high = 0.0          # 責(竜笛)。なめらかに替える
        self._high_target = 0.0
        self._table = None
        self._prev_table = None   # 譜字が替わるとき、前の音色から移る
        self._xf = 1.0
        self._phase = 0.0
        self._bend = np.zeros(0)  # これから先の高さのずれ(セント)
        self._chiff = np.zeros(0)
        self._env = 0.0           # 吹いている(1)・止めた(0) の包絡
        self._on = False
        self._age = 0             # いまの譜字になってからのサンプル数(揺れ・膨らみ用)
        self._swell_from = 1.0
        self._t = 0               # 通しのサンプル数(揺れの位相用)
        self._conv = None
        if reverb > 0:
            irs = np.stack([synth.make_ir(), synth.make_ir()])
            lead = min(block, int(np.argmax(np.any(irs != 0, axis=0))))
            self._conv = BlockConvolver(irs[:, lead:], block)

    def _make_noise(self) -> dict:
        P, n = self.P, NOISE
        if self.kind == "ryuteki":
            return {
                "f1": synth.bandpass_noise(n, 1000, 450),      # 基音のまわり(越天楽の音域の中ほど)
                "f2": synth.bandpass_noise(n, 2000, 600),      # 2倍音のまわり
                "hi": synth.bandpass_noise(n, 4500, 2600),     # 高い息の音
                "chiff": synth.bandpass_noise(synth._n(0.05), 2500, 1200) * np.linspace(1, 0, synth._n(0.05)) ** 2,
                "jitter": synth.lowpass_noise(n, 6),
                "shimmer": synth.lowpass_noise(n, 9),
            }
        return {
            "breath": synth.bandpass_noise(n, 2200, 1100) * P["breath"] + synth.lowpass_noise(n, 600) * P["breath_low"],
            "hiss": synth.bandpass_noise(n, 5000, 2000) * P["hiss"],
        }

    # ---- 操作(どのスレッドからでも)

    def set_chord(self, label: str | None, mode: str = "平調", octave: int = 0):
        if label is None:
            self.silence()
            return
        f, high = pitch(self.kind, label, mode)
        f *= 2.0 ** octave
        self.chord = label
        self._cmds.append(("note", f, high))

    def silence(self):
        self.chord = None
        self._cmds.append(("off",))

    def onset(self):
        """吹き始め(握り始め)。下からすくい上げて入り、竜笛は息の当たる音を鳴らす。"""
        self._cmds.append(("onset",))

    # ---- 合成(オーディオスレッド)

    def _table_for(self, f: float, high: bool) -> np.ndarray:
        key = bool(high) if self.kind == "ryuteki" else round(f, 2)
        t = self._tables.get(key)
        if t is None:
            t = self._tables[key] = ryuteki_table(high) if self.kind == "ryuteki" else hichiriki_table(f)
        return t

    def _add_bend(self, curve: np.ndarray):
        if len(curve) == 0:
            return
        L = max(len(curve), len(self._bend))
        b = np.zeros(L)
        b[: len(self._bend)] += self._bend
        b[: len(curve)] += curve
        self._bend = b

    def _swell_level(self) -> float:
        fl = 1 - self.P["swell"]
        return fl + (1 - fl) * float(synth.smoothstep(np.array(min(1.0, self._age / (SWELL_TIME * SR)))))

    def _do_onset(self):
        L = synth._n(START_TIME)
        x = np.linspace(0, 1, L)
        self._bend = np.zeros(0)
        self._add_bend(self.P["start_bend"] * (1 - x) ** self.P["rise_shape"])
        if self.kind == "ryuteki":
            self._chiff = self._noise["chiff"] * self.P["chiff"]
        self._swell_from, self._age = 1 - self.P["swell"], 0

    def _apply(self, cmd):
        if cmd[0] == "off":
            self._on = False
            return
        if cmd[0] == "onset":
            if self._table is not None:
                self._do_onset()
            return
        _, f, high = cmd
        table = self._table_for(f, high)
        first = self._table is None or not self._on and self._env <= 1e-3
        if first:
            self._table, self._prev_table, self._xf = table, None, 1.0
            self._high = float(high)
            self._do_onset()
        elif f != self._freq or table is not self._table:
            self._add_bend(_glide(self.kind, 1200 * np.log2(f / self._freq)))
            self._prev_table, self._table, self._xf = self._table, table, 0.0
            self._swell_from, self._age = self._swell_level(), 0
        self._freq, self._on = f, True
        self._high_target = float(high)

    def process(self, n: int) -> np.ndarray:
        while self._cmds:
            self._apply(self._cmds.popleft())
        P = self.P
        if self._table is None:
            dry = np.zeros(n)
        else:
            idx = (self._npos + np.arange(n)) % NOISE
            self._npos = (self._npos + n) % NOISE
            # 高さ: 譜字の高さ × (移る・すくい上げのずれ + 長い音の揺れ + 息の揺れ)
            cents = np.zeros(n)
            k = min(n, len(self._bend))
            cents[:k] += self._bend[:k]
            self._bend = self._bend[k:]
            age = self._age + np.arange(n)
            depth = np.clip((age / SR - P["vib_delay"]) / 0.6, 0, 1)
            cents += depth * P["vib_depth"] * np.sin(2 * np.pi * P["vib_rate"] * (self._t + np.arange(n)) / SR)
            if self.kind == "ryuteki":
                cents += self._noise["jitter"][idx] * P["jitter_cents"]
            f = self._freq * 2 ** (cents / 1200)
            ph = self._phase + np.cumsum(f) / SR
            self._phase = float(ph[-1] % 1.0)
            ph %= 1.0
            pos = ph * TABLE
            i = pos.astype(int)
            frac = pos - i
            tone = self._table[i] + (self._table[i + 1] - self._table[i]) * frac
            if self._prev_table is not None:   # 前の音色から移る(移る時間と同じ長さで)
                g = max(1, synth._n(glide_time(self.kind)))
                x = np.clip(self._xf + np.arange(n) / g, 0, 1)
                old = self._prev_table[i] + (self._prev_table[i + 1] - self._prev_table[i]) * frac
                tone = old + (tone - old) * x
                self._xf = float(x[-1])
                if self._xf >= 1:
                    self._prev_table = None
            # 包絡: 吹いている間は 1 へ、止めたら 0 へ(立ち上がり・消え際の時間で)
            target = 1.0 if self._on else 0.0
            rate = 1 / synth._n(P["attack"] if self._on else P["release"])
            env = np.clip(self._env + (rate if self._on else -rate) * np.arange(1, n + 1), 0, 1) \
                if self._env != target else np.full(n, target)
            self._env = float(env[-1])
            # 吹き込むにつれて膨らむ(譜字が替わったところから。替わり目はなめらかにつなぐ)
            fl = 1 - P["swell"]
            sw = fl + (1 - fl) * synth.smoothstep(np.clip(age / (SWELL_TIME * SR), 0, 1))
            sw = sw + (self._swell_from - fl) * np.exp(-age / (0.04 * SR))
            if self.kind == "ryuteki":
                hi = self._high + (self._high_target - self._high) * np.clip(np.arange(1, n + 1) / synth._n(0.03), 0, 1)
                self._high = float(hi[-1])
                pulse = 0.55 + 0.45 * (0.5 + 0.5 * np.sin(2 * np.pi * ph - 0.6)) ** 2
                nz = self._noise
                breath = (nz["f1"][idx] * P["breath1"] + nz["f2"][idx] * P["breath2"]
                          + nz["hi"][idx] * (P["breath_hi"] + P["breath_hi_seme"] * hi)) * pulse
                tone = tone * (1 + nz["shimmer"][idx] * P["shimmer"])
                dry = (tone + breath) * sw * env
                c = min(n, len(self._chiff))
                dry[:c] += self._chiff[:c] * env[:c]
                self._chiff = self._chiff[c:]
            else:
                nz = self._noise
                dry = (tone + nz["breath"][idx]) * sw * env + nz["hiss"][idx] * sw * env
            dry *= P["level"] * self.volume
            self._age += n
            self._t += n
        out = np.stack([dry * self.pan[0], dry * self.pan[1]], axis=1)
        if self._conv is not None:
            wet = self._conv.process(dry).T * np.sqrt(0.5)
            out = out * (1 - self.reverb * 0.5) + wet * self.reverb
        return _soft_clip(out).astype(np.float32)
