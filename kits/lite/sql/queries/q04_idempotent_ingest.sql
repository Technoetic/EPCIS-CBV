-- ==============================================================================
-- [Lite Query 04] Idempotent Event Ingest + Separate SELECT Conflict Verification
-- Run as: trace_writer (uses pg_advisory_xact_lock instead of SELECT FOR UPDATE
--         because trace_writer intentionally has no UPDATE privilege).
-- ==============================================================================
\pset pager off

SELECT object_id AS finished_object_id
FROM trace.trace_object
WHERE site_code = 'P1' AND object_type = 'SERIAL' AND part_no = 'FIN-300' AND trace_code = 'F1'
\gset
\set occurred_at '2026-12-15 11:30:00+09'

BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('P1:FIN-300:F1', 0));

INSERT INTO trace.trace_event (
    site_code, source_system, source_event_id, event_type,
    subject_object_id, occurred_at, location_code, work_order
)
VALUES (
    'P1', 'MES', 'MES-EVENT-000123', 'ASSEMBLE',
    :finished_object_id, :'occurred_at', 'ASSY-1', 'WO-2026-001'
)
ON CONFLICT (site_code, source_system, source_event_id)
DO NOTHING
RETURNING event_id;

-- Must be a separate statement from INSERT so concurrent READ COMMITTED inserts become visible
SELECT e.event_id,
       (e.event_type, e.subject_object_id, e.occurred_at, e.location_code, e.work_order,
        e.equipment_code, e.operator_code, e.result_code, e.reference_no, e.attributes)
       IS NOT DISTINCT FROM
       ('ASSEMBLE'::text, :finished_object_id::bigint, :'occurred_at'::timestamptz, 'ASSY-1'::text, 'WO-2026-001'::text,
        NULL::text, NULL::text, NULL::text, NULL::text, '{}'::jsonb)
       AS same_content
FROM trace.trace_event e
WHERE e.site_code = 'P1'
  AND e.source_system = 'MES'
  AND e.source_event_id = 'MES-EVENT-000123';

COMMIT;
