-- ==============================================================================
-- [PG 17 Full Kit 02a] Native Monthly Partitions (pg_partman-free Path)
-- Naming matches pg_partman 5.x (_pYYYYMMDD) plus a safety DEFAULT partition.
-- Always create child partitions BEFORE inserting rows into partitioned tables.
-- Monitor _default partition row counts; rows in DEFAULT block creating that month.
-- ==============================================================================

SET ROLE trace_owner;

DO $$
DECLARE
    m DATE;
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['operation_executions', 'test_measurements'] LOOP
        FOR m IN
            SELECT generate_series(DATE '2026-10-01', DATE '2027-03-01', INTERVAL '1 month')::date
        LOOP
            EXECUTE format(
                'CREATE TABLE IF NOT EXISTS trace.%I PARTITION OF trace.%I FOR VALUES FROM (%L) TO (%L)',
                t || '_p' || to_char(m, 'YYYYMMDD'),
                t,
                m::timestamptz,
                (m + INTERVAL '1 month')::timestamptz
            );
        END LOOP;
        EXECUTE format(
            'CREATE TABLE IF NOT EXISTS trace.%I PARTITION OF trace.%I DEFAULT',
            t || '_default',
            t
        );
    END LOOP;
END $$;

RESET ROLE;
