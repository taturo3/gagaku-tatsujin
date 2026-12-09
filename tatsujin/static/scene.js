// 雅楽の達人 — 背景の情景「夜の舞楽」。画面全体の後ろのキャンバス(#bg)に、
// 夜空・満月・星・たなびく瑞雲・両脇の篝火と舞い上がる火の粉を描く。拍に合わせて篝火が明るくなり、
// フィーバー中は空が金色に染まる。演出を切ると、動かない夜空だけを描く。

const TAU = Math.PI * 2;
const rand = (a, b) => a + Math.random() * (b - a);

export class Scene {
  constructor(canvas) {
    this.cv = canvas;
    this.stars = Array.from({ length: 140 }, () => ({ x: Math.random(), y: Math.random() * 0.7, r: rand(0.4, 1.6), ph: rand(0, TAU), sp: rand(0.6, 2.2) }));
    this.clouds = Array.from({ length: 6 }, (_, i) => ({ x: Math.random(), y: 0.08 + i * 0.1 + rand(-0.03, 0.03), s: rand(0.7, 1.4), v: rand(0.004, 0.012) }));
    this.embers = [];
    this.fever = 0;          // 0〜1 になめらかに近づける
    this.last = performance.now();
  }

  draw({ pulse = 0, fever = false, animate = true } = {}) {
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const t = now / 1000;
    const cv = this.cv, W = cv.clientWidth, H = cv.clientHeight;
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }   // 背景はにじんでよいので等倍で
    const ctx = cv.getContext("2d");
    this.fever += ((fever ? 1 : 0) - this.fever) * Math.min(1, dt * 2);
    const f = this.fever;

    // 夜空(フィーバー中は金色に染まる)
    const sky = ctx.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, mix("#070a22", "#2a1638", f));
    sky.addColorStop(0.55, mix("#1c1238", "#5a2a3a", f));
    sky.addColorStop(1, mix("#3a1426", "#9a5a18", f));
    ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);

    // 星
    for (const s of this.stars) {
      const a = animate ? 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(s.ph + t * s.sp)) : 0.7;
      ctx.globalAlpha = a * (1 - f * 0.6);
      ctx.fillStyle = "#fff6e0";
      ctx.beginPath(); ctx.arc(s.x * W, s.y * H, s.r, 0, TAU); ctx.fill();
    }
    ctx.globalAlpha = 1;

    // 満月と暈
    const mr = Math.min(W, H) * 0.07, mx = W * 0.84, my = H * 0.17;
    const halo = ctx.createRadialGradient(mx, my, mr * 0.8, mx, my, mr * 4.5);
    halo.addColorStop(0, `rgba(255,236,190,${0.35 + 0.1 * pulse})`); halo.addColorStop(1, "rgba(255,236,190,0)");
    ctx.fillStyle = halo; ctx.fillRect(mx - mr * 5, my - mr * 5, mr * 10, mr * 10);
    const disc = ctx.createRadialGradient(mx - mr * 0.3, my - mr * 0.3, mr * 0.1, mx, my, mr);
    disc.addColorStop(0, "#fffaf0"); disc.addColorStop(1, "#f1dfb0");
    ctx.fillStyle = disc; ctx.beginPath(); ctx.arc(mx, my, mr, 0, TAU); ctx.fill();
    ctx.fillStyle = "rgba(170,140,90,0.12)";
    for (const [dx, dy, rr] of [[-0.3, -0.1, 0.22], [0.25, 0.25, 0.16], [0.1, -0.35, 0.1], [-0.15, 0.35, 0.12]]) {
      ctx.beginPath(); ctx.arc(mx + dx * mr, my + dy * mr, rr * mr, 0, TAU); ctx.fill();
    }

    // 瑞雲(金の縁取りの、たなびく雲)
    for (const c of this.clouds) {
      if (animate) c.x += c.v * dt;
      if (c.x > 1.25) c.x = -0.25;
      drawCloud(ctx, c.x * W, c.y * H, 70 * c.s * Math.max(0.6, W / 1400));
    }

    // 篝火の光(両脇の下)。拍に合わせて明るく、炎のように揺らぐ
    for (const side of [0, 1]) {
      const x = side ? W * 0.97 : W * 0.03, y = H * 1.02;
      const flick = animate ? 0.85 + 0.15 * Math.sin(t * 11 + side * 2) * Math.sin(t * 7.3 + side) : 1;
      const r = H * (0.55 + 0.1 * pulse + 0.25 * f) * flick;
      const g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, `rgba(255,170,70,${0.55 + 0.25 * pulse})`);
      g.addColorStop(0.35, `rgba(230,90,40,${0.28 + 0.15 * pulse})`);
      g.addColorStop(1, "rgba(120,30,30,0)");
      ctx.fillStyle = g; ctx.fillRect(x - r, y - r, r * 2, r);
    }

    // 火の粉
    if (animate) {
      const rate = 26 + 60 * pulse + 80 * f;
      for (let i = 0; i < rate * dt; i++) {
        const side = Math.random() < 0.5;
        this.embers.push({ x: side ? rand(0, W * 0.12) : rand(W * 0.88, W), y: H + 5, vx: rand(-20, 20), vy: -rand(60, 170),
                           life: rand(1.5, 3.5), age: 0, r: rand(0.8, 2.4), ph: rand(0, TAU) });
      }
      const alive = [];
      for (const e of this.embers) {
        e.age += dt;
        if (e.age > e.life) continue;
        e.x += (e.vx + Math.sin(e.ph + e.age * 3) * 25) * dt; e.y += e.vy * dt;
        alive.push(e);
        const a = (1 - e.age / e.life) * (0.6 + 0.4 * Math.sin(e.age * 20 + e.ph));
        ctx.fillStyle = `rgba(255,${170 + ((e.ph * 20) | 0) % 60},80,${Math.max(0, a)})`;
        ctx.beginPath(); ctx.arc(e.x, e.y, e.r, 0, TAU); ctx.fill();
      }
      this.embers = alive.slice(-400);
    }
  }
}

function drawCloud(ctx, x, y, s) {
  // 平らな底に、丸い膨らみが連なる。先は渦を巻く
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x - s * 2.2, y);
  ctx.bezierCurveTo(x - s * 2.3, y - s * 0.6, x - s * 1.5, y - s * 0.8, x - s * 1.2, y - s * 0.45);
  ctx.bezierCurveTo(x - s * 1.0, y - s * 1.2, x - s * 0.1, y - s * 1.25, x + s * 0.1, y - s * 0.6);
  ctx.bezierCurveTo(x + s * 0.4, y - s * 1.05, x + s * 1.3, y - s * 0.95, x + s * 1.3, y - s * 0.35);
  ctx.bezierCurveTo(x + s * 1.9, y - s * 0.45, x + s * 2.3, y - s * 0.1, x + s * 2.1, y);
  ctx.closePath();
  ctx.fillStyle = "rgba(190,160,220,0.10)";
  ctx.fill();
  ctx.lineWidth = 1.5; ctx.strokeStyle = "rgba(230,200,130,0.35)"; ctx.stroke();
  // 尾の渦
  ctx.beginPath(); ctx.arc(x - s * 2.2, y - s * 0.25, s * 0.25, Math.PI * 0.5, Math.PI * 2.1);
  ctx.stroke();
  ctx.restore();
}

function mix(a, b, f) {   // 2 色を割合 f で混ぜる
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const c = (sh) => Math.round(((pa >> sh) & 255) * (1 - f) + ((pb >> sh) & 255) * f);
  return `rgb(${c(16)},${c(8)},${c(0)})`;
}
