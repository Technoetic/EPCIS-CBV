-- Upgrade the stock v0.2.0 Full kit as installation administrator.
-- First rehearse on a restored copy. Pause writers and back up the database.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE trace.epcis_events, trace.epcis_materials IN ACCESS EXCLUSIVE MODE;
DO $check$
BEGIN
    IF to_regprocedure('trace.capture_transformations(integer,jsonb,jsonb)') IS NULL
       OR EXISTS (SELECT FROM pg_attribute WHERE attrelid='trace.epcis_events'::regclass
                  AND attname='recorded_at' AND NOT attisdropped) THEN
        RAISE EXCEPTION 'Upgrade already applied or incompatible target schema';
    END IF;
END $check$;

\ir ../sql/03_epcis_store.sql
\ir ../sql/03_epcis.sql
\ir ../sql/03_epcis_capture.sql
\ir ../sql/03_epcis_query.sql
COMMIT;
