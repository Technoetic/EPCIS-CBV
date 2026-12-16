# PostgreSQL 17 전환 매트릭스 및 검증 경계

이 키트의 기준은 PostgreSQL 17입니다. 아래 표에 실제 구현과 PostgreSQL 18 기능의 차이를 적었습니다. 정적 검사 `T01`은 지원하지 않는 구문과 제거된 파라미터의 알려진 패턴을 확인합니다.

## 1. PG 18 -> PG 17 기능 이식 매트릭스

| 기능 영역 | PG 18 전용 기능 | PG 17 네이티브 대체 구현 (`pg-traceability`) |
| :--- | :--- | :--- |
| 시간 정렬 UUID PK | 내장 `pg_catalog.uuidv7()` | `trace.uuidv7()` (`pgcrypto` `gen_random_bytes(10)` 기반 RFC 9562 순수 PL/pgSQL 함수 — 향후 PG 18 업그레이드 시 내장 함수와 이름 충돌 방지, 콜드 아카이브 분리 시 `DROP DEFAULT`로 빈 DB 단독 복구 보장) |
| 설비 교정 기간 비중복 PK | `PRIMARY KEY (equip_id, valid_period WITHOUT OVERLAPS)` | `btree_gist` 확장 + `EXCLUDE USING gist (equip_id WITH =, valid_period WITH &&)` + `CHECK (NOT isempty(valid_period))` |
| 교정 기간 참조 | `FOREIGN KEY (equip_id, PERIOD exec_period)` | 하나의 교정 기록이 작업을 완전히 덮어야 합니다. 인접 기록 여러 건의 합집합으로도 참조가 가능한 [PG 18](https://www.postgresql.org/docs/18/sql-createtable.html)보다 엄격합니다. `trace.enforce_equipment_calibration()`이 공장과 설비를 함께 확인하고 교정 행을 공유 잠금합니다. `trace.protect_referenced_calibration()`은 참조된 기간의 삭제·축소를 검사합니다. |
| 재작업 전/후 값 반환 | `UPDATE ... RETURNING WITH (OLD AS o, NEW AS n)` | 단일 원자 CTE (`WITH unmounted AS (UPDATE ... RETURNING ...), remounted AS (INSERT ... SELECT ... WHERE EXISTS (SELECT 1 FROM unmounted) RETURNING ...)`) |
| 비동기 I/O 설정 | `io_method`, `io_workers`, `io_max_concurrency`, `io_max_combine_limit`, `pg_aios` | PG 17 지원 항목만 유지 (`io_combine_limit`, `effective_io_concurrency`, `maintenance_io_concurrency`) — PG 18 전용 파라미터는 `T01`에서 차단 |
| 체크포인터·I/O 모니터링 뷰 | `pg_stat_checkpointer.num_done`, `slru_written`, `pg_stat_io.read_bytes` | PG 17 공식 열만 사용 (`pg_stat_checkpointer`: `num_timed`, `num_requested`, `restartpoints_*`, `write_time`, `sync_time`, `buffers_written` / `pg_stat_io`: `reads * op_bytes`, `writes * op_bytes`) |
| 데이터 체크섬 초기화 | `initdb` 기본 활성 | `initdb --data-checksums` 명시 필수 (`ops/` 안내 및 CI/검증 스크립트에 반영) |
| PG 17에서도 네이티브 지원되는 핵심 기능 | `LOCALE_PROVIDER = builtin` (`C.UTF-8`), `transaction_timeout`, `summarize_wal`, `io_combine_limit`, `pg_stat_checkpointer` | **PG 17 네이티브 그대로 활용** |

## 2. 검증 범위와 정직한 경계

### 라이브 실행 검증 항목 (`scripts/verify-postgres.cjs` + GitHub Actions `postgres:17`)
- Full 기본 30건이 설치, 교정, 인터락, 계보, 출하 시점과 재작업, GS1, 설비·공장 분리, 감사 원장, 월별 보관과 복원, EPCIS 5종·수량·정정·로컬 HTTP 수집·조회와 읽기 전용 로그인을 검증합니다.
- Lite 8건이 유효 이벤트와 정정, 쓰기 권한, 복원, 다른 완제품 코드, 2·20·21·64단계 계보, 순환 및 경로 합류를 확인합니다.
- 확장 모드에서는 실제 수집기와 동시 전송, Hypothesis가 생성한 이력, 구버전 이전과 실패 시 롤백을 검증합니다. [실행 명령](../README.md#commands)은 Full 36건과 Lite 8건을 모두 실행합니다.

### 정적·문서 대조 검증 항목 (별도 인프라 환경에서 현장 검증 필요)
- **HA·풀링·백업·확장·모니터링:** Patroni 4.x, HAProxy, Keepalived, PgBouncer 1.26.1+, pgBackRest 2.57+, `pg_partman` 5.5.1+, `pgAudit`, TimescaleDB 2.23+, `postgres_exporter`, Prometheus/Alertmanager는 다중 노드 운영 인프라 구성이 필요하므로 24개 정적 통제(`T06`, `T07`, `T20`–`T24`)와 공식 문서 기준 대조까지 수행했습니다.
- **규제 준수 범위:** PostgreSQL 기술 통제는 IATF 16949, ISO 13485, EU Battery Regulation(2023/1542), FDA 21 CFR Part 11 기록 요건을 **기술적으로 지원**합니다. 실제 인증·실사 통과에는 조직 차원의 CSV/CSA 검증, SOP, 접근 권한 정기 검토, 전자서명 인증서(PKI) 관리가 별도로 필요합니다.
