import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest
import uuid
from pathlib import Path
from unittest import mock

WORKER_PATH = Path(__file__).resolve().parent.parent / "kits" / "full" / "edge" / "edge_store_and_forward.py"
spec = importlib.util.spec_from_file_location("edge_store_and_forward", WORKER_PATH)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class FakeCopy:
    def __init__(self, sink):
        self.sink = sink

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def write_row(self, row):
        self.sink.append(row)


class FakeCursor:
    def __init__(self, log, copied_rows, fail_on_insert=False):
        self.log = log
        self.copied_rows = copied_rows
        self.fail_on_insert = fail_on_insert

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def execute(self, sql, params=None):
        self.log.append((sql.strip(), params))
        if self.fail_on_insert and "INSERT INTO trace.test_measurements" in sql:
            raise RuntimeError("Simulated PG outage")

    def fetchall(self):
        if "RETURNING meas_id" in self.log[-1][0]:
            return [(r[0],) for r in self.copied_rows[self.first_row:]]
        return [(r[0], "MATCH") for r in self.copied_rows[self.first_row:]]

    def copy(self, sql):
        self.first_row = len(self.copied_rows)
        self.log.append((sql.strip(), None))
        return FakeCopy(self.copied_rows)


class FakeTx:
    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class FakeConn:
    def __init__(self, log, copied_rows, fail_on_insert=False):
        self.log = log
        self.copied_rows = copied_rows
        self.fail_on_insert = fail_on_insert

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def transaction(self):
        return FakeTx()

    def cursor(self):
        return FakeCursor(self.log, self.copied_rows, self.fail_on_insert)


class EdgeStoreAndForwardTests(unittest.TestCase):
    def test_generate_uuidv7_is_rfc9562_compliant(self):
        u1 = uuid.UUID(worker.generate_uuidv7())
        u2 = uuid.UUID(worker.generate_uuidv7())
        self.assertEqual(u1.version, 7)
        self.assertEqual(u1.variant, uuid.RFC_4122)
        self.assertEqual(u2.version, 7)
        self.assertNotEqual(u1, u2)

    def test_sqlite_buffer_creates_parent_wal_and_idempotent_enqueue(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "nested", "dir", "buffer.db")
            conn = worker.init_sqlite_buffer(db_path)
            try:
                mode = conn.execute("PRAGMA journal_mode;").fetchone()[0]
                self.assertEqual(mode.lower(), "wal")
                timeout = conn.execute("PRAGMA busy_timeout;").fetchone()[0]
                self.assertGreaterEqual(timeout, 5000)

                fixed_id = worker.generate_uuidv7()
                payload = {
                    "meas_id": fixed_id,
                    "plant_id": 10,
                    "exec_id": worker.generate_uuidv7(),
                    "unit_id": worker.generate_uuidv7(),
                    "test_step_code": "TORQUE_01",
                    "spec_version": "SPEC-v1",
                    "overall_pass": True,
                    "measurements": {"torque_nm": 12.4, "note": "정상 체결"},
                }
                self.assertEqual(worker.enqueue_local(conn, payload), fixed_id)
                self.assertEqual(worker.enqueue_local(conn, payload), fixed_id)

                rows = conn.execute("SELECT meas_id, measurements FROM pending_measurements").fetchall()
                self.assertEqual(len(rows), 1)
                self.assertEqual(json.loads(rows[0][1])["note"], "정상 체결")
            finally:
                conn.close()

    def test_pending_conflict_keeps_both_values_and_explicit_time(self):
        conn = worker.init_sqlite_buffer(":memory:")
        self.addCleanup(conn.close)
        payload = dict(meas_id=str(uuid.uuid4()), plant_id=10, exec_id=str(uuid.uuid4()),
                       unit_id=str(uuid.uuid4()), test_step_code="T", spec_version="1", overall_pass=True,
                       measurements={"a": 12, "b": True}, measured_at="2026-10-01T00:00:00+09:00")
        worker.enqueue_local(conn, payload)
        retry = dict(payload, measurements={"b": True, "a": 12}, measured_at="2026-09-30T15:00:00Z")
        self.assertEqual(worker.enqueue_local(conn, retry), payload["meas_id"])
        for change in ({"measurements": {"a": 22}}, {"overall_pass": False},
                       {"measured_at": "2026-10-01T00:00:01+09:00"}):
            with self.assertRaises(worker.MeasurementConflict):
                worker.enqueue_local(conn, dict(payload, **change))
        self.assertEqual(conn.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 1)
        conflicts = conn.execute("SELECT original, attempted FROM measurement_conflicts ORDER BY conflict_id").fetchall()
        self.assertEqual(len(conflicts), 3)
        self.assertEqual(json.loads(conflicts[0][0])["measurements"]["a"], 12)
        self.assertEqual(json.loads(conflicts[0][1])["measurements"]["a"], 22)
        for change in ({"measurements": {"a": float("nan")}}, {"overall_pass": "False"},
                       {"measured_at": "2026-01-01T00:00:00"}):
            with self.assertRaises(ValueError):
                worker.enqueue_local(conn, dict(payload, **change))
        self.assertFalse(conn.in_transaction)

    def test_acknowledgement_failure_leaves_pending_and_conflicts_survive_reopen(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "queue.db")
            conn = worker.init_sqlite_buffer(path)
            self.addCleanup(conn.close)
            payload = dict(plant_id=10, exec_id=str(uuid.uuid4()), unit_id=str(uuid.uuid4()),
                           test_step_code="T", spec_version="1", overall_pass=True, measurements={"a": 22})
            ident = worker.enqueue_local(conn, payload)
            fake_pg = types.SimpleNamespace(connect=lambda *args, **kw: FakeConn([], []))
            with mock.patch.dict(sys.modules, {"psycopg": fake_pg}):
                with mock.patch.object(FakeCursor, "fetchall", return_value=[]):
                    with self.assertRaisesRegex(RuntimeError, "Incomplete"):
                        worker.flush_batch_report(conn, pg_dsn="fixture")
                self.assertEqual(conn.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 1)
                with mock.patch.object(worker, "_merge", return_value=(set(), {ident: "PAYLOAD_CONFLICT"})):
                    with mock.patch.object(worker, "_quarantine", side_effect=OSError):
                        with self.assertRaises(OSError):
                            worker.flush_batch_report(conn, pg_dsn="fixture")
                    self.assertEqual(conn.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 1)
                    with self.assertRaises(worker.MeasurementConflict):
                        worker.flush_batch_to_postgres(conn, pg_dsn="fixture")
            conn.close()
            reopened = worker.init_sqlite_buffer(path)
            try:
                self.assertEqual(reopened.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 0)
                self.assertEqual(reopened.execute("SELECT meas_id, reason FROM measurement_conflicts").fetchone(),
                                 (ident, "PAYLOAD_CONFLICT"))
            finally:
                reopened.close()

    def test_flush_uses_set_config_plant_homogeneous_batches_and_preserves_on_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "edge.db")
            conn = worker.init_sqlite_buffer(db_path)
            try:
                for plant in (10, 20, 10):
                    worker.enqueue_local(
                        conn,
                        {
                            "plant_id": plant,
                            "exec_id": worker.generate_uuidv7(),
                            "unit_id": worker.generate_uuidv7(),
                            "test_step_code": "EOL_HI_POT",
                            "spec_version": "SPEC-1",
                            "overall_pass": True,
                            "measurements": {"v": 500},
                        },
                    )

                # Failure path must keep all 3 rows buffered in SQLite
                fail_log, fail_copy = [], []
                fake_pg_fail = types.SimpleNamespace(
                    connect=lambda dsn, connect_timeout=None: FakeConn(fail_log, fail_copy, fail_on_insert=True)
                )
                with mock.patch.dict(sys.modules, {"psycopg": fake_pg_fail}):
                    with self.assertRaises(RuntimeError):
                        worker.flush_batch_to_postgres(conn, pg_dsn="host=127.0.0.1 dbname=mes", connect_timeout=7)
                self.assertEqual(conn.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 3)

                # Success path: batch 1 flushes only plant 10 (2 rows), batch 2 flushes plant 20 (1 row)
                ok_log, ok_copy, connect_args = [], [], []

                def fake_connect(dsn, connect_timeout=None):
                    connect_args.append((dsn, connect_timeout))
                    return FakeConn(ok_log, ok_copy, fail_on_insert=False)

                fake_pg_ok = types.SimpleNamespace(connect=fake_connect)
                with mock.patch.dict(sys.modules, {"psycopg": fake_pg_ok}):
                    n1 = worker.flush_batch_to_postgres(conn, pg_dsn="host=127.0.0.1 dbname=mes", connect_timeout=7)
                    n2 = worker.flush_batch_to_postgres(conn, pg_dsn="host=127.0.0.1 dbname=mes", connect_timeout=7)
                    n3 = worker.flush_batch_to_postgres(conn, pg_dsn="host=127.0.0.1 dbname=mes", connect_timeout=7)

                self.assertEqual((n1, n2, n3), (2, 1, 0))
                self.assertEqual(connect_args[0][1], 7)
                self.assertEqual(conn.execute("SELECT count(*) FROM pending_measurements").fetchone()[0], 0)

                set_configs = [entry for entry in ok_log if "set_config('app.plant_id'" in entry[0]]
                self.assertEqual([p for _, p in set_configs], [("10",), ("20",)])
                self.assertTrue(any("ON CONFLICT (measured_at, meas_id) DO NOTHING" in sql for sql, _ in ok_log))
                self.assertEqual(len(ok_copy), 3)
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main()
