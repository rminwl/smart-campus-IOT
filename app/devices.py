"""기기 목록과 상태 판정 (계약 3절). 이벤트 루프 스레드에서만 접근한다."""
from dataclasses import dataclass

import config


@dataclass
class Device:
    device_id: str
    type: str
    room: str
    base_topic: str                 # <prefix>/<room>/<type>/<device_id> — cmd 토픽을 만들 때 쓴다
    first_seen: int                 # 이 기기를 처음 안 서버 시각
    conn: str | None = None         # 마지막 …/status 메시지 (online / offline / None=아직 못 받음)
    online_since: int | None = None # 마지막으로 status=online 을 받은 서버 시각
    last_seen: int | None = None    # 마지막 데이터 수신 서버 시각
    status: str = "online"          # 마지막으로 판정·통보한 상태
    vent_state: str | None = None   # vent: 데이터 토픽으로 마지막 확인된 state
    vent_state_at: int = 0          # 그 메시지의 서버 수신 시각
    latest: dict | None = None      # 마지막 정상 data (대시보드용)

    def public(self, now: int) -> dict:
        return {"device_id": self.device_id, "type": self.type, "room": self.room,
                "status": compute_status(self, now), "last_seen": self.last_seen}


def compute_status(d: Device, now: int) -> str:
    """offline > stale > online 순서로 판정. 시각은 모두 서버 수신 시각(ms).

    - offline: 마지막 status 메시지가 offline (LWT 포함)
    - stale:   online 인데 데이터가 30초(vent 90초) 넘게 없음. door 는 판정하지 않음
    - online:  그 밖 (status 를 못 받았어도 데이터가 오면 online)
    stale 기준점은 '마지막 데이터' 와 '다시 online 이 된 시각' 중 늦은 쪽이다.
    → 재접속 직후 첫 데이터가 오기 전에 옛 last_seen 때문에 stale 로 잘못 표시되지 않는다.
    """
    if d.conn == "offline":
        return "offline"
    limit = config.STALE_AFTER_S.get(d.type, config.STALE_DEFAULT_S)
    if limit is None:
        return "online"
    ref = max(d.last_seen or 0, d.online_since or 0, d.first_seen)
    return "stale" if now - ref > limit * 1000 else "online"


class Registry:
    def __init__(self):
        self.devices: dict[str, Device] = {}

    def get(self, device_id: str) -> Device | None:
        return self.devices.get(device_id)

    def touch(self, device_id: str, kind: str, room: str, base_topic: str, now: int,
              from_status: bool = False) -> Device:
        d = self.devices.get(device_id)
        if d is None:
            d = Device(device_id, kind, room, base_topic, first_seen=now)
            self.devices[device_id] = d
        elif from_status:
            # 상태 토픽의 방·토픽을 정본으로 쓴다 (topic-typo 고장은 데이터 토픽만 바꾼다)
            d.room, d.base_topic = room, base_topic
        return d

    def all(self) -> list[Device]:
        return [self.devices[k] for k in sorted(self.devices)]
