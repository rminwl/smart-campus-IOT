# 설계 메모 (설계 문서용)

학번 202302920 · 토픽 prefix `inu/s84d8` (sim 로그 첫 줄에서 확인)

## 1. 구성도

```
 [sensor-sim: 기기 9대] --MQTT 1883 (sim 계정)--> [mosquitto] --MQTT 1883 (bridge 계정, QoS1 구독)--> [app: FastAPI]
        ^                                              |                                                 |   |
        └------------- vent cmd (QoS1) <---------------┘<------------- 명령 발행 (bridge: cmd 쓰기만) ------┘   |
                                                                                                             |
  [브라우저 대시보드] <--HTTP REST + SSE, 호스트 8000 (JWT)--> [app] --SQLite 파일--> [/data 볼륨 appdata]
```

호스트에 열린 포트는 app 의 8000 하나뿐이다. 브로커(1883)는 compose 내부 네트워크 `internal` 에만 있다.

## 2. 구간표

| 구간 | 프로토콜 | 포트 | 서비스 이름 | 인증 · 권한 | 고장 증상 (어디를 볼지) |
|---|---|---|---|---|---|
| 기기 → 브로커 | MQTT 3.1.1 / TCP, 데이터 QoS0(door·vent QoS1), status QoS1+retain, LWT | 1883 (내부) | `sim` → `mosquitto` | 계정 `sim`, ACL: 센서·status·ack 쓰기, cmd 읽기 | 비밀번호 불일치 → `not authorised`, 데이터 0건. 기기가 끊기면 LWT `offline` |
| 브로커 → 앱 (수집) | MQTT 3.1.1, QoS1 구독, 고정 client_id + clean_session=False | 1883 (내부) | `mosquitto` → `app` | 계정 `bridge`, ACL: `<prefix>/#` 읽기 | ACL 에 막히면 SUBACK 0x80 → 앱 로그 `구독 거부됨`. 브로커 재시작 시 앱 로그 `연결 끊김 — 자동 재접속` |
| 앱 → 기기 (명령) | MQTT QoS1 `…/vent/<id>/cmd`, 응답 `…/ack` | 1883 (내부) | `app` → `mosquitto` → `sim` | `bridge` 는 cmd 쓰기만 (센서 토픽 쓰기 불가) | ack 없음 → 10초 뒤 state 확인. 앱 로그 `명령 … ack 없음 → state_confirmed/failed` |
| 앱 ↔ DB | SQLite (WAL) 파일 I/O | - | `app` 내부 `/data/app.db` (볼륨 `appdata`) | 컨테이너 파일시스템 | 잠김·디스크 오류 → `DB 쓰기 실패, 재시도` 로그, `/api/v1/stats` 의 write_queue 증가 |
| 브라우저 → 앱 (REST) | HTTP/1.1 JSON | **8000 (호스트 공개)** | `app` | JWT Bearer (HS256, 12시간), viewer / manager | 토큰 없음·위조 401, viewer 의 명령 403 |
| 앱 → 브라우저 (실시간) | SSE (`text/event-stream`) | 8000 | `app` | `?token=` 쿼리 (EventSource 는 헤더 불가) | 끊기면 EventSource 가 `retry: 3000` 으로 자동 재연결. 15초마다 keep-alive 주석 |
| 채점용 원본 구독 | MQTT | 1883 (docker exec 로 내부 접속) | `mosquitto` | 계정 `grader`, `<prefix>/#` 읽기 전용 | 막히면 채점기의 데이터 품질·경보 0점 |

## 3. 숫자 (CONTRACT.md 그대로, `app/config.py` 한곳에 모음)

| 항목 | 값 | 구현 |
|---|---|---|
| stale (env·co2·occupancy·power·imu) | 데이터 수신 후 **30초** 초과 | `devices.compute_status`, 1초 타이머 `Ingestor.ticker` |
| stale (vent) | **90초** | 같음 |
| stale (door) | 판정 안 함 | 같음 |
| stale 기준점 | max(마지막 데이터, 다시 online 된 시각, 처음 본 시각) — 서버 수신 시각 | 같음 |
| 경보 구간 병합 | 끝난 뒤 **60초** 안 재발 = 같은 구간 | `AlertEngine._step` |
| door_open_long | open 후 closed 없이 **120초** (1초 타이머로 판정. 타이머가 120초 시점을 못 본 채 closed 가 오면 closed 처리 때 경보를 만든다) | `AlertEngine.tick`, `_door` |
| 경보 임계값 | 온도 ≥ 30.0, CO2 ≥ 2500, 전력 ≥ 600, count > capacity, \|a\| ≥ 2.5 g | `alerts.condition` |
| 명령 ack 대기 | 최대 **10초** (5초에 같은 cmd_id 로 1회 재전송, 단 상태가 이미 확인되면 생략) | `CommandService._run` |
| ack 없을 때 state 확인 | 최대 **3초** 더 → 최악 약 13초 < 계약 **15초** | 같음 |
| Idempotency-Key | **10분** 동안 같은 응답, MQTT 재발행 없음 | `CommandService.execute` |
| readings limit | 기본 1000, 최대 10000 (초과 422) | `main.readings` |
| SSE keep-alive | 15초 | `sse.Hub.stream` |

## 4. 설계 선택

### 선택 1 — 중복 제거: 메모리 seq 집합(1차) + DB UNIQUE(device_id, seq) + INSERT OR IGNORE(최종)
- **고른 것**: 수집 태스크가 기기별 seq 집합으로 즉시 중복을 판정하고, 처음 본 것만 저장 큐 · 경보 · SSE 로 보낸다. DB 에는 UNIQUE 제약을 걸어 INSERT OR IGNORE 로 넣는다. 앱을 재시작하면 집합을 DB 에서 복원한다.
- **대안 A — DB 만 쓰기**: 메시지마다 INSERT 한 뒤 rowcount 로 새 행인지 확인. 정확하지만 메시지마다 DB 왕복이 필요해서 배치 쓰기를 할 수 없고, 저장이 끝날 때까지 SSE · 경보가 늦어진다.
- **대안 B — 메모리만 쓰기**: 가장 빠르지만 재시작하면 기억이 사라지고, 버그가 나면 DB 에 중복이 들어간다.
- **버린 이유**: 둘 다 "빠른 실시간 반영" 과 "저장 정확성" 중 하나를 포기한다. 둘을 겹쳐 쓰면 둘 다 얻는다. 메모리 비용은 기기·seq 하나에 수십 바이트라 수업 규모에서는 문제가 없다(장기 운영이라면 최근 N개만 유지).

### 선택 2 — 쓰기 큐 + 배치 트랜잭션 (DbWriter)
- **고른 것**: 수집 태스크는 저장할 행을 asyncio 큐에 넣기만 한다. 쓰기 태스크가 쌓인 것을 한 번에 꺼내(최대 5000건) 한 트랜잭션으로 `asyncio.to_thread` 에서 넣는다. 메시지가 몰릴수록 배치가 커져 처리량도 늘어난다(burst 10배 대응).
- **대안 — 메시지마다 INSERT + COMMIT**: 단순하지만 커밋마다 fsync 가 일어나고, 이벤트 루프에서 하면 루프가 막혀 SSE 지연과 MQTT 수신 적체가 생긴다.
- **버린 이유**: 채점은 기기별 저장률 99% 이상과 SSE p95 2초 이하를 동시에 요구한다. 쓰기를 분리해야 둘 다 지킬 수 있다.

### 선택 3 — 명령 타임아웃: ack 10초 + 데이터 state 확인 3초
- **고른 것**: ack 를 기다리다가 없으면, 명령을 보낸 뒤 받은 데이터 토픽의 state 로 확인한다(state_confirmed).
- **대안 A — ack 만 15초 기다리기**: no-ack 기기에서는 실제로 상태가 바뀌었는데도 failed 가 되고, 15초 경계에 걸린다.
- **대안 B — state 가 바뀌는 즉시 응답**: 빠르지만 ack 가 정상인 경우에도 acked 를 구분할 수 없다.
- **버린 이유**: 계약이 acked / state_confirmed / failed 를 구분하라고 요구한다. 재전송은 같은 cmd_id 로만 한다. 기기가 같은 cmd_id 를 duplicate 로 처리하므로 늦은 ack 상황에서도 상태가 두 번 바뀌지 않는다.

### 선택 4 — 브리지 세션: 고정 client_id + clean_session=False + QoS1 구독
- 앱이 재시작되거나 잠깐 끊겨도 브로커가 그동안의 QoS1 메시지(door · vent · status · ack)를 세션에 보관했다가 넘겨준다. QoS0 센서 데이터는 끊긴 동안 보관되지 않는다(mosquitto 기본값). 그래서 재시작 직후의 손실은 허용하고 설계 문서에 적는다.
- 대안인 clean session 은 구현이 단순하지만, 앱 재시작마다 문 열림 · 명령 응답을 잃을 수 있다.

### 선택 5 — stale 기준점에 "다시 online 된 시각" 포함
- drop 고장에서 복귀하면 status=online 이 먼저 오고 첫 데이터는 몇 초 뒤에 온다. 마지막 데이터 시각만 기준으로 쓰면 복귀 직후 잠깐 stale 로 잘못 표시된다. 기준을 max(last_seen, online_since) 로 두어 이 오표시를 막는다.

## 5. 남은 한계 · 운영 환경이라면

- 시뮬레이터가 재시작해 seq 가 1부터 다시 시작하면, 이미 있는 (device_id, seq) 와 겹쳐 새 데이터가 버려진다. 운영이라면 키에 기기 세션(부팅) 식별자를 넣어야 한다.
- 경보 구간 상태는 메모리에 있어서 앱을 재시작하면 진행 중이던 구간을 잊는다(재시작 직후 같은 구간에 경보가 한 번 더 날 수 있다).
- 브로커는 내부망 평문 1883 을 쓴다. 운영이라면 8883 TLS, 계정별 강한 비밀번호(.env · 비밀 관리), JWT 키 고정 주입(재시작해도 토큰 유지), 로그인 시도 제한이 필요하다.
- SSE 토큰이 URL 쿼리에 실리므로 접근 로그에 남지 않도록 uvicorn access log 를 껐다. 운영이라면 짧은 수명의 SSE 전용 토큰을 따로 발급한다.
- `persistence false`: 브로커를 재시작하면 retain(status)이 사라진다. 기기는 재접속할 때 online 을 다시 보내므로 상태는 곧 회복된다.
