-- ==============================================================================
-- [PG 17 Full Kit 06] Per-Table & Leaf-Partition Autovacuum Tuning
-- PostgreSQL rejects storage parameters on partitioned parent tables; always
-- iterate pg_partition_tree() leaf partitions and re-run after new partitions.
-- ==============================================================================

SET ROLE trace_owner;

-- 1. High-update Hot OLTP tables
ALTER TABLE mes.serialized_units SET (
    autovacuum_vacuum_scale_factor = 0.02,
    autovacuum_vacuum_threshold = 500,
    autovacuum_analyze_scale_factor = 0.02,
    autovacuum_vacuum_cost_delay = 0
);

ALTER TABLE mes.material_lots SET (
    autovacuum_vacuum_scale_factor = 0.03,
    autovacuum_analyze_scale_factor = 0.03
);

-- 2. Append-only partitioned fact tables -> apply to every leaf partition
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT t.relid::regclass AS leaf
        FROM (VALUES ('trace.operation_executions'::regclass), ('trace.test_measurements'::regclass)) AS p(parent),
             LATERAL pg_partition_tree(p.parent) AS t
        WHERE t.isleaf
    LOOP
        EXECUTE format(
            'ALTER TABLE %s SET (autovacuum_vacuum_insert_scale_factor = 0.02, '
            'autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)',
            r.leaf
        );
    END LOOP;
END $$;

RESET ROLE;
