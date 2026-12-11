// Canvas 로 직접 그리는 스파크라인 · 라인 차트 (외부 라이브러리 없음 → 오프라인에서도 동작).
// 색은 CSS 변수에서 읽어 두고, 테마가 바뀌면 readTheme() 로 다시 읽는다.

const C = {};
export function readTheme() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of ["ink", "muted", "line", "grid", "ok", "warn", "bad", "accent"]) C[k] = cs.getPropertyValue(`--${k}`).trim();
}

const colorFor = (lvl) => (lvl === "bad" ? C.bad : lvl === "warn" ? C.warn : C.accent);
const MONO = '11px ui-monospace, "Cascadia Mono", Consolas, monospace';

function prep(canvas) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return null;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = Math.round(w * dpr), H = Math.round(h * dpr);
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

/** from 이후 점 (바로 앞 점 하나 포함 → 왼쪽 끝이 비지 않게) */
function visible(pts, from) {
  let lo = 0, hi = pts.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (pts[mid].t < from) lo = mid + 1; else hi = mid; }
  return pts.slice(Math.max(0, lo - 1));
}

export function sparkline(canvas, pts, { from, to, threshold = null, level = "" }) {
  const p = prep(canvas);
  if (!p) return;
  const { ctx, w, h } = p;
  const vis = visible(pts || [], from);
  if (vis.length < 2) {
    ctx.strokeStyle = C.line; ctx.setLineDash([2, 3]);
    ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke(); ctx.setLineDash([]);
    return;
  }
  let lo = Infinity, hi = -Infinity;
  for (const q of vis) { if (q.v < lo) lo = q.v; if (q.v > hi) hi = q.v; }
  // 임계선은 값이 그 근처(최댓값의 125% 안)일 때만 넣는다 — 멀리 있으면 선이 납작해진다
  const showTh = threshold != null && threshold <= Math.max(hi, 1e-9) * 1.25;
  if (showTh) { lo = Math.min(lo, threshold); hi = Math.max(hi, threshold); }
  if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
  const pad = 2;
  const X = (t) => pad + ((t - from) / (to - from)) * (w - pad * 2);
  const Y = (v) => h - pad - ((v - lo) / (hi - lo)) * (h - pad * 2);
  if (showTh) {
    ctx.strokeStyle = C.bad; ctx.globalAlpha = 0.7; ctx.setLineDash([2, 2]); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, Y(threshold)); ctx.lineTo(w, Y(threshold)); ctx.stroke();
    ctx.setLineDash([]); ctx.globalAlpha = 1;
  }
  ctx.strokeStyle = colorFor(level); ctx.lineWidth = 1.4; ctx.lineJoin = "round";
  ctx.beginPath();
  vis.forEach((q, i) => (i ? ctx.lineTo(X(Math.max(q.t, from)), Y(q.v)) : ctx.moveTo(X(Math.max(q.t, from)), Y(q.v))));
  ctx.stroke();
  const last = vis[vis.length - 1];
  ctx.fillStyle = colorFor(level);
  ctx.beginPath(); ctx.arc(X(last.t), Y(last.v), 2, 0, Math.PI * 2); ctx.fill();
}

function niceStep(span, n) {
  const raw = span / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
}
const hhmm = (t) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

/**
 * opts: from, to(ms) · threshold · thresholdLabel · step(계단형, door) · yLabels({값: 글자}) · level · gapMs
 */
export function lineChart(canvas, pts, opts) {
  const p = prep(canvas);
  if (!p) return;
  const { ctx, w, h } = p;
  const { from, to, threshold = null, thresholdLabel = "", step = false, yLabels = null, level = "", gapMs = 75000 } = opts;
  const L = 56, R = 14, T = 14, B = 24;
  const pw = w - L - R, ph = h - T - B;
  const vis = visible(pts || [], from);

  let lo = Infinity, hi = -Infinity;
  for (const q of vis) { if (q.v < lo) lo = q.v; if (q.v > hi) hi = q.v; }
  if (threshold != null) { lo = Math.min(lo, threshold); hi = Math.max(hi, threshold); }
  if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
  if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
  const padV = (hi - lo) * 0.08; lo -= padV; hi += padV;
  if (yLabels) { lo = -0.15; hi = 1.15; }
  const X = (t) => L + ((t - from) / (to - from)) * pw;
  const Y = (v) => T + ph - ((v - lo) / (hi - lo)) * ph;

  // 격자 · y 눈금
  ctx.font = MONO; ctx.lineWidth = 1;
  const yt = [];
  if (yLabels) for (const k of Object.keys(yLabels)) yt.push(Number(k));
  else { const s = niceStep(hi - lo, 4); for (let v = Math.ceil(lo / s) * s; v <= hi + 1e-9; v += s) yt.push(+v.toFixed(10)); }
  const ySpan = yt.length > 1 ? Math.abs(yt[1] - yt[0]) : 1;
  const yd = yLabels ? 0 : ySpan >= 1 ? 0 : ySpan >= 0.1 ? 1 : 2;
  ctx.textAlign = "right"; ctx.textBaseline = "middle";
  for (const v of yt) {
    const y = Math.round(Y(v)) + 0.5;
    ctx.strokeStyle = C.grid; ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(L + pw, y); ctx.stroke();
    ctx.fillStyle = C.muted; ctx.fillText(yLabels ? yLabels[v] : v.toFixed(yd), L - 8, y);
  }
  // x 눈금 (분)
  const span = to - from;
  const xs = span <= 5 * 60e3 ? 60e3 : span <= 15 * 60e3 ? 3 * 60e3 : 5 * 60e3;
  ctx.textAlign = "center"; ctx.textBaseline = "top";
  for (let t = Math.ceil(from / xs) * xs; t <= to; t += xs) {
    const x = Math.round(X(t)) + 0.5;
    ctx.strokeStyle = C.grid; ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + ph); ctx.stroke();
    ctx.fillStyle = C.muted; ctx.fillText(hhmm(t), x, T + ph + 6);
  }
  ctx.strokeStyle = C.line; ctx.strokeRect(L + 0.5, T + 0.5, pw, ph);

  // 경보 임계선 (점선)
  if (threshold != null) {
    const y = Y(threshold);
    ctx.strokeStyle = C.bad; ctx.setLineDash([5, 4]); ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(L + pw, y); ctx.stroke(); ctx.setLineDash([]);
    if (thresholdLabel) {
      ctx.fillStyle = C.bad; ctx.textAlign = "right"; ctx.textBaseline = "bottom";
      ctx.fillText(thresholdLabel, L + pw - 4, y - 3);
    }
  }

  if (!vis.length) {
    ctx.fillStyle = C.muted; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText("이 기간에 받은 데이터가 없습니다", L + pw / 2, T + ph / 2);
    return;
  }

  ctx.save();
  ctx.beginPath(); ctx.rect(L, T, pw, ph); ctx.clip();
  ctx.strokeStyle = colorFor(level); ctx.lineWidth = 1.6; ctx.lineJoin = "round";
  ctx.beginPath();
  let prev = null;
  for (const q of vis) {
    const x = X(q.t), y = Y(q.v);
    if (!prev) ctx.moveTo(x, y);
    else if (step) { ctx.lineTo(x, Y(prev.v)); ctx.lineTo(x, y); }
    else if (q.t - prev.t > gapMs) ctx.moveTo(x, y);     // 끊긴 구간은 잇지 않는다 (offline · stale)
    else ctx.lineTo(x, y);
    prev = q;
  }
  if (step && prev) ctx.lineTo(X(to), Y(prev.v));          // 계단형은 마지막 상태를 지금까지 잇는다
  ctx.stroke();
  ctx.restore();

  const last = vis[vis.length - 1];
  ctx.fillStyle = colorFor(level);
  ctx.beginPath(); ctx.arc(X(last.t), Y(last.v), 3, 0, Math.PI * 2); ctx.fill();
}
