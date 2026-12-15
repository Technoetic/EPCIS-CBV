-- ==============================================================================
-- [PG 17 Full Kit 00] Roles, Per-Role Guardrails, Schemas & Required Extensions
-- Target: PostgreSQL 17 (17.x latest security patch)
-- Run as: postgres superuser inside target database (e.g. mes_traceability)
--
-- Database creation example (portable PG 17 builtin C.UTF-8 locale):
--   CREATE DATABASE mes_traceability
--     ENCODING = 'UTF8'
--     LOCALE_PROVIDER = builtin
--     BUILTIN_LOCALE = 'C.UTF-8'
--     LOCALE = 'C'
--     TEMPLATE = template0;
--
-- IMPORTANT: Replace placeholder passwords via secret manager / \password before
--            production deployment. Never commit real credentials.
-- ==============================================================================

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trace_owner') THEN
        CREATE ROLE trace_owner NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trace_auditor') THEN
        CREATE ROLE trace_auditor NOLOGIN;
    END IF;
    -- Dedicated internal NOLOGIN role for PG 17 calibration RI trigger checks under FORCE RLS
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trace_ri_guard') THEN
        CREATE ROLE trace_ri_guard NOLOGIN BYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'partman_maintainer') THEN
        CREATE ROLE partman_maintainer LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mes_app_rw') THEN
        CREATE ROLE mes_app_rw LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'edge_ingest_rw') THEN
        CREATE ROLE edge_ingest_rw LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qa_recall_ro') THEN
        CREATE ROLE qa_recall_ro LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgbouncer_auth') THEN
        CREATE ROLE pgbouncer_auth LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres_exporter') THEN
        CREATE ROLE postgres_exporter LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telemetry_ingest') THEN
        CREATE ROLE telemetry_ingest LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgbouncer_admin') THEN
        CREATE ROLE pgbouncer_admin LOGIN;
    END IF;
END $$;

-- Per-role timeouts & memory limits (PG 17 docs advise role-level settings, not global postgresql.conf)
ALTER ROLE mes_app_rw       SET statement_timeout = '10s';
ALTER ROLE mes_app_rw       SET lock_timeout = '3s';
ALTER ROLE mes_app_rw       SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE mes_app_rw       SET transaction_timeout = '5min';

ALTER ROLE edge_ingest_rw   SET statement_timeout = '60s';
ALTER ROLE edge_ingest_rw   SET lock_timeout = '5s';
ALTER ROLE edge_ingest_rw   SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE edge_ingest_rw   SET transaction_timeout = '5min';

-- Non-critical high-frequency sensor stream only (never disable global synchronous_commit)
ALTER ROLE telemetry_ingest SET synchronous_commit = 'local';

-- QA recall role: high work_mem & read-only default (routed to read replica via HAProxy :5001)
ALTER ROLE qa_recall_ro     SET work_mem = '256MB';
ALTER ROLE qa_recall_ro     SET statement_timeout = '5min';
ALTER ROLE qa_recall_ro     SET default_transaction_read_only = on;

-- Monitoring role
GRANT pg_monitor TO postgres_exporter;

-- pg_partman 5.5+ requires partman_maintainer to inherit parent table owner privileges
GRANT trace_owner TO partman_maintainer;

-- Dedicated schemas
CREATE SCHEMA IF NOT EXISTS master  AUTHORIZATION trace_owner;
CREATE SCHEMA IF NOT EXISTS mes     AUTHORIZATION trace_owner;
CREATE SCHEMA IF NOT EXISTS trace   AUTHORIZATION trace_owner;
CREATE SCHEMA IF NOT EXISTS audit   AUTHORIZATION trace_owner;
CREATE SCHEMA IF NOT EXISTS archive AUTHORIZATION trace_owner;
CREATE SCHEMA IF NOT EXISTS partman AUTHORIZATION partman_maintainer;

-- Required contrib extensions (included in PostgreSQL 17 server/contrib)
CREATE EXTENSION IF NOT EXISTS btree_gist;         -- GiST exclusion for calibration windows
CREATE EXTENSION IF NOT EXISTS pgcrypto;           -- SHA-256 hash chain & RFC 9562 UUIDv7 bytes
CREATE EXTENSION IF NOT EXISTS pg_stat_statements; -- Query latency monitoring
CREATE EXTENSION IF NOT EXISTS pgstattuple;        -- pgstatindex / pgstatginindex bloat inspection

-- Optional production extensions (install postgresql-17-pgaudit / postgresql-17-partman first):
-- CREATE EXTENSION IF NOT EXISTS pgaudit;
-- CREATE EXTENSION IF NOT EXISTS pg_partman SCHEMA partman;

GRANT USAGE, CREATE ON SCHEMA trace, archive TO partman_maintainer;
GRANT ALL ON SCHEMA partman TO partman_maintainer;

-- PostgreSQL 17 RFC 9562 UUIDv7 generator (48-bit Unix ms + version 7 + variant 10xx + 74 random bits)
-- Placed in trace schema so it never collides with PG 18 pg_catalog.uuidv7() during future upgrades.
SET ROLE trace_owner;

CREATE OR REPLACE FUNCTION trace.uuidv7()
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_ts_ms BIGINT := FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    v_bytes BYTEA  := decode(lpad(to_hex(v_ts_ms), 12, '0'), 'hex') || public.gen_random_bytes(10);
BEGIN
    v_bytes := set_byte(v_bytes, 6, (get_byte(v_bytes, 6) & 15) | 112); -- Version 7 (0111xxxx)
    v_bytes := set_byte(v_bytes, 8, (get_byte(v_bytes, 8) & 63) | 128); -- Variant   (10xxxxxx)
    RETURN encode(v_bytes, 'hex')::uuid;
END;
$$;

RESET ROLE;

GRANT USAGE ON SCHEMA trace TO mes_app_rw, edge_ingest_rw, qa_recall_ro;
GRANT EXECUTE ON FUNCTION trace.uuidv7() TO mes_app_rw, edge_ingest_rw, qa_recall_ro;
