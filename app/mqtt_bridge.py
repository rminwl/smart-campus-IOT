"""브로커 연결 (paho-mqtt 2.x, CallbackAPIVersion.VERSION2).

paho 는 자기 네트워크 스레드에서 콜백을 부른다. 그 스레드에서는 아무 처리도 하지 않고
(수신 시각만 찍고) loop.call_soon_threadsafe 로 asyncio 쪽에 넘긴다 → 상태는 이벤트 루프 하나만 만진다.
"""
import logging
import time

import paho.mqtt.client as mqtt

import config

log = logging.getLogger("app.mqtt")


class MqttBridge:
    def __init__(self, loop, on_message):
        """on_message(recv_ms, topic, payload) 는 이벤트 루프 스레드에서 호출된다."""
        self.loop = loop
        self.on_message = on_message
        p = config.TOPIC_PREFIX
        # 데이터 · 상태 · ack 만 구독 (cmd 는 우리가 보내는 것이라 받지 않는다)
        self.subs = [(f"{p}/+/+/+", 1), (f"{p}/+/+/+/status", 1), (f"{p}/+/vent/+/ack", 1)]
        c = mqtt.Client(callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
                        client_id=config.MQTT_CLIENT_ID, clean_session=False, protocol=mqtt.MQTTv311)
        c.username_pw_set(config.MQTT_USER, config.MQTT_PW)
        c.reconnect_delay_set(min_delay=1, max_delay=10)     # 자동 재접속
        c.max_inflight_messages_set(100)
        c.max_queued_messages_set(0)                          # 0 = 무제한 (끊긴 동안 보낼 명령 보관)
        c.on_connect = self._on_connect
        c.on_disconnect = self._on_disconnect
        c.on_subscribe = self._on_subscribe
        c.on_message = self._on_message
        self.client = c
        self.connected = False

    def start(self):
        self.client.connect_async(config.MQTT_HOST, config.MQTT_PORT, keepalive=30)
        self.client.loop_start()

    def stop(self):
        self.client.disconnect()
        self.client.loop_stop()

    # ---- paho 스레드에서 호출되는 콜백 ----
    def _on_connect(self, client, userdata, flags, reason_code, properties):
        if reason_code.is_failure:
            log.warning("브로커 접속 거부: %s", reason_code)
            return
        self.connected = True
        log.info("브로커 접속 (session_present=%s) → 구독 %s", flags.session_present, [s for s, _ in self.subs])
        # 재접속할 때마다 on_connect 가 다시 불리므로 여기서 구독해야 재구독이 보장된다
        client.subscribe(self.subs)

    def _on_subscribe(self, client, userdata, mid, reason_codes, properties):
        for rc in reason_codes:
            if rc.is_failure:
                log.error("구독 거부됨 (ACL 확인): %s", rc)

    def _on_disconnect(self, client, userdata, flags, reason_code, properties):
        self.connected = False
        log.warning("브로커 연결 끊김 (%s) — 자동 재접속", reason_code)

    def _on_message(self, client, userdata, msg):
        recv_ms = int(time.time() * 1000)          # 서버 수신 시각은 여기서 찍는다 (가장 정확)
        self.loop.call_soon_threadsafe(self.on_message, recv_ms, msg.topic, msg.payload)

    # ---- 발행 (이벤트 루프에서 호출해도 안전: paho publish 는 스레드 안전) ----
    def publish(self, topic: str, payload: str, qos: int = 1):
        info = self.client.publish(topic, payload, qos=qos)
        if info.rc != mqtt.MQTT_ERR_SUCCESS and info.rc != mqtt.MQTT_ERR_NO_CONN:
            log.warning("발행 실패 rc=%s topic=%s", info.rc, topic)
        return info
