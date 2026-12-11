"""FastAPI 앱: REST(/api/v1) + SSE + 정적 대시보드. uvicorn 단일 프로세스."""
import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import APIRouter, Body, Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import auth
import config
import sse
from alerts import AlertEngine
from commands import CommandService
from db import Database, DbWriter
from devices import Registry
from ingest import Ingestor
from mqtt_bridge import MqttBridge
from sse import Hub

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("app")


class State:
    pass


S = State()


@asynccontextmanager
async def lifespan(app: FastAPI):
    if not config.TOPIC_PREFIX:
        raise RuntimeError("TOPIC_PREFIX 환경 변수가 필요합니다 (예: inu/s84d8)")
    loop = asyncio.get_running_loop()
    Path(config.DB_PATH).parent.mkdir(parents=True, exist_ok=True)
    S.db = Database(config.DB_PATH)
    S.writer = DbWriter(S.db)
    S.registry = Registry()
    S.hub = Hub()
    seen = await asyncio.to_thread(S.db.load_seen)
    S.alerts = AlertEngine(S.writer, S.hub, await asyncio.to_thread(S.db.load_alerts))
    S.ingest = Ingestor(S.registry, S.writer, seen, hub=S.hub, alerts=S.alerts)
    S.bridge = MqttBridge(loop, S.ingest.enqueue)
    S.commands = CommandService(S.bridge)
    S.ingest.commands = S.commands
    tasks = [asyncio.create_task(S.writer.run(), name="db-writer"),
             asyncio.create_task(S.ingest.run(), name="ingest"),
             asyncio.create_task(S.ingest.ticker(), name="ticker")]
    S.bridge.start()
    log.info("시작: prefix=%s, 복원한 reading %d건", config.TOPIC_PREFIX, sum(len(v) for v in seen.values()))
    yield
    S.bridge.stop()
    for t in tasks:
        t.cancel()


app = FastAPI(title="Smart Campus IoT", lifespan=lifespan, docs_url="/api/v1/docs",
              openapi_url="/api/v1/openapi.json")
api = APIRouter(prefix="/api/v1")


class LoginIn(BaseModel):
    username: str
    password: str


@api.get("/health")
async def health():
    return {"status": "ok"}


@api.post("/auth/login")
async def login(body: LoginIn):
    role = auth.authenticate(body.username, body.password)
    if role is None:
        raise HTTPException(401, "아이디 또는 비밀번호가 틀렸습니다")
    return {"access_token": auth.issue(body.username, role), "token_type": "bearer", "role": role}


@api.get("/devices")
async def devices(user: dict = Depends(auth.current_user)):
    now = config.now_ms()
    return [d.public(now) for d in S.registry.all()]


@api.get("/readings")
async def readings(device_id: str = Query(..., min_length=1),
                   frm: int | None = Query(None, alias="from"),
                   to: int | None = Query(None),
                   limit: int = Query(config.READINGS_LIMIT_DEFAULT, ge=1, le=config.READINGS_LIMIT_MAX),
                   cursor: str | None = Query(None),
                   user: dict = Depends(auth.current_user)):
    after = None
    if cursor:
        # 커서 = 이 페이지 마지막 seq. 다음 페이지는 seq > 커서 (seq 오름차순이라 겹치거나 빠지지 않는다)
        if not cursor.isdigit():
            raise HTTPException(422, "잘못된 cursor")
        after = int(cursor)
    if S.registry.get(device_id) is None and not await asyncio.to_thread(S.db.has_device, device_id):
        raise HTTPException(404, "없는 기기")
    items, more = await asyncio.to_thread(S.db.query_readings, device_id, frm, to, after, limit)
    return {"items": items, "next": str(items[-1]["seq"]) if more and items else None}


@api.get("/alerts")
async def alerts(frm: int | None = Query(None, alias="from"), to: int | None = Query(None),
                 user: dict = Depends(auth.current_user)):
    return {"items": S.alerts.query(frm, to)}


@api.get("/latest")
async def latest(user: dict = Depends(auth.current_user)):
    """(계약 밖 추가 API) 대시보드 첫 화면용: 기기별 마지막 정상 data."""
    now = config.now_ms()
    return [{**d.public(now), "data": d.latest} for d in S.registry.all()]


@api.post("/devices/{device_id}/commands")
async def command(device_id: str, body: dict = Body(...),
                  idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
                  user: dict = Depends(auth.require_manager)):
    dev = S.registry.get(device_id)
    if dev is None:
        raise HTTPException(404, "없는 기기")
    if dev.type != "vent":
        raise HTTPException(422, "명령은 vent 기기만 받을 수 있습니다")
    action = body.get("action")
    if action not in ("on", "off"):
        raise HTTPException(422, "action 은 on 또는 off")
    return await S.commands.execute(dev, action, idempotency_key)


@api.get("/events")
async def events(request: Request, token: str | None = Query(None)):
    """SSE — 브라우저 EventSource 는 헤더를 못 붙이므로 ?token= 쿼리로만 인증한다."""
    auth.verify(token)
    q = S.hub.subscribe()
    now = config.now_ms()
    initial = [sse.fmt("status", {"device_id": d.device_id, "status": d.status, "at": now}) for d in S.registry.all()]
    return StreamingResponse(S.hub.stream(q, request, initial), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@api.get("/stats")
async def stats(user: dict = Depends(auth.current_user)):
    """(계약 밖 추가 API) 수집 카운터 — 버린 메시지 수 · 중복 수 · 쓰기 대기열."""
    return {"ingest": dict(S.ingest.stats), "write_queue": S.writer.q.qsize(), "written": S.writer.written,
            "mqtt_connected": S.bridge.connected}


@api.get("/info")
async def info(user: dict = Depends(auth.current_user)):
    """(계약 밖 추가 API) 대시보드 상단 바 · 임계선 표시용: 학번 · prefix · 경보 임계값 (config 한곳의 값을 그대로)."""
    return {"student_id": config.STUDENT_ID, "topic_prefix": config.TOPIC_PREFIX,
            "thresholds": {"temperature": config.TEMP_HIGH, "co2": config.CO2_HIGH, "power": config.POWER_HIGH,
                           "fall_g": config.FALL_G, "door_open_s": config.DOOR_OPEN_LONG_S},
            "stale_after_s": {"default": config.STALE_DEFAULT_S, **config.STALE_AFTER_S}}


app.include_router(api)
# API 라우트를 먼저 등록하고, 정적 파일은 맨 마지막에 "/" 로 mount 한다 (API 경로를 가리지 않도록)
app.mount("/", StaticFiles(directory=Path(__file__).parent / "static", html=True), name="static")
