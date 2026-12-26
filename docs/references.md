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

## v0.8.0 계보 리드타임·결측과 누출 점검·원본/요약 격리·순서 불변성

v0.8.0은 아래 두 공개 자료의 **패턴만** 옵트인(opt-in, 기본 꺼짐) 기능으로 옮겼습니다. 데이터·모델·도구를 내려받거나 실행하지 않으며, 합성 수치는 현장 성능·GS1 인증·제품 적합성 판정이 아닙니다. 두 자료의 핵심 규모(Hydra의 MoE RL 학습·SDK·가상 도구 컨텍스트 압축 자체, via-align의 C++/`mkdssp`/PDB·mmCIF·3D 단백질 정렬과 단백질 전용 상수)는 **범위 밖**으로 남겼습니다.

| 공개 자료 | v0.8.0에 반영한 패턴 | 제외·한계 |
|---|---|---|
| [Hydra: Scaling Multi-Agent Reinforcement Learning for Research (Perplexity Frontier Research 기술 리포트 PDF)](https://r2cdn.perplexity.ai/research/perplexity-hydra-1.pdf) · [perplexityai/hydra (Apache-2.0)](https://github.com/perplexityai/hydra) · [`src/step_budget.rs`](https://github.com/perplexityai/hydra/blob/main/src/step_budget.rs) | §3.3 Eq.(4) 병렬 분기의 `max` 임계경로 지연 → `lineageLeadTime`; §4.2·§7.1 누락/인프라 실패와 정책 이탈의 이중 분류·error-as-zero 분모 병기 → `classify`, `hygiene`, `errorAsZero`/`scoreable`; §7.2 정답지 누출 감사와 0점 처리 `clean` 지표 → `leakageAudit`; §3.2·§7.1 원본과 파생 요약의 분리 → `source`/`advisory`/`summary` 봉투; `step_budget.rs` 50/75/90/95% 마일스톤 → `budgetMilestones` 메타데이터 | 321B MoE 비동기 RL 학습·GPU 규모·SPACE 샌드박스·QuickJS Code Mode·피어 보드·대화 압축 자체·미러 차단 목록·호출 시간 선형 모델·예산 소진 시 강제 도구 비활성화는 구현하지 않았습니다. 예산은 보고 메타데이터만 추가하며 절단·종료 코드를 바꾸지 않습니다. |
| [anthropics/via-align (Apache-2.0)](https://github.com/anthropics/via-align) · [README.md](https://github.com/anthropics/via-align/blob/main/README.md) · [METHODS.md](https://github.com/anthropics/via-align/blob/main/METHODS.md) | “How to read a hit”의 `score`·`z` 두 축 분리와 불일치 경고·3단계 밴드 → `scoreAxes`(로컬 `m(L)` 보간, 표본 부족 시 `unknown`); “Other chains adjust the alignment”의 제3자 경유(`A → C → B`) 약한 링크(`min`) 투표·하락 상한 가드·`--adjust off` → `lotCooccurrence adjust`(기본 꺼짐, 링크 강도 Jaccard); “Reading structures”의 내용 기반 순서 → `contentKeyOrder`; “The table”의 절단 비단조성 → `truncationMonotonicity` 관찰 블록 | C++ 바이너리·`mkdssp` 의존성, PDB/mmCIF 파싱, 3D 단백질 정렬, 단백질 전용 `m(L)` 표(22.2/79.5/145.3/212.0)와 밴드 상수(20/12), 링크 `+3`·상위 32/16 고정값은 이식하지 않았습니다. 합성 12건은 길이 구간이 하나라 `z`·밴드는 보정되지 않은 상태로 남습니다. 2-hop 제안은 인과·오염의 증거가 아닙니다. |

## v0.6.0 식별자 변환·바이템포럴 폴딩·공개 투영·오프라인 계약

아래 표는 v0.6.0에서 추가한 오프라인 도구의 공개 근거와 적용 범위를 구분합니다. 무거운 외부 인프라(ZK 증명기, 영속 Knowledge Graph, 트리플스토어, 외부 서비스)는 가짜 구현 없이 연구·로드맵 항목으로만 남겼습니다.

| 공개 근거 | 적용·검증 |
|---|---|
| [GS1 TDS 2.3](https://ref.gs1.org/standards/tds/2.3.0/) · [GS1 Digital Link 표준](https://ref.gs1.org/standards/digital-link/) · [openepcis-epc-digitallink-translator](https://github.com/openepcis/openepcis-epc-digitallink-translator) | SGTIN·LGTIN·SSCC·SGLN·PGLN·GRAI·GIAI·GSRN·GSRNP·GDTI·CPI·SGCN·GINC·GSIN·ITIP·UPUI 16개 스킴의 URN ↔ Digital Link 규칙, GS1 체크디지트, 자리수와 퍼센트 인코딩을 [자체 구현](../kits/full/epcis/digitallink.cjs)으로 옮겼습니다. 공개 시험 벡터 16종으로 왕복을 확인했습니다. GCP 길이는 GS1 등기 목록을 내려받지 않고 호출자가 명시합니다. |
| [UNTP Digital Traceability Events 0.8.0](https://untp.unece.org/docs/specification/traceability-event/) | W3C VC v2·UNTP·GS1 EPCIS 2.0.1 컨텍스트 순서, `[DigitalTraceabilityEvent, VerifiableCredential]` 유형, `credentialSubject` 배열, `issuer` 형식을 [경량 봉투 어댑터](../kits/full/epcis/dte.cjs)에 반영했습니다. 원본 사건은 수정하지 않습니다. v0.6.0은 구조만 확인했고, v0.14.0부터 호출자가 준 공개키로 서명도 확인합니다([사용법](signing.md)). |
| [GS1 Verifiable Credentials and end-to-end traceability (Draft v0.4, 2022)](https://ref.gs1.org/docs/2022/GS1-WhitePaper-VerifiableCredentials-EPCIS-end-to-end-traceability) | 객체 URI를 해시 URI로 치환하고 당사자·장소 GLN을 DID 매핑 또는 해시로 바꾸는 마스킹 투영과 평문 지식 기반 연결성 확인을 구현했습니다. v0.15.0부터 비밀값을 섞은 HMAC-SHA-256을 쓰고, 남겨도 되는 필드만 남깁니다([사용법](signing.md#mask)). DID는 해석하지 않습니다. |
| [jchen7222/supply-chain-event-platform (manifest)](https://github.com/jchen7222/supply-chain-event-platform) | `event_time`과 `record_time`을 분리한 append-only 원장, `event_id`를 재사용하는 `ErrorDeclaration` 정정, 특정 `as_of` 시점의 결정론적 `fold_state` 관점을 [시점 폴딩 구현](../kits/full/epcis/fold.cjs)과 고정 시험에 반영했습니다. 기존 PostgreSQL 스키마는 변경하지 않았습니다. |
| [OreProof (arXiv:2609.00340)](https://arxiv.org/abs/2609.00340) | 민감 속성은 오프체인에 두고 커밋먼트·메타데이터·검증 참조만 공유하며, 불확실성을 별도 상태로 표면화하는 원칙을 반영했습니다. v0.6.0 코어는 솔트드 SHA-256 커밋먼트 도우미(`commitValue`/`verifyCommitment`)까지이며 Groth16 기반 ZK 술어 증명은 구현하지 않았습니다. |
| [Building Digital Product Passports: EPCIS 2.0 Meets Knowledge Graphs (IEEE RFID 2025)](https://doi.org/10.1109/RFID64926.2025.11015538) | GS1 키 기반 Knowledge Graph와 DPP 이력 조회의 동기로 삼았습니다. 영속 Knowledge Graph 투영은 호출 시 계산을 피하기 위한 로드맵 항목으로 두고, v0.6.0에서는 로컬 trace·동시 출현 계약만 제공합니다. |
| [AgriTrust (Frontiers in Sustainable Food Systems, 2026)](https://www.frontiersin.org/journals/sustainable-food-systems/articles/10.3389/fsufs.2026.2003270/full) | 입력·출력 계보, 검증 불가와 실패의 구분, 데이터 계약·VC·질량수지 원칙을 참고해 계약 결과에 `reviewRequired`·`fail-closed`·`UNMAPPED_RESOURCE` 같은 보류 상태를 명시했습니다. SHACL/ODRL 저장소는 포함하지 않았습니다. |
| [Oliot EPCIS (SoftwareX 23, 2023)](https://doi.org/10.1016/j.softx.2023.101477) | 스키마가 유연한 EPCIS 2.0 확장 필드에 대한 문서형 DB 선택의 비교 근거로 인용했습니다. v0.6.0은 MongoDB 의존성을 추가하지 않고 PostgreSQL 17 JSONB + GIN 구조를 유지합니다. |
| [openepcis-dpp-ready](https://github.com/openepcis/openepcis-dpp-ready) · [saturnis-io/ephemeris](https://github.com/saturnis-io/ephemeris) | DPP 어휘 정렬과 PostgreSQL JSONB + `ltree` 계층의 참고 구현으로 기록했습니다. 런타임 온톨로지 다운로드나 확장 의존 `ltree`는 추가하지 않았습니다(무확장 Lite·24개 통제 유지). |
| BioQ `/cooccur`, `/pubchem_preferred`, `/variant` · AstroQ `/anomaly/lightcurve` | 외부 서비스 호출 없이 로컬 데이터·표준 규칙만으로 계산하는 오프라인 계약 `lotCooccurrence`, `identifierRetirementChain`, `queryWindowDisclosure`, `sensorTraceAnomaly`의 설계 이름입니다. 결과는 통계·제안이며 인과·오염·물리적 부적합 판정이 아닙니다. |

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
| [CBV 2.0.0 8.9절](https://ref.gs1.org/standards/cbv/2.0.0/#page=93) · [독립 해시 계산기 1ec22c77](https://github.com/RalphTro/epcis-event-hash-generator/tree/1ec22c7769c67b145c1ba67058f85d846a5714a7) | [직접 구현한 해시 계산](../kits/full/epcis/hash.cjs)을 공개 참조 구현과 비교했습니다. 공개된 기대 해시 47건과 이 구현으로 계산한 합성 사건 76건을 시험에 넣었습니다. 개발 중에는 만들어 낸 사건 3,000건을 두 번 대조했고, 양쪽이 모두 계산한 사건은 전부 같았습니다. 본문과 참조 구현이 다른 여섯 가지 경우는 본문을 따릅니다. 이전 변환 예제의 문자열 컨텍스트는 대조 도구에 전달한 사본에서만 한 원소 배열로 감쌌습니다. 계산기의 코드는 플러그인에 포함하지 않았습니다. |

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

## 센서 시계열 오프라인 벤치마크

- [TSB-UAD: An End-to-End Benchmark Suite for Univariate Time-Series Anomaly Detection (PVLDB, 2022)](https://www.vldb.org/pvldb/vol15/p1697-paparrizos.pdf) · [공개 저장소](https://github.com/TheDatumOrg/TSB-UAD): 검증용 시계열과 운영 데이터를 구분하는 참고 자료입니다. 벤치마크 데이터 자체는 번들하지 않습니다.
- [Precision and Recall for Time Series (Tatbul 외, NeurIPS 2018)](https://papers.neurips.cc/paper_files/paper/2018/hash/8f468c873a32bb0619eaeb2050ba45d1-Abstract.html): 점 단위 지표와 구간 평가지표를 구분하는 참고 자료입니다. 현재 [검증 스크립트](sensor-benchmark.md)는 간단한 구간 겹침을 사용하며 논문의 전체 지표는 구현하지 않습니다.

<a id="evidence-v090"></a>
## v0.9.0 출하 근거와 센서 검증

다음 표는 [회귀 시험](../test/v090.test.cjs)의 설계 근거입니다. 논문의 실험 수치를 이 제품의 성능으로 사용하지 않습니다. 외부 프로젝트를 런타임 의존성으로 설치하지 않습니다.

| 참고 자료 | 이번에 적용한 내용 |
|---|---|
| [Why not?](https://doi.org/10.1145/1559845.1559901) | 시점 조회에서 누락된 원본 근거를 역으로 확인해 저장 시각 미상과 지연 도착을 구분합니다. |
| [Implementation feedback of the IVOA Provenance data model](https://arxiv.org/abs/2007.08615) | 조회 규칙 버전과 시점, 연결에 사용한 사건을 분리합니다. IVOA 형식 전체를 구현하지 않습니다. |
| [Object traceability graph: Applying temporal graph traversals for efficient object traceability](https://doi.org/10.1016/j.eswa.2020.113287) | 추가와 해체를 시각 순으로 반영하고 출하·입고 순간의 활성 포장 관계를 보존합니다. |
| [Processing Uncertain RFID Data in Traceability Supply Chains](https://doi.org/10.1155/2014/535690) | 직접 관측, 추론, 경쟁하는 포장 관계를 구분합니다. 현장 확률은 계산하지 않습니다. |
| [Probabilistic Cross-Identification in Crowded Fields as an Assignment Problem](https://arxiv.org/abs/1609.03065) · [DOI](https://doi.org/10.3847/0004-6256/152/4/86) | 직속 부모 후보가 동시에 여럿인 경우를 표시합니다. 확률 최적화나 자동 선택을 적용하지 않습니다. |
| [Studies in Astronomical Time Series Analysis. VI. Bayesian Block Representations](https://arxiv.org/abs/1207.5578) · [DOI](https://doi.org/10.1088/0004-637X/764/2/167) | 연속 구간별 분석의 비교 배경입니다. 이번 경계는 중앙 간격의 배수로 정하며 Bayesian Blocks 알고리즘은 실행하지 않습니다. |
| [Distortions in Periodicity Analysis of Blazars II: The Impact of Gaps](https://arxiv.org/abs/2510.19610) · [DOI](https://doi.org/10.1093/mnras/staf1842) | 센서 값은 유지하고 기록 간격만 바꾸는 대조 시험을 구성했습니다. |
| [Comparison and evaluation of ontologies for units of measurement](https://doi.org/10.3233/SW-180310) | 단위 코드의 존재, 물리적 차원 일치, 검토한 조합을 별도로 다룹니다. |
| [OpenLineage](https://github.com/OpenLineage/OpenLineage) · [상태와 심각도](https://github.com/OpenLineage/OpenLineage/blob/96a9e54ebd0b3fc9f2a2a0b2753afbae7c028211/spec/facets/DataQualityAssertionsDatasetFacet.json#L25-L78) | 수량 계산과 검토 사유를 별개로 표시합니다. |
| [PUG](https://github.com/IITDBGroup/PUG) · [두 단계를 거치는 누락 질의](https://github.com/IITDBGroup/PUG/blob/3e0e8c83c16b7a4fb1fa00af73240f9394c97d06/examples/datalogAndProvGraphs/ProvGame_whynot_2hop_c_a.dl#L1-L1) · [기능 범위](https://github.com/IITDBGroup/PUG/blob/3e0e8c83c16b7a4fb1fa00af73240f9394c97d06/readme.md#L25-L31) | 포장·해체·출하의 중간 근거가 가려진 사례를 합성 입력으로 재현합니다. |
| [OpenTraceability](https://github.com/ift-gftc/opentraceability) · [상위 포장과 시간 경계](https://github.com/ift-gftc/opentraceability/blob/daa21bacb0618b08035210d629422d6a6fcf9916/CSharp/OpenTraceability/Queries/EPCISTraceabilityResolver.cs#L278-L311) · [단위 코드 사전](https://github.com/ift-gftc/opentraceability/blob/daa21bacb0618b08035210d629422d6a6fcf9916/CSharp/OpenTraceability/Utility/UOMs.cs#L20-L69) | 포장의 유효 시점과 여러 의미로 쓰이는 B38을 시험합니다. 미확인 조합은 보류합니다. |
| [Graphlib](https://github.com/dagrejs/graphlib) · [부모 순환 검사](https://github.com/dagrejs/graphlib/blob/416cd813645e5171ec2202e2b4eca255032b1d0f/lib/graph.ts#L290-L322) · [순환 탐색](https://github.com/dagrejs/graphlib/blob/416cd813645e5171ec2202e2b4eca255032b1d0f/lib/alg/find-cycles.ts#L1-L24) | 상위 포장의 순환을 검토 사유로 기록하고 후보 연결을 보존합니다. |
| [Lightkurve](https://github.com/lightkurve/lightkurve) · [중앙 간격과 구간 분리](https://github.com/lightkurve/lightkurve/blob/f762d52b09f0e928b691e4a5700dcb849fcbcb27/src/lightkurve/lightcurve.py#L1019-L1039) | 관측 간격이 큰 시점을 기준으로 구간을 나누고 공백 양쪽의 비교 이웃을 분리합니다. |
| [BioQ](https://bioq.bio/docs) · [공개 API 명세](https://bioq.bio/static/openapi.json) | `/whereis`가 확인한 범위를 구분하는 방식에서 착안해 조회 결과에 근거 누락 사유를 표시합니다. 공개 명세를 참고했습니다. |
| [AstroQ](https://astroq.ai3discovery.com/docs#cli) | `/xmatch`에서 입력 개수와 후보 개수가 다를 수 있다는 관찰을 제품 수와 포장 경로 수의 분리에 적용했습니다. |
| [GS1 EPCIS 2.0.1](https://ref.gs1.org/standards/epcis/2.0.1/#page=105) · [센서 단위](https://ref.gs1.org/standards/epcis/2.0.1/#page=71) | 수집과 저장 시각을 구별하고 센서 측정 유형과 단위의 일관성을 검사합니다. |
| [GS1 EPCIS & CBV Implementation Guideline](https://ref.gs1.org/guidelines/epcis-cbv/2.0.0/#page=46) | 포장에서 물건의 이동을 추론할 때 해체 근거를 확인합니다. 한 개의 직속 부모만 허용하는 정책은 현장 선택 사항입니다. |
| [GS1 CBV 2.0.0](https://ref.gs1.org/standards/cbv/2.0.0/#page=56) | 56~61쪽의 측정 유형과 예시 단위를 기준으로 로컬 조합을 검토했습니다. |
| [UN/CEFACT Recommendation 20](https://service.unece.org/trade/uncefact/vocabulary/rec20/) · [UnitUnity에 보관된 목록](https://github.com/mgh128/UnitUnity/blob/63d7988bc6bb5ad6734680f5bda560865769929b/rec20.jsonld) | 2022년 2월 1일자 사본으로 단위 코드의 존재와 상태를 확인합니다. 최신 전체 목록에 대한 판정은 제공하지 않습니다. |
| [QUDT Units](https://github.com/qudt/qudt-public-repo/blob/843d71a798ea18b13fbee69ce8d47da8363b6c8c/src/main/rdf/vocab/unit/VOCAB_QUDT-UNITS-ALL.ttl) · [전압 예시](https://qudt.org/vocab/unit/V.html) | UN 코드별 차원 벡터를 대조합니다. 차원이 같아도 용도가 확인되지 않은 조합은 검토 대상으로 남깁니다. |

단위 자료 출처는 QUDT.org의 QUDT Units입니다. [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 및 [제공자 고지](https://github.com/qudt/qudt-public-repo/blob/843d71a798ea18b13fbee69ce8d47da8363b6c8c/LICENSING.md)에 따라 코드와 차원 벡터 일부를 선택해 [로컬 표](../kits/full/epcis/cbv/unit-table.json)로 재구성했습니다. 조합 선정과 판정 규칙은 이 프로젝트에서 작성했습니다. [검증 스크립트](../scripts/verify-unit-table.py)는 두 파일의 커밋과 SHA-256을 고정합니다.

<a id="evidence-v0100"></a>
## v0.10.0 옵트인 보증 계약

다음 표는 [회귀 시험](../test/v100.test.cjs)의 설계 근거입니다. 외부 프로젝트를 런타임 의존성으로 설치하지 않으며, 블로그의 절감 수치는 재현 자료가 없어 근거로 사용하지 않습니다.

| 참고 자료 | 이번에 적용한 내용 |
|---|---|
| [ASTRA spec](https://github.com/astra-project/astra-spec) | invalid 케이스가 정확히 하나의 규칙만 위반하고 기대 (오류 코드, JSON Pointer) 쌍을 선언하는 적합성 스위트 설계를 패턴으로 재구현했습니다. 스키마 자체는 가져오지 않았습니다. |
| [Anthropic FlashProve](https://www.anthropic.com/research/progress-on-flashprove) | 규칙셋 커밋과 선택적 공개 패턴만 축소 적용했습니다. zk 증명기는 포함하지 않으며, 검증 기록은 SHA-256 해시 커밋입니다. 증명이 보장하지 않는 범위(규칙 준수와 현실 이동의 구분)를 검증 기록에 명시합니다. |
| [SpannerCG](https://github.com/cloudspannerecosystem/spannercg) | census식 사전 제외, 정확도 티어링, 출력 예산 패턴을 로컬 그래프 탐색에 적용했습니다. Spanner 서비스는 도입하지 않았습니다. |

<a id="evidence-v0110"></a>
## v0.11.0 검증 기록 대조와 철회 기록

다음 표는 [검증 기록](../test/receipt-binding.test.cjs), [심은 오류](../test/planted-errors.test.cjs), [철회 기록](../test/withdrawal.test.cjs) 회귀 시험의 설계 근거입니다. 외부 프로젝트를 런타임 의존성으로 설치하지 않습니다.

| 참고 자료 | 이번에 적용한 내용 |
|---|---|
| [Lean exports of OpenAI's proofs of weak BSD and related results](https://math.mit.edu/~drew/openai-bsd/) | 검사 대상 파일과 결과물의 SHA-256을 남기고, 검사 기계에서 받은 파일이 읽은 파일과 같은지 먼저 대조하는 절차를 참고했습니다. 검증 기록에 문서, 판정, 검사 코드의 해시를 묶고 원본으로 다시 검사합니다. 수학 증명이나 Lean 도구는 가져오지 않았습니다. |
| [Lean exports of OpenAI's proofs of weak BSD and related results](https://math.mit.edu/~drew/openai-bsd/) | 자료 사본에 오류 19종을 심어 검사가 실패할 수 있는지 확인한 방식을 참고했습니다. [심은 오류 시험](cbv.md#planted-errors)의 오류 종류와 대상 파일은 이 프로젝트에서 정했습니다. |
| [openai/math 변경 이력](https://github.com/openai/math/blob/main/history.md) | 오류가 난 논문을 이유와 함께 철회하고 거기에 기댄 논문도 같은 기록에서 다루는 방식을 참고했습니다. 규칙을 철회하면 기댄 규칙과 검증 기록을 찾고, 옛 판정은 지우지 않습니다. 논문의 수학 내용은 가져오지 않았습니다. |

<a id="evidence-v0120"></a>
## v0.12.0 수량 가중 계보와 판정 프로파일

다음 표는 [회귀 시험](../test/v120.test.cjs)의 설계 근거입니다. 외부 프로젝트를 런타임 의존성으로 설치하지 않으며, 라이선스를 확인하지 못한 자료는 패턴만 참고했습니다.

| 참고 자료 | 이번에 적용한 내용 |
|---|---|
| [UNTP Chain of Custody](https://untp.unece.org/docs/design-patterns/ChainOfCustody/) | custody 모델 구분(identity preservation부터 mass balance까지)과 provenanceCoverage 표기를 패턴으로 참고했습니다. 스키마는 가져오지 않았습니다. |
| [ASTRA spec](https://github.com/astra-project/astra-spec) | decisions를 선언하고 이름 있는 universe로 묶는 방식을 판정 프로파일로 재구현했습니다. 입력이 바뀐 하류 결과를 stale로 표시하는 것도 같은 계열입니다. 스키마 자체는 가져오지 않았습니다. |
| 혼합·질량 수지 추적성 연구 | 간선에 수량 분율을 붙이고, 혼합 지점의 해상도 손실과 미수집 단계에서의 포함 범위 붕괴를 표시하는 설계를 참고했습니다. |

<a id="evidence-v0130"></a>
## v0.13.0 증거 층위와 표 보고서

다음 표는 [회귀 시험](../test/v130.test.cjs)의 설계 근거입니다. 외부 프로젝트를 런타임 의존성으로 설치하지 않으며, 코드는 가져오지 않았습니다.

| 참고 자료 | 이번에 적용한 내용 |
|---|---|
| [axionMultiPhysics](https://github.com/bsafdi/axionMultiPhysics) | 검증 케이스가 무엇과 대조됐는지 층위로 구분하고 기록을 레지스트리로 관리하는 방식, 검사된 표와 표 보고서, 품질 게이트 실패를 명시적 상태로 분리하는 규율을 패턴으로 재구현했습니다. 유한요소 솔버와 물리 모델은 도메인이 달라 가져오지 않았습니다. BSD-3-Clause이며 코드 복사는 없습니다. |

<a id="evidence-v0140"></a>
## v0.14.0 오프라인 서명·투명성 로그·단위 환산·접두사 단조 센서·상태 근거

다음 표는 [회귀 시험](../test/v140.test.cjs)의 설계 근거입니다. 외부 npm 런타임 의존성을 추가하지 않고 Node.js 22 내장 `node:crypto`와 고정 스냅샷만으로 오프라인 구현했습니다.

| 참고 자료 | 이번에 적용한 내용 | 제외·한계 |
|---|---|---|
| [RFC 8785 (JCS)](https://www.rfc-editor.org/rfc/rfc8785) · [W3C VC Data Integrity 1.0](https://www.w3.org/TR/vc-data-integrity/) · [W3C Data Integrity EdDSA Cryptosuites (`eddsa-jcs-2022`)](https://www.w3.org/TR/vc-di-eddsa/) | UTF-16 코드 단위 키 정렬과 ES2015 숫자 직렬화 기반 RFC 8785 정규화, multibase Base58btc(`z`), `SHA-256(JCS(proofConfig)) \|\| SHA-256(JCS(document))` 해시 구조의 Ed25519 서명·검증을 [signing.cjs](../kits/full/epcis/signing.cjs)에 구현해 DTE·검증 기록·판정 프로파일에 옵트인으로 연결했습니다. | 원격 DID 해석, JSON-LD RDFC-1.0(`eddsa-rdfc-2022`), 키 폐지 목록(StatusList/CRL) 조회, 원격 HSM/PKI 연동은 구현하지 않았습니다. 검증은 호출자가 전달한 공개키로 오프라인에서 하고, 유효 기간과 호출자가 말한 키의 주인도 봅니다. |
| [IETF SCITT Architecture (RFC 9943)](https://www.rfc-editor.org/rfc/rfc9943) · [IETF SCITT Receipts (RFC 9942)](https://www.rfc-editor.org/rfc/rfc9942) | 도메인 분리(`0x00`/`0x01`) SHA-256 append-only 머클 투명성 로그, 포함 증명, 접두사 일관성 증명 및 선택적 서명 트리 헤드(STH)를 [transparency.cjs](../kits/full/epcis/transparency.cjs)에 오프라인 패턴으로 구현했습니다. | COSE/CBOR 바이너리 인코딩이나 외부 SCITT 투명성 서비스(네트워크 발행·목격자 가십 프로토콜)는 포함하지 않았습니다. |
| [IVOA VOUnits (`arXiv:1509.07267`)](https://arxiv.org/abs/1509.07267) · [VOUnits Spec](https://www.ivoa.net/documents/VOUnits/) · [UCUM](https://github.com/ucum-org/ucum) · [QUDT Units](https://github.com/qudt/qudt-public-repo/blob/843d71a798ea18b13fbee69ce8d47da8363b6c8c/src/main/rdf/vocab/unit/VOCAB_QUDT-UNITS-ALL.ttl) | 이미 고정된 QUDT 스냅샷의 112개 `conversionMultiplier`/`conversionOffset`과 Rec 20 폐기(`D` 71건)·삭제 예정(`X` 309건) 목록을 [unit-conversions.json](../kits/full/epcis/cbv/unit-conversions.json)과 [unit-convert.cjs](../kits/full/epcis/cbv/unit-convert.cjs)로 정리하고 `verify-unit-table.py`에서 기계 대조합니다. 동일 차원이면서 물리량이 다른 쌍(`JOU`↔`NU`, `DD`↔`P1`, `HTZ`↔`BQL`)과 아핀 온도 비율 환산은 거부합니다. | 임의의 VOUnits/UCUM 복합식 파서(예: `kg.m-2.s-1` 구문 해석)나 물성 밀도 기반 질량↔부피 환산은 구현하지 않았습니다. |
| [Poisson-FOCuS (`arXiv:2312.08817`, Dilillo 외)](https://arxiv.org/abs/2312.08817) · [Gaussian-FOCuS (`arXiv:2110.08205`, Romano 외, JMLR 2023)](https://arxiv.org/abs/2110.08205) | 인과형 워밍업 기준선과 2차 로그우도 상한 포락선 가지치기(FOCuS) 패턴을 [sensor-focus.cjs](../kits/full/epcis/sensor-focus.cjs)에 구현해 `sensorTraceAnomaly --method focus-online`와 `benchmark-sensor.cjs`에서 접두사 단조성(420/420 위반 0건)을 확보했습니다. | 포아송 계수 감마선 천체 배경 모델 자체는 이식하지 않았으며, 연속 온도 잔차의 가우시안형 근사와 경보 후 재무장(Page CUSUM)을 사용했습니다. 주기적 제상 모델링은 범위 밖입니다. |
| [Irregular-Sampling Time-Series Interval Weighting (`arXiv:1304.6616`)](https://arxiv.org/abs/1304.6616) | 불규칙·군집 표본에 사다리꼴 인접 간격 가중치와 Kish 유효 표본 수(`n_eff`)를 적용하는 `--interval-weighted` 통계를 추가해 표본 군집 편향을 노출했습니다. | 갭 내부 미관측 구간의 물리적 복원이나 주파수 영역 스펙트럼 추정은 수행하지 않습니다. |
| [BioQ (`/ot_stage_basis`)](https://bioq.bio/docs) | 단일 상태 라벨을 뒷받침하는 근거 층위를 분해하는 설계를 참고해 `contracts statusBasis`([basis.cjs](../kits/full/epcis/basis.cjs))에서 직접 시리얼 스캔·클래스 관측·변환 산출·포장 추론·오류 선언 철회·미검증 6단계 사다리와 `weakBasisPromotion` 경고를 구현했습니다. | 외부 BioQ API 호출은 없으며 EPCIS 사건 이력만으로 오프라인 계산합니다. |
