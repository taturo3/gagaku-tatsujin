"""センサーの値の読み取りと、合竹・音量・足の判定。"""
import copy

import pytest

from tatsujin.config import DEFAULTS
from tatsujin.sensors import InputProcessor, LineParser


def cfg(**kw):
    c = copy.deepcopy(DEFAULTS)
    c.update(kw)
    return c


def test_parse_csv_in_field_order():
    p = LineParser(["angle", "grip", "switch", "left", "right"])
    assert p.parse("93.5,1820,0,0,2400") == {"angle": 93.5, "grip": 1820, "switch": 0, "left": 0, "right": 2400}
    assert p.parse("12.5 300") == {"angle": 12.5, "grip": 300}      # 足りない値は来なかったことにする
    assert p.parse("hello") is None


def test_parse_named_values_with_aliases():
    p = LineParser(DEFAULTS["fields"], DEFAULTS["aliases"])
    assert p.parse("a=10.5 p:200 s=1 l=0 r=3000 c=1") == {
        "angle": 10.5, "grip": 200, "switch": 1, "left": 0, "right": 3000, "cal": 1}


def feed_angles(proc, values, t0=0.0, dt=0.05):
    t = t0
    for v in values:
        proc.feed({"angle": v}, now=t)
        t += dt
    return t


def test_zero_calibration_then_tilt_selects_chords_from_left():
    chosen = []
    proc = InputProcessor(cfg(hold=0.0), on_chord=chosen.append)
    feed_angles(proc, [200.0] * 5)              # この向きが 0度(針の真ん中 = 90度)になる
    assert proc.zero == pytest.approx(200.0)
    assert proc.angle is None and proc.chord is None
    feed_angles(proc, [200.0 - 85] * 6, t0=1)   # 左いっぱい → 90 - 85 = 5度 → 乞
    assert proc.angle == pytest.approx(5.0)
    assert proc.chord == "乞"
    feed_angles(proc, [200.0 + 85] * 6, t0=3)   # 右いっぱい → 175度 → 比
    assert proc.chord == "比"
    assert chosen[0] == "乞" and chosen[-1] == "比"


def test_angle_wraps_around_360():
    proc = InputProcessor(cfg(hold=0.0))
    feed_angles(proc, [359.0] * 5)
    feed_angles(proc, [3.0] * 6, t0=1)          # 359 → 3 は +4度
    assert proc.angle == pytest.approx(94.0)


def test_absolute_mode_and_invert():
    proc = InputProcessor(cfg(angle_mode="absolute", angle_invert=True, hold=0.0))
    feed_angles(proc, [10.0] * 5)
    assert proc.angle == pytest.approx(170.0)
    assert proc.chord == "比"


def test_switch_hold_freezes_chord_until_released():
    proc = InputProcessor(cfg(angle_mode="absolute", hold=0.0, switch_mode="hold"))
    feed_angles(proc, [81.0] * 5)                # 乙
    assert proc.chord == "乙"
    proc.feed({"switch": 1}, now=1.0)
    feed_angles(proc, [170.0] * 6, t0=1.1)       # 押している間に回しても…
    assert proc.pointed == "比" and proc.chord == "乙"
    proc.feed({"switch": 0}, now=2.0)            # 離すと、いまの傾きの合竹へ
    assert proc.chord == "比"


def test_switch_commit_changes_only_on_press():
    proc = InputProcessor(cfg(angle_mode="absolute", hold=0.0, switch_mode="commit"))
    feed_angles(proc, [81.0] * 5)
    assert proc.chord == "乙"                     # 最初の1つは決まる
    feed_angles(proc, [170.0] * 6, t0=1)
    assert proc.chord == "乙"
    proc.feed({"switch": 1}, now=2.0)
    assert proc.chord == "比"


def test_grip_to_volume_with_deadzone():
    proc = InputProcessor(cfg(grip_min=100, grip_max=1100, grip_deadzone=0.1, grip_curve=1.0))
    assert proc.volume == 0
    proc.feed({"grip": 150})                      # 0.05 → 鳴らない
    assert proc.volume == 0
    proc.feed({"grip": 1100})
    assert proc.volume == pytest.approx(1.0)
    proc.feed({"grip": 600})                      # 0.5 → (0.5 - 0.1) / 0.9
    assert proc.volume == pytest.approx(0.4 / 0.9)


def test_no_grip_sensor_means_full_volume():
    proc = InputProcessor(cfg())
    proc.feed({"angle": 0.0})
    assert proc.volume == 1.0


def test_foot_press_fires_once_with_hysteresis():
    hits = []
    proc = InputProcessor(cfg(foot_min=0, foot_max=1000, foot_threshold=0.3), on_hit=lambda lane, t: hits.append(lane))
    for v in (0, 100, 350, 900, 280, 250):        # 280 は 0.3 を下回るが 0.21 より上なので、まだ踏んでいる
        proc.feed({"left": v})
    assert hits == ["left"]
    proc.feed({"left": 100})                      # 離した
    proc.feed({"left": 500})
    proc.feed({"right": 1000})
    assert hits == ["left", "left", "right"]


def test_device_threshold_knob():
    hits = []
    proc = InputProcessor(cfg(foot_min=0, foot_max=1000, foot_threshold=0.3, thr_from_device=True),
                          on_hit=lambda lane, t: hits.append(lane))
    proc.feed({"thr": 800, "right": 500})         # 閾値 0.8 なので 0.5 では踏んだことにならない
    assert hits == []
    proc.feed({"right": 900})
    assert hits == ["right"]


def test_calibration_button_from_device():
    proc = InputProcessor(cfg())
    feed_angles(proc, [10.0] * 5)
    assert proc.zero == pytest.approx(10.0)
    proc.feed({"cal": 1})
    assert proc.calibrating
    feed_angles(proc, [50.0] * 5, t0=1)
    assert proc.zero == pytest.approx(50.0)


# ---- 笙などのデバイス: {"roll": -90〜90, "force": 0〜100, "fsrRaw": ...} の JSON の行
def test_parse_json_lines_from_the_device():
    p = LineParser(DEFAULTS["fields"], DEFAULTS["aliases"])
    assert p.parse('{"roll":0.63,"force":97.2,"fsrRaw":3111}') == {"angle": 0.63, "force": 97.2, "fsrraw": 3111}
    assert p.parse('{"roll":-4.21,"force":0.0,"fsrRaw":0}') == {"angle": -4.21, "force": 0.0, "fsrraw": 0}
    # 読み始めなどで行が欠けたら、その 1 行は使わない(50 回/秒届くので、捨てても困らない。取り違えるほうが困る)
    assert p.parse('"roll":0.63,"force":97.2,"fsrRaw":3111}') is None
    assert p.parse('97.2,"fsrRaw":3111}') is None


def test_device_roll_selects_chords_and_force_is_volume():
    chosen = []
    proc = InputProcessor(cfg(hold=0.0), on_chord=chosen.append)
    p = LineParser(DEFAULTS["fields"], DEFAULTS["aliases"])
    t = 0.0
    for _ in range(6):   # 構えた向き(roll 0度)が 0度合わせで針の真ん中になる
        proc.feed(p.parse('{"roll":0.0,"force":0.0,"fsrRaw":0}'), now=t); t += 0.05
    assert proc.zero == pytest.approx(0.0)
    assert proc.volume == 0                       # 握っていない
    for _ in range(6):   # 左へ 80度傾けて、強く握る
        proc.feed(p.parse('{"roll":-80.0,"force":98.4,"fsrRaw":3150}'), now=t); t += 0.05
    assert proc.angle == pytest.approx(10.0)      # 針は 10度(左端の帯)
    assert proc.chord == "乞"                     # fsrRaw をスイッチと取り違えて固定したりしない
    assert proc.switch is False
    assert proc.volume > 0.95
    for _ in range(6):   # 右へ 80度
        proc.feed(p.parse('{"roll":80.0,"force":50.0,"fsrRaw":1600}'), now=t); t += 0.05
    assert proc.chord == "比"
    assert 0.4 < proc.volume < 0.7


def test_truncated_serial_lines_are_not_misread():
    """シリアルで欠けた行の切れ端を、角度・足・スイッチと取り違えない(針が端へ飛ぶ・勝手に打つ原因になる)。"""
    p = LineParser(DEFAULTS["fields"], DEFAULTS["aliases"])
    assert p.parse('80}') is None                                    # fsrRaw の数字の切れ端を角度にしない
    assert p.parse('97.2,"fsrRaw":3111}') is None                    # { がない JSON の切れ端は使わない
    assert p.parse('{"roll":-4') is None                             # 終わりが欠けた行(-45.3 が -4 になる)は使わない
    assert p.parse('l":0.63,"force":97.2,"fsrRaw":3111}') is None    # roll の切れ端 l を左足にしない
    # 完全な行・名前つき・並び順の行は、これまでどおり読む
    assert p.parse('{"roll":-45.3,"force":90.0,"fsrRaw":2880}') == {"angle": -45.3, "force": 90.0, "fsrraw": 2880}
    assert p.parse("a=10.5 p:200 s=1") == {"angle": 10.5, "grip": 200, "switch": 1}
    assert p.parse("93.5,1820,0,0,2400")["right"] == 2400


def test_device_switch_as_fourth_value():
    p = LineParser(DEFAULTS["fields"], DEFAULTS["aliases"])
    for key in ("hand_sw", "sw", "switch", "s", "button", "btn"):
        assert p.parse('{"roll":1.0,"force":50.0,"fsrRaw":1600,"%s":1}' % key)["switch"] == 1
    proc = InputProcessor(cfg(angle_mode="absolute", hold=0.0))
    proc.feed(p.parse('{"roll":81.0,"force":90.0,"fsrRaw":2900,"hand_sw":1}'))
    assert proc.switch is True
    proc.feed(p.parse('{"roll":81.0,"force":90.0,"fsrRaw":2900,"hand_sw":0}'))
    assert proc.switch is False
