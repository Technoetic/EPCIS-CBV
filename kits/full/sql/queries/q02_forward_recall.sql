-- [Full Query 02] Broad historical exposure. Use q08 for as-shipped membership.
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

-- 1. One row per product/status group. A removed part stays in historical scope.
WITH root AS MATERIALIZED (
    SELECT trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                             :'item_code', nullif(:'root_lot_id','')::uuid) AS lot_id
),
affected AS MATERIALIZED (
    SELECT u.*, i.item_type, i.item_code
    FROM root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id) n
    JOIN mes.serialized_units u ON n.node_type = 'U' AND u.unit_id = n.node_id
                               AND u.plant_id = :'plant_id'::int
    JOIN master.items i ON i.item_id = u.item_id
),
installed AS MATERIALIZED (
    SELECT n.node_type, n.node_id FROM root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id, 'current') n
), final_products AS (
    SELECT a.*, CASE WHEN c.node_id IS NULL THEN 'UNMOUNTED_REWORK'
                     WHEN a.lot_id = r.lot_id THEN 'DIRECT_LOT'
                     ELSE 'MOUNTED' END AS ever_mounted_status,
           c.node_id IS NOT NULL AS still_present
    FROM affected a CROSS JOIN root r
    LEFT JOIN installed c ON c.node_type = 'U' AND c.node_id = a.unit_id
    WHERE a.item_type = 'FG'
)
SELECT item_code, ever_mounted_status, count(DISTINCT unit_id) AS affected_unit_cnt,
       count(DISTINCT unit_id) FILTER (WHERE trace.shipment_recorded(plant_id, unit_id, unit_status, shipped_at)) AS shipped_cnt,
       count(DISTINCT unit_id) FILTER (WHERE still_present AND
           trace.in_plant_target(plant_id, unit_id, unit_status, shipped_at)) AS in_plant_containable_cnt,
       min(created_at) AS containment_start_at, max(created_at) AS containment_stop_at,
       min(serial_no) AS first_serial_no, max(serial_no) AS last_serial_no,
       array_agg(DISTINCT reported_no ORDER BY reported_no) FILTER (WHERE reported_no IS NOT NULL) AS affected_shipments,
       count(DISTINCT unit_id) FILTER (WHERE unit_status <> 'SHIPPED' AND
           trace.shipment_recorded(plant_id, unit_id, unit_status, shipped_at)) AS stale_status_cnt
FROM final_products fp
LEFT JOIN LATERAL (
    SELECT fp.shipment_no AS reported_no
    UNION
    SELECT s.shipment_no
    FROM mes.shipment_units su
    JOIN mes.shipments s ON s.plant_id = su.plant_id AND s.shipment_id = su.shipment_id
    WHERE su.plant_id = fp.plant_id AND su.unit_id = fp.unit_id
) mapped ON true
GROUP BY item_code, ever_mounted_status ORDER BY item_code, ever_mounted_status;

-- 2. Historical notification candidates. A QA decision is required before notification.
WITH root AS MATERIALIZED (
    SELECT trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                             :'item_code', nullif(:'root_lot_id','')::uuid) AS lot_id
),
affected AS MATERIALIZED (
    SELECT u.*, i.item_type, i.item_code
    FROM root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id) n
    JOIN mes.serialized_units u ON n.node_type = 'U' AND u.unit_id = n.node_id
                               AND u.plant_id = :'plant_id'::int
    JOIN master.items i ON i.item_id = u.item_id
)
SELECT s.customer_code, s.customer_name, count(DISTINCT a.unit_id) AS affected_unit_cnt,
       array_agg(DISTINCT s.shipment_no ORDER BY s.shipment_no) AS shipments,
       min(a.serial_no) AS first_serial_no, max(a.serial_no) AS last_serial_no,
       min(s.shipped_at) AS first_shipped_at
FROM affected a
JOIN mes.shipment_units su ON su.plant_id = a.plant_id AND su.unit_id = a.unit_id
JOIN mes.shipments s ON s.plant_id = su.plant_id AND s.shipment_id = su.shipment_id
WHERE a.item_type = 'FG'
GROUP BY s.customer_code, s.customer_name ORDER BY s.customer_code;

-- 3. Standalone semi-finished units with historical exposure.
WITH root AS MATERIALIZED (
    SELECT trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                             :'item_code', nullif(:'root_lot_id','')::uuid) AS lot_id
),
affected AS MATERIALIZED (
    SELECT u.*, i.item_type, i.item_code
    FROM root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id) n
    JOIN mes.serialized_units u ON n.node_type = 'U' AND u.unit_id = n.node_id
                               AND u.plant_id = :'plant_id'::int
    JOIN master.items i ON i.item_id = u.item_id
)
SELECT a.serial_no, a.item_code, a.item_type, a.unit_status
FROM affected a
WHERE a.item_type <> 'FG' AND NOT EXISTS (
    SELECT 1 FROM trace.flow_edges f
    WHERE f.plant_id = a.plant_id AND f.src_type = 'U' AND f.src_id = a.unit_id
      AND trace.link_visible(f.state, f.started_at, f.ended_at, 'current', NULL)
)
ORDER BY a.serial_no;

-- 4. Dispersion totals deduplicated across all paths, item codes and shipments.
WITH root AS MATERIALIZED (
    SELECT trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                             :'item_code', nullif(:'root_lot_id','')::uuid) AS lot_id
),
affected AS MATERIALIZED (
    SELECT u.*, i.item_type, i.item_code
    FROM root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id) n
    JOIN mes.serialized_units u ON n.node_type = 'U' AND u.unit_id = n.node_id
                               AND u.plant_id = :'plant_id'::int
    JOIN master.items i ON i.item_id = u.item_id
)
SELECT count(DISTINCT a.unit_id) AS distinct_products,
       count(DISTINCT su.unit_id) AS distinct_mapped_shipped_products,
       count(DISTINCT s.shipment_id) AS distinct_shipments,
       count(DISTINCT s.customer_code) AS distinct_customers,
       count(DISTINCT (s.customer_code, s.ship_to_code))
           FILTER (WHERE s.ship_to_code IS NOT NULL) AS known_destinations
FROM affected a
LEFT JOIN mes.shipment_units su ON su.plant_id = a.plant_id AND su.unit_id = a.unit_id
LEFT JOIN mes.shipments s ON s.plant_id = su.plant_id AND s.shipment_id = su.shipment_id
WHERE a.item_type = 'FG';
