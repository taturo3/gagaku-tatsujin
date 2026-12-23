// 雅楽の達人 — 各自の端末での演奏(一人ずつ完全に別々。音もこの端末から出る)。
// サーバー側の tatsujin/game.py(判定・採点・持ち替えの間)と tatsujin/sensors.py(傾き → 合竹)を移したもの。
// 素材(譜面・伴奏・音源の素材)はサーバーの /api/prepare などから受け取り、あとはこの端末だけで動く。

import { MelodyRenderer } from "./synth.js";

const PLAYABLE = { sho: "笙", ryuteki: "竜笛", hichiriki: "篳篥" };
const GRADES = ["優", "良", "不可"];
const STORE_KEY = "gagaku-tatsujin-settings";

// この端末の設定(tatsujin/config.py の既定値と同じ)。画面の「設定」で変えると、この端末にだけ保存する
const DEFAULTS = {
  instrument: "sho", song: "etenraku_hyojo.gaku",
  chords: ["乞", "一", "工", "凢", "乙", "下", "十", "美", "行", "比"],
  hysteresis: 0.15, hold: 0.03, switch_mode: "sustain",
  grip_deadzone: 0.06, grip_curve: 0.7,
  great_window: 0.07, good_window: 0.15, grace: 0.3, switch_gap_enabled: true, switch_gap: 0.5, count_in: 3.0,
  input_latency_ms: 0, background_volume: 1.0, melody_level: 0.75,
};

function loadSettings() {
  const cfg = JSON.parse(JSON.stringify(DEFAULTS));
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
    for (const k in saved) if (k in DEFAULTS) cfg[k] = saved[k];
  } catch (e) { /* 保存できない端末(プライベートモードなど) */ }
  return cfg;
}

const bisectRight = (a, x) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (x < a[m]) hi = m; else lo = m + 1; } return lo; };
const bisectLeft = (a, x) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } return lo; };

// ================================================================ 傾き → 合竹(gagaku/live.py の ChordMapper)
class ChordMapper {
  constructor(chords, hysteresis, hold) {
    this.chords = chords; this.h = hysteresis; this.hold = hold;
    this.index = null; this.changed = -Infinity;
  }
  update(deg, now) {
    const n = this.chords.length;
    const pos = Math.min(Math.max((deg / 180) * n, 0), n - 1e-9);
    const cand = Math.floor(pos);
    if (this.index === null) { this.index = cand; this.changed = now; return; }
    if (cand === this.index || now - this.changed < this.hold) return;
    if ((cand > this.index && pos >= this.index + 1 + this.h) || (cand < this.index && pos <= this.index - this.h)) {
      this.index = cand; this.changed = now;
    }
  }
}

// ================================================================ 入力(キーボード・画面のタッチ)
class LocalInput {
  constructor(game) {
    this.g = game;
    this.choices = [...game.cfg.chords];
    this.reset();
    this.angle = 90; this.grip = 0; this.volume = 0; this.switch = false;
    this.feet = { left: false, right: false };
    this.commit = false;
  }

  reset() {
    const c = this.g.cfg;
    this.mapper = new ChordMapper(this.choices, c.hysteresis, c.hold);
    this.pointed = null; this.chord = null;
  }

  setChoices(choices) { this.choices = [...choices]; this.reset(); this.set({}); }

  // 値を受け取る(angle 0〜180 / grip 0〜1 / switch / left / right)。どれかだけでもよい
  set(v) {
    const now = performance.now() / 1000;
    const c = this.g.cfg;
    if (v.angle != null) this.angle = Math.min(180, Math.max(0, +v.angle));
    this.mapper.update(this.angle, now);
    this.pointed = this.choices[this.mapper.index] ?? null;
    if (v.switch != null) {
      const sw = !!+v.switch;
      if (c.switch_mode === "commit" && sw && !this.switch) this.commit = true;
      this.switch = sw;
    }
    if (v.grip != null) {
      this.grip = Math.min(1, Math.max(0, +v.grip));
      const dz = c.grip_deadzone;
      this.volume = this.grip < dz ? 0 : ((this.grip - dz) / (1 - dz)) ** c.grip_curve;
    }
    // スイッチの決まりに従って、選んでいる合竹を決める
    let nw = this.chord;
    if (c.switch_mode === "sustain") nw = this.pointed;   // 音を伸ばすのは鳴らすとき(holding)
    else if (c.switch_mode === "hold") { if (!this.switch) nw = this.pointed; }
    else if (c.switch_mode === "commit") { if (this.commit || this.chord == null) { nw = this.pointed; this.commit = false; } }
    else nw = this.pointed;
    if (nw !== this.chord) { this.chord = nw; this.g.syncMelody(); }
    for (const lane of ["left", "right"]) {
      if (v[lane] == null) continue;
      const on = !!+v[lane];
      if (on && !this.feet[lane]) this.g.hit(lane);
      this.feet[lane] = on;
    }
  }

  snapshot() {
    return {
      angle: this.angle, pointed: this.pointed, chord: this.chord, grip: this.grip, volume: this.volume,
      has_grip: true, switch: this.switch, feet: { ...this.feet },
      foot_level: { left: this.feet.left ? 1 : 0, right: this.feet.right ? 1 : 0 },
      foot_threshold: 0.5, calibrating: false, raw: {}, rate: 0,
    };
  }
}

// ================================================================ 演奏
export class LocalGame {
  constructor() {
    this.cfg = loadSettings();
    this.mode = "game";
    this.state = "loading";
    this.progress = 0;
    this.error = null;
    this.assets = new Map();   // "曲|楽器" → {chart, bg(AudioBuffer), voice:{meta, arrays}, strokes}
    this.cur = null;
    this.result = null;
    this.input = new LocalInput(this);
    this.sounding = null; this.shoVolume = 0; this.heldVolume = null;
    this.switches = []; this.switchStarts = []; this.cuts = []; this.starts = [];
    this.lanes = { left: { notes: [], times: [] }, right: { notes: [], times: [] } };
    this.ctx = null; this.melody = null; this.bgSrc = null; this.t0 = null;
    this.resetScores();
    this.loadSong(this.cfg.song, this.cfg.instrument);
  }

  // ------------------------------------------------------------ 音の準備(初めて「開始」を押したときに音を出せるようにする)
  audio() {
    if (this.ctx) return this.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    let ctx;
    try { ctx = new AC({ sampleRate: 44100, latencyHint: "interactive" }); } catch (e) { ctx = new AC(); }
    this.ctx = ctx;
    // 仕上げ: 大きくなりすぎたところだけ丸める(サーバーの音と同じく、0.9 から上を柔らかく)。
    // WaveShaper は入力 -1〜1 に曲線を当てるので、半分にして入れ、曲線の側で 2 倍の値に当てる
    const clip = ctx.createWaveShaper();
    const curve = new Float32Array(4096);
    for (let i = 0; i < curve.length; i++) {
      const x = (i / (curve.length - 1)) * 4 - 2, a = Math.abs(x), k = 0.9;
      curve[i] = a <= k ? x : Math.sign(x) * (k + (1 - k) * Math.tanh((a - k) / (1 - k)));
    }
    clip.curve = curve;
    clip.connect(ctx.destination);
    this.out = ctx.createGain();      // 伴奏・吹く楽器・鞨鼓はすべてここへ
    this.out.gain.value = 0.5;
    this.out.connect(clip);
    this.bgGain = ctx.createGain();
    this.bgGain.connect(this.out);
    return ctx;
  }

  async setupMelody(voice) {
    const ctx = this.audio();
    if (!this.melodyNode) {
      const dry = ctx.createGain(), send = ctx.createGain(), conv = ctx.createConvolver();
      send.channelCount = 1; send.channelCountMode = "explicit";   // 残響へはモノラルで送る
      conv.normalize = false;
      dry.connect(this.out); send.connect(conv); conv.connect(this.out);
      this.dryGain = dry; this.sendGain = send; this.conv = conv;
      // 音の専用スレッド(AudioWorklet)が使えれば使う。https でない LAN のアドレスでは使えないので ScriptProcessor で鳴らす
      if (ctx.audioWorklet && window.isSecureContext) {
        try {
          await ctx.audioWorklet.addModule("synth.js");
          const node = new AudioWorkletNode(ctx, "melody", { numberOfInputs: 0, outputChannelCount: [2] });
          this.melodyNode = node;
          this.post = (m, transfer) => node.port.postMessage(m, transfer || []);
          this.audioPath = "AudioWorklet";
        } catch (e) { this.melodyNode = null; }
      }
      if (!this.melodyNode) {
        const r = new MelodyRenderer(ctx.sampleRate);
        const node = ctx.createScriptProcessor(1024, 0, 2);
        node.onaudioprocess = (e) => {
          const b = e.outputBuffer;
          r.render(b.getChannelData(0), b.getChannelData(1), b.length);
        };
        this.melodyNode = node;
        this.post = (m) => r.handle(m);
        this.audioPath = "ScriptProcessor";
      }
      this.melodyNode.connect(dry);
      this.melodyNode.connect(send);
    }
    const { meta, arrays } = voice;
    const copy = {};
    for (const k in arrays) copy[k] = arrays[k].slice();   // 音のスレッドへ渡す(この端末の分は残す)
    this.post({ type: "init", meta, arrays: copy }, Object.values(copy).map((a) => a.buffer));
    const r = meta.reverb;
    this.dryGain.gain.value = 1 - r * 0.5;
    this.sendGain.gain.value = r;
    const ir = ctx.createBuffer(2, voice.arrays.ir_l.length, meta.sr);
    ir.copyToChannel(voice.arrays.ir_l, 0);
    ir.copyToChannel(voice.arrays.ir_r.subarray(0, voice.arrays.ir_l.length), 1);
    this.conv.buffer = ir;
    this.sounding = null; this.lastGain = -1;
  }

  // ------------------------------------------------------------ 曲・楽器
  key(song, inst) { return `${song}|${inst}`; }

  async loadSong(song, instrument) {
    instrument = instrument || this.cfg.instrument;
    this.stop();
    const seq = (this.loadSeq = (this.loadSeq || 0) + 1);
    this.state = "loading"; this.progress = 0; this.error = null;
    const key = this.key(song, instrument);
    try {
      let a = this.assets.get(key);
      if (!a) {
        a = await this.fetchAssets(song, instrument, seq);
        if (seq !== this.loadSeq) return;
        this.assets.set(key, a);
      }
      if (seq !== this.loadSeq) return;
      this.cur = a;
      this.cfg.song = song; this.cfg.instrument = instrument;
      this.indexChart();
      this.input.setChoices(a.chart.choices);
      await this.setupMelody(a.voice);
      this.state = "ready";
    } catch (e) {
      if (seq !== this.loadSeq) return;
      this.error = String(e.message || e);
      this.state = this.cur ? "ready" : "error";
    }
  }

  async fetchAssets(song, instrument, seq) {
    const q = `song=${encodeURIComponent(song)}&instrument=${instrument}`;
    // サーバーが伴奏を合成し終えるのを待つ(初めての曲・楽器は 1 分ほど)
    for (;;) {
      const r = await fetch(`/api/prepare?${q}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "準備できません");
      if (j.state === "error") throw new Error(j.error);
      if (seq !== this.loadSeq) throw new Error("取り消し");
      this.progress = 0.6 * j.progress;
      if (j.state === "ready") break;
      await new Promise((res) => setTimeout(res, 300));
    }
    const chart = await (await fetch(`/api/song-chart?${q}`)).json();
    const voiceBuf = await (await fetch(`/api/voice.bin?${q}`)).arrayBuffer();
    this.progress = 0.65;
    const wav = await this.download(`/api/background.wav?${q}`, (f) => { this.progress = 0.65 + 0.3 * f; });
    const ctx = this.audio();
    const bg = await new Promise((res, rej) => ctx.decodeAudioData(wav, res, rej));
    this.progress = 1;
    const voice = parseBundle(voiceBuf);
    const strokes = {};
    for (const lane of ["left", "right"]) {
      const l = voice.arrays[`stroke_${lane}_l`], r = voice.arrays[`stroke_${lane}_r`];
      const b = ctx.createBuffer(2, l.length, voice.meta.sr);
      b.copyToChannel(l, 0); b.copyToChannel(r, 1);
      strokes[lane] = b;
    }
    return { chart, bg, voice, strokes };
  }

  async download(url, onProgress) {
    const r = await fetch(url);
    if (!r.ok) throw new Error("伴奏を受け取れません");
    const total = +r.headers.get("Content-Length") || 0;
    if (!r.body || !total) return await r.arrayBuffer();
    const reader = r.body.getReader();
    const out = new Uint8Array(total);
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.set(value, got); got += value.length;
      onProgress(got / total);
    }
    return out.buffer;
  }

  get chart() { return this.cur && this.cur.chart; }

  indexChart() {
    const ch = this.chart;
    const m = ch.melody;
    this.starts = m.map((s) => s.start);
    // 持ち替えの間: 合竹が替わる前の switch_gap 秒(前の合竹の長さの半分まで)。楽譜ではそこで打ち切って空白にする
    const gap = this.cfg.switch_gap_enabled ? Math.max(0, +this.cfg.switch_gap) : 0;
    this.cuts = m.map((s) => s.end);
    this.switches = [];
    for (let i = 1; i < m.length; i++) {
      const a = m[i - 1], b = m[i];
      if (gap <= 0 || a.chord === b.chord) continue;
      const s0 = Math.max(b.start - gap, (a.start + a.end) / 2);
      if (s0 < b.start) { this.cuts[i - 1] = Math.min(a.end, s0); this.switches.push([s0, b.start, b]); }
    }
    this.switchStarts = this.switches.map((w) => w[0]);
    for (const lane of ["left", "right"]) {
      const notes = ch.kakko.filter((n) => n.lane === lane);
      this.lanes[lane] = { notes, times: notes.map((n) => n.t) };
    }
  }

  chartJson() {
    const ch = this.chart;
    if (!ch) return null;
    return { ...ch, melody: ch.melody.map((s, i) => ({ ...s, cut: this.cuts[i] })) };
  }

  // ------------------------------------------------------------ 時計(耳に届いている、曲の頭からの秒数)
  time() {
    if (this.t0 == null || !this.ctx) return null;
    const ctx = this.ctx;
    let now = ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
    if (ctx.getOutputTimestamp) {
      const ts = ctx.getOutputTimestamp();
      if (ts.contextTime > 0 && ts.performanceTime > 0) now = ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
    }
    return now - this.t0;
  }

  playing() { return this.state === "countin" || this.state === "playing"; }

  // ------------------------------------------------------------ 開始・停止
  async start() {
    if (this.state === "loading" || this.state === "error") throw new Error("曲を準備しています");
    const ctx = this.audio();
    await ctx.resume();
    this.stop();
    this.resetScores();
    this.result = null;
    if (this.mode === "game") {
      const src = ctx.createBufferSource();
      src.buffer = this.cur.bg;
      src.connect(this.bgGain);
      this.bgGain.gain.value = this.cfg.background_volume;
      this.t0 = ctx.currentTime + 0.1 + this.cfg.count_in;
      src.start(this.t0);
      this.bgSrc = src;
      this.state = "countin";
    } else {
      this.state = "free";
    }
  }

  stop() {
    if (this.bgSrc) { try { this.bgSrc.stop(); } catch (e) { /* もう止まっている */ } this.bgSrc = null; }
    if (this.playing() || this.state === "free") this.state = "ready";
    this.t0 = null;
  }

  finish() {
    this.stop();
    this.result = this.score();
    this.state = "result";
  }

  setMode(mode) {
    if (!["game", "free"].includes(mode)) throw new Error("mode は game か free です");
    this.stop(); this.mode = mode;
  }

  // ------------------------------------------------------------ 採点
  resetScores() {
    this.judgedTime = 0; this.matchTime = 0;
    this.noteGrade = new Map(); this.counts = { "優": 0, "良": 0, "不可": 0 };
    this.judgments = []; this.seq = 0; this.lastT = null; this.matching = false;
  }

  score() {
    const ch = this.chart;
    const total = ch ? ch.kakko.length : 0;
    const ok = this.counts["優"] + this.counts["良"];
    const m = this.judgedTime > 0 ? this.matchTime / this.judgedTime : 0;
    const h = total ? ok / total : null;
    return { points: Math.round(100 * (h != null ? (m + h) / 2 : m)), match: m, match_time: this.matchTime,
             judged_time: this.judgedTime, hits: ok, total, counts: { ...this.counts } };
  }

  judge(note, grade, t) {
    this.noteGrade.set(note.id, grade);
    this.counts[grade]++;
    this.seq++;
    this.judgments.push({ seq: this.seq, id: note.id, lane: note.lane, grade,
                          dt: grade === "不可" ? null : Math.round((t - note.t) * 1000) / 1000 });
    if (this.judgments.length > 40) this.judgments.shift();
  }

  // 足を踏んだ: 踏んだ側の桴で1打だけ鳴らし、ゲーム中なら譜面と照らし合わせる
  hit(lane) {
    if (!this.cur || !this.ctx) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.cur.strokes[lane];
    src.connect(this.out);
    src.start();
    if (this.mode !== "game" || !this.playing()) return;
    const t = this.time() - this.cfg.input_latency_ms / 1000;
    const note = this.nearest(lane, t);
    if (note) this.judge(note, Math.abs(t - note.t) <= this.cfg.great_window ? "優" : "良", t);
    else { this.seq++; this.judgments.push({ seq: this.seq, id: null, lane, grade: "空", dt: null }); }
  }

  nearest(lane, t) {
    const { notes, times } = this.lanes[lane];
    const win = this.cfg.good_window;
    let best = null;
    for (let i = bisectLeft(times, t - win); i < times.length && times[i] <= t + win; i++) {
      const n = notes[i];
      if (!this.noteGrade.has(n.id) && (!best || Math.abs(n.t - t) < Math.abs(best.t - t))) best = n;
    }
    return best;
  }

  // ------------------------------------------------------------ 吹く楽器を鳴らす(持ち替えの間は前の音を保つ)
  holding() {   // いま鳴っている音を保つか: スイッチで音を伸ばしている間と、持ち替えの間
    if (this.cfg.switch_mode === "sustain" && this.input.switch) return true;
    return this.mode === "game" && this.playing() && this.chart != null && this.switchAt(this.time()) != null;
  }

  syncMelody(holding = this.holding()) {
    if (holding || !this.post) return;
    const c = this.input.chord;
    if (c !== this.sounding) {
      this.sounding = c;
      this.post(c == null ? { type: "silence" } : { type: "chord", label: c });
    }
  }

  applyVolume(holding) {
    let v = this.input.volume;
    if (holding) {
      if (this.heldVolume == null) this.heldVolume = this.shoVolume;   // 間に入る直前に鳴っていた大きさ
      v = this.heldVolume = Math.max(v, this.heldVolume);
    } else this.heldVolume = null;
    this.shoVolume = v;
    const g = v * this.cur.voice.meta.live_scale * this.cfg.melody_level;
    if (this.post && Math.abs(g - this.lastGain) > 1e-6) { this.lastGain = g; this.post({ type: "gain", value: g }); }
  }

  // ------------------------------------------------------------ 毎フレーム
  tick() {
    if (!this.cur || this.state === "loading") return;
    const holding = this.holding();
    this.syncMelody(holding);
    this.applyVolume(holding);
    if (!this.playing()) { this.matching = false; return; }
    const t = this.time();
    if (this.state === "countin" && t >= 0) this.state = "playing";
    const last = this.lastT;
    this.lastT = t;
    if (last != null && t > 0) {
      const dt = Math.min(Math.max(t - last, 0), 0.1);
      const tg = this.targetAt(t);
      this.matching = !!(tg && this.sounding === tg.chord && this.shoVolume > 0);   // 実際に鳴っている音で数える
      if (tg && t >= tg.start + this.cfg.grace) {
        this.judgedTime += dt;
        if (this.matching) this.matchTime += dt;
      }
    }
    const win = this.cfg.good_window;
    for (const n of this.chart.kakko) if (n.t + win < t && !this.noteGrade.has(n.id)) this.judge(n, "不可", t);
    if (t >= this.chart.length) this.finish();
  }

  targetAt(t) {
    const i = bisectRight(this.starts, t) - 1;
    return i >= 0 && this.cuts[i] > t ? this.chart.melody[i] : null;
  }

  switchAt(t) {
    if (t == null) return null;
    const i = bisectRight(this.switchStarts, t) - 1;
    return i >= 0 && t < this.switches[i][1] ? this.switches[i] : null;
  }

  nextTarget(t) {
    const m = this.chart.melody, cur = this.targetAt(t);
    for (let i = bisectRight(this.starts, t); i < m.length; i++) {
      const s = m[i];
      if (!cur || s.chord !== cur.chord || s.start > cur.end + 1e-6) return s;
    }
    return null;
  }

  // ------------------------------------------------------------ 画面から(サーバーの POST /api/<操作> と同じ名前)
  async action(path, body) {
    if (path === "mode") this.setMode(body.mode);
    else if (path === "song") this.loadSong(body.name, this.cfg.instrument);
    else if (path === "instrument") {
      if (!(body.instrument in PLAYABLE)) throw new Error("吹ける楽器は 笙・竜笛・篳篥 です");
      this.loadSong(this.cfg.song, body.instrument);
    }
    else if (path === "start") await this.start();
    else if (path === "stop") this.stop();
    else if (path === "sim") this.input.set(body);
    else if (path === "settings") this.updateSettings(body.changes || {}, !!body.save);
    else if (path === "calibrate") { /* 画面の操作では傾きの 0度合わせはいらない */ }
    return { ok: true };
  }

  updateSettings(changes, save) {
    for (const k in changes) {
      if (!(k in DEFAULTS)) continue;
      const d = DEFAULTS[k];
      this.cfg[k] = typeof d === "number" ? Number(changes[k]) : typeof d === "boolean" ? !!changes[k] : changes[k];
    }
    if (("switch_gap" in changes || "switch_gap_enabled" in changes) && this.chart) this.indexChart();
    if (("hysteresis" in changes || "hold" in changes) && this.chart) this.input.reset();
    if ("background_volume" in changes && this.bgGain) this.bgGain.gain.value = this.cfg.background_volume;
    if (save) {
      const diff = {};
      for (const k in DEFAULTS) if (JSON.stringify(this.cfg[k]) !== JSON.stringify(DEFAULTS[k])) diff[k] = this.cfg[k];
      delete diff.song; delete diff.instrument;
      try { localStorage.setItem(STORE_KEY, JSON.stringify(diff)); } catch (e) { /* 保存できない端末 */ }
    }
  }

  // ------------------------------------------------------------ 画面に渡す状態(サーバーの /api/state と同じ形)
  snapshot() {
    const ch = this.chart;
    let t = null, target = null, nxt = null, sw = null;
    if (ch && this.playing()) {
      t = this.time();
      const tg = this.targetAt(t), nx = this.nextTarget(t), s = this.mode === "game" ? this.switchAt(t) : null;
      target = tg && { chord: tg.chord, start: tg.start, end: tg.end };
      nxt = nx && { chord: nx.chord, start: nx.start };
      sw = s && { to: s[2].chord, start: s[0], end: s[1] };
    } else if (ch && (this.state === "ready" || this.state === "result") && this.mode === "game" && ch.melody.length) {
      nxt = { chord: ch.melody[0].chord, start: ch.melody[0].start };
    }
    const inst = this.cfg.instrument;
    const path = this.audioPath ? `(${this.audioPath === "AudioWorklet" ? "音の専用スレッド" : "互換モード"})` : "";
    return {
      state: this.state, mode: this.mode, progress: this.progress, error: this.error, t,
      song: ch && { name: ch.name, title: ch.title, length: ch.length },
      input: this.input.snapshot(), target, next: nxt, matching: this.matching,
      switch: sw, sounding: this.sounding, sho_volume: this.shoVolume,
      instrument: { key: inst, name: PLAYABLE[inst] },
      instruments: Object.entries(PLAYABLE).map(([key, name]) => ({ key, name })),
      choices: this.input.choices,
      stats: ch ? this.score() : null, result: this.result, judgments: this.judgments,
      link: { status: `この端末で演奏(音もこの端末から)${path}`, connected: true, sim: true },
      settings: { ...this.cfg, foot_threshold: 0.5, angle_invert: false, angle_mode: "absolute" },
      peak: 0,
    };
  }
}

// /api/voice.bin を読む(tatsujin/assets.py の形式)
export function parseBundle(buf) {
  const n = new DataView(buf).getUint32(0, true);
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
  const data = new Float32Array(buf, 4 + n);
  const arrays = {};
  for (const name in meta.arrays) {
    const [o, l] = meta.arrays[name];
    arrays[name] = data.subarray(o, o + l);
  }
  return { meta, arrays };
}
