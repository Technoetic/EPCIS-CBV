# 24개 PostgreSQL 17 제조 부품 추적성 통제 항목 (`T01`–`T24`)

`pg-traceability`는 제조 현장 부품 추적성(Traceability) 구축·운영에서 실제 장애·보안 침해·데이터 무결성 결함으로 이어지는 **6개 분류 24개 항목**을 결정론적 정적 검사(`scripts/pg-trace.cjs check`)로 점검합니다.

모든 항목은 **PostgreSQL 17**을 기본 대상으로 하며, Full(14테이블)과 Lite(3테이블 + 보강 정정 뷰) 프로파일을 자동 판별하거나 `--profile`로 명시해 검증합니다.

---

## 1. PostgreSQL 17 코어·튜닝·접속 보안 (`T01`–`T04`)

| ID | 심각도 | 점검 내용 | 핵심 시정 기준 |
| :--- | :--- | :--- | :--- |
| `T01` | `blocking` | PostgreSQL 17 파라미터·SQL 호환성 (폐기 항목 및 PG 18 전용 구문 차단) | PG 16/17 제거 파라미터(`vacuum_defer_cleanup_age`, `old_snapshot_threshold`)와 PG 18 전용 항목(`io_method`, `io_workers`, `io_max_concurrency`, `io_max_combine_limit`, `pg_aios`, `md5_password_warnings`, `WITHOUT OVERLAPS`, `PERIOD` FK, `RETURNING WITH (OLD/NEW)`, `pg_stat_checkpointer.num_done/slru_written`) 제거 후 PG 17 호환 구현 적용 |
| `T02` | `major` | 역할별 타임아웃 분리 및 OLTP JIT·UTC 고정 | `statement_timeout`·`lock_timeout`·`transaction_timeout`은 전역 `postgresql.conf`가 아닌 `ALTER ROLE ... SET`으로 분리하고 `jit = off`, `timezone = 'UTC'` 유지 |
| `T03` | `blocking` | TLS 강제(`hostssl`) 및 SCRAM-SHA-256 인증 (`md5`·`trust`·`0.0.0.0/0` 금지) | `pg_hba.conf`에서 `md5`·`trust`·`0.0.0.0/0`·비암호화 `host` 규칙을 제거하고 사설 대역 `hostssl` + `scram-sha-256`만 허용 |
| `T04` | `major` | 로컬 Exporter 접속 규칙·HugePages 조회 명령·XFS 마운트 옵션 정합성 | `postgres_exporter`용 `127.0.0.1/32` `hostssl` 규칙 유지, 기동 서버 HugePages는 `SHOW shared_memory_size_in_huge_pages` 사용, 커널 제거 옵션 XFS `nobarrier` 금지 |

---

## 2. 스키마·교정 제약·파티셔닝 (`T05`–`T08`)

| ID | 심각도 | 점검 내용 | 핵심 시정 기준 |
| :--- | :--- | :--- | :--- |
| `T05` | `blocking` | 파티션 자식 사전 생성 및 잎 파티션 단위 Autovacuum 적용 | 파티션 부모(`operation_executions`, `test_measurements`)에 직접 `ALTER TABLE ... SET (autovacuum_...)` 금지 — `pg_partition_tree()` 잎 파티션에만 적용하고 첫 `INSERT` 전 자식 파티션(`_pYYYYMMDD` + `DEFAULT`) 사전 생성 |
| `T06` | `major` | `pg_partman` 5.x 문법·출력 열·전체 잎 파티션 무중단 인덱스 부착 | `pg_partman` 5.x는 `p_type => 'range'`, `p_interval => '1 month'`, `partition_schemaname`/`partition_tablename` 열, `_pYYYYMMDD` 네이밍을 사용하고 `DEFAULT` 포함 모든 잎 파티션에 `CREATE INDEX CONCURRENTLY` + `ATTACH PARTITION`으로 `indisvalid = true` 달성 |
| `T07` | `major` | 설비 교정 기간 비중복 제약·이중 장착 차단·TimescaleDB 2.23+ 정책 정합성 | PG 17에서는 `btree_gist` `EXCLUDE USING gist (equip_id WITH =, valid_period WITH &&)` + 교정 검증 트리거로 유효기간 강제, `uq_gen_single_mounted_child` 부분 고유 인덱스 유지, TimescaleDB 2.23+ 중복 `add_compression_policy` 배제 |
| `T08` | `minor` | 출하처·고객 리콜 매핑(Full) 또는 추가 전용 정정 뷰·기본 권한(Lite) | Full은 `mes.shipments`/`mes.shipment_units` 포함, Lite는 `trace.event_correction`·`trace.v_effective_event`·`ALTER DEFAULT PRIVILEGES` 포함 |

---

## 3. 계보 재귀·리콜·인터락·GS1 (`T09`–`T12`)

| ID | 심각도 | 점검 내용 | 핵심 시정 기준 |
| :--- | :--- | :--- | :--- |
| `T09` | `blocking` | 재귀 계보 CTE `CYCLE` 보호 및 다중 앵커 서브쿼리 래핑 | 모든 `WITH RECURSIVE` 계보 질의에 `CYCLE` 선언, 복수 앵커 `UNION ALL`은 `FROM (...)` 서브쿼리로 래핑해 단일 비재귀 항 구성, `SEARCH DEPTH FIRST`와 `CYCLE` 중복 선언 방지 |
| `T10` | `blocking` | 재작업 부품 교체 시 탈거 존재 여부(`WHERE EXISTS`) 원자적 가드 | 재작업 CTE의 재장착 `INSERT`에 `SELECT ... WHERE EXISTS (SELECT 1 FROM unmounted)` 필수 적용으로 탈거 0건 시 중복 장착 차단 |
| `T11` | `blocking` | 트랜잭션 범위 어드바이저리 락 및 양수 시리얼 블록 크기 검증 | 커넥션 풀 누수 방지를 위해 세션 락(`pg_advisory_lock`) 대신 `pg_advisory_xact_lock` 사용, `allocate_serial_block`에 `p_block_size > 0` 검증 포함 |
| `T12` | `major` | GS1 `YYMMDD`(`DD=00`) 안전 날짜 변환 및 Lite 수집 계정 락 호환성 | GS1 말일 표기(`DD=00`)와 50년 피벗은 `to_date(..., 'YYMMDD')` 대신 `mes.gs1_yymmdd_to_date()`로 변환, `UPDATE` 권한이 없는 Lite `trace_writer`는 `SELECT ... FOR UPDATE` 대신 `pg_advisory_xact_lock` 사용 |

---

## 4. 엣지 Store-and-Forward·배치 적재 (`T13`–`T15`)

| ID | 심각도 | 점검 내용 | 핵심 시정 기준 |
| :--- | :--- | :--- | :--- |
| `T13` | `blocking` | 엣지 워커 트랜잭션 공장 컨텍스트 바인딩 (`set_config` 사용) | `psycopg 3`·`pg`에서 파라미터 구문 오류를 내는 `SET LOCAL app.plant_id = %s` 금지 — `SELECT set_config('app.plant_id', %s, true)` 사용 |
| `T14` | `major` | 엣지 SQLite WAL 버퍼 내구성·동시성·디렉터리 자동 생성 | `os.makedirs(..., exist_ok=True)` 후 `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout`, `BEGIN IMMEDIATE` 트랜잭션으로 동시 쓰기 `SQLITE_BUSY` 방지 |
| `T15` | `blocking` | 엣지 DB 접속 타임아웃·하드코딩 비밀번호 배제·`COPY` 멱등 병합 | `connect_timeout` 지정, 코드 내 하드코딩 비밀번호 금지(환경 변수/시크릿 스토어 사용), `TEMP TABLE ON COMMIT DROP` 스테이징 병합 시 `ON CONFLICT ... DO NOTHING` 유지 |

---

## 5. ALCOA+ 감사 원장·다중 공장 RLS (`T16`–`T19`)

| ID | 심각도 | 점검 내용 | 핵심 시정 기준 |
| :--- | :--- | :--- | :--- |
| `T16` | `blocking` | 전 공장 테이블·잎 파티션 완전 RLS + `FORCE` + `NULLIF` 빈 문자열 가드 | `plant_id`를 가진 모든 테이블과 잎 파티션에 `ENABLE`/`FORCE ROW LEVEL SECURITY` + `NULLIF(current_setting('app.plant_id', true), '')::smallint` 적용, 잎 파티션 직접 권한 회수 |
| `T17` | `blocking` | 감사 원장 읽기 전용 공장 격리(`FORCE RLS` 금지로 트리거 기록 보장) | `audit.trace_events`·`audit.chain_heads`에는 `SELECT` 전용 공장 RLS를 걸되 `FORCE ROW LEVEL SECURITY`는 걸지 않아 `SECURITY DEFINER` 트리거 기록 보장 |
| `T18` | `blocking` | `SECURITY DEFINER` 트리거 함수 `PUBLIC` 실행 회수 및 안전한 `search_path` | 감사·교정 `SECURITY DEFINER` 함수는 `SET search_path = pg_catalog, pg_temp` 고정 및 `REVOKE EXECUTE ... FROM PUBLIC`으로 임시 테이블 트리거 주입 차단 |
| `T19` | `major` | 감사 원장 Append-Only 차단 트리거 및 꼬리 절단·순번 공백 무결성 점검 | `BEFORE UPDATE OR DELETE OR TRUNCATE` 차단 트리거 유지 및 일일 무결성 점검에서 `audit.chain_heads`와 `audit.trace_events` 꼬리(`last_seq`/`last_hash`) 대조 필수 |

---

## 6. HA·풀링·백업·모니터링 (`T20`–`T24`)

| ID | 심각도 | 점검 내용 | 핵심 시정 기준 |
| :--- | :--- | :--- | :--- |
| `T20` | `blocking` | PgBouncer 1.26.1+ 보안 기준·트랜잭션 풀 정리·`user_lookup` 만료/슈퍼유저 차단 | `CVE-2026-107350` 수정 버전(1.26.1+) 기준 적용, `transaction` 모드에서 불필요한 `server_reset_query` 제거, `pgbouncer.user_lookup`에 `NOT rolsuper` 및 `rolvaliduntil` 만료 검증 강제 |
| `T21` | `blocking` | Patroni DCS TLS 파라미터·지속 관리 `pg_hba`·분리 WAL 경로 보존 | `patroni.yml`에서 `ssl` 파라미터를 `bootstrap.dcs.postgresql.parameters`에, 접속 규칙을 `postgresql.pg_hba`에 두고 `basebackup`에 `waldir` 명시 |
| `T22` | `major` | Keepalived 8자 암호 제한 및 pgBackRest 호스트 분리·28일 PITR 보존·압축 표기 | Keepalived `auth_pass` 8자 이내(`#`/`!` 제외), pgBackRest `compress-type=zst`, 28일 PITR용 `repo1-retention-full=5`, `--archive-mode=off`, DB 노드와 백업 서버 설정 분리 |
| `T23` | `major` | `postgres_exporter` CLI 플래그 전환 및 `datasource.uri` 스킴 제거 | 폐기 예정 `PG_EXPORTER_*`/`DATA_SOURCE_URI` 환경 변수 대신 `--datasource.uri="host:port/db?..."`(`postgresql://` 제외) CLI 플래그 사용 |
| `T24` | `major` | Prometheus 복제 지연 지표명 및 비활성 슬롯 `on (instance)` 레이블 결합 | `pg_replication_lag` 대신 `pg_replication_lag_seconds` 사용, `pg_replication_slots_active`와 `pg_replication_is_replica` 결합 시 `and on (instance)` 명시 |
