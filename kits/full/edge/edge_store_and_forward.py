#!/usr/bin/env python3
"""Manufacturing Edge Store-and-Forward Worker (SQLite WAL -> PostgreSQL 17 COPY).

Requires: Python 3.11+, psycopg[binary] >= 3.2 (optional when testing SQLite helpers only).

Environment variables (never hardcode production credentials in source):
  EDGE_SQLITE_PATH        Local SQLite WAL buffer path (default: ./edge_buffer/trace_buffer.db)
  EDGE_PG_DSN             PostgreSQL/PgBouncer DSN with sslmode=verify-full
  EDGE_PG_CONNECT_TIMEOUT Connection timeout in seconds (default: 5)
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
import uuid
from datetime import datetime, timezone
from typing import NamedTuple

SQLITE_PATH = os.environ.get("EDGE_SQLITE_PATH", "./edge_buffer/trace_buffer.db")
PG_DSN = os.environ.get("EDGE_PG_DSN", "")
PG_CONNECT_TIMEOUT = int(os.environ.get("EDGE_PG_CONNECT_TIMEOUT", "5"))


def generate_uuidv7() -> str:
    """Generate an RFC 9562 UUIDv7 string (48-bit Unix ms + version 7 + variant 10xx)."""
    ts_ms = time.time_ns() // 1_000_000
    rand_bytes = os.urandom(10)
    val = (ts_ms & 0xFFFFFFFFFFFF) << 80
    val |= (0x7 << 76) | ((int.from_bytes(rand_bytes[:2], "big") & 0x0FFF) << 64)
    val |= (0x2 << 62) | (int.from_bytes(rand_bytes[2:], "big") & 0x3FFFFFFFFFFFFFFF)
    return str(uuid.UUID(int=val))


def init_sqlite_buffer(db_path: str | None = None) -> sqlite3.Connection:
    """Open a thread-local SQLite WAL connection (create parent directories automatically)."""
    target = db_path or SQLITE_PATH
    parent = os.path.dirname(os.path.abspath(target))
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(target, timeout=5.0, isolation_level=None)
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA busy_timeout = 5000;")
    conn.execute("PRAGMA synchronous = FULL;")
    conn.execute("PRAGMA temp_store = MEMORY;")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS pending_measurements (
            seq_id          INTEGER PRIMARY KEY AUTOINCREMENT,
            meas_id         TEXT NOT NULL UNIQUE,
            plant_id        INTEGER NOT NULL,
            exec_id         TEXT NOT NULL,
            unit_id         TEXT NOT NULL,
            test_step_code  TEXT NOT NULL,
            spec_version    TEXT NOT NULL,
            overall_pass    INTEGER NOT NULL,
            measurements    TEXT NOT NULL,
            measured_at     TEXT NOT NULL
        );
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS measurement_conflicts (
            conflict_id INTEGER PRIMARY KEY AUTOINCREMENT,
            detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            plant_id    INTEGER NOT NULL,
            meas_id     TEXT NOT NULL,
            reason      TEXT NOT NULL,
            attempted   TEXT NOT NULL,
            original    TEXT
        )
        """
    )
    return conn


class MeasurementConflict(ValueError):
    """The incoming request is durably quarantined. Do not retry as a new ID."""


class FlushResult(NamedTuple):
    inserted: int
    replayed: int
    quarantined: int

    @property
    def acknowledged(self) -> int:
        return self.inserted + self.replayed


def _instant(value: str) -> str:
    t = datetime.fromisoformat(value)
    if t.utcoffset() is None:
        raise ValueError("measured_at requires an explicit UTC offset")
    return t.astimezone(timezone.utc).isoformat()


def _canonical(value: object) -> str:
    return json.dumps(value, separators=(",", ":"), sort_keys=True, allow_nan=False, ensure_ascii=False)


def _evidence(row: tuple) -> str:
    keys = ("meas_id", "plant_id", "exec_id", "unit_id", "test_step_code",
            "spec_version", "overall_pass", "measurements", "measured_at")
    fields = dict(zip(keys, row, strict=True))
    fields["measurements"] = json.loads(fields["measurements"])
    return _canonical(fields)


def _quarantine(conn: sqlite3.Connection, row: tuple, reason: str, original: tuple | None = None) -> None:
    conn.execute(
        """INSERT INTO measurement_conflicts (plant_id, meas_id, reason, attempted, original)
           VALUES (?, ?, ?, ?, ?)""",
        (row[1], row[0], reason, _evidence(row), _evidence(original) if original else None),
    )


def enqueue_local(sqlite_conn: sqlite3.Connection, payload: dict) -> str:
    """Queue the original or acknowledge an identical pending retry.

    A missing timestamp is assigned only once while pending. Persist both meas_id
    and measured_at at the producer to support retries after acknowledgement.
    """
    meas_id = str(uuid.UUID(str(payload["meas_id"]))) if "meas_id" in payload else generate_uuidv7()
    if not isinstance(payload["overall_pass"], bool):
        raise ValueError("overall_pass must be a boolean")
    sqlite_conn.execute("BEGIN IMMEDIATE;")
    conflict = False
    try:
        prior = sqlite_conn.execute(
            """SELECT meas_id, plant_id, exec_id, unit_id, test_step_code,
                      spec_version, overall_pass, measurements, measured_at
               FROM pending_measurements WHERE meas_id = ?""", (meas_id,)
        ).fetchone()
        timestamp = payload.get("measured_at", prior[-1] if prior else datetime.now(timezone.utc).isoformat())
        row = (
            meas_id, int(payload["plant_id"]), str(uuid.UUID(str(payload["exec_id"]))),
            str(uuid.UUID(str(payload["unit_id"]))), str(payload["test_step_code"]),
            str(payload["spec_version"]), int(payload["overall_pass"]),
            _canonical(payload["measurements"]), _instant(str(timestamp)),
        )
        if not prior:
            sqlite_conn.execute(
                """INSERT INTO pending_measurements
                       (meas_id, plant_id, exec_id, unit_id, test_step_code, spec_version,
                        overall_pass, measurements, measured_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""", row,
            )
        elif row != (*prior[:7], _canonical(json.loads(prior[7])), _instant(prior[8])):
            _quarantine(sqlite_conn, row, "LOCAL_ID_CONFLICT", prior)
            conflict = True
        sqlite_conn.execute("COMMIT;")
    except Exception:
        sqlite_conn.execute("ROLLBACK;")
        raise
    if conflict:
        raise MeasurementConflict("Pending measurement differs. See measurement_conflicts.")
    return meas_id


def _merge(cur, rows, plant):
    cur.execute("SELECT set_config('app.plant_id', %s, true);", (str(plant),))
    cur.execute(
        """
        CREATE TEMP TABLE _stg_meas (
            meas_id UUID PRIMARY KEY, plant_id SMALLINT, exec_id UUID, unit_id UUID,
            test_step_code VARCHAR(48), spec_version VARCHAR(32), overall_pass BOOLEAN,
            measurements JSONB, measured_at TIMESTAMPTZ
        ) ON COMMIT DROP;
        """
    )
    with cur.copy(
        "COPY _stg_meas (meas_id, plant_id, exec_id, unit_id, test_step_code, "
        "spec_version, overall_pass, measurements, measured_at) FROM STDIN"
    ) as copy:
        for r in rows:
            copy.write_row((*r[1:7], bool(r[7]), r[8], _instant(r[9])))

    # The server also enforces uniqueness across partitions on direct INSERT.
    cur.execute(
        """
        INSERT INTO trace.test_measurements (
            meas_id, plant_id, exec_id, unit_id, test_step_code,
            spec_version, overall_pass, measurements, measured_at
        )
        SELECT s.meas_id, s.plant_id, s.exec_id, s.unit_id, s.test_step_code,
               s.spec_version, s.overall_pass, s.measurements, s.measured_at
        FROM _stg_meas s
        WHERE NOT EXISTS (
            SELECT 1 FROM trace.ingest_receipts r
            WHERE r.plant_id = s.plant_id AND r.stream = 'measurement' AND r.event_key = s.meas_id::text
        )
        ORDER BY s.meas_id
        ON CONFLICT (measured_at, meas_id) DO NOTHING
        RETURNING meas_id
        """
    )
    inserted = {str(row[0]) for row in cur.fetchall()}
    # A new READ COMMITTED statement also sees a concurrent winner of ON CONFLICT.
    # Check all typed values, including JSONB, without returning other plants' data.
    cur.execute(
        """
        SELECT s.meas_id, CASE
            WHEN r.fact_id IS NULL THEN 'UNVERIFIED_ID'
            WHEN r.event_at IS DISTINCT FROM s.measured_at THEN 'TIME_CONFLICT'
            WHEN m.meas_id IS NULL THEN 'ORIGINAL_UNAVAILABLE'
            WHEN (s.exec_id, s.unit_id, s.test_step_code, s.spec_version, s.overall_pass, s.measurements)
                 IS DISTINCT FROM
                 (m.exec_id, m.unit_id, m.test_step_code, m.spec_version, m.overall_pass, m.measurements)
            THEN 'PAYLOAD_CONFLICT'
            ELSE 'MATCH' END
        FROM _stg_meas s
        LEFT JOIN trace.ingest_receipts r ON r.plant_id = s.plant_id
          AND r.stream = 'measurement' AND r.event_key = s.meas_id::text
        LEFT JOIN trace.test_measurements m ON m.plant_id = s.plant_id
          AND m.measured_at = s.measured_at AND m.meas_id = s.meas_id
        """
    )
    statuses = {str(mid): result for mid, result in cur.fetchall()}
    if set(statuses) != {str(uuid.UUID(row[1])) for row in rows}:
        raise RuntimeError("Incomplete acknowledgement from measurement store")
    if any(statuses[ident] != "MATCH" for ident in inserted):
        raise RuntimeError("New measurement could not be verified")
    return inserted, statuses


def flush_batch_report(
    sqlite_conn: sqlite3.Connection,
    batch_size: int = 2000,
    pg_dsn: str | None = None,
    connect_timeout: int | None = None,
) -> FlushResult:
    """Return separate counts only after committing both stores in order."""
    import psycopg  # Lazy import so local SQLite helpers stay stdlib-only

    dsn = pg_dsn if pg_dsn is not None else PG_DSN
    if not dsn:
        raise RuntimeError("EDGE_PG_DSN environment variable is required to flush to PostgreSQL.")
    if batch_size <= 0:
        raise ValueError("batch_size must be positive")
    timeout = connect_timeout if connect_timeout is not None else PG_CONNECT_TIMEOUT
    rows = sqlite_conn.execute(
        """
        SELECT seq_id, meas_id, plant_id, exec_id, unit_id, test_step_code,
               spec_version, overall_pass, measurements, measured_at
        FROM pending_measurements
        WHERE plant_id = (SELECT plant_id FROM pending_measurements ORDER BY seq_id LIMIT 1)
        ORDER BY seq_id LIMIT ?
        """,
        (batch_size,),
    ).fetchall()
    if not rows:
        return FlushResult(0, 0, 0)

    with psycopg.connect(dsn, connect_timeout=timeout) as pg_conn:
        for attempt in range(2):
            try:
                with pg_conn.transaction(), pg_conn.cursor() as cur:
                    inserted, statuses = _merge(cur, rows, rows[0][2])
                break
            except Exception as exc:
                # Different timestamps raced across partitions. The receipt PK
                # picked the winner. Retry once with a new transaction snapshot.
                if (attempt or getattr(exc, "sqlstate", None) != "23505"
                        or getattr(getattr(exc, "diag", None), "constraint_name", None) != "ingest_receipts_pkey"):
                    raise

    # A crash here leaves the original pending. The next run verifies the replay.
    inserted_count = replayed = quarantined = 0
    sqlite_conn.execute("BEGIN IMMEDIATE;")
    try:
        for row in rows:
            deleted = sqlite_conn.execute(
                "DELETE FROM pending_measurements WHERE seq_id = ? AND meas_id = ?", row[:2]
            )
            if not deleted.rowcount:  # Another worker has already acknowledged it.
                continue
            ident = str(uuid.UUID(row[1]))
            if statuses[ident] != "MATCH":
                _quarantine(sqlite_conn, row[1:], statuses[ident])
                quarantined += 1
            elif ident in inserted:
                inserted_count += 1
            else:
                replayed += 1
        sqlite_conn.execute("COMMIT;")
    except Exception:
        sqlite_conn.execute("ROLLBACK;")
        raise
    return FlushResult(inserted_count, replayed, quarantined)


def flush_batch_to_postgres(
    sqlite_conn: sqlite3.Connection,
    batch_size: int = 2000,
    pg_dsn: str | None = None,
    connect_timeout: int | None = None,
) -> int:
    """Compatibility wrapper. Return acknowledged rows, never count conflicts as success."""
    report = flush_batch_report(sqlite_conn, batch_size, pg_dsn, connect_timeout)
    if report.quarantined:
        raise MeasurementConflict(f"{report.quarantined} measurement(s) quarantined. Inspect measurement_conflicts.")
    return report.acknowledged


if __name__ == "__main__":
    sconn = init_sqlite_buffer()
    while True:
        try:
            result = flush_batch_report(sconn)
            if result.quarantined:
                print(f"[WARN] {result.quarantined} conflict(s) saved in measurement_conflicts", flush=True)
            if not result.acknowledged:
                time.sleep(0.5)
        except Exception as exc:
            # Driver exceptions may contain full rows, credentials or connection details.
            print(f"[WARN] Flush deferred ({type(exc).__name__}). Edge buffering active.", flush=True)
            time.sleep(3.0)
