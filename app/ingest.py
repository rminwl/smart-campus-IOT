"""수집 파이프라인: MQTT 메시지 → 검증 → 중복 제거 → (저장 큐 · 상태 · 경보 · SSE).

모든 처리는 이벤트 루프 스레드 하나에서 순서대로 일어난다 → 잠금 없이 상태를 바꿀 수 있다.
DB 쓰기는 DbWriter 큐로 넘기기만 하므로 여기서 기다리지 않는다.
"""
import asyncio
import json
import logging
from collections import Counter

import config
import validate
from devices import compute_status

log = logging.getLogger("app.ingest")


class Ingestor:
    def __init__(self, registry, writer, seen: dict[str, set[int]], hub=None, alerts=None, commands=None):
        self.registry = registry
        self.writer = writer
        self.seen = seen                  # device_id → 이미 받은 seq 집합 (DB 에서 복원)
        self.hub, self.alerts, self.commands = hub, alerts, commands
        self.q: asyncio.Queue = asyncio.Queue()
        self.prefix_parts = config.TOPIC_PREFIX.split("/")
        self.stats = Counter()            # accepted / duplicate / invalid:<이유> / status / ack

    def enqueue(self, recv_ms: int, topic: str, payload: bytes):
        """MqttBridge 가 call_soon_threadsafe 로 부른다 (이벤트 루프 스레드)."""
        self.q.put_nowait((recv_ms, topic, payload))

    async def run(self):
        while True:
            item = await self.q.get()
            try:
                self.handle(*item)
            except Exception:                     # 메시지 하나 때문에 수집이 멈추면 안 된다
                log.exception("메시지 처리 실패: %s", item[1])

    # ------------------------------------------------------------------
    def handle(self, recv_ms: int, topic: str, payload: bytes):
        parts = topic.split("/")
        n = len(self.prefix_parts)
        if parts[:n] != self.prefix_parts:
            return
        rest = parts[n:]                          # [room, type, device_id] (+ status | ack)
        if len(rest) == 3:
            self._data(recv_ms, topic, rest, payload)
        elif len(rest) == 4 and rest[3] == "status":
            self._status(recv_ms, rest, payload)
        elif len(rest) == 4 and rest[3] == "ack" and self.commands:
            self.stats["ack"] += 1
            self.commands.on_ack(payload)

    def _status(self, now: int, rest: list[str], payload: bytes):
        room, kind, did = rest[:3]
        text = payload.decode("utf-8", "replace").strip().lower()
        if text not in ("online", "offline"):
            return                                # retain 지우기(빈 payload) 등은 무시
        base = "/".join(self.prefix_parts + [room, kind, did])
        d = self.registry.touch(did, kind, room, base, now, from_status=True)
        self.stats["status"] += 1
        if text == "online" and d.conn != "online":
            d.online_since = now
        d.conn = text
        self.on_status_input(d, now)

    def _data(self, now: int, topic: str, rest: list[str], payload: bytes):
        room, kind, did = rest
        d = self.registry.get(did)
        if d is None:
            base = "/".join(self.prefix_parts + [room, kind, did])
            d = self.registry.touch(did, kind, room, base, now)
        msg, why = validate.parse(payload, d.type, did)
        if msg is None:
            # 계약 4절: 잘못된 메시지는 저장 · 경보 · SSE 에서 제외하고 개수만 센다
            self.stats[f"invalid:{why}"] += 1
            return
        seq = msg["seq"]
        seen = self.seen.setdefault(did, set())
        if seq in seen:
            # 중복 (device_id, seq): 이미 처리한 메시지 → 저장 · 경보 · SSE 모두 건너뛴다.
            # (메모리 집합은 빠른 1차 판정, DB 의 UNIQUE + INSERT OR IGNORE 가 최종 보장)
            self.stats["duplicate"] += 1
            return
        seen.add(seq)
        self.stats["accepted"] += 1
        data = msg["data"]
        d.last_seen = now
        d.latest = data
        if isinstance(msg.get("room"), str) and d.conn is None:
            d.room = msg["room"]
        self.writer.put_reading((did, seq, msg["ts"], now, json.dumps(data, separators=(",", ":"))))
        if d.type == "vent":
            d.vent_state, d.vent_state_at = data["state"], now
        self.on_status_input(d, now)
        if self.alerts:
            self.alerts.on_reading(d, data, now)
        if self.hub and d.type != "imu":           # imu 는 초당 5건이라 SSE 에서 생략
            self.hub.publish("reading", {"device_id": did, "seq": seq, "ts": msg["ts"], "received_at": now,
                                         "room": d.room, "type": d.type, "data": data})

    def on_status_input(self, d, now: int):
        """상태에 영향을 주는 입력(status 메시지 · 데이터)이 오면 타이머를 기다리지 않고 바로 재판정."""
        self.refresh_status(d, now)

    def refresh_status(self, d, now: int):
        """판정 결과가 바뀌었을 때만 SSE status 이벤트를 보낸다. 1초 타이머(tick)도 이 함수를 쓴다."""
        st = compute_status(d, now)
        if st != d.status:
            log.info("상태 %s: %s → %s", d.device_id, d.status, st)
            d.status = st
            if self.hub:
                self.hub.publish("status", {"device_id": d.device_id, "status": st, "at": now})

    async def ticker(self):
        """백그라운드 타이머: stale 판정(데이터가 '안 오는 것' 은 메시지로 알 수 없다) + door 120초 판정."""
        while True:
            await asyncio.sleep(config.STATUS_TICK_S)
            now = config.now_ms()
            for d in self.registry.all():
                self.refresh_status(d, now)
            if self.alerts:
                self.alerts.tick(self.registry, now)
