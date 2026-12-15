# PostgreSQL 17 전환 매트릭스 및 검증 경계

이 플러그인은 원본 연구 보고서의 PostgreSQL 18 설계를 **PostgreSQL 17 운영 환경에서 100% 네이티브 동작**하도록 이식하고, 반대로 PG 18 전용 구문이 PG 17 저장소에 섞여 들어가는 것을 `T01` 통제로 사전 차단합니다.

## 1. PG 18 -> PG 17 기능 이식 매트릭스

| 기능 영역 | PG 18 전용 기능 | PG 17 네이티브 대체 구현 (`pg-traceability`) |
| :--- | :--- | :--- |
| 시간 정렬 UUID PK | 내장 `pg_catalog.uuidv7()` | `trace.uuidv7()` (`pgcrypto` `gen_random_bytes(10)` 기반 RFC 9562 순수 PL/pgSQL 함수 — 향후 PG 18 업그레이드 시 내장 함수와 이름 충돌 방지, 콜드 아카이브 분리 시 `DROP DEFAULT`로 빈 DB 단독 복구 보장) |
| 설비 교정 기간 비중복 PK | `PRIMARY KEY (equip_id, valid_period WITHOUT OVERLAPS)` | `btree_gist` 확장 + `EXCLUDE USING gist (equip_id WITH =, valid_period WITH &&)` + `CHECK (NOT isempty(valid_period))` |
| 교정 기간 참조 무결성 | `FOREIGN KEY (equip_id, PERIOD exec_period)` | 파티션 부모 `trace.operation_executions`의 `BEFORE INSERT OR UPDATE` 트리거 `trace.enforce_equipment_calibration()` (비로그인 `trace_ri_guard` `BYPASSRLS` 소유로 `FORCE RLS` 하에서도 정상 동작·공장 일치 동시 검증, `SQLSTATE 23503`) + `master.equipment_calibrations`의 `BEFORE UPDATE OR DELETE` 보호 트리거 `trace.protect_referenced_calibration()` |
| 재작업 전/후 값 반환 | `UPDATE ... RETURNING WITH (OLD AS o, NEW AS n)` | 단일 원자 CTE (`WITH unmounted AS (UPDATE ... RETURNING ...), remounted AS (INSERT ... SELECT ... WHERE EXISTS (SELECT 1 FROM unmounted) RETURNING ...)`) |
| 비동기 I/O 설정 | `io_method`, `io_workers`, `io_max_concurrency`, `io_max_combine_limit`, `pg_aios` | PG 17 지원 항목만 유지 (`io_combine_limit`, `effective_io_concurrency`, `maintenance_io_concurrency`) — PG 18 전용 파라미터는 `T01`에서 차단 |
| 체크포인터·I/O 모니터링 뷰 | `pg_stat_checkpointer.num_done`, `slru_written`, `pg_stat_io.read_bytes` | PG 17 공식 열만 사용 (`pg_stat_checkpointer`: `num_timed`, `num_requested`, `restartpoints_*`, `write_time`, `sync_time`, `buffers_written` / `pg_stat_io`: `reads * op_bytes`, `writes * op_bytes`) |
| 데이터 체크섬 초기화 | `initdb` 기본 활성 | `initdb --data-checksums` 명시 필수 (`ops/` 안내 및 CI/검증 스크립트에 반영) |
| PG 17에서도 네이티브 지원되는 핵심 기능 | `LOCALE_PROVIDER = builtin` (`C.UTF-8`), `transaction_timeout`, `summarize_wal`, `io_combine_limit`, `pg_stat_checkpointer` | **PG 17 네이티브 그대로 활용** |

## 2. 검증 범위와 정직한 경계

### 라이브 실행 검증 항목 (`scripts/verify-postgres.cjs` + GitHub Actions `postgres:17`)
- **Full 프로파일 12개 시나리오:** 역할/확장/`trace.uuidv7()` 생성, 14개 테이블 + 파티션 + `btree_gist` 교정 제약, 교정 기간 외 작업 거부(`23503`) 및 참조 중 교정 이력 삭제 차단, 역방향 계보(`q01`) + 다중 앵커 정방향 고객 리콜(`q02`) + 검사성적서(`q05`), 멱등 보류 전파(`q03`) + 4종 인터락 매트릭스(`INTERLOCK_HOLD`/`INTERLOCK_SHIPPED`/`INTERLOCK_ROUTING`/`OK`/`DUPLICATE_IGNORED`), 재작업 원자 교체(`q04`) + `WHERE EXISTS` 0건 가드 + 이중 장착 차단, GS1 바코드 파서 + `DD=00` 말일 변환 + 시리얼 블록 선할당, 다중 공장 RLS(Plant 10/20/미설정/트랜잭션 종료 후 0건/잎 파티션 직접 조회 차단/`row_security = off` 차단), 감사 원장 `UPDATE/DELETE/TRUNCATE` 차단 + `PUBLIC` 실행 차단 + 해시 체인 검증 + 변조/꼬리 절단 탐지, 잎 파티션 Autovacuum + Day-2 진단(`q07`), `pg_dump` -> 신규 DB `pg_restore` 후 계보/감사 재검증.
- **Lite 프로파일 6개 시나리오:** 3핵심 테이블 + `event_correction` + `v_effective_event`, `trace_writer` `UPDATE/DELETE` 물리 거부, 추가 전용 정정 뷰 반영, `pg_advisory_xact_lock` 기반 멱등 수집, `q01`/`q02` 정방향·역방향 리콜 조회, `ALTER DEFAULT PRIVILEGES` 사후 테이블 자동 권한 검증.

### 정적·문서 대조 검증 항목 (별도 인프라 환경에서 현장 검증 필요)
- **HA·풀링·백업·확장·모니터링:** Patroni 4.x, HAProxy, Keepalived, PgBouncer 1.26.1+, pgBackRest 2.57+, `pg_partman` 5.5.1+, `pgAudit`, TimescaleDB 2.23+, `postgres_exporter`, Prometheus/Alertmanager는 다중 노드 운영 인프라 구성이 필요하므로 24개 정적 통제(`T06`, `T07`, `T20`–`T24`)와 공식 문서 기준 대조까지 수행했습니다.
- **규제 준수 범위:** PostgreSQL 기술 통제는 IATF 16949, ISO 13485, EU Battery Regulation(2023/1542), FDA 21 CFR Part 11 기록 요건을 **기술적으로 지원**합니다. 실제 인증·실사 통과에는 조직 차원의 CSV/CSA 검증, SOP, 접근 권한 정기 검토, 전자서명 인증서(PKI) 관리가 별도로 필요합니다.
