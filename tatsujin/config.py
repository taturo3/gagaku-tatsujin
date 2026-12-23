"""設定。既定値をここに書き、config.json があれば上書きする(画面の「設定」から保存もできる)。"""
from __future__ import annotations

import copy
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT / "config.json"

DEFAULTS: dict = {
    # ---- シリアル(マイコン)
    "port": "auto",            # COM6 など。"auto" なら USB シリアルらしいポートを探す
    "baud": 115200,
    # 1行に並ぶ数値の意味(左から順)。"a=10,p=200" のような名前つきの行にも対応する(下の aliases)
    "fields": ["angle", "grip", "switch", "left", "right"],
    "aliases": {"a": "angle", "ang": "angle", "roll": "angle", "p": "grip", "g": "grip", "s": "switch", "sw": "switch",
                "hand_sw": "switch", "button": "switch", "btn": "switch",
                "l": "left", "f2": "left", "r": "right", "f3": "right", "c": "cal", "t": "thr"},
    # 名前つき・JSON の行の "force" は、握る力を 0〜force_max で表す(笙などのデバイスは 0〜100)。
    # "grip" は grip_min〜grip_max の生の値(下)
    "force_max": 100.0,
    "send_commands": True,     # 合竹・音量・打音などを筐体のマイコンへ送る(人形を動かす用)

    # ---- 吹く楽器
    "instrument": "sho",       # sho(笙) / ryuteki(竜笛) / hichiriki(篳篥)。ほかの2つは伴奏になる

    # ---- 傾き(IMU) → 合竹(竜笛・篳篥は、曲に出てくる譜字を低い順に並べたものを使う)
    "chords": ["乞", "一", "工", "凢", "乙", "下", "十", "美", "行", "比"],  # 笙の合竹。0度(左)から180度(右)へ
    "angle_mode": "relative",  # relative: 0度合わせした向きを 90度(真ん中)とする / absolute: 値をそのまま 0〜180度として使う
    "angle_invert": False,     # 傾ける向きと針の向きが逆なら true
    "angle_average": 5,        # 平均をとる値の個数
    "hysteresis": 0.15,        # 隣の合竹へ移るのに、境目を帯の幅のこの割合だけ越える必要がある
    "hold": 0.03,              # 合竹を替えてから次に替えられるまでの最短秒数(細かいゆれで行き来しないように。長いと手に遅れる)
    "switch_mode": "sustain",  # sustain: スイッチを押している間は、鳴っている音(合竹と大きさ)をそのまま伸ばす
                               #          (傾けても握りを離しても変わらない。離すと今の傾き・握りの音へ)
                               # hold: 押している間は合竹を固定(音の大きさは握りどおり)
                               # commit: 押した瞬間だけ合竹を替える / off: スイッチを使わない
    "switch_invert": False,    # 押していないときに 1 が来るスイッチなら true

    # ---- 握る力 → 笙の音量
    "grip_min": 0.0,           # 握っていないときの値
    "grip_max": 4095.0,        # 強く握ったときの値
    "grip_deadzone": 0.06,     # これより弱いと音を出さない(0〜1)
    "grip_curve": 0.7,         # 音量の曲線(1 で比例。小さいほど弱い握りでも大きく鳴る)

    # ---- 足(圧力センサ 2・3) → 鞨鼓
    "foot_min": 0.0,
    "foot_max": 4095.0,
    "foot_threshold": 0.30,    # 0〜1。これを越えたら踏んだとみなす(離したとみなすのはこの 7 割を下回ったとき)
    "thr_from_device": False,  # true なら行の "thr"(筐体の可変抵抗)を閾値に使う(foot_min〜foot_max の値)
    "input_latency_ms": 0,     # センサーから届くまでの遅れ。打つタイミングがいつも遅れて判定されるなら増やす

    # ---- 判定・採点
    "great_window": 0.07,      # 秒。これ以内なら「優」
    "good_window": 0.15,       # 秒。これ以内なら「良」
    "switch_gap_enabled": True,  # 持ち替えの間(下)を使う。スイッチで音を伸ばして持ち替えるなら false にしてよい
    "switch_gap": 0.5,         # 秒。合竹が替わる前のこれだけの秒数を「持ち替えの間」にする(楽譜では空白)。
                               # その間は手を回しても離しても、直前に鳴らしていた合竹が同じ大きさで鳴り続ける。0 で使わない
    "grace": 0.3,              # 合竹の替わり目から、これだけの秒数は一致を数えない(持ち替えの猶予)
    "count_in": 3.0,           # 開始から曲が始まるまでの秒数

    # ---- 音
    "song": "etenraku_hyojo.gaku",
    "player_gain": 4.0,        # ユーザが鳴らす楽器(吹く楽器・鞨鼓)の、伴奏に対する音量(4 = 4倍)
    "melody_level": 0.75,      # 吹く楽器(笙・竜笛・篳篥)だけに掛ける音量の倍率(1 で鞨鼓と同じ player_gain 倍)。
                               # 合成し直さずにすぐ変わる
    "background_volume": 1.0,  # 伴奏(笙・鞨鼓以外)の音量。0 なら笙と鞨鼓だけになる
    "reverb": 0.3,
    "device": None,            # 出力デバイスの番号か名前(null なら既定のスピーカー)
    "blocksize": 512,

    # ---- 画面
    "host": "0.0.0.0",         # LAN 内のほかの端末からも開けるようにする
    "http_port": 8000,
}


def load(path: Path = CONFIG_PATH) -> dict:
    cfg = copy.deepcopy(DEFAULTS)
    if path.exists():
        user = json.loads(path.read_text(encoding="utf-8"))
        unknown = set(user) - set(DEFAULTS) - {"_comment"}
        if unknown:
            print(f"config.json の知らない項目は無視します: {', '.join(sorted(unknown))}")
        cfg.update({k: v for k, v in user.items() if k in DEFAULTS})
    return cfg


def save(cfg: dict, path: Path = CONFIG_PATH):
    """既定値と違う項目だけを書く。"""
    diff = {k: v for k, v in cfg.items() if k in DEFAULTS and v != DEFAULTS[k]}
    path.write_text(json.dumps(diff, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
