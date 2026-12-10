"""경보 엔진 (계약 5절). 이벤트 루프 스레드에서만 호출된다.

구간(episode) 규칙
  - 조건을 만족하는 메시지가 오면 구간 시작 → 그 순간 경보 1건 생성
  - 조건을 만족하지 않는 메시지가 오면 구간 끝 (ended_at = 그 메시지의 수신 시각)
  - 끝난 뒤 60초 안에 다시 만족하면 같은 구간으로 이어 본다 → 경보를 새로 만들지 않는다
  - door_open_long: open 후 closed 없이 120초가 지난 시점이 구간 시작 (1초 타이머 tick 에서 판정)
시각은 모두 서버 수신 시각(ms). 기기 ts 는 쓰지 않는다.
"""
import logging
import math
from dataclasses import dataclass

import config

log = logging.getLogger("app.alerts")

ALERT_OF = {"env": "overheat", "co2": "co2_high", "power": "overload", "occupancy": "over_capacity",
            "imu": "fall", "door": "door_open_long"}


def condition(kind: str, data: dict) -> tuple[bool, str]:
    """메시지 하나가 경보 조건을 만족하는가 → (만족 여부, 메시지 문구). door 는 타이머로 따로 본다."""
    if kind == "env":
        t = data["temperature"]
        return t >= config.TEMP_HIGH, f"온도 {t}°C"
    if kind == "co2":
        c = data["co2"]
        return c >= config.CO2_HIGH, f"CO2 {c}ppm"
    if kind == "power":
        p = data["power"]
        return p >= config.POWER_HIGH, f"전력 {p}W"
    if kind == "occupancy":
        n, cap = data["count"], data["capacity"]
        return n > cap, f"재실 {n}명 / 정원 {cap}명"
    if kind == "imu":
        # 샘플 중 하나라도 |a| = √(ax²+ay²+az²) ≥ 2.5 g 이면 낙상
        peak = max(math.sqrt(r[0] ** 2 + r[1] ** 2 + r[2] ** 2) for r in data["samples"])
        return peak >= config.FALL_G, f"충격 {peak:.2f}g"
    return False, ""


@dataclass
class Episode:
    alert_id: str
    active: bool = True             # 지금 조건을 만족하는 중인가
    ended_at: int | None = None     # 마지막으로 끝난 시각 (active=False 일 때)


class AlertEngine:
    def __init__(self, writer, hub, existing: list[dict]):
        self.writer, self.hub = writer, hub
        self.items: list[dict] = [{k: v for k, v in a.items() if k != "num"} for a in existing]
        self.num = max((a["num"] for a in existing), default=0)
        self.episodes: dict[tuple[str, str], Episode] = {}     # (device_id, type) → 현재/직전 구간
        self.door_open_since: dict[str, int] = {}              # door device_id → open 을 처음 본 시각

    # ---------- 메시지 입력 ----------
    def on_reading(self, dev, data: dict, now: int):
        kind = dev.type
        if kind == "door":
            self._door(dev, data["state"], now)
            return
        if kind not in ALERT_OF:
            return
        hit, text = condition(kind, data)
        self._step(dev, ALERT_OF[kind], hit, now, now, text)

    def _step(self, dev, atype: str, hit: bool, now: int, started_at: int, text: str):
        key = (dev.device_id, atype)
        ep = self.episodes.get(key)
        if hit:
            if ep is not None and (ep.active or started_at - ep.ended_at <= config.MERGE_GAP_S * 1000):
                ep.active, ep.ended_at = True, None            # 진행 중이거나 60초 안에 재발 → 같은 구간
                return
            self.episodes[key] = Episode(self._create(dev, atype, started_at, now, text))
        elif ep is not None and ep.active:
            ep.active, ep.ended_at = False, now                # 불만족 메시지 → 구간 끝

    def _door(self, dev, state: str, now: int):
        did = dev.device_id
        if state == "open":
            self.door_open_since.setdefault(did, now)          # 이미 열려 있으면 처음 열린 시각 유지
        else:
            t0 = self.door_open_since.pop(did, None)
            ep = self.episodes.get((did, "door_open_long"))
            # 120초가 지났는데 타이머가 아직 못 봤다 (예: 호스트 절전으로 VM 이 멈췄다가 깨어나
            # closed 가 tick 보다 먼저 처리됨) → 구간은 실제로 있었으므로 닫기 전에 경보를 만든다.
            limit = int(config.DOOR_OPEN_LONG_S * 1000)
            if t0 is not None and now - t0 >= limit and not (ep is not None and ep.active):
                self._step(dev, "door_open_long", True, now, t0 + limit, f"문 열림 {(now - t0) // 1000}초 지속")
                ep = self.episodes.get((did, "door_open_long"))
            if ep is not None and ep.active:
                ep.active, ep.ended_at = False, now            # closed → 구간 끝

    # ---------- 1초 타이머 ----------
    def tick(self, registry, now: int):
        """door_open_long: 메시지가 오지 않아도 120초가 지나는 순간을 잡아야 하므로 타이머로 본다."""
        for did, t0 in list(self.door_open_since.items()):
            if now - t0 < config.DOOR_OPEN_LONG_S * 1000:
                continue
            ep = self.episodes.get((did, "door_open_long"))
            if ep is not None and ep.active:
                continue                                       # 이번 열림에 대해 이미 경보를 냈다
            dev = registry.get(did)
            if dev is not None:
                secs = (now - t0) // 1000
                self._step(dev, "door_open_long", True, now, t0 + int(config.DOOR_OPEN_LONG_S * 1000),
                           f"문 열림 {secs}초 지속")

    # ---------- 경보 생성 ----------
    def _create(self, dev, atype: str, started_at: int, now: int, text: str) -> str:
        self.num += 1
        a = {"alert_id": f"a-{self.num}", "type": atype, "device_id": dev.device_id, "room": dev.room,
             "started_at": started_at, "created_at": now, "message": text}
        self.items.append(a)                                   # 메모리에 먼저 → /alerts 에 바로 보인다
        self.writer.put_alert((self.num, a["alert_id"], atype, dev.device_id, dev.room, started_at, now, text))
        if self.hub:
            self.hub.publish("alert", a)
        log.info("경보 %s %s %s %s", a["alert_id"], atype, dev.device_id, text)
        return a["alert_id"]

    def query(self, frm: int | None, to: int | None) -> list[dict]:
        return [a for a in self.items
                if (frm is None or a["created_at"] >= frm) and (to is None or a["created_at"] <= to)]
