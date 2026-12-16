# PG Traceability

<div align="center">
  <a href="https://github.com/Technoetic/pg-traceability/releases/tag/v0.2.0"><img src="docs/art/badge-release.svg" alt="릴리스 v0.2.0"></a>
  <a href="docs/pg17-adaptation.md"><img src="docs/art/badge-pg17.svg" alt="PostgreSQL 17 네이티브"></a>
  <a href="docs/controls.md"><img src="docs/art/badge-controls.svg" alt="24개 정적 통제 항목"></a>
  <a href="#profiles"><img src="docs/art/badge-profiles.svg" alt="Full 14개 및 Lite 3개 핵심 테이블 프로파일"></a>
  <a href="LICENSE"><img src="docs/art/badge-license.svg" alt="MIT 라이선스"></a>
</div>

<p align="center">
  <img src="docs/art/hero.svg" alt="PG Traceability — PostgreSQL 17 제조 현장 부품 추적성 플러그인 히어로 배너">
</p>

**제조 현장 부품 추적성(Traceability)** 아키텍처를 **PostgreSQL 17** 네이티브로 스캐폴드·정적 점검(24개 통제)·루프백 라이브 DB 검증까지 완결하는 **Antigravity CLI(`agy`) · Claude Code · Codex** 크로스 호스트 플러그인입니다.

<p align="center">
  <img src="docs/art/kpi-overview.svg" alt="정적 통제 24건, Full 핵심 14개/Lite 핵심 3개 프로파일, 확장 라이브 DB 검증 33개 시나리오, 런타임 외부 의존 0개 요약 지표">
</p>

> [!IMPORTANT]
> 이 플러그인은 **PostgreSQL 17**을 대상으로 합니다. 교정 유효 기간은 `btree_gist` 제외 제약과 작업 검증 트리거로 확인합니다. 작업 전체를 포괄하는 성적서 한 건이 필요합니다. 정적 통제 `T01`은 알려진 PG 18 전용 구문과 제거된 파라미터를 검사합니다. [PG 17 전환 매트릭스](docs/pg17-adaptation.md)


## v0.2.0의 리콜과 재전송

공급사 원료를 두 로트로 나눈 뒤 한쪽을 완제품에 투입했다면, 분할 전 번호로도 출하품을 찾을 수 있어야 합니다. Full은 분할과 시리얼 배정, 실제 장착과 EPCIS 변환을 따라갑니다. 데모에 분할 관계를 하나 더한 시험에서 부모 로트로 완제품 2개를 찾아 출하 1개와 공장 내 보류 1개를 구분했습니다.

| 현장에서 묻는 질문 | 실행 방법 |
|---|---|
| 같은 번호를 쓰는 공급사·품목은 무엇인가요? | [후보 목록 q09](kits/full/sql/queries/q09_lot_candidates.sql)에서 로트 ID를 고릅니다. 모호한 번호로 보류를 실행하면 중단됩니다. |
| 과거에 장착했던 완제품과 출하처는 어디인가요? | [정방향 q02](kits/full/sql/queries/q02_forward_recall.sql)로 고객 후보와 분산 범위를 확인합니다. [역방향 q01](kits/full/sql/queries/q01_backward_genealogy.sql)로 부모 로트를 확인합니다. |
| 출하 당시와 현재 구성은 어떻게 다른가요? | [시점 비교 q08](kits/full/sql/queries/q08_shipment_membership.sql)은 과거 노출, 출하 시점, 현재 상태를 나란히 반환합니다. [보류 q03](kits/full/sql/queries/q03_contain_in_plant_holds.sql)은 현재 공장 안에 남은 대상에만 기록합니다. |
| 같은 측정 ID에 값이 다르면 어떻게 되나요? | [수집기](kits/full/edge/edge_store_and_forward.py)가 신규·동일 재전송·충돌 수를 분리합니다. 원본은 보존하고 충돌은 SQLite에 격리합니다. |

Lite에서도 `FIN-300`과 20단계 제한을 제거했습니다. 출하 이력이 없는 중간제품을 선택하려면 `finished_part_no`를 지정합니다.

**[신규 설치·기존 DB 이전·GS1·EPCIS 예제와 판정 기준](docs/upgrade-0.2.md)** · [검증 근거와 참고한 구현](docs/references.md)

[설치하기](#install) · [프로파일 선택](#profiles) · [아키텍처](#architecture) · [24개 통제와 파이프라인](#controls) · [CLI 명령](#commands) · [용량 계산](#capacity) · [저장소 구조](#repo-tree) · [검증 범위](#verification)

---

<a name="install"></a>

## 🚀 설치하고 바로 시작하기

**준비물**은 Node.js `22.16.0` 이상, Git, 사용할 호스트 CLI(`agy` · `claude` · `codex`)입니다. CLI와 24개 정적 검사 엔진은 **런타임 외부 npm 의존 0개**로 로컬에서 동작합니다.

플러그인 저장소와 대상 프로젝트를 서로 다른 폴더에 둔 뒤 아래 명령을 실행하세요.

```sh
git clone --branch v0.2.0 https://github.com/Technoetic/pg-traceability.git
cd pg-traceability
```

사용하는 호스트에 맞는 **한 줄**을 실행합니다. (`--scaffold --profile full` 또는 `lite`를 붙이면 즉시 PG 17 키트를 생성하고 24개 통제를 검사합니다.)

**Antigravity CLI (`agy`)**

```sh
node scripts/install.cjs --host agy --project "../my-mes-db" --scaffold --profile full --start-agent
```

**Claude Code (`claude`)**

```sh
node scripts/install.cjs --host claude --project "../my-mes-db" --scaffold --profile full --start-agent
```

**Codex (`codex`)**

```sh
node scripts/install.cjs --host codex --project "../my-mes-db" --scaffold --profile full --start-agent
```

> [!NOTE]
> 이미 호스트에 플러그인을 등록했다면 대상 프로젝트에서 바로 스킬을 호출할 수 있습니다: `agy`에서는 <kbd>/pg-traceability</kbd>, Claude Code에서는 <kbd>/pg-traceability:pg-traceability</kbd>, Codex에서는 <kbd>$pg-traceability:pg-traceability</kbd>.

---

<a name="profiles"></a>

## 🧩 두 가지 PostgreSQL 17 프로파일 (Full vs Lite)

제조 현장의 규제 수준과 공장 규모에 따라 **Full**과 **Lite** 중 하나를 선택해 스캐폴드할 수 있습니다.

| 구분 | Full 프로파일 (`kits/full`) | Lite 프로파일 (`kits/lite`) |
| :--- | :--- | :--- |
| **적용 현장** | 다중 공장·고규제 자동차/의료/배터리(ISA-95 · IATF 16949 · ISO 13485 · 21 CFR Part 11 · EU Battery Regulation) | 단일 공장·중소 조립라인·빠른 PoC 및 1차 추적성 구축 |
| **핵심 스키마** | **업무 14개 + 수신·EPCIS 3개 + 감사 2개** (`master.*` · `mes.*` 출하 포함 · 월별 파티션 `trace.*` · `audit.*` SHA-256 해시 체인) | **업무 3개 + 정정 1개** (`trace_object` · `trace_event` · `genealogy_edge`) + 보강 `event_correction` & `v_effective_event` |
| **시간 정렬 키** | PG 17 네이티브 `trace.uuidv7()` (RFC 9562 + `pgcrypto`) | `BIGINT GENERATED ALWAYS AS IDENTITY` + `event_time` |
| **설비 교정·인터락** | `btree_gist` 비중복 기간 제약 + 파티션 전파 교정 트리거(`23503`) + 4종 인터락 함수 | `pg_advisory_xact_lock` 기반 멱등 수집 (`trace_writer` `UPDATE/DELETE` 물리 차단) |
| **격리·감사** | 전 테이블·잎 파티션 다중 공장 RLS(`FORCE` + `NULLIF`) + Append-Only 해시 체인 + 꼬리 절단 검증 | 역할 분리(`trace_owner` · `trace_writer` · `trace_reader`) + `ALTER DEFAULT PRIVILEGES` |
| **현장 수집·운영** | Python 3.11+ SQLite WAL Store-and-Forward 워커 + Patroni/HAProxy/Keepalived/PgBouncer/pgBackRest/Prometheus 설정 12종 | 단일 서버 PostgreSQL 17 튜닝 + PITR + `pg_hba.lite.conf` |

---

<a name="architecture"></a>

## 🌊 4계층 제조 추적성 아키텍처

```mermaid
flowchart LR
    subgraph EDGE["1. 현장 엣지 계층 (OT)"]
        PLC["PLC · 스캐너 · 검사기<br/>GS1-128 / DataMatrix"]:::cyan
        WAL["SQLite WAL 버퍼<br/>BEGIN IMMEDIATE · 오프라인 보존"]:::cyan
        PLC --> WAL
    end

    subgraph CORE["2. PostgreSQL 17 코어 (Full 14 + Lite 3 core tables)"]
        POOL["PgBouncer 1.26.1+<br/>transaction 풀 · user_lookup"]:::sky
        PART["월별 파티션 · btree_gist<br/>교정 트리거 · 인터락 · 재작업 CTE"]:::lime
        POOL --> PART
    end

    subgraph INTEGRITY["3. ALCOA+ 감사 · 다중 공장 RLS"]
        RLS["전 테이블·잎 파티션 RLS<br/>set_config('app.plant_id', ..., true)"]:::magenta
        LEDGER["audit.trace_events<br/>SHA-256 체인 + 꼬리 절단 검증"]:::magenta
        PART --> RLS
        PART --> LEDGER
    end

    subgraph OPS["4. HA · 백업 · 관측 · 검증"]
        HA["Patroni · HAProxy · Keepalived<br/>pgBackRest zst · Prometheus"]:::violet
        CI["verify-postgres.cjs<br/>PG 17 CI 33개 라이브 검증"]:::amber
        PART -.-> HA
        LEDGER -.-> CI
    end

    WAL -->|"COPY → 키·본문 대조 → 확인 또는 충돌 보존"| POOL

    classDef cyan fill:#0E4A4B,stroke:#00F5D4,stroke-width:2px,color:#F8FAFC
    classDef sky fill:#0F2942,stroke:#38BDF8,stroke-width:2px,color:#F8FAFC
    classDef lime fill:#233508,stroke:#C8FF00,stroke-width:2px,color:#F8FAFC
    classDef magenta fill:#4A0E2E,stroke:#FF2E93,stroke-width:2px,color:#F8FAFC
    classDef violet fill:#2E164A,stroke:#C084FC,stroke-width:2px,color:#F8FAFC
    classDef amber fill:#4A3008,stroke:#FFBB54,stroke-width:2px,color:#F8FAFC
```

---

<a name="controls"></a>

## 🛡️ 24개 정적 통제 항목과 검증 파이프라인

<details open>
<summary><strong>6개 분류 24개 통제 분포 및 엣지-DB-감사-검증 사이클</strong></summary>

| 6개 분류 통제 분포 (`T01`–`T24`) | 엣지 → PG 17 → ALCOA+/RLS → 검증 사이클 |
| :---: | :---: |
| <img src="docs/art/controls-by-category.svg" width="440" alt="PG 17 코어 4건, 스키마·파티셔닝 4건, 계보·리콜·인터락·GS1 4건, 엣지 배치 3건, 감사·RLS 4건, HA·풀링·백업·모니터링 5건"> | <picture><source media="(prefers-reduced-motion: reduce)" srcset="docs/art/pipeline-loop.png"><img src="docs/art/pipeline-loop.gif" width="420" alt="EDGE WAL, PG17 CORE, ALCOA+ RLS, VERIFY CI 4트랙 순환 애니메이션"></picture> |
| [24개 통제 전체 명세 (`docs/controls.md`)](docs/controls.md) | [PG 17 전환 및 검증 경계 (`docs/pg17-adaptation.md`)](docs/pg17-adaptation.md) |

</details>

> [!TIP]
> CI 파이프라인에 `node scripts/pg-trace.cjs check --project <dir> --fail-on-finding`을 연결하면 24개 통제 위반이나 숨겨진 양방향(BiDi) 유니코드 제어 문자가 발견될 때 종료 코드 `2`로 즉시 병합을 막을 수 있습니다.

---

<a name="commands"></a>

## 🛠️ CLI 명령 모음

### 1) 정적 감사 (24개 통제)

```sh
node scripts/pg-trace.cjs check --project "../my-mes-db" --profile auto --json
node scripts/pg-trace.cjs check --project kits/full --profile full --fail-on-finding
node scripts/pg-trace.cjs check --project kits/lite --profile lite --fail-on-finding
```

### 2) PostgreSQL 17 키트 스캐폴드 (`full` / `lite`)

```sh
node scripts/pg-trace.cjs scaffold --project "../my-mes-db" --profile full --out traceability --json
node scripts/pg-trace.cjs scaffold --project "../my-mes-db" --profile lite --out traceability-lite --json
```

스캐폴드의 JSON 결과에서 `manifestPath`를 확인하세요. 대상 프로젝트 루트의 `.pg-traceability/manifest.json`에 마지막 실행의 파일 경로, 크기와 SHA-256이 기록됩니다.

> [!WARNING]
> 스캐폴드는 기존 파일을 보호하기 위해 충돌 시 중단합니다. 의도적으로 덮어쓸 때만 `--force`를 사용하세요. 또한 스캐폴드 직후 `CHANGE_ME_*` 자리표시자와 사설 대역 CIDR(`pg_hba.conf`)을 현장 값으로 치환해야 합니다.

### 3) 일회용 PostgreSQL 검증 (기본 28건, 확장 33건)

```sh
# 로컬 PostgreSQL 17 바이너리로 일회용 클러스터 생성 -> 검증 -> 자동 정리
node scripts/verify-postgres.cjs --pg-bin "/usr/lib/postgresql/17/bin" --profile both --json

# 또는 로컬 Docker/CI postgres:17 컨테이너(127.0.0.1) 대상 검증
PGTRACE_FIXTURE_PASSWORD="<fixture-pw>" node scripts/verify-postgres.cjs \
  --disposable "postgresql://postgres@127.0.0.1:5432/postgres" --profile both --json
```


확장 검증은 Git 이력에 공개 `v0.1.0` 커밋이 있는 체크아웃에서 실행합니다. 별도 Python 3.12 환경에 검증 도구를 설치하세요.

```sh
python -m pip install -r test/requirements.txt
node scripts/verify-postgres.cjs --pg-bin "/usr/lib/postgresql/17/bin" --profile both --integration-python python --upgrade-test --json
# 선택 사항으로 GS1의 고정 버전 참조 파일 3개를 내려받아 해시와 규칙을 비교합니다.
python scripts/verify-standards.py --download
```

> [!CAUTION]
> `scripts/verify-postgres.cjs`는 일회용 테스트 DB를 생성·삭제하므로 **운영 서버나 원격 호스트에서 절대 실행하지 마세요.** 스크립트 자체가 비루프백 호스트(`127.0.0.1`/`::1` 외)와 URL 내 비밀번호 삽입을 하드 차단합니다.

---

<a name="capacity"></a>

## 🧮 15년 보관 및 Hot NVMe 이진/십진 용량 산정

SSD 제조사의 십진 TB($10^{12}$ B)와 파일시스템의 이진 TiB($2^{40}$ B) 차이, 그리고 인덱스 오버헤드와 비파티션 테이블(`serialized_units`, `unit_genealogy`, `ingest_receipts`)의 누적 증가를 반영하지 않으면 Hot NVMe 여유율을 과대평가하게 됩니다.

$$
\text{Headroom}_{\%} = \left(1 - \frac{V_{\text{hot,part}} + V_{\text{unpart}}(Y_{\text{hot}})}{D_{\text{TB}} \times \dfrac{10^{12}}{2^{40}}}\right) \times 100
$$

CLI에서 라인 수·생산 속도·보관 연한·NVMe 디스크 용량을 바꿔 즉시 산정할 수 있습니다.

```sh
node scripts/pg-trace.cjs capacity --lines 10 --rate 1 --days 300 --years 15 --disk-tb 7.68
```

---

<a name="repo-tree"></a>

## 🗂️ 저장소 구조

<!-- md-viz:start:repo-tree -->
```text
pg-traceability/                   ← Repository root
├── .agents/                       ← Codex 로컬 마켓플레이스 매니페스트
│   └── plugins/                   ← Installable plugin packages
├── .claude-plugin/                ← Claude Code 플러그인·마켓플레이스 매니페스트
│   ├── marketplace.json           ← JSON file
│   └── plugin.json                ← Plugin manifest
├── .codex-plugin/                 ← Codex 플러그인 매니페스트
│   └── plugin.json                ← Plugin manifest
├── .github/                       ← GitHub Actions CI (Node/Python + postgres:17 라이브 검증)
│   └── workflows/                 ← GitHub Actions CI definitions
├── docs/                          ← 24개 통제 문서 · PG 17 전환 매트릭스 · 참고문헌 · 시각화 자산
│   ├── art/                       ← 무설치 Python stdlib 생성 네온 SVG·GIF89a/PNG 자산
│   ├── controls.md                ← MD file
│   ├── pg17-adaptation.md         ← MD file
│   ├── references.md              ← 표준과 구현에 사용한 근거
│   └── upgrade-0.2.md             ← 설치·이전·사례별 SQL과 경계 조건
├── kits/                          ← PostgreSQL 17 제조 추적성 스캐폴드 키트 (Full / Lite)
│   ├── full/                      ← Full 프로파일 (핵심 14테이블 · 9질의 · Python 엣지 워커 · 12개 HA/운영 설정)
│   └── lite/                      ← Lite 프로파일 (3핵심 + event_correction · 4질의 · 단일 서버 PITR)
├── lib/                           ← Zero-dep 분석 엔진 (24개 통제 · 워크스페이스 가드 · 용량 산정 · 스캐폴드)
│   ├── capacity.cjs               ← CJS file
│   ├── controls.cjs               ← CJS file
│   ├── scaffold.cjs               ← CJS file
│   ├── unicode.cjs                ← CJS file
│   └── workspace.cjs              ← CJS file
├── scripts/                       ← CLI (pg-trace.cjs) · 호스트 설치기 · 루프백 DB 검증 · 문서 패리티 검사
│   ├── check-doc-parity.cjs       ← CJS file
│   ├── install-host.cjs           ← CJS file
│   ├── install.cjs                ← CJS file
│   ├── pg-trace.cjs               ← CJS file
│   ├── verify-postgres.cjs        ← 일회용 DB 검증 및 버전 이전 시험
│   ├── verify-scenarios.cjs       ← 리콜·시간 경계·정정 회귀 시험
│   ├── verify-edge.py             ← 동시성 및 생성 이력 비교
│   └── verify-standards.py        ← 고정 GS1 참조 파일 대조
├── skills/                        ← Antigravity(agy) · Claude Code · Codex 공통 에이전트 스킬
│   └── pg-traceability/           ← pg-traceability directory
├── test/                          ← Node.js(node:test) 단위·통합 테스트 & Python 엣지 워커 unittest
│   ├── cli-and-scaffold.test.cjs  ← CJS file
│   ├── controls.test.cjs          ← CJS file
│   ├── requirements.txt           ← 확장 검증용 Python 의존성
│   └── test_edge_worker.py        ← PY file
├── .gitattributes                 ← Project file
├── .gitignore                     ← Project file
├── LICENSE                        ← Open-source license
├── package.json                   ← 패키지 메타데이터 (Node >= 22.16.0, 런타임 외부 의존 0개)
├── plugin.json                    ← Antigravity CLI(agy) 플러그인 매니페스트
├── README.md                      ← 설치·사용·아키텍처·검증 안내 문서
└── SECURITY.md                    ← 보안 경계 및 취약점 보고 정책
```
<!-- md-viz:end:repo-tree -->

---

<a name="verification"></a>

## ✅ 검증 범위와 정직한 경계

| 검증 계층 | 대상 범위 | 검증 방식 |
| :--- | :--- | :--- |
| **PostgreSQL 17 라이브 실행 검증** | 기본 Full 20건과 Lite 8건에 분할·순환·출하 시점·GS1·EPCIS 시험이 포함됩니다. 확장 모드는 실제 수집기·동시 전송·자동 생성 이력 3건과 이전·롤백 2건을 더해 **Full 25건 + Lite 8건**을 검사합니다. | GitHub Actions `postgres:17` 서비스 컨테이너와 `scripts/verify-postgres.cjs` |
| **단위·통합·패리티 검증** | 24개 정적 통제(`T01`–`T24`) 양/음성 픽스처, 숨김 BiDi 유니코드 탐지, 심볼릭 링크 탈출 거부, 스캐폴드 충돌 가드, 용량 산정, Python SQLite WAL 엣지 워커(`set_config`·공장별 배치·`COPY`) | `npm test` (`node:test`), `npm run parity`, `python -m unittest discover -s test -v` |
| **정적·공식 문서 대조 검증** | Patroni 4.x, HAProxy, Keepalived, PgBouncer 1.26.1+, pgBackRest 2.57+, `pg_partman` 5.5.1+, `pgAudit`, TimescaleDB 2.23+, `postgres_exporter`, Prometheus/Alertmanager | 24개 정적 규칙(`T06`, `T07`, `T20`–`T24`) + 1차 공식 문서 대조 ([참고문헌](docs/references.md)) — 다중 노드 운영 환경에서 별도 장애 전환 시험 필요 |
| **규제·인증 경계** | IATF 16949, ISO 13485, EU Battery Regulation(2023/1542), FDA 21 CFR Part 11 | DB 기술 통제는 기록 무결성·추적성을 **지원**하며, 단독으로 인증을 보장하지 않음 (CSV/CSA 밸리데이션·SOP·PKI·정기 권한 검토는 조직 책임) |
