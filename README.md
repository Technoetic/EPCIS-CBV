# EPCIS & CBV

<div align="center">
  <a href="https://github.com/Technoetic/EPCIS-CBV/releases/tag/v0.14.1"><img src="docs/art/badge-release.svg" alt="릴리스 v0.14.1"></a>
  <a href="docs/pg17-adaptation.md"><img src="docs/art/badge-pg17.svg" alt="PostgreSQL 17 네이티브"></a>
  <a href="docs/controls.md"><img src="docs/art/badge-controls.svg" alt="24개 정적 통제 항목"></a>
  <a href="#profiles"><img src="docs/art/badge-profiles.svg" alt="Full 14개 및 Lite 3개 핵심 테이블 프로파일"></a>
  <a href="LICENSE"><img src="docs/art/badge-license.svg" alt="MIT 라이선스"></a>
</div>

<p align="center">
  <img src="docs/art/hero.svg" alt="EPCIS &amp; CBV 제조 이력 추적 플러그인">
</p>

**EPCIS & CBV**는 제조·물류 사건에 쓰인 GS1 어휘를 검사하고, PostgreSQL 17에 쌓인 이력에서 출하 당시의 제품 구성을 재현합니다. **EPCIS**는 어떤 사건이 일어났는지 기록하고, **CBV**는 그 사건에 적힌 업무 단계와 상태 등이 무엇을 뜻하는지 정합니다.

| 하려는 일 | 스킬 | 바로 실행 |
|---|---|---|
| 표준 어휘 180개 조회, 발신·수신 검사, 단위와 역할 점검 | [cbv](skills/cbv/SKILL.md) | `node scripts/epcis.cjs cbv demo` |
| 다섯 가지 사건 수집·조회, 출하와 정정 이력 재현 | [epcis](skills/epcis/SKILL.md) | `node scripts/epcis.cjs demo` |
| 제조 이력 데이터베이스 24개 통제 점검 | [traceability](skills/traceability/SKILL.md) | `node scripts/epcis.cjs check --project kits/full --profile full` |

**EPCIS & CBV v0.14.1**의 저장소는 [Technoetic/EPCIS-CBV](https://github.com/Technoetic/EPCIS-CBV)입니다. Antigravity CLI, Claude Code, Codex의 설치 ID와 CLI 명령은 `epcis`입니다. PostgreSQL 17 스키마를 유지합니다. [설치와 이전 안내](docs/rename.md) · [릴리스 안내](docs/releases/v0.14.1.md) · [개발 근거](docs/references.md)

<p align="center">
  <img src="docs/art/kpi-overview.svg" alt="정적 통제 24건, Full 핵심 14개/Lite 핵심 3개 프로파일, 확장 라이브 DB 검증 45개 시나리오, 외부 npm 의존성 0개 요약 지표">
</p>

> [!IMPORTANT]
> 이 플러그인은 **PostgreSQL 17**을 대상으로 합니다. 교정 유효 기간은 `btree_gist` 제외 제약과 작업 검증 트리거로 확인합니다. 작업 전체를 포괄하는 성적서 한 건이 필요합니다. 정적 통제 `T01`은 알려진 PG 18 전용 구문과 제거된 파라미터를 검사합니다. [PG 17 전환 매트릭스](docs/pg17-adaptation.md)


센서 이상 탐지 비교는 `npm run benchmark:sensor`로 재현할 수 있습니다. [시험 데이터와 지표 설명](docs/sensor-benchmark.md)

## v0.9.0에서 출하 근거 확인하기

팔레트에서 제품을 꺼낸 기록에 저장 시각이 없다면 그 시점의 출하 후보는 두 개일 수 있습니다. 아래 [R7 합성 이력](kits/full/examples/epcis/r7-review.json)에는 두 팔레트에 동시에 담긴 제품도 있습니다.

```sh
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7-review.json --root https://id.gs1.org/01/09520123456795/10/R7 --as-of-record-time 2026-12-16T06:00:00Z --disclosure --single-parent
```

- `counts.shipped`는 2입니다. `alerts`에는 `UNKNOWN_RECORD_TIME`과 `PACKING_PARENT_CONFLICT`가 함께 표시됩니다. `shipments[0].packingEvidence`에서 제품별로 스캔된 경로 수와 포장 사건을 확인합니다. [출하 판정 읽기](docs/epcis.md#trace-evidence)
- [센서 분석](docs/sensor-benchmark.md)은 측정 공백을 가로지르는 창을 제외합니다. 이웃이 부족하면 점수 계산을 보류합니다.
- [CBV 단위 검사](docs/cbv.md#unit-table)는 72개 측정 유형과 112개 단위 코드에서 검토한 127개 조합을 구분합니다. 전압에 섭씨를 쓰면 오류이고 확인하지 못한 조합에는 경고를 남깁니다.

## v0.10.0 옵트인 보증 계약

기본 출력은 v0.9.0과 같습니다. 아래 세 계약은 명시적으로 켤 때만 동작합니다.

```sh
node scripts/epcis.cjs contracts conformanceSuite
node scripts/epcis.cjs cbv validate --file kits/full/examples/epcis/r7.json --profile compatible --receipt --mask
node scripts/epcis.cjs contracts blastRadius --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7 --budget 100
```

- **적합성 스위트**는 invalid 문서마다 규칙 하나만 위반하고 기대 (오류 코드, JSON Pointer) 쌍을 선언합니다. v0.11.0부터 판정에 나올 수 있는 모든 규칙 코드를 케이스 42개로 덮고, 케이스마다 단일 규칙으로 격리되는지 기계적으로 확인합니다.
- **검증 영수증**은 판정에 검증 규칙셋(CBV 어휘·단위표·검증기 버전·적합성 케이스) 해시를 붙입니다. 규칙이 바뀌면 해시 불일치로 탐지됩니다. v0.11.0부터 문서, 판정, 검사 코드의 해시도 함께 담습니다. 영수증은 어떤 규칙으로 판정했는지를 고정할 뿐, 기록된 이동이 실제로 일어났음을 증명하지 않습니다. `--mask`와 함께 쓰면 식별자는 가린 채 판정만 제시할 수 있습니다.
- **blast radius**는 변환·포장 그래프에서 리콜 영향 범위를 결정적으로 산정합니다. 시리얼끼리만 이어진 경로는 `exact`, 로트·클래스 경계를 넘는 경로는 후보를 뜻하는 `estimated`로 표시합니다. `--exclude`로 합성·테스트 식별자를 사전 제외하고 `--budget`으로 출력 상한을 정합니다.

## v0.11.0에서 영수증을 원본과 대조하기

```sh
node scripts/epcis.cjs cbv validate --file kits/full/examples/epcis/r7.json --profile compatible --receipt > receipt.json
node scripts/epcis.cjs contracts verifyReceipt --receipt receipt.json --file kits/full/examples/epcis/r7.json
```

영수증에는 원본 문서, 판정 결과, 검사 코드 7개 파일의 해시가 함께 들어갑니다. 원본을 `--file`로 주면 같은 문서인지 확인하고 검사를 다시 실행해 판정을 비교합니다. 영수증에는 서명이 없습니다. 고친 사람이 해시까지 다시 계산할 수 있으므로 원본 없이 통과한 결과만으로 판정을 믿지 마세요. v0.10.0에서 발행한 영수증은 기본으로 거절되므로 원본으로 다시 발행하세요. [확인 항목과 이전 영수증](docs/cbv.md#receipt)

나중에 규칙이 틀렸다고 밝혀지면 [철회 기록](kits/full/epcis/cbv/withdrawals.json)에 이유와 함께 남깁니다. 다음 명령은 보관한 영수증 중 그 규칙에 기댄 판정을 찾습니다. 현재 철회된 규칙은 없습니다. [철회 기록 쓰는 법](docs/cbv.md#withdrawals)

```sh
node scripts/epcis.cjs contracts withdrawalImpact --receipt receipt.json
```

## v0.12.0 수량 가중 계보와 판정 프로파일

기본 출력은 v0.11.0과 같습니다. 아래 계약은 명시적으로 켤 때만 동작합니다.

```sh
node scripts/epcis.cjs contracts weightedBlastRadius --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7
node scripts/epcis.cjs contracts judgmentProfile --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7 --profile strict > judgment.json
node scripts/epcis.cjs contracts judgmentStaleness --judgment judgment.json --file kits/full/examples/epcis/r7.json
```

- **수량 가중 계보**는 blast radius에 기여 분율을 더합니다. 혼합 변환에서는 출력이 각 입력의 수량 비율을 이어받고, 변환마다 단위별 질량 수지를 검사합니다. 단위가 섞이거나 공급 단계 하나가 문서에 없으면 분율을 지어내지 않고 `unknown`으로 표시하며, 미수집 단계가 경로에 있으면 모집단 붕괴를 경고합니다.
- **판정 프로파일**은 허용오차, 마스킹 수준, 그래프 깊이, 센서 임계를 이름 있는 선언(`baseline`, `strict`, `recall` 또는 자체 선언)으로 고정합니다. 판정에는 프로파일, 입력 문서, 영수증의 해시가 함께 남고, 입력이나 규칙셋이 바뀌면 `judgmentStaleness`가 옛 판정을 stale로 표시합니다. 틀린 규칙을 철회했을 때 기댄 판정을 찾는 `withdrawalImpact`와는 계기가 다릅니다.

## v0.13.0 증거 층위와 표 보고서

기본 출력은 v0.12.1과 같습니다. 아래 계약은 명시적으로 켤 때만 동작합니다.

```sh
node scripts/epcis.cjs contracts evidenceCoverage
node scripts/epcis.cjs contracts tableReport
```

- **증거 층위 라벨링**은 검증 케이스마다 무엇과 대조했는지를 표시합니다. 적합성 스위트 42개는 표준 조항 직접(`standard-clause`) 24개, 합성 fixture(`synthetic-fixture`) 14개, 외부 참조 대조(`external-reference`) 4개로 나뉘고, 심은 오류 401개(`planted-error`)와 센서 벤치마크 합성 사례 18개, 표준 스냅샷 대조 2건까지 층위별 커버리지를 한 번에 보여 줍니다. 층위는 근거의 출처이지 강도 등급이 아닙니다.
- **표 보고서**는 CBV 어휘표(180개)와 단위표(측정 유형 72개, 단위 코드 112개, 검토한 조합 127개)의 커버리지, 중복, 단위 차원 정합을 검사합니다. 표 해시는 검증 영수증이 고정하는 값과 같아서 보고서와 영수증을 서로 대조할 수 있습니다. GS1이나 QUDT를 다시 받아 대조하지는 않으므로, 원본에서 벗어난 표도 이 보고서만으로는 드러나지 않습니다. [증거 층위와 표 보고서](docs/cbv.md#evidence-tiers)

## v0.14.0 오프라인 서명 · 투명성 로그 · 단위 환산 · 접두사 단조 센서 · 상태 근거

기본 출력은 v0.13.0과 같습니다. 아래 계약은 명시적으로 켤 때만 동작하며 외부 npm 의존성 0개를 유지합니다.

```sh
node scripts/epcis.cjs contracts convertUnit --value 1500 --from GRM --to KGM
node scripts/epcis.cjs contracts auditUnit --code KGM --code 84
node scripts/epcis.cjs contracts weightedBlastRadius --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7 --convert-units
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain.json --method focus-online --interval-weighted --warmup 3
node scripts/epcis.cjs contracts statusBasis --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7
```

- **오프라인 서명·투명성 로그**: RFC 8785(JCS)와 Node 22 내장 Ed25519로 W3C `eddsa-jcs-2022` 서명·검증(`dte wrap/verify`, `validationReceipt/verifyReceipt`, `judgmentProfile/judgmentStaleness`, `signArtifact/verifyArtifact`)과 SCITT형 머클 투명성 로그·포함 영수증·일관성 증명(`transparencyLog`, `transparencyReceipt`, `transparencyConsistency`, `verifyTransparency`)을 제공합니다.
- **동일 차원 단위 환산·폐기 단위 감사**: 고정된 QUDT 계수(112개)와 Rec 20 폐기(`D` 71건)·삭제 예정(`X` 309건) 목록을 `verify-unit-table.py`와 `tableReport`가 대조합니다. `weightedBlastRadius --convert-units`는 동일 물리량의 가법적 외연 단위(`Mass`·`Volume`·`Length`·`Area`·`Time`·`Energy`·`AmountOfSubstance`·`ElectricCharge`)만 SI로 환산하며, 교차 차원·강도량·무차원·물리량 불일치(`JOU`↔`NU`, `DD`↔`P1`)는 차단합니다.
- **접두사 단조 FOCuS 센서·간격 가중 통계·상태 근거 분해**: `--method focus-online`은 미래 표본 도착 시 이전 경보가 흔들리지 않는 접두사 단조(420/420 위반 0건) 온라인 탐지를 제공하며, `--interval-weighted`는 불규칙 표본의 시간 간격 가중 평균과 유효 표본 수를 보고합니다. `statusBasis`는 직접 스캔·변환 산출·포장 추론·철회 근거를 분리해 약한 근거 승격을 드러냅니다. [릴리스 안내](docs/releases/v0.14.0.md) · [개발 근거](docs/references.md#evidence-v0140)

## 출하 전에 거래처와 같은 뜻으로 읽히는지 확인하기

[오프라인 실습 HTML 받기](https://github.com/Technoetic/EPCIS-CBV/releases/download/v0.14.1/epcis-cbv-v0.14.1.html) · [CBV 사용법과 한계](docs/cbv.md) · [합성 예제](kits/full/examples/cbv)

예를 들어 `shipping`은 업무 단계이고 `in_transit`은 상태입니다. 두 값을 바꾸거나, 온도에 질량 단위 `KGM`을 쓰거나, 물건에 당사자 식별자를 쓰면 어느 필드에 문제가 있는지 알려 줍니다. 사전에 없는 사설 상태는 발신 검사에서 보류하고 수신 검사에서 경고합니다.

```sh
git clone --branch v0.14.1 https://github.com/Technoetic/EPCIS-CBV.git
cd EPCIS-CBV
node scripts/epcis.cjs cbv lookup shipping
node scripts/epcis.cjs cbv validate --file kits/full/examples/cbv/route.json
node scripts/epcis.cjs cbv demo --out cbv.html
```

Node.js 22.16 이상이면 DB와 외부 npm 의존성 없이 실행할 수 있습니다. `cbv.html`에서 여덟 사례를 비교하고 한국어로 어휘를 검색하세요. `--out`은 새 경로만 허용합니다. 검사 범위는 GS1 EPCIS 2.0.1과 CBV 2.0.0을 참고한 로컬 규칙입니다. GS1 인증을 판정하지 않습니다.

기존 `validate`·`capture`·`serve`에서 CBV 검사를 추가하려면 `--cbv compliant` 또는 `--cbv compatible`을 지정합니다. 원본 문서는 자동 변환하지 않습니다.

## 원료 R7로 만든 두 제품 중 어느 것이 출하됐을까요?

팔레트 P에 제품 A와 B를 포장한 뒤 B를 꺼내 검사했습니다. 출하 도크에서는 팔레트만 스캔했습니다. 출하 시각에는 A만 남아 있었고, 수령 후 A도 꺼냈습니다. 이 여덟 사건을 로컬에서 재현해 보세요.

```sh
node scripts/epcis.cjs demo
node scripts/epcis.cjs demo --out r7.html
```

Node.js 22.16 이상에서 동작합니다. `npm run epcis -- demo`로도 실행할 수 있습니다. `epcis` 명령을 PATH에 등록하려면 [CLI 설치](docs/rename.md#cli)를 참고하세요. `--out`에는 새 파일명을 지정하세요. `r7.html`을 열어 **해체 기록 지연**과 **출하 도크 정정**을 선택하면 같은 원료의 출하 후보와 그 근거가 어떻게 바뀌는지 볼 수 있습니다. [오프라인 실습 파일 받기](https://github.com/Technoetic/EPCIS-CBV/releases/download/v0.14.1/epcis-r7-v0.14.1.html)

| 이력 | 결과 | 확인할 근거 |
|---|---|---|
| [기준 8건](kits/full/examples/epcis/r7.json) | 생산 2개, 출하·수령 각 1개, 부적합 1개, 최종 잔량 0개 | P를 직접 스캔했습니다. A의 이동은 포장과 해체 이력으로 추론했습니다. |
| 13시 20분의 해체 기록 지연 | 출하 후보 A·B → A | 사건이 늦게 도착하면 발생 시각 기준으로 다시 계산합니다. |
| [출하 위치 정정](kits/full/examples/epcis/r7-correction.json) | 일반 조회 3건, 유효 출하 1건 | 원본, 오류 선언, 대체 사건을 보존합니다. |

**[EPCIS 사용법과 DB 이전](docs/epcis.md)** · [에이전트 스킬](skills/epcis/SKILL.md) · [검증 근거](docs/references.md)

```sh
node scripts/epcis.cjs validate --file kits/full/examples/epcis/r7.json
node scripts/epcis.cjs query --file kits/full/examples/epcis/r7.json --where kits/full/examples/epcis/r7-query.json
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7
node scripts/epcis.cjs hash --file kits/full/examples/epcis/r7.json --index 5
```

Full은 다섯 유형을 `trace.capture_epcis`로 수집하고 `trace.query_epcis`로 조회합니다. 선택한 사건을 내부 자재에 연결할 때만 별도 매핑이 필요합니다. `epcis serve`는 인증이 필요한 단일 공장용 로컬 실습 API입니다. 지원 범위는 [시나리오별 검증표](docs/epcis.md#scope)를 확인하세요.

## v0.6.0 선택적 확장: 식별자 · 바이템포럴 · DTE · 오프라인 계약

기존 다섯 사건·CBV 검사·PostgreSQL 구조를 바꾸지 않고 다음 로컬 도구를 추가했습니다. 모두 Node.js 22.16 이상에서 외부 npm 의존성과 네트워크 없이 동작합니다.

| 하려는 일 | 실행 |
|---|---|
| EPC URN ↔ GS1 Digital Link 양방향 변환·체크디지트 검증 (16개 스킴) | `node scripts/epcis.cjs dl translate --value <URN> --to dl`, `node scripts/epcis.cjs dl validate --value <DL> --gcp-length 7` |
| 발생 시각·기록 시각 기준 시점 상태 재구성 | `node scripts/epcis.cjs fold --file r7.json --file r7-correction.json --as-of-record-time 2026-12-16T09:06:00Z` |
| UNTP DTE/W3C VC 봉투로 감싸기·오프라인 검증·해시 마스킹 | `node scripts/epcis.cjs dte wrap|verify|mask|prove ...` |
| BioQ/AstroQ 오프라인 계약 4종 | `node scripts/epcis.cjs contracts lotCooccurrence|identifierRetirementChain|queryWindowDisclosure|sensorTraceAnomaly ...` |
| 조회·추적 응답의 필터·창·절단 메타 | `node scripts/epcis.cjs query ... --disclosure`, `node scripts/epcis.cjs trace ... --disclosure` |

- `fold`는 `eventTime`(발생)과 `recordTime`(저장소가 알게 된 시각)을 분리합니다. 기록 시각이 없는 원본은 기록 시점 기준 폴딩에서 추정하지 않고 `unknownRecordTime`으로 보류하며, `ErrorDeclaration`은 `declarationTime`과 `recordTime`이 모두 `as_of` 이하일 때만 적용합니다. `trace --as-of-record-time`은 같은 폴딩 결과를 사용합니다.
- `dte`는 원본 EPCIS 이벤트를 수정하지 않고 `credentialSubject` 배열로 감쌉니다. 오프라인 서명 검증은 하지 않으며 서명이 있으면 `PROOF_NOT_VERIFIED`로 보류합니다. `dte mask`는 객체 URI를 도메인 분리 SHA-256 해시 URI로 바꾸고 당사자·장소 GLN은 로컬 매핑 또는 해시로 대체합니다. 커밋먼트 도우미 `commitValue`/`verifyCommitment`도 함께 제공합니다.
- `lotCooccurrence`는 같은 변환·집계 묶음 안의 원료·설비·당사자 동시 출현과 희귀 조합·혼입 신호를 집계합니다. 동시 출현은 인과·오염 증명이 아니며 0건을 안전으로 해석하지 않습니다.
- `identifierRetirementChain`은 구형 EPC URN, CBV 1.2.2 용어, `ErrorDeclaration` 정정 사건 ID에서 현행 Digital Link·CBV 2.0 용어·대체 사건으로 가는 제안 체인을 근거와 상태(`mapped`/`ambiguous`/`unmapped`/`fail-closed`)로 반환하며 자동 적용하지 않습니다.
- `sensorTraceAnomaly`는 `sensorElementList` 시계열의 슬라이딩 창을 k-NN 거리(유클리드 또는 DTW)로 점수화합니다. 표본이 부족하면 점수를 추정하지 않고 `insufficient: true`로 반환하며, 결과는 물리적 부적합 판정이 아닙니다.
- Groth16/NARK ZK 증명기, 외부 트리플스토어·문서형 DB, 외부 DID·서명 검증은 구현하지 않았고 [참고문헌](docs/references.md)에 연구·로드맵 근거로만 정리했습니다. GCP 길이는 외부 등기 조회 없이 호출자가 `--gcp-length` 또는 `--gcp-prefix`/`--gcp-table`로 제공합니다.

## 기존 MES 계보와 재전송

공급사 원료를 두 로트로 나눈 뒤 한쪽을 완제품에 투입했다면, 분할 전 번호로도 출하품을 찾을 수 있어야 합니다. Full은 분할과 시리얼 배정, 실제 장착과 EPCIS 변환을 따라갑니다. 데모에 분할 관계를 하나 더한 시험에서 부모 로트로 완제품 2개를 찾아 출하 1개와 공장 내 보류 1개를 구분했습니다.

| 현장에서 묻는 질문 | 실행 방법 |
|---|---|
| 같은 번호를 쓰는 공급사·품목은 무엇인가요? | [후보 목록 q09](kits/full/sql/queries/q09_lot_candidates.sql)에서 로트 ID를 고릅니다. 모호한 번호로 보류를 실행하면 중단됩니다. |
| 과거에 장착했던 완제품과 출하처는 어디인가요? | [정방향 q02](kits/full/sql/queries/q02_forward_recall.sql)로 고객 후보와 분산 범위를 확인합니다. [역방향 q01](kits/full/sql/queries/q01_backward_genealogy.sql)로 부모 로트를 확인합니다. |
| 출하 당시와 현재 구성은 어떻게 다른가요? | [시점 비교 q08](kits/full/sql/queries/q08_shipment_membership.sql)은 과거 노출, 출하 시점, 현재 상태를 나란히 반환합니다. [보류 q03](kits/full/sql/queries/q03_contain_in_plant_holds.sql)은 현재 공장 안에 남은 대상에만 기록합니다. |
| 같은 측정 ID에 값이 다르면 어떻게 되나요? | [수집기](kits/full/edge/edge_store_and_forward.py)가 신규·동일 재전송·충돌 수를 분리합니다. 원본은 보존하고 충돌은 SQLite에 격리합니다. |

Lite에서도 `FIN-300`과 20단계 제한을 제거했습니다. 출하 이력이 없는 중간제품을 선택하려면 `finished_part_no`를 지정합니다.

**[MES 설치·기존 계보·GS1 바코드와 매핑 예제](docs/upgrade-0.2.md)** · [검증 근거와 참고한 구현](docs/references.md)

[설치하기](#install) · [프로파일 선택](#profiles) · [아키텍처](#architecture) · [24개 통제와 파이프라인](#controls) · [CLI 명령](#commands) · [용량 계산](#capacity) · [저장소 구조](#repo-tree) · [검증 범위](#verification)

---

<a name="install"></a>

## 🚀 설치하고 바로 시작하기

**준비물**은 Node.js `22.16.0` 이상, Git, 사용할 호스트 CLI(`agy` · `claude` · `codex`)입니다. CLI와 24개 정적 검사 엔진은 **런타임 외부 npm 의존 0개**로 로컬에서 동작합니다.

저장소를 이미 받았다면 해당 폴더에서 시작합니다. 플러그인과 대상 애플리케이션은 서로 다른 폴더에 두세요.

```sh
git clone --branch v0.14.1 https://github.com/Technoetic/EPCIS-CBV.git
cd EPCIS-CBV
```

사용하는 호스트에 맞는 **한 줄**을 실행합니다. (`--scaffold --profile full` 또는 `lite`를 붙이면 즉시 PG 17 키트를 생성하고 24개 통제를 검사합니다.)

**Antigravity CLI (`agy`)**

```sh
node scripts/install.cjs --host agy --project "../my-mes-db" --scaffold --profile full --start-agent
```

**Claude Code (`claude`)**

Claude Code CLI에서 마켓플레이스를 등록하고 플러그인을 설치합니다.

```sh
claude plugin marketplace add Technoetic/EPCIS-CBV
claude plugin install epcis@epcis-local
```

로컬 체크아웃에서 설치와 스캐폴딩을 함께 실행할 수도 있습니다.

```sh
node scripts/install.cjs --host claude --project "../my-mes-db" --scaffold --profile full --start-agent
```

**Codex (`codex`)**

```sh
codex plugin marketplace add Technoetic/EPCIS-CBV@v0.14.1
codex plugin add epcis@epcis-local
```

위 명령으로 설치했다면 다시 설치할 필요가 없습니다. 로컬 소스에서 새 프로젝트까지 준비할 때는 다음 명령을 사용합니다.

```sh
node scripts/install.cjs --host codex --project "../my-mes-db" --scaffold --profile full --start-agent
```

> [!NOTE]
> `--start-agent`와 함께 `--skill cbv`로 어휘 검사, `--skill epcis`로 출하 재현, `--skill traceability`로 24개 제조 통제 점검을 시작할 수 있습니다.

---

<a name="profiles"></a>

## 🧩 두 가지 PostgreSQL 17 프로파일 (Full vs Lite)

제조 현장의 규제 수준과 공장 규모에 따라 **Full**과 **Lite** 중 하나를 선택해 스캐폴드할 수 있습니다.

| 구분 | Full 프로파일 (`kits/full`) | Lite 프로파일 (`kits/lite`) |
| :--- | :--- | :--- |
| **적용 현장** | 다중 공장·고규제 자동차/의료/배터리(ISA-95 · IATF 16949 · ISO 13485 · 21 CFR Part 11 · EU Battery Regulation) | 단일 공장·중소 조립라인·빠른 PoC 및 1차 추적성 구축 |
| **핵심 스키마** | **업무 14개 + 수신·EPCIS 3개 + 감사 2개** (`master.*` · `mes.*` 출하 포함 · 월별 파티션 `trace.*` · `audit.*` SHA-256 해시 체인) | **업무 3개 + 정정 1개** (`trace_object` · `trace_event` · `genealogy_edge`) + 보강 `event_correction` & `v_effective_event` |
| **EPCIS 2.0** | 다섯 사건 유형의 DB 보관·조회, 오류 선언, 로컬 HTTP 실습 | 공통 CLI에서 파일 기반 검산과 시점별 추적 |
| **CBV 2.0** | 파일·수집·HTTP 수신 단계에서 규칙을 선택 | 공통 CLI에서 사전과 파일 검사 사용 |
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
        DOC["EPCISDocument 2.0<br/>다섯 사건 유형 · CBV 180개 어휘"]:::cyan
    end

    subgraph CORE["2. PostgreSQL 17 코어 (Full 14 + Lite 3 core tables)"]
        POOL["PgBouncer 1.26.1+<br/>transaction 풀 · user_lookup"]:::sky
        PART["월별 파티션 · btree_gist<br/>교정 트리거 · 인터락 · 재작업 CTE"]:::lime
        POOL --> PART
        EX["trace.capture_epcis<br/>trace.query_epcis"]:::lime
        EX --> REPLAY["출하 시점 재현<br/>직접 관찰과 추론"]:::sky
    end

    subgraph INTEGRITY["3. ALCOA+ 감사 · 다중 공장 RLS"]
        RLS["전 테이블·잎 파티션 RLS<br/>set_config('app.plant_id', ..., true)"]:::magenta
        LEDGER["audit.trace_events<br/>SHA-256 체인 + 꼬리 절단 검증"]:::magenta
        PART --> RLS
        PART --> LEDGER
    end

    subgraph OPS["4. HA · 백업 · 관측 · 검증"]
        HA["Patroni · HAProxy · Keepalived<br/>pgBackRest zst · Prometheus"]:::violet
        CI["verify-postgres.cjs<br/>PG 17 CI 45개 라이브 검증"]:::amber
        PART -.-> HA
        LEDGER -.-> CI
    end

    DOC --> EX
    EX --> RLS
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
> CI 파이프라인에 `node scripts/epcis.cjs check --project <dir> --fail-on-finding`을 연결하면 24개 통제 위반이나 숨겨진 양방향(BiDi) 유니코드 제어 문자가 발견될 때 종료 코드 `2`로 즉시 병합을 막을 수 있습니다.

---

<a name="commands"></a>

## 🛠️ CLI 명령 모음

### 1) 정적 감사 (24개 통제)

```sh
node scripts/epcis.cjs check --project "../my-mes-db" --profile auto --json
node scripts/epcis.cjs check --project kits/full --profile full --fail-on-finding
node scripts/epcis.cjs check --project kits/lite --profile lite --fail-on-finding
```

### 2) PostgreSQL 17 키트 스캐폴드 (`full` / `lite`)

```sh
node scripts/epcis.cjs scaffold --project "../my-mes-db" --profile full --out traceability --json
node scripts/epcis.cjs scaffold --project "../my-mes-db" --profile lite --out traceability-lite --json
```

스캐폴드의 JSON 결과에서 `manifestPath`를 확인하세요. 대상 프로젝트 루트의 `.pg-traceability/manifest.json`에 마지막 실행의 파일 경로, 크기와 SHA-256이 기록됩니다.

> [!WARNING]
> 스캐폴드는 기존 파일을 보호하기 위해 충돌 시 중단합니다. 의도적으로 덮어쓸 때만 `--force`를 사용하세요. 또한 스캐폴드 직후 `CHANGE_ME_*` 자리표시자와 사설 대역 CIDR(`pg_hba.conf`)을 현장 값으로 치환해야 합니다.

### 3) 일회용 PostgreSQL 검증 (기본 39건, 확장 45건)

```sh
# 로컬 PostgreSQL 17 바이너리로 일회용 클러스터 생성 -> 검증 -> 자동 정리
node scripts/verify-postgres.cjs --pg-bin "/usr/lib/postgresql/17/bin" --profile both --json

# 또는 로컬 Docker/CI postgres:17 컨테이너(127.0.0.1) 대상 검증
PGTRACE_FIXTURE_PASSWORD="<fixture-pw>" node scripts/verify-postgres.cjs \
  --disposable "postgresql://postgres@127.0.0.1:5432/postgres" --profile both --json
```


확장 검증은 Git 이력에 공개 `v0.1.0`과 `v0.2.0` 커밋이 있는 체크아웃에서 실행합니다. 별도 Python 3.12 환경에 검증 도구를 설치하세요.

```sh
python -m pip install -r test/requirements.txt
node scripts/verify-postgres.cjs --pg-bin "/usr/lib/postgresql/17/bin" --profile both --integration-python python --upgrade-test --json
# 선택 사항으로 GS1의 고정 버전 참조 파일 6개를 내려받아 해시와 규칙을 비교합니다.
python scripts/verify-standards.py --download
# 합성 문서 40건의 발신·수신 판정을 대조합니다. 공개 예제 4건을 더하려면 위 명령에 --examples를 붙입니다.
node scripts/verify-cbv.cjs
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
node scripts/epcis.cjs capacity --lines 10 --rate 1 --days 300 --years 15 --disk-tb 7.68
```

---

<a name="repo-tree"></a>

## 🗂️ 저장소 구조

<!-- md-viz:start:repo-tree -->
```text
EPCIS-CBV/                         ← 저장소 루트
├── .agents/                       ← Codex 로컬 마켓플레이스 매니페스트
│   └── plugins/                   ← Installable plugin packages
├── .claude-plugin/                ← Claude Code 플러그인·마켓플레이스 매니페스트
│   ├── marketplace.json           ← JSON file
│   └── plugin.json                ← Plugin manifest
├── .codex-plugin/                 ← Codex 플러그인 매니페스트
│   └── plugin.json                ← Plugin manifest
├── .github/                       ← GitHub Actions CI (Node/Python + postgres:17 라이브 검증)
│   └── workflows/                 ← GitHub Actions CI definitions
├── assets/                        ← 플러그인 아이콘 원본과 배포용 PNG
├── docs/                          ← 24개 통제 문서 · PG 17 전환 매트릭스 · 참고문헌 · 시각화 자산
│   ├── art/                       ← 무설치 Python stdlib 생성 네온 SVG·GIF89a/PNG 자산
│   ├── controls.md                ← 24개 점검 항목
│   ├── cbv.md                     ← 어휘 사전·발신과 수신·승인된 대응표
│   ├── epcis.md                   ← EPCIS 스킬·CLI·DB 이전·로컬 HTTP 사용법
│   ├── pg17-adaptation.md         ← MD file
│   ├── releases/                  ← 버전별 릴리스 안내
│   ├── releasing.md               ← 버전 PR 병합으로 공개하는 방법
│   ├── references.md              ← 표준과 구현에 사용한 근거
│   ├── rename.md                  ← 이전 설치 ID와 CLI 전환
│   └── upgrade-0.2.md             ← 설치·이전·사례별 SQL과 경계 조건
├── kits/                          ← PostgreSQL 17 제조 추적성 스캐폴드 키트 (Full / Lite)
│   ├── full/                      ← Full 프로파일과 epcis/ 실행 도구 · examples/epcis/ 합성 문서
│   └── lite/                      ← Lite 프로파일 (3핵심 + event_correction · 4질의 · 단일 서버 PITR)
├── lib/                           ← Zero-dep 분석 엔진 (24개 통제 · 워크스페이스 가드 · 용량 산정 · 스캐폴드)
│   ├── capacity.cjs               ← CJS file
│   ├── controls.cjs               ← CJS file
│   ├── scaffold.cjs               ← CJS file
│   ├── unicode.cjs                ← CJS file
│   └── workspace.cjs              ← CJS file
├── scripts/                       ← CLI (epcis.cjs) · 호스트 설치기 · 루프백 DB 검증 · 문서 패리티 검사
│   ├── check-doc-parity.cjs       ← CJS file
│   ├── install-host.cjs           ← CJS file
│   ├── install.cjs                ← CJS file
│   ├── epcis.cjs                  ← 명령줄 진입점
│   ├── pg-trace.cjs               ← v0.3 이하 호환 명령
│   ├── release.cjs                ← 릴리스 파일 생성·대조·공개 (release.yml이 실행)
│   ├── verify-cbv.cjs             ← CBV 판정과 거부 사유 재현
│   ├── verify-planted.cjs         ← 규칙에 심은 오류를 시험이 잡는지 확인
│   ├── verify-epcis.cjs           ← 수집·조회·정정과 로컬 HTTP 검증
│   ├── verify-postgres.cjs        ← 일회용 DB 검증 및 버전 이전 시험
│   ├── verify-scenarios.cjs       ← 리콜·시간 경계·정정 회귀 시험
│   ├── verify-edge.py             ← 동시성 및 생성 이력 비교
│   └── verify-standards.py        ← 고정 GS1 참조 파일 대조
├── skills/                        ← Antigravity(agy) · Claude Code · Codex 공통 에이전트 스킬
│   ├── cbv/                       ← 어휘 검사와 당사자 대조
│   ├── epcis/                     ← 표준 사건 교환과 출하 추적
│   └── traceability/              ← 제조 스키마 점검과 용량 추정
├── test/                          ← Node.js(node:test) 단위·통합 테스트 & Python 엣지 워커 unittest
│   ├── cli-and-scaffold.test.cjs  ← CJS file
│   ├── controls.test.cjs          ← CJS file
│   ├── cbv.test.cjs               ← 어휘·식별자·센서·정정·대응표 회귀 검사
│   ├── epcis.test.cjs             ← EPCIS 이력 재생과 부정 입력 검사
│   ├── v060.test.cjs              ← v0.6.0 Digital Link·폴딩·DTE·계약 시험
│   ├── epcis-hashes.json          ← 독립 구현과 비교한 CBV 해시 값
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

**버전을 올리는 PR을 `main`에 병합하면 곧 전체 공개됩니다.** 병합 전에 [릴리스하기](docs/releasing.md)를 확인하세요.

---

<a name="verification"></a>

## ✅ 검증 범위와 정직한 경계

| 검증 계층 | 대상 범위 | 검증 방식 |
| :--- | :--- | :--- |
| **PostgreSQL 17 라이브 실행 검증** | 기본 Full 31건과 Lite 8건에 분할·순환·출하 시점·GS1·EPCIS·CBV 수신 시험이 포함됩니다. 확장 모드는 실제 수집기·동시 전송·자동 생성 이력 3건과 이전·롤백 3건을 더해 **Full 37건 + Lite 8건**을 검사합니다. | GitHub Actions `postgres:17` 서비스 컨테이너와 `scripts/verify-postgres.cjs` |
| **단위·통합·패리티 검증** | 24개 정적 통제(`T01`–`T24`) 양/음성 픽스처, 숨김 BiDi 유니코드 탐지, 심볼릭 링크 탈출 거부, 스캐폴드 충돌 가드, 용량 산정, Python SQLite WAL 엣지 워커(`set_config`·공장별 배치·`COPY`) | `npm test` (`node:test`), `npm run parity`, `python -m unittest discover -s test -v` |
| **심은 오류 시험** | CBV·EPCIS 규칙 파일 7개의 사본에 오류를 한 번에 하나씩 심고(이름 바꾸기, 검사 끄기, 심각도·비교·논리·경계·부정 뒤집기) 시험이 알아채는지 확인합니다. 알아챘다고 해서 규칙이 표준과 맞다는 뜻은 아닙니다. | 규칙 코드 부분은 `npm test`, 전체는 `npm run verify:planted` ([결과 읽기](docs/cbv.md#planted-errors)) |
| **정적·공식 문서 대조 검증** | Patroni 4.x, HAProxy, Keepalived, PgBouncer 1.26.1+, pgBackRest 2.57+, `pg_partman` 5.5.1+, `pgAudit`, TimescaleDB 2.23+, `postgres_exporter`, Prometheus/Alertmanager | 24개 정적 규칙(`T06`, `T07`, `T20`–`T24`) + 1차 공식 문서 대조 ([참고문헌](docs/references.md)) — 다중 노드 운영 환경에서 별도 장애 전환 시험 필요 |
| **규제·인증 경계** | IATF 16949, ISO 13485, EU Battery Regulation(2023/1542), FDA 21 CFR Part 11 | DB 기술 통제는 기록 무결성·추적성을 **지원**하며, 단독으로 인증을 보장하지 않음 (CSV/CSA 밸리데이션·SOP·PKI·정기 권한 검토는 조직 책임) |
