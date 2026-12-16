"""曲の読み込み: 譜面(.gaku)から、伴奏の音と、ユーザが吹く楽器・鞨鼓の「鳴らすべきもの」の一覧を作る。

ユーザが吹く楽器(笙・竜笛・篳篥のどれか。cfg["instrument"])と鞨鼓は、ユーザが鳴らしたときだけ鳴る
(伴奏には入れず、自動では鳴らさない)。ほかの2つの管は伴奏に入る。

音量の決め方: 全楽器を、吹く楽器と鞨鼓だけ player_gain 倍(既定 4 倍)にして合成したときに、
最大が 0.89 になる倍率 k を求める。伴奏とユーザが鳴らす音は、どちらもこの同じ k で鳴らすので、
ユーザの音は伴奏に対してちょうど player_gain 倍になる(吹く楽器はさらに melody_level 倍。audio.py)。
合成には数秒〜十数秒かかるので、結果を songs/.cache に吹く楽器ごとに保存して次からはすぐ読む。
"""
from __future__ import annotations

import collections
import hashlib
import json
import threading
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from gagaku import instruments, render, score as gscore, synth
from gagaku.live import LiveSho

from . import wind

SR = synth.SR
PEAK = 0.89
SONGS_DIR = Path(__file__).resolve().parent.parent / "songs"
CACHE_DIR = SONGS_DIR / ".cache"
CACHE_VERSION = 5

# 伴奏の合成は一度に1つだけ(同じ曲を何人かが同時に選んでも、合成は1回で、残りは保存したものを読む)
_BUILD_LOCK = threading.Lock()

# ユーザが吹ける楽器(画面に出す順)
PLAYABLE = {"sho": "笙", "ryuteki": "竜笛", "hichiriki": "篳篥"}

# 鞨鼓の譜字 → 踏む足。正(1打)は右足、来(連打)は左足、諸来(両手の連打)は両足
KAKKO_LANES = {"正": ("right",), "片来": ("left",), "来": ("left",), "諸来": ("left", "right")}


@dataclass
class MelodyTarget:
    start: float
    end: float
    chord: str            # 笙は合竹、竜笛・篳篥は譜字(オクターブ違いは「干,」のように ' , を付ける)


@dataclass
class KakkoNote:
    id: int
    t: float
    lane: str
    sym: str
    group: int            # 諸来の左右のように、同じ1打から出たノートは同じ番号


@dataclass
class Chart:
    name: str
    title: str
    mode: str
    tempo: float
    length: float                       # 曲の秒数(最後の音の終わり + 余韻)
    background: np.ndarray              # (N, 2) 伴奏(吹く楽器・鞨鼓以外)
    melody: list[MelodyTarget]          # 吹く楽器の「鳴らすべきもの」
    kakko: list[KakkoNote]
    strokes: dict[str, np.ndarray]      # 鞨鼓の1打の音("left" = 左の桴 / "right" = 右の桴。ステレオ、残響込み)
    live_scale: float                   # リアルタイムの音(LiveSho / LiveWind)に掛ける倍率
    instrument: str = "sho"             # 吹く楽器
    choices: list[str] | None = None    # 傾きで選ぶ譜字(低い順)。笙は None(設定の chords を使う)
    bars: list[float] = field(default_factory=list)   # 小節線の時刻

    def to_json(self) -> dict:
        return {
            "name": self.name, "title": self.title, "mode": self.mode, "tempo": self.tempo,
            "length": self.length, "instrument": self.instrument,
            "melody": [{"start": s.start, "end": s.end, "chord": s.chord} for s in self.melody],
            "kakko": [{"id": n.id, "t": n.t, "lane": n.lane, "sym": n.sym, "group": n.group} for n in self.kakko],
            "bars": self.bars,
        }


def list_songs() -> list[dict]:
    out = []
    for p in sorted(SONGS_DIR.glob("*.gaku")):
        try:
            sc = gscore.parse(p.read_text(encoding="utf-8"))
        except Exception as e:  # 譜面の誤り
            out.append({"name": p.name, "title": f"{p.stem}(読めません: {e})", "ok": False, "parts": []})
            continue
        parts = {e.part for e in sc.events}
        out.append({"name": p.name, "title": sc.title or p.stem, "mode": sc.mode,
                    "ok": bool(parts & set(PLAYABLE)), "parts": sorted(parts & set(PLAYABLE)),
                    "has_kakko": "kakko" in parts})
    return out


def _stereo_reverb(w: np.ndarray, pan: float, reverb: float, irs) -> np.ndarray:
    """render.render と同じ置き方(定位と残響)で、モノラルの1音をステレオにする。"""
    lg, rg = np.cos((pan + 1) * np.pi / 4), np.sin((pan + 1) * np.pi / 4)
    n = len(w) + len(irs[0])
    out = np.zeros((n, 2))
    out[: len(w), 0] = w * lg
    out[: len(w), 1] = w * rg
    if reverb > 0:
        wet = np.stack([synth.convolve_ola(out[:, 0], irs[0]), synth.convolve_ola(out[:, 1], irs[1])], axis=1)[:n]
        out = out * (1 - reverb * 0.5) + wet * reverb
    # 余韻の聞こえない部分を切る
    loud = np.flatnonzero(np.abs(out).max(axis=1) > 1e-4)
    return out[: (loud[-1] + 1 if len(loud) else 1)].astype(np.float32)


# リアルタイムの笙の手移り: 譜面の合成より詰めて、手の動きにすぐ応える。
#   spread: 新しい竹が加わる遅れ(譜面の合成の 1 = 0.02〜0.14 秒 → 0.005〜0.035 秒)
#   attack / release: 加わる竹の立ち上がり・消える竹の消え際(譜面の合成は 0.07 / 0.08 秒)
#   swell: 合竹の頭が弱く、膨らみきるまでの秒数
LIVE_SPREAD = 0.25
LIVE_SWELL = 0.9
LIVE_ATTACK = 0.03
LIVE_RELEASE = 0.04


def make_live(instrument: str, reverb: float = 0.0, block: int = 512, seed: int | None = None):
    """吹く楽器のリアルタイムの音源。"""
    if instrument == "sho":
        return LiveSho(reverb=reverb, block=block, seed=seed, spread=LIVE_SPREAD, swell=LIVE_SWELL,
                       attack=LIVE_ATTACK, release=LIVE_RELEASE)
    return wind.LiveWind(instrument, reverb=reverb, block=block, seed=seed)


def _live_scale(instrument: str, sym: str, mode: str, k: float, gain: float) -> float:
    """リアルタイムの音を、譜面から合成した同じ音 × gain × k と同じ大きさにする倍率。"""
    inst = instruments.INSTRUMENTS[instrument]
    if instrument == "sho":
        w = inst.render_single(sym, 0, 4.0, mode)
    else:
        base, octave = wind.split_label(sym)
        w = inst.render_single(base, octave, 4.0, mode)
    lg, rg = np.cos((inst.pan + 1) * np.pi / 4), np.sin((inst.pan + 1) * np.pi / 4)
    a, b = int(1.0 * SR), int(3.0 * SR)
    target = np.sqrt(np.mean(w[a:b] ** 2) * (lg ** 2 + rg ** 2) / 2) * inst.gain * gain * k
    live = make_live(instrument, reverb=0.0, seed=1)
    live.set_chord(sym, mode)
    out = np.concatenate([live.process(512) for _ in range(int(4 * SR / 512))])
    got = np.sqrt(np.mean(out[a:b] ** 2))
    return float(target / got) if got > 0 else 1.0


def _label(instrument: str, e) -> str:
    """譜面の音 → 鳴らすべき合竹・譜字の名前。"""
    inst = instruments.INSTRUMENTS[instrument]
    sym = inst.canonical(e.symbol) or e.symbol
    if instrument == "sho":
        return sym
    return wind.make_label(sym, e.octave)


def _save_background(path: Path, background: np.ndarray, k: float):
    """伴奏を 16 ビットで保存する(32 ビットの半分の大きさ。音の違いは聞こえない)。"""
    s = float(np.max(np.abs(background))) or 1.0
    pcm = np.round(background / s * 32767).astype(np.int16)
    np.savez(path, pcm=pcm, scale=s, k=k)


def _load_background(path: Path) -> tuple[np.ndarray, float]:
    z = np.load(path)
    return z["pcm"].astype(np.float32) * np.float32(float(z["scale"]) / 32767), float(z["k"])


def _background(sc, parts, user, me, gain, reverb, cache, path, step):
    """伴奏(吹く楽器・鞨鼓を除いた合奏)と倍率 k。保存してあれば読み、なければ合成して保存する。"""
    if cache.exists():
        background, k = _load_background(cache)
        render.render(sc, mute=parts, reverb=0, normalize=False)   # 音の時刻(start_sec など)だけ埋める
        step(0.9)
    else:
        background = render.render(sc, mute=user, reverb=reverb, normalize=False,
                                   progress=lambda f: step(0.5 * f))
        guide = render.render(sc, mute=parts - user, volumes={me: gain, "kakko": gain}, reverb=reverb,
                              normalize=False, progress=lambda f: step(0.5 + 0.4 * f))
        # 合成は線形なので、全楽器の合奏 = 伴奏 + お手本。その最大が PEAK になる倍率
        k = PEAK / max(1e-9, float(np.max(np.abs(background + guide))))
        background = (background * k).astype(np.float32)   # 譜面どおりの吹く楽器・鞨鼓(guide)は鳴らさない
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        others = tuple(f"{path.stem}_{p}_" for p in PLAYABLE if p != me)
        for old in CACHE_DIR.glob(f"{path.stem}_*.npz"):   # この楽器の古いもの(と、前の形式のもの)を消す
            if not old.name.startswith(others):
                old.unlink()
        _save_background(cache, background, k)
    return background, k


def load_chart(name: str, cfg: dict, progress=None) -> Chart:
    path = SONGS_DIR / name
    text = path.read_text(encoding="utf-8")
    gain, reverb = float(cfg["player_gain"]), float(cfg["reverb"])
    me = cfg.get("instrument", "sho")
    if me not in PLAYABLE:
        raise ValueError(f"{me} は吹けません({', '.join(PLAYABLE.values())} のどれか)")
    sc = gscore.parse(text)
    parts = {e.part for e in sc.events}
    if me not in parts:
        raise ValueError(f"{name} には{PLAYABLE[me]}のパートがありません")

    # 合成の数値(synth の調整値)と調弦表(tunings.json)も鍵に含め、音作りや調弦を変えたら作り直す
    tunings = (Path(instruments.__file__).with_name("tunings.json")).read_text(encoding="utf-8")
    key = hashlib.sha1(json.dumps([CACHE_VERSION, text, me, gain, reverb, synth.PARAMS, tunings], sort_keys=True,
                                  ensure_ascii=False).encode()).hexdigest()[:16]
    cache = CACHE_DIR / f"{path.stem}_{me}_{key}.npz"
    step = lambda f: progress and progress(f)

    user = {me, "kakko"}
    with _BUILD_LOCK:
        background, k = _background(sc, parts, user, me, gain, reverb, cache, path, step)

    events = sorted((e for e in sc.events if e.part == me), key=lambda e: e.start_sec)
    targets = [MelodyTarget(e.start_sec, e.end_sec, _label(me, e)) for e in events]
    choices = None
    if me != "sho":   # 曲に出てくる譜字を、低い順に並べて選べるようにする
        choices = sorted({t.chord for t in targets}, key=lambda s: wind.pitch(me, s, sc.mode)[0])
    common = collections.Counter(t.chord for t in targets).most_common(1)[0][0]

    # 鞨鼓: 足を1回踏むと1打だけ鳴る(連打の「来」も、踏んだ回数だけ鳴る)
    kinst = instruments.INSTRUMENTS["kakko"]
    irs = (synth.make_ir(), synth.make_ir())
    strokes = {lane: _stereo_reverb(synth.kakko_hit(right=(lane == "right")) * kinst.gain * gain * k,
                                    kinst.pan, reverb, irs)
               for lane in ("left", "right")}
    notes: list[KakkoNote] = []
    for g, e in enumerate(sorted((e for e in sc.events if e.part == "kakko"), key=lambda e: e.start_sec)):
        for lane in KAKKO_LANES.get(e.symbol, ("right",)):
            notes.append(KakkoNote(len(notes), e.start_sec, lane, e.symbol, g))
    step(0.95)

    conv = gscore.beat_to_sec_fn(sc)
    bars = [float(conv(b0)) for b0, _ in sc.bars()]
    end = max(e.end_sec for e in sc.events)
    chart = Chart(
        name=name, title=sc.title or path.stem, mode=sc.mode, tempo=sc.tempo,
        length=end + 2.0, background=background, melody=targets, kakko=notes,
        strokes=strokes, live_scale=_live_scale(me, "乙" if me == "sho" else common, sc.mode, k, gain),
        instrument=me, choices=choices, bars=bars,
    )
    step(1.0)
    return chart
