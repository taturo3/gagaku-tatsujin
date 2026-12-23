"""判定と採点(音を出さずに、時計を手で進めて確かめる)。"""
import copy
import time

import numpy as np
import pytest

import tatsujin.game as game_mod
from tatsujin.config import DEFAULTS
from tatsujin.song import Chart, KakkoNote, MelodyTarget


class FakeEngine:
    """AudioEngine の代わり。time は手で決める。"""

    def __init__(self, cfg):
        self.now = -1.0
        self.sho_volume = 0.0
        self.peak = 0.0
        self.triggered = []
        self.generation = 0
        self.chord = None                # 笙に鳴らさせている合竹
        self.chords = []                 # 鳴らさせた合竹の順

    def set_chord(self, chord, mode):
        self.chord = chord
        self.chords.append(chord)

    def time_at(self, wall):
        return self.now

    @property
    def time(self):
        return self.now

    def trigger(self, w):
        self.triggered.append(w)

    def set_chart(self, chart):
        pass

    def start(self, count_in):
        self.now = -count_in
        self.generation += 1
        return self.generation

    def stop(self):
        pass

    def close(self):
        pass


def small_chart(instrument="sho", choices=None):
    return Chart(
        name="t.gaku", title="試し", mode="平調", tempo=60, length=10.0,
        background=np.zeros((10, 2), np.float32),
        melody=[MelodyTarget(0.0, 4.0, "乙"), MelodyTarget(4.0, 8.0, "行")],
        kakko=[KakkoNote(0, 1.0, "right", "正", 0), KakkoNote(1, 2.0, "left", "諸来", 1),
               KakkoNote(2, 2.0, "right", "諸来", 1), KakkoNote(3, 5.0, "left", "片来", 2)],
        strokes={"left": np.full((10, 2), 1, np.float32), "right": np.full((10, 2), 2, np.float32)},
        live_scale=1.0, instrument=instrument, choices=choices,
    )


@pytest.fixture
def game(monkeypatch):
    monkeypatch.setattr(game_mod, "AudioEngine", FakeEngine)
    # 竜笛・篳篥を選んだら、曲に出てくる譜字(低い順)を傾きで選ぶ
    monkeypatch.setattr(game_mod, "load_chart", lambda name, cfg, progress=None: small_chart(
        cfg["instrument"], None if cfg["instrument"] == "sho" else ["夕", "中", "六", "干"]))
    cfg = copy.deepcopy(DEFAULTS)
    cfg.update(send_commands=False, angle_mode="absolute", hold=0.0, grace=0.0, switch_gap=0.0)
    g = game_mod.Game(cfg, sim=True)
    g.link.stop()                       # 擬似センサーの値を勝手に流さない
    t0 = time.time()
    while g.state != "ready" and time.time() - t0 < 5:
        time.sleep(0.01)
    g._running = False                  # 毎フレームの処理はテストで手で呼ぶ
    time.sleep(0.05)
    yield g
    g.close()


def step(g, t):
    g.engine.now = t
    g._tick()


def test_hits_are_graded_by_timing(game):
    game.start()
    assert game.state == "countin"
    step(game, 0.5)
    assert game.state == "playing"
    game.engine.now = 1.05                       # 0.05 秒遅れ → 優
    game._on_hit("right", 0)
    game.engine.now = 2.12                       # 0.12 秒遅れ → 良
    game._on_hit("left", 0)
    game._on_hit("right", 0)                     # 諸来のもう片方 → 良
    game.engine.now = 3.0                        # 近くにノートがない → 空打ち(数えない)
    game._on_hit("left", 0)
    step(game, 6.0)                              # 5.0 の片来は踏まずに通り過ぎた → 不可
    assert game.note_grade == {0: "優", 1: "良", 2: "良", 3: "不可"}
    # 踏んだ回数だけ、踏んだ側の桴の1打が鳴る(譜面から自動で鳴る音はない)
    assert [int(w[0, 0]) for w in game.engine.triggered] == [2, 1, 2, 1]
    s = game.score()
    assert (s["hits"], s["total"]) == (3, 4)


def test_chord_match_time_and_points(game):
    game.start()
    for _ in range(6):
        game.proc.feed({"angle": 81.0, "grip": 4095})   # 乙を鳴らす
    t = 0.0
    while t < 4.0:                               # 0〜4 秒: 乙で合っている
        step(game, t)
        t += 0.05
    while t < 8.0:                               # 4〜8 秒: 行のはずが乙のまま
        step(game, t)
        t += 0.05
    s = game.score()
    assert s["match"] == pytest.approx(0.5, abs=0.02)
    # 鞨鼓は1つも打っていない: 得点 = (0.5 + 0) / 2 × 100
    step(game, 12.0)
    assert game.state == "result"
    assert game.result["points"] == pytest.approx(25, abs=1)


def test_silent_sho_does_not_count_as_match(game):
    game.start()
    for _ in range(6):
        game.proc.feed({"angle": 81.0, "grip": 0})      # 乙だが握っていない(音が出ていない)
    t = 0.0
    while t < 4.0:
        step(game, t)
        t += 0.05
    assert game.match_time == 0
    assert game.judged_time > 3.5


def test_restart_waits_for_the_clock_to_rewind(game):
    """前の演奏の時刻のまま判定して、全部「不可」にしない。"""
    game.start()
    step(game, 3.0)
    gen = game.engine.generation
    game.engine.start = lambda count_in: gen + 1     # オーディオスレッドがまだ時計を戻していない
    game.start()
    step(game, 9.5)                                  # 古い時計の値(曲のほぼ終わり)
    assert game.note_grade == {} and game.state == "countin"
    game.engine.generation, game.engine.now = gen + 1, -3.0   # 時計が戻った
    step(game, 0.5)
    assert game.state == "playing" and game.note_grade == {}


def test_nothing_sounds_without_input(game):
    """笙と鞨鼓は人が操作したときだけ鳴る: 何もしなければ、曲が最後まで進んでも打音は1つも鳴らない。"""
    game.start()
    t = -3.0
    while game.state != "result":
        step(game, t)
        t += 0.1
    assert game.engine.triggered == []
    assert game.engine.sho_volume == 0 or not game.proc._has_grip or game.proc.volume == 0


def test_free_mode_plays_sounds_without_judging(game):
    game.set_mode("free")
    game.start()
    assert game.state == "free"
    game._on_hit("right", 0)
    assert game.note_grade == {}
    assert len(game.engine.triggered) == 1
    game.stop()
    assert game.state == "ready"


# 合竹の帯は 18 度ずつ: 乙(4番目)は 72〜90 度、行(8番目)は 144〜162 度
OTSU, GYO = 81.0, 153.0


def tilt(g, angle):
    for _ in range(6):                           # 平均をとる個数(5)より多く送って、傾きを落ち着かせる
        g.proc.feed({"angle": angle, "grip": 4095})


def test_switch_gap_keeps_the_previous_chord_sounding(game):
    """持ち替えの間(行が始まる 4 秒の前 0.5 秒)は、手を回しても前に鳴らしていた乙のまま。"""
    game.update_settings({"switch_gap": 0.5})
    game.start()
    tilt(game, OTSU)
    step(game, 1.0)
    assert game.engine.chord == "乙"
    game.engine.chords.clear()                   # ここから先に鳴らさせた合竹だけを見る
    step(game, 3.6)                              # 持ち替えの間に入った
    assert game.switch_at(3.6) is not None and game.target_at(3.6) is None
    for a in (100.0, 120.0, 140.0, GYO):         # 途中の合竹を通って行へ回す
        tilt(game, a)
        step(game, 3.7)
    assert game.proc.chord == "行"
    assert game.engine.chord == "乙"             # 音は替わらない(途中の合竹も鳴らない)
    assert game.engine.chords == []
    snap = game.snapshot()
    assert snap["switch"]["to"] == "行" and snap["sounding"] == "乙" and snap["target"] is None
    step(game, 4.0)                              # 間が終わった = 行の始まり
    assert game.engine.chord == "行"
    assert game.engine.chords == ["行"]


def test_switch_gap_follows_the_hand_outside_the_gap(game):
    game.update_settings({"switch_gap": 0.5})
    game.start()
    tilt(game, OTSU)
    step(game, 1.0)
    tilt(game, 120.0)                            # 間の外では、手の動きどおりにすぐ替わる
    assert game.engine.chord == game.proc.chord == "十"
    game.stop()                                  # 止めたら、間でも手の動きどおり
    step(game, 3.7)
    tilt(game, GYO)
    assert game.engine.chord == "行"


def test_switch_gap_is_not_judged(game):
    game.update_settings({"switch_gap": 0.5})
    game.start()
    tilt(game, OTSU)
    t = 0.0
    while t < 3.5:                               # 0〜3.5 秒: 乙で合っている
        step(game, t)
        t += 0.05
    tilt(game, GYO)                              # 持ち替えの間に行へ
    while t < 8.0:
        step(game, t)
        t += 0.05
    s = game.score()
    assert s["judged_time"] == pytest.approx(7.5, abs=0.1)   # 間の 0.5 秒は数えない
    assert s["match"] == pytest.approx(1.0, abs=0.01)


def test_switch_gap_in_chart_json(game):
    game.update_settings({"switch_gap": 0.5})
    sho = game.chart_json()["melody"]
    assert [s["cut"] for s in sho] == [3.5, 8.0]   # 乙は 3.5 秒で打ち切って空白、最後の行はそのまま
    game.update_settings({"switch_gap": 3.0})      # 前の合竹の長さ(4 秒)の半分までにする
    assert game.chart_json()["melody"][0]["cut"] == 2.0
    game.update_settings({"switch_gap": 0.0})
    assert game.chart_json()["melody"][0]["cut"] == 4.0


def test_switch_gap_keeps_the_volume_when_released(game):
    """持ち替えの間に握りを離しても、離す前の大きさで鳴り続ける。間が終われば握る力どおり。"""
    game.update_settings({"switch_gap": 0.5})
    game.start()
    tilt(game, OTSU)
    step(game, 3.0)
    game.proc.feed({"grip": 4095 * 0.5})         # 少し弱めて吹いている
    step(game, 3.4)
    before = game.engine.sho_volume
    assert 0 < before < 1
    step(game, 3.6)                              # 持ち替えの間に入った
    game.proc.feed({"angle": GYO, "grip": 0})    # 離して回す
    step(game, 3.7)
    assert game.proc.volume == 0
    assert game.engine.sho_volume == pytest.approx(before)
    assert game.snapshot()["sho_volume"] == pytest.approx(before, abs=1e-3)
    game.proc.feed({"grip": 4095})               # 強く握り直せば大きくなり、
    step(game, 3.8)
    assert game.engine.sho_volume == pytest.approx(1.0)
    game.proc.feed({"grip": 0})                  # また離しても、その大きさを保つ
    step(game, 3.9)
    assert game.engine.sho_volume == pytest.approx(1.0)
    step(game, 4.0)                              # 間が終わった: 握る力どおり(離しているので鳴らない)
    assert game.engine.sho_volume == 0


def test_releasing_outside_the_gap_silences(game):
    game.update_settings({"switch_gap": 0.5})
    game.start()
    tilt(game, OTSU)
    step(game, 1.0)
    assert game.engine.sho_volume == pytest.approx(1.0)
    game.proc.feed({"grip": 0})
    step(game, 1.1)
    assert game.engine.sho_volume == 0


def wait_ready(g):
    t0 = time.time()
    while g.state != "ready" and time.time() - t0 < 5:
        time.sleep(0.01)


def test_switching_instrument_changes_what_the_tilt_selects(game):
    assert game.proc.choices == DEFAULTS["chords"]          # 笙: 10 の合竹
    game.set_instrument("ryuteki")
    wait_ready(game)
    assert game.cfg["instrument"] == "ryuteki" and game.chart.instrument == "ryuteki"
    assert game.proc.choices == ["夕", "中", "六", "干"]    # 竜笛: 曲に出てくる譜字(低い順)
    snap = game.snapshot()
    assert snap["instrument"] == {"key": "ryuteki", "name": "竜笛"} and snap["choices"] == ["夕", "中", "六", "干"]
    for _ in range(6):
        game.proc.feed({"angle": 170.0, "grip": 4095})       # 4つに分けた右端 = 干
    step(game, -2.0)
    assert game.proc.chord == "干" and game.engine.chord == "干"
    game.set_instrument("sho")
    wait_ready(game)
    assert game.proc.choices == DEFAULTS["chords"]


def test_unknown_instrument_is_rejected(game):
    with pytest.raises(ValueError):
        game.set_instrument("biwa")


def test_foot_input_from_the_screen_plays_kakko(game):
    """鞨鼓のデバイスがないときは、画面のキー・クリックで打てる(シミュレーションでも、そうでなくても)。"""
    game.start()
    step(game, 0.5)
    game.engine.now = 1.02
    game.foot_input("right", True)
    game.foot_input("right", False)
    assert game.note_grade.get(0) == "優"
    with pytest.raises(ValueError):
        game.foot_input("middle", True)


def test_switch_sustains_the_sounding_chord_and_volume(game):
    """スイッチ(sustain)を押している間は、傾けても握りを離しても、鳴っている音をそのまま伸ばす。離すと戻る。"""
    assert game.cfg["switch_mode"] == "sustain"
    game.start()
    tilt(game, OTSU)
    step(game, 1.0)
    vol = game.engine.sho_volume
    assert game.engine.chord == "乙" and vol > 0.9
    game.proc.feed({"switch": 1})                        # 押す
    step(game, 1.1)
    for a in (110.0, 130.0, GYO):                        # 押したまま行へ回して、握りを離す
        game.proc.feed({"angle": a, "grip": 0}); game.proc.feed({"angle": a, "grip": 0})
        game.proc.feed({"angle": a}); game.proc.feed({"angle": a}); game.proc.feed({"angle": a})
        step(game, 1.2)
    assert game.proc.chord == "行"                      # 選んでいるのは傾きどおり
    assert game.engine.chord == "乙"                    # 鳴っているのは押したときの音
    assert game.engine.sho_volume == pytest.approx(vol)  # 大きさもそのまま
    assert game.matching is True                         # 鳴っている乙は譜面(0〜4 秒は乙)どおりなので一致
    game.proc.feed({"switch": 0})                        # 離す
    step(game, 1.3)
    assert game.engine.chord == "行" and game.engine.sho_volume == 0   # 今の傾き・握り(離している)の音へ


def test_switch_gap_can_be_turned_off(game):
    game.update_settings({"switch_gap": 0.5})
    assert game.switch_at(3.7) is not None
    game.update_settings({"switch_gap_enabled": False})
    assert game.switch_at(3.7) is None and game.chart_json()["melody"][0]["cut"] == 4.0
    assert game.snapshot()["settings"]["switch_gap_enabled"] is False
