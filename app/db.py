"""SQLite 저장소 (/data 볼륨).

- readings 의 (device_id, seq) 는 UNIQUE 제약 → INSERT OR IGNORE 로 중복이 두 번 저장되지 않는다.
- 쓰기는 DbWriter 태스크가 모아서(배치) 스레드에서 실행한다 → 이벤트 루프를 막지 않는다.
- 읽기는 별도 연결 (WAL 모드라 쓰는 중에도 읽을 수 있다).
"""
import asyncio
import json
import logging
import sqlite3
import threading

log = logging.getLogger("app.db")

SCHEMA = """
CREATE TABLE IF NOT EXISTS readings (
    device_id   TEXT    NOT NULL,
    seq         INTEGER NOT NULL,
    ts          INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    data        TEXT    NOT NULL,
    UNIQUE (device_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_readings_recv ON readings (device_id, received_at);
CREATE TABLE IF NOT EXISTS alerts (
    num         INTEGER PRIMARY KEY,
    alert_id    TEXT    NOT NULL UNIQUE,
    type        TEXT    NOT NULL,
    device_id   TEXT    NOT NULL,
    room        TEXT,
    started_at  INTEGER NOT NULL,
    created_at  INTEGER NOT NULL,
    message     TEXT
);
CREATE INDEX IF NOT EXISTS idx_alerts_created ON alerts (created_at);
"""


class Database:
    def __init__(self, path: str):
        self.path = path
        self._w = self._connect()
        self._w.executescript(SCHEMA)
        self._wlock = threading.Lock()
        self._r = self._connect()
        self._rlock = threading.Lock()

    def _connect(self):
        c = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None, timeout=30)
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("PRAGMA synchronous=NORMAL")
        return c

    # ---------- 쓰기 (DbWriter 의 스레드에서 호출) ----------
    def write_batch(self, readings: list[tuple], alerts: list[tuple]) -> int:
        """한 트랜잭션으로 여러 건을 넣는다. 반환: 실제로 새로 들어간 reading 수."""
        with self._wlock:
            c = self._w
            before = c.total_changes
            c.execute("BEGIN")
            try:
                if readings:
                    # 중복 (device_id, seq) 는 UNIQUE 제약에 걸려 조용히 무시된다 (최종 방어선)
                    c.executemany("INSERT OR IGNORE INTO readings (device_id, seq, ts, received_at, data) "
                                  "VALUES (?, ?, ?, ?, ?)", readings)
                n_read = c.total_changes - before
                if alerts:
                    c.executemany("INSERT OR IGNORE INTO alerts (num, alert_id, type, device_id, room, started_at, "
                                  "created_at, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", alerts)
                c.execute("COMMIT")
            except Exception:
                c.execute("ROLLBACK")
                raise
            return n_read

    # ---------- 시작 시 복원 ----------
    def load_seen(self) -> dict[str, set[int]]:
        out: dict[str, set[int]] = {}
        with self._rlock:
            for did, seq in self._r.execute("SELECT device_id, seq FROM readings"):
                out.setdefault(did, set()).add(seq)
        return out

    def load_alerts(self) -> list[dict]:
        with self._rlock:
            rows = self._r.execute("SELECT num, alert_id, type, device_id, room, started_at, created_at, message "
                                   "FROM alerts ORDER BY num").fetchall()
        return [{"num": r[0], "alert_id": r[1], "type": r[2], "device_id": r[3], "room": r[4],
                 "started_at": r[5], "created_at": r[6], "message": r[7]} for r in rows]

    # ---------- 읽기 ----------
    def query_readings(self, device_id: str, frm: int | None, to: int | None, after_seq: int | None,
                       limit: int) -> tuple[list[dict], bool]:
        """seq 오름차순. limit+1 개를 읽어 다음 페이지가 있는지 판단한다."""
        sql = "SELECT seq, ts, received_at, data FROM readings WHERE device_id = ?"
        args: list = [device_id]
        if after_seq is not None:
            sql += " AND seq > ?"
            args.append(after_seq)
        if frm is not None:
            sql += " AND received_at >= ?"
            args.append(frm)
        if to is not None:
            sql += " AND received_at <= ?"
            args.append(to)
        sql += " ORDER BY seq ASC LIMIT ?"
        args.append(limit + 1)
        with self._rlock:
            rows = self._r.execute(sql, args).fetchall()
        more = len(rows) > limit
        items = [{"device_id": device_id, "seq": r[0], "ts": r[1], "received_at": r[2], "data": json.loads(r[3])}
                 for r in rows[:limit]]
        return items, more

    def has_device(self, device_id: str) -> bool:
        with self._rlock:
            return self._r.execute("SELECT 1 FROM readings WHERE device_id = ? LIMIT 1", (device_id,)).fetchone() \
                is not None

    def count_readings(self) -> int:
        with self._rlock:
            return self._r.execute("SELECT COUNT(*) FROM readings").fetchone()[0]


class DbWriter:
    """쓰기 큐. 수집 태스크는 put 만 하고 바로 다음 메시지로 넘어간다 (burst 에도 손실·지연 없이).

    큐에 쌓인 것을 한 번에 꺼내 한 트랜잭션으로 넣으므로, 몰릴수록 배치가 커져 처리량이 오른다.
    """

    MAX_BATCH = 5000

    def __init__(self, db: Database):
        self.db = db
        self.q: asyncio.Queue = asyncio.Queue()
        self.written = 0

    def put_reading(self, row: tuple):
        self.q.put_nowait(("r", row))

    def put_alert(self, row: tuple):
        self.q.put_nowait(("a", row))

    async def run(self):
        while True:
            batch = [await self.q.get()]
            while len(batch) < self.MAX_BATCH and not self.q.empty():
                batch.append(self.q.get_nowait())
            readings = [row for k, row in batch if k == "r"]
            alerts = [row for k, row in batch if k == "a"]
            for attempt in range(5):
                try:
                    self.written += await asyncio.to_thread(self.db.write_batch, readings, alerts)
                    break
                except sqlite3.Error as e:          # DB 잠김 등 — 잠시 뒤 같은 배치를 다시 시도
                    log.warning("DB 쓰기 실패 (%s), 재시도 %d", e, attempt + 1)
                    await asyncio.sleep(0.5 * (attempt + 1))
            else:
                log.error("DB 쓰기 포기: reading %d건, alert %d건", len(readings), len(alerts))
