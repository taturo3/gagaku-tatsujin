// 雅楽の達人 — 画面。
//   /         各自の端末で演奏する。状態も音もこの端末の中だけ(engine.js)。何人が同時に開いても互いに影響しない
//   /cabinet  筐体(センサー)で演奏する。サーバーから 30 回/秒 届く状態(/events)を描き、音は PC のスピーカーから
import { LocalGame } from "./engine.js";
import { FX } from "./fx.js";

const PERSONAL = !location.pathname.startsWith("/cabinet");
const engine = PERSONAL ? new LocalGame() : null;
window.tatsujin = engine;   // 確かめる・調べる用(ブラウザの開発者ツールから見られる)
document.body.classList.toggle("personal", PERSONAL);

const $ = (id) => document.getElementById(id);
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const COL = {};
for (const k of ["paper", "panel", "sector", "line", "ink", "muted", "shu", "gold", "ok", "left", "right"]) {
  COL[k] = cssVar("--" + k);
}
const FONT = cssVar("--font");
const FONT_FU = cssVar("--font-fu");
const LEAD = 2.2;          // 足のレーンで、ノートが見えてから打つまでの秒数
const AHEAD = 8;           // 譜面で先まで見せる秒数
const GRADE_COL = { "優": COL.gold, "良": COL.ok, "不可": COL.muted };

let S = null;              // 最新の状態
let recvAt = 0;
let chart = null;
let chartKey = null;       // 読み込んだ譜面(曲の名前 | 持ち替えの間の秒数)
let grades = new Map();    // 鞨鼓のノート id → 判定
let lastSeq = 0;
let primed = false;
const effects = [];        // 判定の文字 {lane, text, color, born}
const flashes = { left: 0, right: 0 };
let prevFeet = { left: false, right: false };
let needle = null;         // 針の角度(なめらかに動かす)
let resultShownFor = null;

// ---- 派手な演出(fx.js)
const fx = new FX($("fx"), document.querySelector(".stage"), FONT_FU);
let combo = 0, maxCombo = 0, comboAt = 0;   // 鞨鼓を続けて当てた数
const FEVER = 20;                           // この数を越えるとフィーバー
let prevState = null, prevMatching = false;
const scoreGeom = { nowX: 0, rows: null };  // 楽譜の「いま」の線の位置(火花を出す場所)

const rectOf = (id) => $(id).getBoundingClientRect();
function lanePoint(lane) {   // 足のレーンの判定の枠の真ん中(画面の座標)
  const r = rectOf("lane-" + lane);
  return [r.left + r.width / 2, r.top + r.height * 0.84];
}
function needleTip() {       // メーターの針の先(画面の座標)
  if (needle == null) return null;
  const r = rectOf("meter"), a = Math.PI + (Math.max(0, Math.min(180, needle)) / 180) * Math.PI;
  return [r.left + meterGeom.cx + Math.cos(a) * meterGeom.R, r.top + meterGeom.cy + Math.sin(a) * meterGeom.R];
}
function meterTop() {
  const r = rectOf("meter");
  return [r.left + r.width / 2, r.top + r.height * 0.22];
}
const fever = () => combo >= FEVER && S && (S.state === "playing" || S.state === "countin");

// 鞨鼓の判定が1つ届いた
function onJudgment(j) {
  const [x, y] = lanePoint(j.lane);
  const col = j.lane === "left" ? COL.left : COL.right;
  if (j.grade === "優" || j.grade === "良") {
    const great = j.grade === "優";
    combo++; comboAt = performance.now(); maxCombo = Math.max(maxCombo, combo);
    fx.burst(x, y, { n: great ? 46 : 26, colors: great ? [COL.gold, col, "#fff3b0"] : [COL.ok, col], speed: great ? 620 : 420 });
    fx.ring(x, y, { color: great ? COL.gold : COL.ok, r1: great ? 150 : 100, width: great ? 12 : 8 });
    if (great) fx.ring(x, y, { color: col, r0: 10, r1: 90, width: 6, life: 0.35 });
    fx.pop(x, y - 90, j.grade, { color: great ? COL.gold : COL.ok, size: great ? 76 : 60 });
    fx.shake(great ? 7 : 4, 0.2);
    if (scoreGeom.rows) {   // 楽譜の「いま」の線にも火花
      const r = rectOf("score"), row = scoreGeom.rows[j.lane];
      fx.burst(r.left + scoreGeom.nowX, r.top + (row[0] + row[1]) / 2, { n: 14, colors: [col, COL.gold], speed: 300, size: 4 });
    }
    if (combo % 10 === 0) {
      // 演奏中なので、譜面と落ちてくるノートを隠さないよう、メーターの中だけに短く出す
      fx.banner(`${combo} コンボ！`, { sub: combo === FEVER ? "フィーバー突入！" : combo > FEVER ? "フィーバー中！" : "その調子！",
                                       color: combo >= FEVER ? "#ff7a3d" : COL.gold, area: rectOf("meter"), y: 0.5, life: 1.1 });
      fx.confetti(combo >= FEVER ? 90 : 45);
      fx.flash(COL.gold, 0.22, 0.3);
    }
  } else if (j.grade === "不可") {
    fx.pop(x, y - 80, "不可", { color: "#9a9184", size: 54, wobble: true });
    fx.shake(3, 0.18);
    if (combo >= 10) {
      const [mx, my] = meterTop();
      fx.pop(mx, my, `${combo} コンボで途切れた…`, { color: "#9a9184", size: 30, life: 1.2 });
    }
    combo = 0;
  }
}

// 拍(楽譜の小節線を 4 等分)に合わせて脈打つ強さ 0〜1
function beatPulse(t) {
  if (!chart || t == null) return 0;
  if (t < 0) return Math.exp(-(1 - ((-t) % 1)) * 5);   // カウントインは 1 秒ごと
  const bars = chart.bars;
  if (!bars.length || t < bars[0]) return 0;
  let i = 0;
  while (i + 1 < bars.length && bars[i + 1] <= t) i++;
  const len = ((i + 1 < bars.length ? bars[i + 1] : chart.length) - bars[i]) / 4;
  const since = t - bars[i], ph = (since % len) / len;
  return (since < len ? 1 : 0.6) * Math.exp(-ph * 5);
}

// ================================================================ サーバーとのやりとり
async function post(path, body = {}) {
  if (PERSONAL) {   // この端末の中で処理する(「開始」で音を出せるよう、クリックの中でそのまま呼ぶ)
    try {
      return await engine.action(path, body);
    } catch (e) {
      toast(String(e.message || e));
      return null;
    }
  }
  try {
    const r = await fetch("/api/" + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!r.ok) toast(j.error || "失敗しました");
    return j;
  } catch (e) {
    toast("サーバーにつながりません");
  }
}

function toast(msg) {
  const d = document.createElement("div");
  d.textContent = msg;
  d.style.cssText = "position:fixed;top:64px;left:50%;transform:translateX(-50%);background:#2b2622;color:#fff;" +
    "padding:8px 16px;border-radius:8px;font-size:14px;z-index:30;box-shadow:0 6px 20px rgba(0,0,0,.2)";
  document.body.appendChild(d);
  setTimeout(() => d.remove(), 3200);
}

function connect() {
  if (PERSONAL) return;   // 状態は毎フレーム engine から受け取る(frame())
  // ?poll なら、届き続ける接続(Server-Sent Events)の代わりに 0.1 秒ごとに状態を取りに行く
  // (SSE が通らないネットワークや、画面の自動撮影のとき用)
  if (new URLSearchParams(location.search).has("poll")) {
    const tick = async () => {
      try {
        S = await (await fetch("/api/state")).json();
        recvAt = performance.now();
        onState();
      } catch (e) { /* 次の回にまた試す */ }
      setTimeout(tick, 100);
    };
    tick();
    return;
  }
  const es = new EventSource("/events");
  es.onmessage = (e) => {
    S = JSON.parse(e.data);
    recvAt = performance.now();
    onState();
  };
  es.onerror = () => {
    const c = $("link");
    c.textContent = "サーバーにつながりません(再接続します)";
    c.className = "chip ng";
  };
}

async function loadSongs() {
  try {
    const list = await (await fetch("/api/songs")).json();
    const sel = $("song");
    sel.innerHTML = "";
    for (const s of list) {
      const o = document.createElement("option");
      o.value = s.name;
      o.textContent = s.title + (s.mode ? `(${s.mode})` : "");
      o.disabled = !s.ok;
      o.dataset.parts = (s.parts || []).join(" ");
      sel.appendChild(o);
    }
    if (S && S.song) sel.value = S.song.name;
  } catch (e) { /* サーバーが起動しきっていない */ }
}

// 吹く楽器の選択肢。曲にその楽器のパートがなければ、その曲は選べない
function syncInstruments(busy) {
  const sel = $("instrument");
  if (!sel.options.length && S.instruments) {
    for (const it of S.instruments) {
      const o = document.createElement("option");
      o.value = it.key;
      o.textContent = it.name;
      sel.appendChild(o);
    }
  }
  if (document.activeElement !== sel) sel.value = S.instrument.key;
  sel.disabled = busy;
  for (const o of $("song").options) {
    if (o.dataset.parts != null) o.disabled = !o.dataset.parts.split(" ").includes(S.instrument.key);
  }
  for (const o of sel.options) {
    const song = $("song").selectedOptions[0];
    o.disabled = !!(song && song.dataset.parts != null && !song.dataset.parts.split(" ").includes(o.value));
  }
}

async function loadChart(key) {
  chartKey = key;
  if (PERSONAL) { chart = engine.chartJson(); return; }
  try {
    chart = await (await fetch("/api/chart")).json();
  } catch (e) {
    chart = null;
  }
}

// 曲の中の時刻(秒)。届いた状態の時刻から、届いてからの経過を足してなめらかにする
function nowT() {
  if (!S) return null;
  if (S.t == null) {
    if (!chart) return null;
    if (S.state === "result") return chart.length;
    return -3;
  }
  return S.t + (performance.now() - recvAt) / 1000;
}

// ================================================================ 状態が届いたとき
function onState() {
  const st = S.state;
  const playing = st === "countin" || st === "playing";

  $("mode-game").setAttribute("aria-pressed", S.mode === "game");
  $("mode-free").setAttribute("aria-pressed", S.mode === "free");
  $("start").disabled = !(st === "ready" || st === "result");
  $("stop").disabled = !(playing || st === "free");
  $("song").disabled = playing || st === "free" || st === "loading";
  syncInstruments(playing || st === "free" || st === "loading");
  $("start").textContent = S.mode === "free" ? "▶ 自由演奏" : "▶ 開始";
  $("backing").checked = S.settings.background_volume > 0;
  $("backing").disabled = S.mode !== "game";

  const link = $("link");
  const inp = S.input;
  link.textContent = S.link.status + (S.link.connected && !S.link.sim ? ` ・ ${inp.rate} 回/秒` : "");
  link.className = "chip " + (S.link.connected ? "ok" : "ng");

  const live = $("live");
  if (S.mode === "game" && S.stats && (playing || st === "result")) {
    const m = Math.round(S.stats.match * 100);
    live.textContent = `${instName()}の一致 ${m}% ・ 鞨鼓 ${S.stats.hits}/${S.stats.total}`;
  } else {
    live.textContent = "";
  }

  // 曲・吹く楽器・持ち替えの間の長さが変わったら、譜面を読み直す
  const key = S.song ? `${S.song.name}|${S.instrument.key}|${S.settings.switch_gap}` : null;
  if (S.song && key !== chartKey && st !== "loading") {
    loadChart(key);
    if ($("song").value !== S.song.name) $("song").value = S.song.name;
  }
  if (st === "loading") chartKey = null;

  // 判定
  const js = S.judgments || [];
  const maxSeq = js.length ? js[js.length - 1].seq : 0;
  if (maxSeq < lastSeq) { grades = new Map(); lastSeq = 0; combo = 0; maxCombo = 0; }
  for (const j of js) {
    if (j.seq <= lastSeq) continue;
    if (j.id != null) grades.set(j.id, j.grade);
    if (primed) {
      if (j.grade !== "空" && !fx.enabled) effects.push({ lane: j.lane, text: j.grade, color: GRADE_COL[j.grade], born: performance.now() });
      if (j.grade !== "不可") flashes[j.lane] = performance.now();
      onJudgment(j);
    }
  }
  lastSeq = Math.max(lastSeq, maxSeq);
  primed = true;
  if (st === "countin" && S.t != null && S.t < -2.5 && grades.size) grades = new Map();
  for (const lane of ["left", "right"]) {
    if (inp.feet[lane] && !prevFeet[lane]) {   // 叩いた: 枠から小さな火花と波紋
      flashes[lane] = performance.now();
      const [x, y] = lanePoint(lane);
      const col = lane === "left" ? COL.left : COL.right;
      fx.burst(x, y, { n: 12, colors: [col, "#ffffff"], speed: 260, size: 4, life: 0.4 });
      fx.ring(x, y, { color: col, r0: 24, r1: 70, width: 5, life: 0.3 });
    }
  }
  prevFeet = { ...inp.feet };

  // 演奏の始まり・吹く楽器が合った瞬間
  if (prevState === "countin" && st === "playing") {
    fx.banner("始め！", { sub: `${S.song ? S.song.title : ""} ・ ${instName()}と鞨鼓`, color: COL.shu, life: 1.3 });
    fx.flash("#ffffff", 0.5, 0.35);
    fx.confetti(40);
  } else if (prevState !== null && prevState !== "free" && st === "free") {
    fx.banner("自由演奏", { sub: "好きなように鳴らしてください", color: COL.gold, life: 1.3 });
  }
  if (st === "countin" && prevState !== "countin") { combo = 0; maxCombo = 0; }
  if (st === "playing" && S.matching && !prevMatching && S.target && S.t != null) {
    const tip = needleTip(), [mx, my] = meterTop();
    const onTime = S.t - S.target.start <= 0.3;
    fx.pop(mx, my, onTime ? "ぴったり！" : "合った！", { color: onTime ? COL.ok : "#6fae84", size: onTime ? 52 : 36, life: 0.7 });
    if (tip) {
      fx.burst(tip[0], tip[1], { n: onTime ? 30 : 14, colors: [COL.ok, COL.gold, "#ffffff"], speed: onTime ? 420 : 260 });
      if (onTime) fx.ring(tip[0], tip[1], { color: COL.ok, r1: 120 });
    }
  }
  prevMatching = !!S.matching;
  prevState = st;
  document.body.classList.toggle("fever", !!fever() && fx.enabled);

  // 重ねて出すもの
  $("loading").hidden = st !== "loading";
  $("progress-bar").style.width = Math.round(S.progress * 100) + "%";
  if (st === "result" && S.result && resultShownFor !== S.result) {
    showResult(S.result);
  }
  if (st !== "result") { $("result").hidden = true; resultShownFor = null; }
  $("sim-help").hidden = !S.link.sim;
  document.body.classList.toggle("sim", !!S.link.sim);
  if (S.error && S.error !== onState.lastError) toast(S.error);
  onState.lastError = S.error;

  if (document.getElementById("settings").open) {
    $("raw-grip").textContent = fmt(inp.raw.grip);
    $("raw-left").textContent = fmt(inp.raw.left);
    $("raw-right").textContent = fmt(inp.raw.right);
  }
}

// 吹く楽器の名前と、選ぶものの呼び名(笙は「合竹」、竜笛・篳篥は「音」)
const instName = () => (S && S.instrument ? S.instrument.name : "笙");
const unit = () => (S && S.instrument && S.instrument.key !== "sho" ? "音" : "合竹");

function fmt(v) { return v == null ? "—" : (Math.round(v * 10) / 10).toString(); }

const RANKS = [[90, "極", "お見事！"], [70, "松", "すばらしい！"], [50, "竹", "よくできました"], [0, "梅", "もう一度挑戦！"]];

function showResult(r) {
  resultShownFor = S.result;
  const [, rank, comment] = RANKS.find(([p]) => r.points >= p);
  const stamp = $("r-rank");
  stamp.textContent = rank;
  stamp.classList.remove("show");
  $("r-comment").textContent = comment;
  $("r-combo").textContent = `${maxCombo}`;
  const full = r.total > 0 && r.counts["不可"] === 0;
  // 点数を 0 から数え上げてから、判子を押す
  const t0 = performance.now(), dur = fx.enabled ? 1200 : 0;
  const count = () => {
    const x = dur ? Math.min(1, (performance.now() - t0) / dur) : 1;
    $("r-points").textContent = Math.round(r.points * (1 - (1 - x) ** 3));
    if (x < 1) { requestAnimationFrame(count); return; }
    stamp.classList.add("show");
    fx.flash(COL.gold, 0.3, 0.4);
    fx.confetti(r.points >= 70 ? 220 : 110);
    if (full) fx.banner("全打成功！", { sub: "鞨鼓をすべて当てました", color: COL.gold, life: 2.2, y: 0.12 });   // 結果のカードを隠さない上のほうに
  };
  count();
  $("r-match").textContent = `${Math.round(r.match * 100)}%(${r.match_time.toFixed(1)} / ${r.judged_time.toFixed(1)} 秒)`;
  $("r-hits").textContent = r.total ? `${r.hits} / ${r.total} 打(${Math.round(100 * r.hits / r.total)}%)` : "—";
  $("r-grades").textContent = `優 ${r.counts["優"]} ・ 良 ${r.counts["良"]} ・ 不可 ${r.counts["不可"]}`;
  $("result").hidden = false;
}

// ================================================================ 描く
function setup(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return [ctx, w, h];
}

function alpha(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect ? ctx.roundRect(x, y, w, h, r) : ctx.rect(x, y, w, h);
}

function message(ctx, w, h, text, size = 18) {
  ctx.fillStyle = COL.muted;
  ctx.font = `${size}px ${FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, w / 2, h / 2);
}

// ---------------------------------------------------------------- 楽譜(上)
function drawScore() {
  const [ctx, w, h] = setup($("score"));
  if (!S) return;
  if (S.mode === "free") {
    message(ctx, w, h, PERSONAL ? `自由演奏 — メーターに触れて${instName()}の${unit()}を選んで鳴らします。左右の足の枠で鞨鼓を打てます。`
      : `自由演奏 — 傾けて${instName()}の${unit()}を選び、握って鳴らします。足で鞨鼓を打てます。`, Math.min(20, w / 40));
    return;
  }
  if (!chart) { message(ctx, w, h, S.state === "loading" ? "曲を準備しています…" : "曲がありません"); return; }
  const t = nowT();
  const labelW = 74;
  const nowX = labelW + (w - labelW) * 0.16;
  const pps = (w - nowX) / AHEAD;
  const X = (time) => nowX + (time - t) * pps;
  const top = 10, bottom = h - 10;
  const shoH = (bottom - top) * 0.46;
  const rowH = (bottom - top - shoH) / 2;
  const rows = { sho: [top, top + shoH], left: [top + shoH, top + shoH + rowH], right: [top + shoH + rowH, bottom] };
  scoreGeom.nowX = nowX; scoreGeom.rows = rows;
  const pulse = fx.enabled && (S.state === "playing" || S.state === "countin") ? beatPulse(t) : 0;

  // 段の背景と名前
  ctx.fillStyle = alpha(COL.left, 0.06);
  ctx.fillRect(0, rows.left[0], w, rowH);
  ctx.fillStyle = alpha(COL.right, 0.06);
  ctx.fillRect(0, rows.right[0], w, rowH);
  ctx.strokeStyle = COL.line;
  ctx.lineWidth = 1;
  for (const y of [rows.left[0], rows.right[0]]) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `bold 22px ${FONT_FU}`;
  ctx.fillStyle = COL.ink;
  ctx.fillText(instName(), labelW / 2, (rows.sho[0] + rows.sho[1]) / 2);
  ctx.font = `13px ${FONT}`;
  ctx.fillStyle = COL.left;
  ctx.fillText("鞨鼓 左", labelW / 2, (rows.left[0] + rows.left[1]) / 2);
  ctx.fillStyle = COL.right;
  ctx.fillText("鞨鼓 右", labelW / 2, (rows.right[0] + rows.right[1]) / 2);

  ctx.save();
  ctx.beginPath(); ctx.rect(labelW, 0, w - labelW, h); ctx.clip();
  // 小節線
  ctx.strokeStyle = alpha(COL.line, 0.8);
  for (const b of chart.bars) {
    const x = X(b);
    if (x < labelW || x > w) continue;
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
  }
  // 吹く楽器の合竹・譜字
  const pad = 6;
  for (const s of chart.melody) {
    const cut = s.cut ?? s.end;   // cut〜end は持ち替えの間(空白)
    const x0 = X(s.start), x1 = X(cut), xe = X(s.end);
    if (xe < labelW || x0 > w) continue;
    const cur = s.start <= t && t < cut;
    const past = cut <= t;
    if (cut < s.end - 1e-6) {
      // 持ち替えの間: 前の音がそのまま続くことを、細い帯で示す
      const inGap = cut <= t && t < s.end;
      const my = (rows.sho[0] + rows.sho[1]) / 2;
      roundRect(ctx, x1, my - 3, Math.max(2, xe - x1 - 1.5), 6, 3);
      ctx.fillStyle = inGap ? COL.gold : alpha(COL.muted, 0.3);
      ctx.fill();
      if (xe - x1 > 44) {
        ctx.font = `12px ${FONT}`;
        ctx.fillStyle = inGap ? COL.gold : COL.muted;
        ctx.textAlign = "center";
        ctx.fillText("持ち替え", (x1 + xe) / 2, my - 14);
      }
    }
    roundRect(ctx, x0 + 1.5, rows.sho[0] + pad, Math.max(4, x1 - x0 - 3), shoH - 2 * pad, 8);
    ctx.fillStyle = cur ? alpha(S.matching ? COL.ok : COL.shu, 0.16) : past ? "#f4f1ea" : COL.sector;
    if (cur && S.matching && fx.enabled) {   // 合っている間は、拍に合わせて光る
      ctx.save(); ctx.shadowColor = COL.ok; ctx.shadowBlur = 14 + 22 * pulse; ctx.fill(); ctx.restore();
    }
    ctx.fill();
    ctx.lineWidth = cur ? 2 : 1;
    ctx.strokeStyle = cur ? (S.matching ? COL.ok : COL.shu) : COL.line;
    ctx.stroke();
    const size = Math.min(shoH * 0.55, 46);
    ctx.font = `${cur ? "bold " : ""}${size}px ${FONT_FU}`;
    ctx.fillStyle = past ? COL.muted : cur ? COL.shu : COL.ink;
    ctx.textAlign = "left";
    ctx.fillText(s.chord, Math.max(x0 + 10, Math.min(nowX + 8, x1 - size * s.chord.length - 6)), (rows.sho[0] + rows.sho[1]) / 2);
  }
  // 鞨鼓
  const r = Math.min(rowH * 0.32, 16);
  for (const n of chart.kakko) {
    const x = X(n.t);
    if (x < labelW - r || x > w + r) continue;
    const y = (rows[n.lane][0] + rows[n.lane][1]) / 2;
    const g = grades.get(n.id);
    const col = n.lane === "left" ? COL.left : COL.right;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
    if (g === "不可") {
      ctx.fillStyle = "#d9d4ca"; ctx.fill();
    } else if (g) {
      ctx.fillStyle = alpha(col, 0.25); ctx.fill();
      ctx.lineWidth = 3; ctx.strokeStyle = GRADE_COL[g]; ctx.stroke();
    } else {
      ctx.fillStyle = col; ctx.fill();
    }
    ctx.fillStyle = g ? COL.ink : "#fff";
    ctx.font = `bold ${Math.round(r * 1.05)}px ${FONT_FU}`;
    ctx.textAlign = "center";
    ctx.fillText(n.sym === "片来" ? "片" : n.sym === "諸来" ? "諸" : n.sym, x, y + 1);
  }
  ctx.restore();
  // いまの位置(拍に合わせて光る)
  if (pulse > 0.02) {
    ctx.strokeStyle = alpha(COL.gold, 0.55 * pulse);
    ctx.lineWidth = 2.5 + 16 * pulse;
    ctx.beginPath(); ctx.moveTo(nowX, top); ctx.lineTo(nowX, bottom); ctx.stroke();
  }
  ctx.strokeStyle = COL.shu;
  ctx.lineWidth = 2.5;
  ctx.beginPath(); ctx.moveTo(nowX, top - 4); ctx.lineTo(nowX, bottom + 4); ctx.stroke();
  ctx.fillStyle = COL.shu;
  ctx.beginPath(); ctx.moveTo(nowX - 7, 0); ctx.lineTo(nowX + 7, 0); ctx.lineTo(nowX, 9); ctx.fill();

  // カウントイン
  if (S.state === "countin" && t < 0) {
    ctx.fillStyle = "rgba(255,255,255,0.7)";
    ctx.fillRect(labelW, 0, w - labelW, h);
    // 数字が大きく飛び込んできて、少しずつ縮む
    const frac = 1 - ((-t) % 1);                       // その数字になってからの割合 0〜1
    const sc = fx.enabled ? (frac < 0.15 ? 2.2 - 1.2 * (frac / 0.15) : 1 - 0.15 * (frac - 0.15)) : 1;
    ctx.save();
    ctx.translate((labelW + w) / 2, h / 2);
    ctx.scale(sc, sc);
    ctx.globalAlpha = fx.enabled ? Math.min(1, 1.6 - frac) : 1;
    ctx.font = `900 ${Math.min(h * 0.6, 120)}px ${FONT}`;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.lineJoin = "round"; ctx.lineWidth = 14; ctx.strokeStyle = "#ffffff";
    ctx.strokeText(String(Math.ceil(-t)), 0, 0);
    ctx.fillStyle = COL.shu;
    ctx.fillText(String(Math.ceil(-t)), 0, 0);
    ctx.restore();
  } else if (S.state === "ready") {
    ctx.fillStyle = "rgba(255,255,255,0.75)";
    ctx.fillRect(labelW, 0, w - labelW, h);
    message(ctx, w + labelW, h, `${chart.title} ・「▶ 開始」で始まります`, 20);
  }
}

// ---------------------------------------------------------------- 合竹・譜字のメーター(下)
const meterGeom = { cx: 0, cy: 0, R: 0 };

function drawMeter() {
  const [ctx, w, h] = setup($("meter"));
  if (!S) return;
  const inp = S.input;
  const chords = S.choices;          // 笙は合竹、竜笛・篳篥は曲に出てくる譜字(低い順)
  const n = chords.length;
  // 左下(いまの合竹)・右下(次の合竹)の字と重ならない大きさ
  const R = Math.max(60, Math.min(w * 0.32, h - 70, w / 2 - 230));
  const cx = w / 2, cy = h - 22;
  Object.assign(meterGeom, { cx, cy, R });
  const rIn = R * 0.3;
  const ang = (deg) => Math.PI + (deg / 180) * Math.PI;   // 0度 = 左

  if (inp.angle != null) needle = needle == null ? inp.angle : needle + (inp.angle - needle) * 0.35;
  const sw = S.switch;      // 持ち替えの間なら {to, start, end}
  // 持ち替えの間は、移る先の合竹を朱の枠で示す(合わせられたら緑)
  const target = (S.target && S.target.chord) || (sw && sw.to);
  const next = S.next && S.next.chord;
  const sel = inp.chord;

  // 扇形
  for (let i = 0; i < n; i++) {
    const a0 = ang((i * 180) / n), a1 = ang(((i + 1) * 180) / n);
    const c = chords[i];
    ctx.beginPath();
    ctx.arc(cx, cy, R, a0, a1);
    ctx.arc(cx, cy, rIn, a1, a0, true);
    ctx.closePath();
    let fill = i % 2 ? COL.sector : "#f7f3ea";
    if (c === target) fill = alpha(COL.shu, 0.2);
    if (c === sel) fill = c === target ? alpha(COL.ok, 0.45) : alpha(COL.gold, 0.4);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = COL.line;
    ctx.stroke();
    if (c === target) {
      ctx.lineWidth = 3; ctx.strokeStyle = COL.shu; ctx.stroke();
    }
    // 字
    const am = (a0 + a1) / 2;
    const lr = R + 26;
    const lx = cx + Math.cos(am) * lr, ly = cy + Math.sin(am) * lr;
    if (c === next) {
      ctx.beginPath(); ctx.arc(lx, ly, 19, 0, Math.PI * 2);
      ctx.fillStyle = COL.gold; ctx.fill();
    }
    ctx.font = `${c === target ? "bold " : ""}${c.length > 1 ? 19 : 24}px ${FONT_FU}`;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillStyle = c === target ? COL.shu : COL.ink;
    ctx.fillText(c, lx, ly + 1);
  }
  // 外枠
  ctx.beginPath(); ctx.arc(cx, cy, R + 8, Math.PI, 2 * Math.PI);
  ctx.strokeStyle = alpha(COL.shu, 0.25); ctx.lineWidth = 2; ctx.stroke();

  if (needle != null) {
    const a = ang(Math.max(0, Math.min(180, needle)));
    // 握り具合: 針に沿って光る段
    const seg = 7;
    for (let k = 0; k < seg; k++) {
      const r0 = rIn + (R - rIn) * (k / seg) + 2, r1 = rIn + (R - rIn) * ((k + 1) / seg) - 2;
      const on = inp.volume >= (k + 0.5) / seg;
      const da = 0.055;
      ctx.beginPath();
      ctx.arc(cx, cy, r1, a - da, a + da);
      ctx.arc(cx, cy, r0, a + da, a - da, true);
      ctx.closePath();
      ctx.fillStyle = on ? `hsl(${18 - k * 2}, ${60 + k * 4}%, ${72 - k * 5}%)` : "rgba(200,190,170,0.25)";
      ctx.fill();
    }
    ctx.strokeStyle = COL.ink;
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(a) * (R + 4), cy + Math.sin(a) * (R + 4));
    ctx.stroke();
  }
  ctx.beginPath(); ctx.arc(cx, cy, 9, 0, Math.PI * 2);
  ctx.fillStyle = inp.switch ? COL.gold : COL.ink; ctx.fill();

  // 左下: いまの合竹と握り具合
  ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
  ctx.fillStyle = COL.muted; ctx.font = `13px ${FONT}`;
  // 持ち替えの間に、前の合竹・前の大きさを保って鳴らしているか
  const volHeld = sw && S.sho_volume > inp.volume + 0.005;
  const held = sw && S.sounding && S.sounding !== sel;
  ctx.fillText(held ? `いまの${unit()}(鳴っているのは「${S.sounding}」)`
    : volHeld ? `いまの${unit()}(手を離しても鳴り続けます)` : `いまの${unit()}`, 16, h - 104);
  ctx.font = `bold 56px ${FONT_FU}`;
  ctx.fillStyle = sel ? (sel === target ? COL.ok : COL.ink) : COL.muted;
  ctx.fillText(sel || "—", 16, h - 46);
  ctx.font = `13px ${FONT}`;
  ctx.fillStyle = COL.muted;
  ctx.fillText(inp.has_grip ? `握り ${Math.round(inp.volume * 100)}%` : "握り(センサーなし)", 16, h - 22);
  roundRect(ctx, 100, h - 33, 110, 12, 6); ctx.fillStyle = COL.sector; ctx.fill();
  if (volHeld) {   // 保っている音量(金)の上に、いまの握り(朱)
    roundRect(ctx, 100, h - 33, 110 * S.sho_volume, 12, 6); ctx.fillStyle = COL.gold; ctx.fill();
  }
  roundRect(ctx, 100, h - 33, 110 * inp.volume, 12, 6); ctx.fillStyle = COL.shu; ctx.fill();
  if (inp.switch && S.settings.switch_mode !== "off") {
    ctx.fillStyle = COL.gold; ctx.font = `bold 13px ${FONT}`;
    ctx.fillText(S.settings.switch_mode === "hold" ? `スイッチ: ${unit()}を固定中` : "スイッチ: 押下", 16, h - 128);
  }

  // 右下: 次の合竹
  if (S.mode === "game" && next) {
    const t = nowT();
    ctx.textAlign = "right";
    ctx.fillStyle = COL.muted; ctx.font = `13px ${FONT}`;
    ctx.fillText(`次の${unit()}`, w - 16, h - 104);
    ctx.font = `bold 56px ${FONT_FU}`; ctx.fillStyle = COL.gold;
    ctx.fillText(next, w - 16, h - 46);
    if (t != null && S.next) {
      ctx.font = `13px ${FONT}`; ctx.fillStyle = COL.muted;
      ctx.fillText(`あと ${Math.max(0, S.next.start - t).toFixed(1)} 秒`, w - 16, h - 22);
    }
  }
  // 吹く楽器は握っている間だけ鳴る
  if (inp.has_grip && inp.volume <= 0 && !volHeld && inp.angle != null) {
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.font = `bold 15px ${FONT}`; ctx.fillStyle = COL.muted;
    ctx.fillText(PERSONAL ? `メーターに触れている間(か Space を押している間)だけ${instName()}が鳴ります`
      : S.link.sim ? `Space を押している間だけ${instName()}が鳴ります` : `握ると${instName()}が鳴ります`, cx, cy - rIn * 0.45);
  }
  // 右上: いま吹いている楽器
  ctx.textAlign = "right"; ctx.textBaseline = "alphabetic";
  ctx.font = `bold 26px ${FONT_FU}`; ctx.fillStyle = COL.ink;
  ctx.fillText(instName(), w - 16, 36);
  const nameW = ctx.measureText(instName()).width;
  ctx.font = `13px ${FONT}`; ctx.fillStyle = COL.muted;
  ctx.fillText(S.instrument && S.instrument.key === "sho" ? "合竹を選んで吹く" : "譜字を選んで吹く", w - 24 - nameW, 33);
  // 上: 合っているか
  if (S.state === "playing" && sw) {
    ctx.textAlign = "left"; ctx.font = `bold 16px ${FONT}`;
    const ready = sel === sw.to;
    ctx.fillStyle = ready ? COL.ok : COL.gold;
    ctx.fillText(ready ? `◯「${sw.to}」の用意ができました` : `持ち替え →「${sw.to}」(手を離しても前の音が続きます)`, 16, 26);
  } else if (S.state === "playing" && target) {
    ctx.textAlign = "left"; ctx.font = `bold 16px ${FONT}`;
    ctx.fillStyle = S.matching ? COL.ok : COL.shu;
    ctx.fillText(S.matching ? "◯ 合っています" : `「${target}」にしてください`, 16, 26);
  }
  if (inp.calibrating || inp.angle == null) {
    ctx.fillStyle = "rgba(255,255,255,0.82)";
    ctx.fillRect(0, 0, w, h);
    message(ctx, w, h * 0.55, inp.calibrating && Object.keys(inp.raw).length
      ? "0度を合わせています… まっすぐ構えて動かさないでください"
      : "傾きのデータを待っています(マイコンの接続を確かめてください)", 17);
  }
}

// ---------------------------------------------------------------- 足のレーン(左右)
function drawLane(lane) {
  const [ctx, w, h] = setup($("lane-" + lane));
  if (!S) return;
  const col = lane === "left" ? COL.left : COL.right;
  const judgeY = h * 0.84;
  const r = Math.min(w * 0.3, 32);
  const cx = w / 2;
  const t = nowT();

  // 上: 楽器の名前(落ちてくるノートはこの上を通る)
  ctx.fillStyle = col;
  ctx.font = `bold 22px ${FONT_FU}`;
  ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
  ctx.fillText("鞨鼓", cx, 34);

  // コンボの数(当てるたびに弾む。フィーバー中は金色)
  if (combo >= 3 && S.mode === "game") {
    const age = (performance.now() - comboAt) / 1000;
    const sc = 1 + 0.45 * Math.max(0, 1 - age / 0.18);
    const size = Math.min(w * 0.42, 56);
    ctx.save();
    ctx.translate(cx, h * 0.3);
    ctx.scale(sc, sc);
    ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.lineJoin = "round";
    ctx.font = `900 ${size}px ${FONT}`;
    ctx.lineWidth = 8; ctx.strokeStyle = "#ffffff"; ctx.strokeText(String(combo), 0, 0);
    ctx.fillStyle = fever() ? COL.gold : col; ctx.fillText(String(combo), 0, 0);
    ctx.font = `bold 14px ${FONT}`;
    ctx.fillStyle = fever() ? COL.gold : COL.muted;
    ctx.fillText(fever() ? "コンボ・フィーバー" : "コンボ", 0, size * 0.66);
    ctx.restore();
  }

  // 落ちてくるノート
  if (chart && S.mode === "game" && t != null) {
    for (const n of chart.kakko) {
      if (n.lane !== lane) continue;
      const g = grades.get(n.id);
      if (g === "優" || g === "良") continue;
      const y = judgeY - ((n.t - t) / LEAD) * (judgeY - r);
      if (y < -r || y > h + r) continue;
      ctx.beginPath(); ctx.arc(cx, y, r * 0.86, 0, Math.PI * 2);
      ctx.fillStyle = g === "不可" ? "#cfc9bf" : col;
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.font = `bold ${Math.round(r * 0.8)}px ${FONT_FU}`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(n.sym === "片来" ? "片" : n.sym === "諸来" ? "諸" : n.sym, cx, y + 1);
    }
  }
  // 判定の枠
  const pressed = S.input.feet[lane];
  const fl = Math.max(0, 1 - (performance.now() - flashes[lane]) / 250);
  ctx.beginPath(); ctx.arc(cx, judgeY, r, 0, Math.PI * 2);
  ctx.fillStyle = alpha(col, pressed ? 0.4 : 0.08 + 0.5 * fl);
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = col;
  ctx.stroke();
  // 判定の文字
  const now = performance.now();
  for (let i = effects.length - 1; i >= 0; i--) {
    const e = effects[i];
    const age = (now - e.born) / 700;
    if (age >= 1) { effects.splice(i, 1); continue; }
    if (e.lane !== lane) continue;
    ctx.globalAlpha = 1 - age;
    ctx.fillStyle = e.color;
    ctx.font = `bold ${Math.round(r * 0.9)}px ${FONT_FU}`;
    ctx.textAlign = "center";
    ctx.fillText(e.text, cx, judgeY - r - 14 - age * 30);
    ctx.globalAlpha = 1;
  }
  // 踏む強さ(右端の細い棒)と閾値
  const lv = S.input.foot_level[lane] || 0;
  const bx = w - 9, by0 = 16, by1 = h - 16;
  ctx.fillStyle = alpha(col, 0.15); ctx.fillRect(bx, by0, 4, by1 - by0);
  ctx.fillStyle = col; ctx.fillRect(bx, by1 - (by1 - by0) * lv, 4, (by1 - by0) * lv);
  const ty = by1 - (by1 - by0) * S.input.foot_threshold;
  ctx.fillStyle = COL.ink; ctx.fillRect(bx - 3, ty - 1, 10, 2);
  // 名前
  ctx.fillStyle = col;
  ctx.font = `bold 15px ${FONT}`;
  ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
  ctx.fillText(PERSONAL ? (lane === "left" ? "左(F)" : "右(J)") : (lane === "left" ? "左足" : "右足"), cx, h - 12);
}

function frameFx() {
  const playing = S && (S.state === "playing" || S.state === "countin");
  const pulse = playing && fx.enabled ? beatPulse(nowT()) : 0;
  document.documentElement.style.setProperty("--beat", pulse.toFixed(3));
  fx.petalRate = !S || !fx.enabled ? 0 : fever() ? 9 : playing ? 2.5 : S.state === "free" ? 1.2 : 0;
  // 吹いている間は、針の先からきらきら(合っていれば緑と金で多めに)
  if (S && S.sho_volume > 0 && S.state !== "result" && S.state !== "loading") {
    const tip = needleTip();
    if (tip) {
      const n = S.matching ? 3 : 1;
      for (let i = 0; i < n; i++) fx.sparkle(tip[0], tip[1], S.matching ? (i % 2 ? COL.gold : COL.ok) : COL.shu);
    }
  }
  fx.draw();
}

function frame() {
  if (PERSONAL) {
    engine.tick();
    S = engine.snapshot();
    recvAt = performance.now();
    onState();
  }
  drawScore();
  drawMeter();
  drawLane("left");
  drawLane("right");
  frameFx();
  simStep();
  requestAnimationFrame(frame);
}

// ================================================================ 操作
for (const b of document.querySelectorAll(".seg button")) {
  b.addEventListener("click", () => post("mode", { mode: b.dataset.mode }));
}
$("song").addEventListener("change", (e) => post("song", { name: e.target.value }));
$("instrument").addEventListener("change", (e) => { post("instrument", { instrument: e.target.value }); e.target.blur(); });
$("start").addEventListener("click", () => { grades = new Map(); post("start"); });
$("stop").addEventListener("click", () => post("stop"));
$("calibrate").addEventListener("click", () => post("calibrate"));
$("backing").addEventListener("change", (e) => post("settings", { changes: { background_volume: e.target.checked ? 1.0 : 0.0 } }));
$("again").addEventListener("click", () => { $("result").hidden = true; grades = new Map(); post("start"); });
$("close-result").addEventListener("click", () => { $("result").hidden = true; });

// ---- 設定
const dlg = $("settings");
$("open-settings").addEventListener("click", () => {
  if (!S) return;
  $("fx-on").checked = fx.enabled;
  const f = dlg.querySelector("form");
  for (const el of f.elements) {
    if (!el.name || el.name === "save") continue;
    const v = S.settings[el.name];
    if (el.type === "checkbox") el.checked = !!v; else if (v != null) el.value = v;
  }
  dlg.showModal();
});
for (const b of dlg.querySelectorAll("[data-capture]")) {
  b.addEventListener("click", () => {
    const v = S && S.input.raw.grip;
    if (v != null) dlg.querySelector(`[name="${b.dataset.capture}"]`).value = v;
  });
}
dlg.addEventListener("close", () => {
  if (dlg.returnValue !== "apply") return;
  fx.setEnabled($("fx-on").checked);
  const f = dlg.querySelector("form");
  const changes = {};
  for (const el of f.elements) {
    if (!el.name || el.name === "save") continue;
    if (el.type === "checkbox") changes[el.name] = el.checked;
    else if (el.type === "number") { if (el.value !== "") changes[el.name] = Number(el.value); }
    else changes[el.name] = el.value;
  }
  post("settings", { changes, save: f.elements.save.checked });
});

// ================================================================ シミュレーション(--sim)
const sim = { angle: 90, grip: 0, level: 1.0, switch: 0, left: 0, right: 0, rot: 0, sentAt: 0, dirty: false };
let spaceDown = false;
const simOn = () => S && S.link.sim && !dlg.open;

function simSend(force = false) {
  if (PERSONAL) force = true;   // この端末の中で処理するので、間引かずにすぐ伝える
  const now = performance.now();
  if (!force && now - sim.sentAt < 33) { sim.dirty = true; return; }
  sim.sentAt = now; sim.dirty = false;
  post("sim", { angle: sim.angle, grip: sim.grip, switch: sim.switch, left: sim.left, right: sim.right });
}

let lastStep = performance.now();
function simStep() {
  const now = performance.now();
  const dt = (now - lastStep) / 1000;
  lastStep = now;
  if (!simOn()) return;
  if (sim.rot) {
    sim.angle = Math.max(0, Math.min(180, sim.angle + sim.rot * 110 * dt));
    simSend();
  } else if (sim.dirty) {
    simSend();
  }
}

window.addEventListener("keydown", (e) => {
  if (!simOn() || e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
  const k = e.code;
  if (k === "ArrowLeft") sim.rot = -1;
  else if (k === "ArrowRight") sim.rot = 1;
  else if (k === "Space") { if (!e.repeat) { spaceDown = true; sim.grip = sim.level; simSend(true); } }
  else if (k === "ArrowUp" || k === "ArrowDown") {
    sim.level = Math.max(0.1, Math.min(1, sim.level + (k === "ArrowUp" ? 0.1 : -0.1)));
    if (sim.grip > 0) { sim.grip = sim.level; simSend(true); }
    toast(`握る強さ ${Math.round(sim.level * 100)}%`);
  }
  else if (k === "ShiftLeft" || k === "ShiftRight") { if (!e.repeat) { sim.switch = 1; simSend(true); } }
  else if (k === "KeyF") { if (!e.repeat) { sim.left = 1; simSend(true); } }
  else if (k === "KeyJ") { if (!e.repeat) { sim.right = 1; simSend(true); } }
  else return;
  e.preventDefault();
});
window.addEventListener("keyup", (e) => {
  if (!simOn()) return;
  const k = e.code;
  if ((k === "ArrowLeft" && sim.rot < 0) || (k === "ArrowRight" && sim.rot > 0)) { sim.rot = 0; simSend(true); }
  else if (k === "Space") { spaceDown = false; if (!dragging || !PERSONAL) sim.grip = 0; simSend(true); }
  else if (k === "ShiftLeft" || k === "ShiftRight") { sim.switch = 0; simSend(true); }
  else if (k === "KeyF") { sim.left = 0; simSend(true); }
  else if (k === "KeyJ") { sim.right = 0; simSend(true); }
});

// メーターをドラッグして傾きを決める
const meterCanvas = $("meter");
let dragging = false;
function dragTo(e) {
  const rect = meterCanvas.getBoundingClientRect();
  const x = e.clientX - rect.left - meterGeom.cx, y = e.clientY - rect.top - meterGeom.cy;
  let deg = (Math.atan2(y, x) * 180) / Math.PI + 180;   // 左 = 0度、上 = 90度、右 = 180度
  if (y > 0) deg = x < 0 ? 0 : 180;
  sim.angle = Math.max(0, Math.min(180, deg));
  simSend();
}
// 各自の端末では、メーターに触れている間だけ鳴る(指を滑らせて合竹・譜字を替える)
meterCanvas.addEventListener("pointerdown", (e) => {
  if (!simOn()) return;
  dragging = true; meterCanvas.setPointerCapture(e.pointerId);
  if (PERSONAL) sim.grip = sim.level;
  dragTo(e);
});
meterCanvas.addEventListener("pointermove", (e) => { if (dragging) dragTo(e); });
function dragEnd() {
  if (!dragging) return;
  dragging = false;
  if (PERSONAL && !spaceDown) sim.grip = 0;
  simSend(true);
}
meterCanvas.addEventListener("pointerup", dragEnd);
meterCanvas.addEventListener("pointercancel", dragEnd);

// 左右の足のレーンを叩くと鞨鼓
for (const lane of ["left", "right"]) {
  const c = $("lane-" + lane);
  const up = () => { if (sim[lane]) { sim[lane] = 0; simSend(true); } };
  c.addEventListener("pointerdown", (e) => {
    if (!simOn()) return;
    c.setPointerCapture(e.pointerId);
    sim[lane] = 1; simSend(true);
  });
  c.addEventListener("pointerup", up);
  c.addEventListener("pointercancel", up);
}

// 音はユーザが触ったあとでないと出せない(ブラウザの決まり)ので、最初に触ったときに音を出せるようにする
if (PERSONAL) {
  const unlock = () => { const c = engine.audio(); if (c.state !== "running") c.resume(); };
  window.addEventListener("pointerdown", unlock, true);
  window.addEventListener("keydown", unlock, true);
}

// ================================================================ はじめる
connect();
loadSongs();
setInterval(() => { if (!$("song").options.length) loadSongs(); }, 2000);
requestAnimationFrame(frame);
