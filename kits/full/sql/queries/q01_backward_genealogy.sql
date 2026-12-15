-- ==============================================================================
-- [Full Query 01] Backward Genealogy (Finished Serial -> All Sub-Parts & Lots)
-- Example: psql -v plant_id=10 -v serial_no=FG-20261215-000123 -f q01_backward_genealogy.sql
-- ==============================================================================
\if :{?plant_id}
\else
\set plant_id 10
\endif
\if :{?serial_no}
\else
\set serial_no 'FG-20261215-000123'
\endif

WITH RECURSIVE bom_tree (
    root_unit_id,
    parent_unit_id,
    child_unit_id,
    child_lot_id,
    node_key,
    bom_position,
    consumed_qty,
    link_status,
    mounted_at,
    unmounted_at,
    depth
) AS (
    SELECT
        u.unit_id,
        g.parent_unit_id,
        g.child_unit_id,
        g.child_lot_id,
        COALESCE(g.child_unit_id, g.child_lot_id),
        g.bom_position,
        g.consumed_qty,
        g.link_status,
        g.mounted_at,
        g.unmounted_at,
        1
    FROM mes.serialized_units u
    JOIN trace.unit_genealogy g ON g.parent_unit_id = u.unit_id
    WHERE u.plant_id = :plant_id
      AND u.serial_no = :'serial_no'

    UNION ALL

    SELECT
        bt.root_unit_id,
        g.parent_unit_id,
        g.child_unit_id,
        g.child_lot_id,
        COALESCE(g.child_unit_id, g.child_lot_id),
        g.bom_position,
        g.consumed_qty,
        g.link_status,
        g.mounted_at,
        g.unmounted_at,
        bt.depth + 1
    FROM bom_tree bt
    JOIN trace.unit_genealogy g ON g.parent_unit_id = bt.child_unit_id
    WHERE bt.child_unit_id IS NOT NULL
      AND bt.depth < 20
)
CYCLE node_key SET is_cycle USING trace_path
SELECT
    bt.depth,
    bt.bom_position,
    bt.link_status,
    cu.serial_no                           AS child_serial_no,
    COALESCE(ci.item_code, li.item_code)   AS component_item_code,
    COALESCE(ci.item_name, li.item_name)   AS component_item_name,
    COALESCE(ci.risk_class, li.risk_class) AS risk_class,
    ml.lot_no                              AS internal_lot_no,
    ml.supplier_code,
    ml.supplier_lot_no,
    bt.consumed_qty,
    bt.mounted_at,
    bt.unmounted_at
FROM bom_tree bt
LEFT JOIN mes.serialized_units cu ON cu.unit_id = bt.child_unit_id
LEFT JOIN master.items ci         ON ci.item_id = cu.item_id
LEFT JOIN mes.material_lots ml    ON ml.lot_id = COALESCE(bt.child_lot_id, cu.lot_id)
LEFT JOIN master.items li         ON li.item_id = ml.item_id
WHERE NOT bt.is_cycle
ORDER BY bt.trace_path;
