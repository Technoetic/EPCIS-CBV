# 버전별로 달라진 점

최신 버전부터 적었습니다. 자세한 내용은 버전 제목의 릴리스 안내에 있습니다. 설치한 플러그인을 올리는 방법은 [설치와 이전](rename.md#update)을 보세요.

**기존 결과가 달라질 수 있는 버전은 v0.9.0, v0.11.0, v0.12.1, v0.15.0**입니다. v0.6.0부터 v0.15.0까지 PostgreSQL 17 스키마는 바뀌지 않았습니다.

## [v0.15.0](releases/v0.15.0.md)

**읽지 못한 기록을 말없이 넘기던 곳을 고쳤습니다.** 같은 파일을 넣어도 결과가 달라질 수 있으니 [옛 결과가 있을 때 할 일](releases/v0.15.0.md)을 먼저 보세요.

- **추적과 회수 범위**: `departing`, `consigning`, 수량으로 적은 로트, 용기째 투입한 원료, 조립품에 붙인 부품을 셉니다. 확실하지 않으면 `alerts`에 이유를 적습니다. [결과 읽는 법](results.md)
- **해시**: 장소, 센서, 확장 필드가 든 사건도 표준 규칙대로 계산합니다. [해시](epcis.md#hash)
- **서명**: 서명이 맞는지, 기간 안인지, 누가 서명했는지 나눠 알립니다. `authenticated`를 보려면 `--key-owner`가 필요합니다. [사용법](signing.md#verify)
- **가리기**: 비밀값이 있어야 하고, 남겨도 되는 필드만 남깁니다. [사용법](signing.md#mask)
- **점검**: 다 확인하지 못했으면 통과가 아니라 `incomplete`이고 종료 코드 3입니다. 보는 곳이 늘어 지적이 새로 나올 수 있습니다. [읽는 법](controls.md)
- **자동화**: `--fail-on-review`를 붙이면 검토할 것이 있을 때 종료 코드 2로 끝납니다. `contracts <이름> --help`가 옵션을 모두 보여 줍니다.

## [v0.14.1](releases/v0.14.1.md)

인용한 논문 번호 하나를 바로잡았습니다. 동작은 v0.14.0과 같습니다.

## [v0.14.0](releases/v0.14.0.md)

- **서명과 투명성 로그**: 봉투, 검증 기록, 판정, 임의의 JSON 파일에 Ed25519 서명을 붙이고 확인합니다. 기록이 나중에 바뀌지 않았음을 보이는 로그도 만듭니다. [사용법](signing.md)
- **단위 환산과 폐기 단위 점검**: `contracts convertUnit`은 같은 측정 유형 안에서만 환산합니다. `contracts auditUnit`은 폐기됐거나 삭제가 예정된 단위 코드를 찾습니다. [검토한 단위](cbv.md#unit-table)
- **온라인 센서 탐지**: `contracts sensorTraceAnomaly --method focus-online`은 새 측정값이 들어와도 이미 낸 경보를 바꾸지 않습니다. `--interval-weighted`는 측정 간격이 고르지 않을 때의 평균을 냅니다. [시험 결과와 한계](sensor-benchmark.md)
- **상태의 근거**: `contracts statusBasis`는 출하·수령 상태가 직접 스캔에서 왔는지 포장 기록에서 추론한 것인지 나눠 보여 줍니다.

## [v0.13.0](releases/v0.13.0.md)

- `contracts evidenceCoverage`는 이 도구의 시험이 무엇과 대조한 것인지(표준 조항, 합성 자료, 심은 오류, 외부 표) 보여 줍니다.
- `contracts tableReport`는 어휘표와 단위표가 서로 맞는지 검사합니다. [읽는 법](cbv.md#evidence-tiers)

## [v0.12.1](releases/v0.12.1.md)

**`weightedBlastRadius`의 잘못된 계산을 고쳤습니다.** 포장·연결 관계를 원료 이동으로 계산하던 문제입니다. v0.12.0에서 저장한 결과와 판정은 원본으로 다시 계산하세요.

## [v0.12.0](releases/v0.12.0.md)

- `contracts weightedBlastRadius`는 영향 범위에 기여 비율을 더합니다. 단위가 섞였거나 앞 단계 기록이 없으면 비율을 지어내지 않고 `unknown`으로 둡니다. [읽는 법](cbv.md#weighted-lineage)
- `contracts judgmentProfile`은 판정할 때 고른 기준과 입력의 해시를 함께 남깁니다. `contracts judgmentStaleness`는 그 뒤에 입력이나 규칙이 바뀌었는지 확인합니다.

## [v0.11.0](releases/v0.11.0.md)

- **검증 기록(receipt)을 원본과 대조합니다.** `contracts verifyReceipt --file`은 검사를 다시 실행해 판정까지 비교합니다. **v0.10.0에서 만든 검증 기록은 기본으로 거절되므로 다시 발행하세요.** [읽는 법](cbv.md#receipt)
- `contracts withdrawalImpact`는 틀린 것으로 밝혀진 규칙에 기댄 옛 판정을 찾습니다. [쓰는 법](cbv.md#withdrawals)
- 규칙 코드에 오류를 심어 시험이 알아채는지 확인하는 `npm run verify:planted`를 더했습니다. [결과 읽기](cbv.md#planted-errors)

## [v0.10.0](releases/v0.10.0.md)

- `contracts conformanceSuite`는 문서마다 규칙 하나만 어긴 사례로 검사 규칙을 확인합니다.
- `cbv validate --receipt`는 어떤 규칙으로 판정했는지 해시로 남깁니다.
- `contracts blastRadius`는 회수 대상이 될 수 있는 물건을 포장과 변환 기록에서 찾습니다.

## [v0.9.0](releases/v0.9.0.md)

- **출하 판단의 근거를 보여 줍니다.** 저장 시각을 모르는 기록과 이중 포장을 `alerts`로 알립니다. [예제와 읽는 법](epcis.md#trace-evidence)
- **측정 유형과 단위가 맞지 않으면 CBV 검사가 오류를 냅니다.** 전압에 섭씨를 쓴 문서처럼 전에는 통과하던 것이 거부될 수 있습니다.
- 센서 분석은 측정이 끊긴 구간을 사이에 둔 비교를 하지 않습니다.

## [v0.8.0](releases/v0.8.0.md)

- `trace --lead-time`과 `contracts lineageLeadTime`은 투입부터 완성까지 걸린 시간을 기록된 시각으로 계산합니다.
- 센서와 동시 출현 분석에 결측과 이탈의 구분, 요약 봉투, 점수 보조 지표를 옵션으로 더했습니다. [옵션 설명](epcis.md#v080)

## [v0.7.0](releases/v0.7.0.md)

- `npm run benchmark:sensor`로 센서 탐지 방식을 합성 자료에서 비교합니다. [시험 자료와 지표](sensor-benchmark.md)

## [v0.6.0](releases/v0.6.0.md)

- `dl`은 EPC URN과 GS1 Digital Link를 서로 바꿉니다(16개 식별자 유형).
- `fold`와 `trace --as-of-record-time`은 "그 시점에 저장소가 알고 있던 것"으로 이력을 다시 만듭니다.
- `dte`는 사건을 UNTP DTE 봉투에 담고, 대조하고, 식별자를 가립니다.
- `contracts`에 동시 출현, 옛 식별자 대응, 조회 범위 표시, 센서 이상 네 가지를 더했습니다. [사용법](epcis.md#v060)

## v0.5.0 이하

[GitHub 릴리스 목록](https://github.com/Technoetic/EPCIS-CBV/releases)에서 확인하세요. 설치 이름이 `pg-traceability`였던 v0.3.1 이전에서 올리는 방법은 [설치와 이전](rename.md)에 있습니다.
