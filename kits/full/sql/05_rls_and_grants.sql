-- ==============================================================================
-- [PG 17 Full Kit 05] Complete Multi-Plant RLS & Least-Privilege RBAC Grants
-- Re-runnable (idempotent): re-run after adding any new monthly partition or
-- plant-scoped table so child partitions also carry policies and lack direct grants.
-- Run as: postgres superuser (after 01..04).
-- ==============================================================================

-- 1. Enable + FORCE RLS on ALL plant_id tables across master, mes, trace (parents AND leaf partitions)
DO $rls$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT c.oid::regclass AS tbl
        FROM pg_class c
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'plant_id' AND NOT a.attisdropped
        WHERE c.relkind IN ('r', 'p')
          AND c.relnamespace IN ('master'::regnamespace, 'mes'::regnamespace, 'trace'::regnamespace)
        ORDER BY c.relnamespace, c.relname
    LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', r.tbl);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', r.tbl);
        EXECUTE format('DROP POLICY IF EXISTS plant_isolation ON %s', r.tbl);
        EXECUTE format(
            $p$CREATE POLICY plant_isolation ON %s
                FOR ALL
                TO mes_app_rw, edge_ingest_rw, qa_recall_ro
                USING      (plant_id = NULLIF(current_setting('app.plant_id', true), '')::smallint)
                WITH CHECK (plant_id = NULLIF(current_setting('app.plant_id', true), '')::smallint)$p$,
            r.tbl
        );
    END LOOP;
END $rls$;

-- The capture function runs as trace_owner under FORCE RLS. Permit lookup
-- and capture only for the exact plant, including when callers reuse a pool.
DO $capture$
DECLARE
    tbl regclass;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['mes.material_lots'::regclass, 'mes.serialized_units'::regclass,
                               'trace.epcis_events'::regclass, 'trace.epcis_materials'::regclass] LOOP
        EXECUTE format('DROP POLICY IF EXISTS capture_owner ON %s', tbl);
        EXECUTE format(
            $p$CREATE POLICY capture_owner ON %s FOR %s TO trace_owner
               USING (plant_id = nullif(current_setting('app.plant_id', true), '')::smallint)$p$,
            tbl, CASE WHEN tbl IN ('mes.material_lots'::regclass, 'mes.serialized_units'::regclass)
                      THEN 'SELECT' ELSE 'ALL' END);
    END LOOP;
END $capture$;

-- 2. master.equipment_calibrations has no plant_id column -> isolate through equipment_hierarchy
ALTER TABLE master.equipment_calibrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE master.equipment_calibrations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plant_isolation ON master.equipment_calibrations;
CREATE POLICY plant_isolation ON master.equipment_calibrations
    FOR ALL
    TO mes_app_rw, edge_ingest_rw, qa_recall_ro
    USING (
        EXISTS (
            SELECT 1
            FROM master.equipment_hierarchy e
            WHERE e.equip_id = equipment_calibrations.equip_id
              AND e.plant_id = NULLIF(current_setting('app.plant_id', true), '')::smallint
        )
    );

-- 3. Audit tables: read-only plant isolation (NEVER FORCE RLS on audit tables so
--    SECURITY DEFINER trigger owner trace_owner can append regardless of session setting)
ALTER TABLE audit.trace_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.chain_heads  ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS plant_isolation_read ON audit.trace_events;
CREATE POLICY plant_isolation_read ON audit.trace_events
    FOR SELECT
    TO mes_app_rw, qa_recall_ro
    USING (plant_id = NULLIF(current_setting('app.plant_id', true), '')::smallint);

DROP POLICY IF EXISTS plant_isolation_read ON audit.chain_heads;
CREATE POLICY plant_isolation_read ON audit.chain_heads
    FOR SELECT
    TO mes_app_rw, qa_recall_ro
    USING (plant_id = NULLIF(current_setting('app.plant_id', true), '')::smallint);

-- 4. Least-privilege RBAC grants
GRANT USAGE ON SCHEMA master, mes, trace, audit TO mes_app_rw, edge_ingest_rw, qa_recall_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA master TO mes_app_rw, edge_ingest_rw, qa_recall_ro;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA mes, trace TO mes_app_rw;
GRANT SELECT, INSERT ON trace.operation_executions, trace.test_measurements, trace.unit_genealogy, mes.serialized_units TO edge_ingest_rw;
GRANT SELECT ON ALL TABLES IN SCHEMA mes, trace, audit TO qa_recall_ro;
GRANT SELECT ON audit.trace_events, audit.chain_heads TO mes_app_rw;
GRANT SELECT ON trace.ingest_receipts TO edge_ingest_rw;
REVOKE INSERT, UPDATE ON trace.ingest_receipts, trace.epcis_events, trace.epcis_materials FROM mes_app_rw;
REVOKE UPDATE ON trace.operation_executions, trace.test_measurements FROM mes_app_rw;

-- Explicitly revoke direct writes on audit tables from PUBLIC and all app roles
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON audit.trace_events, audit.chain_heads
  FROM PUBLIC, mes_app_rw, edge_ingest_rw, qa_recall_ro;

-- Least-privilege read grants for internal PG 17 calibration RI guard role
GRANT USAGE ON SCHEMA master, trace TO trace_ri_guard;
GRANT SELECT ON master.equipment_hierarchy, master.equipment_calibrations, trace.operation_executions TO trace_ri_guard;

-- Double-layer defense: revoke direct privileges on leaf partitions (app roles access via parent only)
DO $rev$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT c.oid::regclass AS tbl
        FROM pg_class c
        WHERE c.relispartition
          AND c.relkind IN ('r', 'p')
          AND c.relnamespace IN ('mes'::regnamespace, 'trace'::regnamespace)
    LOOP
        EXECUTE format('REVOKE ALL ON %s FROM mes_app_rw, edge_ingest_rw, qa_recall_ro', r.tbl);
    END LOOP;
END $rev$;

-- pgAudit object-level audit role grants (also covers direct tampering attempts on audit.trace_events)
GRANT UPDATE, DELETE ON mes.serialized_units, mes.material_lots, trace.quality_holds, trace.unit_genealogy, audit.trace_events TO trace_auditor;

-- Optional: uncomment if edge_ingest_rw calls trace.record_operation_with_interlock() directly
-- GRANT UPDATE (last_op_seq, unit_status, updated_at) ON mes.serialized_units TO edge_ingest_rw;
-- GRANT SELECT ON trace.quality_holds, mes.shipment_units TO edge_ingest_rw;

-- 5. Self-check: returns 0 rows when every plant_id table has RLS + FORCE + policy
SELECT c.oid::regclass AS missing_rls,
       c.relrowsecurity,
       c.relforcerowsecurity,
       (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
FROM pg_class c
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'plant_id' AND NOT a.attisdropped
WHERE c.relkind IN ('r', 'p')
  AND c.relnamespace IN ('master'::regnamespace, 'mes'::regnamespace, 'trace'::regnamespace)
  AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity
       OR NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid));
