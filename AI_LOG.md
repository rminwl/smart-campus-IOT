# AI 사용 기록

도구: Claude Code (Claude Opus 5.5). 작업 중에 실제로 있었던 일만 기록한다.

| # | 날짜 | 요청 | AI 결과 | 무엇이 틀렸나 | 어떻게 발견했나 | 어떻게 고쳤나 |
|---|---|---|---|---|---|---|
| 1 | 2026-12-03 | "1절 골격은 이미 만들었으니 확인만 하고 2절부터" | 골격을 확인했더니 compose.yaml 이 템플릿과 같았다(STUDENT_ID 202612345, TOPIC_PREFIX 없음). sim.yaml · acl · grading.json 도 예시값(202612345, inu/s7a68) 그대로였다. 그대로 두면 채점 0점이라 먼저 고치자고 제안했다 | (AI 오류 아님) 골격이 덜 끝나 있었다 | `diff compose.yaml ../kit/compose.template.yaml` 결과가 같음. 키트 sim.yaml 의 학번 202302920 을 sha256 해 앞 4자리(84d8)가 내 prefix 와 같은지 확인. `docker compose logs sim` 첫 줄 `prefix=inu/s84d8` 로 최종 확인 | 학번 · prefix · 기기 9대(env 2, co2 2, occupancy 1, door 1, power 1, imu 1, vent 1)로 수정하고 커밋 |
| 2 | 2026-12-03 | ACL 확인: bridge 로 센서 토픽에 발행하면 로그에 Denied PUBLISH 가 찍히는지 | 키트 README 대로 `mosquitto_pub -u bridge …` 를 실행하고 브로커 로그에서 `Denied` 를 grep 했다 | **AI 결과가 틀림**: mosquitto 2 는 "Denied PUBLISH" 를 debug 레벨로 남긴다. 현재 설정(log_type error/warning/notice/subscribe)에서는 아무것도 찍히지 않으므로, 이 방법으로는 거부됐는지 판정할 수 없다 | grep 결과가 비어 있었다 (거부인지 통과인지 구분 불가) | 검증 방법을 바꿨다. grader 계정으로 같은 토픽을 구독해 두고 bridge 로 `ACLTEST` 를 발행했더니 수신 0건 → 거부 확인. 로그 레벨은 올리지 않았다(채점 중 로그가 너무 많아짐) |
| 3 | 2026-12-03 | dup · malformed 고장을 넣어 중복 제거 · 검증 확인 | 두 고장을 **동시에** 10초씩 넣는 테스트를 만들었다 | **AI 테스트 설계가 틀림**: 같은 기기에 malformed 가 겹치면 중복 사본도 깨진 메시지라 '잘못된 메시지' 로 먼저 버려진다. 그래서 duplicate 카운트가 0으로 나와 중복 제거가 동작하는지 판정할 수 없었다 | `/api/v1/stats` 에 `duplicate` 항목이 아예 없었다 | dup 만 따로 8초 넣어 다시 시험 → duplicate 4건(2초 주기 × 8초), readings 의 seq 가 고유 · 오름차순인 것 확인 |
| 4 | 2026-12-03 | SSE Hub 의 이벤트 포맷을 `fmt()` 하나로 합치기 | 파이썬 문자열 치환 스크립트로 sse.py 를 고쳤다 | **AI 결과가 틀림**: heredoc 안의 `\\n` 이스케이프가 실제 파일 내용과 맞지 않아 치환이 **오류 없이 안 됐다** (같은 스크립트의 ingest.py 수정은 성공해서 성공한 것처럼 보였다) | 수정 후 `grep -n "line = " sse.py` 로 확인했더니 옛 코드가 그대로 남아 있었다 | Edit 도구로 해당 줄을 정확히 바꾸고 다시 grep 으로 확인 |
| 5 | 2026-12-03 | 대시보드 환기 버튼 (Idempotency-Key) | 주석에는 "버튼을 두 번 눌러도 같은 키" 라고 썼지만, 코드는 누를 때마다 `Date.now()` 로 **새 키**를 만들었다 | **AI 결과가 틀림**: 주석과 동작이 달랐다 (면담에서 설명하면 틀린 설명이 된다) | 작성 직후 코드를 다시 읽다가 발견 | 실제 동작대로 정리했다. 응답 전에는 버튼을 막아 두 번 전송을 막고, 네트워크 오류(TypeError)로 다시 보낼 때는 같은 키를 쓴다. 주석도 이에 맞게 수정 |
| 6 | 2026-12-03 | 단계별 커밋 후 push | `git push` 가 2분 넘게 끝나지 않아 도구 시간 제한(120초, 그다음 `timeout 90`)에 걸렸다 | (AI 오류 아님) 원격 push 가 느렸다 | 명령 시간 초과, `git status -sb` 에 `ahead 1` | push 를 백그라운드로 돌렸다 → 종료 코드 0 으로 끝난 뒤 `ahead` 가 0 인 것 확인 |
| 7 | 2026-12-03 | 공개 채점기 실행 | 개발 스택(`final` 프로젝트)이 호스트 8000 을 쓰고 있었다. 채점기는 다른 프로젝트 이름(`grade_202302920`)으로 같은 포트를 열므로, 먼저 `docker compose down -v` 를 하고 돌렸다 | - | 채점기 코드(Stack.base 의 `-p grade_…`)를 읽고 포트 충돌을 미리 확인 | 첫 실행 결과 70/70 (저장률 100%, 경보 7구간 모두 탐지, 오경보 0) |
