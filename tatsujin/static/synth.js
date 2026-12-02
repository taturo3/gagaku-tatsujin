// 雅楽の達人 — ブラウザで鳴らす、リアルタイムの笙・竜笛・篳篥。
// Python の gagaku/live.py(LiveSho)・tatsujin/wind.py(LiveWind)を移したもの。
// 波形表・息の音などの素材はサーバーの /api/voice.bin(tatsujin/assets.py)から受け取る。
//
// このファイルは、ページから(import)も、AudioWorklet(音の専用スレッド)からも読み込む。
// AudioWorklet が使えない(https でない LAN のアドレスで開いた)ときは、ページ側の ScriptProcessor で鳴らす。

const smoothstep = (x) => { x = x < 0 ? 0 : x > 1 ? 1 : x; return x * x * (3 - 2 * x); };

function rng(seed) {   // 決まった並びの乱数(mulberry32)
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ================================================================ 笙
class ShoPipe {
  constructor(table, freq, rand, P, sr) {
    this.table = table;
    this.N = table.length - 1;
    const d = P.detune_cents;
    this.inc = (freq * 2 ** ((rand() * 2 - 1) * d / 1200)) / sr;
    this.phase = rand();
    this.driftW = (2 * Math.PI * (P.drift_rate_min + rand() * (P.drift_rate_max - P.drift_rate_min))) / sr;
    this.driftP = rand() * 6;
    this.depth = P.drift_depth;
    this.gain = 0; this.target = 0; this.rate = 0; this.delay = 0;
  }

  // n サンプルを dry に足す
  render(dry, n) {
    const t = this.table, N = this.N;
    for (let i = 0; i < n; i++) {
      if (this.delay > 0) this.delay--;
      else if (this.gain !== this.target) {
        this.gain = this.target > this.gain ? Math.min(this.gain + this.rate, this.target)
                                            : Math.max(this.gain - this.rate, this.target);
      }
      this.driftP += this.driftW;
      this.phase += this.inc * (1 + this.depth * Math.sin(this.driftP));
      this.phase -= Math.floor(this.phase);
      const x = this.phase * N, k = x | 0, fr = x - k;
      dry[i] += (t[k] + (t[k + 1] - t[k]) * fr) * this.gain ** 1.5;
    }
    if (this.driftP > 1e4) this.driftP %= 2 * Math.PI;
  }
}

export class ShoSynth {
  constructor(meta, arrays, sr) {
    this.meta = meta; this.arrays = arrays; this.sr = sr;
    this.P = meta.params;
    this.rand = rng(1234);
    this.voices = new Map();
    this.current = new Set();
    this.since = 0;
    this.breathFrom = this.P.breath_floor;
    this.dry = new Float32Array(4096);
  }

  n(sec) { return Math.max(1, Math.round(sec * this.sr)); }

  breathAt(s) {
    const fl = this.P.breath_floor;
    const x = Math.min(1, Math.max(0, s / (this.meta.swell * this.sr)));
    return fl + (1 - fl) * smoothstep(x) ** 0.8 + (this.breathFrom - fl) * Math.exp(-s / (0.04 * this.sr));
  }

  setChord(label) { this.apply(this.meta.chords[label] || []); }
  silence() { this.apply([]); }
  onset() {}

  apply(pipes) {
    const keys = new Set(pipes);
    if (keys.size === this.current.size && [...keys].every((k) => this.current.has(k))) return;
    const P = this.P, r = this.rand, spread = this.meta.spread;
    const starting = this.current.size === 0;
    for (const k of this.current) {           // 離す指: 少し遅れて順に離れる
      if (keys.has(k)) continue;
      const v = this.voices.get(k);
      v.target = 0; v.rate = 1 / this.n(P.release);
      v.delay = this.n(r() * P.release_lag * spread);
    }
    for (const k of keys) {                   // 押さえる指: 順に加わる
      if (this.current.has(k)) continue;
      let v = this.voices.get(k);
      if (!v) {
        const p = this.meta.pipes[k];
        v = new ShoPipe(this.arrays[p.table], p.freq, r, P, this.sr);
        this.voices.set(k, v);
      }
      v.target = 1;
      v.rate = 1 / this.n(starting ? P.attack_first : P.attack);
      v.delay = this.n(starting ? r() * 0.03 : (P.finger_min + r() * (P.finger_max - P.finger_min)) * spread);
    }
    if (keys.size) {
      this.breathFrom = this.current.size ? this.breathAt(this.since) : P.breath_floor;
      this.since = 0;
    }
    this.current = keys;
  }

  // L・R に n サンプルを書く(笙は真ん中に置く)
  process(L, R, n) {
    if (this.dry.length < n) this.dry = new Float32Array(n);
    const dry = this.dry;
    dry.fill(0, 0, n);
    for (const [k, v] of this.voices) {
      if (v.gain === 0 && v.target === 0 && v.delay <= 0) { this.voices.delete(k); continue; }
      v.render(dry, n);
    }
    const lv = this.meta.level;
    for (let i = 0; i < n; i++) {
      const y = dry[i] * this.breathAt(this.since + i) * lv;
      L[i] = y; R[i] = y;
    }
    this.since += n;
  }
}

// ================================================================ 竜笛・篳篥
export class WindSynth {
  constructor(meta, arrays, sr) {
    this.meta = meta; this.arrays = arrays; this.sr = sr;
    this.kind = meta.kind;
    this.P = meta.params;
    const nz = meta.noise;
    this.nz = {};
    for (const k in nz) this.nz[k] = arrays[nz[k]];
    this.NL = meta.noise_len;
    this.npos = 0;
    this.freq = 0; this.high = 0; this.highTarget = 0;
    this.table = null; this.prevTable = null; this.xf = 1;
    this.phase = 0;
    this.bend = null; this.bendPos = 0;      // これから先の高さのずれ(セント)
    this.chiff = null; this.chiffPos = 0;
    this.env = 0; this.on = false;
    this.age = 0; this.swellFrom = 1; this.t = 0;
  }

  n(sec) { return Math.max(1, Math.round(sec * this.sr)); }

  swellLevel() {
    const fl = 1 - this.P.swell;
    return fl + (1 - fl) * smoothstep(this.age / (this.meta.swell_time * this.sr));
  }

  addBend(curve) {
    if (!curve || !curve.length) return;
    const rest = this.bend ? this.bend.length - this.bendPos : 0;
    const out = new Float32Array(Math.max(rest, curve.length));
    for (let i = 0; i < rest; i++) out[i] = this.bend[this.bendPos + i];
    for (let i = 0; i < curve.length; i++) out[i] += curve[i];
    this.bend = out; this.bendPos = 0;
  }

  glide(interval) {   // 前の音(interval セント下)から新しい音へ移るカーブ
    const P = this.P, g = this.n(P.glide_time);
    if (g < 2 || interval === 0) return null;
    const out = new Float32Array(g);
    for (let i = 0; i < g; i++) {
      const x = i / (g - 1);
      if (this.kind === "hichiriki") {
        if (interval > 0) {   // 上行: いったん前の音より下げてから押し上げる(塩梅)
          out[i] = x < 0.45 ? -interval - P.anbai_dip * Math.sin(Math.PI * Math.min(1, x / 0.45))
                            : -interval * (1 - smoothstep((x - 0.45) / 0.55));
        } else {              // 下行: 少し沈んで戻る
          out[i] = -interval * (1 - smoothstep(x)) - P.down_sink * Math.sin(Math.PI * Math.min(1, Math.max(0, (x - 0.5) / 0.5)));
        }
      } else {
        out[i] = -interval * (1 - smoothstep(x)) - P.glide_push * Math.sin(Math.PI * x);
      }
    }
    return out;
  }

  onset() {   // 吹き始め: 下からすくい上げて入る(竜笛は息の当たる音も)
    if (!this.table) return;
    const L = this.n(this.meta.start_time), P = this.P;
    const c = new Float32Array(L);
    for (let i = 0; i < L; i++) c[i] = P.start_bend * (1 - i / (L - 1)) ** P.rise_shape;
    this.bend = null; this.addBend(c);
    if (this.kind === "ryuteki") { this.chiff = this.nz.chiff; this.chiffPos = 0; }
    this.swellFrom = 1 - P.swell; this.age = 0;
  }

  setChord(label) {
    const note = this.meta.notes[label];
    if (!note) { this.silence(); return; }
    const table = this.arrays[note.table], f = note.freq;
    const first = !this.table || (!this.on && this.env <= 1e-3);
    if (first) {
      this.table = table; this.prevTable = null; this.xf = 1;
      this.high = note.high ? 1 : 0;
      this.onset();
    } else if (f !== this.freq || table !== this.table) {
      this.addBend(this.glide(1200 * Math.log2(f / this.freq)));
      this.prevTable = this.table; this.table = table; this.xf = 0;
      this.swellFrom = this.swellLevel(); this.age = 0;
    }
    this.freq = f; this.on = true;
    this.highTarget = note.high ? 1 : 0;
  }

  silence() { this.on = false; }

  process(L, R, n) {
    if (!this.table) { L.fill(0, 0, n); R.fill(0, 0, n); return; }
    const P = this.P, sr = this.sr, nz = this.nz, NL = this.NL, ry = this.kind === "ryuteki";
    const T = this.table, N = T.length - 1;
    const g = Math.max(1, this.n(P.glide_time));
    const rate = 1 / this.n(this.on ? P.attack : P.release);
    const fl = 1 - P.swell, swT = this.meta.swell_time * sr, h03 = 1 / this.n(0.03);
    const [pl, pr] = this.meta.pan;
    const vibW = (2 * Math.PI * P.vib_rate) / sr;
    for (let i = 0; i < n; i++) {
      const np = this.npos;
      this.npos = np + 1 === NL ? 0 : np + 1;
      // 高さ: 譜字の高さ × (移る・すくい上げのずれ + 長い音の揺れ + 息の揺れ)
      let cents = 0;
      if (this.bend) {
        cents += this.bend[this.bendPos++];
        if (this.bendPos >= this.bend.length) this.bend = null;
      }
      const depth = Math.min(1, Math.max(0, (this.age / sr - P.vib_delay) / 0.6));
      cents += depth * P.vib_depth * Math.sin(vibW * this.t);
      if (ry) cents += nz.jitter[np] * P.jitter_cents;
      this.phase += (this.freq * 2 ** (cents / 1200)) / sr;
      this.phase -= Math.floor(this.phase);
      const x = this.phase * N, k = x | 0, fr = x - k;
      let tone = T[k] + (T[k + 1] - T[k]) * fr;
      if (this.prevTable) {   // 前の音色から移る
        const O = this.prevTable;
        const old = O[k] + (O[k + 1] - O[k]) * fr;
        this.xf = Math.min(1, this.xf + 1 / g);
        tone = old + (tone - old) * this.xf;
        if (this.xf >= 1) this.prevTable = null;
      }
      // 包絡と、吹き込むにつれての膨らみ
      this.env = this.on ? Math.min(1, this.env + rate) : Math.max(0, this.env - rate);
      const sw = fl + (1 - fl) * smoothstep(this.age / swT) + (this.swellFrom - fl) * Math.exp(-this.age / (0.04 * sr));
      let y;
      if (ry) {
        this.high += Math.max(-h03, Math.min(h03, this.highTarget - this.high));
        const s = 0.5 + 0.5 * Math.sin(2 * Math.PI * this.phase - 0.6);
        const pulse = 0.55 + 0.45 * s * s;
        const breath = (nz.f1[np] * P.breath1 + nz.f2[np] * P.breath2
                        + nz.hi[np] * (P.breath_hi + P.breath_hi_seme * this.high)) * pulse;
        y = (tone * (1 + nz.shimmer[np] * P.shimmer) + breath) * sw * this.env;
        if (this.chiff) {
          y += this.chiff[this.chiffPos++] * P.chiff * this.env;
          if (this.chiffPos >= this.chiff.length) this.chiff = null;
        }
      } else {
        y = (tone + nz.breath[np] + nz.hiss[np]) * sw * this.env;
      }
      y *= P.level;
      L[i] = y * pl; R[i] = y * pr;
      this.age++; this.t++;
    }
  }
}

export function makeSynth(meta, arrays, sr) {
  return meta.kind === "sho" ? new ShoSynth(meta, arrays, sr) : new WindSynth(meta, arrays, sr);
}

// ================================================================ 鳴らす側(AudioWorklet と ScriptProcessor の共通部分)
// 握る力から決まる大きさ(gain)をブロックの中でなめらかに変え、吹き始めを知らせる
export class MelodyRenderer {
  constructor(sr) { this.sr = sr; this.synth = null; this.gain = 0; this.target = 0; }

  handle(m) {
    if (m.type === "init") { this.synth = makeSynth(m.meta, m.arrays, this.sr); this.gain = 0; }
    else if (!this.synth) return;
    else if (m.type === "chord") this.synth.setChord(m.label);
    else if (m.type === "silence") this.synth.silence();
    else if (m.type === "gain") this.target = m.value;
  }

  render(L, R, n) {
    if (!this.synth) { L.fill(0, 0, n); R.fill(0, 0, n); return; }
    const g0 = this.gain, g1 = this.target;
    if (g0 <= 1e-6 && g1 > 1e-6) this.synth.onset();
    this.synth.process(L, R, n);
    for (let i = 0; i < n; i++) {
      const g = g0 + ((g1 - g0) * i) / n;
      L[i] *= g; R[i] *= g;
    }
    this.gain = g1;
  }
}

if (typeof registerProcessor === "function") {
  registerProcessor("melody", class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.r = new MelodyRenderer(sampleRate);
      this.port.onmessage = (e) => this.r.handle(e.data);
    }
    process(inputs, outputs) {
      const out = outputs[0];
      this.r.render(out[0], out[1] || out[0], out[0].length);
      return true;
    }
  });
}
