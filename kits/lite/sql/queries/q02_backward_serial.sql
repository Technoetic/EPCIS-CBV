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

-- Each level contains only previously unseen nodes. A batch that branches
-- and rejoins repeatedly must not enumerate every path just to find one lot.
WITH RECURSIVE levels(frontier, visited, depth) AS (
    SELECT ARRAY[object_id], ARRAY[object_id], 0
    FROM trace.trace_object
    WHERE site_code = :'site_code'
      AND object_type = 'SERIAL'
      AND part_no = :'part_no'
      AND trace_code = :'serial_code'
    UNION ALL
    SELECT upstream.ids, a.visited || upstream.ids, a.depth + 1
    FROM levels a
    CROSS JOIN LATERAL (
        SELECT array_agg(DISTINCT g.input_object_id ORDER BY g.input_object_id) AS ids
        FROM unnest(a.frontier) AS cur(id)
        JOIN trace.genealogy_edge g ON g.site_code = :'site_code' AND g.output_object_id = cur.id
        JOIN trace.v_effective_event ve ON ve.site_code = g.site_code AND ve.event_id = g.event_id
        WHERE NOT g.input_object_id = ANY(a.visited)
    ) upstream
    WHERE upstream.ids IS NOT NULL
)
CYCLE frontier SET is_cycle USING path
SELECT a.depth, o.object_type, o.part_no, o.trace_code, o.supplier_code
FROM levels a
CROSS JOIN LATERAL unnest(a.frontier) AS cur(id)
JOIN trace.trace_object o ON o.site_code = :'site_code' AND o.object_id = cur.id
WHERE NOT a.is_cycle
ORDER BY a.depth, o.part_no, o.trace_code;
