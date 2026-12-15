-- ==============================================================================
-- [Full Query 02] Forward Recall Scope, Customer Notification & Semi-Finished Units
-- Includes PG 17 CYCLE single-anchor subquery fix and ::varchar(20) cast.
-- Example: psql -v plant_id=10 -v supplier_lot_no=SUP-LOT-99881 -f q02_forward_recall.sql
-- ==============================================================================
\if :{?plant_id}
\else
\set plant_id 10
\endif
\if :{?supplier_lot_no}
\else
\set supplier_lot_no 'SUP-LOT-99881'
\endif

-- 1) Finished goods summary (Start/Stop boundaries & affected shipment numbers)
WITH RECURSIVE impacted_units (
    unit_id,
    origin_lot_id,
    ever_mounted_status,
    depth
) AS (
    SELECT a.unit_id, a.origin_lot_id, a.ever_mounted_status, a.depth
    FROM (
        SELECT
            u.unit_id,
            ml.lot_id                  AS origin_lot_id,
            'DIRECT_LOT'::varchar(20)  AS ever_mounted_status,
            0                          AS depth
        FROM mes.material_lots ml
        JOIN mes.serialized_units u ON u.lot_id = ml.lot_id AND u.plant_id = ml.plant_id
        WHERE ml.plant_id = :plant_id
          AND ml.supplier_lot_no = :'supplier_lot_no'

        UNION ALL

        SELECT
            g.parent_unit_id,
            ml.lot_id,
            g.link_status,
            1
        FROM mes.material_lots ml
        JOIN trace.unit_genealogy g ON g.child_lot_id = ml.lot_id
        WHERE ml.plant_id = :plant_id
          AND ml.supplier_lot_no = :'supplier_lot_no'
    ) a

    UNION ALL

    SELECT
        g.parent_unit_id,
        iu.origin_lot_id,
        (CASE
            WHEN iu.ever_mounted_status = 'UNMOUNTED_REWORK' OR g.link_status = 'UNMOUNTED_REWORK'
            THEN 'UNMOUNTED_REWORK'
            ELSE 'MOUNTED'
        END)::varchar(20),
        iu.depth + 1
    FROM impacted_units iu
    JOIN trace.unit_genealogy g ON g.child_unit_id = iu.unit_id
    WHERE iu.depth < 20
)
CYCLE unit_id SET is_cycle USING upward_path
, final_products AS (
    SELECT DISTINCT ON (u.unit_id)
        u.unit_id,
        u.serial_no,
        i.item_code,
        u.unit_status,
        u.shipment_no,
        u.shipped_at,
        u.created_at,
        iu.ever_mounted_status
    FROM impacted_units iu
    JOIN mes.serialized_units u ON u.unit_id = iu.unit_id
    JOIN master.items i         ON i.item_id = u.item_id
    WHERE NOT iu.is_cycle
      AND i.item_type = 'FG'
    ORDER BY u.unit_id, (iu.ever_mounted_status = 'MOUNTED') DESC
)
SELECT
    item_code,
    ever_mounted_status,
    COUNT(*)                                         AS affected_unit_cnt,
    COUNT(*) FILTER (WHERE unit_status = 'SHIPPED')  AS shipped_cnt,
    COUNT(*) FILTER (WHERE unit_status <> 'SHIPPED') AS in_plant_containable_cnt,
    MIN(created_at)                                  AS containment_start_at,
    MAX(created_at)                                  AS containment_stop_at,
    MIN(serial_no)                                   AS first_serial_no,
    MAX(serial_no)                                   AS last_serial_no,
    ARRAY_AGG(DISTINCT shipment_no) FILTER (WHERE shipment_no IS NOT NULL) AS affected_shipments
FROM final_products
GROUP BY item_code, ever_mounted_status
ORDER BY item_code, ever_mounted_status;

-- 2) Customer notification list (unit -> shipment -> customer)
WITH RECURSIVE impacted_units (unit_id, depth) AS (
    SELECT a.unit_id, a.depth
    FROM (
        SELECT u.unit_id, 0 AS depth
        FROM mes.material_lots ml
        JOIN mes.serialized_units u ON u.lot_id = ml.lot_id AND u.plant_id = ml.plant_id
        WHERE ml.plant_id = :plant_id AND ml.supplier_lot_no = :'supplier_lot_no'
        UNION ALL
        SELECT g.parent_unit_id, 1
        FROM mes.material_lots ml
        JOIN trace.unit_genealogy g ON g.child_lot_id = ml.lot_id
        WHERE ml.plant_id = :plant_id AND ml.supplier_lot_no = :'supplier_lot_no'
    ) a
    UNION ALL
    SELECT g.parent_unit_id, iu.depth + 1
    FROM impacted_units iu
    JOIN trace.unit_genealogy g ON g.child_unit_id = iu.unit_id
    WHERE iu.depth < 20
)
CYCLE unit_id SET is_cycle USING upward_path
SELECT
    s.customer_code,
    s.customer_name,
    COUNT(DISTINCT u.unit_id)         AS affected_unit_cnt,
    ARRAY_AGG(DISTINCT s.shipment_no) AS shipments,
    MIN(u.serial_no)                  AS first_serial_no,
    MAX(u.serial_no)                  AS last_serial_no,
    MIN(s.shipped_at)                 AS first_shipped_at
FROM (SELECT DISTINCT unit_id FROM impacted_units WHERE NOT is_cycle) iu
JOIN mes.serialized_units u ON u.unit_id = iu.unit_id
JOIN master.items i         ON i.item_id = u.item_id AND i.item_type = 'FG'
JOIN mes.shipment_units su  ON su.unit_id = u.unit_id
JOIN mes.shipments s        ON s.shipment_id = su.shipment_id
GROUP BY s.customer_code, s.customer_name
ORDER BY s.customer_code;

-- 3) Unmounted or standalone semi-finished units containing the suspect lot
WITH RECURSIVE impacted_units (unit_id, depth) AS (
    SELECT a.unit_id, a.depth
    FROM (
        SELECT u.unit_id, 0 AS depth
        FROM mes.material_lots ml
        JOIN mes.serialized_units u ON u.lot_id = ml.lot_id AND u.plant_id = ml.plant_id
        WHERE ml.plant_id = :plant_id AND ml.supplier_lot_no = :'supplier_lot_no'
        UNION ALL
        SELECT g.parent_unit_id, 1
        FROM mes.material_lots ml
        JOIN trace.unit_genealogy g ON g.child_lot_id = ml.lot_id
        WHERE ml.plant_id = :plant_id AND ml.supplier_lot_no = :'supplier_lot_no'
    ) a
    UNION ALL
    SELECT g.parent_unit_id, iu.depth + 1
    FROM impacted_units iu
    JOIN trace.unit_genealogy g ON g.child_unit_id = iu.unit_id
    WHERE iu.depth < 20
)
CYCLE unit_id SET is_cycle USING upward_path
SELECT DISTINCT u.serial_no, i.item_code, i.item_type, u.unit_status
FROM impacted_units iu
JOIN mes.serialized_units u ON u.unit_id = iu.unit_id
JOIN master.items i         ON i.item_id = u.item_id
WHERE NOT iu.is_cycle
  AND i.item_type <> 'FG'
  AND NOT EXISTS (
      SELECT 1 FROM trace.unit_genealogy g
      WHERE g.child_unit_id = u.unit_id AND g.link_status = 'MOUNTED'
  )
ORDER BY u.serial_no;
