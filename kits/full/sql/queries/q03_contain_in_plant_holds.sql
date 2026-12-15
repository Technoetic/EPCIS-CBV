-- ==============================================================================
-- [Full Query 03] Propagate ACTIVE UNIT Quality Holds to In-Plant Impacted Units
-- Interlock checks unit/direct-lot holds without traversing genealogy at scan time;
-- run this idempotent containment statement when a supplier lot is quarantined.
-- ==============================================================================
\if :{?plant_id}
\else
\set plant_id 10
\endif
\if :{?supplier_lot_no}
\else
\set supplier_lot_no 'SUP-LOT-99881'
\endif
\if :{?issued_by}
\else
\set issued_by 'qa.containment'
\endif

WITH RECURSIVE contains_lot (unit_id, depth) AS (
    SELECT a.unit_id, a.depth
    FROM (
        SELECT u.unit_id, 0 AS depth
        FROM mes.material_lots ml
        JOIN mes.serialized_units u ON u.lot_id = ml.lot_id AND u.plant_id = ml.plant_id
        WHERE ml.plant_id = :plant_id AND ml.supplier_lot_no = :'supplier_lot_no'
        UNION ALL
        SELECT g.parent_unit_id, 1
        FROM mes.material_lots ml
        JOIN trace.unit_genealogy g ON g.child_lot_id = ml.lot_id AND g.link_status = 'MOUNTED'
        WHERE ml.plant_id = :plant_id AND ml.supplier_lot_no = :'supplier_lot_no'
    ) a
    UNION ALL
    SELECT g.parent_unit_id, c.depth + 1
    FROM contains_lot c
    JOIN trace.unit_genealogy g ON g.child_unit_id = c.unit_id AND g.link_status = 'MOUNTED'
    WHERE c.depth < 20
)
CYCLE unit_id SET is_cycle USING upward_path
INSERT INTO trace.quality_holds (plant_id, hold_code, target_type, target_unit_id, reason_code, reason_detail, issued_by)
SELECT :plant_id,
       'QHR-' || to_char(clock_timestamp(), 'YYMMDDHH24MISSMS') || '-' || lpad((row_number() OVER (ORDER BY t.serial_no))::text, 4, '0'),
       'UNIT',
       t.unit_id,
       'SUPPLIER_LOT_DEFECT',
       'Contains quarantined supplier lot ' || :'supplier_lot_no',
       :'issued_by'
FROM (
    SELECT DISTINCT u.unit_id, u.serial_no
    FROM contains_lot c
    JOIN mes.serialized_units u ON u.unit_id = c.unit_id
    WHERE NOT c.is_cycle
      AND u.unit_status NOT IN ('SHIPPED', 'SCRAPPED')
      AND NOT EXISTS (
          SELECT 1 FROM trace.unit_genealogy p
          WHERE p.child_unit_id = u.unit_id AND p.link_status = 'MOUNTED'
      )
      AND NOT EXISTS (
          SELECT 1 FROM trace.quality_holds h
          WHERE h.target_unit_id = u.unit_id AND h.hold_status = 'ACTIVE'
      )
) t
RETURNING hold_code, target_unit_id;
