// 雅楽の達人 — 背景の情景「舞楽の舞台」。画面全体の後ろのキャンバス(#bg)に、
// 橙と黒の幔幕(白い紋)、朱の高欄と金の擬宝珠、緑の敷物を描き、金箔がゆっくり舞う。
// 拍に合わせて舞台が明るくなり、フィーバー中は金色の光に包まれる。演出を切ると、動かない舞台だけを描く。
// 動かない部分は大きさが変わったときだけ描き直し(下書きのキャンバスに取っておく)、毎フレームは写すだけ。

const TAU = Math.PI * 2;
const rand = (a, b) => a + Math.random() * (b - a);
const ORANGE = "#e2701c", BLACK = "#1c1512", SHU = "#c8302a", GOLD = "#e0b040", GREEN = "#13804a";

export class Scene {
  constructor(canvas) {
    this.cv = canvas;
    this.base = document.createElement("canvas");   // 動かない舞台の下書き
    this.baseKey = "";
    this.leaves = [];        // 金箔
    this.fever = 0;
    this.last = performance.now();
  }

  draw({ pulse = 0, fever = false, animate = true } = {}) {
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const cv = this.cv, W = cv.clientWidth, H = cv.clientHeight;
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const key = `${W}x${H}`;
    if (key !== this.baseKey) { this.paintBase(W, H); this.baseKey = key; }
    const ctx = cv.getContext("2d");
    ctx.drawImage(this.base, 0, 0);

    // 拍・フィーバーの光(舞台の上から差す金色の光)
    this.fever += ((fever ? 1 : 0) - this.fever) * Math.min(1, dt * 2);
    const glow = 0.12 * pulse + 0.35 * this.fever * (0.75 + 0.25 * Math.sin(now / 180));
    if (glow > 0.005) {
      const g = ctx.createRadialGradient(W / 2, -H * 0.1, H * 0.1, W / 2, -H * 0.1, H * 1.1);
      g.addColorStop(0, `rgba(255,214,110,${glow})`); g.addColorStop(1, "rgba(255,214,110,0)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    }

    // 金箔: ひらひらと舞い落ちる
    if (animate) {
      const rate = 6 + 20 * pulse + 40 * this.fever;
      for (let i = 0; i < rate * dt; i++) {
        this.leaves.push({ x: rand(0, W), y: -10, vy: rand(25, 60), sway: rand(0.6, 1.6), ph: rand(0, TAU),
                           s: rand(3, 7), rot: rand(0, TAU), vr: rand(-2, 2) });
      }
      const alive = [];
      for (const l of this.leaves) {
        l.y += l.vy * dt; l.x += Math.sin(l.ph + l.y / 40) * 18 * dt * l.sway; l.rot += l.vr * dt;
        if (l.y > H + 10) continue;
        alive.push(l);
        ctx.save(); ctx.translate(l.x, l.y); ctx.rotate(l.rot);
        ctx.scale(1, Math.abs(Math.sin(l.ph + l.y / 25)) * 0.8 + 0.2);
        ctx.fillStyle = "rgba(240,200,90,0.85)"; ctx.fillRect(-l.s / 2, -l.s / 2, l.s, l.s);
        ctx.restore();
      }
      this.leaves = alive.slice(-300);
    }
  }

  // 動かない舞台: 幔幕・高欄・敷物
  paintBase(W, H) {
    const b = this.base;
    b.width = W; b.height = H;
    const ctx = b.getContext("2d");
    const railY = H * 0.6, carpetY = H * 0.72;

    // 幔幕: 橙と黒の縦縞に、白い紋。上に金の竿と、雲の模様の帽額(もこう)
    const sw = Math.max(48, W / 18);
    for (let i = 0, x = 0; x < W; i++, x += sw) {
      ctx.fillStyle = i % 2 ? BLACK : ORANGE;
      ctx.fillRect(x, 0, sw + 1, railY);
      // 縞の陰影(布のひだ)
      const g = ctx.createLinearGradient(x, 0, x + sw, 0);
      g.addColorStop(0, "rgba(0,0,0,0.18)"); g.addColorStop(0.5, "rgba(255,255,255,0.06)"); g.addColorStop(1, "rgba(0,0,0,0.18)");
      ctx.fillStyle = g; ctx.fillRect(x, 0, sw, railY);
      for (let y = sw * 0.9; y < railY - sw * 0.3; y += sw * 1.15) {
        drawCrest(ctx, x + sw / 2, y, sw * 0.26, i % 2 ? "#f2e8d0" : "#fbf3e2", i % 2 ? BLACK : ORANGE);
      }
    }
    const top = Math.max(26, H * 0.05);
    ctx.fillStyle = "#3a2016"; ctx.fillRect(0, 0, W, top);
    ctx.strokeStyle = "rgba(224,176,64,0.5)"; ctx.lineWidth = 1.2;
    for (let x = 10; x < W; x += 36) drawSpiral(ctx, x, top / 2, top * 0.32, "rgba(224,176,64,0.55)");
    ctx.fillStyle = GOLD; ctx.fillRect(0, top, W, 3);

    // 敷物: 緑に花菱の文様
    const cg = ctx.createLinearGradient(0, carpetY, 0, H);
    cg.addColorStop(0, "#0f6a3c"); cg.addColorStop(1, GREEN);
    ctx.fillStyle = cg; ctx.fillRect(0, carpetY, W, H - carpetY);
    for (let y = carpetY + 14; y < H; y += 26) {
      for (let x = ((y / 26) % 2) * 13; x < W; x += 26) drawHanabishi(ctx, x, y, 5, "rgba(120,220,160,0.28)");
    }
    // 舞台の白い床(高欄と敷物の間)
    ctx.fillStyle = "#efe9dc"; ctx.fillRect(0, railY, W, carpetY - railY);

    // 高欄: 朱の横木と柱、柱の上に金の擬宝珠
    const rh = carpetY - railY;
    ctx.fillStyle = SHU;
    ctx.fillRect(0, railY + rh * 0.08, W, rh * 0.16);   // 上の横木
    ctx.fillRect(0, railY + rh * 0.55, W, rh * 0.1);    // 下の横木
    ctx.fillStyle = "rgba(0,0,0,0.25)";
    ctx.fillRect(0, railY + rh * 0.22, W, rh * 0.03);
    for (let x = sw * 0.5; x < W; x += sw * 3) {
      ctx.fillStyle = SHU; ctx.fillRect(x - rh * 0.09, railY - rh * 0.12, rh * 0.18, rh * 1.0);
      drawGiboshi(ctx, x, railY - rh * 0.12, rh * 0.3);
    }
  }
}

// 白い紋(五弁の花を円で囲んだもの)
function drawCrest(ctx, x, y, r, fg, bg) {
  ctx.save();
  ctx.fillStyle = fg;
  ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill();
  ctx.fillStyle = bg;
  ctx.beginPath(); ctx.arc(x, y, r * 0.86, 0, TAU); ctx.fill();
  ctx.fillStyle = fg;
  for (let k = 0; k < 5; k++) {
    const a = -Math.PI / 2 + (k * TAU) / 5;
    ctx.beginPath(); ctx.ellipse(x + Math.cos(a) * r * 0.42, y + Math.sin(a) * r * 0.42, r * 0.3, r * 0.22, a, 0, TAU); ctx.fill();
  }
  ctx.fillStyle = bg; ctx.beginPath(); ctx.arc(x, y, r * 0.16, 0, TAU); ctx.fill();
  ctx.restore();
}

// 花菱(4 枚の花びら)
function drawHanabishi(ctx, x, y, s, color) {
  ctx.fillStyle = color;
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2;
    ctx.beginPath(); ctx.ellipse(x + Math.cos(a) * s * 0.8, y + Math.sin(a) * s * 0.8, s * 0.7, s * 0.42, a, 0, TAU); ctx.fill();
  }
}

function drawSpiral(ctx, x, y, r, color) {
  ctx.strokeStyle = color; ctx.beginPath();
  for (let t = 0; t <= 3 * Math.PI; t += 0.25) {
    const rr = r * (1 - t / (3 * Math.PI));
    ctx.lineTo(x + Math.cos(t) * rr, y + Math.sin(t) * rr);
  }
  ctx.stroke();
}

// 擬宝珠(高欄の柱の頭の、玉ねぎ形の金の飾り)。(x, y) は柱の頭
export function drawGiboshi(ctx, x, y, s) {
  ctx.save();
  const g = ctx.createLinearGradient(x - s, 0, x + s, 0);
  g.addColorStop(0, "#9a6c18"); g.addColorStop(0.45, "#ffe9a0"); g.addColorStop(1, "#a87a1e");
  ctx.fillStyle = g;
  ctx.fillRect(x - s * 0.55, y - s * 0.35, s * 1.1, s * 0.35);     // 首
  ctx.beginPath();                                                  // 玉
  ctx.moveTo(x, y - s * 2.1);
  ctx.bezierCurveTo(x + s * 0.15, y - s * 1.7, x + s * 0.95, y - s * 1.4, x + s * 0.9, y - s * 0.85);
  ctx.bezierCurveTo(x + s * 0.85, y - s * 0.45, x + s * 0.4, y - s * 0.35, x, y - s * 0.35);
  ctx.bezierCurveTo(x - s * 0.4, y - s * 0.35, x - s * 0.85, y - s * 0.45, x - s * 0.9, y - s * 0.85);
  ctx.bezierCurveTo(x - s * 0.95, y - s * 1.4, x - s * 0.15, y - s * 1.7, x, y - s * 2.1);
  ctx.fill();
  ctx.lineWidth = 1; ctx.strokeStyle = "rgba(90,60,10,0.6)"; ctx.stroke();
  ctx.restore();
}
