-- Full profile. Offline EPCIS 2.0 TransformationEvent subset. No network or
-- JSON-LD resolution. Run a GS1 schema validator before exchanging documents.
SET ROLE trace_owner;

CREATE OR REPLACE FUNCTION trace.epcis_instant(value text)
RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
BEGIN
    IF value IS NULL OR value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,6})?(Z|[+-]((0[0-9]|1[0-3]):[0-5][0-9]|14:00))$' THEN
        RAISE EXCEPTION 'Expected a timestamp with explicit zone, up to microsecond precision'
            USING ERRCODE = '22023';
    END IF;
    RETURN value::timestamptz;
END;
$$;

CREATE OR REPLACE FUNCTION trace.epcis_uri(value text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(octet_length(value) <= 1000 AND
        value COLLATE "C" ~ '^[A-Za-z][A-Za-z0-9+.-]*:[^[:space:]<>"]+$', false)
$$;

-- p_bindings maps each class URI to a local lot UUID, each instance URI to a
-- local unit UUID. Both lists can occur on either side of a transformation.
-- The caller can neither create master data nor update event rows directly.
CREATE OR REPLACE FUNCTION trace.capture_transformations(p_plant int, p_doc jsonb, p_bindings jsonb)
RETURNS TABLE (inserted int, replayed int, declared int)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    ev jsonb;
    err jsonb;
    stored trace.epcis_events%ROWTYPE;
    instant timestamptz;
    eid text;
    direction text;
    item record;
    uri text;
    material uuid;
    lot uuid;
    unit uuid;
    amount numeric;
    code text;
    corrected text;
    is_new boolean;
    attach boolean;
    seen int;
    e_list jsonb := p_doc #> '{epcisBody,eventList}';
    pinned constant text := 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld';
    context_uri constant text := 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld';
BEGIN
    IF p_plant IS NULL OR p_plant IS DISTINCT FROM nullif(current_setting('app.plant_id', true), '')::int THEN
        RAISE EXCEPTION 'EPCIS plant scope mismatch' USING ERRCODE = '42501';
    END IF;
    IF p_doc->>'type' IS DISTINCT FROM 'EPCISDocument'
       OR p_doc->'schemaVersion' IS DISTINCT FROM '"2.0"'::jsonb
       OR NOT coalesce(p_doc->'@context' IN (to_jsonb(context_uri), jsonb_build_array(context_uri),
           to_jsonb(pinned), jsonb_build_array(pinned)), false)
       OR jsonb_typeof(e_list) IS DISTINCT FROM 'array'
       OR jsonb_typeof(p_bindings) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'Expected EPCIS 2.0 document, standard context, eventList and URI map'
            USING ERRCODE = '22023';
    END IF;
    PERFORM trace.epcis_instant(p_doc->>'creationDate');
    IF jsonb_array_length(e_list) NOT BETWEEN 1 AND 1000 THEN
        RAISE EXCEPTION 'Capture 1..1000 events at a time' USING ERRCODE = '22023';
    END IF;
    -- Protect URI mapping and one-way corrections across concurrent imports.
    PERFORM pg_advisory_xact_lock(1162888019, p_plant);
    inserted := 0;
    replayed := 0;
    declared := 0;
    FOR ev IN SELECT value FROM jsonb_array_elements(e_list) LOOP
        eid := ev->>'eventID';
        IF ev->>'type' IS DISTINCT FROM 'TransformationEvent'
           OR NOT trace.epcis_uri(eid) OR ev ? '@context' OR ev ? 'action'
           OR (ev ? 'transformationID' AND NOT trace.epcis_uri(ev->>'transformationID'))
           OR NOT coalesce(ev->>'eventTimeZoneOffset' ~ '^[+-]((0[0-9]|1[0-3]):[0-5][0-9]|14:00)$', false) THEN
            RAISE EXCEPTION 'Unsupported transformation, eventID or offset' USING ERRCODE = '22023';
        END IF;
        instant := trace.epcis_instant(ev->>'eventTime');
        err := ev->'errorDeclaration';
        IF err IS NOT NULL THEN
            IF jsonb_typeof(err) <> 'object'
               OR trace.epcis_instant(err->>'declarationTime') < instant
               OR (err ? 'correctiveEventIDs' AND jsonb_typeof(err->'correctiveEventIDs') <> 'array') THEN
                RAISE EXCEPTION 'Invalid error declaration' USING ERRCODE = '22023';
            END IF;
        END IF;
        SELECT * INTO stored FROM trace.epcis_events e
        WHERE e.plant_id = p_plant AND e.event_id = eid;
        is_new := NOT FOUND;
        IF is_new THEN
            INSERT INTO trace.epcis_events(plant_id,event_id,event_at,body)
            VALUES (p_plant,eid,instant,ev - 'errorDeclaration') RETURNING * INTO stored;
            inserted := inserted + 1;
        ELSIF stored.prefixes <> '{}' OR stored.body - 'recordTime' IS DISTINCT FROM
              (ev - ARRAY['errorDeclaration','recordTime']) THEN
            RAISE EXCEPTION 'EPCIS eventID reused with different body' USING ERRCODE = '23505';
        END IF;

        -- A general capture may have recorded this event without creating
        -- MES master data. Bind only when the operator explicitly supplies it.
        attach := is_new OR NOT EXISTS (SELECT FROM trace.epcis_materials m
            WHERE m.plant_id = p_plant AND m.node_id = stored.node_id);
        FOREACH direction IN ARRAY ARRAY['input','output'] LOOP
            seen := 0;
            FOR item IN
                SELECT false AS is_class, value AS material
                FROM jsonb_array_elements(ev->(direction || 'EPCList'))
                UNION ALL
                SELECT true, value FROM jsonb_array_elements(ev->(direction || 'QuantityList'))
            LOOP
                seen := seen + 1;
                lot := NULL;
                unit := NULL;
                IF item.is_class THEN
                    uri := item.material->>'epcClass';
                    IF jsonb_typeof(item.material->'quantity') IS DISTINCT FROM 'number'
                       OR (item.material ? 'uom' AND jsonb_typeof(item.material->'uom') <> 'string')
                       OR (item.material - ARRAY['epcClass','quantity','uom']) <> '{}'::jsonb THEN
                        RAISE EXCEPTION 'Expected epcClass, quantity and optional uom' USING ERRCODE = '22023';
                    END IF;
                    amount := (item.material->>'quantity')::numeric;
                    code := coalesce(item.material->>'uom','EA');
                ELSE
                    uri := item.material #>> '{}';
                    amount := 1;
                    code := 'EA';
                END IF;
                IF NOT trace.epcis_uri(uri) OR amount <= 0 OR code COLLATE "C" !~ '^[A-Z0-9]{2,3}$'
                   OR jsonb_typeof(p_bindings->uri) IS DISTINCT FROM 'string' THEN
                    RAISE EXCEPTION 'Invalid quantity, unit or unmapped EPC' USING ERRCODE = '22023';
                END IF;
                material := (p_bindings->>uri)::uuid;
                IF item.is_class THEN
                    SELECT lot_id INTO lot FROM mes.material_lots
                    WHERE plant_id = p_plant AND lot_id = material;
                ELSE
                    SELECT unit_id INTO unit FROM mes.serialized_units
                    WHERE plant_id = p_plant AND unit_id = material;
                END IF;
                IF lot IS NULL AND unit IS NULL THEN
                    RAISE EXCEPTION 'Missing local material in this plant or incorrect EPC kind' USING ERRCODE = '23503';
                END IF;
                IF EXISTS (
                    SELECT 1 FROM trace.epcis_materials m
                    WHERE m.plant_id = p_plant AND m.epc = uri
                      AND (m.lot_id, m.unit_id) IS DISTINCT FROM (lot, unit)
                ) THEN
                    RAISE EXCEPTION 'Cannot remap a known EPC to another material' USING ERRCODE = '23505';
                END IF;
                IF attach THEN
                    IF EXISTS (SELECT 1 FROM trace.epcis_materials m
                               WHERE m.plant_id = p_plant AND m.node_id = stored.node_id
                                 AND (m.lot_id = lot OR m.unit_id = unit)) THEN
                        RAISE EXCEPTION 'Duplicate or self-referencing material in transformation'
                            USING ERRCODE = '22023';
                    END IF;
                    INSERT INTO trace.epcis_materials(plant_id,node_id,side,epc,lot_id,unit_id,quantity,uom)
                    VALUES (p_plant,stored.node_id,direction,uri,lot,unit,amount,code);
                END IF;
            END LOOP;
            IF seen = 0 THEN
                RAISE EXCEPTION 'Complete transformation needs both input and output' USING ERRCODE = '22023';
            END IF;
        END LOOP;
        IF err IS NOT NULL AND stored.declaration IS NULL THEN
            UPDATE trace.epcis_events SET declaration = err
            WHERE plant_id = p_plant AND node_id = stored.node_id;
            declared := declared + 1;
        ELSIF err IS NOT NULL AND err IS DISTINCT FROM stored.declaration THEN
            RAISE EXCEPTION 'Cannot overwrite an existing declaration' USING ERRCODE = '23505';
        ELSIF NOT is_new THEN
            replayed := replayed + 1;
        END IF;
    END LOOP;

    -- Resolve references after the whole document, regardless of event order.
    FOR ev IN SELECT value FROM jsonb_array_elements(e_list) LOOP
        FOR corrected IN SELECT value FROM jsonb_array_elements_text(
            ev #> '{errorDeclaration,correctiveEventIDs}') LOOP
            IF NOT trace.epcis_uri(corrected) OR corrected = ev->>'eventID'
               OR NOT EXISTS (SELECT 1 FROM trace.epcis_events
                              WHERE plant_id = p_plant AND event_id = corrected) THEN
                RAISE EXCEPTION 'Missing or self-referencing corrective event' USING ERRCODE = '23503';
            END IF;
        END LOOP;
    END LOOP;
    IF declared > 0 AND EXISTS (
        WITH RECURSIVE corrections(eid) AS (
            SELECT (value->>'eventID') COLLATE "C" FROM jsonb_array_elements(e_list)
            UNION ALL
            SELECT ref.value COLLATE "C"
            FROM corrections c
            JOIN trace.epcis_events e ON e.plant_id = p_plant AND e.event_id = c.eid
            CROSS JOIN LATERAL jsonb_array_elements_text(e.declaration->'correctiveEventIDs') ref
        )
        CYCLE eid SET looped USING path
        SELECT 1 FROM corrections WHERE looped
    ) THEN
        RAISE EXCEPTION 'Cyclic corrective events' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
        SELECT 1 FROM trace.epcis_events e
        WHERE e.plant_id = p_plant AND e.declaration IS NULL AND e.body ? 'transformationID'
          AND EXISTS (SELECT FROM trace.epcis_materials m WHERE m.plant_id = p_plant AND m.node_id = e.node_id)
          AND e.body->>'transformationID' IN (
              SELECT value->>'transformationID' FROM jsonb_array_elements(e_list))
        GROUP BY e.body->>'transformationID' HAVING count(*) > 1
    ) THEN
        RAISE EXCEPTION 'Use one complete live event per transformationID in this profile'
            USING ERRCODE = '22023';
    END IF;
    RETURN NEXT;
END;
$$;
REVOKE EXECUTE ON FUNCTION trace.capture_transformations(int,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trace.capture_transformations(int,jsonb,jsonb) TO mes_app_rw;

-- Rebuild a new envelope. Preserve individual events, units and declarations,
-- including invalidated events, so recipients can reconstruct the effective set.
CREATE OR REPLACE FUNCTION trace.export_transformations(p_plant int)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        '@context', 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld',
        'type', 'EPCISDocument', 'schemaVersion', '2.0',
        'creationDate', to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'epcisBody', jsonb_build_object('eventList', coalesce(jsonb_agg(
            CASE WHEN declaration IS NULL THEN body
                 ELSE body || jsonb_build_object('errorDeclaration', declaration) END
            ORDER BY event_at, event_id), '[]'::jsonb))
    )
    FROM trace.epcis_events e WHERE e.plant_id = p_plant
      AND EXISTS (SELECT FROM trace.epcis_materials m WHERE m.plant_id = p_plant AND m.node_id = e.node_id)
$$;

RESET ROLE;
