-- [Full Query 01] Backward path evidence including parent lots and transformations.
-- Default is the entire effective history. Set as_of for membership at one instant.
\if :{?plant_id}
\else
\set plant_id 10
\endif
\if :{?serial_no}
\else
\set serial_no 'FG-20261215-000123'
\endif
\if :{?as_of}
\else
\set as_of ''
\endif

WITH RECURSIVE ancestry(kind, id, relation, qty, uom, state, started_at, ended_at, event_id, depth) AS (
    SELECT 'U'::text, u.unit_id, NULL::text, NULL::numeric, NULL::text, NULL::text,
           NULL::timestamptz, NULL::timestamptz, NULL::text COLLATE "C", 0
    FROM mes.serialized_units u
    WHERE u.plant_id = :'plant_id'::int AND u.serial_no = :'serial_no'
    UNION ALL
    SELECT f.src_type, f.src_id, f.position_code, f.qty, f.uom, f.state,
           f.started_at, f.ended_at, f.event_id, a.depth + 1
    FROM ancestry a
    JOIN trace.flow_edges f ON f.plant_id = :'plant_id'::int
                           AND f.dst_type = a.kind AND f.dst_id = a.id
    WHERE trace.link_visible(f.state, f.started_at, f.ended_at,
          CASE WHEN :'as_of' = '' THEN 'ever' ELSE 'as_of' END, nullif(:'as_of','')::timestamptz)
)
CYCLE kind, id SET is_cycle USING trace_path
SELECT a.depth, a.relation AS bom_position, a.state AS link_status,
       u.serial_no AS child_serial_no, i.item_code AS component_item_code,
       i.item_name AS component_item_name, i.risk_class, l.lot_no AS internal_lot_no,
       l.supplier_code, l.supplier_lot_no, a.qty AS consumed_qty,
       a.started_at AS mounted_at, a.ended_at AS unmounted_at, a.uom, a.event_id,
       a.kind AS node_type, a.id AS node_id
FROM ancestry a
LEFT JOIN mes.serialized_units u ON a.kind = 'U' AND u.unit_id = a.id AND u.plant_id = :'plant_id'::int
LEFT JOIN mes.material_lots l ON l.plant_id = :'plant_id'::int
    AND l.lot_id = CASE WHEN a.kind = 'L' THEN a.id ELSE u.lot_id END
LEFT JOIN master.items i ON i.item_id = coalesce(u.item_id, l.item_id)
WHERE a.depth > 0 AND NOT a.is_cycle
ORDER BY a.trace_path, a.started_at, a.relation;
