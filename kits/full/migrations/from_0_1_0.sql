-- Full 0.1.0 -> 0.3.0. Run as installation administrator in a maintenance
-- window after backup, testing on a restored copy, and pausing writers.
-- This targets the stock v0.1.0 schema. No demo rows are added or deleted.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE trace.operation_executions, trace.test_measurements,
           trace.quality_holds, master.items IN ACCESS EXCLUSIVE MODE;

DO $check$
BEGIN
    IF to_regclass('trace.ingest_receipts') IS NOT NULL THEN
        RAISE EXCEPTION 'Upgrade already applied or incompatible target schema';
    END IF;
    IF EXISTS (SELECT 1 FROM trace.operation_executions
               GROUP BY plant_id, idempotency_key HAVING count(*) > 1)
       OR EXISTS (SELECT 1 FROM trace.test_measurements
                  GROUP BY plant_id, meas_id HAVING count(*) > 1)
       OR EXISTS (SELECT 1 FROM trace.operation_executions WHERE btrim(idempotency_key) = '') THEN
        RAISE EXCEPTION 'Resolve legacy duplicate or blank event keys before upgrade';
    END IF;
END $check$;

\ir ../sql/02_integrity.sql

INSERT INTO trace.ingest_receipts(plant_id, stream, event_key, event_at, fact_id)
SELECT plant_id, 'operation', idempotency_key, executed_at, exec_id FROM trace.operation_executions
UNION ALL
SELECT plant_id, 'measurement', meas_id::text, measured_at, meas_id FROM trace.test_measurements;

-- Include the stock archive job's detached local partitions. Duplicates across
-- hot and cold data violate the same unique key and roll back the transaction.
DO $archive$
DECLARE
    p record;
BEGIN
    FOR p IN
        SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'archive' AND c.relkind = 'r' AND NOT c.relispartition
          AND c.relname ~ '^(operation_executions|test_measurements)_p[0-9]{8}$'
        ORDER BY c.relname
    LOOP
        EXECUTE format('LOCK TABLE archive.%I IN SHARE MODE', p.relname);
        IF p.relname LIKE 'operation%' THEN
            EXECUTE format($q$INSERT INTO trace.ingest_receipts
                SELECT plant_id, 'operation', idempotency_key, executed_at, exec_id FROM archive.%I$q$, p.relname);
        ELSE
            EXECUTE format($q$INSERT INTO trace.ingest_receipts
                SELECT plant_id, 'measurement', meas_id::text, measured_at, meas_id FROM archive.%I$q$, p.relname);
        END IF;
    END LOOP;
END $archive$;

-- The original script transfers these trigger functions back to the NOLOGIN
-- guard. Return ownership only inside this transaction to replace their bodies.
ALTER FUNCTION trace.enforce_equipment_calibration() OWNER TO trace_owner;
ALTER FUNCTION trace.protect_referenced_calibration() OWNER TO trace_owner;
\ir ../sql/03_functions.sql
\ir ../sql/03_flow.sql
\ir ../sql/03_epcis_store.sql
\ir ../sql/03_epcis.sql
\ir ../sql/03_epcis_capture.sql
\ir ../sql/03_epcis_query.sql
\ir ../sql/05_rls_and_grants.sql
COMMIT;
