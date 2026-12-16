-- [Lite Query 01] Reachable shipments and terminal serials for one source lot.
-- Pass finished_part_no to choose a specific product, including intermediate nodes.
-- Historical outgoing edges disqualify an unshipped intermediate from becoming a
-- finished product just because a downstream assembly was voided.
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
\if :{?finished_part_no}
\else
\set finished_part_no ''
\endif

-- The visited set is exactly object_id. No depth or path in the UNION key.
WITH RECURSIVE descendants(object_id) AS (
    SELECT object_id
    FROM trace.trace_object
    WHERE site_code = :'site_code' AND object_type = 'LOT'
      AND part_no = :'part_no' AND trace_code = :'lot_code'
    UNION
    SELECT g.output_object_id
    FROM descendants d
    JOIN trace.genealogy_edge g
      ON g.site_code = :'site_code' AND g.input_object_id = d.object_id
    JOIN trace.v_effective_event ve
      ON ve.site_code = g.site_code AND ve.event_id = g.event_id
)
SELECT DISTINCT o.object_type, o.part_no, o.trace_code,
       e.reference_no AS shipment_no, e.occurred_at AS shipped_at
FROM descendants d
JOIN trace.trace_object o ON o.site_code = :'site_code' AND o.object_id = d.object_id
LEFT JOIN trace.v_effective_event e
  ON e.site_code = o.site_code AND e.subject_object_id = o.object_id
 AND e.event_type = 'SHIP'
WHERE o.object_type = 'SERIAL'
  AND CASE WHEN :'finished_part_no' <> '' THEN o.part_no = :'finished_part_no'
           ELSE e.event_id IS NOT NULL OR NOT EXISTS (
               SELECT 1 FROM trace.genealogy_edge h
               WHERE h.site_code = o.site_code AND h.input_object_id = o.object_id
           ) END
ORDER BY o.trace_code, o.part_no, e.reference_no, e.occurred_at;
