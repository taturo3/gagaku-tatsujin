"""笙をリアルタイムに鳴らす(センサーの値などで合竹を切り替える)。

`LiveSho` は音を小さなブロックずつ作り続けるエンジンで、別のスレッドから
`set_chord()` を呼ぶと、手移りしながら次の合竹へ替わる(共通の竹は鳴らし続け、
入れ替わる竹は少しずつずれて離れる・加わる)。音色は synth.sho_pipe と同じ倍音を
1周期の波形表にしたもの。再生には sounddevice が要る。

    python -m gagaku.live --port COM3        # シリアルで届く値で合竹を切り替える
    python -m gagaku.live --simulate         # センサーなしで試す
    python -m gagaku.live --keyboard         # PC のキーボードで鳴らす
"""
from __future__ import annotations

import argparse
import collections
import math
import re
import sys
import time

import numpy as np

from . import synth
from .instruments import INSTRUMENTS, MODES, SHO_PIPES, hz

SR = synth.SR
TABLE_SIZE = 4096
LEVEL = 0.09  # 合竹(5〜6本)で、ピークがおよそ 0.5 になる音量

# 値の小さい順に割り当てる既定の合竹(合竹の名の竹が低い順)
DEFAULT_CHORDS = ["乞", "一", "工", "凢", "乙", "下", "十", "美", "行", "比"]

_SHO = INSTRUMENTS["sho"]


def chord_pipes(sym: str, mode: str = "平調", octave: int = 0) -> list[tuple[str, int]]:
    """合竹(または「単乙」のような単音)の竹 [(竹の名, オクターブ), ...]。"""
    c = _SHO.canonical(sym)
    if c is None:
        raise ValueError(f"笙の合竹 '{sym}' がありません")
    return [(p, octave) for p in _SHO._pipes(c, mode)]


def _table(f0: float) -> np.ndarray:
    x = np.arange(TABLE_SIZE + 1) * (2 * np.pi / TABLE_SIZE)  # 補間用に1点余分に持つ
    out = np.zeros(TABLE_SIZE + 1)
    for k, amp in synth.sho_harmonics(f0):
        out += amp * np.sin(k * x)
    return out


def _pipe_table(pipe: str, octave: int) -> np.ndarray:
    """竹1本の波形表(千は synth.SHO["sen_level"] だけ小さく)。"""
    t = _table(hz(SHO_PIPES[pipe], octave))
    return t * synth.SHO["sen_level"] if pipe == "千" else t


class _Voice:
    """鳴っている竹1本。gain は 0〜1 の指の開き具合で、target へ rate ずつ近づく。"""

    def __init__(self, table, freq, rng):
        self.table = table
        d = synth.SHO["detune_cents"]
        self.inc = freq * 2 ** (rng.uniform(-d, d) / 1200) / SR  # 1サンプルで進む周期
        self.phase = rng.uniform(0, 1)
        self.drift_w = 2 * np.pi * rng.uniform(synth.SHO["drift_rate_min"], synth.SHO["drift_rate_max"]) / SR
        self.drift_p = rng.uniform(0, 6)
        self.gain = 0.0
        self.target = 0.0
        self.rate = 0.0
        self.delay = 0  # 指が動き出すまでのサンプル数

    def render(self, n: int) -> np.ndarray:
        s = np.arange(1, n + 1)
        drift = 1 + synth.SHO["drift_depth"] * np.sin(self.drift_p + self.drift_w * s)
        self.drift_p = (self.drift_p + self.drift_w * n) % (2 * np.pi)
        ph = self.phase + np.cumsum(self.inc * drift)
        self.phase = ph[-1] % 1.0
        idx = (ph % 1.0) * TABLE_SIZE
        i0 = idx.astype(np.int64)
        fr = idx - i0
        w = self.table[i0] + (self.table[i0 + 1] - self.table[i0]) * fr
        return w * self._envelope(n) ** 1.5

    def _envelope(self, n: int):
        if self.delay <= 0 and self.gain == self.target:
            return self.gain
        g = np.full(n, self.gain)
        d = min(self.delay, n)
        self.delay = max(0, self.delay - n)
        if d < n:
            step = np.arange(1, n - d + 1) * self.rate
            if self.target > self.gain:
                seg = np.minimum(self.gain + step, self.target)
            else:
                seg = np.maximum(self.gain - step, self.target)
            g[d:] = seg
            self.gain = float(seg[-1])
        return g


class BlockConvolver:
    """一様分割の畳み込み(重複保存法)。長い残響 IR をブロックごとに掛ける。

    入力はモノラル、irs は (チャンネル数, 長さ)。出力は block サンプル遅れる。
    """

    def __init__(self, irs: np.ndarray, block: int = 512):
        irs = np.atleast_2d(irs)
        ch, m = irs.shape
        self.B = block
        self.P = -(-m // block)
        pad = np.zeros((ch, self.P * block))
        pad[:, :m] = irs
        H = np.fft.rfft(pad.reshape(ch, self.P, block), 2 * block, axis=2)
        # (周波数, ch, P) にして周波数ごとの行列積にする。入力は古い順に並ぶので、IR の区切りを逆順に持つ
        self.H = np.ascontiguousarray(H[:, ::-1].transpose(2, 0, 1))
        # 過去 P ブロックぶんの入力スペクトル。2周ぶん持ち、古い順の並びをコピーなしで取り出す
        self.X = np.zeros((block + 1, 2 * self.P), dtype=complex)
        self.pos = 0
        self.prev = np.zeros(block)
        self.inbuf = np.zeros(0)
        self.outbuf = np.zeros((ch, block))

    def _block(self, x: np.ndarray) -> np.ndarray:
        spec = np.fft.rfft(np.concatenate([self.prev, x]))
        self.prev = x
        self.X[:, self.pos] = spec
        self.X[:, self.pos + self.P] = spec
        recent = self.X[:, self.pos + 1 : self.pos + self.P + 1]
        self.pos = (self.pos + 1) % self.P
        Y = np.matmul(self.H, recent[:, :, None])[:, :, 0].T
        return np.fft.irfft(Y, 2 * self.B, axis=1)[:, self.B :]

    def process(self, x: np.ndarray) -> np.ndarray:
        buf = np.concatenate([self.inbuf, x])
        outs = [self.outbuf]
        while len(buf) >= self.B:
            outs.append(self._block(buf[: self.B]))
            buf = buf[self.B :]
        self.inbuf = buf
        out = np.concatenate(outs, axis=1)
        self.outbuf = out[:, len(x) :]
        return out[:, : len(x)]


class LiveSho:
    """リアルタイムの笙。process(n) を呼ぶたびに n サンプルぶんのステレオ波形を返す。

    set_chord() / set_pipes() / silence() は別スレッドから呼んでよい(次のブロックで反映)。
    """

    def __init__(self, reverb: float = 0.25, volume: float = 1.0, spread: float = 1.0,
                 swell: float = 1.5, seed: int | None = None, block: int = 512,
                 attack: float | None = None, release: float | None = None):
        self.reverb = reverb
        self.volume = volume
        # 手移りで加わる竹の立ち上がり・消える竹の消え際(秒)。None なら synth.SHO の値(譜面の合成と同じ)
        self.attack = attack
        self.release = release
        self.spread = spread  # 手移りのずれの大きさ(1 = 1拍1秒の曲と同じ)
        self.swell = swell    # 合竹が替わってから息が膨らみきるまでの秒数
        self._rng = np.random.default_rng(seed)
        self._cmds: collections.deque = collections.deque()
        self._voices: dict[tuple[str, int], _Voice] = {}
        self._tables: dict[tuple[str, int], np.ndarray] = {}
        self.prepare(0)
        self._current: set = set()
        self._since = 0           # 最後に合竹が替わってからのサンプル数
        self._breath_from = synth.SHO["breath_floor"]  # 替わり目での息の強さ(そこから新しい息へなめらかにつなぐ)
        self._conv = None
        if reverb > 0:
            irs = np.stack([synth.make_ir(), synth.make_ir()])
            # IR 冒頭の無音(プリディレイ)で、畳み込みの1ブロックの遅れを打ち消す
            lead = min(block, int(np.argmax(np.any(irs != 0, axis=0))))
            self._latency = block - lead
            self._conv = BlockConvolver(irs[:, lead:], block)
        self._stream = None
        self.chord: str | None = None

    # ---- 操作(どのスレッドからでも)

    def prepare(self, octave: int):
        """そのオクターブの竹の波形表を作っておく(オーディオスレッドで作ると間に合わないことがある)。"""
        for p in SHO_PIPES:
            if (p, octave) not in self._tables:
                self._tables[(p, octave)] = _pipe_table(p, octave)

    def set_chord(self, sym: str | None, mode: str = "平調", octave: int = 0):
        if sym is None:
            self.silence()
            return
        pipes = chord_pipes(sym, mode, octave)
        self.prepare(octave)
        self.chord = sym
        self._cmds.append(pipes)

    def set_pipes(self, pipes):
        """竹を直接指定する。pipes は [(竹の名, オクターブ), ...] または竹の名のリスト。"""
        keys = [(p, 0) if isinstance(p, str) else tuple(p) for p in pipes]
        for p, _ in keys:
            if p not in SHO_PIPES:
                raise ValueError(f"笙の竹 '{p}' がありません")
        for o in {o for _, o in keys}:
            self.prepare(o)
        self.chord = None
        self._cmds.append(keys)

    def silence(self):
        self.chord = None
        self._cmds.append([])

    # ---- 合成(オーディオスレッド)

    def _apply(self, keys):
        keys = set(keys)
        if keys == self._current:
            return
        starting = not self._current
        rng = self._rng
        P = synth.SHO
        for key in self._current - keys:   # 離す指: 少し遅れて順に離れる
            v = self._voices[key]
            v.target, v.rate = 0.0, 1 / synth._n(P["release"] if self.release is None else self.release)
            v.delay = synth._n(rng.uniform(0.0, P["release_lag"]) * self.spread)
        for key in keys - self._current:   # 押さえる指: 順に加わる
            v = self._voices.get(key)
            if v is None:
                if key not in self._tables:
                    self._tables[key] = _pipe_table(*key)
                v = self._voices[key] = _Voice(self._tables[key], hz(SHO_PIPES[key[0]], key[1]), rng)
            v.target = 1.0
            v.rate = 1 / synth._n(P["attack_first"] if starting else (P["attack"] if self.attack is None else self.attack))
            v.delay = synth._n(rng.uniform(0, 0.03) if starting
                               else rng.uniform(P["finger_min"], P["finger_max"]) * self.spread)
        if keys:
            self._breath_from = (self._breath_at(np.array([self._since]))[0] if self._current
                                 else P["breath_floor"])
            self._since = 0
        self._current = keys

    def _breath_at(self, s: np.ndarray) -> np.ndarray:
        """合竹ごとに少し弱く入って膨らむ息(吸う・吐くの替わり目でわずかに沈む)。"""
        x = np.clip(s / (self.swell * SR), 0, 1)
        fl = synth.SHO["breath_floor"]
        curve = fl + (1 - fl) * synth.smoothstep(x) ** 0.8
        return curve + (self._breath_from - fl) * np.exp(-s / (0.04 * SR))

    def process(self, n: int) -> np.ndarray:
        while self._cmds:
            self._apply(self._cmds.popleft())
        dry = np.zeros(n)
        for key in list(self._voices):
            v = self._voices[key]
            if v.gain == 0 and v.target == 0 and v.delay <= 0:
                del self._voices[key]
                continue
            dry += v.render(n)
        dry *= self._breath_at(self._since + np.arange(n)) * LEVEL * self.volume
        self._since += n
        out = np.repeat(dry[:, None], 2, axis=1)
        if self._conv is not None:
            wet = self._conv.process(dry).T
            out = out * (1 - self.reverb * 0.5) + wet * self.reverb
        return _soft_clip(out).astype(np.float32)

    @property
    def sounding(self) -> list[tuple[str, int]]:
        return sorted(k for k, v in self._voices.items() if v.target > 0)

    # ---- 再生

    def start(self, device=None, blocksize: int = 512, latency="low"):
        try:
            import sounddevice as sd  # type: ignore
        except ImportError:
            raise RuntimeError("リアルタイム再生には sounddevice が必要です (pip install sounddevice)") from None

        def callback(outdata, frames, time_info, status):
            try:
                outdata[:] = self.process(frames)
            except Exception:  # オーディオスレッドで落ちると止まるので、無音で続ける
                outdata.fill(0)

        self._stream = sd.OutputStream(samplerate=SR, channels=2, dtype="float32",
                                       blocksize=blocksize, device=device, latency=latency,
                                       callback=callback)
        self._stream.start()
        return self

    def stop(self, fade: float = 0.0):
        if fade > 0 and self._stream is not None:
            self.silence()
            time.sleep(fade)
        if self._stream is not None:
            self._stream.stop()
            self._stream.close()
            self._stream = None

    def __enter__(self):
        return self.start() if self._stream is None else self

    def __exit__(self, *exc):
        self.stop()


def _soft_clip(x: np.ndarray, knee: float = 0.8) -> np.ndarray:
    """knee までは素通しし、それを超える分だけ丸めて 1 未満に収める。"""
    a = np.abs(x)
    over = a > knee
    if not over.any():
        return x
    y = x.copy()
    y[over] = np.sign(x[over]) * (knee + (1 - knee) * np.tanh((a[over] - knee) / (1 - knee)))
    return y


# ================================================================ センサー値 → 合竹

class ChordMapper:
    """センサー値を合竹に割り当てる。値域を合竹の数で等分し、小さい値から順に並べる。

    - smooth: 値をならす時定数(秒)。ノイズで細かく揺れるのを抑える。
    - hysteresis: 隣の帯へ移るには、境目を帯の幅のこの割合だけ越える必要がある。
    - hold: 合竹を替えてから次に替えられるまでの最短秒数。
    - auto_range: True なら lo / hi を、これまでに来た値の最小・最大に合わせて広げる。
    """

    def __init__(self, chords=DEFAULT_CHORDS, lo: float = 0.0, hi: float = 1023.0,
                 smooth: float = 0.05, hysteresis: float = 0.15, hold: float = 0.4,
                 auto_range: bool = False):
        self.chords = list(chords)
        if not self.chords:
            raise ValueError("合竹を1つ以上指定してください")
        self.lo, self.hi = (None, None) if auto_range else (float(lo), float(hi))
        if not auto_range and self.hi == self.lo:
            raise ValueError("min と max が同じです")
        self.auto_range = auto_range
        self.smooth = smooth
        self.hysteresis = hysteresis
        self.hold = hold
        self.value: float | None = None
        self.index: int | None = None
        self._t = None
        self._changed = -math.inf

    def position(self, v: float) -> float:
        """値 v が何番目の帯のどこにあるか(0 〜 合竹の数)。"""
        n = len(self.chords)
        if self.hi == self.lo:
            return n / 2
        x = (v - self.lo) / (self.hi - self.lo) * n
        return min(max(x, 0.0), n - 1e-9)

    def update(self, value: float, now: float | None = None) -> str | None:
        """値を1つ受け取り、合竹が替わるときだけその合竹を返す。"""
        now = time.monotonic() if now is None else now
        if self.auto_range:
            self.lo = value if self.lo is None else min(self.lo, value)
            self.hi = value if self.hi is None else max(self.hi, value)
        if self.value is None or self.smooth <= 0:
            self.value = value
        else:
            a = 1 - math.exp(-max(0.0, now - self._t) / self.smooth)
            self.value += a * (value - self.value)
        self._t = now
        pos = self.position(self.value)
        cand = int(pos)
        if self.index is None:
            self.index, self._changed = cand, now
            return self.chords[cand]
        if cand == self.index or now - self._changed < self.hold:
            return None
        h = self.hysteresis
        if (cand > self.index and pos >= self.index + 1 + h) or (cand < self.index and pos <= self.index - h):
            self.index, self._changed = cand, now
            return self.chords[cand]
        return None


_NUM_RE = re.compile(r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")


def parse_line(line: str, channel: int = 0) -> float | None:
    """'512' / '512,300' / 'a:512 b:300' のような1行から channel 番目(0始まり)の数値を取り出す。"""
    nums = _NUM_RE.findall(line)
    if channel >= len(nums):
        return None
    try:
        return float(nums[channel])
    except ValueError:
        return None


# ================================================================ コマンドライン

def _serial_lines(port: str, baud: int):
    try:
        import serial  # type: ignore
    except ImportError:
        raise SystemExit("シリアル入力には pyserial が必要です (pip install pyserial)") from None
    with serial.Serial(port, baud, timeout=0.2) as ser:
        while True:
            raw = ser.readline()
            if raw:
                yield raw.decode("utf-8", errors="ignore")


def _stdin_lines():
    for line in sys.stdin:
        yield line


def _simulated_lines(period: float, lo: float, hi: float):
    """センサーの代わり: lo〜hi をゆっくり往復する値に、少しノイズを足して 50Hz で出す。"""
    rng = np.random.default_rng()
    t0 = time.monotonic()
    while True:
        t = time.monotonic() - t0
        x = 0.5 - 0.5 * math.cos(2 * math.pi * t / period)
        yield f"{lo + (hi - lo) * x + rng.normal(0, 0.01 * (hi - lo)):.2f}\n"
        time.sleep(0.02)


def _list_ports():
    try:
        from serial.tools import list_ports  # type: ignore
    except ImportError:
        raise SystemExit("シリアル入力には pyserial が必要です (pip install pyserial)") from None
    ports = list(list_ports.comports())
    if not ports:
        print("シリアルポートが見つかりません")
    for p in ports:
        print(f"{p.device}\t{p.description}")


def main(argv=None):
    # 日本語版 Windows の cp932 には「凢」がないので、出力先がパイプやファイルでも落ちないようにする
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")
    ap = argparse.ArgumentParser(
        prog="python -m gagaku.live",
        description="センサーの値で笙の合竹をリアルタイムに切り替えて鳴らす")
    src = ap.add_argument_group("入力")
    src.add_argument("--port", help="シリアルポート (例: COM3, /dev/ttyACM0)")
    src.add_argument("--baud", type=int, default=115200, help="ボーレート (既定: 115200)")
    src.add_argument("--stdin", action="store_true", help="標準入力から1行ずつ値を読む")
    src.add_argument("--keyboard", action="store_true",
                     help="PC のキーボードで合竹を鳴らす(小さなウィンドウを開く。A〜; に --chords の先頭10個)")
    src.add_argument("--simulate", type=float, nargs="?", const=20.0, metavar="秒",
                     help="センサーなしで試す(値域をこの秒数で往復する。既定: 20)")
    src.add_argument("--channel", type=int, default=0, help="1行に複数の値があるとき、使う値の番号 (0始まり)")
    src.add_argument("--list-ports", action="store_true", help="シリアルポートの一覧を出して終わる")
    mp = ap.add_argument_group("割り当て")
    mp.add_argument("--min", type=float, default=0.0, help="値の下限 (既定: 0)")
    mp.add_argument("--max", type=float, default=1023.0, help="値の上限 (既定: 1023)")
    mp.add_argument("--auto-range", action="store_true", help="来た値の最小・最大を値域にする")
    mp.add_argument("--chords", default=",".join(DEFAULT_CHORDS),
                    help="小さい値から順に割り当てる合竹 (既定: %(default)s)")
    mp.add_argument("--mode", default="平調", choices=MODES, help="調子 (双調では「十」の竹が替わる)")
    mp.add_argument("--octave", type=int, default=0, help="オクターブをずらす")
    mp.add_argument("--smooth", type=float, default=0.05, help="値をならす時定数・秒 (既定: 0.05)")
    mp.add_argument("--hysteresis", type=float, default=0.15, help="境目のヒステリシス・帯の幅に対する割合 (既定: 0.15)")
    mp.add_argument("--hold", type=float, default=0.4, help="合竹を替えたあと次に替えるまでの最短秒数 (既定: 0.4)")
    au = ap.add_argument_group("音")
    au.add_argument("--reverb", type=float, default=0.25, help="残響の量 0〜1 (既定: 0.25)")
    au.add_argument("--volume", type=float, default=1.0, help="音量 (既定: 1.0)")
    au.add_argument("--device", help="出力デバイスの番号か名前")
    au.add_argument("--blocksize", type=int, default=512, help="1回に作るサンプル数 (既定: 512)")
    au.add_argument("--list-devices", action="store_true", help="出力デバイスの一覧を出して終わる")
    args = ap.parse_args(argv)

    if args.list_ports:
        _list_ports()
        return
    if args.list_devices:
        import sounddevice as sd  # type: ignore
        print(sd.query_devices())
        return

    chords = [c.strip() for c in re.split(r"[,、\s]+", args.chords) if c.strip()]
    for c in chords:
        chord_pipes(c, args.mode)  # 名前の誤りをここで知らせる
    device = int(args.device) if args.device and args.device.isdigit() else args.device
    if args.keyboard:
        from .live_keyboard import run
        run(chords, args.mode, args.octave, reverb=args.reverb, volume=args.volume,
            device=device, blocksize=args.blocksize)
        return
    if args.port:
        lines = _serial_lines(args.port, args.baud)
    elif args.stdin:
        lines = _stdin_lines()
    elif args.simulate is not None:
        lines = _simulated_lines(args.simulate, args.min, args.max)
    else:
        ap.error("--port / --stdin / --simulate / --keyboard のどれかを指定してください")

    mapper = ChordMapper(chords, args.min, args.max, smooth=args.smooth,
                         hysteresis=args.hysteresis, hold=args.hold, auto_range=args.auto_range)
    sho = LiveSho(reverb=args.reverb, volume=args.volume, block=args.blocksize)
    sho.start(device=device, blocksize=args.blocksize)
    print("笙を鳴らしています。Ctrl+C で止めます。")
    try:
        for line in lines:
            v = parse_line(line, args.channel)
            if v is None:
                continue
            chord = mapper.update(v)
            if chord is not None:
                sho.set_chord(chord, args.mode, args.octave)
                print(f"{v:10.2f} → {chord}  ({' '.join(p for p, _ in chord_pipes(chord, args.mode))})")
    except KeyboardInterrupt:
        pass
    finally:
        sho.stop(fade=0.6)


if __name__ == "__main__":
    main()
