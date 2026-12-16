-- [Full Query 08] Compare all historical exposure with the exact configuration
-- at each shipment and the latest recorded state. This does not narrow q02.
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
deliveries AS MATERIALIZED (
    SELECT a.unit_id, a.serial_no, a.item_code, s.customer_code,
           s.shipment_no, s.shipped_at
    FROM affected a
    JOIN mes.shipment_units su ON su.plant_id = a.plant_id AND su.unit_id = a.unit_id
    JOIN mes.shipments s ON s.plant_id = su.plant_id AND s.shipment_id = su.shipment_id
    WHERE a.item_type = 'FG'
), snapshots AS MATERIALIZED (
    SELECT times.shipped_at, n.node_id AS unit_id
    FROM (SELECT DISTINCT shipped_at FROM deliveries) times CROSS JOIN root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id, 'as_of', times.shipped_at) n
    WHERE n.node_type = 'U'
), installed AS (
    SELECT n.node_id AS unit_id FROM root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id, 'current') n
    WHERE n.node_type = 'U'
)
SELECT d.shipment_no, d.customer_code, d.item_code, d.serial_no, d.shipped_at,
       true AS ever_exposed, s.unit_id IS NOT NULL AS present_at_shipment,
       i.unit_id IS NOT NULL AS present_now
FROM deliveries d
LEFT JOIN snapshots s ON s.shipped_at = d.shipped_at AND s.unit_id = d.unit_id
LEFT JOIN installed i ON i.unit_id = d.unit_id
ORDER BY d.shipped_at, d.shipment_no, d.serial_no;
