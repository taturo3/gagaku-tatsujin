"""各自の端末に配る素材(tatsujin/assets.py)の形。"""
import io
import json
import struct
import wave

import numpy as np
import pytest

from tatsujin import assets, wind
from tatsujin.config import DEFAULTS
from tatsujin.song import Chart, KakkoNote, MelodyTarget


def chart(instrument, choices=None):
    stroke = np.full((50, 2), 0.1, np.float32)
    return Chart(name="t.gaku", title="試し", mode="平調", tempo=60, length=10.0,
                 background=np.zeros((10, 2), np.float32),
                 melody=[MelodyTarget(0.0, 4.0, (choices or ["乙"])[0])],
                 kakko=[KakkoNote(0, 1.0, "right", "正", 0)],
                 strokes={"left": stroke, "right": stroke}, live_scale=0.5,
                 instrument=instrument, choices=choices)


def unpack(b):
    n = struct.unpack("<I", b[:4])[0]
    meta = json.loads(b[4:4 + n])
    data = np.frombuffer(b[4 + n:], dtype="<f4")
    return meta, {k: data[o:o + l] for k, (o, l) in meta["arrays"].items()}


def test_background_wav_is_16bit_stereo():
    bg = np.stack([np.linspace(-1, 1, 100), np.zeros(100)], axis=1).astype(np.float32)
    with wave.open(io.BytesIO(assets.background_wav(bg))) as w:
        assert (w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()) == (2, 2, 44100, 100)


def test_sho_voice_bundle():
    meta, arr = unpack(assets.voice_bin(chart("sho"), dict(DEFAULTS)))
    assert meta["kind"] == "sho" and meta["live_scale"] == 0.5
    assert set(meta["chords"]) == set(DEFAULTS["chords"])
    for p in meta["chords"]["乙"]:
        assert len(arr[meta["pipes"][p]["table"]]) == meta["table_size"] + 1
    assert len(arr["stroke_right_l"]) == 50 and len(arr["ir_l"]) > 1000


@pytest.mark.parametrize("kind,choices", [("ryuteki", ["夕", "中", "責夕"]), ("hichiriki", ["四", "工"])])
def test_wind_voice_bundle(kind, choices):
    meta, arr = unpack(assets.voice_bin(chart(kind, choices), dict(DEFAULTS)))
    assert meta["kind"] == kind and set(meta["notes"]) == set(choices)
    for label in choices:
        n = meta["notes"][label]
        assert n["freq"] == pytest.approx(wind.pitch(kind, label)[0])
        assert len(arr[n["table"]]) == meta["table_size"] + 1
    for name in meta["noise"].values():
        assert np.all(np.isfinite(arr[name]))
    if kind == "ryuteki":   # 責は別の波形表
        assert meta["notes"]["責夕"]["table"] != meta["notes"]["夕"]["table"]


def test_store_rejects_unknown_song_and_instrument():
    st = assets.AssetStore(dict(DEFAULTS))
    with pytest.raises(ValueError):
        st.get("etenraku_hyojo.gaku", "biwa")
    with pytest.raises(ValueError):
        st.get("ない曲.gaku", "sho")
