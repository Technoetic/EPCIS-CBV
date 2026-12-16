-- [Full Query 03] Only current, in-plant top-level units can receive this hold.
\if :{?plant_id}
\else
\set plant_id 10
\endif
\if :{?supplier_lot_no}
\else
\if :{?root_lot_id}
\set supplier_lot_no ''
\else
\set supplier_lot_no 'SUP-LOT-99881'
\endif
\endif
\if :{?supplier_code}
\else
\set supplier_code ''
\endif
\if :{?item_code}
\else
\set item_code ''
\endif
\if :{?root_lot_id}
\else
\set root_lot_id ''
\endif
\if :{?issued_by}
\else
\set issued_by 'qa.containment'
\endif

WITH root AS MATERIALIZED (
    SELECT trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                             :'item_code', nullif(:'root_lot_id','')::uuid) AS lot_id
),
targets AS (
    SELECT u.plant_id, u.unit_id, r.lot_id
    FROM root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id, 'current') n
    JOIN mes.serialized_units u ON n.node_type = 'U' AND u.unit_id = n.node_id
      AND u.plant_id = :'plant_id'::int
    WHERE trace.in_plant_target(u.plant_id, u.unit_id, u.unit_status, u.shipped_at)
      -- v0.1.0 did not record target_lot_id on propagated holds.
      AND NOT EXISTS (
          SELECT 1 FROM trace.quality_holds h
          JOIN mes.material_lots src ON src.plant_id = h.plant_id AND src.lot_id = r.lot_id
          WHERE h.plant_id = u.plant_id AND h.target_unit_id = u.unit_id
            AND h.target_type = 'UNIT' AND h.target_lot_id IS NULL AND h.hold_status = 'ACTIVE'
            AND h.reason_code = 'SUPPLIER_LOT_DEFECT'
            AND h.reason_detail = 'Contains quarantined supplier lot ' || src.supplier_lot_no
      )
    ORDER BY u.unit_id FOR UPDATE OF u
)
INSERT INTO trace.quality_holds
    (plant_id, hold_code, target_type, target_unit_id, target_lot_id, reason_code, reason_detail, issued_by)
SELECT plant_id, 'QHR-' || left(replace(gen_random_uuid()::text, '-', ''), 28),
       'UNIT', unit_id, lot_id, 'SUPPLIER_LOT_DEFECT', 'Contains quarantined lot ' || lot_id, :'issued_by'
FROM targets
ON CONFLICT (plant_id, target_unit_id, target_lot_id)
    WHERE hold_status = 'ACTIVE' AND target_type = 'UNIT'
      AND reason_code = 'SUPPLIER_LOT_DEFECT' AND target_lot_id IS NOT NULL
DO NOTHING
RETURNING hold_code, target_unit_id;
