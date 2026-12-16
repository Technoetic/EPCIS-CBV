-- Typed arcs in material-flow direction. U = unit, L = lot, X = transformation.
-- A lot split and serial assignment are permanent facts. A mount has a [start,end)
-- interval. A corrected EPCIS document changes the effective graph, not raw history.
SET ROLE trace_owner;

CREATE OR REPLACE VIEW trace.flow_edges WITH (security_invoker = true) AS
SELECT c.plant_id, 'L'::text AS src_type, c.parent_lot_id AS src_id,
       'L'::text AS dst_type, c.lot_id AS dst_id, 'LOT_SPLIT'::text AS position_code,
       NULL::numeric AS qty, c.uom::text AS uom, 'PERMANENT'::text AS state,
       NULL::timestamptz AS started_at, NULL::timestamptz AS ended_at, NULL::text AS event_id
FROM mes.material_lots c
JOIN mes.material_lots p ON p.plant_id = c.plant_id AND p.lot_id = c.parent_lot_id
UNION ALL
SELECT u.plant_id, 'L', ml.lot_id, 'U', u.unit_id, 'SERIAL_LOT', NULL, ml.uom,
       'PERMANENT', NULL, NULL, NULL
FROM mes.serialized_units u
JOIN mes.material_lots ml ON ml.plant_id = u.plant_id AND ml.lot_id = u.lot_id
UNION ALL
-- Keep the indexed IDs directly visible to the recursive join in both directions.
SELECT g.plant_id, 'U', g.child_unit_id, 'U', g.parent_unit_id, g.bom_position,
       g.consumed_qty, 'EA', g.link_status, g.mounted_at, g.unmounted_at, NULL
FROM trace.unit_genealogy g
JOIN mes.serialized_units p ON p.plant_id = g.plant_id AND p.unit_id = g.parent_unit_id
JOIN mes.serialized_units cu ON cu.plant_id = g.plant_id AND cu.unit_id = g.child_unit_id
UNION ALL
SELECT g.plant_id, 'L', g.child_lot_id, 'U', g.parent_unit_id, g.bom_position,
       g.consumed_qty, ml.uom, g.link_status, g.mounted_at, g.unmounted_at, NULL
FROM trace.unit_genealogy g
JOIN mes.serialized_units p ON p.plant_id = g.plant_id AND p.unit_id = g.parent_unit_id
JOIN mes.material_lots ml ON ml.plant_id = g.plant_id AND ml.lot_id = g.child_lot_id
UNION ALL
SELECT e.plant_id,
       CASE WHEN m.side = 'input' THEN v.kind ELSE 'X' END,
       CASE WHEN m.side = 'input' THEN v.id ELSE e.node_id END,
       CASE WHEN m.side = 'output' THEN v.kind ELSE 'X' END,
       CASE WHEN m.side = 'output' THEN v.id ELSE e.node_id END,
       'EPCIS_' || upper(m.side), m.quantity, m.uom, 'TRANSFORM', e.event_at, NULL, e.event_id
FROM trace.epcis_events e
JOIN trace.epcis_materials m USING (plant_id, node_id)
CROSS JOIN LATERAL (SELECT CASE WHEN m.lot_id IS NULL THEN 'U' ELSE 'L' END,
                           coalesce(m.unit_id, m.lot_id)) AS v(kind,id)
WHERE e.declaration IS NULL;

-- Supply either a supplier lot number or an internal UUID. When suppliers or
-- items reuse a number, a caller must select the intended root before a hold.
CREATE OR REPLACE FUNCTION trace.recall_root(
    p_plant int, p_lot_no text, p_supplier text DEFAULT NULL,
    p_item text DEFAULT NULL, p_lot_id uuid DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_roots uuid[];
BEGIN
    IF nullif(p_lot_no,'') IS NULL AND p_lot_id IS NULL THEN
        RAISE EXCEPTION 'Provide a supplier lot number or an exact root lot ID'
            USING ERRCODE = '22023';
    END IF;
    SELECT array_agg(lot_id) INTO v_roots
    FROM (
        SELECT ml.lot_id FROM mes.material_lots ml
        JOIN master.items i ON i.item_id = ml.item_id
        WHERE ml.plant_id = p_plant
          AND (nullif(p_lot_no,'') IS NULL OR ml.supplier_lot_no = p_lot_no)
          AND (nullif(p_supplier,'') IS NULL OR ml.supplier_code = p_supplier)
          AND (nullif(p_item,'') IS NULL OR i.item_code = p_item)
          AND (p_lot_id IS NULL OR ml.lot_id = p_lot_id)
        LIMIT 2
    ) roots;
    IF cardinality(v_roots) > 1 THEN
        RAISE EXCEPTION 'Ambiguous supplier lot. Specify supplier_code, item_code or root_lot_id'
            USING ERRCODE = '21000', HINT = 'Use q09_lot_candidates.sql to inspect matching lots.';
    END IF;
    IF v_roots IS NULL THEN
        RAISE EXCEPTION 'No matching source lot in the current plant scope' USING ERRCODE = 'P0002';
    END IF;
    RETURN v_roots[1];
END;
$$;

CREATE OR REPLACE FUNCTION trace.link_visible(
    p_state text, p_start timestamptz, p_end timestamptz, p_mode text, p_at timestamptz
) RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE
        WHEN p_mode = 'ever' THEN true
        WHEN p_mode = 'current' THEN p_state IN ('PERMANENT','TRANSFORM','MOUNTED') AND p_end IS NULL
        WHEN p_mode = 'as_of' THEN (p_start IS NULL OR p_start <= p_at) AND
            (p_at < p_end OR (p_end IS NULL AND p_state IN ('PERMANENT','TRANSFORM','MOUNTED')))
        ELSE false END
$$;

-- Only top-level units are eligible for propagated holds. This applies to
-- a finished good that is itself mounted into another product, too.
CREATE OR REPLACE FUNCTION trace.in_plant_target(
    p_plant int, p_unit uuid, p_status text, p_shipped_at timestamptz
) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT p_status <> 'SCRAPPED'
       AND NOT trace.shipment_recorded(p_plant, p_unit, p_status, p_shipped_at)
       AND NOT EXISTS (
           SELECT 1 FROM trace.flow_edges f
           WHERE f.plant_id = p_plant AND f.src_type = 'U' AND f.src_id = p_unit
             AND trace.link_visible(f.state, f.started_at, f.ended_at, 'current', NULL)
       )
$$;

-- Reachability only. UNION on a finite typed key terminates even for cycles and
-- reconverging paths. Never sum quantities over this set.
CREATE OR REPLACE FUNCTION trace.recall_nodes(
    p_plant int, p_root uuid, p_mode text DEFAULT 'ever', p_at timestamptz DEFAULT NULL
) RETURNS TABLE (node_type text, node_id uuid)
LANGUAGE plpgsql STABLE AS $$
BEGIN
    IF p_mode IS NULL OR p_mode NOT IN ('ever','current','as_of')
       OR (p_mode = 'as_of') <> (p_at IS NOT NULL) THEN
        RAISE EXCEPTION 'Use ever, current, or as_of with a timestamp' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY
    WITH RECURSIVE visited(kind, id) AS (
        SELECT 'L'::text, ml.lot_id
        FROM mes.material_lots ml WHERE ml.plant_id = p_plant AND ml.lot_id = p_root
        UNION
        SELECT f.dst_type, f.dst_id
        FROM visited v
        JOIN trace.flow_edges f ON f.plant_id = p_plant AND f.src_type = v.kind AND f.src_id = v.id
        WHERE trace.link_visible(f.state, f.started_at, f.ended_at, p_mode, p_at)
    )
    SELECT v.kind, v.id FROM visited v;
END;
$$;

RESET ROLE;
