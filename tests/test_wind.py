"""リアルタイムの竜笛・篳篥(tatsujin.wind)。"""
import numpy as np
import pytest

from tatsujin import wind

SR = wind.SR


def run(w, seconds):
    return np.concatenate([w.process(512) for _ in range(int(seconds * SR / 512))])


def pitch_of(x):
    """いちばん強い成分の周波数(Hz)。"""
    m = x.mean(axis=1) * np.hanning(len(x))
    spec = np.abs(np.fft.rfft(m, 1 << 18))
    return np.fft.rfftfreq(1 << 18, 1 / SR)[np.argmax(spec)]


@pytest.mark.parametrize("kind,label", [("ryuteki", "中"), ("ryuteki", "責夕"), ("hichiriki", "四"), ("hichiriki", "工")])
def test_plays_the_pitch_of_the_symbol(kind, label):
    w = wind.LiveWind(kind, reverb=0.0, seed=1)
    w.set_chord(label, "平調")
    out = run(w, 2.0)
    assert np.all(np.isfinite(out)) and np.max(np.abs(out)) < 1.0
    f, _ = wind.pitch(kind, label, "平調")
    got = pitch_of(out[int(0.8 * SR):])         # すくい上げが終わってから
    # 篳篥は基音より倍音が強いことがあるので、基音か倍音のどれかに当たればよい
    ratio = got / f
    assert abs(ratio - round(ratio)) < 0.03 and round(ratio) >= 1


def test_glides_to_the_next_symbol_and_stops():
    w = wind.LiveWind("ryuteki", reverb=0.0, seed=1)
    w.set_chord("夕", "平調")
    run(w, 1.0)
    w.set_chord("六", "平調")                   # A5 → D6
    out = run(w, 1.0)
    assert pitch_of(out[int(0.3 * SR):]) == pytest.approx(wind.pitch("ryuteki", "六")[0], rel=0.02)
    w.silence()
    tail = run(w, 0.5)
    assert np.max(np.abs(tail[int(0.2 * SR):])) < 1e-4     # 止めたら消える


def test_labels_with_octave_marks():
    assert wind.split_label("干,") == ("干", -1)
    assert wind.make_label("中", 1) == "中'"
    assert wind.pitch("ryuteki", "干,")[0] == pytest.approx(wind.pitch("ryuteki", "干")[0] / 2)
