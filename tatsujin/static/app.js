// 雅楽の達人 — 画面。
//   /         各自の端末で演奏する。状態も音もこの端末の中だけ(engine.js)。何人が同時に開いても互いに影響しない
//   /cabinet  筐体(センサー)で演奏する。サーバーから 30 回/秒 届く状態(/events)を描き、音は PC のスピーカーから
import { LocalGame } from "./engine.js";
import { FX } from "./fx.js";
import { Scene, drawGiboshi } from "./scene.js";

const PERSONAL = !location.pathname.startsWith("/cabinet");
const engine = PERSONAL ? new LocalGame() : null;
window.tatsujin = engine;   // 確かめる・調べる用(ブラウザの開発者ツールから見られる)
window.tatsujinDebug = () => ({ S, needle, combo, fx, shownCount: showResult.count || 0 });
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
const scene = new Scene($("bg"));           // 背景の情景(夜空・月・雲・篝火)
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
                                       color: combo >= FEVER ? "#e8cf8f" : COL.gold, area: rectOf("meter"), y: 0.5, life: 1.1 });
      fx.confetti(combo >= FEVER ? 90 : 45);
      fx.flash(COL.gold, 0.22, 0.3);
    }
  } else if (j.grade === "不可") {
    fx.pop(x, y - 80, "不可", { color: "#b9b0c4", size: 54, wobble: true });
    fx.shake(3, 0.18);
    if (combo >= 10) {
      const [mx, my] = meterTop();
      fx.pop(mx, my, `${combo} コンボで途切れた…`, { color: "#b9b0c4", size: 30, life: 1.2 });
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
  const key = S.song ? `${S.song.name}|${S.instrument.key}|${S.settings.switch_gap}|${S.settings.switch_gap_enabled}` : null;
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
    fx.flash("#ffe6a6", 0.45, 0.4);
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
  // 結果は、中身で同じものかを見分けて 1 回だけ出す(筐体の画面では、状態が届くたびに
  // 結果も新しく作り直されて届くので、物として比べると 30 回/秒 出し直してしまい、閉じても開き直す)
  const resultKey = st === "result" && S.result ? JSON.stringify(S.result) : null;
  if (resultKey && resultShownFor !== resultKey) showResult(S.result, resultKey);
  if (st !== "result") { $("result").hidden = true; resultShownFor = null; }
  $("sim-help").hidden = !S.link.sim;
  document.body.classList.toggle("sim", !!S.link.sim);
  if (S.error && S.error !== onState.lastError) toast(S.error);
  onState.lastError = S.error;

  if (document.getElementById("settings").open) {
    $("raw-grip").textContent = fmt(inp.raw.grip ?? inp.raw.force);
    $("raw-left").textContent = fmt(inp.raw.left);
    $("raw-right").textContent = fmt(inp.raw.right);
  }
}

// 吹く楽器の名前と、選ぶものの呼び名(笙は「合竹」、竜笛・篳篥は「音」)
const instName = () => (S && S.instrument ? S.instrument.name : "笙");
const unit = () => (S && S.instrument && S.instrument.key !== "sho" ? "音" : "合竹");

function fmt(v) { return v == null ? "—" : (Math.round(v * 10) / 10).toString(); }

const RANKS = [[90, "極", "お見事！"], [70, "松", "すばらしい！"], [50, "竹", "よくできました"], [0, "梅", "もう一度挑戦！"]];

function showResult(r, key) {
  showResult.count = (showResult.count || 0) + 1;   // 調べる用: 開いた回数
  resultShownFor = key;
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

// ================================================================ 描く(夜の舞楽の舞台)
// パネルは黒漆のガラス。文字は明るく、鳴らすべきもの・鳴っているものが光る。
// 鞨鼓の的は、舞楽の鼉太鼓のように火焔の輪と三つ巴を持つ。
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

// 光をまとった文字
function glowText(ctx, text, x, y, color, glow = color, blur = 14) {
  ctx.save();
  ctx.shadowColor = glow; ctx.shadowBlur = blur;
  ctx.fillStyle = color; ctx.fillText(text, x, y);
  ctx.restore();
}

const clock = () => performance.now() / 1000;

// 三つ巴(鼉太鼓・鞨鼓の鼓面の紋)
function drawTomoe(ctx, x, y, R, color, rot = 0) {
  ctx.save();
  ctx.translate(x, y); ctx.rotate(rot); ctx.fillStyle = color;
  const a = R * 0.34, d = R - a;   // 頭(円)の半径と、中心からの距離(頭は外の円に接する)
  for (let k = 0; k < 3; k++) {
    ctx.beginPath();
    ctx.arc(d, 0, a, Math.PI, 0, true);             // 頭の内側から外側へ
    ctx.arc(0, 0, R, 0, 1.9, false);                 // 尾の外側: 外の円に沿う
    ctx.quadraticCurveTo(Math.cos(0.9) * R * 0.55, Math.sin(0.9) * R * 0.55, d - a, 0);   // 尾の内側: 細くなって頭へ戻る
    ctx.closePath(); ctx.fill();
    ctx.rotate((Math.PI * 2) / 3);
  }
  ctx.restore();
}

// 鼉太鼓のような鼓面: 火焔の輪、金の縁、色の鼓面、三つ巴。heat 0〜1 で炎が伸びて明るくなる
function drawDrum(ctx, x, y, r, col, heat, flames = 14) {
  const t = clock();
  ctx.save();
  if (fx.enabled || heat > 0) {
    for (let i = 0; i < flames; i++) {
      const th = (i / flames) * Math.PI * 2 + (fx.enabled ? t * 0.2 : 0);
      const flick = fx.enabled ? 0.5 + 0.5 * Math.sin(t * 9 + i * 1.7) : 0.5;
      const len = r * (1.32 + 0.16 * flick + 0.5 * heat);
      const w = (Math.PI / flames) * 0.95, tip = th + 0.22;
      const g = ctx.createRadialGradient(x, y, r * 0.9, x, y, len);
      g.addColorStop(0, "#b8281c"); g.addColorStop(0.55, "#ee6a2a"); g.addColorStop(1, "#ffd76a");
      ctx.beginPath();
      ctx.moveTo(x + Math.cos(th - w) * r * 0.97, y + Math.sin(th - w) * r * 0.97);
      ctx.quadraticCurveTo(x + Math.cos(th - w * 0.1) * len * 0.95, y + Math.sin(th - w * 0.1) * len * 0.95,
                           x + Math.cos(tip) * len, y + Math.sin(tip) * len);
      ctx.quadraticCurveTo(x + Math.cos(th + w) * r * 1.22, y + Math.sin(th + w) * r * 1.22,
                           x + Math.cos(th + w) * r * 0.97, y + Math.sin(th + w) * r * 0.97);
      ctx.closePath();
      ctx.globalAlpha = 0.5 + 0.5 * Math.max(heat, 0.25);
      ctx.fillStyle = g; ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  // 鼓面
  ctx.shadowColor = col; ctx.shadowBlur = 10 + 30 * heat;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = "#1a1120"; ctx.fill();
  ctx.shadowBlur = 0;
  const face = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, r * 0.1, x, y, r);
  face.addColorStop(0, alpha(col, 0.55 + 0.45 * heat)); face.addColorStop(1, alpha(col, 0.25 + 0.4 * heat));
  ctx.fillStyle = face; ctx.fill();
  ctx.lineWidth = Math.max(2, r * 0.11); ctx.strokeStyle = COL.gold; ctx.stroke();
  drawTomoe(ctx, x, y, r * 0.6, heat > 0.3 ? "#fff3cf" : "#e9cf8e", fx.enabled ? t * (0.4 + 3 * heat) : 0);
  ctx.restore();
}

// 鼉太鼓(舞楽の舞台の両脇の大太鼓): 朱の火焔の枠に、色とりどりの雲の渦。金の縁に歯形、鼓面に三つ巴。
// 左は青・緑・赤の輪に黒の巴、右は金に黒の巴。枠と雲は大きさが変わったときだけ描き直す
const dadaikoCache = {};
function dadaikoFrame(r, side) {
  const dpr = window.devicePixelRatio || 1;
  const key = `${Math.round(r)}:${dpr}`;
  if (dadaikoCache[side] && dadaikoCache[side].key === key) return dadaikoCache[side];
  const F = r * 1.75, W = Math.ceil(F * 2 + 18), H = Math.ceil(F * 2.75 + 18);
  const cv = document.createElement("canvas");
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  const ctx = cv.getContext("2d");
  ctx.scale(dpr, dpr);
  const cx = W / 2, cy = H - F - 9, T = cy - F * 1.62;
  const outline = () => {   // 上がとがった宝珠の形
    ctx.beginPath(); ctx.moveTo(cx, T);
    ctx.bezierCurveTo(cx + F * 0.3, cy - F * 1.3, cx + F, cy - F, cx + F, cy);
    ctx.arc(cx, cy, F, 0, Math.PI, false);
    ctx.bezierCurveTo(cx - F, cy - F, cx - F * 0.3, cy - F * 1.3, cx, T);
    ctx.closePath();
  };
  // 火焔のふち(朱の玉を連ねて、炎のぎざぎざに)
  outline(); ctx.setLineDash([0, 8]); ctx.lineCap = "round"; ctx.lineWidth = 10; ctx.strokeStyle = "#c8302a"; ctx.stroke();
  ctx.setLineDash([]);
  outline();
  const body = ctx.createRadialGradient(cx, cy, r, cx, cy, F * 1.7);
  body.addColorStop(0, "#e24a30"); body.addColorStop(1, "#a6221a");
  ctx.fillStyle = body; ctx.fill();
  // 雲の渦: 青・緑・金・赤・水色・紫の丸に白い渦巻き
  ctx.save(); outline(); ctx.clip();
  const pal = ["#2f6fd0", "#2e9a5a", "#e8b030", "#d8402c", "#3aa6c8", "#7a48b0"];
  const step = r * 0.46;
  let k = 0;
  for (let y = T; y < cy + F + step; y += step * 0.86) {
    for (let x = cx - F - step + ((Math.round((y - T) / (step * 0.86)) % 2) * step) / 2; x < cx + F + step; x += step) {
      k++;
      if (Math.hypot(x - cx, y - cy) < r * 1.28) continue;   // 鼓面のまわりは空ける
      const c = pal[(k * 5 + Math.round(y)) % pal.length], cr = step * 0.5;
      ctx.beginPath(); ctx.arc(x, y, cr, 0, Math.PI * 2);
      ctx.fillStyle = c; ctx.fill();
      ctx.lineWidth = 1; ctx.strokeStyle = "#f6d27a"; ctx.stroke();
      ctx.beginPath();
      for (let t = 0; t <= Math.PI * 3; t += 0.35) {
        const rr = cr * 0.8 * (1 - t / (Math.PI * 3));
        ctx.lineTo(x + Math.cos(t + k) * rr, y + Math.sin(t + k) * rr);
      }
      ctx.lineWidth = 1.3; ctx.strokeStyle = "rgba(255,255,255,0.9)"; ctx.stroke();
    }
  }
  ctx.restore();
  outline(); ctx.lineWidth = 2; ctx.strokeStyle = "#f2c860"; ctx.stroke();
  // 先の宝珠
  ctx.beginPath(); ctx.arc(cx, T + 4, r * 0.16, 0, Math.PI * 2);
  ctx.fillStyle = "#f2c860"; ctx.fill();
  return (dadaikoCache[side] = { key, cv, W, H, cx, cy });
}

function drawDadaiko(ctx, x, y, r, side, heat) {
  const fr = dadaikoFrame(r, side);
  ctx.save();
  if (heat > 0.05) { ctx.shadowColor = "#ffd76a"; ctx.shadowBlur = 40 * heat; }
  ctx.drawImage(fr.cv, x - fr.cx, y - fr.cy, fr.W, fr.H);
  ctx.restore();
  // 金の縁と歯形
  ctx.save();
  if (heat > 0.05) { ctx.shadowColor = "#fff0b0"; ctx.shadowBlur = 30 * heat; }
  const rim = ctx.createRadialGradient(x - r * 0.4, y - r * 0.4, r * 0.2, x, y, r * 1.2);
  rim.addColorStop(0, "#fff0b0"); rim.addColorStop(0.6, "#e6b440"); rim.addColorStop(1, "#a87418");
  ctx.beginPath(); ctx.arc(x, y, r * 1.2, 0, Math.PI * 2); ctx.fillStyle = rim; ctx.fill();
  ctx.restore();
  ctx.strokeStyle = "rgba(110,70,10,0.75)"; ctx.lineWidth = 1.1;
  for (let i = 0; i < 40; i++) {
    const a = (i / 40) * Math.PI * 2;
    ctx.beginPath(); ctx.moveTo(x + Math.cos(a) * r * 0.95, y + Math.sin(a) * r * 0.95);
    ctx.lineTo(x + Math.cos(a) * r * 1.17, y + Math.sin(a) * r * 1.17); ctx.stroke();
  }
  // 鼓面
  if (side === "left") {
    for (const [rr, c] of [[0.94, "#2f5fc8"], [0.84, "#2e9a5a"], [0.74, "#d23a2a"]]) {
      ctx.beginPath(); ctx.arc(x, y, r * rr, 0, Math.PI * 2); ctx.fillStyle = c; ctx.fill();
    }
  }
  const face = ctx.createRadialGradient(x - r * 0.25, y - r * 0.25, r * 0.1, x, y, r * 0.66);
  face.addColorStop(0, "#ffe9a0"); face.addColorStop(1, "#d9a632");
  ctx.beginPath(); ctx.arc(x, y, side === "left" ? r * 0.64 : r * 0.94, 0, Math.PI * 2); ctx.fillStyle = face; ctx.fill();
  if (side !== "left") {
    ctx.beginPath(); ctx.arc(x, y, r * 0.8, 0, Math.PI * 2);
    ctx.lineWidth = 1.5; ctx.strokeStyle = "rgba(120,80,10,0.6)"; ctx.stroke();
  }
  drawTomoe(ctx, x, y, r * (side === "left" ? 0.52 : 0.62), "#1c130d", fx.enabled ? clock() * (0.3 + 4 * heat) : 0);
  if (heat > 0.05) {   // 叩いた瞬間に白く光る
    ctx.beginPath(); ctx.arc(x, y, r * 1.2, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(255,250,225,${0.45 * heat})`; ctx.fill();
  }
}

// 光る玉(鞨鼓のノート)
function drawOrb(ctx, x, y, r, col, sym, dim) {
  ctx.save();
  if (!dim) { ctx.shadowColor = col; ctx.shadowBlur = r * 1.3; }
  const g = ctx.createRadialGradient(x - r * 0.3, y - r * 0.35, r * 0.1, x, y, r);
  g.addColorStop(0, dim ? "#8a8390" : "#ffffff"); g.addColorStop(0.4, dim ? "#5a5560" : col); g.addColorStop(1, dim ? "#3a3540" : alpha(col, 0.8));
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = g; ctx.fill();
  ctx.restore();
  ctx.lineWidth = 1.5; ctx.strokeStyle = alpha(COL.gold, dim ? 0.3 : 0.9); ctx.stroke();
  ctx.save();
  ctx.fillStyle = "#ffffff"; ctx.shadowColor = "rgba(0,0,0,0.8)"; ctx.shadowBlur = 4;
  ctx.font = `bold ${Math.round(r * 1.0)}px ${FONT_FU}`;
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText(sym === "片来" ? "片" : sym === "諸来" ? "諸" : sym, x, y + 1);
  ctx.restore();
}

// ---------------------------------------------------------------- 楽譜(上)
function drawScore() {
  const [ctx, w, h] = setup($("score"));
  if (!S) return;
  if (S.mode === "free") {
    ctx.font = `bold ${Math.min(34, w / 22)}px ${FONT_FU}`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    glowText(ctx, "自由演奏", w / 2, h / 2 - 22, COL.gold, COL.gold, 18);
    message(ctx, w, h + 50, PERSONAL ? `メーターに触れて${instName()}の${unit()}を選んで鳴らします。左右の鼓面で鞨鼓を打てます。`
      : `傾けて${instName()}の${unit()}を選び、握って鳴らします。足で鞨鼓を打てます。`, Math.min(18, w / 44));
    return;
  }
  if (!chart) { message(ctx, w, h, S.state === "loading" ? "曲を準備しています…" : "曲がありません"); return; }
  const t = nowT();
  const labelW = 78;
  const nowX = labelW + (w - labelW) * 0.16;
  const pps = (w - nowX) / AHEAD;
  const X = (time) => nowX + (time - t) * pps;
  const top = 10, bottom = h - 10;
  const shoH = (bottom - top) * 0.46;
  const rowH = (bottom - top - shoH) / 2;
  const rows = { sho: [top, top + shoH], left: [top + shoH, top + shoH + rowH], right: [top + shoH + rowH, bottom] };
  scoreGeom.nowX = nowX; scoreGeom.rows = rows;
  const pulse = fx.enabled && (S.state === "playing" || S.state === "countin") ? beatPulse(t) : 0;

  // 鞨鼓の段: 色の光の帯
  for (const lane of ["left", "right"]) {
    const c = lane === "left" ? COL.left : COL.right;
    const g = ctx.createLinearGradient(labelW, 0, w, 0);
    g.addColorStop(0, alpha(c, 0.22)); g.addColorStop(0.3, alpha(c, 0.08)); g.addColorStop(1, alpha(c, 0.02));
    ctx.fillStyle = g; ctx.fillRect(labelW, rows[lane][0] + 2, w - labelW, rowH - 4);
  }
  // 名前の列
  ctx.fillStyle = "rgba(0,0,0,0.28)"; ctx.fillRect(0, 0, labelW, h);
  ctx.fillStyle = alpha(COL.gold, 0.6); ctx.fillRect(labelW - 1, 0, 1, h);
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.font = `bold 24px ${FONT_FU}`;
  glowText(ctx, instName(), labelW / 2, (rows.sho[0] + rows.sho[1]) / 2, COL.gold, COL.gold, 10);
  ctx.font = `bold 13px ${FONT}`;
  glowText(ctx, "鞨鼓 左", labelW / 2, (rows.left[0] + rows.left[1]) / 2, COL.left, COL.left, 8);
  glowText(ctx, "鞨鼓 右", labelW / 2, (rows.right[0] + rows.right[1]) / 2, COL.right, COL.right, 8);

  ctx.save();
  ctx.beginPath(); ctx.rect(labelW, 0, w - labelW, h); ctx.clip();
  // 小節線
  ctx.strokeStyle = alpha(COL.gold, 0.16); ctx.lineWidth = 1;
  for (const b of chart.bars) {
    const x = X(b);
    if (x < labelW || x > w) continue;
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
  }
  // 吹く楽器の合竹・譜字
  const pad = 7;
  const my = (rows.sho[0] + rows.sho[1]) / 2;
  for (const s of chart.melody) {
    const cut = s.cut ?? s.end;   // cut〜end は持ち替えの間(空白)
    const x0 = X(s.start), x1 = X(cut), xe = X(s.end);
    if (xe < labelW || x0 > w) continue;
    const cur = s.start <= t && t < cut;
    const past = cut <= t;
    if (cut < s.end - 1e-6) {   // 持ち替えの間: 前の音がそのまま続く細い金の帯
      const inGap = cut <= t && t < s.end;
      ctx.save();
      if (inGap) { ctx.shadowColor = COL.gold; ctx.shadowBlur = 12; }
      roundRect(ctx, x1, my - 2, Math.max(2, xe - x1 - 1.5), 4, 2);
      ctx.fillStyle = inGap ? COL.gold : alpha(COL.gold, 0.3); ctx.fill();
      ctx.restore();
      if (xe - x1 > 44) {
        ctx.font = `12px ${FONT}`; ctx.textAlign = "center";
        ctx.fillStyle = inGap ? COL.gold : COL.muted;
        ctx.fillText("持ち替え", (x1 + xe) / 2, my - 14);
      }
    }
    const bx = x0 + 1.5, bw = Math.max(4, x1 - x0 - 3), by = rows.sho[0] + pad, bh = shoH - 2 * pad;
    roundRect(ctx, bx, by, bw, bh, 6);
    if (cur) {
      const c = S.matching ? COL.ok : COL.shu;
      const g = ctx.createLinearGradient(0, by, 0, by + bh);
      g.addColorStop(0, alpha(c, 0.7)); g.addColorStop(1, alpha(c, 0.3));
      ctx.save(); ctx.shadowColor = c; ctx.shadowBlur = 16 + 26 * pulse;
      ctx.fillStyle = g; ctx.fill(); ctx.restore();
      ctx.lineWidth = 2; ctx.strokeStyle = "#fff1cf"; ctx.stroke();
    } else if (past) {
      ctx.fillStyle = "rgba(255,255,255,0.04)"; ctx.fill();
      ctx.lineWidth = 1; ctx.strokeStyle = alpha(COL.line, 0.6); ctx.stroke();
    } else {
      const g = ctx.createLinearGradient(0, by, 0, by + bh);
      g.addColorStop(0, "rgba(58,40,30,0.9)"); g.addColorStop(1, "rgba(28,20,15,0.9)");
      ctx.fillStyle = g; ctx.fill();
      ctx.lineWidth = 1.2; ctx.strokeStyle = alpha(COL.gold, 0.75); ctx.stroke();
    }
    const size = Math.min(shoH * 0.55, 46);
    ctx.font = `${cur ? "bold " : ""}${size}px ${FONT_FU}`;
    ctx.textAlign = "left";
    const tx = Math.max(x0 + 10, Math.min(nowX + 8, x1 - size * s.chord.length - 6));
    if (cur) glowText(ctx, s.chord, tx, my, "#ffffff", "#fff1cf", 12);
    else { ctx.fillStyle = past ? COL.muted : COL.ink; ctx.fillText(s.chord, tx, my); }
  }
  // 「いま」の線の上の、鞨鼓を打つ的(小さな鼉太鼓)
  const r = Math.min(rowH * 0.32, 16);
  for (const lane of ["left", "right"]) {
    const y = (rows[lane][0] + rows[lane][1]) / 2;
    const heat = Math.max(0, 1 - (performance.now() - flashes[lane]) / 300);
    drawDrum(ctx, nowX, y, r + 3, lane === "left" ? COL.left : COL.right, Math.max(heat, pulse * 0.4), 10);
  }
  // 鞨鼓の玉
  for (const n of chart.kakko) {
    const x = X(n.t);
    if (x < labelW - r || x > w + r) continue;
    const g = grades.get(n.id);
    if (g === "優" || g === "良") continue;   // 当てた玉は消える(火花になる)
    const y = (rows[n.lane][0] + rows[n.lane][1]) / 2;
    drawOrb(ctx, x, y, r, n.lane === "left" ? COL.left : COL.right, n.sym, g === "不可");
  }
  ctx.restore();
  // いまの線: 金の光の柱(拍に合わせて太く光る)
  ctx.save();
  ctx.shadowColor = COL.gold; ctx.shadowBlur = 10 + 30 * pulse;
  const beam = ctx.createLinearGradient(0, top, 0, bottom);
  beam.addColorStop(0, alpha(COL.gold, 0.2)); beam.addColorStop(0.5, "#fff1cf"); beam.addColorStop(1, alpha(COL.gold, 0.2));
  ctx.fillStyle = beam; ctx.fillRect(nowX - 1.5 - 3 * pulse, top, 3 + 6 * pulse, bottom - top);
  ctx.restore();
  ctx.fillStyle = COL.shu;
  ctx.beginPath(); ctx.moveTo(nowX - 8, 0); ctx.lineTo(nowX + 8, 0); ctx.lineTo(nowX, 10); ctx.fill();

  // カウントイン・始まる前
  if (S.state === "countin" && t < 0) {
    ctx.fillStyle = "rgba(8,5,16,0.6)";
    ctx.fillRect(labelW, 0, w - labelW, h);
    const frac = 1 - ((-t) % 1);   // その数字になってからの割合 0〜1
    const sc = fx.enabled ? (frac < 0.15 ? 2.2 - 1.2 * (frac / 0.15) : 1 - 0.15 * (frac - 0.15)) : 1;
    ctx.save();
    ctx.translate((labelW + w) / 2, h / 2);
    ctx.scale(sc, sc);
    ctx.globalAlpha = fx.enabled ? Math.min(1, 1.6 - frac) : 1;
    ctx.font = `700 ${Math.min(h * 0.62, 130)}px ${FONT_FU}`;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    glowText(ctx, ["壱", "弐", "参", "肆", "伍"][Math.ceil(-t) - 1] || String(Math.ceil(-t)), 0, 0, "#ffe6a6", COL.shu, 30);
    ctx.restore();
  } else if (S.state === "ready") {
    ctx.fillStyle = "rgba(8,5,16,0.55)";
    ctx.fillRect(labelW, 0, w - labelW, h);
    const cx = (labelW + w) / 2;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.font = `700 ${Math.min(h * 0.3, 56)}px ${FONT_FU}`;
    glowText(ctx, chart.title, cx, h * 0.42, "#ffe6a6", COL.gold, 22);
    ctx.font = `15px ${FONT}`; ctx.fillStyle = COL.ink;
    ctx.fillText(`${chart.mode} ・ ${instName()}と鞨鼓 ・「▶ 開始」で始まります`, cx, h * 0.72);
  }
}

// ---------------------------------------------------------------- 合竹・譜字のメーター(下): 光の扇
const meterGeom = { cx: 0, cy: 0, R: 0 };

// メーター(緑の敷物)を三方から囲む高欄: 朱の笠木と地覆の間に、白い板と朱の束。柱の頭に金の擬宝珠
const FENCE = { top: 40, side: 28, rail: 14 };   // 上の柵の高さ・左右の柵の幅・上の柵の笠木の高さ(その上に擬宝珠)

function fenceRun(ctx, len, thick) {   // 1 本の柵(長さ len、奥行き thick)。y = 0 が笠木の側
  const red = "#c8302a", dark = "#7a1a12";
  const kasagi = thick * 0.3, jifuku = thick * 0.2;
  ctx.fillStyle = "#f4efe3"; ctx.fillRect(0, kasagi, len, thick - kasagi - jifuku);        // 白い板
  ctx.fillStyle = red;
  for (let x = 23; x < len - 10; x += 46) ctx.fillRect(x - 3, kasagi, 6, thick - kasagi - jifuku);   // 束
  ctx.fillStyle = red; ctx.fillRect(0, 0, len, kasagi);                                        // 笠木
  ctx.fillStyle = "rgba(255,190,160,0.55)"; ctx.fillRect(0, 0, len, 1.5);
  ctx.fillStyle = dark; ctx.fillRect(0, kasagi - 1.5, len, 1.5);
  ctx.fillStyle = red; ctx.fillRect(0, thick - jifuku, len, jifuku);                          // 地覆
  ctx.fillStyle = dark; ctx.fillRect(0, thick - 1.5, len, 1.5);
}

function drawFence(ctx, W, H) {
  const { top: T, side: SD, rail: RT } = FENCE;
  // 敷物に落ちる柵の影
  let g = ctx.createLinearGradient(0, T, 0, T + 16);
  g.addColorStop(0, "rgba(0,0,0,0.35)"); g.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = g; ctx.fillRect(SD, T, W - 2 * SD, 16);
  for (const [x0, x1] of [[SD, SD + 14], [W - SD, W - SD - 14]]) {
    g = ctx.createLinearGradient(x0, 0, x1, 0);
    g.addColorStop(0, "rgba(0,0,0,0.3)"); g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g; ctx.fillRect(Math.min(x0, x1), T, 14, H - T);
  }
  // 上の柵(横)
  ctx.save(); ctx.translate(0, RT); fenceRun(ctx, W, T - RT); ctx.restore();
  // 左右の柵(縦)。笠木を外側に
  ctx.save(); ctx.translate(0, H); ctx.rotate(-Math.PI / 2); fenceRun(ctx, H - T, SD); ctx.restore();
  ctx.save(); ctx.translate(W, T); ctx.rotate(Math.PI / 2); fenceRun(ctx, H - T, SD); ctx.restore();
  // 柱と擬宝珠: 四隅と、上の柵の途中
  const post = (x, wide) => {
    const pw = wide ? SD * 0.75 : 9;
    ctx.fillStyle = "#c8302a"; ctx.fillRect(x - pw / 2, RT - 2, pw, T - RT + (wide ? 8 : 2));
    ctx.fillStyle = "rgba(0,0,0,0.25)"; ctx.fillRect(x + pw / 2 - 2, RT - 2, 2, T - RT + (wide ? 8 : 2));
    drawGiboshi(ctx, x, RT - 1, wide ? 6.5 : 5);
  };
  for (const f of [0.25, 0.5, 0.75]) post(W * f, false);
  post(SD / 2, true); post(W - SD / 2, true);
}

// 緑の敷物の花菱(32px 角の繰り返し)
let carpetPattern = null;
function carpet(ctx) {
  if (!carpetPattern) {
    const t = document.createElement("canvas");
    t.width = t.height = 32;
    const c = t.getContext("2d");
    c.fillStyle = "rgba(120,220,160,0.22)";
    for (const [x, y, rx, ry] of [[16, 9, 3, 5], [16, 23, 3, 5], [9, 16, 5, 3], [23, 16, 5, 3]]) {
      c.beginPath(); c.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2); c.fill();
    }
    for (const [x, y] of [[0, 0], [32, 0], [0, 32], [32, 32]]) { c.beginPath(); c.arc(x, y, 2, 0, Math.PI * 2); c.fill(); }
    carpetPattern = ctx.createPattern(t, "repeat");
  }
  return carpetPattern;
}

function drawMeter() {
  const [ctx, W0, H0] = setup($("meter"));
  if (!S) return;
  // 枠は高欄そのもの: 柵の内側に緑の敷物を敷き、柵を立て、その内側にメーターを描く(柵の上は透けて舞台が見える)
  const y0 = FENCE.rail + (FENCE.top - FENCE.rail) * 0.5;
  const cg = ctx.createLinearGradient(0, y0, 0, H0);
  cg.addColorStop(0, "#0f6a3c"); cg.addColorStop(1, "#0b5530");
  ctx.fillStyle = cg; ctx.fillRect(FENCE.side * 0.5, y0, W0 - FENCE.side, H0 - y0);
  ctx.fillStyle = carpet(ctx); ctx.fillRect(FENCE.side * 0.5, y0, W0 - FENCE.side, H0 - y0);
  drawFence(ctx, W0, H0);
  ctx.save();
  ctx.translate(FENCE.side, FENCE.top);
  const w = W0 - FENCE.side * 2, h = H0 - FENCE.top;
  ctx.beginPath(); ctx.rect(0, 0, w, h); ctx.clip();
  const inp = S.input;
  const chords = S.choices;          // 笙は合竹、竜笛・篳篥は曲に出てくる譜字(低い順)
  const n = chords.length;
  // 左下(いまの合竹)・右下(次の合竹)の字と重ならない大きさ
  const R = Math.max(60, Math.min(w * 0.32, h - 74, w / 2 - 230));
  const cx = w / 2, cy = h - 24;
  Object.assign(meterGeom, { cx: cx + FENCE.side, cy: cy + FENCE.top, R });   // メーターのキャンバスの中での位置
  const rIn = R * 0.3;
  const ang = (deg) => Math.PI + (deg / 180) * Math.PI;   // 0度 = 左
  const pulse = fx.enabled && (S.state === "playing" || S.state === "countin") ? beatPulse(nowT()) : 0;

  // 針: 画面の操作(マウス・タッチ・キー)はそのまま追う。筐体のセンサーは 30 回/秒で届くので、ごく短くならして動かす
  if (inp.angle != null) {
    const now = performance.now(), dt = Math.min(0.1, (now - (drawMeter.lastT || now)) / 1000);
    drawMeter.lastT = now;
    needle = needle == null || PERSONAL ? inp.angle : needle + (inp.angle - needle) * (1 - Math.exp(-dt / 0.025));
  }
  const sw = S.switch;      // 持ち替えの間なら {to, start, end}
  // 持ち替えの間は、移る先の合竹を朱の枠で示す(合わせられたら緑)
  const target = (S.target && S.target.chord) || (sw && sw.to);
  const next = S.next && S.next.chord;
  const sel = inp.chord;
  const sounding = S.sho_volume > 0;

  // 扇の地(後光のような薄い光)
  const aura = ctx.createRadialGradient(cx, cy, rIn, cx, cy, R * 1.25);
  aura.addColorStop(0, alpha("#ffd76a", 0.18 + 0.2 * pulse)); aura.addColorStop(1, alpha("#ffd76a", 0));
  ctx.fillStyle = aura; ctx.beginPath(); ctx.arc(cx, cy, R * 1.25, Math.PI, 2 * Math.PI); ctx.fill();

  // 扇の骨と面
  for (let i = 0; i < n; i++) {
    const a0 = ang((i * 180) / n), a1 = ang(((i + 1) * 180) / n);
    const c = chords[i];
    const isSel = c === sel, isTarget = c === target;
    ctx.beginPath();
    ctx.arc(cx, cy, R, a0, a1);
    ctx.arc(cx, cy, rIn, a1, a0, true);
    ctx.closePath();
    const g = ctx.createRadialGradient(cx, cy, rIn, cx, cy, R);
    if (isSel) {   // 選んでいる面: 金箔(合っていれば緑青)
      if (isTarget) { g.addColorStop(0, "#d8f2e0"); g.addColorStop(1, sounding ? "#4fc285" : "#8fd6ad"); }
      else { g.addColorStop(0, "#fff3c8"); g.addColorStop(1, sounding ? "#e6b030" : "#f0cf72"); }
    } else if (isTarget) {
      g.addColorStop(0, "#fbe6dc"); g.addColorStop(1, `rgba(226,110,90,${0.55 + 0.3 * pulse})`);
    } else {   // 扇の地紙: 白地に、ところどころ金
      g.addColorStop(0, i % 2 ? "#f3e9d2" : "#fbf5e6");
      g.addColorStop(1, i % 2 ? "#efe0bd" : "#f7edd5");
    }
    ctx.save();
    if (isSel && sounding) { ctx.shadowColor = isTarget ? COL.ok : COL.gold; ctx.shadowBlur = 24; }
    ctx.fillStyle = g; ctx.fill();
    ctx.restore();
    ctx.lineWidth = 1.4; ctx.strokeStyle = "#b8862b"; ctx.stroke();   // 金の骨
    if (isTarget) {
      ctx.save(); ctx.shadowColor = COL.shu; ctx.shadowBlur = 14;
      ctx.lineWidth = 2.5; ctx.strokeStyle = COL.shu; ctx.stroke(); ctx.restore();
    }
    // 字
    const am = (a0 + a1) / 2;
    const lr = R + 30;
    const lx = cx + Math.cos(am) * lr, ly = cy + Math.sin(am) * lr;
    if (c === next) {
      ctx.save(); ctx.shadowColor = COL.gold; ctx.shadowBlur = 14;
      ctx.beginPath(); ctx.arc(lx, ly, 19, 0, Math.PI * 2);
      ctx.fillStyle = alpha(COL.gold, 0.85); ctx.fill(); ctx.restore();
    }
    ctx.font = `${isTarget ? "bold " : ""}${c.length > 1 ? 19 : 25}px ${FONT_FU}`;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    if (isTarget) glowText(ctx, c, lx, ly + 1, "#ffd9c8", COL.shu, 12);
    else if (c === next) { ctx.fillStyle = "#1a1120"; ctx.fillText(c, lx, ly + 1); }
    else { ctx.fillStyle = COL.ink; ctx.fillText(c, lx, ly + 1); }
  }
  // 外枠: 朱塗りの縁に金の細い線
  ctx.save();
  ctx.shadowColor = COL.shu; ctx.shadowBlur = 10 + 16 * pulse;
  ctx.beginPath(); ctx.arc(cx, cy, R + 8, Math.PI, 2 * Math.PI);
  ctx.strokeStyle = "#a8301f"; ctx.lineWidth = 8; ctx.stroke();
  ctx.restore();
  for (const rr of [R + 3, R + 13]) {
    ctx.beginPath(); ctx.arc(cx, cy, rr, Math.PI, 2 * Math.PI);
    ctx.strokeStyle = COL.gold; ctx.lineWidth = 1.2; ctx.stroke();
  }

  if (needle != null) {
    const a = ang(Math.max(0, Math.min(180, needle)));
    // 握り具合: 針に沿って灯る段
    const seg = 7;
    for (let k = 0; k < seg; k++) {
      const r0 = rIn + (R - rIn) * (k / seg) + 2, r1 = rIn + (R - rIn) * ((k + 1) / seg) - 2;
      const on = inp.volume >= (k + 0.5) / seg;
      const da = 0.05;
      ctx.beginPath();
      ctx.arc(cx, cy, r1, a - da, a + da);
      ctx.arc(cx, cy, r0, a + da, a - da, true);
      ctx.closePath();
      ctx.save();
      if (on) { ctx.shadowColor = "#ffb347"; ctx.shadowBlur = 10; }
      ctx.fillStyle = on ? `hsl(${30 - k * 4}, 90%, ${58 - k * 3}%)` : "rgba(140,100,40,0.13)";
      ctx.fill(); ctx.restore();
    }
    // 針: 光の筋
    const tipX = cx + Math.cos(a) * (R + 6), tipY = cy + Math.sin(a) * (R + 6);
    ctx.save();
    // 針: 黒漆に金の縁、先に朱の玉。鳴っている間は光る
    ctx.shadowColor = sounding ? (S.matching ? COL.ok : "#ffd76a") : "rgba(0,0,0,0.4)"; ctx.shadowBlur = sounding ? 20 : 4;
    ctx.lineCap = "round";
    ctx.strokeStyle = "#e0b040"; ctx.lineWidth = 6;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(tipX, tipY); ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = "#1c130d"; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(tipX, tipY); ctx.stroke();
    ctx.beginPath(); ctx.arc(tipX, tipY, 5, 0, Math.PI * 2);
    ctx.fillStyle = "#d23a2a"; ctx.fill(); ctx.lineWidth = 1.5; ctx.strokeStyle = "#f2c860"; ctx.stroke();
    ctx.restore();
  }
  // 針の根元: 三つ巴の小さな鼓(スイッチを押している間は燃える)
  drawDadaiko(ctx, cx, cy, 14, "right", inp.switch ? 0.9 : 0.2 * pulse);

  // 左下: いまの合竹と握り具合
  ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
  ctx.fillStyle = COL.muted; ctx.font = `13px ${FONT}`;
  // 持ち替えの間に、前の合竹・前の大きさを保って鳴らしているか
  const sustaining = inp.switch && S.settings.switch_mode === "sustain";   // スイッチで音を伸ばしている
  const volHeld = (sw || sustaining) && S.sho_volume > inp.volume + 0.005;
  const held = (sw || sustaining) && S.sounding && S.sounding !== sel;
  ctx.fillText(held ? `いまの${unit()}(鳴っているのは「${S.sounding}」)`
    : volHeld ? `いまの${unit()}(手を離しても鳴り続けます)` : `いまの${unit()}`, 16, h - 104);
  ctx.font = `bold 58px ${FONT_FU}`;
  if (sel) glowText(ctx, sel, 16, h - 44, sel === target ? "#bff0cf" : "#fff1cf", sel === target ? COL.ok : COL.gold, sounding ? 20 : 6);
  else { ctx.fillStyle = COL.muted; ctx.fillText("—", 16, h - 44); }
  ctx.font = `13px ${FONT}`;
  ctx.fillStyle = COL.muted;
  ctx.fillText(inp.has_grip ? `握り ${Math.round(inp.volume * 100)}%` : "握り(センサーなし)", 16, h - 20);
  roundRect(ctx, 100, h - 31, 110, 10, 5); ctx.fillStyle = "rgba(255,255,255,0.08)"; ctx.fill();
  if (volHeld) {   // 保っている音量(金)の上に、いまの握り(朱)
    roundRect(ctx, 100, h - 31, 110 * S.sho_volume, 10, 5); ctx.fillStyle = COL.gold; ctx.fill();
  }
  if (inp.volume > 0) {
    ctx.save(); ctx.shadowColor = "#ff8a4a"; ctx.shadowBlur = 10;
    const vg = ctx.createLinearGradient(100, 0, 210, 0);
    vg.addColorStop(0, COL.shu); vg.addColorStop(1, "#ffd76a");
    roundRect(ctx, 100, h - 31, 110 * inp.volume, 10, 5); ctx.fillStyle = vg; ctx.fill(); ctx.restore();
  }
  if (inp.switch && S.settings.switch_mode !== "off") {
    ctx.font = `bold 13px ${FONT}`;
    const label = { sustain: "スイッチ: 音を伸ばしています", hold: `スイッチ: ${unit()}を固定中` }[S.settings.switch_mode] || "スイッチ: 押下";
    glowText(ctx, label, 16, h - 128, COL.gold, COL.gold, 8);
  }

  // 右下: 次の合竹
  if (S.mode === "game" && next) {
    const t = nowT();
    ctx.textAlign = "right";
    ctx.fillStyle = COL.muted; ctx.font = `13px ${FONT}`;
    ctx.fillText(`次の${unit()}`, w - 16, h - 104);
    ctx.font = `bold 58px ${FONT_FU}`;
    glowText(ctx, next, w - 16, h - 44, "#ffe6a6", COL.gold, 12);
    if (t != null && S.next) {
      ctx.font = `13px ${FONT}`; ctx.fillStyle = COL.muted;
      ctx.fillText(`あと ${Math.max(0, S.next.start - t).toFixed(1)} 秒`, w - 16, h - 20);
    }
  }
  // 吹く楽器は握っている間だけ鳴る
  if (inp.has_grip && inp.volume <= 0 && !volHeld && inp.angle != null) {
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.font = `bold 14px ${FONT}`;
    const hint = PERSONAL ? `メーターに触れている間(か Space を押している間)だけ${instName()}が鳴ります`
      : S.link.sim ? `Space を押している間だけ${instName()}が鳴ります` : `握ると${instName()}が鳴ります`;
    const hw = ctx.measureText(hint).width + 24, hy = cy - rIn * 0.5 - 52;
    roundRect(ctx, cx - hw / 2, hy - 15, hw, 30, 15);   // 白い扇の上でも読めるよう、黒漆の札に
    ctx.fillStyle = "rgba(28,19,13,0.85)"; ctx.fill();
    ctx.lineWidth = 1; ctx.strokeStyle = "rgba(224,176,64,0.8)"; ctx.stroke();
    ctx.fillStyle = COL.ink; ctx.fillText(hint, cx, hy + 1);
  }
  // 右上: いま吹いている楽器
  ctx.textAlign = "right"; ctx.textBaseline = "alphabetic";
  ctx.font = `bold 28px ${FONT_FU}`;
  glowText(ctx, instName(), w - 16, 38, "#ffe6a6", COL.gold, 14);
  const nameW = ctx.measureText(instName()).width;
  ctx.font = `13px ${FONT}`; ctx.fillStyle = COL.muted;
  ctx.fillText(S.instrument && S.instrument.key === "sho" ? "合竹を選んで吹く" : "譜字を選んで吹く", w - 26 - nameW, 34);
  // 上: 合っているか
  ctx.textAlign = "left"; ctx.font = `bold 17px ${FONT}`;
  if (S.state === "playing" && sw) {
    const ready = sel === sw.to;
    glowText(ctx, ready ? `◯「${sw.to}」の用意ができました` : `持ち替え →「${sw.to}」(手を離しても前の音が続きます)`, 16, 28,
             ready ? "#bff0cf" : "#ffe6a6", ready ? COL.ok : COL.gold, 10);
  } else if (S.state === "playing" && target) {
    glowText(ctx, S.matching ? "◯ 合っています" : `「${target}」にしてください`, 16, 28,
             S.matching ? "#bff0cf" : "#ffd0c4", S.matching ? COL.ok : COL.shu, 10);
  }
  if (inp.calibrating || inp.angle == null) {
    ctx.fillStyle = "rgba(8,5,16,0.82)";
    ctx.fillRect(0, 0, w, h);
    message(ctx, w, h * 0.55, inp.calibrating && Object.keys(inp.raw).length
      ? "0度を合わせています… まっすぐ構えて動かさないでください"
      : "傾きのデータを待っています(マイコンの接続を確かめてください)", 17);
  }
  ctx.restore();
}

// ---------------------------------------------------------------- 足のレーン(左右): 光の柱と鼉太鼓
function drawLane(lane) {
  const [ctx, w, h] = setup($("lane-" + lane));
  if (!S) return;
  const col = lane === "left" ? COL.left : COL.right;
  const judgeY = h * 0.84;
  const r = Math.max(14, Math.min(w * 0.26, (w / 2 - 8) / 1.75, 38));
  const cx = w / 2;
  const t = nowT();
  const pulse = fx.enabled && (S.state === "playing" || S.state === "countin") ? beatPulse(t) : 0;
  const fl = Math.max(0, 1 - (performance.now() - flashes[lane]) / 300);
  const pressed = S.input.feet[lane];

  // 光の柱: 的から上へ
  const pillar = ctx.createLinearGradient(0, 0, 0, judgeY);
  pillar.addColorStop(0, alpha(col, 0));
  pillar.addColorStop(1, alpha(col, 0.18 + 0.3 * pulse + 0.4 * fl));
  ctx.fillStyle = pillar; ctx.fillRect(cx - r * 1.1, 0, r * 2.2, judgeY);

  // 上: 楽器の名前
  ctx.font = `700 26px ${FONT_FU}`;
  ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
  glowText(ctx, "鞨鼓", cx, 38, "#ffe6a6", COL.gold, 14);

  // コンボの数(当てるたびに弾む。フィーバー中は金色に燃える)
  if (combo >= 3 && S.mode === "game") {
    const age = (performance.now() - comboAt) / 1000;
    const sc = 1 + 0.45 * Math.max(0, 1 - age / 0.18);
    const size = Math.min(w * 0.44, 58);
    ctx.save();
    ctx.translate(cx, h * 0.3);
    ctx.scale(sc, sc);
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.font = `700 ${size}px ${FONT_FU}`;
    glowText(ctx, String(combo), 0, 0, "#ffffff", fever() ? "#ffb347" : col, fever() ? 30 : 18);
    ctx.font = `bold 13px ${FONT}`;
    glowText(ctx, fever() ? "コンボ・フィーバー" : "コンボ", 0, size * 0.66, fever() ? "#ffe6a6" : COL.ink, col, 6);
    ctx.restore();
  }

  // 的: 鼉太鼓(叩くと光って巴が回る。フィーバー中はいつも輝く)
  drawDadaiko(ctx, cx, judgeY, r, lane, Math.max(fl, S.input.feet[lane] ? 1 : 0, fever() ? 0.5 : 0, pulse * 0.3));

  // 落ちてくる玉(後ろに光の尾)
  if (chart && S.mode === "game" && t != null) {
    for (const n of chart.kakko) {
      if (n.lane !== lane) continue;
      const g = grades.get(n.id);
      if (g === "優" || g === "良") continue;
      const y = judgeY - ((n.t - t) / LEAD) * (judgeY - r);
      if (y < -r * 3 || y > h + r) continue;
      const rr = Math.min(r * 0.7, 26);
      if (g !== "不可") {
        const tail = ctx.createLinearGradient(0, y - rr * 3.2, 0, y);
        tail.addColorStop(0, alpha(col, 0)); tail.addColorStop(1, alpha(col, 0.55));
        ctx.fillStyle = tail;
        ctx.beginPath(); ctx.moveTo(cx - rr * 0.7, y); ctx.lineTo(cx, y - rr * 3.2); ctx.lineTo(cx + rr * 0.7, y); ctx.fill();
      }
      drawOrb(ctx, cx, y, rr, col, n.sym, g === "不可");
    }
  }
  // 判定の文字(派手な演出を切っているときだけ。入れているときは fx.js が出す)
  const now = performance.now();
  for (let i = effects.length - 1; i >= 0; i--) {
    const e = effects[i];
    const age = (now - e.born) / 700;
    if (age >= 1) { effects.splice(i, 1); continue; }
    if (e.lane !== lane) continue;
    ctx.globalAlpha = 1 - age;
    ctx.font = `bold ${Math.round(r * 0.9)}px ${FONT_FU}`;
    ctx.textAlign = "center";
    glowText(ctx, e.text, cx, judgeY - r * 1.6 - 14 - age * 30, e.color, e.color, 10);
    ctx.globalAlpha = 1;
  }
  // 踏む強さ(右端の細い棒)と閾値(筐体のときだけ意味がある)
  if (!PERSONAL) {
    const lv = S.input.foot_level[lane] || 0;
    const bx = w - 9, by0 = 16, by1 = h - 16;
    ctx.fillStyle = alpha(col, 0.2); ctx.fillRect(bx, by0, 4, by1 - by0);
    ctx.fillStyle = col; ctx.fillRect(bx, by1 - (by1 - by0) * lv, 4, (by1 - by0) * lv);
    const ty = by1 - (by1 - by0) * S.input.foot_threshold;
    ctx.fillStyle = COL.ink; ctx.fillRect(bx - 3, ty - 1, 10, 2);
  }
  // 名前
  const name = PERSONAL ? (lane === "left" ? "左(F)" : "右(J)") : (lane === "left" ? "左足(F)" : "右足(J)");
  ctx.font = `bold 16px ${FONT}`;
  ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
  glowText(ctx, name, cx, h - 12, COL.ink, col, 8);
}

function frameFx() {
  const playing = S && (S.state === "playing" || S.state === "countin");
  const pulse = playing && fx.enabled ? beatPulse(nowT()) : 0;
  document.documentElement.style.setProperty("--beat", pulse.toFixed(3));
  fx.petalRate = !S || !fx.enabled ? 0 : fever() ? 9 : playing ? 3 : S.state === "free" ? 1.5 : 0.8;
  document.body.classList.toggle("fx-off", !fx.enabled);
  // 吹いている間は、針の先からきらきら(合っていれば緑と金で多めに)
  if (S && S.sho_volume > 0 && S.state !== "result" && S.state !== "loading") {
    const tip = needleTip();
    if (tip) {
      const n = S.matching ? 3 : 1;
      for (let i = 0; i < n; i++) fx.sparkle(tip[0], tip[1], S.matching ? (i % 2 ? COL.gold : COL.ok) : COL.shu);
    }
  }
  scene.draw({ pulse, fever: !!fever() && fx.enabled, animate: fx.enabled });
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
  if (!force && now - sim.sentAt < 16) { sim.dirty = true; return; }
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

// 筐体で、鞨鼓の(足の)デバイスがまだないとき: F / J キーと、左右のレーンのクリックで鞨鼓を打つ
const cabinetFeet = () => !PERSONAL && S && !S.link.sim && !dlg.open;
const footDown = { left: false, right: false };
function cabinetFoot(lane, down) {
  if (footDown[lane] === down) return;
  footDown[lane] = down;
  post("foot", { lane, down });
}
const FOOT_KEYS = { KeyF: "left", KeyJ: "right" };
window.addEventListener("keydown", (e) => {
  const lane = FOOT_KEYS[e.code];
  if (!lane || !cabinetFeet() || e.repeat || e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
  cabinetFoot(lane, true);
  e.preventDefault();
});
window.addEventListener("keyup", (e) => {
  const lane = FOOT_KEYS[e.code];
  if (lane && !PERSONAL) cabinetFoot(lane, false);
});
for (const lane of ["left", "right"]) {
  const c = $("lane-" + lane);
  c.addEventListener("pointerdown", (e) => {
    if (!cabinetFeet()) return;
    c.setPointerCapture(e.pointerId);
    cabinetFoot(lane, true);
  });
  for (const ev of ["pointerup", "pointercancel"]) c.addEventListener(ev, () => { if (!PERSONAL) cabinetFoot(lane, false); });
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
