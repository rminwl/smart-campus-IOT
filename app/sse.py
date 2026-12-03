"""SSE 배포: 구독자(브라우저 탭 · 채점기)마다 asyncio.Queue 하나.

publish 는 이벤트 루프 스레드에서 호출되고 put_nowait 만 하므로 막히지 않는다.
느린 구독자의 큐가 넘치면 그 구독자의 이벤트만 버린다 (다른 구독자 · 수집에는 영향 없음).
"""
import asyncio
import json
import logging

log = logging.getLogger("app.sse")

KEEPALIVE_S = 15.0
QUEUE_MAX = 2000


class Hub:
    def __init__(self):
        self.subs: set[asyncio.Queue] = set()

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=QUEUE_MAX)
        self.subs.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue):
        self.subs.discard(q)

    def publish(self, event: str, data: dict):
        if not self.subs:
            return
        line = fmt(event, data)
        for q in list(self.subs):
            try:
                q.put_nowait(line)
            except asyncio.QueueFull:
                pass

    async def stream(self, q: asyncio.Queue, request, initial: list[str]):
        """async 제너레이터 — time.sleep 없이 큐를 기다리고, 15초마다 keep-alive 주석을 보낸다."""
        try:
            yield "retry: 3000\n\n"
            for line in initial:
                yield line
            while True:
                try:
                    yield await asyncio.wait_for(q.get(), timeout=KEEPALIVE_S)
                except asyncio.TimeoutError:
                    if await request.is_disconnected():
                        break
                    yield ": keep-alive\n\n"
        finally:
            self.unsubscribe(q)


def fmt(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n"
