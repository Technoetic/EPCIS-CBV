# Primary Technical & Regulatory References

`pg-traceability`의 스키마, SQL 함수, 24개 통제 항목(`T01`–`T24`), 운영 설정 템플릿은 아래 1차 공식 문서·표준을 근거로 작성되었습니다.

## PostgreSQL 17 Official Documentation
- PostgreSQL 17 Documentation — Partitioning, `pg_partition_tree()`, Autovacuum on partitioned tables: <https://www.postgresql.org/docs/17/ddl-partitioning.html>
- PostgreSQL 17 Documentation — Row Security Policies (`ENABLE`/`FORCE ROW LEVEL SECURITY`, `current_setting`): <https://www.postgresql.org/docs/17/ddl-rowsecurity.html>
- PostgreSQL 17 Documentation — `WITH` Queries (`CYCLE`, `SEARCH`, recursive CTE rules): <https://www.postgresql.org/docs/17/queries-with.html>
- PostgreSQL 17 Documentation — `btree_gist` & Exclusion Constraints (`EXCLUDE USING gist`): <https://www.postgresql.org/docs/17/btree-gist.html>
- PostgreSQL 17 Documentation — `SECURITY DEFINER` Function Hardening (`search_path`, `REVOKE EXECUTE FROM PUBLIC`): <https://www.postgresql.org/docs/17/sql-createfunction.html>
- PostgreSQL 17 Documentation — `pg_stat_io` & `pg_stat_checkpointer` views: <https://www.postgresql.org/docs/17/monitoring-stats.html>
- PostgreSQL 17 Documentation — `transaction_timeout`, `summarize_wal`, `io_combine_limit`, `BUILTIN_LOCALE`: <https://www.postgresql.org/docs/17/release-17.html>
- PostgreSQL 17 Documentation — `initdb --data-checksums` & `pg_hba.conf` (`hostssl`, `scram-sha-256`): <https://www.postgresql.org/docs/17/auth-pg-hba-conf.html>
- PostgreSQL 17 Documentation — Advisory Locks (`pg_advisory_xact_lock`): <https://www.postgresql.org/docs/17/explicit-locking.html>

## Extensions, HA, Pooling, Backup & Monitoring
- `pg_partman` 5.x (`create_parent`, `p_type => 'range'`, `inherit_privileges`, `show_partitions`): <https://github.com/pgpartman/pg_partman>
- PgBouncer 1.26.1+ (CVE-2026-107350 security fix, `auth_query`, transaction pooling): <https://www.pgbouncer.org/config.html>
- Patroni 4.x (DCS parameters, `postgresql.pg_hba`, `basebackup` `waldir`): <https://patroni.readthedocs.io/>
- pgBackRest (`compress-type=zst`, `repo1-retention-full`, `--archive-mode=off`): <https://pgbackrest.org/configuration.html>
- Keepalived (`vrrp_instance`, `auth_pass` 8-char limit): <https://www.keepalived.org/manpage.html>
- Prometheus `postgres_exporter` (`--datasource.uri` CLI flags, `pg_replication_lag_seconds`): <https://github.com/prometheus-community/postgres_exporter>
- `psycopg` 3 (`set_config`, `COPY`, `connect_timeout`): <https://www.psycopg.org/psycopg3/docs/>
- SQLite WAL Mode (`journal_mode=WAL`, `busy_timeout`, `BEGIN IMMEDIATE`): <https://www.sqlite.org/wal.html>

## Manufacturing & Traceability Standards
- **RFC 9562** — Universally Unique IDentifiers (UUIDv7 bit layout): <https://www.rfc-editor.org/rfc/rfc9562>
- **GS1 General Specifications** — Application Identifiers (AI 01/10/11/17/21, FNC1/GS, `DD=00` month-end rule & 50-year pivot): <https://ref.gs1.org/standards/genspecs/>
- **ISA-95 / IEC 62264** — Enterprise-Control System Integration (Equipment Hierarchy & Production Operations)
- **IATF 16949 / AIAG CQI-28** — Automotive Traceability & Containment Requirements
- **ISO 13485 & FDA 21 CFR Part 11** — Medical Device Traceability, ALCOA+ Data Integrity, Electronic Signatures (§11.50)
- **EU Battery Regulation (EU) 2023/1542** — Digital Battery Passport & Long-term Retention Context
