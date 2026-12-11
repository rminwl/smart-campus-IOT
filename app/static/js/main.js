// 관제실 대시보드.
// 흐름: 로그인 → /info · /devices · /latest · /alerts 로 첫 화면 → SSE 하나로 실시간 → /readings 로 최근 30분 그래프 채움.
// 받은 이벤트는 곧바로 store 에 반영하고(가벼움), 다시 그리기는 requestAnimationFrame 에서 초당 최대 4번만 한다
// → burst 때 이벤트가 몰려도 화면이 멈추지 않는다. 받은 값은 모두 textContent 로만 넣는다(innerHTML 은 상수 아이콘만).
import { API, api, login, session, setUnauthorizedHandler, uuid } from "./api.js";
import {
  METRICS, SPARK_MS, WINDOW_MS, store, resetStore, addPoints, seriesKey, metricValue, thresholdOf, levelOf,
  recordRate, ratePerSec, observeServerTime, serverNow,
} from "./store.js";
import { sparkline, lineChart, readTheme } from "./charts.js";

// 정적 파일 버전: 바꿔 배포하면 index.html · main.js · scene3d.js 의 주소가 달라져 브라우저가 새로 받는다
const ASSET_V = "20261211-3d2";
const $ = (s, root = document) => root.querySelector(s);

function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k === "svg") e.innerHTML = icon(v);            // 상수 아이콘만
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c != null) e.append(c);
  return e;
}

// ───────── 상수 ─────────
const TYPE_LABEL = { env: "온습도", co2: "CO₂", occupancy: "재실", door: "문", power: "전력", imu: "IMU", vent: "환기장치" };
const ALERT_META = {
  overheat: { label: "과열", icon: "thermo" },
  co2_high: { label: "CO₂ 높음", icon: "cloud" },
  overload: { label: "과부하", icon: "bolt" },
  over_capacity: { label: "정원 초과", icon: "users" },
  door_open_long: { label: "문 열림 방치", icon: "door" },
  fall: { label: "낙상", icon: "fall" },
};
const RESULT_LABEL = { acked: "acked", state_confirmed: "state_confirmed", failed: "failed" };
const FALL_HOT_MS = 2 * 60 * 1000;      // 낙상 경보 뒤 2분 동안 imu 를 빨갛게 강조
const RENDER_MIN_MS = 250;              // 다시 그리기 최소 간격 (초당 최대 4번)
const RESYNC_MS = 10000;                // /latest 로 상태 · 마지막 수신 시각 보정 (imu 는 SSE 로 안 온다)

const PATHS = {
  thermo: '<path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9z"/>',
  bolt: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  door: '<path d="M13 4h3a2 2 0 0 1 2 2v14M2 20h3M13 20h9M10 12v.01"/><path d="M13 4.56v16.16a1 1 0 0 1-1.24.97L5 20V5.56a2 2 0 0 1 1.51-1.94l4-1A2 2 0 0 1 13 4.56z"/>',
  doorClosed: '<rect x="5" y="3" width="14" height="18" rx="1.5"/><path d="M15 12h.01M2 21h20"/>',
  fan: '<path d="M12 12c0-3 1.5-7 5-7 2 0 3 1.5 3 3 0 3.5-4 4-8 4zm0 0c3 0 7 1.5 7 5 0 2-1.5 3-3 3-3.5 0-4-4-4-8zm0 0c0 3-1.5 7-5 7-2 0-3-1.5-3-3 0-3.5 4-4 8-4zm0 0c-3 0-7-1.5-7-5 0-2 1.5-3 3-3 3.5 0 4 4 4 8z"/>',
  fall: '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name] || ""}</svg>`;

// ───────── 형식 ─────────
const pad2 = (n) => String(n).padStart(2, "0");
const hms = (t) => { const d = new Date(t); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };
function ago(t) {
  if (!t) return "수신 없음";
  const s = Math.max(0, Math.round((serverNow() - t) / 1000));
  if (s < 60) return `${s}초 전`;
  if (s < 3600) return `${Math.floor(s / 60)}분 ${s % 60}초 전`;
  return `${Math.floor(s / 3600)}시간 전`;
}
const fmt = (v, digits) => (v == null ? "—" : v.toFixed(digits));

function summary(d) {
  const x = d.data;
  if (d.type === "imu") return fallText(d);
  if (!x) return "—";
  switch (d.type) {
    case "env": return `${fmt(x.temperature, 1)}°C · ${fmt(x.humidity, 0)}%`;
    case "co2": return `${fmt(x.co2, 0)} ppm`;
    case "occupancy": return `${x.count} / ${x.capacity}명`;
    case "door": return x.state === "open" ? "열림" : "닫힘";
    case "power": return `${fmt(x.power, 1)} W · ${fmt(x.energy, 1)} Wh`;
    case "vent": return `${x.state === "on" ? "ON" : "OFF"} · ${fmt(x.power, 1)} W`;
    default: return "—";
  }
}
function fallRecent(d) { const t = store.lastFall.get(d.device_id); return t && serverNow() - t < FALL_HOT_MS ? t : null; }
function fallText(d) {
  const hot = fallRecent(d);
  if (hot) return `낙상 감지 ${hms(hot)}`;
  const t = store.lastFall.get(d.device_id);
  return t ? `정상 · 마지막 낙상 ${hms(t)}` : "낙상 감시 중";
}
function summaryLevel(d) {
  if (d.type === "imu") return fallRecent(d) ? "bad" : "";
  let worst = "";
  for (const m of METRICS[d.type] || []) {
    const l = levelOf(d.type, m.key, metricValue(m, d.data), d.data);
    if (l === "bad") return "bad";
    if (l === "warn") worst = "warn";
  }
  return worst;
}

// ───────── 상태 ─────────
const dirty = { structure: true, values: true, kpi: true, chart: true, alerts: false, sparksAll: true };
const sparkDirty = new Set();
const newAlerts = [];             // 타임라인에 슬라이드 인할 경보
const ventUi = new Map();         // vent device_id → {pending, target, result, error, ms}
let refs = new Map();             // device_id → DOM 참조
let structureSig = "";
let booted = false;

function upsertDevice(x) {
  let d = store.devices.get(x.device_id);
  if (!d) {
    d = { device_id: x.device_id, type: x.type, room: x.room, status: x.status || "online",
          last_seen: x.last_seen ?? null, data: null, flashUntil: 0 };
    store.devices.set(d.device_id, d);
    dirty.structure = true;
  } else {
    if (x.room && x.room !== d.room) { d.room = x.room; dirty.structure = true; }
    if (x.type && x.type !== d.type) { d.type = x.type; dirty.structure = true; }
  }
  return d;
}
function setStatus(d, st) {
  if (!st || st === d.status) return;
  d.status = st;
  d.flashUntil = Date.now() + 2500;
  dirty.values = dirty.kpi = true;
}
function setData(d, data, t) {
  if (!data) return;
  if (d.last_seen == null || t >= d.last_seen) { d.data = data; d.last_seen = t; }
  for (const k of addPoints(d, data, t)) { sparkDirty.add(k); if (k === chartKey()) dirty.chart = true; }
  dirty.values = true;
}

// ───────── SSE (하나만, 지수 백오프 재연결) ─────────
let es = null, backoff = 1000, failures = 0, retryTimer = null;

function setConn(state) {
  const el = $("#conn");
  el.dataset.state = state;
  $("b", el).textContent = { live: "LIVE", retry: "재연결 중", down: "끊김", connecting: "연결 중" }[state];
}
function connectSSE() {
  clearTimeout(retryTimer);
  if (es) es.close();
  if (!session.token) return;
  es = new EventSource(`${API}/events?token=${encodeURIComponent(session.token)}`);
  es.onopen = () => {
    const wasDown = failures > 0;
    failures = 0; backoff = 1000; setConn("live");
    if (wasDown) resync();                    // 끊겨 있던 동안 놓친 값 · 상태 보정
  };
  es.onerror = () => {
    // 브라우저 자체 재연결 대신 직접 닫고 백오프로 다시 연다 (연결은 늘 하나)
    es.close(); es = null; failures++;
    setConn(failures >= 4 ? "down" : "retry");
    api("/devices").catch(() => {});          // 토큰이 만료됐으면 401 → 로그인 화면
    retryTimer = setTimeout(connectSSE, backoff);
    backoff = Math.min(backoff * 2, 30000);
  };
  es.addEventListener("reading", (e) => {
    const m = JSON.parse(e.data);
    const t = m.received_at ?? Date.now();
    if (m.received_at) observeServerTime(m.received_at);
    recordRate();
    const d = upsertDevice({ device_id: m.device_id, type: m.type, room: m.room });
    setData(d, m.data, t);
    if (d.type === "vent") dirty.vent = true;
  });
  es.addEventListener("status", (e) => {
    const m = JSON.parse(e.data);
    const d = store.devices.get(m.device_id);
    if (d) setStatus(d, m.status);
  });
  es.addEventListener("alert", (e) => addAlert(JSON.parse(e.data), true));
}

// ───────── 데이터 적재 ─────────
async function resync() {
  if (!session.token) return;
  try {
    const latest = await api("/latest");
    for (const x of latest) {
      const d = upsertDevice(x);
      setStatus(d, x.status);
      if (x.last_seen && (d.last_seen == null || x.last_seen > d.last_seen)) {
        if (x.data) setData(d, x.data, x.last_seen); else d.last_seen = x.last_seen;
      }
    }
    dirty.values = dirty.kpi = true;
  } catch { /* 다음 주기 */ }
}

async function fillHistory() {
  const from = Math.round(serverNow() - WINDOW_MS);
  await Promise.all([...store.devices.values()].filter((d) => METRICS[d.type]).map(async (d) => {
    try {
      const r = await api(`/readings?device_id=${encodeURIComponent(d.device_id)}&from=${from}&limit=5000`);
      const items = r.items.slice().sort((a, b) => a.received_at - b.received_at);
      for (const it of items) for (const k of addPoints(d, it.data, it.received_at)) sparkDirty.add(k);
      const last = items[items.length - 1];
      if (last && (!d.data || d.last_seen == null || last.received_at > d.last_seen)) { d.data = last.data; d.last_seen = last.received_at; }
    } catch { /* 실시간 값으로 채워진다 */ }
  }));
  dirty.values = dirty.chart = dirty.sparksAll = true;
}

function addAlert(a, live) {
  if (!a || store.alertIds.has(a.alert_id)) return;
  store.alertIds.add(a.alert_id);
  store.alerts.unshift(a);
  if (store.alerts.length > 500) store.alerts.length = 500;
  if (a.type === "fall") {
    const t = a.started_at || a.created_at;
    if (t > (store.lastFall.get(a.device_id) || 0)) store.lastFall.set(a.device_id, t);
    dirty.values = true;
  }
  dirty.kpi = true;
  if (live) {
    newAlerts.push(a);
    const meta = ALERT_META[a.type] || { label: a.type, icon: "fall" };
    toast(`${meta.label} · ${a.device_id} (${a.room})`, a.message, "bad", meta.icon);
  } else dirty.alerts = true;
}

// ───────── 그리기: 구조 (기기 구성이 바뀔 때만) ─────────
const statusBadge = (st) => h("span", { class: `badge ${st}`, text: st });
const sortDevices = (a, b) => a.room.localeCompare(b.room) || a.device_id.localeCompare(b.device_id);

function buildStructure() {
  const devs = [...store.devices.values()].sort(sortDevices);
  const sig = devs.map((d) => `${d.device_id}|${d.type}|${d.room}`).join(",");
  if (sig === structureSig) return;
  structureSig = sig;
  refs = new Map();
  for (const d of devs) refs.set(d.device_id, { metrics: [] });

  // 방 카드
  const rooms = new Map();
  for (const d of devs) { if (!rooms.has(d.room)) rooms.set(d.room, []); rooms.get(d.room).push(d); }
  const box = $("#rooms");
  box.replaceChildren();
  for (const [room, list] of rooms) {
    const chips = h("div", { class: "room-chips" });
    const body = h("div", { class: "metrics" });
    const health = h("span", { class: "room-health mono" });
    for (const d of list) {
      const r = refs.get(d.device_id);
      if (d.type === "door" || d.type === "vent") {
        r.chip = h("span", { class: `chip ${d.type}`, title: d.device_id }, h("i", { class: "ico" }), h("span", { class: "chip-t" }));
        chips.append(r.chip);
      } else if (d.type === "imu") {
        r.imu = h("div", { class: "metric imu" },
          h("div", { class: "m-main" },
            h("div", { class: "m-label" }, "낙상 감시 ", h("small", { class: "mono", text: d.device_id })),
            h("div", { class: "m-val" }, h("span", { class: "m-imu", svg: "fall" }), h("span", { class: "m-imu-t" }))),
          h("span", { class: "dot-st" }));
        body.append(r.imu);
      }
      for (const m of METRICS[d.type] || []) {
        if (!m.room) continue;
        const num = h("span", { class: "num" }), unit = h("span", { class: "unit" });
        const canvas = h("canvas", { class: "spark", "aria-hidden": "true" });
        const row = h("div", { class: "metric", title: `${d.device_id} · ${m.label}` },
          h("div", { class: "m-main" },
            h("div", { class: "m-label" }, `${m.label} `, h("small", { class: "mono", text: d.device_id })),
            h("div", { class: "m-val" }, num, unit)),
          canvas, h("span", { class: "dot-st" }));
        r.metrics.push({ m, num, unit, canvas, row, key: seriesKey(d.device_id, m.key) });
        body.append(row);
      }
    }
    if (!body.children.length) body.append(h("p", { class: "muted small", text: "표시할 측정값이 없습니다" }));
    const card = h("article", { class: "room" },
      h("header", {}, h("h3", { text: room }), h("span", { class: "spacer" }), health),
      chips.children.length ? chips : null, body);
    box.append(card);
    health.dataset.room = room;
  }
  $("#rooms-sub").textContent = `${rooms.size}개 공간 · ${devs.length}대`;

  // 기기 표
  const tbody = $("#devrows");
  tbody.replaceChildren();
  for (const d of devs) {
    const r = refs.get(d.device_id);
    r.tr = h("tr", {},
      h("td", { class: "mono", text: d.device_id }), h("td", { text: TYPE_LABEL[d.type] || d.type }),
      h("td", { class: "mono", text: d.room }), (r.tdStatus = h("td")), (r.tdSeen = h("td", { class: "mono muted" })),
      (r.tdVal = h("td", { class: "mono" })));
    tbody.append(r.tr);
  }

  // 차트 선택 상자
  const sel = $("#chart-series");
  const prev = sel.value;
  sel.replaceChildren();
  for (const d of devs) for (const m of METRICS[d.type] || []) {
    sel.append(h("option", { value: seriesKey(d.device_id, m.key), text: `${d.device_id} · ${m.label} (${d.room})` }));
  }
  const keys = [...sel.options].map((o) => o.value);
  const pick = keys.includes(prev) ? prev
    : keys.find((k) => k.endsWith(":co2")) || keys.find((k) => k.endsWith(":temperature")) || keys[0] || "";
  sel.value = pick;

  // 환기 제어 (manager 만)
  const vents = devs.filter((d) => d.type === "vent");
  const vbox = $("#vents");
  vbox.replaceChildren();
  for (const d of vents) {
    const r = refs.get(d.device_id);
    r.vSwitch = h("button", { class: "switch", type: "button", role: "switch", "aria-checked": "false",
                              "aria-label": `${d.device_id} 환기 켜기/끄기`, onclick: () => sendVent(d.device_id) }, h("i"));
    r.vState = h("span", { class: "v-state mono" });
    r.vRes = h("div", { class: "v-res mono" });
    r.vBadge = h("span");
    vbox.append(h("div", { class: "vent-card" },
      h("div", { class: "v-head" }, h("span", { class: "v-fan", svg: "fan" }), h("b", { class: "mono", text: d.device_id }),
        h("span", { class: "muted mono", text: d.room }), h("span", { class: "spacer" }), r.vBadge),
      h("div", { class: "v-row" }, r.vState, r.vSwitch), r.vRes));
  }
  if (!vents.length) vbox.append(h("p", { class: "muted small", text: "환기장치가 없습니다" }));

  dirty.values = dirty.chart = dirty.sparksAll = dirty.vent = true;
}

// ───────── 그리기: 값 (자주) ─────────
function renderValues() {
  const now = Date.now();
  const roomCount = new Map();
  for (const d of store.devices.values()) {
    const r = refs.get(d.device_id);
    if (!r) continue;
    const st = d.status;
    const c = roomCount.get(d.room) || { on: 0, n: 0 };
    c.n++; if (st === "online") c.on++;
    roomCount.set(d.room, c);

    for (const x of r.metrics) {
      const v = metricValue(x.m, d.data);
      const lvl = levelOf(d.type, x.m.key, v, d.data);
      x.num.textContent = v == null ? "—" : v.toFixed(x.m.digits);
      x.unit.textContent = d.type === "occupancy" && d.data ? `/ ${d.data.capacity}명` : x.m.unit;
      x.row.className = `metric lv-${lvl || "ok"} st-${st}`;
    }
    if (r.imu) {
      r.imu.className = `metric imu st-${st} ${fallRecent(d) ? "lv-bad" : "lv-ok"}`;
      $(".m-imu-t", r.imu).textContent = fallText(d);
    }
    if (r.chip) {
      const x = d.data || {};
      if (d.type === "door") {
        const open = x.state === "open";
        r.chip.className = `chip door ${open ? "is-open" : x.state ? "is-closed" : ""} st-${st}`;
        r.chip.firstChild.innerHTML = icon(open ? "door" : "doorClosed");
        r.chip.lastChild.textContent = x.state ? (open ? "열림" : "닫힘") : "—";
      } else {
        const on = x.state === "on";
        r.chip.className = `chip vent ${on ? "is-on" : x.state ? "is-off" : ""} st-${st}`;
        r.chip.firstChild.innerHTML = icon("fan");
        r.chip.lastChild.textContent = x.state ? `${on ? "ON" : "OFF"} ${fmt(x.power, 0)}W` : "—";
      }
      r.chip.title = `${d.device_id} · ${st}`;
    }
    // 표
    r.tdStatus.replaceChildren(statusBadge(st));
    r.tdSeen.textContent = ago(d.last_seen);
    r.tdVal.textContent = summary(d);
    r.tdVal.className = `mono lv-${summaryLevel(d) || "ok"}`;
    r.tr.classList.toggle("flash", d.flashUntil > now);
  }
  for (const [room, c] of roomCount) {
    const el = document.querySelector(`.room-health[data-room="${CSS.escape(room)}"]`);
    if (el) { el.textContent = `${c.on}/${c.n} online`; el.className = `room-health mono ${c.on === c.n ? "ok" : "warn"}`; }
  }
  $("#table-sub").textContent = `${store.devices.size}대`;
  renderVents();
}

function renderSparks() {
  const to = serverNow(), from = to - SPARK_MS;
  for (const d of store.devices.values()) {
    const r = refs.get(d.device_id);
    if (!r) continue;
    for (const x of r.metrics) {
      if (!dirty.sparksAll && !sparkDirty.has(x.key)) continue;
      const v = metricValue(x.m, d.data);
      sparkline(x.canvas, store.series.get(x.key), {
        from, to, threshold: thresholdOf(d.type, x.m.key, d.data), level: levelOf(d.type, x.m.key, v, d.data),
      });
    }
  }
  sparkDirty.clear();
  dirty.sparksAll = false;
}

const chartKey = () => $("#chart-series").value;
function renderChart() {
  const key = chartKey();
  const canvas = $("#chart");
  const id = key.slice(0, key.lastIndexOf(":")), mkey = key.slice(key.lastIndexOf(":") + 1);
  const d = store.devices.get(id);
  const m = d && (METRICS[d.type] || []).find((x) => x.key === mkey);
  const to = serverNow(), from = to - Number($("#chart-window").value) * 60e3;
  if (!d || !m) { lineChart(canvas, [], { from, to }); $("#chart-now").textContent = ""; $("#chart-th").textContent = "없음"; return; }
  const th = thresholdOf(d.type, m.key, d.data);
  const v = metricValue(m, d.data);
  const lvl = levelOf(d.type, m.key, v, d.data);
  const thText = th == null ? "없음" : d.type === "occupancy" ? `정원 ${th}명 초과` : `${th}${m.unit} 이상`;
  lineChart(canvas, store.series.get(key), {
    from, to, threshold: th, thresholdLabel: th == null ? "" : `임계 ${thText}`, step: !!m.step,
    yLabels: m.step ? { 0: "닫힘", 1: "열림" } : null, level: lvl,
  });
  const now = $("#chart-now");
  now.textContent = v == null ? "—" : m.step ? (v ? "열림" : "닫힘") : `${v.toFixed(m.digits)} ${m.unit}`;
  now.className = `chart-now mono lv-${lvl || "ok"}`;
  $("#chart-th").textContent = thText;
}

function renderKpi() {
  const c = { online: 0, stale: 0, offline: 0 };
  const rooms = new Set();
  for (const d of store.devices.values()) { c[d.status] = (c[d.status] || 0) + 1; rooms.add(d.room); }
  $("#k-total").textContent = store.devices.size;
  $("#k-rooms").textContent = `${rooms.size}개 공간`;
  $("#k-online").textContent = c.online;
  $("#k-stale").textContent = c.stale;
  $("#k-offline").textContent = c.offline;
  const hourAgo = serverNow() - 3600e3;
  const recent = store.alerts.filter((a) => (a.created_at || a.started_at) >= hourAgo).length;
  $("#k-alerts").textContent = recent;
  $("#k-alerts").closest(".kpi").classList.toggle("bad", recent > 0);
  $("#k-alerts-total").textContent = `전체 ${store.alerts.length}건`;
  $("#k-rate").textContent = ratePerSec().toFixed(1);
}

function alertItem(a) {
  const meta = ALERT_META[a.type] || { label: a.type, icon: "fall" };
  return h("li", { class: `al t-${a.type}`, "data-id": a.alert_id },
    h("span", { class: "al-ico", svg: meta.icon }),
    h("div", { class: "al-body" },
      h("div", { class: "al-top" }, h("b", { text: meta.label }), h("span", { class: "mono muted", text: hms(a.started_at || a.created_at) })),
      h("div", { class: "al-where mono" }, `${a.room} · ${a.device_id}`),
      h("div", { class: "al-msg", text: a.message || "" })));
}
function renderAlerts() {
  const list = $("#alerts");
  if (dirty.alerts) {                       // 첫 적재: 전체를 시간 역순으로
    store.alerts.sort((x, y) => (y.created_at || 0) - (x.created_at || 0));
    list.replaceChildren(...store.alerts.slice(0, 200).map(alertItem));
    if (!store.alerts.length) list.append(h("li", { class: "empty muted", text: "아직 경보가 없습니다" }));
    dirty.alerts = false;
  }
  if (newAlerts.length) {
    const empty = $(".empty", list);
    if (empty) empty.remove();
    for (const a of newAlerts.splice(0)) { const li = alertItem(a); li.classList.add("enter"); list.prepend(li); }
    while (list.children.length > 200) list.lastChild.remove();
  }
  $("#alerts-sub").textContent = `${store.alerts.length}건`;
}

function renderVents() {
  for (const d of store.devices.values()) {
    if (d.type !== "vent") continue;
    const r = refs.get(d.device_id);
    if (!r || !r.vSwitch) continue;
    const ui = ventUi.get(d.device_id) || {};
    const x = d.data || {};
    const on = x.state === "on";
    r.vBadge.replaceChildren(statusBadge(d.status));
    r.vState.textContent = x.state ? `${on ? "ON" : "OFF"} · ${fmt(x.power, 1)} W` : "상태 수신 전";
    r.vState.className = `v-state mono ${on ? "is-on" : ""}`;
    r.vSwitch.setAttribute("aria-checked", String(ui.pending ? ui.target === "on" : on));
    r.vSwitch.disabled = !!ui.pending;
    r.vSwitch.classList.toggle("busy", !!ui.pending);
    if (!dirty.vent) continue;               // 결과 줄은 바뀔 때만 다시 만든다 (스피너 애니메이션이 매번 처음부터 돌지 않게)
    if (ui.pending) r.vRes.replaceChildren(h("span", { class: "spinner" }), ` ${ui.target.toUpperCase()} 명령 전송 중… (ack 대기, 최대 15초)`);
    else if (ui.error) r.vRes.replaceChildren(h("span", { class: "res failed", text: "오류" }), ` ${ui.error}`);
    else if (ui.result) {
      const res = ui.result;
      r.vRes.replaceChildren(h("span", { class: `res ${res.result}`, text: RESULT_LABEL[res.result] || res.result }),
        ` → ${res.state ?? "?"} · cmd ${res.cmd_id} · ${(ui.ms / 1000).toFixed(1)}초 · ${hms(ui.at)}`);
    } else r.vRes.textContent = "";
  }
  dirty.vent = false;
}

// ───────── 환기 명령 ─────────
async function sendVent(id) {
  const d = store.devices.get(id);
  if (!d) return;
  const ui = ventUi.get(id) || {};
  if (ui.pending) return;
  const action = d.data && d.data.state === "on" ? "off" : "on";
  const key = uuid();                                   // 요청마다 새 키, 네트워크 오류로 다시 보낼 때만 같은 키
  Object.assign(ui, { pending: true, target: action, result: null, error: null });
  ventUi.set(id, ui);
  dirty.vent = true;
  const t0 = performance.now();
  const send = () => api(`/devices/${encodeURIComponent(id)}/commands`,
    { method: "POST", body: { action }, headers: { "Idempotency-Key": key } });
  try {
    let r;
    try { r = await send(); } catch (e) { if (e instanceof TypeError) r = await send(); else throw e; }
    ui.result = r;
    if (r.result !== "failed" && r.state) d.data = { ...(d.data || {}), state: r.state };   // 서버가 확인한 상태
    toast(`환기 ${action.toUpperCase()} · ${id}`, `${r.result} → ${r.state ?? "?"} (cmd ${r.cmd_id})`, r.result === "failed" ? "bad" : "ok", "fan");
  } catch (e) {
    ui.error = e.status === 403 ? "manager 권한이 필요합니다 (403)" : e.status === 401 ? "로그인이 만료되었습니다" : `명령 실패: ${e.message}`;
    toast("환기 명령 실패", ui.error, e.status === 403 ? "warn" : "bad", "fan");
  }
  ui.ms = performance.now() - t0;
  ui.at = Date.now();
  ui.pending = false;
  dirty.vent = dirty.values = true;
}

// ───────── 토스트 ─────────
function toast(title, body, kind = "info", ico = null) {
  const box = $("#toasts");
  const el = h("div", { class: `toast ${kind}`, role: "status" },
    ico ? h("span", { class: "t-ico", svg: ico }) : null,
    h("div", {}, h("b", { text: title }), body ? h("div", { class: "t-body", text: body }) : null));
  box.prepend(el);
  while (box.children.length > 4) box.lastChild.remove();
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 300); }, 5000);
}

// ───────── 루프 ─────────
let lastDraw = 0;
function frame(ts) {
  requestAnimationFrame(frame);
  if (!booted || ts - lastDraw < RENDER_MIN_MS) return;
  if (!(dirty.structure || dirty.values || dirty.kpi || dirty.chart || dirty.alerts || newAlerts.length || sparkDirty.size || dirty.sparksAll || dirty.vent)) return;
  lastDraw = ts;
  if (dirty.structure) { dirty.structure = false; buildStructure(); }
  if (dirty.values || dirty.vent) { dirty.values = false; renderValues(); }
  if (sparkDirty.size || dirty.sparksAll) renderSparks();
  if (dirty.chart) { dirty.chart = false; renderChart(); }
  if (dirty.kpi) { dirty.kpi = false; renderKpi(); }
  if (dirty.alerts || newAlerts.length) renderAlerts();
}

let ticks = 0;
function everySecond() {
  $("#clock").textContent = hms(Date.now());
  if (!booted) return;
  ticks++;
  dirty.values = dirty.kpi = true;               // "n초 전" · 수신량 · 1시간 경보 수
  if (ticks % 2 === 0) dirty.chart = true;       // 차트 창이 시간에 따라 흐른다
  if (ticks % 5 === 0) dirty.sparksAll = true;
}

// ───────── 시작 · 로그인 · 로그아웃 ─────────
async function boot() {
  $("#login-view").hidden = true;
  $("#main-view").hidden = false;
  $("#who-name").textContent = session.user || "";
  const role = $("#who-role");
  role.textContent = session.role;
  role.className = `role ${session.role}`;
  $("#vent-panel").hidden = session.role !== "manager";      // viewer 에게는 패널 자체가 없다
  resetStore(); refs = new Map(); structureSig = ""; ventUi.clear(); newAlerts.length = 0;
  $("#alerts").replaceChildren();
  setConn("connecting");
  try {
    const [info, devices, latest, alerts] = await Promise.all([api("/info"), api("/devices"), api("/latest"), api("/alerts")]);
    store.info = info;
    $("#prefix").textContent = info.topic_prefix || "—";
    $("#student").textContent = info.student_id || "—";
    for (const x of devices) upsertDevice(x);
    for (const x of latest) {
      const d = upsertDevice(x);
      d.status = x.status;
      if (x.data) { d.data = x.data; }
      d.last_seen = x.last_seen ?? d.last_seen;
    }
    for (const a of alerts.items) addAlert(a, false);
  } catch (e) {
    if (e.status !== 401) toast("첫 화면을 불러오지 못했습니다", e.message, "bad");
    return;
  }
  booted = true;
  Object.assign(dirty, { structure: true, values: true, kpi: true, chart: true, sparksAll: true, alerts: true });  // 경보 0건이어도 빈 목록 안내를 그린다
  connectSSE();
  fillHistory();
  setView(localStorage.getItem("view") === "3d" ? "3d" : "cards");
}

// ───────── 3D 뷰 (three.js 는 3D 탭을 처음 열 때만 불러온다) ─────────
let scene3d = null, scene3dLoading = null;
async function setView(v) {
  localStorage.setItem("view", v);
  for (const b of document.querySelectorAll(".seg [data-view]")) b.setAttribute("aria-selected", String(b.dataset.view === v));
  const is3d = v === "3d";
  $("#rooms").hidden = is3d;
  $("#view3d").hidden = !is3d;
  $("#v3-reset").hidden = !is3d;
  if (!is3d) { if (scene3d) scene3d.setActive(false); return; }
  if (!scene3d) {
    const msg = $("#v3-msg");
    msg.textContent = "3D 뷰를 불러오는 중…";
    try {
      scene3dLoading = scene3dLoading || import(`./scene3d.js?v=${ASSET_V}`);   // 버전 붙여 옛 캐시를 피한다
      const mod = await scene3dLoading;
      if (scene3d || !booted) return;
      scene3d = mod.createScene3D($("#v3-canvas"), {
        tipEl: $("#v3-tip"),
        describe: (id) => { const d = store.devices.get(id); return d ? `${d.device_id} (${TYPE_LABEL[d.type] || d.type} · ${d.room}) · ${d.status} · ${summary(d)} · ${ago(d.last_seen)}` : id; },
        canControl: () => session.role === "manager",
        ventPending: (id) => !!(ventUi.get(id) || {}).pending,
        onVentClick: (id) => {
          if (session.role !== "manager") { toast("환기장치 제어", "manager 만 켜고 끌 수 있습니다", "warn", "fan"); return; }
          sendVent(id);
        },
      });
      msg.textContent = "";
    } catch (e) {
      scene3dLoading = null;
      msg.textContent = `3D 뷰를 불러오지 못했습니다: ${e.message}. 카드 보기는 그대로 쓸 수 있습니다.`;
      return;
    }
  }
  if (localStorage.getItem("view") === "3d") scene3d.setActive(true);
}
for (const b of document.querySelectorAll(".seg [data-view]")) b.addEventListener("click", () => setView(b.dataset.view));
$("#v3-reset").addEventListener("click", () => scene3d && scene3d.resetView());

function logout(message) {
  booted = false;
  clearTimeout(retryTimer);
  if (es) { es.close(); es = null; }
  failures = 0; backoff = 1000;
  if (scene3d) { scene3d.dispose(); scene3d = null; }
  session.clear();
  $("#main-view").hidden = true;
  $("#login-view").hidden = false;
  $("#login-error").textContent = message || "";
  $("#login-form").reset();
}
setUnauthorizedHandler(() => { if (session.token) logout("로그인이 만료되었습니다. 다시 로그인하세요."); });

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const user = String(f.get("username") || "").trim(), pass = String(f.get("password") || "");
  if (!user || !pass) { $("#login-error").textContent = "아이디와 비밀번호를 입력하세요"; return; }
  const btn = $("#login-btn");
  btn.disabled = true;
  try {
    const r = await login(user, pass);
    session.set(r.access_token, r.role, user);
    $("#login-error").textContent = "";
    boot();
  } catch (err) {
    $("#login-error").textContent = err.status === 401 ? err.message : `서버에 연결할 수 없습니다 (${err.message})`;
  } finally { btn.disabled = false; }
});
$("#logout").addEventListener("click", () => logout(""));

function applyThemeIcon() {
  const dark = document.documentElement.dataset.theme !== "light";
  $("#theme").innerHTML = icon(dark ? "sun" : "moon");
}
$("#theme").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("theme", next);
  readTheme(); applyThemeIcon();
  if (scene3d) scene3d.refreshTheme();
  dirty.chart = dirty.sparksAll = true;
});
$("#chart-series").addEventListener("change", () => { dirty.chart = true; });
$("#chart-window").addEventListener("change", () => { dirty.chart = true; });
new ResizeObserver(() => { dirty.chart = dirty.sparksAll = true; }).observe($("#main-view"));

readTheme();
applyThemeIcon();
setInterval(everySecond, 1000);
setInterval(resync, RESYNC_MS);
everySecond();
requestAnimationFrame(frame);
window.__dashboardReady = true;
window.__scene3d = () => scene3d;          // 점검용 (콘솔에서 __scene3d().stats())
if (session.token) boot(); else $("#login-view").hidden = false;
