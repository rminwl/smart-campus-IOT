// 화면 상태: 기기 · 시계열 버퍼 · 경보 · 수신량. 방 이름 · 기기 ID · 정원은 하나도 적지 않는다 (모두 받은 데이터).

export const WINDOW_MS = 30 * 60 * 1000;   // 시계열은 최근 30분만 들고 있는다
export const MAX_POINTS = 1500;            // 기기 · 측정값마다 최대 점 수 (burst 때도 메모리 · 그리기 시간 고정)
export const SPARK_MS = 5 * 60 * 1000;     // 스파크라인 기간

// type → 측정값. room: 방 카드에 큰 숫자로 보일지, map: 숫자가 아닌 값을 차트용 숫자로
export const METRICS = {
  env: [{ key: "temperature", label: "온도", unit: "°C", digits: 1, room: true },
        { key: "humidity", label: "습도", unit: "%", digits: 1, room: true }],
  co2: [{ key: "co2", label: "CO₂", unit: "ppm", digits: 0, room: true }],
  occupancy: [{ key: "count", label: "재실", unit: "명", digits: 0, room: true }],
  power: [{ key: "power", label: "전력", unit: "W", digits: 1, room: true }],
  vent: [{ key: "power", label: "환기장치 전력", unit: "W", digits: 1 }],
  door: [{ key: "state", label: "문 (열림=1)", unit: "", digits: 0, step: true, map: (s) => (s === "open" ? 1 : s === "closed" ? 0 : null) }],
};

export const store = {
  info: null,
  devices: new Map(),     // device_id → {device_id, type, room, status, last_seen, data, flashUntil}
  series: new Map(),      // "device_id:key" → [{t, v}] (t 오름차순, 서버 수신 시각)
  alerts: [],             // 최신이 앞
  alertIds: new Set(),
  lastFall: new Map(),    // imu device_id → 마지막 fall 경보 시각
};

export function resetStore() {
  store.info = null;
  store.devices.clear(); store.series.clear(); store.alerts.length = 0; store.alertIds.clear(); store.lastFall.clear();
  buckets.clear(); clock.n = 0; clock.offset = 0;
}

// 서버 시각 추정: reading 의 received_at - 도착 시각 을 부드럽게 따라간다 ("n초 전" · 차트 창이 PC 시계에 덜 흔들리게)
export const clock = { offset: 0, n: 0 };
export function observeServerTime(serverMs) {
  const diff = serverMs - Date.now();
  clock.offset = clock.n++ === 0 ? diff : clock.offset * 0.9 + diff * 0.1;
}
export const serverNow = () => Date.now() + clock.offset;

export const seriesKey = (id, key) => `${id}:${key}`;

export function metricValue(m, data) {
  if (!data) return null;
  const v = m.map ? m.map(data[m.key]) : data[m.key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** reading 하나를 시계열에 넣는다. 바뀐 시계열 키 목록을 돌려준다. */
export function addPoints(d, data, t) {
  const changed = [];
  for (const m of METRICS[d.type] || []) {
    const v = metricValue(m, data);
    if (v == null) continue;
    const k = seriesKey(d.device_id, m.key);
    let s = store.series.get(k);
    if (!s) store.series.set(k, (s = []));
    if (insertPoint(s, t, v)) changed.push(k);
  }
  return changed;
}

function insertPoint(s, t, v) {
  const n = s.length;
  if (!n || t > s[n - 1].t) s.push({ t, v });
  else {
    let lo = 0, hi = n;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (s[mid].t < t) lo = mid + 1; else hi = mid; }
    if (lo < n && s[lo].t === t) return false;        // /readings 와 SSE 가 겹친 같은 메시지
    s.splice(lo, 0, { t, v });
  }
  const cut = serverNow() - WINDOW_MS;
  let drop = 0;
  while (drop < s.length && s[drop].t < cut) drop++;
  drop = Math.max(drop, s.length - MAX_POINTS);
  if (drop > 0) s.splice(0, drop);
  return true;
}

/** 경보 임계값. 정원은 occupancy 메시지의 capacity 를 쓴다. vent · humidity · door 는 없음. */
export function thresholdOf(type, key, data) {
  const th = (store.info && store.info.thresholds) || {};
  if (type === "occupancy" && key === "count") return data && typeof data.capacity === "number" ? data.capacity : null;
  if (type === "env" && key === "temperature") return th.temperature ?? null;
  if (type === "co2" && key === "co2") return th.co2 ?? null;
  if (type === "power" && key === "power") return th.power ?? null;
  return null;
}

/** "" · "warn"(임계 근처) · "bad"(경보 조건). 근처 = 온도 90%, CO2 · 전력 80%, 재실 90% 이상 */
export function levelOf(type, key, v, data) {
  if (v == null) return "";
  const lim = thresholdOf(type, key, data);
  if (lim == null) return "";
  if (type === "occupancy") return v > lim ? "bad" : v >= lim * 0.9 ? "warn" : "";
  const near = key === "temperature" ? 0.9 : 0.8;
  return v >= lim ? "bad" : v >= lim * near ? "warn" : "";
}

// 수신량: 초 단위 칸에 센 뒤 직전 10초(지금 채워지는 칸 제외) 평균
const buckets = new Map();
export function recordRate() {
  const s = Math.floor(Date.now() / 1000);
  buckets.set(s, (buckets.get(s) || 0) + 1);
}
export function ratePerSec(win = 10) {
  const s = Math.floor(Date.now() / 1000);
  let sum = 0;
  for (const [k, v] of buckets) {
    if (k < s - win) buckets.delete(k);
    else if (k < s) sum += v;
  }
  return sum / win;
}
