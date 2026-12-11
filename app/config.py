"""환경 변수 → 설정값. 계약(CONTRACT.md)의 숫자는 여기 한곳에 모은다.

방 이름 · 정원 · 이상치 시점 같은 값은 절대 적지 않는다 — 모두 받은 메시지로 판단한다.
"""
import os
import secrets
import time

TOPIC_PREFIX = os.environ.get("TOPIC_PREFIX", "").strip().strip("/")
STUDENT_ID = os.environ.get("STUDENT_ID", "").strip()     # 대시보드 표시용 (/api/v1/info)
MQTT_HOST = os.environ.get("MQTT_HOST", "mosquitto")
MQTT_PORT = int(os.environ.get("MQTT_PORT", "1883"))
MQTT_USER = os.environ.get("MQTT_USER", "bridge")
MQTT_PW = os.environ.get("MQTT_PW", "")
# 고정 client_id: 재접속해도 같은 세션(clean_session=False)을 이어 받는다
MQTT_CLIENT_ID = os.environ.get("MQTT_CLIENT_ID") or f"app-bridge-{TOPIC_PREFIX.replace('/', '-') or 'x'}"

DB_PATH = os.environ.get("DB_PATH", "/data/app.db")

# JWT 서명 키: 비어 있으면 시작할 때마다 무작위 생성 (기본값을 코드·compose 에 적지 않는다).
# → 앱을 재시작하면 이전 토큰은 무효가 된다 (다시 로그인).
JWT_SECRET = os.environ.get("JWT_SECRET") or secrets.token_urlsafe(48)
JWT_TTL_S = 12 * 3600

ACCOUNTS = {
    # username: (password, role)
    "viewer": (os.environ.get("VIEWER_PW", "viewer-pass"), "viewer"),
    "manager": (os.environ.get("MANAGER_PW", "manager-pass"), "manager"),
}

# ── 계약 3절: 상태 판정 ──
STALE_AFTER_S = {"vent": 90.0, "door": None}     # door 는 stale 판정 안 함
STALE_DEFAULT_S = 30.0
STATUS_TICK_S = 1.0                              # 백그라운드 판정 주기

# ── 계약 5절: 경보 ──
MERGE_GAP_S = 60.0          # 구간이 끝나고 60초 안에 다시 만족하면 같은 구간
DOOR_OPEN_LONG_S = 120.0    # open 후 closed 없이 120초 → 그 시점이 구간 시작
TEMP_HIGH = 30.0
CO2_HIGH = 2500
POWER_HIGH = 600
FALL_G = 2.5

# ── 계약 2절: 명령 (전체 15초 안에 응답) ──
CMD_ACK_WAIT_S = 10.0       # ack 를 기다리는 최대 시간 (5초에 한 번, 같은 cmd_id 로 재전송)
CMD_RESEND_AFTER_S = 5.0
CMD_STATE_WAIT_S = 3.0      # ack 가 없을 때 데이터 토픽 state 를 더 기다리는 시간 → 최악 13초
IDEMPOTENCY_TTL_S = 600.0   # 같은 Idempotency-Key 는 10분간 같은 응답

READINGS_LIMIT_DEFAULT = 1000
READINGS_LIMIT_MAX = 10000


def now_ms() -> int:
    """서버 시각 (epoch ms). 상태·경보 판정은 기기 ts 가 아니라 이 값으로 한다."""
    return int(time.time() * 1000)
