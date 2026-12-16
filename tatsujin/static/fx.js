// 雅楽の達人 — 派手な演出。画面全体に重ねた透明なキャンバス(#fx)に、火花・波紋・文字・紙吹雪・花びらを描く。
// 画面の揺れは、演奏の場所(.stage)をずらして出す。演出は設定の「派手な演出」で切れる(この端末に保存)。

const STORE_KEY = "gagaku-tatsujin-fx";
const MAX_PARTICLES = 700;
const TAU = Math.PI * 2;
const PETAL = ["#f7b9c9", "#f9cbd6", "#f4a3b9", "#fde2e8"];
const CONFETTI = ["#2e7d5b", "#e6b422", "#c53d43", "#f8f4e6", "#674598", "#d9b25c"];   // 散華の五色と金

const easeOutBack = (x) => { const c = 1.9; return 1 + (c + 1) * (x - 1) ** 3 + c * (x - 1) ** 2; };
const rand = (a, b) => a + Math.random() * (b - a);

export class FX {
  constructor(canvas, stage, font) {
    this.cv = canvas;
    this.stage = stage;
    this.font = font;
    this.parts = [];
    this.rings = [];
    this.texts = [];
    this.banners = [];
    this.flashes = [];
    this.shakes = [];
    this.petalRate = 0;      // 1 秒に降らせる花びらの数(演奏中だけ)
    this.petalAcc = 0;
    this.last = performance.now();
    let on = true;
    try { on = localStorage.getItem(STORE_KEY) !== "off"; } catch (e) { /* 保存できない端末 */ }
    this.enabled = on;
  }

  setEnabled(on) {
    this.enabled = on;
    try { localStorage.setItem(STORE_KEY, on ? "on" : "off"); } catch (e) { /* 保存できない端末 */ }
    if (!on) this.clear();
  }

  clear() {
    this.parts = []; this.rings = []; this.texts = []; this.banners = []; this.flashes = []; this.shakes = [];
    this.stage.style.transform = "";
  }

  // ------------------------------------------------------------ 出すもの
  // 火花: 中心から放射状に飛び散る
  burst(x, y, { n = 24, colors = ["#e0a23a"], speed = 420, size = 5, life = 0.7, gravity = 500 } = {}) {
    if (!this.enabled) return;
    for (let i = 0; i < n && this.parts.length < MAX_PARTICLES; i++) {
      const a = rand(0, TAU), v = speed * rand(0.35, 1);
      this.parts.push({ kind: Math.random() < 0.35 ? "star" : "spark", x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v,
                        g: gravity, drag: 2.2, size: size * rand(0.6, 1.4), life: life * rand(0.7, 1.2), age: 0,
                        color: colors[i % colors.length], rot: rand(0, TAU), vr: rand(-8, 8) });
    }
  }

  // きらきら: ゆっくり上へ漂う小さな光(吹いている間、針の先から)
  sparkle(x, y, color) {
    if (!this.enabled || this.parts.length >= MAX_PARTICLES) return;
    this.parts.push({ kind: "star", x: x + rand(-8, 8), y: y + rand(-8, 8), vx: rand(-40, 40), vy: rand(-120, -40), g: -30,
                      drag: 1, size: rand(2.5, 5), life: rand(0.5, 0.9), age: 0, color, rot: rand(0, TAU), vr: rand(-4, 4) });
  }

  // 波紋: 広がって消える輪
  ring(x, y, { color = "#e0a23a", r0 = 20, r1 = 110, width = 8, life = 0.45 } = {}) {
    if (!this.enabled) return;
    this.rings.push({ x, y, color, r0, r1, width, life, age: 0 });
  }

  // 文字: ぽんと大きく出て、少し浮いて消える
  pop(x, y, text, { color = "#c8442b", size = 64, life = 0.8, rise = 50, wobble = false } = {}) {
    if (!this.enabled) return;
    this.texts.push({ x, y, text, color, size, life, rise, wobble, age: 0 });
  }

  // 帯: 横切る大きな文字。area({left, top, width, height}、画面の座標)を渡すとその中だけに出す
  // (演奏中は譜面や落ちてくるノートを隠さないよう、メーターの中に出す)。y は高さの割合
  banner(text, { sub = "", color = "#e0a23a", life = 1.6, area = null, y = 0.42 } = {}) {
    if (!this.enabled) return;
    this.banners = [{ text, sub, color, life, area, yf: y, age: 0 }];
  }

  flash(color = "#ffffff", strength = 0.35, life = 0.25) {
    if (!this.enabled) return;
    this.flashes.push({ color, strength, life, age: 0 });
  }

  shake(mag = 6, life = 0.25) {
    if (!this.enabled) return;
    this.shakes.push({ mag, life, age: 0 });
  }

  // 紙吹雪: 画面の上から降らせる
  confetti(n = 120) {
    if (!this.enabled) return;
    const w = this.cv.clientWidth;
    for (let i = 0; i < n && this.parts.length < MAX_PARTICLES; i++) {
      this.parts.push({ kind: "paper", x: rand(0, w), y: rand(-200, -10), vx: rand(-60, 60), vy: rand(80, 220), g: 60, drag: 0.6,
                        size: rand(6, 11), life: rand(3, 5), age: 0, color: CONFETTI[i % CONFETTI.length],
                        rot: rand(0, TAU), vr: rand(-10, 10), flutter: rand(1.5, 4), phase: rand(0, TAU) });
    }
  }

  addPetal() {
    const w = this.cv.clientWidth;
    this.parts.push({ kind: "petal", x: rand(-40, w), y: -20, vx: rand(20, 70), vy: rand(40, 90), g: 0, drag: 0,
                      size: rand(5, 9), life: 12, age: 0, color: PETAL[(Math.random() * PETAL.length) | 0],
                      rot: rand(0, TAU), vr: rand(-2, 2), flutter: rand(0.8, 1.8), phase: rand(0, TAU) });
  }

  // ------------------------------------------------------------ 毎フレーム
  draw() {
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const cv = this.cv;
    const dpr = Math.min(1.5, window.devicePixelRatio || 1);
    const W = cv.clientWidth, H = cv.clientHeight;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    }
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (!this.enabled) return;

    // 花びら
    if (this.petalRate > 0) {
      this.petalAcc += this.petalRate * dt;
      while (this.petalAcc >= 1 && this.parts.length < MAX_PARTICLES) { this.addPetal(); this.petalAcc -= 1; }
    }

    // 揺れ
    let sx = 0, sy = 0;
    this.shakes = this.shakes.filter((s) => (s.age += dt) < s.life);
    for (const s of this.shakes) {
      const k = s.mag * (1 - s.age / s.life);
      sx += rand(-k, k); sy += rand(-k, k);
    }
    this.stage.style.transform = this.shakes.length ? `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px)` : "";

    // 粒
    const alive = [];
    for (const p of this.parts) {
      p.age += dt;
      if (p.age >= p.life || p.y > H + 40) continue;
      alive.push(p);
      const d = Math.exp(-p.drag * dt);
      p.vx *= d; p.vy = p.vy * d + p.g * dt;
      p.x += p.vx * dt; p.y += p.vy * dt;
      p.rot += p.vr * dt;
      const fade = p.kind === "petal" || p.kind === "paper" ? Math.min(1, (p.life - p.age) / 0.6) : 1 - p.age / p.life;
      ctx.globalAlpha = Math.max(0, fade);
      ctx.fillStyle = p.color;
      if (p.kind === "spark") {
        ctx.strokeStyle = p.color; ctx.lineWidth = p.size * 0.7; ctx.lineCap = "round";
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x - p.vx * 0.035, p.y - p.vy * 0.035); ctx.stroke();
      } else if (p.kind === "star") {   // 金粉: 小さな丸い粒
        ctx.beginPath(); ctx.arc(p.x, p.y, p.size * 0.55, 0, TAU); ctx.fill();
      } else if (p.kind === "paper") {
        p.x += Math.sin(p.phase + p.age * p.flutter * 2) * 40 * dt;
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot);
        ctx.scale(Math.abs(Math.sin(p.age * p.flutter * 3 + p.phase)) + 0.2, 1);
        const s = p.size;   // 蓮の花びらの形(散華)
        ctx.beginPath(); ctx.moveTo(0, -s); ctx.quadraticCurveTo(s * 0.75, -s * 0.1, 0, s * 0.8);
        ctx.quadraticCurveTo(-s * 0.75, -s * 0.1, 0, -s); ctx.fill();
        ctx.strokeStyle = "rgba(120,90,40,0.35)"; ctx.lineWidth = 0.8; ctx.stroke(); ctx.restore();
      } else if (p.kind === "petal") {
        p.x += Math.sin(p.phase + p.age * p.flutter) * 30 * dt;
        ctx.globalAlpha *= 0.75;
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot);
        ctx.scale(1, 0.55 + 0.45 * Math.sin(p.age * p.flutter * 2 + p.phase));
        ctx.beginPath(); ctx.ellipse(0, 0, p.size, p.size * 0.6, 0, 0, TAU); ctx.fill(); ctx.restore();
      }
    }
    this.parts = alive;
    ctx.globalAlpha = 1;

    // 波紋
    this.rings = this.rings.filter((r) => (r.age += dt) < r.life);
    for (const r of this.rings) {
      const x = r.age / r.life, e = 1 - (1 - x) ** 3;
      ctx.globalAlpha = 1 - x;
      ctx.strokeStyle = r.color; ctx.lineWidth = r.width * (1 - x) + 1;
      ctx.beginPath(); ctx.arc(r.x, r.y, r.r0 + (r.r1 - r.r0) * e, 0, TAU); ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // 文字
    this.texts = this.texts.filter((t) => (t.age += dt) < t.life);
    ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.lineJoin = "round";
    for (const t of this.texts) {
      const x = t.age / t.life;
      const sc = t.age < 0.18 ? easeOutBack(t.age / 0.18) : 1;
      const dx = t.wobble ? Math.sin(t.age * 50) * 8 * (1 - x) : 0;
      ctx.save();
      ctx.translate(t.x + dx, t.y - t.rise * Math.max(0, x - 0.3));
      ctx.scale(sc, sc);
      ctx.globalAlpha = x < 0.7 ? 1 : 1 - (x - 0.7) / 0.3;
      ctx.font = `700 ${t.size}px ${this.font}`;
      ctx.lineWidth = t.size * 0.12; ctx.strokeStyle = "rgba(16,8,24,0.85)"; ctx.strokeText(t.text, 0, 0);
      ctx.shadowColor = t.color; ctx.shadowBlur = t.size * 0.45;
      ctx.fillStyle = t.color; ctx.fillText(t.text, 0, 0);
      ctx.shadowBlur = 0; ctx.fillStyle = "rgba(255,255,255,0.35)"; ctx.fillText(t.text, 0, 0);
      ctx.restore();
    }

    // 帯
    this.banners = this.banners.filter((b) => (b.age += dt) < b.life);
    for (const b of this.banners) {
      const a = b.area || { left: 0, top: 0, width: W, height: H };
      const x = b.age / b.life;
      const inT = 0.12, outT = 0.82;
      const slide = x < inT ? (1 - (1 - (1 - x / inT) ** 3)) * a.width * 0.15 : x > outT ? -((x - outT) / (1 - outT)) * a.width * 0.1 : 0;
      const bh = Math.min(b.area ? 120 : 170, a.height * (b.area ? 0.36 : 0.24)), y = a.top + a.height * b.yf;
      ctx.save();
      ctx.beginPath(); ctx.rect(a.left, a.top, a.width, a.height); ctx.clip();
      ctx.globalAlpha = x > outT ? 1 - (x - outT) / (1 - outT) : 1;
      const g = ctx.createLinearGradient(0, y - bh / 2, 0, y + bh / 2);
      g.addColorStop(0, "rgba(28,19,13,0)"); g.addColorStop(0.18, "rgba(28,19,13,0.88)");
      g.addColorStop(0.82, "rgba(28,19,13,0.88)"); g.addColorStop(1, "rgba(28,19,13,0)");
      ctx.globalAlpha *= x < inT ? x / inT : 1;
      ctx.fillStyle = g; ctx.fillRect(a.left, y - bh / 2, a.width, bh);
      ctx.fillStyle = "#c9a45a";   // 上下の金の細線
      ctx.fillRect(a.left, y - bh * 0.32, a.width, 1.5); ctx.fillRect(a.left, y + bh * 0.32, a.width, 1.5);
      const cx = a.left + a.width / 2;
      const size = Math.min(bh * 0.55, a.width / (b.text.length + 1));
      ctx.font = `700 ${size}px ${this.font}`;
      ctx.lineWidth = size * 0.06; ctx.strokeStyle = "rgba(120,30,20,0.9)";
      ctx.strokeText(b.text, cx + slide, y - (b.sub ? size * 0.12 : 0));
      ctx.shadowColor = b.color; ctx.shadowBlur = size * 0.4;
      ctx.fillStyle = b.color; ctx.fillText(b.text, cx + slide, y - (b.sub ? size * 0.12 : 0));
      ctx.shadowBlur = 0;
      if (b.sub) {
        ctx.font = `${Math.round(size * 0.3)}px ${this.font}`;
        ctx.fillStyle = "#f3e7cc"; ctx.fillText(b.sub, cx + slide * 1.2, y + size * 0.55);
      }
      ctx.restore();
    }
    ctx.globalAlpha = 1;

    // 光る
    this.flashes = this.flashes.filter((f) => (f.age += dt) < f.life);
    for (const f of this.flashes) {
      ctx.globalAlpha = f.strength * (1 - f.age / f.life);
      ctx.fillStyle = f.color; ctx.fillRect(0, 0, W, H);
    }
    ctx.globalAlpha = 1;
  }
}
