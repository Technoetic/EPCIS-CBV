-- Empty Full database, native partitions. The synthetic seed is deliberately separate.
\set ON_ERROR_STOP on
BEGIN;
\ir sql/00_database_roles.sql
\ir sql/01_schema_core.sql
\ir sql/02_partitions_native.sql
\ir sql/02_integrity.sql
\ir sql/03_functions.sql
\ir sql/03_flow.sql
\ir sql/03_epcis_store.sql
\ir sql/03_epcis.sql
\ir sql/03_epcis_capture.sql
\ir sql/03_epcis_query.sql
\ir sql/04_audit_ledger.sql
\ir sql/05_rls_and_grants.sql
\ir sql/06_autovacuum.sql
ALTER TABLE master.items VALIDATE CONSTRAINT ck_items_gtin14_check_digit;
COMMIT;
