// 대시보드: 로그인 → /latest · /alerts 로 첫 화면 → EventSource(?token=) 로 실시간 갱신.
// MQTT 브로커 계정은 브라우저에 주지 않는다 — 브라우저는 우리 API(HTTP/SSE)만 본다.
"use strict";
const API = "/api/v1";
const $ = (s) => document.querySelector(s);
const TYPE_LABEL = { env: "온습도", co2: "CO2", occupancy: "재실", door: "문", power: "전력", imu: "IMU", vent: "환기장치" };
const STATUS_LABEL = { online: "online", stale: "stale", offline: "offline" };
const ALERT_LABEL = { overheat: "과열", co2_high: "CO2 높음", overload: "과부하", over_capacity: "정원 초과",
                      door_open_long: "문 열림 방치", fall: "낙상" };

let token = sessionStorage.getItem("token");
let role = sessionStorage.getItem("role");
let es = null;
const devices = new Map();   // device_id → {device_id, type, room, status, last_seen, data}
const alertIds = new Set();
const cmdMsg = new Map();    // device_id → 마지막 명령 결과 문구 (행을 다시 그려도 남도록)

async function api(path, opts = {}) {
  const r = await fetch(API + path, { ...opts, headers: { "Content-Type": "application/json",
    Authorization: `Bearer ${token}`, ...(opts.headers || {}) } });
  if (r.status === 401) { logout(); throw new Error("401"); }
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error((body && body.detail) || r.status);
  return body;
}

// ---------- 로그인 ----------
$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const r = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: f.get("username"), password: f.get("password") }) });
  if (!r.ok) { $("#login-error").textContent = "아이디 또는 비밀번호가 틀렸습니다"; return; }
  const js = await r.json();
  token = js.access_token; role = js.role;
  sessionStorage.setItem("token", token); sessionStorage.setItem("role", role);
  $("#login-error").textContent = "";
  start();
});
$("#logout").addEventListener("click", logout);

function logout() {
  sessionStorage.clear(); token = role = null;
  if (es) { es.close(); es = null; }
  $("#main-view").hidden = true; $("#login-view").hidden = false;
}

async function start() {
  $("#login-view").hidden = true; $("#main-view").hidden = false;
  $("#who").textContent = role === "manager" ? "관리자(manager)" : "조회자(viewer)";
  try {
    const [latest, alerts] = await Promise.all([api("/latest"), api("/alerts")]);
    devices.clear(); latest.forEach((d) => devices.set(d.device_id, d));
    $("#alerts").replaceChildren(); alertIds.clear();
    alerts.items.forEach((a) => addAlert(a, false));
    render();
  } catch (err) { return; }
  connect();
  fillFromDb();
}

// 앱 재시작 직후에는 서버 메모리에 마지막 값이 없다. 값을 드물게 보내는 기기(door · vent)가
// "데이터 없음"으로 오래 남지 않도록, 그런 기기만 DB 에 저장된 최근 10분 중 마지막 값으로 채운다.
async function fillFromDb() {
  const from = Date.now() - 10 * 60 * 1000;
  await Promise.all([...devices.values()].filter((d) => !d.data).map(async (d) => {
    try {
      const r = await api(`/readings?device_id=${encodeURIComponent(d.device_id)}&from=${from}&limit=10000`);
      const last = r.items.reduce((a, b) => (!a || b.received_at > a.received_at ? b : a), null);
      if (!last || d.data) return;          // 그사이 SSE 로 새 값이 왔으면 그대로 둔다
      d.data = last.data; d.last_seen = Math.max(d.last_seen || 0, last.received_at);
      renderDevice(d);
    } catch (err) { /* 실시간 값이 오면 채워진다 */ }
  }));
}

// ---------- 실시간 (SSE) ----------
function connect() {
  if (es) es.close();
  es = new EventSource(`${API}/events?token=${encodeURIComponent(token)}`);
  es.onopen = () => { $("#conn").textContent = "실시간"; $("#conn").classList.add("live"); };
  es.onerror = () => { $("#conn").textContent = "재연결 중…"; $("#conn").classList.remove("live"); };
  es.addEventListener("reading", (e) => {
    const m = JSON.parse(e.data);
    const d = devices.get(m.device_id) || { device_id: m.device_id, type: m.type, room: m.room, status: "online" };
    d.data = m.data; d.last_seen = m.received_at;
    const isNew = !devices.has(m.device_id);
    devices.set(m.device_id, d);
    isNew ? render() : renderDevice(d);
  });
  es.addEventListener("status", (e) => {
    const m = JSON.parse(e.data);
    const d = devices.get(m.device_id);
    if (d) { d.status = m.status; renderDevice(d); }
  });
  es.addEventListener("alert", (e) => addAlert(JSON.parse(e.data), true));
}

// ---------- 화면 ----------
function fmtValue(d) {
  const x = d.data;
  if (!x) return "데이터 없음";
  switch (d.type) {
    case "env": return `${x.temperature}°C · ${x.humidity}%`;
    case "co2": return `${x.co2} ppm`;
    case "occupancy": return `${x.count} / ${x.capacity}명`;
    case "door": return x.state === "open" ? "열림" : "닫힘";
    case "power": return `${x.power} W · ${x.energy} Wh`;
    case "vent": return `${x.state === "on" ? "켜짐" : "꺼짐"} · ${x.power} W`;
    case "imu": return `${(x.samples || []).length}샘플 @ ${x.hz}Hz`;
    default: return JSON.stringify(x);
  }
}
function isHot(d) {
  const x = d.data || {};
  return (d.type === "env" && x.temperature >= 30) || (d.type === "co2" && x.co2 >= 2500) ||
         (d.type === "power" && x.power >= 600) || (d.type === "occupancy" && x.count > x.capacity);
}
function ago(ms) {
  if (!ms) return "수신 기록 없음";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s}초 전` : `${Math.floor(s / 60)}분 전`;
}
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

function render() {
  const rooms = new Map();
  [...devices.values()].sort((a, b) => a.device_id.localeCompare(b.device_id))
    .forEach((d) => { if (!rooms.has(d.room)) rooms.set(d.room, []); rooms.get(d.room).push(d); });
  const box = $("#rooms"); box.replaceChildren();
  [...rooms.keys()].sort().forEach((room) => {
    const card = el("div", "card room");
    card.append(el("h3", null, room));
    rooms.get(room).forEach((d) => card.append(deviceRow(d)));
    box.append(card);
  });
}

function deviceRow(d) {
  const row = el("div", "dev"); row.id = "dev-" + d.device_id;
  fillRow(row, d);
  return row;
}
function fillRow(row, d) {
  row.replaceChildren();
  row.append(el("span", "id", `${d.device_id} `), el("span", `badge ${d.status}`, STATUS_LABEL[d.status] || d.status));
  const v = el("span", "val" + (isHot(d) ? " hot" : ""), `${TYPE_LABEL[d.type] || d.type}: ${fmtValue(d)}`);
  row.append(v, el("span", "seen", ago(d.last_seen)));
  if (d.type === "vent" && role === "manager") {
    const ctl = el("div", "ctl");
    const msg = el("span", null, cmdMsg.get(d.device_id) || "");
    ["on", "off"].forEach((action) => {
      const b = el("button", action === "off" ? "ghost" : "", action === "on" ? "환기 켜기" : "환기 끄기");
      b.onclick = () => sendCommand(d, action, ctl, msg);
      ctl.append(b);
    });
    ctl.append(msg);
    row.append(ctl);
  }
}
function renderDevice(d) {
  const row = document.getElementById("dev-" + d.device_id);
  if (row && !row.querySelector("button:disabled")) fillRow(row, d); else if (!row) render();
}

async function sendCommand(d, action, ctl, msg) {
  ctl.querySelectorAll("button").forEach((b) => (b.disabled = true));
  msg.textContent = "전송 중…";
  // 누를 때마다 키 1개. 응답 전까지 버튼을 막아 두 번 전송을 막고, 네트워크 오류로 다시 보낼 때는
  // 같은 키를 쓴다 → 서버가 같은 응답을 돌려주고 MQTT 명령을 다시 보내지 않는다
  const key = `ui-${d.device_id}-${action}-${Date.now()}`;
  const send = () => api(`/devices/${encodeURIComponent(d.device_id)}/commands`,
    { method: "POST", body: JSON.stringify({ action }), headers: { "Idempotency-Key": key } });
  try {
    let r;
    try { r = await send(); } catch (err) { if (err instanceof TypeError) r = await send(); else throw err; }
    const label = { acked: "완료(ack)", state_confirmed: "완료(상태 확인)", failed: "실패" }[r.result] || r.result;
    cmdMsg.set(d.device_id, `${label} → ${r.state} (${new Date().toLocaleTimeString()})`);
  } catch (err) { cmdMsg.set(d.device_id, `오류: ${err.message}`); }
  ctl.querySelectorAll("button").forEach((b) => (b.disabled = false));
  msg.textContent = cmdMsg.get(d.device_id);
  renderDevice(d);   // 응답을 기다리는 동안 건너뛴 새 값 반영 (문구는 cmdMsg 에서 다시 그려진다)
}

function addAlert(a, live) {
  if (alertIds.has(a.alert_id)) return;
  alertIds.add(a.alert_id);
  const li = el("li", live ? "new" : "");
  li.append(el("div", "t", `${ALERT_LABEL[a.type] || a.type} · ${a.device_id} (${a.room})`),
            el("div", "m", `${a.message} · ${new Date(a.started_at).toLocaleTimeString()}`));
  $("#alerts").prepend(li);
  $("#alert-count").textContent = `${alertIds.size}건`;
}

setInterval(() => { document.querySelectorAll(".dev").forEach((row) => {
  const d = devices.get(row.id.slice(4)); if (d) row.querySelector(".seen").textContent = ago(d.last_seen); }); }, 5000);

// imu 는 서버가 SSE 로 보내지 않으므로(초당 5건) 10초마다 /latest 로 마지막 수신 시각 · 값 · 상태를 맞춘다.
// SSE 재연결 사이에 놓친 이벤트도 여기서 보정된다.
setInterval(async () => {
  if (!token || $("#main-view").hidden) return;
  try {
    (await api("/latest")).forEach((x) => {
      const d = devices.get(x.device_id);
      if (!d) { devices.set(x.device_id, x); render(); return; }
      d.status = x.status;
      if (x.last_seen && (!d.last_seen || x.last_seen > d.last_seen)) { d.last_seen = x.last_seen; if (x.data) d.data = x.data; }
      renderDevice(d);
    });
  } catch (err) { /* 다음 주기에 다시 */ }
}, 10000);

if (token) start(); else { $("#login-view").hidden = false; }
