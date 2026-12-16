"""各自の端末で演奏するための素材を作って配る(曲 × 吹く楽器ごと)。

各端末のブラウザは、ここから受け取った素材で、自分の演奏を自分の端末だけで鳴らす
(判定・得点もブラウザで行う。サーバーは誰の演奏にも関わらないので、何人で演奏しても競合しない)。

    譜面        chart_json()      吹く楽器の合竹・譜字、鞨鼓の打つ時刻、小節線、傾きで選ぶもの
    伴奏        background_wav()  吹く楽器・鞨鼓を除いた合奏(16 ビット WAV)
    音源の素材  voice_bin()       リアルタイムの笙・竜笛・篳篥の波形表・息の音、鞨鼓の1打、残響

voice_bin() の形式: 先頭 4 バイト(リトルエンディアンの uint32)が JSON の長さ N、続く N バイトが JSON、
その後ろに float32 の配列が並ぶ。JSON の "arrays" に、名前 → [始まり(要素の番号), 長さ] がある。
"""
from __future__ import annotations

import copy
import io
import json
import struct
import threading
import wave

import numpy as np

from gagaku import instruments, synth
from gagaku.live import LEVEL, TABLE_SIZE, _pipe_table, chord_pipes
from gagaku.instruments import SHO_PIPES, hz

from . import wind
from .song import LIVE_ATTACK, LIVE_RELEASE, LIVE_SPREAD, LIVE_SWELL, PLAYABLE, list_songs, load_chart

SR = synth.SR


class Entry:
    def __init__(self):
        self.state = "loading"      # loading / ready / error
        self.progress = 0.0
        self.error: str | None = None
        self.chart: dict | None = None
        self.wav: bytes | None = None
        self.voice: bytes | None = None


class AssetStore:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self._entries: dict[tuple[str, str], Entry] = {}
        self._lock = threading.Lock()

    def get(self, song: str, instrument: str) -> Entry:
        """素材を返す。まだなければ作り始める(state が ready になるまで待つ)。"""
        if instrument not in PLAYABLE:
            raise ValueError(f"吹ける楽器は {', '.join(PLAYABLE)} です")
        if song not in {s["name"] for s in list_songs()}:
            raise ValueError(f"曲 {song} がありません")
        key = (song, instrument)
        with self._lock:
            e = self._entries.get(key)
            if e is None or e.state == "error":
                e = self._entries[key] = Entry()
                threading.Thread(target=self._build, args=(key, e), daemon=True, name="assets").start()
            return e

    def _build(self, key, e: Entry):
        song, instrument = key
        try:
            cfg = copy.deepcopy(self.cfg)
            cfg["instrument"] = instrument
            ch = load_chart(song, cfg, progress=lambda f: setattr(e, "progress", 0.9 * f))
            j = ch.to_json()
            j["choices"] = ch.choices if ch.choices is not None else list(cfg["chords"])
            e.wav = background_wav(ch.background)
            e.voice = voice_bin(ch, cfg)
            e.chart = j
            e.progress, e.state = 1.0, "ready"
        except Exception as ex:  # 譜面の誤り・その楽器のパートがないなど
            e.error, e.state = f"{song} を読み込めません: {ex}", "error"


def background_wav(bg: np.ndarray) -> bytes:
    pcm = np.round(np.clip(bg, -1, 1) * 32767).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


class _Bundle:
    def __init__(self):
        self.arrays: dict[str, list[int]] = {}
        self._parts: list[np.ndarray] = []
        self._n = 0

    def add(self, name: str, a) -> str:
        a = np.asarray(a, dtype="<f4").ravel()
        self.arrays[name] = [self._n, len(a)]
        self._parts.append(a)
        self._n += len(a)
        return name

    def pack(self, meta: dict) -> bytes:
        meta = dict(meta, arrays=self.arrays)
        head = json.dumps(meta, ensure_ascii=False).encode("utf-8")
        head += b" " * (-len(head) % 4)   # float32 の並びを 4 バイト境界にそろえる
        body = np.concatenate(self._parts) if self._parts else np.zeros(0, "<f4")
        return struct.pack("<I", len(head)) + head + body.astype("<f4").tobytes()


def voice_bin(ch, cfg: dict) -> bytes:
    b = _Bundle()
    me = ch.instrument
    for lane in ("left", "right"):   # 鞨鼓の1打(ステレオ、残響込み)
        b.add(f"stroke_{lane}_l", ch.strokes[lane][:, 0])
        b.add(f"stroke_{lane}_r", ch.strokes[lane][:, 1])
    irs = [synth.make_ir(), synth.make_ir()]
    lead = int(np.argmax(np.any(np.stack(irs) != 0, axis=0)))   # LiveSho と同じく、冒頭の無音は除く
    b.add("ir_l", irs[0][lead:])
    b.add("ir_r", irs[1][lead:])
    meta = {"instrument": me, "mode": ch.mode, "sr": SR, "live_scale": ch.live_scale,
            "reverb": float(cfg["reverb"])}
    if me == "sho":
        pipes = {}
        for p, note in SHO_PIPES.items():
            pipes[p] = {"freq": hz(note, 0), "table": b.add(f"pipe_{p}", _pipe_table(p, 0))}
        chords = {}
        for c in cfg["chords"]:
            try:
                chords[c] = [p for p, _ in chord_pipes(c, ch.mode)]
            except ValueError:
                pass
        meta.update(kind="sho", table_size=TABLE_SIZE, level=LEVEL, swell=LIVE_SWELL, spread=LIVE_SPREAD,
                    params=dict(synth.SHO, attack=LIVE_ATTACK, release=LIVE_RELEASE), pipes=pipes, chords=chords)
    else:
        lw = wind.LiveWind(me, reverb=0.0, seed=7)
        notes = {}
        tables = {}
        for label in ch.choices:
            f, high = wind.pitch(me, label, ch.mode)
            key = ("high" if high else "low") if me == "ryuteki" else label
            if key not in tables:
                tables[key] = b.add(f"table_{key}", lw._table_for(f, high))
            notes[label] = {"freq": f, "high": bool(high), "table": tables[key]}
        noise = {k: b.add(f"noise_{k}", v) for k, v in lw._noise.items()}
        inst = instruments.INSTRUMENTS[me]
        meta.update(kind=me, table_size=wind.TABLE, params=dict(lw.P, glide_time=wind.glide_time(me)), notes=notes, noise=noise,
                    noise_len=wind.NOISE, start_time=wind.START_TIME, swell_time=wind.SWELL_TIME,
                    pan=[float(np.cos((inst.pan + 1) * np.pi / 4)), float(np.sin((inst.pan + 1) * np.pi / 4))])
    return b.pack(meta)
