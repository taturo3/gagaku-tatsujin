"""numpy だけで動くシンセサイザ(加算合成・モード合成ベースの近似)。

管楽器はフレーズ単位で合成する(音と音を途切れさせず、塩梅や手移りでつなぐため)。
"""
from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache

import numpy as np

SR = 44100
_rng = np.random.default_rng(12345)


def _n(sec: float) -> int:
    return max(1, int(round(sec * SR)))


def _t(n: int) -> np.ndarray:
    return np.arange(n) / SR


def smoothstep(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, 0, 1)
    return x * x * (3 - 2 * x)


def moving_average(x: np.ndarray, k: int) -> np.ndarray:
    """長さを保つ移動平均(累積和で計算するので窓が長くても速い)。"""
    if k <= 1:
        return x
    pad = np.concatenate([np.full(k // 2, x[0]), x, np.full(k - k // 2 - 1, x[-1])])
    c = np.cumsum(np.concatenate([[0.0], pad]))
    return (c[k:] - c[:-k]) / k


def env_asr(n: int, attack: float, release: float) -> np.ndarray:
    e = np.ones(n)
    a = min(_n(attack), n // 2)
    r = min(_n(release), n // 2)
    if a > 0:
        e[:a] = np.linspace(0, 1, a) ** 1.5
    if r > 0:
        e[-r:] *= np.linspace(1, 0, r) ** 1.5
    return e


def _spectral_noise(n: int, shape) -> np.ndarray:
    nfft = 1 << max(1, int(np.ceil(np.log2(max(n, 2)))))
    spec = np.fft.rfft(_rng.standard_normal(nfft))
    f = np.fft.rfftfreq(nfft, 1 / SR)
    out = np.fft.irfft(spec * shape(f), nfft)[:n]
    m = np.max(np.abs(out))
    return out / m if m > 0 else out


def bandpass_noise(n: int, center: float, width: float) -> np.ndarray:
    return _spectral_noise(n, lambda f: np.exp(-0.5 * ((f - center) / width) ** 2))


def lowpass_noise(n: int, cutoff: float) -> np.ndarray:
    return _spectral_noise(n, lambda f: 1 / (1 + (f / cutoff) ** 2))


def lowpass(x: np.ndarray, cutoff: float, order: int = 2) -> np.ndarray:
    """周波数領域の緩やかなローパス(高域の耳障りな成分を抑える)。"""
    n = len(x)
    nfft = 1 << int(np.ceil(np.log2(max(n, 2))))
    f = np.fft.rfftfreq(nfft, 1 / SR)
    h = 1 / np.sqrt(1 + (f / cutoff) ** (2 * order))
    return np.fft.irfft(np.fft.rfft(x, nfft) * h, nfft)[:n]


def resonate(x: np.ndarray, peaks, dry: float = 1.0, tail: float = 0.25) -> np.ndarray:
    """胴の共鳴。peaks = [(中心周波数, Q, ゲイン), ...] を周波数領域で掛ける。"""
    n = len(x)
    nfft = 1 << int(np.ceil(np.log2(n + _n(tail))))
    f = np.fft.rfftfreq(nfft, 1 / SR)
    h = np.full(len(f), dry, dtype=complex)
    for fc, q, g in peaks:
        # 2次共振のおおよその伝達関数(位相つき)
        h += g / (1 + 1j * q * (f / fc - fc / np.maximum(f, 1e-3)))
    y = np.fft.irfft(np.fft.rfft(x, nfft) * h, nfft)[:n]
    return y


# ================================================================ 音作りの調整値
# 楽器ごとの音色の数値。tools/sound_lab.py から実行中に書き換えて試聴できる
# (値を書き換えると次に合成する音から反映される)。

SHO = {
    "duty": 0.32,           # リードが開いている時間の割合。倍音の谷の位置が変わる(0.5 で偶数倍音が消える)
    "tilt": 0.75,           # 高次倍音の減り方。大きいほど暗い
    "rolloff_hz": 5500.0,   # これより上の倍音を丸める
    "max_hz": 11000.0,      # これより上の倍音は作らない
    "fund_boost": 1.35,     # 基音の強さ(共鳴管で支えられる)
    "detune_cents": 4.0,    # 竹ごとの狂いの幅(±セント)。合竹のうなりになる
    "drift_depth": 0.0007,  # 息圧による音高のごく遅い揺れの深さ(比)
    "drift_rate_min": 0.2,  # その揺れの速さ(Hz)の範囲
    "drift_rate_max": 0.5,  # (上限)
    # 以下は instruments.Sho.render_part で使う
    "attack_first": 0.22,   # フレーズ頭の立ち上がり(秒)
    "attack": 0.07,         # 手移りで加わる竹の立ち上がり(秒)
    "release": 0.08,        # 竹が消えるまで(秒)
    "finger_min": 0.02,     # 手移りで指が加わる遅れ(拍)の範囲
    "finger_max": 0.14,     # (上限)
    "release_lag": 0.10,    # 離す指の遅れの最大(拍)
    "breath_floor": 0.72,   # 合竹の頭の息の弱さ(1 で膨らみなし)
    "sen_level": 0.5,       # 最も高い竹「千」(F#6)の音量(倍)。実演では八(E6)よりかなり控えめに聞こえる
    "level": 0.085,         # 音量
}

HICHIRIKI = {
    "start_bend": -170.0,   # 出だしに下からすくい上げる深さ(セント)
    "start_time": 0.8,      # そのすくい上げの時間(秒)
    "rise_shape": 2.0,      # すくい上げの形。大きいほど初めに速く上がり、目標の近くでゆっくり寄る
    "glide_time": 0.20,     # 音から音へ移る時間(秒)
    "anbai_dip": 45.0,      # 上行の塩梅で、いったん前の音より下げる深さ(セント)
    "down_sink": 25.0,      # 下行で少し沈む深さ(セント)
    "scoop": -130.0,        # 同じ譜字を吹き直すときのすくい上げ(セント)
    "scoop_time": 0.4,      # そのすくい上げの時間(秒)
    "creep": 45.0,          # 長い音を低めに当て、伸ばしながらゆっくり押し上げる幅(セント)
    "creep_min": 2.0,       # この秒数より長い音だけ押し上げる
    "vib_depth": 5.0,       # 長い音の揺れ(セント)
    "vib_rate": 4.6,        # 揺れの速さ(Hz)
    "vib_delay": 0.45,      # 揺れ始めるまで(秒)
    "swell": 0.2,           # 長い音が吹き込むにつれて膨らむ量
    "tilt": 0.65,           # 高次倍音の減り方。大きいほど暗い
    "boost1": 1.7,          # 基音の持ち上げ(音の高さを聞き取りやすく)
    "boost2": 1.5,          # 2倍音の持ち上げ
    "boost3": 1.2,          # 3倍音の持ち上げ
    "formant1_hz": 1200.0,  # 鼻声のフォルマント1
    "formant1_width": 380.0, # フォルマント1の幅(Hz)
    "formant1_gain": 1.0,   # フォルマント1の強さ
    "formant2_hz": 2700.0,  # フォルマント2
    "formant2_width": 600.0, # フォルマント2の幅(Hz)
    "formant2_gain": 0.7,   # フォルマント2の強さ
    "formant_rolloff_hz": 5000.0, # これより上の倍音を弱める
    "drive_base": 0.8,      # ビリつき(歪み)。強さ = drive_base + drive_amp × 息の強さ
    "drive_amp": 1.4,       # 息の強さで増すビリつき
    "breath": 0.11,         # 息の音(2.2kHz 付近)
    "breath_low": 0.045,    # 低い息の音
    "hiss": 0.035,          # ローパスを通さない息のかすれ
    "lowpass_hz": 3800.0,   # 全体のローパス
    "attack": 0.035,        # フレーズの立ち上がり(秒)
    "release": 0.09,        # フレーズの消え際(秒)
    "level": 0.36,          # 音量
}

RYUTEKI = {
    "start_bend": -190.0,   # 出だしのすくい上げ(セント)。息を入れながら下から長く押し上げる
    "start_time": 1.1,      # そのすくい上げの時間(秒)
    "rise_shape": 2.0,      # すくい上げの形。大きいほど初めに速く上がり、目標の近くでゆっくり寄る
    "glide_time": 0.05,     # 音から音へ移る時間(秒)
    "glide_push": 12.0,     # 移るときのわずかな押し上げ(セント)
    "scoop": -120.0,        # 同じ譜字を吹き直すときのすくい上げ(セント)
    "scoop_time": 0.45,     # そのすくい上げの時間(秒)
    "creep": 20.0,          # 長い音を低めに当て、伸ばしながらゆっくり押し上げる幅(セント)
    "creep_min": 2.5,       # この秒数より長い音だけ押し上げる
    "vib_depth": 7.0,       # 長い音の揺れ(セント)
    "vib_rate": 5.4,        # 揺れの速さ(Hz)
    "vib_delay": 0.45,      # 揺れ始めるまで(秒)
    "swell": 0.2,           # 長い音が吹き込むにつれて膨らむ量
    "jitter_cents": 4.0,    # 息の不規則な音高の揺れ(セント)
    "shimmer": 0.10,        # 息の不規則な音量の揺れ
    "h2": 0.38,             # 2〜5倍音(和)
    "h3": 0.20,             # 3倍音(和)
    "h4": 0.08,             # 4倍音(和)
    "h5": 0.04,             # 5倍音(和)
    "h2_seme": 0.30,        # 責で足す2〜5倍音
    "h3_seme": 0.25,        # 責で足す3倍音
    "h4_seme": 0.10,        # 責で足す4倍音
    "h5_seme": 0.06,        # 責で足す5倍音
    "breath1": 0.48,        # 基音のまわりの息の音
    "breath2": 0.20,        # 2倍音のまわりの息の音
    "breath_hi": 0.20,      # 高い息の音(4.5kHz 付近)
    "breath_hi_seme": 0.12, # 責で足す高い息の音
    "chiff": 0.35,          # 出だしの息の当たる音
    "chiff_again": 0.25,    # 吹き直しの息の当たる音
    "attack": 0.05,         # フレーズの立ち上がり(秒)
    "release": 0.08,        # フレーズの消え際(秒)
    "level": 0.27,          # 音量
}

BIWA = {
    "decay": 0.55,          # 余韻の長さ(秒)
    "hf_damp": 0.32,        # 高次倍音ほど早く消える度合い
    "brightness": 0.48,     # 明るさ
    "pos": 0.09,            # 撥で弾く位置(弦長の比)
    "inharm": 0.0003,       # 弦の硬さによる倍音のずれ
    "pitch_drop": 22.0,     # 弾いた直後の音高の高さ(セント)
    "drop_time": 0.05,      # その高さが落ち着くまで(秒)
    "tail": 1.5,            # 二段減衰の後半の長さ(倍)
    "sawari": 1.6,          # さわりのビリつき
    "hit": 0.8,             # 撥が撥面を打つ音
    "pluck": 0.9,           # 撥が弦をはじく音
    "body": 1.0,            # 胴鳴りの強さ(倍)
    "body_dry": 0.8,        # 胴を通さない音の割合
}

KOTO = {
    "decay": 2.8,           # 余韻の長さ(秒)
    "hf_damp": 0.45,        # 高次倍音ほど早く消える度合い
    "brightness": 0.40,     # 明るさ
    "pos": 0.14,            # 爪で弾く位置(弦長の比)
    "inharm": 0.0001,       # 弦の硬さによる倍音のずれ
    "pitch_drop": 10.0,     # 弾いた直後の音高の高さ(セント)
    "drop_time": 0.05,      # その高さが落ち着くまで(秒)
    "tail": 2.5,            # 二段減衰の後半の長さ(倍)
    "click": 0.15,          # 爪の当たる音
    "body": 1.0,            # 胴鳴りの強さ(倍)
    "body_dry": 0.85,       # 胴を通さない音の割合
}

KAKKO = {
    "freq_right": 640.0,    # 右の革の高さ(Hz)
    "freq_left": 590.0,     # 左の革の高さ(Hz)
    "glide": 60.0,          # 打った直後の音高の上ずり(Hz)
    "decay": 0.045,         # 響きの長さ(秒)
    "stick": 0.8,           # 桴の当たる音
    "skin": 0.4,            # 革の擦れる音
}

TAIKO = {
    "freq": 62.0,           # 百(強打)の高さ(Hz)
    "glide": 14.0,          # 打った直後の音高の上ずり(Hz)
    "decay": 1.6,           # 百の響きの長さ(秒)
    "freq_weak": 66.0,      # 図(軽い前打)
    "glide_weak": 8.0,      # 図の上ずり(Hz)
    "decay_weak": 0.9,      # 図の響きの長さ(秒)
    "thump": 0.6,           # 桴が当たる低い音
    "thump_hz": 280.0,      # その低い音の帯域(Hz)
}

SHOKO = {
    "pitch": 1.0,           # 高さ(倍)
    "decay": 1.0,           # 響きの長さ(倍)
    "beat": 1.003,          # うなりを作る、分かれたモードの周波数比
    "strike": 2.0,          # 桴の当たる音
}

PARAMS = {"sho": SHO, "hichiriki": HICHIRIKI, "ryuteki": RYUTEKI, "biwa": BIWA, "koto": KOTO,
          "kakko": KAKKO, "shoko": SHOKO, "taiko": TAIKO}
DEFAULTS = {k: dict(v) for k, v in PARAMS.items()}


# ================================================================ 笙

def sho_harmonics(f0: float) -> list[tuple[int, float]]:
    """笙の竹1本の倍音 [(次数, 振幅), ...]。フリーリードの脈動波形(奇数・偶数倍音とも豊富、高域まで伸びる)。"""
    P = SHO
    out = []
    for k in range(1, 40):
        fk = f0 * k
        if fk > P["max_hz"]:
            break
        amp = abs(np.sin(np.pi * k * P["duty"])) / k ** P["tilt"]
        amp *= 1 / (1 + (fk / P["rolloff_hz"]) ** 2)      # 高域の丸み
        amp *= P["fund_boost"] if k == 1 else 1.0          # 共鳴管で基音が支えられる
        out.append((k, amp))
    return out


def sho_pipe(freq: float, length: float, attack: float, release: float) -> np.ndarray:
    """笙の竹1本。"""
    P = SHO
    n = _n(length)
    t = _t(n)
    f0 = freq * 2 ** (_rng.uniform(-P["detune_cents"], P["detune_cents"]) / 1200)  # 竹ごとのわずかな狂い → うなり
    # 息圧によるごく遅い揺れ(笙はビブラートを掛けない)
    drift = 1 + P["drift_depth"] * np.sin(
        2 * np.pi * _rng.uniform(P["drift_rate_min"], P["drift_rate_max"]) * t + _rng.uniform(0, 6))
    phase = 2 * np.pi * f0 * np.cumsum(drift) / SR + _rng.uniform(0, 2 * np.pi)
    out = np.zeros(n)
    for k, amp in sho_harmonics(f0):
        out += amp * np.sin(k * phase)
    return out * env_asr(n, attack, release)


# ================================================================ 管楽器(フレーズ合成)

@dataclass
class PhraseNote:
    t0: float          # フレーズ先頭からの秒
    t1: float
    freq: float
    high: bool = False  # 竜笛の責など
    dip: float = 0.0      # 音頭でいったん沈めてから立ち上げる深さ(セント)。篳篥のメリなど
    sink_in: float = 0.0  # 前の音との境目で、なめらかに沈み込ませる深さ(セント)
    settle: float = 0.0   # 音頭は高めに当たり、顎を引いて(メリ)正しい高さへ抑え込む幅(セント)
    fall: float = 0.0     # 吹き終わり・伸ばす途中で顎を引いて落とす深さ(セント)。竜笛の夕など


def _rise(length: int, span: int, depth: float, shape: float) -> np.ndarray:
    """音頭のすくい上げ: depth セント下から、初めは速く、目標の近くではゆっくり寄る(長さ span のカーブ)。

    音が短くて length を取れないときは、音の 8 割に縮め、深さも浅くする(途中で途切れないように)。
    """
    out = np.zeros(max(0, span))
    if depth == 0 or length < 2 or span < 2:
        return out
    L = max(2, min(length, int(span * 0.8)))
    x = np.linspace(0, 1, L)
    out[:L] = depth * np.sqrt(L / length) * (1 - x) ** shape
    return out


def _phrase_curves(notes, *, start_bend, start_time, glide_time, kind):
    """フレーズ全体の 周波数カーブ・音量カーブ を作る。"""
    P = HICHIRIKI if kind == "hichiriki" else RYUTEKI
    total = notes[-1].t1
    n = _n(total)
    t = _t(n)
    f = np.empty(n)
    amp = np.ones(n)
    bounds = []
    for nt in notes:
        a, b = _n(nt.t0) if nt.t0 > 0 else 0, min(n, _n(nt.t1))
        f[a:b] = nt.freq
        bounds.append((a, b))
    f[bounds[-1][1]:] = notes[-1].freq
    cents = np.zeros(n)

    # 出だしの塩梅: 1音近く下から入り、息で押し上げて目標に寄せる(サイレンのように上がる)
    a0, b0 = bounds[0]
    cents[a0:b0] += _rise(_n(start_time), b0 - a0, start_bend, P["rise_shape"])

    for i in range(1, len(notes)):
        prev, cur = notes[i - 1], notes[i]
        a, b = bounds[i]
        span = b - a
        if prev.freq == cur.freq:
            # 同じ譜字が続くときは、いったん息を止めて吹き直す(切れ目をはっきり)。
            # 前の音の終わりを短く消して無音を挟み、次の音は下からすくい上げて入る
            # (篳篥は塩梅で大きく、竜笛は小さく。竜笛の息の当たる音は ryuteki_phrase で足す)。
            pa, pb = bounds[i - 1]
            prev_span = pb - pa
            fo = max(1, min(_n(0.025), prev_span // 6))   # フェードアウト
            gap = max(1, min(_n(0.040), prev_span // 5))  # 無音
            fi = max(1, min(_n(0.045), span // 4))        # 吹き直しの立ち上がり
            s0 = max(0, a - gap - fo)
            amp[s0:a - gap] *= np.linspace(1, 0, a - gap - s0) ** 1.5
            amp[a - gap:a] = 0
            amp[a:a + fi] *= np.linspace(0, 1, fi) ** 1.2
            cents[a:b] += _rise(_n(P["scoop_time"]), span, P["scoop"], P["rise_shape"])
            continue
        g = min(_n(glide_time), int(span * 0.6))
        if g < 2:
            continue
        x = np.linspace(0, 1, g)
        interval = 1200 * np.log2(cur.freq / prev.freq)  # 目標から見た前の音のずれ = -interval
        if kind == "hichiriki":
            if interval > 0:
                # 上行: いったん前の音より下げてから押し上げる(塩梅)
                path = -interval - P["anbai_dip"] * np.sin(np.pi * np.clip(x / 0.45, 0, 1)) * (x < 0.45)
                path = np.where(x < 0.45, path, -interval * (1 - smoothstep((x - 0.45) / 0.55)))
            else:
                # 下行: なめらかに下りて少し沈み、戻る
                path = -interval * (1 - smoothstep(x)) - P["down_sink"] * np.sin(
                    np.pi * np.clip((x - 0.5) / 0.5, 0, 1))
        else:
            # 竜笛: 指の動きによる速い移行 + わずかな押し上げ
            path = -interval * (1 - smoothstep(x)) - P["glide_push"] * np.sin(np.pi * x)
        cents[a:a + g] += path

    # メリの装飾: 音頭で口元を緩めて沈めてから立ち上げる / 前の音との境目で沈み込む
    for i, (nt, (a, b)) in enumerate(zip(notes, bounds)):
        span = b - a
        if nt.dip and span > 2:
            L = max(2, min(_n(0.22), int(span * 0.6)))
            x = np.linspace(0, 1, L)
            cents[a:a + L] -= nt.dip * np.sin(np.pi * x ** 0.6)   # 早めに底へ沈み、ゆっくり戻る
        if nt.sink_in and i > 0:
            pa, pb = bounds[i - 1]
            L = min(_n(0.12), (pb - pa) // 3, span // 3)
            if L > 1:
                cents[a - L:a + L] -= nt.sink_in * np.sin(np.pi * np.linspace(0, 1, 2 * L))
        if nt.settle and span > 2:
            L = max(2, min(_n(0.16), int(span * 0.5)))
            cents[a:a + L] += nt.settle * (1 - smoothstep(np.linspace(0, 1, L)))
        if nt.fall and span > 2:
            if i == len(notes) - 1:
                # 吹き終わり: 滑り台状に落とす
                L = max(2, min(_n(0.30), int(span * 0.4)))
                cents[b - L:b] -= nt.fall * smoothstep(np.linspace(0, 1, L)) ** 1.5
            else:
                # 伸ばす途中: 階段状に2段で落とし、次の音へはその低さから移る
                s1, s2 = a + int(span * 0.55), a + int(span * 0.78)
                st = max(2, min(_n(0.04), (s2 - s1) // 2))
                for s in (s1, s2):
                    cents[s:s + st] -= nt.fall / 2 * smoothstep(np.linspace(0, 1, st))
                    cents[s + st:b] -= nt.fall / 2
                na, nb = bounds[i + 1]
                L = max(2, min(_n(0.10), (nb - na) // 2))
                cents[na:na + L] -= nt.fall * (1 - smoothstep(np.linspace(0, 1, L)))

    # 長い音にのみ、遅れて小さな揺れ
    for (a, b) in bounds:
        span = b - a
        if span > _n(0.7):
            tt = np.arange(span) / SR
            depth = np.clip((tt - P["vib_delay"]) / 0.6, 0, 1)
            cents[a:b] += depth * P["vib_depth"] * np.sin(2 * np.pi * P["vib_rate"] * tt)
            # 長い音は吹き込むにつれて膨らむ(雅楽の管の特徴)
            amp[a:b] *= (1 - P["swell"]) + P["swell"] * smoothstep(tt / min(1.5, span / SR))
        if P["creep"] and span > _n(P["creep_min"]):
            # 長い音は低めに当て、伸ばしながら息でゆっくり押し上げていく(音の 85% までに着く)
            L = int(span * 0.85)
            cents[a:a + L] -= P["creep"] * (1 - smoothstep(np.linspace(0, 1, L)))
    f = f * 2 ** (cents / 1200)
    return t, f, amp, bounds


_HICHI_GRID = np.linspace(0, SR / 2, 2206)


def _hichiriki_formant() -> np.ndarray:
    """篳篥の太い管の鼻声: 1.2kHz / 2.7kHz 付近のフォルマント(低次倍音は控えめ)。"""
    P, g = HICHIRIKI, _HICHI_GRID
    return (1 + P["formant1_gain"] * np.exp(-0.5 * ((g - P["formant1_hz"]) / P["formant1_width"]) ** 2)
            + P["formant2_gain"] * np.exp(-0.5 * ((g - P["formant2_hz"]) / P["formant2_width"]) ** 2)
            ) / (1 + (g / P["formant_rolloff_hz"]) ** 2)


def hichiriki_phrase(notes: list[PhraseNote]) -> np.ndarray:
    """篳篥: 大きく、鼻にかかった、ビリつくダブルリード。音と音を塩梅でつなぐ。"""
    P = HICHIRIKI
    t, f, amp, _ = _phrase_curves(notes, start_bend=P["start_bend"], start_time=P["start_time"],
                                   glide_time=P["glide_time"], kind="hichiriki")
    n = len(t)
    phase = 2 * np.pi * np.cumsum(f) / SR
    tone = np.zeros(n)
    fmin = min(nt.freq for nt in notes)
    formant = _hichiriki_formant()
    # 音の高さが聞き取りやすいよう、基音を最も強くする(2倍音もやや支える)
    low_boost = {1: P["boost1"], 2: P["boost2"], 3: P["boost3"]}
    for k in range(1, 30):
        if k * fmin > 10000:
            break
        w = np.interp(f * k, _HICHI_GRID, formant)
        w = w * low_boost.get(k, 1.0)
        tone += w / k ** P["tilt"] * np.sin(k * phase)
    tone /= np.max(np.abs(tone)) + 1e-9
    # 強く吹くほど明るくビリつく
    drive = P["drive_base"] + P["drive_amp"] * amp   # 歪ませすぎると基音が埋もれるので控えめに
    tone = np.tanh(tone * drive) / np.tanh(drive)
    breath = bandpass_noise(n, 2200, 1100) * P["breath"] + lowpass_noise(n, 600) * P["breath_low"]
    env = env_asr(n, P["attack"], P["release"])
    out = lowpass((tone + breath) * amp * env, P["lowpass_hz"], order=2)
    # ローパスを通さない息のかすれ(リードに当たる息の音)
    out += bandpass_noise(n, 5000, 2000) * P["hiss"] * amp * env
    return out * P["level"]


def ryuteki_phrase(notes: list[PhraseNote]) -> np.ndarray:
    """竜笛: 息の多い鋭い横笛。責は倍音と息音が増す。"""
    P = RYUTEKI
    t, f, amp, bounds = _phrase_curves(notes, start_bend=P["start_bend"], start_time=P["start_time"],
                                        glide_time=P["glide_time"], kind="ryuteki")
    n = len(t)
    phase = 2 * np.pi * np.cumsum(f) / SR
    high = np.zeros(n)
    for nt, (a, b) in zip(notes, bounds):
        high[a:b] = 1.0 if nt.high else 0.0
    high[bounds[-1][1]:] = high[bounds[-1][1] - 1] if bounds[-1][1] > 0 else 0
    # 責の切り替わりをなめらかに
    high = moving_average(high, _n(0.03))
    # 息は一定ではないので、音の高さと大きさをわずかに不規則に揺らす(澄みすぎた電子音にしない)
    phase = phase + 2 * np.pi * np.cumsum(f * (2 ** (lowpass_noise(n, 6) * P["jitter_cents"] / 1200) - 1)) / SR
    shimmer = 1 + lowpass_noise(n, 9) * P["shimmer"]
    h2 = P["h2"] + P["h2_seme"] * high
    h3 = P["h3"] + P["h3_seme"] * high
    h4 = P["h4"] + P["h4_seme"] * high
    h5 = P["h5"] + P["h5_seme"] * high
    tone = (np.sin(phase) + h2 * np.sin(2 * phase + 0.3) + h3 * np.sin(3 * phase + 1.1)
            + h4 * np.sin(4 * phase) + h5 * np.sin(5 * phase + 0.7))
    mean_f = float(np.mean([nt.freq for nt in notes]))
    # 歌口に当たる息の乱れは管の振動に合わせて脈打つので、息音を音の周期で揺らして音と溶け合わせる
    pulse = 0.55 + 0.45 * (0.5 + 0.5 * np.sin(phase - 0.6)) ** 2
    breath = (bandpass_noise(n, mean_f, mean_f * 0.45) * P["breath1"]
              + bandpass_noise(n, 2 * mean_f, mean_f * 0.6) * P["breath2"]
              + bandpass_noise(n, 4500, 2600) * (P["breath_hi"] + P["breath_hi_seme"] * high)) * pulse
    # 出だしの「チフ」(息の当たる音)
    m = min(n, _n(0.05))
    chiff = np.zeros(n)
    chiff[:m] = bandpass_noise(m, 2500, 1200) * np.linspace(1, 0, m) ** 2 * P["chiff"]
    # 同じ譜字を吹き直すところにも、少し弱いチフを入れる
    for i in range(1, len(notes)):
        if notes[i].freq == notes[i - 1].freq:
            a = bounds[i][0]
            k = min(_n(0.04), n - a)
            if k > 1:
                chiff[a:a + k] += bandpass_noise(k, 2500, 1200) * np.linspace(1, 0, k) ** 2 * P["chiff_again"]
    env = env_asr(n, P["attack"], P["release"])
    out = (tone * (0.85 + 0.15 * high) * shimmer + breath) * amp * env + chiff
    return out * P["level"]


# ================================================================ 撥弦楽器

def string_tone(
    freq: float,
    length: float,
    *,
    decay: float,
    hf_damp: float,
    brightness: float,
    pos: float,
    inharm: float = 0.0002,
    pitch_drop: float = 15.0,
    drop_time: float = 0.06,
    tail: float = 2.5,
) -> np.ndarray:
    """モード合成による弦の音。高次倍音ほど早く減衰し、撥/爪で強く弾いた直後は音高がわずかに高い。"""
    n = _n(length)
    t = _t(n)
    m = 2 ** (pitch_drop * np.exp(-t / drop_time) / 1200)
    cum = np.cumsum(m) / SR
    out = np.zeros(n)
    for k in range(1, 36):
        fk = k * freq * np.sqrt(1 + inharm * k * k)
        if fk > SR / 2.3:
            break
        a = abs(np.sin(np.pi * k * pos)) / k ** (1.5 - brightness)
        if a < 1e-4:
            continue
        tau = decay / (1 + hf_damp * (k - 1) ** 1.3)
        ph = _rng.uniform(0, 2 * np.pi)
        m_k = min(n, _n(tau * tail * 7))  # 聞こえなくなるまでの区間だけ計算する
        tk, ck = t[:m_k], cum[:m_k]
        # 2つの偏波(わずかに周波数が違う) → 自然なゆらぎと二段減衰
        out[:m_k] += a * (0.7 * np.exp(-tk / tau) * np.sin(2 * np.pi * fk * ck + ph)
                          + 0.3 * np.exp(-tk / (tau * tail)) * np.sin(2 * np.pi * fk * 1.0006 * ck + ph))
    out *= env_asr(n, 0.0015, 0.06)
    p = np.max(np.abs(out))
    return out / p if p > 0 else out


BIWA_BODY = [(110, 3.5, 1.4), (230, 4.5, 1.1), (410, 5.0, 0.7), (850, 4.0, 0.35)]
KOTO_BODY = [(150, 3.0, 0.9), (320, 4.0, 0.8), (640, 5.0, 0.5), (1250, 4.0, 0.25)]


@lru_cache(maxsize=256)
def biwa_note(freq: float, length: float, strike: float = 1.0) -> np.ndarray:
    """楽琵琶: 太い絹弦を大きな撥で弾く。撥が撥面を打つ音と胴鳴りが混じる。"""
    P = BIWA
    # 絹弦は余韻が短めに切れる(高次倍音ほど早く消え、撥の当たりが際立つ)
    s = string_tone(freq, length, decay=P["decay"], hf_damp=P["hf_damp"], brightness=P["brightness"],
                    pos=P["pos"], inharm=P["inharm"], pitch_drop=P["pitch_drop"],
                    drop_time=P["drop_time"], tail=P["tail"])
    # さわり風のわずかなビリつき(楽琵琶は薩摩琵琶ほど強くない)
    s = np.tanh(s * P["sawari"]) / np.tanh(P["sawari"])
    n = len(s)
    # 撥が撥面を打つ音(最初の一掻きで強い)
    m = min(n, _n(0.05))
    hit = np.zeros(n)
    hit[:m] = (lowpass_noise(m, 700) * 0.9 + bandpass_noise(m, 2500, 1200) * 0.3) * np.exp(-np.arange(m) / (SR * 0.012))
    # 撥(指)が弦をはじく音: 鋭い当たりと、弦をこする短い「ザッ」。掻撥の2本目以降の弦にも入る
    k = min(n, _n(0.035))
    tk = np.arange(k) / SR
    pluck = np.zeros(n)
    pluck[:k] = (bandpass_noise(k, 3400, 1600) * np.exp(-tk / 0.003)
                 + bandpass_noise(k, 1500, 700) * 0.45 * np.exp(-tk / 0.009))
    out = s + hit * P["hit"] * strike + pluck * (P["pluck"] + 0.4 * strike)
    out = resonate(out, [(fc, q, g * P["body"]) for fc, q, g in BIWA_BODY], dry=P["body_dry"])
    return _frozen(out / (np.max(np.abs(out)) + 1e-9))


@lru_cache(maxsize=256)
def koto_note(freq: float, length: float) -> np.ndarray:
    """楽箏: 絹弦を爪で弾く。立ち上がりは明るく、高域はすぐ消え、中低域が長く残る。"""
    P = KOTO
    s = string_tone(freq, length, decay=P["decay"], hf_damp=P["hf_damp"], brightness=P["brightness"],
                    pos=P["pos"], inharm=P["inharm"], pitch_drop=P["pitch_drop"],
                    drop_time=P["drop_time"], tail=P["tail"])
    n = len(s)
    m = min(n, _n(0.010))
    click = np.zeros(n)
    click[:m] = bandpass_noise(m, 2800, 1200) * np.linspace(1, 0, m) ** 2
    out = s + click * P["click"]
    out = resonate(out, [(fc, q, g * P["body"]) for fc, q, g in KOTO_BODY], dry=P["body_dry"])
    return _frozen(out / (np.max(np.abs(out)) + 1e-9))


def _frozen(x: np.ndarray) -> np.ndarray:
    """キャッシュした波形を誤って書き換えないよう読み取り専用にする。"""
    x.setflags(write=False)
    return x


# ================================================================ 打楽器

def _membrane(f0: float, f_glide: float, decay: float, modes, length: float) -> np.ndarray:
    n = _n(length)
    t = _t(n)
    f = f0 + f_glide * np.exp(-t / 0.03)
    phase = 2 * np.pi * np.cumsum(f) / SR
    out = np.exp(-t / decay) * np.sin(phase)
    for ratio, amp, dk in modes:   # 膜の非整数倍モード
        out += amp * np.exp(-t / (decay * dk)) * np.sin(ratio * phase + _rng.uniform(0, 6))
    return out


def kakko_hit(right: bool = True) -> np.ndarray:
    """鞨鼓: 両面を細い桴で打つ、高く乾いた「カン」。"""
    P = KAKKO
    f0 = P["freq_right"] if right else P["freq_left"]
    body = _membrane(f0, P["glide"], P["decay"], [(1.59, 0.5, 0.7), (2.14, 0.35, 0.5), (2.65, 0.2, 0.4)], 0.35)
    n = len(body)
    m = _n(0.006)
    stick = np.zeros(n)
    stick[:m] = bandpass_noise(m, 4000, 1800) * np.linspace(1, 0, m)
    skin = lowpass_noise(n, 2500) * np.exp(-np.arange(n) / (SR * 0.015)) * P["skin"]
    out = body + stick * P["stick"] + skin
    return out / np.max(np.abs(out))


def taiko_hit(strong: bool = True) -> np.ndarray:
    """楽太鼓: 大きな釣太鼓。革を巻いた桴の柔らかい打撃と、長く響く低音。"""
    P = TAIKO
    if strong:
        body = _membrane(P["freq"], P["glide"], P["decay"],
                         [(1.52, 0.55, 0.35), (2.3, 0.35, 0.2), (2.9, 0.15, 0.15)], 4.0)
    else:
        body = _membrane(P["freq_weak"], P["glide_weak"], P["decay_weak"],
                         [(1.52, 0.4, 0.3), (2.3, 0.2, 0.2)], 2.5)
    n = len(body)
    thump = lowpass_noise(n, P["thump_hz"]) * np.exp(-np.arange(n) / (SR * 0.04)) * P["thump"]
    out = body + thump
    out *= np.minimum(1, np.arange(n) / _n(0.004))  # 柔らかい桴の立ち上がり
    return out / np.max(np.abs(out))


def shoko_hit(base: float = 1250.0) -> np.ndarray:
    """鉦鼓: 青銅の皿を角の付いた桴で内側から打つ、明るく鋭い「チン」。"""
    P = SHOKO
    n = _n(1.4 * max(1.0, P["decay"]))
    t = _t(n)
    ratios = [1.0, 1.71, 2.53, 3.48, 4.62, 5.91, 7.3]
    decays = [0.75, 0.55, 0.38, 0.26, 0.17, 0.11, 0.07]
    out = np.zeros(n)
    for i, (r, d) in enumerate(zip(ratios, decays)):
        fr = base * P["pitch"] * r * (1 + _rng.uniform(-0.002, 0.002))
        # 同じモードの縮退が分かれて生じるうなり
        out += (1 / (1 + 0.35 * i)) * np.exp(-t / (d * P["decay"])) * (
            np.sin(2 * np.pi * fr * t) + 0.5 * np.sin(2 * np.pi * fr * P["beat"] * t))
    m = _n(0.004)
    out[:m] += bandpass_noise(m, 6500, 2500) * np.linspace(1, 0, m) * P["strike"]
    return out / np.max(np.abs(out))


# ================================================================ 残響・ミックス

def make_ir(length: float = 2.2, decay: float = 0.55) -> np.ndarray:
    """寺社・ホールを想定した簡易残響インパルス応答。"""
    n = _n(length)
    t = _t(n)
    ir = _rng.standard_normal(n) * np.exp(-t / decay)
    ir = np.convolve(ir, np.ones(8) / 8, mode="same")  # 高域を少し丸める
    ir[: _n(0.012)] = 0  # プリディレイ
    return ir / np.sqrt(np.sum(ir ** 2))


def convolve_ola(x: np.ndarray, ir: np.ndarray, block: int = 1 << 16) -> np.ndarray:
    """長い信号用のオーバーラップ加算畳み込み。"""
    m = len(ir)
    nfft = 1
    while nfft < block + m - 1:
        nfft <<= 1
    H = np.fft.rfft(ir, nfft)
    out = np.zeros(len(x) + m - 1)
    for s in range(0, len(x), block):
        seg = x[s : s + block]
        y = np.fft.irfft(np.fft.rfft(seg, nfft) * H, nfft)[: len(seg) + m - 1]
        out[s : s + len(y)] += y
    return out
