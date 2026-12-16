-- A standard query includes both the assertion and its declaration.
-- Effective history is a separate application projection used for recalls.
SET ROLE trace_owner;

CREATE FUNCTION trace.epcis_utc(t timestamptz)
RETURNS text LANGUAGE sql STABLE STRICT PARALLEL SAFE AS $$
    SELECT to_char(t AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
$$;

CREATE VIEW trace.epcis_history WITH (security_invoker=true) AS
SELECT plant_id,event_id,event_at,recorded_at, false AS is_declaration, declaration IS NULL AS effective,
       migrated,prefixes,body || jsonb_build_object('recordTime',trace.epcis_utc(recorded_at)) AS event
FROM trace.epcis_events
UNION ALL
SELECT plant_id,event_id,event_at,declared_at,true,false,migrated,prefixes,
       body || jsonb_build_object('recordTime',trace.epcis_utc(declared_at),'errorDeclaration',declaration)
FROM trace.epcis_events WHERE declaration IS NOT NULL;

CREATE VIEW trace.epcis_effective WITH (security_invoker=true) AS
SELECT * FROM trace.epcis_history WHERE effective;

GRANT SELECT ON trace.epcis_history, trace.epcis_effective TO mes_app_rw, qa_recall_ro;

-- Exact URI matches only. MATCH_epc deliberately omits parent and
-- input/output IDs, as does MATCH_epcClass for transformation quantities.
CREATE FUNCTION trace.epcis_matches(ev jsonb, k text, wanted jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    actual jsonb;
    field text;
    allowed text[];
BEGIN
    IF k = 'EXISTS_errorDeclaration' THEN RETURN ev ? 'errorDeclaration'; END IF;
    IF k = 'EXISTS_sensorElementList' THEN RETURN ev ? 'sensorElementList'; END IF;
    IF k IN ('EQ_bizStep','EQ_disposition','EQ_errorReason') THEN
        actual := CASE WHEN k='EQ_errorReason' THEN ev #> '{errorDeclaration,reason}' ELSE ev->substr(k,4) END;
        IF actual IS NULL THEN RETURN false; END IF;
        field := CASE k WHEN 'EQ_bizStep' THEN 'BizStep' WHEN 'EQ_disposition' THEN 'Disp' ELSE 'ER' END;
        RETURN EXISTS (SELECT FROM jsonb_array_elements(wanted) t
            WHERE trace.epcis_term(field, t.value) = trace.epcis_term(field,actual));
    END IF;
    IF k IN ('MATCH_anyEPCClass','MATCH_epcClass','MATCH_inputEPCClass','MATCH_outputEPCClass') THEN
        allowed := CASE k
            WHEN 'MATCH_anyEPCClass' THEN ARRAY['quantityList','childQuantityList','inputQuantityList','outputQuantityList']
            WHEN 'MATCH_epcClass' THEN ARRAY['quantityList','childQuantityList']
            WHEN 'MATCH_inputEPCClass' THEN ARRAY['inputQuantityList']
            ELSE ARRAY['outputQuantityList'] END;
        RETURN EXISTS (SELECT FROM unnest(allowed) a,
            jsonb_array_elements(ev->a) x WHERE wanted ? (x.value->>'epcClass'));
    END IF;
    actual := CASE k
        WHEN 'eventType' THEN ev->'type'
        WHEN 'EQ_action' THEN ev->'action'
        WHEN 'EQ_eventID' THEN ev->'eventID'
        WHEN 'EQ_transformationID' THEN ev->'transformationID'
        WHEN 'EQ_readPoint' THEN ev #> '{readPoint,id}'
        WHEN 'EQ_bizLocation' THEN ev #> '{bizLocation,id}'
        WHEN 'EQ_correctiveEventID' THEN ev #> '{errorDeclaration,correctiveEventIDs}'
        WHEN 'MATCH_parentID' THEN ev->'parentID'
        WHEN 'MATCH_epc' THEN coalesce(ev->'epcList',ev->'childEPCs')
        WHEN 'MATCH_inputEPC' THEN ev->'inputEPCList'
        WHEN 'MATCH_outputEPC' THEN ev->'outputEPCList'
        WHEN 'MATCH_anyEPC' THEN jsonb_build_array(ev->'parentID') || coalesce(ev->'epcList','[]')
             || coalesce(ev->'childEPCs','[]') || coalesce(ev->'inputEPCList','[]') || coalesce(ev->'outputEPCList','[]')
    END;
    IF jsonb_typeof(actual) = 'array' THEN
        RETURN EXISTS (SELECT FROM jsonb_array_elements_text(actual) t WHERE wanted ? t.value);
    END IF;
    RETURN coalesce(wanted ? (actual #>> '{}'),false);
END;
$$;

CREATE FUNCTION trace.query_epcis(p_plant int, p_query jsonb DEFAULT '{}', p_effective boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    cond record;
    item jsonb;
    criteria jsonb := p_query - ARRAY['GE_eventTime','LT_eventTime','GE_recordTime','LT_recordTime'];
    min_event timestamptz := '-infinity';
    max_event timestamptz := 'infinity';
    min_record timestamptz := '-infinity';
    max_record timestamptz := 'infinity';
    rows_json jsonb;
    ctx jsonb := jsonb_build_array('https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld');
    ext jsonb;
BEGIN
    IF p_plant IS NULL OR p_plant IS DISTINCT FROM nullif(current_setting('app.plant_id',true),'')::int THEN
        RAISE EXCEPTION 'EPCIS plant scope mismatch' USING ERRCODE = '42501';
    END IF;
    IF p_effective IS NULL OR jsonb_typeof(p_query) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'Expected query object and projection' USING ERRCODE = '22023';
    END IF;
    IF p_query ? 'GE_eventTime' THEN min_event := trace.epcis_instant(p_query->>'GE_eventTime'); END IF;
    IF p_query ? 'LT_eventTime' THEN max_event := trace.epcis_instant(p_query->>'LT_eventTime'); END IF;
    IF p_query ? 'GE_recordTime' THEN min_record := trace.epcis_instant(p_query->>'GE_recordTime'); END IF;
    IF p_query ? 'LT_recordTime' THEN max_record := trace.epcis_instant(p_query->>'LT_recordTime'); END IF;
    FOR cond IN SELECT * FROM jsonb_each(criteria) LOOP
        IF cond.key IN ('EXISTS_sensorElementList','EXISTS_errorDeclaration') THEN
            IF jsonb_typeof(cond.value) <> 'number' OR cond.value::text !~ '^-?[0-9]+$' THEN
                RAISE EXCEPTION 'EXISTS requires integer flag' USING ERRCODE = '22023';
            END IF;
            CONTINUE;
        END IF;
        IF cond.key NOT IN ('eventType','EQ_action','EQ_eventID','EQ_bizStep','EQ_disposition','EQ_readPoint',
            'EQ_bizLocation','EQ_transformationID','EQ_correctiveEventID','EQ_errorReason','MATCH_parentID',
            'MATCH_epc','MATCH_anyEPC','MATCH_inputEPC','MATCH_outputEPC','MATCH_epcClass',
            'MATCH_anyEPCClass','MATCH_inputEPCClass','MATCH_outputEPCClass')
           OR jsonb_typeof(cond.value) <> 'array' OR jsonb_array_length(cond.value)=0 THEN
            RAISE EXCEPTION 'Unsupported query parameter or empty list' USING ERRCODE = '22023';
        END IF;
        FOR item IN SELECT value FROM jsonb_array_elements(cond.value) LOOP
            IF jsonb_typeof(item) <> 'string' THEN RAISE EXCEPTION 'Expected string' USING ERRCODE = '22023'; END IF;
            IF cond.key = 'eventType' THEN
                IF item #>> '{}' NOT IN ('ObjectEvent','AggregationEvent','AssociationEvent','TransactionEvent','TransformationEvent') THEN
                    RAISE EXCEPTION 'Unknown event type' USING ERRCODE = '22023';
                END IF;
            ELSIF cond.key = 'EQ_action' THEN
                IF item #>> '{}' NOT IN ('OBSERVE','ADD','DELETE') THEN RAISE EXCEPTION 'Invalid action' USING ERRCODE = '22023'; END IF;
            ELSIF cond.key IN ('EQ_bizStep','EQ_disposition','EQ_errorReason') THEN
                PERFORM trace.epcis_term(CASE cond.key WHEN 'EQ_bizStep' THEN 'BizStep' WHEN 'EQ_disposition' THEN 'Disp' ELSE 'ER' END,item);
            ELSIF NOT trace.epcis_identifier(item) OR (cond.key LIKE 'MATCH%' AND item #>> '{}' ~* '^urn:epc:(idpat|pat):') THEN
                RAISE EXCEPTION 'Expected exact query identifier' USING ERRCODE = '22023';
            END IF;
        END LOOP;
    END LOOP;

    WITH matches AS MATERIALIZED (
        SELECT event_at, event_id, is_declaration, event, prefixes
        FROM trace.epcis_history h
        WHERE plant_id=p_plant AND (NOT p_effective OR effective)
          AND event_at >= min_event AND event_at < max_event
          AND recorded_at >= min_record AND recorded_at < max_record
          AND NOT EXISTS (SELECT FROM jsonb_each(criteria) q
                          WHERE NOT trace.epcis_matches(h.event,q.key,q.value))
        LIMIT 10001
    )
    SELECT (SELECT coalesce(jsonb_agg(event ORDER BY event_at,event_id,is_declaration),'[]') FROM matches),
           (SELECT jsonb_object_agg(x.key,x.value) FROM matches m, jsonb_each(m.prefixes) x)
    INTO rows_json,ext;
    IF jsonb_array_length(rows_json) > 10000 THEN
        RAISE EXCEPTION 'Narrow the EPCIS query below 10001 results' USING ERRCODE = '54000';
    END IF;
    IF ext IS NOT NULL THEN ctx := ctx || jsonb_build_array(ext); END IF;
    RETURN jsonb_build_object('@context',ctx,'type','EPCISQueryDocument','schemaVersion','2.0',
        'creationDate',trace.epcis_utc(statement_timestamp()),
        'epcisBody',jsonb_build_object('queryResults',jsonb_build_object('queryName','SimpleEventQuery',
            'resultsBody',jsonb_build_object('eventList',rows_json))));
END;
$$;

CREATE FUNCTION trace.export_epcis(p_plant int, p_effective boolean DEFAULT false)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp AS $$
    SELECT doc || jsonb_build_object('type','EPCISDocument',
        'epcisBody',doc #> '{epcisBody,queryResults,resultsBody}')
    FROM (SELECT trace.query_epcis(p_plant,'{}',p_effective) AS doc) s
$$;

REVOKE EXECUTE ON FUNCTION trace.query_epcis(int,jsonb,boolean), trace.export_epcis(int,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trace.query_epcis(int,jsonb,boolean), trace.export_epcis(int,boolean) TO mes_app_rw,qa_recall_ro;
RESET ROLE;
