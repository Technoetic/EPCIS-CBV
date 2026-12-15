-- ==============================================================================
-- [PG 17 Full Kit 02b] pg_partman 5.5.1+ Automated Monthly Partitioning
-- Requires: postgresql-17-partman >= 5.5.1 (fixes CVE-2026-61781, 61817-61822)
-- Run as: partman_maintainer (after GRANT trace_owner TO partman_maintainer)
-- Do NOT combine with 02_partitions_native.sql on the same parent tables.
-- ==============================================================================

-- 1. Register monthly declarative partitions (3 months premake)
SELECT partman.create_parent(
    p_parent_table => 'trace.operation_executions',
    p_control      => 'executed_at',
    p_type         => 'range',
    p_interval     => '1 month',
    p_premake      => 3
);

SELECT partman.create_parent(
    p_parent_table => 'trace.test_measurements',
    p_control      => 'measured_at',
    p_type         => 'range',
    p_interval     => '1 month',
    p_premake      => 3
);

-- 2. Retain 24 months hot, detach older partitions into archive schema (never auto-DROP)
--    pg_partman 5.5+ requires child table owner to match archive schema owner (trace_owner)
UPDATE partman.part_config
SET infinite_time_partitions = true,
    inherit_privileges       = true,
    retention                = '24 months',
    retention_schema         = 'archive',
    retention_keep_table     = true,
    retention_keep_index     = false
WHERE parent_table IN ('trace.operation_executions', 'trace.test_measurements');

SELECT partman.reapply_privileges('trace.operation_executions');
SELECT partman.reapply_privileges('trace.test_measurements');

CALL partman.run_maintenance_proc();

-- pg_partman 5.x columns are partition_schemaname, partition_tablename (NOT child_tablename)
SELECT partition_schemaname, partition_tablename
FROM partman.show_partitions('trace.operation_executions');

-- 3. Zero-downtime partitioned index creation pattern (psql \gexec — CONCURRENTLY cannot run in DO)
--    All leaf partitions (including DEFAULT) must be attached before parent indisvalid becomes true.
--
-- CREATE INDEX idx_opexec_defect ON ONLY trace.operation_executions (plant_id, defect_code)
--   WHERE defect_code IS NOT NULL;
-- SELECT format('CREATE INDEX CONCURRENTLY %I ON %s (plant_id, defect_code) WHERE defect_code IS NOT NULL',
--               'idx_opexec_' || substring(c.relname FROM '(p[0-9]{8}|default)$') || '_defect', t.relid::regclass)
-- FROM pg_partition_tree('trace.operation_executions') t
-- JOIN pg_class c ON c.oid = t.relid
-- WHERE t.isleaf
-- ORDER BY c.relname \gexec
-- SELECT format('ALTER INDEX trace.idx_opexec_defect ATTACH PARTITION trace.%I',
--               'idx_opexec_' || substring(c.relname FROM '(p[0-9]{8}|default)$') || '_defect')
-- FROM pg_partition_tree('trace.operation_executions') t
-- JOIN pg_class c ON c.oid = t.relid
-- WHERE t.isleaf
-- ORDER BY c.relname \gexec
-- SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE indexrelid = 'trace.idx_opexec_defect'::regclass;
