-- ==============================================================================
-- [Lite Query 02] Backward Trace (Finished Serial F1 -> Effective Upstream Materials)
-- ==============================================================================
\if :{?site_code}
\else
\set site_code 'P1'
\endif
\if :{?part_no}
\else
\set part_no 'FIN-300'
\endif
\if :{?serial_code}
\else
\set serial_code 'F1'
\endif

WITH RECURSIVE ancestors(object_id, depth) AS (
    SELECT object_id, 0
    FROM trace.trace_object
    WHERE site_code = :'site_code'
      AND object_type = 'SERIAL'
      AND part_no = :'part_no'
      AND trace_code = :'serial_code'

    UNION ALL

    SELECT g.input_object_id, a.depth + 1
    FROM ancestors a
    JOIN trace.genealogy_edge g
      ON g.site_code = :'site_code'
     AND g.output_object_id = a.object_id
    WHERE a.depth < 20
      AND EXISTS (
          SELECT 1 FROM trace.v_effective_event ve
          WHERE ve.site_code = g.site_code AND ve.event_id = g.event_id
      )
)
CYCLE object_id SET is_cycle USING path
SELECT DISTINCT a.depth, o.object_type, o.part_no, o.trace_code, o.supplier_code
FROM ancestors a
JOIN trace.trace_object o ON o.object_id = a.object_id
WHERE NOT a.is_cycle
ORDER BY a.depth, o.part_no, o.trace_code;
