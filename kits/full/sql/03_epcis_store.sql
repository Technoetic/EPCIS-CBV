-- Shared by fresh installs and both upgrade scripts. The migration records
-- the first known local visibility of a legacy row, never an invented scan.
SET ROLE trace_owner;

ALTER TABLE trace.epcis_events
    ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    ADD COLUMN declared_at timestamptz,
    ADD COLUMN migrated boolean NOT NULL DEFAULT true,
    ADD COLUMN prefixes jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(prefixes) = 'object');

ALTER TABLE trace.epcis_events
    ALTER COLUMN recorded_at SET DEFAULT clock_timestamp(),
    ALTER COLUMN migrated SET DEFAULT false;

-- ALTER TABLE above is metadata-only. With FORCE RLS the installation
-- administrator, not the application owner, must backfill across plants.
RESET ROLE;
UPDATE trace.epcis_events SET declared_at = recorded_at WHERE declaration IS NOT NULL;
SET ROLE trace_owner;

ALTER TABLE trace.epcis_events ADD CONSTRAINT epcis_declaration_clock
    CHECK ((declaration IS NULL) = (declared_at IS NULL));
CREATE INDEX epcis_event_time ON trace.epcis_events (plant_id, event_at, event_id);
CREATE INDEX epcis_record_time ON trace.epcis_events (plant_id, recorded_at);
CREATE INDEX epcis_declaration_time ON trace.epcis_events (plant_id, declared_at) WHERE declared_at IS NOT NULL;
CREATE INDEX epcis_type_step ON trace.epcis_events (plant_id, (body->>'type'), (body->>'bizStep'));
CREATE INDEX epcis_body ON trace.epcis_events USING gin (body jsonb_path_ops);

-- The legacy adapter and the general capture path use the same plant/ID
-- namespace. An accepted assertion can acquire one declaration only.
CREATE FUNCTION trace.epcis_seal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF OLD.declaration IS NOT NULL OR NEW.declaration IS NULL
       OR to_jsonb(OLD) - 'declaration' IS DISTINCT FROM to_jsonb(NEW) - 'declaration' THEN
        RAISE EXCEPTION 'EPCIS assertions are immutable' USING ERRCODE = '23505';
    END IF;
    NEW.declared_at := clock_timestamp();
    RETURN NEW;
END;
$$;

CREATE TRIGGER epcis_seal BEFORE UPDATE ON trace.epcis_events
    FOR EACH ROW EXECUTE FUNCTION trace.epcis_seal();

-- Expose the corrective link separately for reconciliation and finite walks.
CREATE VIEW trace.epcis_corrections WITH (security_invoker=true) AS
SELECT e.plant_id,e.event_id,ref.value COLLATE "C" AS corrective_id
FROM trace.epcis_events e
CROSS JOIN LATERAL jsonb_array_elements_text(e.declaration->'correctiveEventIDs') ref;
GRANT SELECT ON trace.epcis_corrections TO mes_app_rw, qa_recall_ro;

RESET ROLE;
