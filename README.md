# EPCIS & CBV

<div align="center">
  <a href="https://github.com/Technoetic/EPCIS-CBV/releases/tag/v0.15.0"><img src="docs/art/badge-release.svg" alt="릴리스 v0.15.0"></a>
  <a href="docs/pg17-adaptation.md"><img src="docs/art/badge-pg17.svg" alt="PostgreSQL 17 네이티브"></a>
  <a href="docs/controls.md"><img src="docs/art/badge-controls.svg" alt="24개 정적 통제 항목"></a>
  <a href="#profiles"><img src="docs/art/badge-profiles.svg" alt="Full 14개 및 Lite 3개 핵심 테이블 프로파일"></a>
  <a href="LICENSE"><img src="docs/art/badge-license.svg" alt="MIT 라이선스"></a>
</div>

<p align="center">
  <img src="docs/art/hero.svg" alt="EPCIS &amp; CBV 제조 이력 추적 플러그인">
</p>

거래처가 "EPCIS로 이력을 보내 달라"고 했을 때 쓰는 도구입니다. 만들고, 포장하고, 출하한 기록 파일이 GS1 표준 어휘에 맞는지 검사하고, 문제가 생긴 원료 로트가 어느 제품에 들어가 어디로 나갔는지 찾습니다. 파일은 내 컴퓨터 안에서만 읽고 밖으로 보내지 않습니다.

**EPCIS**는 언제 어디서 무엇이 일어났는지 적는 형식이고, **CBV**는 거기에 쓰는 낱말(출하, 수령, 운송 중 등)의 표준입니다. 둘 다 국제 표준 기구 GS1이 정했습니다.

| 하려는 일 | 바로 실행 | 안내 | 에이전트 스킬 |
|---|---|---|---|
| 보내거나 받은 파일의 낱말·단위·역할이 표준에 맞는지 검사 (어휘 180개) | `node scripts/epcis.cjs cbv demo` | [CBV 안내](docs/cbv.md) | [cbv](skills/cbv/SKILL.md) |
| 원료 로트에서 출하된 제품까지 추적 | `node scripts/epcis.cjs demo` | [EPCIS 안내](docs/epcis.md) | [epcis](skills/epcis/SKILL.md) |
| 제조 이력용 PostgreSQL 17 데이터베이스를 새로 만들거나 24개 항목 점검 | `node scripts/epcis.cjs check --project kits/full --profile full` | [통제 항목](docs/controls.md) | [traceability](skills/traceability/SKILL.md) |

**이런 일에는 맞지 않습니다:** XML 파일 읽기, 여러 회사가 접속하는 EPCIS 서버 운영, GS1 인증. [읽을 수 있는 것과 없는 것](#scope)에 대신 쓸 도구를 적었습니다.

[설치](#install) · [처음 해 보기](#first-run) · [결과 읽는 법](#results) · [읽을 수 있는 것](#scope) · [데이터베이스 키트](#profiles) · [명령 모음](#commands) · [버전별 변경](docs/whats-new.md) · [English](#english)

<a name="install"></a>

## 설치

Node.js 22.16 이상과 Git이 필요합니다. 추가 npm 패키지는 없습니다. **설치하지 않고 써도 됩니다.** 저장소를 받으면 아래 [처음 해 보기](#first-run)를 바로 실행할 수 있습니다.

```text
git clone --branch v0.15.0 https://github.com/Technoetic/EPCIS-CBV.git
cd EPCIS-CBV
```

Git이 없으면 [릴리스 페이지](https://github.com/Technoetic/EPCIS-CBV/releases/tag/v0.15.0)에서 `epcis-0.15.0.zip`을 받아 풀고 그 폴더에서 실행합니다. 설치 없이 구경만 하려면 브라우저로 여는 [어휘 검사 실습](https://github.com/Technoetic/EPCIS-CBV/releases/download/v0.15.0/epcis-cbv-v0.15.0.html)과 [출하 추적 실습](https://github.com/Technoetic/EPCIS-CBV/releases/download/v0.15.0/epcis-r7-v0.15.0.html)을 받으세요.

AI 에이전트에서 쓰려면 플러그인으로 등록합니다.

**Claude Code**

```text
claude plugin marketplace add Technoetic/EPCIS-CBV
claude plugin install epcis@epcis-local
```

**Codex**

```text
codex plugin marketplace add Technoetic/EPCIS-CBV@v0.15.0
codex plugin add epcis@epcis-local
```

**Antigravity CLI**는 받은 저장소 폴더에서 등록합니다.

```text
agy plugin install .
```

| 호스트 | 새 버전으로 올리기 | 지우기 |
|---|---|---|
| Claude Code | `claude plugin marketplace update epcis-local` 다음에 `claude plugin update epcis@epcis-local` | `claude plugin uninstall epcis@epcis-local` |
| Codex | `codex plugin marketplace remove epcis-local`을 실행하고 새 버전 번호로 위의 두 명령을 다시 실행 | `codex plugin remove epcis@epcis-local` |
| Antigravity CLI | 새 버전을 받아 그 폴더에서 `agy plugin install .` | `agy plugin disable epcis`로 끄기 |

[단계별 안내와 옛 이름(`pg-traceability`)에서 옮기기](docs/rename.md)

<details>
<summary>플러그인 등록과 데이터베이스 키트 복사를 한 번에 하기</summary>

키트를 넣을 **프로젝트 폴더가 이미 있어야 합니다.** 없으면 먼저 만드세요. `--host`에는 `claude`, `codex`, `agy` 중 하나를 씁니다.

```text
mkdir ../my-mes-db
node scripts/install.cjs --host claude --project ../my-mes-db --scaffold --profile full
```

`--start-agent`를 붙이면 설치 뒤 에이전트를 엽니다. 이때 `--skill cbv`, `--skill epcis`, `--skill traceability`로 시작할 일을 고릅니다.

</details>

<a name="first-run"></a>

## 처음 해 보기

내장된 예제입니다. 원료 로트 R7로 제품 두 개(1001, 1002)를 만들어 팔레트에 함께 실었다가 1002를 꺼내고, 출하 도크에서는 팔레트만 스캔했습니다. **나간 제품은 무엇일까요?**

```sh
node scripts/epcis.cjs demo --out r7.html
node scripts/epcis.cjs validate --file kits/full/examples/epcis/r7.json
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7
```

첫 줄은 브라우저로 여는 실습 파일을 만듭니다. 둘째 줄은 파일을 읽을 수 있는지 확인하고, 셋째 줄은 R7에서 출발해 출하까지 따라갑니다. 셋째 줄의 결과에서 중요한 부분만 옮기면 이렇습니다.

```text
"observed": true,                 ← R7이 문서에 나옵니다
"reviewRequired": false,          ← 사람이 다시 볼 것이 없습니다
"counts": { "produced": 2, "producedLots": 0, "shipped": 1, "shippedLots": 0,
            "received": 1, "receivedLots": 0, "nonConformant": 1 },
"shipped": [ "https://id.gs1.org/01/09520123456788/21/1001" ],
"alerts": []
```

제품 두 개를 만들었고 1001만 나갔습니다. 팔레트만 스캔했지만 포장과 해체 기록으로 알아냈습니다. 근거가 된 사건 번호는 `shipments`에 있습니다. 이름이 `Lots`로 끝나는 것은 일련번호 없이 수량으로만 적은 로트의 수입니다.

**내 파일로** 할 때는 `내-문서.json`과 찾을 로트의 번호를 바꿉니다. 번호는 파일에 적힌 그대로 복사하세요. 포장·해체·정정 기록이 다른 파일에 있으면 `--file`을 여러 번 써서 함께 넣습니다.

```text
node scripts/epcis.cjs validate --file 내-문서.json
node scripts/epcis.cjs cbv validate --file 내-문서.json --profile compatible
node scripts/epcis.cjs trace --file 내-문서.json --file 정정-문서.json --root <로트나 제품의 번호>
```

<a name="results"></a>

## 결과 읽는 법

**경고와 함께 나온 0은 "없음"이 아닙니다.** 로트 번호를 잘못 쳐도, 포장 기록이 빠져도 `shipped`는 0이 됩니다. 숫자보다 `reviewRequired`를 먼저 보세요.

| 보이는 것 | 뜻 |
|---|---|
| `reviewRequired: true` | 답이 틀렸거나 빠졌을 수 있습니다. `alerts`에 적힌 이유를 사람이 확인합니다. |
| `notices` | 알아 두면 좋은 정상적인 사실입니다. |
| 종료 코드 0 | 명령이 끝났습니다. 검토할 것이 남아 있을 수 있습니다. |
| 종료 코드 1 | 파일이나 명령이 잘못됐거나, 이 도구가 읽지 못하는 형식입니다. |
| 종료 코드 2 | 검사 결과가 "아니오"입니다. 해시나 서명이 맞지 않는 경우입니다. |
| 종료 코드 3 | 확인한 것이 없거나 너무 적어 판단하지 않았습니다. |

자동화에서는 `trace`, `statusBasis`, `blastRadius`, `weightedBlastRadius`, `judgmentProfile`에 `--fail-on-review`를 붙이세요. 검토할 것이 있으면 2로 끝납니다. [이유별 설명과 오류 코드](docs/results.md)

> [!TIP]
> Windows PowerShell 5.1에서 결과를 파일로 저장할 때 `>`를 쓰면 다음 명령이 그 파일을 읽지 못합니다. [저장하는 법](docs/results.md#save)

<a name="scope"></a>

## 읽을 수 있는 것과 없는 것

| 읽습니다 | 범위 |
|---|---|
| EPCIS 2.0 파일 | JSON과 JSON-LD. 파일마다 4 MiB, 한 번에 16개. 사건은 일반 문서 1,000건, 조회 결과 문서 10,000건까지 |
| 물건과 장소의 번호 | GS1 Digital Link(`https://id.gs1.org/…`)와 EPC URN(`urn:epc:…`). 같은 물건이면 이어서 추적합니다. |
| 데이터베이스 | 같은 컴퓨터의 PostgreSQL 17 |

| 하지 않습니다 | 대신 쓸 것 |
|---|---|
| **XML** (EPCIS 1.x, 2.0) | [OpenEPCIS 문서 변환기](https://github.com/openepcis/openepcis-document-converter)로 JSON으로 바꾼 뒤 읽습니다. XML과 JSON을 서로 바꾸고 1.2 XML을 2.0으로 올립니다. 회사 자료라면 웹 화면 대신 컴퓨터에서 도커로 돌리는 방법을 보세요. |
| 여러 사람이 접속하는 **EPCIS 서버** | [FasTnT](https://github.com/louisaxel-ambroise/epcis)는 EPCIS 1.2와 2.0의 수집·조회 서버입니다(C#, SQL Server·PostgreSQL·SQLite). [OpenEPCIS](https://openepcis.io/)는 서버와 상용 제품을 함께 냅니다. 무료 [커뮤니티판](https://github.com/openepcis/epcis-repository-ce)은 스스로 "운영용이 아니다"라고 밝히고 로그인 기능이 없습니다. |
| 내 프로그램에서 **사건을 만들어 보내기** | [epcis2.js](https://github.com/spotd-com/epcis2.js)는 자바스크립트로 EPCIS 2.0 사건을 만들고 서버로 보냅니다. |
| 해시를 다른 구현과 **교차 확인** | [참조 해시 계산기](https://github.com/RalphTro/epcis-event-hash-generator)(파이썬)는 XML도 읽습니다. 스스로 시연용이라고 밝힙니다. |
| 다른 PostgreSQL 버전 | 키트는 17만 시험했습니다. |
| **GS1 인증** | 이 도구의 통과는 인증이 아닙니다. 거래처나 GS1 회원기관에 확인하세요. |
| 기록된 이동이 **실제로 있었는지 증명** | 어떤 소프트웨어도 파일만으로는 증명하지 못합니다. 실물과 원장을 대조하세요. |

문서에 적힌 주소를 열거나 외부 사전을 내려받지 않습니다. 표준의 선택 기능 가운데 처리하지 않는 것은 [EPCIS 안내](docs/epcis.md#scope)에 있습니다. 대안의 설명은 2026-12-26에 각 프로젝트의 공개 페이지에서 확인했고, 직접 설치해 비교하지는 않았습니다.

<a name="profiles"></a>

## PostgreSQL 17 키트

제조 이력을 데이터베이스에 쌓으려는 개발자용입니다. 표 정의, 조회문, 설정 예시를 프로젝트에 복사합니다. 기존 MES 테이블을 바꾸거나 이전해 주지는 않습니다.

| | Full (`kits/full`) | Lite (`kits/lite`) |
|---|---|---|
| 맞는 곳 | 공장이 여럿이거나 감사 기록이 필요한 곳 | 공장 하나, 시범 구축 |
| 테이블 | 업무 14개 + 수신·EPCIS 3개 + 감사 2개 | 업무 3개 + 정정 1개 |
| EPCIS | 다섯 사건 유형을 DB에 저장·조회 | 파일 검사와 추적은 같은 명령으로 |
| 설비 교정 | 교정 기간이 겹치거나 작업 시간을 덮지 못하면 거부 | 없음 |
| 공장 격리·감사 | 행 단위 권한(RLS)과 SHA-256으로 이어 붙인 기록 | 소유·쓰기·읽기 역할 분리 |
| 현장 수집 | 연결이 끊기면 현장 PC의 SQLite에 쌓았다가 보내는 파이썬 프로그램 | 없음 |
| 운영 설정 예시 | Patroni, HAProxy, Keepalived, PgBouncer, pgBackRest, Prometheus | 단일 서버 설정 |

```sh
mkdir ../my-mes-db
node scripts/epcis.cjs scaffold --project ../my-mes-db --profile full --out traceability
node scripts/epcis.cjs check --project ../my-mes-db --profile full --fail-on-finding
```

설치 순서, 바꿀 값, 확인하는 명령은 결과 폴더의 `README.md`에 있습니다. 대상 폴더의 `.pg-traceability/manifest.json`에는 복사한 파일의 크기와 SHA-256이 남고, 다시 만들어도 앞선 목록은 `manifest-<시각>.json`으로 남습니다. 같은 이름의 파일이 있으면 멈추며, 덮어쓰려면 `--force`를 줍니다. 결과 폴더나 그 위 폴더가 심볼릭 링크나 정션이면 `--force`를 줘도 만들지 않습니다.

> [!WARNING]
> `ops/`의 설정은 예시입니다. `REPLACE_WITH_…`로 적힌 비밀번호와 키, 예시 주소 `10.10.20.x`, `keepalived.conf`의 `auth_pass`를 현장 값으로 바꾸기 전에는 쓰지 마세요.

[설치와 이전, 기존 MES 계보에 연결하기](docs/upgrade-0.2.md) · [DB에 사건 넣고 찾기](docs/epcis.md#postgres) · [PG 17에서 달라진 점](docs/pg17-adaptation.md)

<a name="capacity"></a>

**디스크 용량**은 라인 수와 생산 속도로 어림합니다. 결과는 범위로 나옵니다. 행 크기는 합성 데이터로 잰 값이고, 나쁜 쪽 끝은 1.5배로 잡은 가정입니다. 감사 원장, EPCIS 사건, WAL, 백업은 들어 있지 않으니 디스크를 사기 전에 실제 테이블을 재어 보세요. SSD 제조사의 TB와 파일시스템의 TiB는 약 9% 다르며 결과에 둘 다 나옵니다.

```sh
node scripts/epcis.cjs capacity --lines 10 --rate 1 --days 300 --years 15 --disk-tb 7.68
```

<a name="commands"></a>

## 명령 모음

모두 `node scripts/epcis.cjs` 뒤에 붙입니다. 짧게 `epcis`로 쓰려면 [CLI 등록](docs/rename.md#cli)을 보세요.

| 명령 | 하는 일 | 안내 |
|---|---|---|
| `validate` | EPCIS 파일을 읽을 수 있는지 검사 | [수집 규칙](docs/epcis.md#profile) |
| `cbv` | 낱말 찾기, 발신·수신 검사, 표기 변환, 거래처 대조 | [CBV 안내](docs/cbv.md) |
| `trace` | 로트나 제품에서 출하까지 추적 | [결과 읽기](docs/epcis.md#read-trace) |
| `query` | 조건에 맞는 사건 찾기 | [조회 조건](docs/epcis.md#query) |
| `hash` | 사건 내용의 표준 해시 계산과 대조 | [해시](docs/epcis.md#hash) |
| `fold` | 특정 시점에 알고 있던 이력 재구성 | [시점 재구성](docs/epcis.md#fold) |
| `dl` | 식별자 표기 변환과 검사 | [식별자 변환](docs/epcis.md#dl) |
| `dte` | 증명서 봉투에 담기, 대조, 식별자 가리기 | [서명과 가리기](docs/signing.md) |
| `check` | 데이터베이스 프로젝트의 24개 항목 점검 | [통제 항목](docs/controls.md) |
| `scaffold`, `capacity` | 키트 복사, 용량 어림 | [위 절](#profiles) |
| `capture`, `serve` | DB에 저장, 로컬 실습용 HTTP | [DB와 HTTP](docs/epcis.md#postgres) |
| `contracts` | 아래의 선택 기능 24가지 | |

```sh
node scripts/epcis.cjs cbv lookup shipping
node scripts/epcis.cjs cbv validate --file kits/full/examples/cbv/route.json
node scripts/epcis.cjs query --file kits/full/examples/epcis/r7.json --where kits/full/examples/epcis/r7-query.json
node scripts/epcis.cjs hash --file kits/full/examples/epcis/r7.json --index 5
node scripts/epcis.cjs dl translate --value urn:epc:id:sgtin:234567890.1123.9999 --to dl
```

### 선택 기능 `contracts`

**처음에는 몰라도 됩니다.** 회수 범위를 넓게 잡을 때 `blastRadius`부터 보세요. 표준이 아니라 이 프로젝트가 정한 기능입니다. **연구** 표시는 물류 밖의 연구(인공지능, 천문, 생물, 수학)에서 방법을 가져온 것으로, 없어도 검사와 추적에는 지장이 없습니다. [출처와 가져온 범위](docs/references.md)

| 쓰임 | 하위 명령 | 하는 일 | |
|---|---|---|---|
| 회수 범위 | `blastRadius` | 회수 대상이 될 수 있는 물건을 넓게 찾기 | 연구 |
| | `weightedBlastRadius` | 원료가 제품에서 차지하는 비율까지 계산 ([읽는 법](docs/cbv.md#weighted-lineage)) | |
| | `statusBasis` | 출하·수령이 직접 스캔인지 추론인지 구분 | 연구 |
| | `lineageLeadTime` | 투입부터 완성까지 걸린 시간 | 연구 |
| 판정 보관 | `validationReceipt`, `verifyReceipt` | 어떤 규칙으로 검사했는지 남기고 원본과 대조 ([읽는 법](docs/cbv.md#receipt)) | 연구 |
| | `withdrawalImpact` | 틀린 규칙에 기댄 옛 판정 찾기 | 연구 |
| | `judgmentProfile`, `judgmentStaleness` | 판정 기준을 남기고, 그 뒤 입력이 바뀌었는지 확인 | 연구 |
| 서명 | `signArtifact`, `verifyArtifact` | JSON 파일에 서명하고 확인 ([따라 하기](docs/signing.md)) | |
| | `transparencyLog`, `transparencyReceipt`, `transparencyConsistency`, `verifyTransparency` | 나중에 바꾸면 드러나는 로그 만들기와 확인 ([따라 하기](docs/signing.md#log)) | |
| 단위 | `convertUnit`, `auditUnit` | 같은 측정 유형 안에서 환산, 폐기된 단위 코드 찾기 | |
| 식별자·조회 | `identifierRetirementChain` | 옛 표기에 대응하는 새 표기 제안 | 연구 |
| | `queryWindowDisclosure` | 조회에 적용한 조건과 잘린 건수 표시 | 연구 |
| 분석 | `lotCooccurrence` | 함께 쓰인 원료·설비 찾기. 원인이라는 증거는 아닙니다. | 연구 |
| | `sensorTraceAnomaly` | 온도 등 측정값에서 튀는 구간 찾기 ([한계](docs/sensor-benchmark.md)) | 연구 |
| 도구 자체 점검 | `conformanceSuite`, `evidenceCoverage`, `tableReport` | 검사 규칙과 어휘·단위표가 온전한지 확인 | 연구 |

옵션은 `node scripts/epcis.cjs contracts <이름> --help`로 봅니다. `<이름>`을 빼면 목록이 나옵니다.

<details>
<summary>실행 예</summary>

```sh
node scripts/epcis.cjs contracts blastRadius --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7
node scripts/epcis.cjs contracts weightedBlastRadius --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7 --convert-units
node scripts/epcis.cjs contracts statusBasis --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7
node scripts/epcis.cjs contracts lineageLeadTime --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7
node scripts/epcis.cjs contracts validationReceipt --file kits/full/examples/epcis/r7.json > receipt.json
node scripts/epcis.cjs contracts verifyReceipt --receipt receipt.json --file kits/full/examples/epcis/r7.json
node scripts/epcis.cjs contracts withdrawalImpact --receipt receipt.json
node scripts/epcis.cjs contracts judgmentProfile --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7 --profile baseline > judgment.json
node scripts/epcis.cjs contracts judgmentStaleness --judgment judgment.json --file kits/full/examples/epcis/r7.json
node scripts/epcis.cjs contracts convertUnit --value 1500 --from GRM --to KGM
node scripts/epcis.cjs contracts auditUnit --code KGM --code 84  # 종료 코드 2
node scripts/epcis.cjs contracts identifierRetirementChain --term-group BizStep --term shipping
node scripts/epcis.cjs contracts queryWindowDisclosure --file kits/full/examples/epcis/r7.json --where kits/full/examples/epcis/r7-query.json
node scripts/epcis.cjs contracts lotCooccurrence --file kits/full/examples/epcis/r7.json
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain.json
node scripts/epcis.cjs contracts conformanceSuite
node scripts/epcis.cjs contracts evidenceCoverage
node scripts/epcis.cjs contracts tableReport
```

`auditUnit`의 예가 2로 끝나는 것은 `84`가 폐기된 단위 코드이기 때문입니다. `sensorTraceAnomaly`의 예는 측정값이 하나뿐이라 점수를 매기지 않고 `insufficient: true`를 냅니다. 서명과 로그의 여섯 가지는 [차례대로 따라 하는 안내](docs/signing.md)에 있습니다.

</details>

<details>
<summary>PostgreSQL 키트를 직접 시험하기 (기본 39건, 확장 45건)</summary>

시험용 데이터베이스를 새로 만들고 지웁니다. **운영 서버에서 실행하지 마세요.** 같은 컴퓨터(`127.0.0.1`, `::1`)가 아닌 주소와 비밀번호가 든 주소는 거부합니다. `--pg-bin`에는 PostgreSQL 17 실행 파일이 있는 폴더를 적습니다. 비밀번호는 환경 변수 `PGTRACE_FIXTURE_PASSWORD`로 넘깁니다.

```text
node scripts/verify-postgres.cjs --pg-bin "/usr/lib/postgresql/17/bin" --profile both --json
node scripts/verify-postgres.cjs --disposable "postgresql://postgres@127.0.0.1:5432/postgres" --profile both --json
```

확장 45건은 현장 수집 프로그램과 옛 버전에서의 이전까지 시험합니다. `v0.1.0`과 `v0.2.0`이 Git 이력에 있어야 하고 별도 파이썬 3.12 환경을 씁니다. 표준 대조 명령은 GS1의 공개 파일을 내려받습니다.

```text
python -m pip install -r test/requirements.txt
node scripts/verify-postgres.cjs --pg-bin "/usr/lib/postgresql/17/bin" --profile both --integration-python python --upgrade-test --json
python scripts/verify-standards.py --download
```

</details>

<a name="architecture"></a>

## 키트의 구조

현장 PC가 측정값을 모아 보내고, PostgreSQL이 이력과 감사 기록을 쌓습니다. EPCIS 문서는 별도 함수로 들어옵니다.

<details>
<summary>구조 그림</summary>

```mermaid
flowchart LR
    subgraph EDGE["1. 현장 PC"]
        PLC["PLC · 스캐너 · 검사기<br/>GS1-128 / DataMatrix"]:::cyan
        WAL["SQLite 대기열<br/>연결이 끊겨도 보존"]:::cyan
        PLC --> WAL
        DOC["EPCISDocument 2.0<br/>다섯 사건 유형 · CBV 180개 어휘"]:::cyan
    end

    subgraph CORE["2. PostgreSQL 17 (Full 14 + Lite 3 핵심 테이블)"]
        POOL["PgBouncer 1.26.1+<br/>transaction 풀"]:::sky
        PART["월별 파티션 · 교정 트리거<br/>인터락 · 재작업 조회"]:::lime
        POOL --> PART
        EX["trace.capture_epcis<br/>trace.query_epcis"]:::lime
        EX --> REPLAY["출하 시점 재현<br/>직접 관찰과 추론"]:::sky
    end

    subgraph INTEGRITY["3. 감사 · 공장 격리"]
        RLS["행 단위 권한(RLS)<br/>app.plant_id"]:::magenta
        LEDGER["audit.trace_events<br/>SHA-256 체인"]:::magenta
        PART --> RLS
        PART --> LEDGER
    end

    subgraph OPS["4. 운영 · 검증"]
        HA["Patroni · HAProxy · Keepalived<br/>pgBackRest · Prometheus"]:::violet
        CI["verify-postgres.cjs<br/>PG 17 CI 45개 라이브 검증"]:::amber
        PART -.-> HA
        LEDGER -.-> CI
    end

    DOC --> EX
    EX --> RLS
    WAL -->|"키와 본문을 대조해 확인하거나 충돌로 보존"| POOL

    classDef cyan fill:#0E4A4B,stroke:#00F5D4,stroke-width:2px,color:#F8FAFC
    classDef sky fill:#0F2942,stroke:#38BDF8,stroke-width:2px,color:#F8FAFC
    classDef lime fill:#233508,stroke:#C8FF00,stroke-width:2px,color:#F8FAFC
    classDef magenta fill:#4A0E2E,stroke:#FF2E93,stroke-width:2px,color:#F8FAFC
    classDef violet fill:#2E164A,stroke:#C084FC,stroke-width:2px,color:#F8FAFC
    classDef amber fill:#4A3008,stroke:#FFBB54,stroke-width:2px,color:#F8FAFC
```

</details>

<a name="controls"></a>

## 24개 점검 항목

`check`는 이 키트와 키트를 복사해 고친 프로젝트를 위한 점검입니다. 다른 구조의 데이터베이스에서는 판단하지 못하는 항목이 많고, 그런 항목은 `not_checked`(확인하지 못함)로 나옵니다. **`not_checked`는 통과가 아닙니다.** 다 확인하지 못했으면 종료 코드가 3이고, CI에서 `--fail-on-finding`을 붙이면 문제가 있을 때 2로 끝납니다.

[항목별로 무엇을 보고 무엇을 못 보는지](docs/controls.md)

<details>
<summary>분류별 항목 수와 데이터 흐름 그림</summary>

<p align="center">
  <img src="docs/art/kpi-overview.svg" alt="정적 통제 24건, Full 핵심 14개와 Lite 핵심 3개 테이블, 확장 데이터베이스 시험 45개, 외부 npm 의존성 0개">
</p>

| 24개 항목의 분류 | 데이터가 지나는 순서 |
| :---: | :---: |
| <img src="docs/art/controls-by-category.svg" width="440" alt="PG 17 코어 4건, 스키마와 파티션 4건, 계보·리콜·인터락·GS1 4건, 현장 수집 3건, 감사와 권한 4건, 고가용성·풀링·백업·모니터링 5건"> | <picture><source media="(prefers-reduced-motion: reduce)" srcset="docs/art/pipeline-loop.png"><img src="docs/art/pipeline-loop.gif" width="420" alt="차례대로 네 칸. 현장 PC: 먼저 로컬에 저장하고, 끊겨도 잃지 않게 다시 보냄. PostgreSQL 17: 재전송과 충돌을 가려 월별로 나누어 저장. 감사와 공장 격리: 바뀐 기록을 해시로 이어 남기고 공장별로 분리. 검증: 일회용 데이터베이스에서 회수 시나리오를 실행"></picture> |

</details>

<a name="verification"></a>

## 검증 범위와 한계

| 무엇을 | 어떻게 확인했나 | 확인하지 않은 것 |
|---|---|---|
| PostgreSQL 17 키트 | GitHub Actions에서 실제 데이터베이스로 실행합니다. 확장 시험은 Full 37건 + Lite 8건입니다. | 대용량 성능, 여러 서버의 장애 전환 |
| 검사 규칙과 추적 | `npm test`와 합성 예제로 확인합니다. 규칙 코드에 [오류를 심어](docs/cbv.md#planted-errors) 시험이 알아채는지도 봅니다. | 실제 거래처 자료에서의 정확도. 시험을 통과해도 규칙이 표준과 똑같다는 뜻은 아닙니다. |
| 표준 어휘와 단위 | GS1과 QUDT의 고정한 파일과 대조합니다. | 그 뒤에 바뀐 표준 |
| Patroni, HAProxy, Keepalived, PgBouncer, pgBackRest, Prometheus 설정 | [공식 문서](docs/references.md)와 대조한 정적 점검뿐입니다. | 실제 구성에서의 동작. 현장에서 따로 시험하세요. |
| IATF 16949, ISO 13485, EU 배터리 규정, FDA 21 CFR Part 11 | 기록을 남기고 지키는 데 도움이 됩니다. | 규제 준수. 이 도구로 인증을 받은 것이 되지 않습니다. 절차, 권한 검토, 밸리데이션은 회사가 해야 합니다. |

보안 문제는 [SECURITY.md](SECURITY.md)의 방법으로 알려 주세요.

<a name="repo-tree"></a>

<details>
<summary><strong>저장소 구조</strong></summary>

<!-- md-viz:start:repo-tree -->
```text
EPCIS-CBV/
├── .agents/, .codex-plugin/       ← Codex가 읽는 플러그인 목록과 정보
├── .claude-plugin/                ← Claude Code가 읽는 플러그인 목록과 정보
├── .github/workflows/             ← 시험과 릴리스 자동 실행
├── assets/                        ← 아이콘
├── docs/
│   ├── art/                       ← README 그림
│   ├── cbv.md                     ← 어휘 검사, 검증 기록, 단위
│   ├── controls.md                ← 24개 점검 항목
│   ├── epcis.md                   ← 추적, 조회, DB 저장, 로컬 HTTP
│   ├── pg17-adaptation.md         ← PostgreSQL 17에 맞춘 선택과 이유
│   ├── references.md              ← 표준과 참고한 연구
│   ├── releases/                  ← 버전별 릴리스 안내
│   ├── releasing.md               ← 새 버전을 공개하는 방법
│   ├── rename.md                  ← 설치, 갱신, 제거, 옛 이름에서 옮기기
│   ├── results.md                 ← 결과, 종료 코드, 파일 저장
│   ├── sensor-benchmark.md        ← 센서 탐지 방식 비교
│   ├── signing.md                 ← 서명, 투명성 로그, 식별자 가리기
│   ├── upgrade-0.2.md             ← 키트 설치와 MES 계보 연결
│   └── whats-new.md               ← 버전별로 달라진 점
├── kits/
│   ├── full/                      ← Full 키트. epcis/는 명령의 본체, examples/는 합성 예제
│   └── lite/                      ← Lite 키트
├── lib/                           ← 24개 점검 규칙, 키트 복사, 용량 어림
├── scripts/
│   ├── epcis.cjs                  ← 명령줄 시작점
│   ├── pg-trace.cjs               ← v0.3 이하 이름의 시작점
│   ├── install.cjs                ← 플러그인 등록과 키트 복사
│   ├── install-host.cjs           ← 호스트별 등록 명령
│   ├── check-doc-parity.cjs       ← 문서와 코드의 숫자·버전 대조
│   ├── release.cjs                ← 릴리스 파일 만들기와 대조
│   ├── benchmark-sensor.cjs       ← 센서 탐지 방식 비교
│   ├── verify-cbv.cjs             ← CBV 판정 40건 재현
│   ├── verify-planted.cjs         ← 심은 오류를 시험이 잡는지 확인
│   ├── verify-epcis.cjs           ← DB 수집·조회와 로컬 HTTP 시험
│   ├── verify-postgres.cjs        ← 시험용 DB 만들기, 시험, 정리
│   ├── verify-scenarios.cjs       ← 회수와 시간 경계 시험
│   ├── verify-edge.py             ← 현장 수집 프로그램 시험
│   ├── verify-standards.py        ← GS1 공개 파일과 대조
│   └── verify-unit-table.py       ← 단위표를 UN/CEFACT·QUDT와 대조
├── skills/                        ← 에이전트 스킬 세 개(cbv, epcis, traceability)
├── test/                          ← 자동 시험
├── LICENSE                        ← MIT
├── SECURITY.md                    ← 보안 범위와 신고 방법
├── package.json                   ← 버전과 npm 명령
└── plugin.json                    ← Antigravity CLI 플러그인 정보
```
<!-- md-viz:end:repo-tree -->

**버전을 올리는 PR을 `main`에 병합하면 곧 전체 공개됩니다.** 병합 전에 [릴리스하기](docs/releasing.md)를 확인하세요.

</details>

<a name="english"></a>

<details>
<summary><strong>English summary</strong></summary>

EPCIS & CBV is an offline command-line tool and agent plugin for GS1 EPCIS 2.0 event files. It checks the vocabulary (CBV 2.0), traces a material lot through transformation, packing and shipping, and provides PostgreSQL 17 schemas for manufacturing traceability. It needs Node.js 22.16 or later and has no npm dependencies. The guides are in Korean; commands, field names and the agent skills are in English.

- **Try it:** clone the repository as shown under [설치](#install), then run `node scripts/epcis.cjs demo`.
- **Your file:** `node scripts/epcis.cjs validate --file <your-file.json>`, then `node scripts/epcis.cjs trace --file <your-file.json> --root <identifier>`.
- **Read the result:** if `reviewRequired` is `true`, the answer may be wrong or incomplete. Look at `alerts`. A zero with an alert does not mean "none".
- **Limits:** JSON and JSON-LD only, no XML. No GS1 certification. The HTTP server is a local lab, not a multi-user repository. A valid result does not prove that a recorded movement took place.

</details>
