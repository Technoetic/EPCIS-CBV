-- ==============================================================================
-- [Lite Query 01] Forward Recall (Lot R1 -> Impacted Effective Descendants & Ships)
-- Filters edges through trace.v_effective_event so VOID/REPLACED assembly links
-- are excluded from recall output.
-- ==============================================================================
\if :{?site_code}
\else
\set site_code 'P1'
\endif
\if :{?part_no}
\else
\set part_no 'RAW-100'
\endif
\if :{?lot_code}
\else
\set lot_code 'R1'
\endif

WITH RECURSIVE descendants(object_id, depth) AS (
    SELECT object_id, 0
    FROM trace.trace_object
    WHERE site_code = :'site_code'
      AND object_type = 'LOT'
      AND part_no = :'part_no'
      AND trace_code = :'lot_code'

    UNION ALL

    SELECT g.output_object_id, d.depth + 1
    FROM descendants d
    JOIN trace.genealogy_edge g
      ON g.site_code = :'site_code'
     AND g.input_object_id = d.object_id
    WHERE d.depth < 20
      AND EXISTS (
          SELECT 1 FROM trace.v_effective_event ve
          WHERE ve.site_code = g.site_code AND ve.event_id = g.event_id
      )
)
CYCLE object_id SET is_cycle USING path
SELECT DISTINCT
       o.object_type,
       o.part_no AS part_no,
       o.trace_code AS trace_code,
       e.reference_no AS shipment_no,
       e.occurred_at AS shipped_at
FROM descendants d
JOIN trace.trace_object o ON o.object_id = d.object_id
LEFT JOIN trace.v_effective_event e
  ON e.site_code = o.site_code
 AND e.subject_object_id = o.object_id
 AND e.event_type = 'SHIP'
WHERE NOT d.is_cycle
  AND o.part_no = 'FIN-300'
  AND o.object_type = 'SERIAL'
ORDER BY o.trace_code, e.reference_no;
