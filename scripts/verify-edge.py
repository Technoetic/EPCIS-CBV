#!/usr/bin/env python3
"""Optional live checks. The parent verifier creates and drops the loopback database."""

from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

import psycopg
from psycopg.conninfo import make_conninfo

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "kits" / "full" / "edge"))
import edge_store_and_forward as edge  # noqa: E402


def check(condition, description):
    if not condition:
        raise AssertionError(description)


def fixture_dsn(spec):
    host = spec["host"]
    if host == "localhost":
        host = "127.0.0.1"
    if host not in ("127.0.0.1", "::1") or not re.fullmatch(r"pgtrace_full_[0-9a-f]{8}", spec["database"]):
        raise ValueError("Only the live verifier's disposable database is allowed")
    return make_conninfo(host=host, hostaddr=host, port=int(spec["port"]), dbname=spec["database"],
                         user=spec["user"], connect_timeout=5, options="-c statement_timeout=10000")


def scan():
    return dict(meas_id=str(uuid.uuid4()), plant_id=10, exec_id=str(uuid.uuid4()), unit_id=str(uuid.uuid4()),
                test_step_code="BENCH", spec_version="1", overall_pass=True,
                measurements={"v": 12, "a": [1, 2]}, measured_at="2026-12-31T23:59:59Z")


def flush(dsn, payloads, barrier=None):
    with closing(edge.init_sqlite_buffer(":memory:")) as queue:
        for item in payloads:
            edge.enqueue_local(queue, item)
        if barrier:
            barrier.wait(timeout=10)
        report = edge.flush_batch_report(queue, pg_dsn=dsn)
        check(queue.execute("SELECT count(*) FROM pending_measurements").fetchone()[0] == 0, "ack pending")
        reasons = queue.execute("SELECT reason,attempted FROM measurement_conflicts").fetchall()
        check(len(reasons) == report.quarantined, "missing quarantine")
        for _, attempt in reasons:
            check(json.loads(attempt)["meas_id"] in {x["meas_id"] for x in payloads}, "wrong quarantine ID")
        return report, [r[0] for r in reasons]


def verify_edge(db, dsn):
    base = scan()
    changed = dict(base, measurements={"v": 22})
    shifted = dict(changed, measured_at="2027-01-01T00:00:01Z")
    retry = dict(base, measured_at="2027-01-01T08:59:59+09:00", measurements={"a": [1, 2], "v": 12})
    check(flush(dsn, [base]) == ((1, 0, 0), []), "insert")
    check(flush(dsn, [retry]) == ((0, 1, 0), []), "replay")
    other = scan()
    check(flush(dsn, [changed, other]) == ((1, 0, 1), ["PAYLOAD_CONFLICT"]), "mixed batch")
    check(flush(dsn, [shifted, other]) == ((0, 1, 1), ["TIME_CONFLICT"]), "cross-month conflict")
    check(db.execute("SELECT measurements->>'v' FROM trace.test_measurements WHERE meas_id=%s",
                     (base["meas_id"],)).fetchall() == [("12",)], "original protected")
    # Simulate a detached fact. Its permanent receipt must still prevent reinsertion.
    db.execute("DELETE FROM trace.test_measurements WHERE meas_id=%s", (other["meas_id"],))
    check(flush(dsn, [other]) == ((0, 0, 1), ["ORIGINAL_UNAVAILABLE"]), "cold original")
    # App roles cannot alter accepted facts or manufacture a receipt on their own.
    for sql in ("UPDATE trace.test_measurements SET overall_pass=false",
                "INSERT INTO trace.ingest_receipts SELECT * FROM trace.ingest_receipts"):
        try:
            with db.transaction(force_rollback=True):
                db.execute("SET LOCAL ROLE mes_app_rw")
                db.execute("SET LOCAL app.plant_id='10'")
                db.execute(sql)
        except psycopg.errors.InsufficientPrivilege:
            continue
        raise AssertionError("unsafe fact/receipt privilege")


def verify_races(db, dsn, edge_dsn):
    for mode in ("same", "time", "body"):
        winner = scan()
        other = dict(winner)
        if mode == "time":
            other["measured_at"] = "2027-01-01T00:00:01Z"
        elif mode == "body":
            other["measurements"] = {"v": 22}
        barrier = threading.Barrier(2)
        with ThreadPoolExecutor(max_workers=2) as pool:
            tasks = [pool.submit(flush, edge_dsn, [event], barrier) for event in (winner, other)]
            totals = tuple(map(sum, zip(*(task.result(timeout=25)[0] for task in tasks))))
        check(totals == ((1, 1, 0) if mode == "same" else (1, 0, 1)), "concurrent " + mode)
        check(db.execute("SELECT count(*) FROM trace.test_measurements WHERE meas_id=%s",
                         (winner["meas_id"],)).fetchone() == (1,), "one measurement across months")

    db.execute("""INSERT INTO mes.serialized_units(plant_id,item_id,serial_no,work_date,shift_code)
                  SELECT 10,item_id,'RACE-UNIT','2026-12-20','DAY'
                  FROM master.items WHERE item_code='FG-MOD-01'""")
    barrier = threading.Barrier(2)

    def submit(result):
        with psycopg.connect(dsn) as conn:
            conn.execute("SET LOCAL ROLE mes_app_rw")
            conn.execute("SET LOCAL app.plant_id='10'")
            barrier.wait(timeout=10)
            return conn.execute("""
                SELECT result_status, result_exec_id FROM trace.record_operation_with_interlock(
                   10::smallint, 'RACE-UNIT','RACE',10::smallint,0::smallint,
                   (SELECT equip_id FROM master.equipment_hierarchy WHERE equip_code='ST-AOI-01'),
                   'fixture',%s::varchar,NULL,'2026-12-20 12:00Z','2026-12-20 12:01Z','race-001')""",
                                (result,)).fetchone()

    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = list(pool.map(submit, ["PASS", "FAIL"]))
    check({row[0] for row in outcomes} == {"OK", "IDEMPOTENCY_CONFLICT"}, "operation race")
    check(len({row[1] for row in outcomes}) == 1, "operation result identity")


def verify_histories(db):
    """Generate assembly histories and compare SQL to a small independent state model."""
    from hypothesis import given, settings, strategies as st

    epoch = datetime(2026, 12, 16, tzinfo=timezone.utc)
    root = "11111111-1111-4111-8111-111111111111"
    fg = "019b21c0-0001-7000-8000-000000000121"
    pcb = "019b21c0-0009-7000-8000-000000000001"
    raw = "019b21c0-0002-7000-8000-000000000001"
    replacement = "019b21c0-0002-7000-8000-000000000002"

    @settings(max_examples=64, derandomize=True, deadline=None, database=None)
    @given(st.lists(st.sampled_from(("detach", "remount", "clean", "restore")),
                    min_size=1, max_size=10), st.integers(min_value=0, max_value=10))
    def check_history(steps, ship_tick):
        with db.transaction(force_rollback=True):
            db.execute("""INSERT INTO mes.material_lots(lot_id,plant_id,item_id,lot_no,supplier_lot_no,
                          received_qty,remaining_qty)
                          SELECT %s,10,item_id,'SPLIT-P','SPLIT-P',10,1
                          FROM master.items WHERE item_code='RAW-SOLDER-01'""", (root,))
            db.execute("UPDATE mes.material_lots SET parent_lot_id=%s WHERE lot_id=%s", (root, raw))
            mounted = suspect = True
            snapshot = True
            for tick, action in enumerate(steps, start=1):
                at = epoch + timedelta(seconds=tick)
                if action == "detach" and mounted:
                    db.execute("""UPDATE trace.unit_genealogy SET link_status='UNMOUNTED_REWORK',unmounted_at=%s
                              WHERE parent_unit_id=%s AND child_unit_id=%s AND link_status='MOUNTED'""", (at, fg, pcb))
                    mounted = False
                elif action == "remount" and not mounted:
                    db.execute("""INSERT INTO trace.unit_genealogy(plant_id,parent_unit_id,child_unit_id,bom_position,mounted_at)
                                  VALUES (10,%s,%s,'PCB_MAIN',%s)""", (fg, pcb, at))
                    mounted = True
                elif action in ("clean", "restore") and suspect != (action == "restore"):
                    suspect = action == "restore"
                    db.execute("""UPDATE trace.unit_genealogy SET link_status='UNMOUNTED_REWORK',unmounted_at=%s
                              WHERE parent_unit_id=%s AND bom_position='SOLDER_PASTE' AND link_status='MOUNTED'""",
                               (at, pcb))
                    db.execute("""INSERT INTO trace.unit_genealogy(plant_id,parent_unit_id,child_lot_id,bom_position,mounted_at)
                                  VALUES (10,%s,%s,'SOLDER_PASTE',%s)""", (pcb, raw if suspect else replacement, at))
                if tick <= ship_tick:
                    snapshot = mounted and suspect
            result = db.execute("""
                SELECT EXISTS (SELECT 1 FROM trace.recall_nodes(10,%s,'as_of',%s) WHERE node_type='U' AND node_id=%s),
                       EXISTS (SELECT 1 FROM trace.recall_nodes(10,%s,'current') WHERE node_type='U' AND node_id=%s),
                       EXISTS (SELECT 1 FROM trace.recall_nodes(10,%s,'ever') WHERE node_type='U' AND node_id=%s)""",
                                (root, epoch + timedelta(seconds=ship_tick), fg, root, fg, root, fg)).fetchone()
            check(result == (snapshot, mounted and suspect, True), "model mismatch")
    check_history()


def main():
    dsn = fixture_dsn(json.load(sys.stdin))
    edge_dsn = make_conninfo(dsn, options="-c role=edge_ingest_rw -c statement_timeout=10000")
    with tempfile.TemporaryDirectory() as tmp, psycopg.connect(dsn, autocommit=True) as db:
        os.environ["HYPOTHESIS_STORAGE_DIRECTORY"] = tmp
        verify_edge(db, edge_dsn)
        verify_races(db, dsn, edge_dsn)
        verify_histories(db)
    print("OK")


if __name__ == "__main__":
    main()
