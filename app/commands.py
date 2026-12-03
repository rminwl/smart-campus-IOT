"""환기장치 명령 (계약 2절 POST /devices/{id}/commands). 이벤트 루프 스레드에서 동작.

흐름 (최악 약 13초 < 15초)
  1. cmd_id 생성 → QoS 1 로 …/vent-xx/cmd 발행
  2. ack(같은 cmd_id) 를 최대 10초 기다린다
     - 5초까지 ack 도 없고 데이터 토픽 state 로도 확인이 안 되면 **같은 cmd_id** 로 한 번 재전송
       (기기가 같은 cmd_id 는 duplicate 로 처리하므로 상태가 두 번 바뀌지 않는다)
  3. ack 가 오면 → acked
  4. ack 가 없으면 → 명령을 보낸 뒤 받은 데이터 토픽의 state 가 action 과 같으면 state_confirmed
     (최대 3초 더 기다린다), 끝까지 아니면 failed
멱등성: 같은 Idempotency-Key 는 10분 동안 첫 요청의 결과(진행 중이면 그 결과를 기다려서)를 그대로 돌려주고
        MQTT 명령을 다시 보내지 않는다.
"""
import asyncio
import json
import logging
import secrets
import time

import config

log = logging.getLogger("app.cmd")


class CommandService:
    def __init__(self, bridge):
        self.bridge = bridge
        self.pending: dict[str, asyncio.Future] = {}            # cmd_id → ack 를 기다리는 Future
        self.idem: dict[str, tuple[float, asyncio.Future]] = {}  # Idempotency-Key → (만든 시각, 결과 Future)

    # ---------- ack 수신 (ingest 가 이벤트 루프에서 호출) ----------
    def on_ack(self, payload: bytes):
        try:
            ack = json.loads(payload)
            cmd_id = str(ack["cmd_id"])
        except (ValueError, KeyError, TypeError):
            return
        fut = self.pending.get(cmd_id)
        if fut is not None and not fut.done():
            fut.set_result(ack)                                 # 늦게 온 ack(이미 응답 끝)는 무시된다

    # ---------- 요청 처리 ----------
    async def execute(self, dev, action: str, idem_key: str | None) -> dict:
        if not idem_key:
            return await self._run(dev, action)
        now = time.monotonic()
        for k, (t, _) in list(self.idem.items()):               # 10분 지난 키 정리
            if now - t > config.IDEMPOTENCY_TTL_S:
                del self.idem[k]
        hit = self.idem.get(idem_key)
        if hit is not None:
            log.info("Idempotency-Key 재사용 %s → 저장된 응답 (재발행 없음)", idem_key)
            return await asyncio.shield(hit[1])
        fut = asyncio.get_running_loop().create_future()
        self.idem[idem_key] = (now, fut)
        try:
            res = await self._run(dev, action)
        except BaseException as e:
            self.idem.pop(idem_key, None)                       # 내부 오류는 저장하지 않는다 (다시 시도 가능)
            if not fut.done():
                fut.set_exception(e if isinstance(e, Exception) else RuntimeError("cancelled"))
                fut.exception()                                 # 'never retrieved' 경고 방지
            raise
        fut.set_result(res)
        return res

    async def _run(self, dev, action: str) -> dict:
        loop = asyncio.get_running_loop()
        cmd_id = "c-" + secrets.token_hex(6)
        topic = f"{dev.base_topic}/cmd"
        payload = json.dumps({"cmd_id": cmd_id, "action": action})
        ack_fut = loop.create_future()
        self.pending[cmd_id] = ack_fut
        sent_at = config.now_ms()
        self.bridge.publish(topic, payload, qos=1)
        log.info("명령 %s %s → %s", cmd_id, action, dev.device_id)

        def confirmed() -> bool:
            # 명령을 보낸 뒤 서버가 받은 데이터 메시지의 state 로 확인 (기기 ts 는 쓰지 않는다)
            return dev.vent_state_at >= sent_at and dev.vent_state == action

        ack = None
        try:
            try:
                ack = await asyncio.wait_for(asyncio.shield(ack_fut), config.CMD_RESEND_AFTER_S)
            except asyncio.TimeoutError:
                if not confirmed():
                    log.info("명령 %s: %.0f초 동안 응답 없음 → 같은 cmd_id 로 재전송", cmd_id, config.CMD_RESEND_AFTER_S)
                    self.bridge.publish(topic, payload, qos=1)
                try:
                    ack = await asyncio.wait_for(asyncio.shield(ack_fut),
                                                 config.CMD_ACK_WAIT_S - config.CMD_RESEND_AFTER_S)
                except asyncio.TimeoutError:
                    ack = None
        finally:
            self.pending.pop(cmd_id, None)

        if ack is not None:
            ok = ack.get("result") == "ok"
            return {"cmd_id": cmd_id, "result": "acked" if ok else "failed",
                    "state": ack.get("state", dev.vent_state)}
        # ack 없음 → 데이터 토픽의 state 로 확인 (최대 3초 더)
        deadline = time.monotonic() + config.CMD_STATE_WAIT_S
        while not confirmed() and time.monotonic() < deadline:
            await asyncio.sleep(0.2)
        result = "state_confirmed" if confirmed() else "failed"
        log.info("명령 %s: ack 없음 → %s (state=%s)", cmd_id, result, dev.vent_state)
        return {"cmd_id": cmd_id, "result": result, "state": dev.vent_state}
