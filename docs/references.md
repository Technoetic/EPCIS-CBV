# Primary Technical & Regulatory References

EPCIS & CBV 플러그인의 스키마, SQL 함수, 24개 통제 항목(`T01`–`T24`), 운영 설정 템플릿은 아래 1차 공식 문서·표준을 근거로 작성되었습니다.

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

## v0.5.0 표준 어휘와 거래처 대조

| 공개 근거 | 적용과 검증 |
|---|---|
| [GS1 CBV 2.0.0](https://ref.gs1.org/standards/cbv/2.0.0/) · [이전 판본](https://ref.gs1.org/standards/cbv/archive) | 5~8장의 발신·수신 차이, 예약 이름공간, 8개 어휘군과 역할을 [로컬 검사](cbv.md)에 반영했습니다. 1.2.2와 비교한 표식은 법적 적합성이나 호환성을 보증하지 않습니다. |
| [JSON-LD 컨텍스트](https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld) · [CBV 온톨로지](https://ref.gs1.org/standards/epcis/2.0.1/cbv-ontology.ttl) | [검증 도구](../scripts/verify-standards.py)가 고정한 SHA-256에 맞는 자료로 180개 용어, 필드별 웹 URI와 대응 URN 106쌍을 확인합니다. 한국어 설명은 프로젝트의 참고용 풀이입니다. |
| [EPCIS 2.0.1 63쪽](https://ref.gs1.org/standards/epcis/2.0.1/#page=63) · [CBV 44쪽](https://ref.gs1.org/standards/cbv/2.0.0/#page=44) | 집계 관측의 지속 상태 적용 대상을 임의로 정하지 않습니다. [예제](../kits/full/examples/cbv/check.json)는 부모를 관측하고 전수 검사 후 추정 상태를 해제합니다. |
| [EPCIS 센서 필드](https://ref.gs1.org/standards/epcis/2.0.1/#page=68) · [CBV 해시 순서](https://ref.gs1.org/standards/cbv/2.0.0/#page=96) | 센서 성분·단위·통계량을 검사합니다. `component`가 있는 3축 예제와 당사자·출하 예제는 아래 독립 계산기와 비교했습니다. |
| [SEMIC Core Business Vocabulary 2.3.0](https://semiceu.github.io/Core-Business-Vocabulary/releases/2.3.0/) · [고정 컨텍스트](https://semiceu.github.io/Core-Business-Vocabulary/releases/2.3.0/context/core-business-ap.jsonld) | `LegalEntity`와 등록번호의 제한된 예제 구조를 읽습니다. GS1 당사자와의 연결 기준은 이 프로젝트의 명시적인 합성 계약입니다. |

## v0.3.0 EPCIS 수집과 조회

| 공개 근거 | 적용·검증 |
|---|---|
| [GS1 EPCIS 2.0.1](https://ref.gs1.org/standards/epcis/2.0.1/) · [배포 자료](https://ref.gs1.org/standards/epcis/2.0.1/artefacts) | 7.4절의 다섯 사건과 오류 선언, 8.2절의 질의 의미를 참고했습니다. [검증 도구](../scripts/verify-standards.py)에 스키마·컨텍스트의 SHA-256을 고정했습니다. |
| [공식 JSON Schema](https://ref.gs1.org/standards/epcis/2.0.1/epcis-json-schema.json) · [질의 스키마](https://ref.gs1.org/standards/epcis/2.0.1/query-schema.json) · [컨텍스트](https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld) | 수집 예제 12개, 웹 URI 표기 6개, 질의와 응답, 필수 시차 누락, CBV 이름 집합을 자동 대조합니다. 검증 숫자와 정정 신뢰성은 따로 확인합니다. |
| [EPCIS REST OpenAPI](https://ref.gs1.org/standards/epcis/2.0.1/openapi.json) | 단건 201과 묶음 202 접수의 구분, `Location` 확인, 오류 정책과 페이지 재시도를 [로컬 서버](../kits/full/epcis/http.cjs)에서 시험합니다. |
| [CBV 2.0.0 8.9절](https://ref.gs1.org/standards/cbv/2.0.0/#page=93) · [독립 해시 계산기 1ec22c77](https://github.com/RalphTro/epcis-event-hash-generator/tree/1ec22c7769c67b145c1ba67058f85d846a5714a7) | [직접 구현한 해시 계산](../kits/full/epcis/hash.cjs)을 합성 사건 14건과 대조했습니다. 이전 변환 예제의 문자열 컨텍스트는 대조 도구에 전달한 사본에서만 한 원소 배열로 감쌌습니다. 계산기의 코드는 플러그인에 포함하지 않았습니다. |

[지원 범위와 한계](epcis.md#scope)를 참고하세요.

## v0.2.0 제조 계보와 이벤트 처리

아래 표는 설계에 참고한 연구와 공개 코드, 검증에 사용한 자료를 구분합니다. 각 논문의 실험 전체를 재현했다는 의미는 없습니다. [변경 안내서](upgrade-0.2.md)와 [회귀 시험](../scripts/verify-scenarios.cjs)에서 적용 범위를 확인할 수 있습니다.

| 출처 | 키트에 적용한 내용 |
|---|---|
| [Managing traceability information in manufacture](https://doi.org/10.1016/S0268-4012%2803%2900066-5) · Jansen-Vullers 외 · 2003 | 계획 BOM과 실제 사용 이력을 구분하는 관점을 적용했습니다. `trace.flow_edges`로 분할·배정·장착을 연결하고 q01과 q02에서 양방향을 확인합니다. |
| [Implementing Linearizability at Large Scale and Low Latency](https://doi.org/10.1145/2815400.2815416) · Lee 외 · SOSP 2015 | 요청의 ID와 처리 완료 기록을 업무 변경과 같은 트랜잭션에 묶는 원칙을 적용했습니다. 이번 구현은 PostgreSQL 한 저장소의 수신 기록과 원본 사실 행을 사용합니다. |
| [Database Technology for Processing Temporal Data](https://doi.org/10.4230/LIPIcs.TIME.2018.2) · Böhlen 외 · TIME 2018 | 관계를 시점에 따라 평가하는 방법을 참고했습니다. q08은 경로의 각 연결을 같은 출하 시각에 평가합니다. |
| [EPCIS-MutBench](https://doi.org/10.3390/fi18100549) · Alwash 외 · 2026 | 구조 검증을 통과한 입력도 정정 참조나 이벤트 순서가 모순될 수 있다는 점을 시험에 반영했습니다. 변환 본문과 정정 선언을 각각 검사합니다. |
| [Batch dispersion model to optimise traceability in food industry](https://doi.org/10.1016/j.jfoodeng.2004.05.074) · Dupuy 외 · 2005 | 불량 원료가 퍼지는 정도를 보는 관점을 참고했습니다. q02에서 제품·출하·고객·배송지를 구분해 셉니다. 식품 산업의 최적화 모형을 별도로 채택하지 않았습니다. |
| [InvenTree](https://github.com/inventree/InvenTree/blob/62f5eeb158edfad99844677ac5ca38f672326650/src/backend/InvenTree/stock/tests.py#L367-L380) · [62f5eeb1](https://github.com/inventree/InvenTree/tree/62f5eeb158edfad99844677ac5ca38f672326650) | 재고를 분할할 때 부모와 자식 식별자를 검사하는 시험을 참고했습니다. 모의 리콜에 상위 로트와 자식 투입을 함께 넣었습니다. |
| [AWS Powertools for Python](https://github.com/aws-powertools/powertools-lambda-python/blob/15c0d956905c3a3101f4cdfd95bba9e7d434b0eb/aws_lambda_powertools/utilities/idempotency/persistence/base.py#L239-L270) · [15c0d956](https://github.com/aws-powertools/powertools-lambda-python/tree/15c0d956905c3a3101f4cdfd95bba9e7d434b0eb) | 멱등 키와 요청 내용 검증을 분리했습니다. SQL에서 실제 열과 JSONB를 대조하고 충돌하는 재전송을 격리합니다. |
| [xocolatl/periods](https://github.com/xocolatl/periods/blob/b7bc4eac98d583afe474aade534da9478f94d13b/sql/unique_foreign.sql) · [b7bc4eac](https://github.com/xocolatl/periods/tree/b7bc4eac98d583afe474aade534da9478f94d13b) | 기간 경계의 시험 방법을 참고해 인접 성적서 두 건과 한 건의 완전한 포함을 구분했습니다. |
| [GS1 Barcode Syntax Dictionary](https://github.com/gs1/gs1-syntax-dictionary/blob/19a3288d0a882f69217095d184dbf49f1f4c0b49/gs1-syntax-dictionary.txt#L122-L133) · [19a3288d](https://github.com/gs1/gs1-syntax-dictionary/tree/19a3288d0a882f69217095d184dbf49f1f4c0b49) | AI 01·10·11·17·21의 길이와 검증 조건을 확인했습니다. 고정한 사전과 지원 규칙을 CI에서 대조합니다. |
| [GS1 Barcode Syntax Engine](https://github.com/gs1/gs1-syntax-engine/blob/557b967ff464bfbd602f2eff5fc945bff4a363d9/src/c-lib/ai.c) · [557b967f](https://github.com/gs1/gs1-syntax-engine/tree/557b967ff464bfbd602f2eff5fc945bff4a363d9) | CSET 82 문자 집합을 대조합니다. 엔진 전체의 판정과 동등하다고 가정하지 않습니다. |
| [OpenEPCIS Test Resources](https://github.com/openepcis/openepcis-test-resources/blob/0ea323ee552ee0867ed8d315fc0282b735a25d71/core/src/main/resources/2.0/EPCIS/JSON/Capture/Documents/TransformationEvent.json) · [0ea323ee](https://github.com/openepcis/openepcis-test-resources/tree/0ea323ee552ee0867ed8d315fc0282b735a25d71) | 입력·출력 목록과 수량이 함께 있는 변환과 정정 사례를 참고했습니다. 키트의 데모 ID로 독립 예시 두 개를 만들었습니다. |
| [OpenEPCIS Event Sentry](https://github.com/openepcis/openepcis-event-sentry/blob/fe0a043c35fca81284a813fd793de2657165b380/test/data/schema/transformationEventProfile.json) · [fe0a043c](https://github.com/openepcis/openepcis-event-sentry/tree/fe0a043c35fca81284a813fd793de2657165b380) | 공통 스키마와 현장별 조건을 구분했습니다. 참조 스키마는 예시를 검증하고 DB 함수는 지역 매핑과 정정 수명주기를 검사합니다. |
| [Hypothesis](https://github.com/HypothesisWorks/hypothesis/blob/e508a0145c41f70edde07c84331c937054ece40a/hypothesis/docs/stateful.rst) · [e508a014](https://github.com/HypothesisWorks/hypothesis/tree/e508a0145c41f70edde07c84331c937054ece40a) | 분할 이후 조립·탈거·교체 동작을 생성하고 독립 상태 모형과 질의가 각 시점에 같은 결과를 내는지 검증합니다. 확장 검증에만 사용합니다. |

### 추가 규격과 검증

- [GS1 EPCIS 표준](https://ref.gs1.org/standards/epcis/2.0.1/)의 변환 이벤트와 오류 선언을 참고했습니다. v0.2.0에서는 [기존 JSON 스키마](https://github.com/gs1/EPCIS/blob/6f71468231838e424bb5dfa836e006e8dc69615c/EPCIS-JSON-Schema.json)와 GS1 구문 자료를 사용했습니다. 현재 검사는 위 v0.3.0 배포 파일을 따릅니다.
- [PostgreSQL 17 파티션 제약](https://www.postgresql.org/docs/17/ddl-partitioning.html)과 [트리거 실행 시점](https://www.postgresql.org/docs/17/sql-createtrigger.html)을 바탕으로 시각에 걸친 키를 별도 수신 테이블에서 보존합니다.
- [PostgreSQL 18 기간 외래 키](https://www.postgresql.org/docs/18/sql-createtable.html)의 여러 기록에 의한 기간 포함과 Full의 단일 기록 규칙을 구분합니다.
