// REST 호출 · 토큰 보관. 401 이면 등록된 핸들러로 로그인 화면에 돌아간다.
export const API = "/api/v1";

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const session = {
  token: sessionStorage.getItem("token"),
  role: sessionStorage.getItem("role"),
  user: sessionStorage.getItem("user"),
  set(token, role, user) {
    Object.assign(this, { token, role, user });
    sessionStorage.setItem("token", token); sessionStorage.setItem("role", role); sessionStorage.setItem("user", user);
  },
  clear() { this.token = this.role = this.user = null; sessionStorage.clear(); },
};

let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

function detailOf(body, status) {
  const d = body && body.detail;
  if (typeof d === "string") return d;
  if (d) return JSON.stringify(d);
  return `HTTP ${status}`;
}

export async function api(path, { method = "GET", body, headers = {} } = {}) {
  const r = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${session.token}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => null);
  if (r.status === 401) { onUnauthorized(); throw new ApiError(401, "로그인이 만료되었습니다"); }
  if (!r.ok) throw new ApiError(r.status, detailOf(data, r.status));
  return data;
}

export async function login(username, password) {
  const r = await fetch(API + "/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }),
  });
  if (r.status === 401) throw new ApiError(401, "아이디 또는 비밀번호가 틀렸습니다");
  if (!r.ok) throw new ApiError(r.status, `로그인 실패 (HTTP ${r.status})`);
  return r.json();
}

// Idempotency-Key 용 uuid v4. randomUUID 는 보안 컨텍스트(https · localhost)에서만 있으므로
// IP 로 접속한 http 에서도 되도록 getRandomValues 로 대신 만든다.
export function uuid() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const x = [...b].map((v) => v.toString(16).padStart(2, "0")).join("");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
