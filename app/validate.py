"""계약 4절 입력 검증. 통과하지 못한 메시지는 저장 · 경보 · SSE 에 쓰지 않고 개수만 센다."""
import json
import math

RANGES = {
    "temperature": (-40, 85), "humidity": (0, 100), "co2": (0, 10000),
    "count": (0, 1000), "capacity": (0, 1000), "power": (0, 20000), "energy": (0, math.inf),
}
# 종류별로 반드시 있어야 하는 data 필드 (필드 누락 = 잘못된 메시지)
REQUIRED = {
    "env": ("temperature", "humidity"), "co2": ("co2",), "occupancy": ("count", "capacity"),
    "power": ("power", "energy"), "door": ("state",), "vent": ("state",), "imu": ("samples",),
}
STATES = {"door": ("open", "closed"), "vent": ("on", "off")}


def is_num(v) -> bool:
    """숫자인가 — bool·문자열("812")·NaN 은 숫자가 아니다."""
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def parse(payload: bytes, kind: str, topic_device: str) -> tuple[dict | None, str]:
    """→ (메시지, "") 또는 (None, 버린 이유)."""
    try:
        m = json.loads(payload)
    except (ValueError, UnicodeDecodeError):
        return None, "json"
    if not isinstance(m, dict):
        return None, "json"
    for k in ("device_id", "seq", "ts", "data"):
        if k not in m:
            return None, f"missing:{k}"
    if m["device_id"] != topic_device:
        return None, "device_id"                      # 토픽과 다른 기기를 사칭한 메시지
    seq, ts, data = m["seq"], m["ts"], m["data"]
    if not is_num(seq) or seq != int(seq) or not is_num(ts) or not isinstance(data, dict):
        return None, "type"
    m["seq"], m["ts"] = int(seq), int(ts)
    ok, why = valid_data(kind, data)
    return (m, "") if ok else (None, why)


def valid_data(kind: str, data: dict) -> tuple[bool, str]:
    if not data:
        return False, "empty"
    for k in REQUIRED.get(kind, ()):
        if k not in data:
            return False, f"missing:{k}"
    if kind in STATES and data.get("state") not in STATES[kind]:
        return False, "state"
    if kind == "imu":
        s = data.get("samples")
        if not isinstance(s, list) or not s:
            return False, "samples"
        for row in s:
            if not isinstance(row, list) or len(row) != 6 or not all(is_num(x) for x in row):
                return False, "samples"
            if any(abs(x) > 16 for x in row[:3]) or any(abs(x) > 2000 for x in row[3:]):
                return False, "range"
        return True, ""
    for k, v in data.items():
        if k in RANGES:
            if not is_num(v):
                return False, "type"                  # 숫자 자리에 문자열 등
            lo, hi = RANGES[k]
            if not lo <= v <= hi:
                return False, "range"
    return True, ""
