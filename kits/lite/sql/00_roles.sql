-- ==============================================================================
-- [PG 17 Lite Kit 00] Minimal Roles & Privileges (Single-Site 3-Table Profile)
-- Target: PostgreSQL 17
-- Database creation example:
--   CREATE DATABASE trace_db OWNER trace_owner
--     ENCODING = 'UTF8' LOCALE_PROVIDER = builtin BUILTIN_LOCALE = 'C.UTF-8'
--     LOCALE = 'C' TEMPLATE = template0;
--   REVOKE ALL ON DATABASE trace_db FROM PUBLIC;
--   GRANT CONNECT ON DATABASE trace_db TO trace_writer, trace_reader;
-- ==============================================================================

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trace_owner') THEN
        CREATE ROLE trace_owner NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trace_writer') THEN
        CREATE ROLE trace_writer LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trace_reader') THEN
        CREATE ROLE trace_reader LOGIN;
    END IF;
END $$;

ALTER ROLE trace_writer SET statement_timeout = '15s';
ALTER ROLE trace_writer SET lock_timeout = '3s';
ALTER ROLE trace_writer SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE trace_writer SET transaction_timeout = '2min';

ALTER ROLE trace_reader SET statement_timeout = '2min';
ALTER ROLE trace_reader SET default_transaction_read_only = on;
