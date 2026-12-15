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
    conn.execute("PRAGMA synchronous = NORMAL;")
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
    return conn


def enqueue_local(sqlite_conn: sqlite3.Connection, payload: dict) -> str:
    """Persist one measurement event into local SQLite WAL buffer safely under BEGIN IMMEDIATE."""
    meas_id = str(payload.get("meas_id") or generate_uuidv7())
    measured_at = str(payload.get("measured_at") or datetime.now(timezone.utc).isoformat())
    sqlite_conn.execute("BEGIN IMMEDIATE;")
    try:
        sqlite_conn.execute(
            """
            INSERT OR IGNORE INTO pending_measurements
                (meas_id, plant_id, exec_id, unit_id, test_step_code,
                 spec_version, overall_pass, measurements, measured_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                meas_id,
                int(payload["plant_id"]),
                str(payload["exec_id"]),
                str(payload["unit_id"]),
                str(payload["test_step_code"]),
                str(payload["spec_version"]),
                1 if payload["overall_pass"] else 0,
                json.dumps(payload["measurements"], separators=(",", ":"), ensure_ascii=False),
                measured_at,
            ),
        )
        sqlite_conn.execute("COMMIT;")
    except Exception:
        sqlite_conn.execute("ROLLBACK;")
        raise
    return meas_id


def flush_batch_to_postgres(
    sqlite_conn: sqlite3.Connection,
    batch_size: int = 2000,
    pg_dsn: str | None = None,
    connect_timeout: int | None = None,
) -> int:
    """Drain one plant-homogeneous batch via COPY into a TEMP staging table with idempotent merge.

    Uses SELECT set_config('app.plant_id', %s, true) instead of SET LOCAL ... %s because
    psycopg 3 server-side parameters ($1) are rejected by PostgreSQL SET statements.
    """
    import psycopg  # Lazy import so local SQLite helpers stay stdlib-only

    dsn = pg_dsn if pg_dsn is not None else PG_DSN
    if not dsn:
        raise RuntimeError("EDGE_PG_DSN environment variable is required to flush to PostgreSQL.")
    timeout = connect_timeout if connect_timeout is not None else PG_CONNECT_TIMEOUT

    first = sqlite_conn.execute(
        "SELECT plant_id FROM pending_measurements ORDER BY seq_id ASC LIMIT 1"
    ).fetchone()
    if not first:
        return 0
    batch_plant_id = first[0]

    rows = sqlite_conn.execute(
        """
        SELECT seq_id, meas_id, plant_id, exec_id, unit_id, test_step_code,
               spec_version, overall_pass, measurements, measured_at
        FROM pending_measurements
        WHERE plant_id = ?
        ORDER BY seq_id ASC
        LIMIT ?
        """,
        (batch_plant_id, batch_size),
    ).fetchall()
    if not rows:
        return 0

    seq_ids = [r[0] for r in rows]

    with psycopg.connect(dsn, connect_timeout=timeout) as pg_conn:
        with pg_conn.transaction():
            with pg_conn.cursor() as cur:
                cur.execute("SELECT set_config('app.plant_id', %s, true);", (str(batch_plant_id),))
                cur.execute(
                    """
                    CREATE TEMP TABLE _stg_meas (
                        meas_id        UUID,
                        plant_id       SMALLINT,
                        exec_id        UUID,
                        unit_id        UUID,
                        test_step_code VARCHAR(48),
                        spec_version   VARCHAR(32),
                        overall_pass   BOOLEAN,
                        measurements   JSONB,
                        measured_at    TIMESTAMPTZ
                    ) ON COMMIT DROP;
                    """
                )
                with cur.copy(
                    "COPY _stg_meas (meas_id, plant_id, exec_id, unit_id, test_step_code, "
                    "spec_version, overall_pass, measurements, measured_at) FROM STDIN"
                ) as copy:
                    for r in rows:
                        copy.write_row((r[1], r[2], r[3], r[4], r[5], r[6], bool(r[7]), r[8], r[9]))

                cur.execute(
                    """
                    INSERT INTO trace.test_measurements (
                        meas_id, plant_id, exec_id, unit_id, test_step_code,
                        spec_version, overall_pass, measurements, measured_at
                    )
                    SELECT meas_id, plant_id, exec_id, unit_id, test_step_code,
                           spec_version, overall_pass, measurements, measured_at
                    FROM _stg_meas
                    ON CONFLICT (measured_at, meas_id) DO NOTHING;
                    """
                )

    sqlite_conn.execute("BEGIN IMMEDIATE;")
    try:
        sqlite_conn.executemany(
            "DELETE FROM pending_measurements WHERE seq_id = ?;",
            [(sid,) for sid in seq_ids],
        )
        sqlite_conn.execute("COMMIT;")
    except Exception:
        sqlite_conn.execute("ROLLBACK;")
        raise
    return len(rows)


if __name__ == "__main__":
    sconn = init_sqlite_buffer()
    while True:
        try:
            flushed = flush_batch_to_postgres(sconn, batch_size=2000)
            if flushed == 0:
                time.sleep(0.5)
        except Exception as exc:
            print(f"[WARN] Flush deferred (Edge buffering active): {exc}", flush=True)
            time.sleep(3.0)
