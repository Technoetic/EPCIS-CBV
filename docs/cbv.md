# EPCIS & CBV 사용 안내

출하 사실은 EPCIS 사건에 기록합니다. `bizStep`이 `shipping`이면 출하 작업을 했다는 뜻이고, `disposition`이 `in_transit`이면 사건 직후 운송 중이라는 뜻입니다. 한 팔레트의 수령, 포장 검사, 온도 경보와 정정 이력을 [합성 예제](../kits/full/examples/cbv)로 확인할 수 있습니다.

설치 ID와 실행 명령은 `epcis`입니다. 아래 명령은 플러그인 루트에서 Node.js 22.16 이상으로 실행합니다. CLI와 HTML 실습은 로컬에서 동작합니다. 입력 문서에 적힌 URL을 열거나 외부로 보내지 않습니다.

## 1. 사전에서 찾기

```sh
node scripts/epcis.cjs cbv list --search 출하
node scripts/epcis.cjs cbv list --group MeasurementType
node scripts/epcis.cjs cbv lookup shipping --group BizStep
node scripts/epcis.cjs cbv lookup urn:epcglobal:cbv:disp:in_transit
node scripts/epcis.cjs cbv lookup https://ref.gs1.org/voc/Temperature
node scripts/epcis.cjs cbv demo --out cbv.html
```

`list`는 대소문자를 무시하고 용어와 한글 풀이, URI, 필드 일부를 검색합니다. `lookup`과 실제 검사는 철자와 대소문자가 같아야 합니다. `--group`으로 필드까지 제한할 수 있습니다. `demo`만 실행하면 실습 결과를 JSON으로 받습니다. `--out`은 기존 파일을 덮어쓰지 않습니다.

| 어휘군 | 용어 수 | 사용 위치 | 예 |
|---|---:|---|---|
| BizStep | 41 | `bizStep` | `shipping`, `receiving` |
| Disp | 33 | `disposition`, `persistentDisposition.set / unset` | `in_transit`, `completeness_verified` |
| BTT | 13 | `bizTransactionList[].type` | `po`, `desadv` |
| SDT | 3 | `sourceList[].type`, `destinationList[].type` | `owning_party`, `possessing_party`, `location` |
| ER | 2 | `errorDeclaration.reason` | `incorrect_data`, `did_not_occur` |
| MeasurementType | 72 | `sensorReport[].type` | `Temperature`, `Acceleration` |
| SensorAlertType | 2 | `sensorReport[].exception` | `ALARM_CONDITION`, `ERROR_CONDITION` |
| Comp | 14 | `sensorReport[].component` | `x`, `y`, `z` |

사전에 있는 **8개 어휘군 180개**는 [GS1 EPCIS 2.0.1 컨텍스트](https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld)의 해당 필드에 연결한 값입니다. 한글 풀이는 이 프로젝트에서 붙인 설명입니다. 표준 코드와 번역은 별개입니다.

- 106개는 [CBV 온톨로지](https://ref.gs1.org/standards/epcis/2.0.1/cbv-ontology.ttl)의 웹 URI와 유형별 URN 쌍으로 대조합니다. `shipping`은 `https://ref.gs1.org/cbv/BizStep-shipping`과 `urn:epcglobal:cbv:bizstep:shipping`에 대응합니다.
- 측정량 72개와 경보 2개는 `https://ref.gs1.org/voc/` 이름공간을 사용합니다. 이 74개의 `urn`은 `null`입니다. `https://gs1.org/voc/`로 시작하는 별도 표기는 자동 치환하지 않습니다.
- [CBV 1.2.2](https://ref.gs1.org/standards/cbv/1.2.2/)와 비교한 범위는 76개 중 75개 유지, `transforming` 제외, 105개 추가입니다. `addedSince122`는 비교 표식입니다. `no_pedigree_match`는 사용 중단 권고로 표시합니다. 판본 차이가 자동 이전 가능성을 뜻하지는 않습니다.

## 2. 발신과 수신 규칙 선택하기

```sh
node scripts/epcis.cjs cbv validate --file kits/full/examples/cbv/route.json
node scripts/epcis.cjs cbv validate --file kits/full/examples/cbv/check.json --profile compatible
node scripts/epcis.cjs validate --file kits/full/examples/cbv/temp.json --cbv compliant
node scripts/epcis.cjs cbv validate --file kits/full/examples/cbv/base.json --file kits/full/examples/cbv/fix.json
```

`cbv validate`는 `compliant`가 기본입니다. 일반 `validate`는 기존 EPCIS 검사로 시작하며 `--cbv`를 지정하면 같은 CBV 보고서를 반환합니다. 두 모드는 [GS1 CBV 2.0.0](https://ref.gs1.org/standards/cbv/2.0.0/)을 바탕으로 **이 플러그인이 구현한 부분 검사**입니다. 모든 CBV 조건이나 GS1 인증 여부를 판정하지 않습니다.

| 조건 | `compliant` 발신 | `compatible` 수신 |
|---|---|---|
| 업무 단계 생략 | 오류 | 허용 |
| 일반 상태 또는 거래 유형 생략 | 허용 | 허용 |
| 출발·도착 역할 누락 | 오류 | 오류 |
| 사설 업무 단계·상태 등 | 오류 | 경고와 함께 허용 |
| 사설 측정량의 웹 URI 또는 선언한 CURIE | 계약 확인 경고 | 계약 확인 경고 |
| 없는 표준 코드·철자 오류·다른 어휘군 | 오류 | 오류 |
| PGLN을 물건으로 사용, 확인된 측정량·단위 충돌 | 오류 | 오류 |
| `eventID` 누락 | 오류 | 오류 |
| UUID v1·v4 URN 또는 지원하는 해시 형식 이외의 사건 URI | 오류 | 경고 |
| `did_not_occur` 선언에 대체 사건 ID 포함 | 오류 | 경고 |
| 수령 직후 상태가 `in_transit` | 경고 | 경고 |

발신 모드는 CBV 5.1절과 7.1.2절의 표현 차이를 고려해 매 사건에 `bizStep`을 요구합니다. EPCIS에서 선택값인 `eventID`는 이 제품의 재전송·정정 추적 때문에 두 모드 모두 필요합니다. 값이 없는 경우 추측해서 채우지 않습니다. [일반 프로파일 제한](epcis.md#scope)도 적용됩니다.

결과에서 `valid`는 오류가 없다는 뜻입니다. 경고가 있으면 `findings`의 `code`와 0부터 시작하는 `path`를 확인하세요. 진단은 처음 200건까지 표시하고 전체 오류·경고와 생략 건수를 따로 셉니다. `usage`는 표준 용어의 축약값·웹 URI 사용 횟수입니다. 오류가 있으면 이력 집계 `history`를 계산하지 않습니다.

| 종료 코드 | 처리 |
|---|---|
| 0 | 실행 성공. 경고가 있으면 거래처 규칙 확인 |
| 1 | 사용법, 읽기, JSON 구문 또는 정규화 실패. 입력을 확인한 뒤 다시 실행 |
| 2 | CBV 검사 오류, 정확한 조회 실패 또는 당사자 연결 보류. 원본을 보존하고 원인 확인 |

다른 명령까지 포함한 종료 코드의 뜻은 [결과 읽는 법](results.md#exit-codes)에 있습니다.

`--file`은 로컬 `.json` 또는 `.jsonld` 일반 파일이며 파일마다 최대 4 MiB입니다. 검사는 1~16개 문서, 정규화와 소유자 대조는 1개 사건 문서를 받습니다. 표준 컨텍스트와 `ext` 또는 `x_name` 확장 사전만 받습니다. 같은 이름을 다른 의미로 재정의한 컨텍스트, 중복 키와 잘못된 UTF-8은 거부합니다.

<a id="receipt"></a>
### 검증 기록(receipt) 확인하기

`cbv validate --receipt`는 판정에 검증 기록(receipt, `epcis/validation-receipt/1.1`, `--mask`를 쓰면 `1.2`)을 붙입니다. 어떤 문서를 어떤 규칙으로 검사해 무슨 결과가 나왔는지 해시로 남긴 것입니다. 옵션을 생략한 기본 출력은 그대로입니다. Windows PowerShell 5.1에서는 `>` 대신 [Out-File로 저장](results.md#save)하세요.

```sh
node scripts/epcis.cjs cbv validate --file kits/full/examples/epcis/r7.json --profile compatible --receipt > receipt.json
node scripts/epcis.cjs contracts verifyReceipt --receipt receipt.json
node scripts/epcis.cjs contracts verifyReceipt --receipt receipt.json --file kits/full/examples/epcis/r7.json
```

| 검증 기록 필드 | 고정하는 내용 | 어긋나면 표시되는 `mismatches` |
|---|---|---|
| `documents` | 문서마다 내용의 SHA-256. 키 순서와 공백은 무시하고 문서 순서는 구별 | `documents` (`--file` 필요) |
| `verdict` | 판정 건수, 보고된 규칙 코드별 건수, 전체 보고서의 해시 | `verdict` (`--file` 필요), `report` |
| `ruleset.components` | 어휘, 단위표, 적합성 케이스, `review.cjs`가 불러오는 코드 7개 파일 | `terms`, `unitTable`, `conformanceCases`, `code`. 바뀐 파일은 `changedCode`에 표시 |
| `masked` | `--mask`로 가린 사건 | `masked` (`--file` 필요) |
| `digest` | 검증 기록의 나머지 필드 전체 | `seal` |

`--file`을 주면 문서 해시를 대조하고 **지금 설치된 규칙으로 검사를 다시 실행**합니다. 검증 기록은 검사 코드의 해시도 담으므로 **그 코드가 바뀐 버전에서 확인하면 `code`로 어긋나고 종료 코드 2입니다.** 이때 `checks.verdict`가 `reproduced`이면 지금 버전에서도 이 문서의 판정은 같다는 뜻입니다. 주석만 고쳐도 파일 해시는 달라집니다. 정해진 필드 밖의 내용이 섞인 검증 기록은 `unknownField`로 거절합니다. `limits`는 안내문이라 원본과 대조하지 않습니다. 일치하면 종료 코드 0, 하나라도 어긋나면 2입니다.

검증 기록에 적힌 합격 여부는 `verifyReceipt`의 `verdict.valid`에 나옵니다. 기록은 온전한데 판정이 불합격이면 `RECORDED_VERDICT_FAILED`로 알리고, 종료 코드는 0입니다.

**해시로 알 수 없는 것도 있습니다.** 기본은 서명이 없어서 내용을 고친 사람이 `digest`까지 다시 계산할 수 있습니다. 이렇게 고친 검증 기록은 `--file` 없이는 `valid: true`이고 종료 코드 0입니다. 그래서 원본도, 확인한 서명도 없으면 `RECEIPT_NOT_CONFIRMED`로 검토를 요청합니다. 서명은 `contracts validationReceipt --sign-key`로 붙이고 `contracts verifyReceipt --verify-key`로 확인합니다([사용법](signing.md#sign)). `cbv validate --receipt`는 서명 옵션을 받지 않습니다.

`--mask`를 쓰면 식별자를 가리고, 확장 필드와 직접 정한 측정 종류의 센서값은 지웁니다([남는 것과 지우는 것](signing.md#mask)). 짐작한 번호를 넣어 알아내지 못하도록 비밀값이 필요합니다([만드는 법](signing.md#mask)). 원본과 비밀값을 가진 사람은 원본이 맞는지 확인할 수 있습니다. 비밀값이 없는 거래처에는 [`receipt` 부분만 보내세요](signing.md#mask). 출력 전체를 비밀값 없이 확인하면 비교하지 못한 필드를 `REPORT_NOT_COMPARED`로 알립니다. v0.14.1까지 `--mask`로 만든 검증 기록은 가린 방법이 달라 원본과 비교할 수 없으므로 `legacyMask`로 표시하고 거절합니다. 새로 발행하세요. `--allow-legacy`는 이 비교만 건너뜁니다. 코드가 바뀌었다는 `code`는 그대로 남습니다.

검증 기록을 포함한 출력은 64 MiB까지 발행하고 읽습니다. `--mask`는 사건 전체를 다시 담으므로 큰 파일을 여러 개 묶으면 넘을 수 있습니다. 이때는 발행을 거절하니 문서를 나눠 발행하세요.

v0.10.0이 발행한 `1.0` 검증 기록에는 문서와 코드 해시가 없습니다. 기본으로 `legacyFormat`을 표시하고 거절합니다. 그대로 받아들이면 새 검증 기록의 버전 표시만 바꿔 검사를 피할 수 있기 때문입니다. 원본이 있으면 검증 기록을 새로 발행하세요. 원본이 없어 이전 수준의 규칙 대조만 필요하면 `--allow-legacy`를 붙입니다. 이때도 어휘, 단위표, 적합성 케이스가 발행 당시와 달라졌다면 `terms`, `unitTable`, `conformanceCases`를 표시하고 거절합니다. 적합성 케이스를 추가하기만 해도 달라지므로, 판정이 여전히 같은지는 `--file`을 준 결과의 `checks.verdict`로 확인하세요.

<a id="withdrawals"></a>
### 틀린 규칙을 철회하고 옛 판정 찾기

규칙을 고치면 새 판정은 바로잡히지만 이미 발행한 검증 기록은 그대로 남습니다. [철회 기록](../kits/full/epcis/cbv/withdrawals.json)은 어떤 규칙이 왜 틀렸는지 남기고, `withdrawalImpact`는 그 규칙에 기댄 검증 기록을 찾습니다. 배포본의 기록은 비어 있습니다. 거래처나 현장에서 따로 관리하는 기록은 `--withdrawals`로 더합니다.

```sh
node scripts/epcis.cjs contracts withdrawalImpact --receipt receipt.json
```

보관한 파일이 여럿이면 `--receipt`를 반복하고, 따로 관리하는 기록은 다음처럼 더합니다. 파일 이름은 여러분 것으로 바꾸세요.

```text
node scripts/epcis.cjs contracts withdrawalImpact --receipt 내-검증기록-1.json --receipt 내-검증기록-2.json --withdrawals 내-철회기록.json
```

아래는 형식을 보여 주는 가상의 기록입니다. 실제로 철회한 규칙이 아닙니다.

```json
{
  "schema": "epcis/withdrawals/1.0",
  "withdrawals": [{
    "id": "EXAMPLE-1",
    "date": "2026-12-22",
    "subject": "rule:ReceivingInTransit",
    "effect": "over-reported",
    "reason": "가상의 예: 정상인 수령 기록에도 경고를 냈습니다.",
    "rulesets": ["sha256:1111111111111111111111111111111111111111111111111111111111111111"]
  }]
}
```

| 필드 | 쓰는 법 |
|---|---|
| `subject` | 규칙 하나는 `rule:<코드>`, 표는 `data:terms`나 `data:unitTable`, 코드 파일은 `code:cbv/units.cjs`처럼 적습니다. 표와 파일을 철회하면 거기에 기댄 규칙까지 함께 따라갑니다. |
| `effect` | 정상을 문제로 보고했으면 `over-reported`, 문제를 놓쳤으면 `under-reported`, 둘 다면 `both`입니다. |
| `rulesets` | 틀린 규칙셋의 해시입니다. 검증 기록 맨 끝의 `digest`가 아니라 `ruleset.digest`를 적습니다. 생략하면 모든 규칙셋을 뜻합니다. |
| `correctedRulesets` | 규칙을 고친 뒤의 규칙셋 해시입니다. 여기에 적은 규칙셋의 검증 기록만 제외합니다. 어느 목록에도 없으면 지금 설치된 규칙셋이라도 후보로 남기므로, 고친 버전을 낼 때마다 추가하세요. |
| `replacement` | 고친 버전이나 대체 규칙에 대한 설명입니다. 선택 사항입니다. |

| 결과 `tier` | 뜻 |
|---|---|
| `exact` | 철회한 규칙이 그 검증 기록에서 실제로 무언가를 보고했습니다. |
| `estimated` | 검증 기록만으로는 제외할 수 없는 후보입니다. 규칙이 문제를 놓친 경우, 목록에 없는 규칙셋, 건수나 해시의 앞뒤가 맞지 않는 검증 기록, 규칙 코드가 없는 v0.10.0 검증 기록이 여기에 들어갑니다. 이유는 `because`에 표시합니다. |
| `null` | 기록된 철회에 기대지 않았습니다. 규칙이 옳다는 뜻은 아닙니다. |

다시 볼 검증 기록이 있으면 종료 코드 2를 반환합니다. 옛 검증 기록은 고치지 않습니다. `--verify-key`를 주면 서명도 확인하고, 맞지 않는 검증 기록은 후보로 남깁니다(`doubtful`). 서명이 없는 검증 기록은 앞뒤가 맞게 고쳤을 때 가려내지 못합니다. 기본은 서명이 없고 `contracts validationReceipt --sign-key`로 붙입니다. 원본 문서로 `cbv validate --receipt`를 다시 실행해 새로 발행하세요. 전달한 검증 기록만 찾으므로, 검증 기록 없이 `--cbv`로 저장한 사건은 나오지 않습니다.

<a id="weighted-lineage"></a>
### 수량 가중 계보와 판정 프로파일

`blastRadius`는 회수 대상이 될 수 있는 물건을 찾고, `weightedBlastRadius`는 거기에 원료가 차지하는 비율(기여 분율)을 더합니다. 혼합 변환에서는 출력이 각 입력의 수량 비율을 이어받는 균일 혼합을 가정하고, 공정마다 단위별 입력·출력 합계를 질량 수지로 검사합니다. `transformationID`가 같은 사건은 한 공정으로 봅니다. 용기째 투입한 원료는 포장 기록에 적힌 수량으로 셈합니다. `--tolerance`는 상대 허용오차입니다.

```sh
node scripts/epcis.cjs contracts weightedBlastRadius --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7 --tolerance 0.01
```

찾은 물건마다 어떤 관계인지 `relation`에 표시합니다. 관계가 강한 것부터 찾으므로 `--budget`으로 출력 수를 제한해도 강한 관계가 먼저 남습니다. 한도를 넘어 잘렸으면 `alerts`로 알립니다.

| `relation` | 뜻 |
|---|---|
| `material` | 대상으로 만든 것입니다. 대상이 로트면 그 로트의 일련번호도 들어갑니다. |
| `contents` | 대상이나 대상으로 만든 것 안에 들어 있던 것입니다. |
| `container` | 영향받은 물건이 담겼던 용기입니다. 부품을 끼운 제품도 여기에 들어갑니다. |
| `co-packed` | 영향받은 물건과 같은 때 같은 용기에 있었거나, 그런 이웃으로 만든 것입니다. 원료가 들어 있다는 뜻이 아닙니다. |

| 결과 | 뜻 |
|---|---|
| `tier` | `exact`는 일련번호끼리만 이어진 `material`과 `contents`입니다. 나머지는 확인할 후보인 `estimated`입니다. |
| `fraction` | 루트가 해당 노드의 몇 분율을 설명하는지. 회계상의 몫이며 개별 단위의 측정값이 아닙니다. |
| `tier: unknown` | 분율을 정할 수 없습니다. 단위가 섞였거나, 앞 단계 기록이나 용기의 내용물을 모르거나, 한 드럼을 여러 공정에 나눠 쓴 경우입니다. `container`와 `co-packed`는 늘 여기에 들어갑니다. 하한만 `fractionLowerBound`에 남습니다. |
| `populationCollapse` | 미수집 입력 단계가 경로에 있어 포함 범위를 모집단 전체 아래로 좁힐 수 없습니다. |
| `massBalance[].status` | 단위별 수지가 `balanced`, `imbalanced`, 수량을 알 수 없어 `unknown` 중 하나입니다. 서로 다른 단위는 환산하지 않습니다. |
| `custody.model` | `identity-preservation`, `segregation`, `mass-balance`, `unknown` 중 하나와 분율이 알려진 노드의 비율인 `provenanceCoverage`를 함께 표시합니다. 찾은 것이 없으면 둘 다 `null`입니다. |

`judgmentProfile`은 판정 뒤의 선택을 선언으로 고정합니다. 결정은 허용오차(`tolerance`), 마스킹 수준(`masking`), 그래프 깊이(`graphDepth`), 센서 임계(`sensorThreshold`) 네 가지이며, 이름 있는 프로파일 `baseline`, `strict`, `recall` 중 하나를 고르거나 `--profile-file`로 네 결정을 모두 선언합니다. 일부만 선언하면 거절합니다. 결정이 다른 프로파일에 `baseline`, `strict`, `recall`이라는 이름을 붙여도 거절하니 다른 이름을 쓰세요. 판정에는 프로파일, 입력 문서, 규칙셋, 검증 기록의 해시와 함께, 결과가 한도에서 잘렸는지(`lineage.truncated`)와 확인할 이유(`alerts`)가 남습니다. 센서 임계는 적어 두기만 하고 평가하지 않습니다. 선언하면 `notEvaluated`에 `sensorThreshold`가 남으니 센서값은 `sensorTraceAnomaly`로 따로 확인하세요. `strict`는 판정 안의 식별자를 가리므로 `--secret-file`이 필요합니다([만드는 법](signing.md#mask)). 다시 확인할 때도 같은 비밀값을 줍니다.

```sh
node scripts/epcis.cjs contracts judgmentProfile --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7 --profile baseline > judgment.json
node scripts/epcis.cjs contracts judgmentStaleness --judgment judgment.json --file kits/full/examples/epcis/r7.json
```

`judgmentStaleness`는 입력, 규칙셋, 계산 방식이 판정 당시와 달라졌으면 `stale`과 이유(`inputs-changed`, `ruleset-changed`, `lineage-calculation-changed`)를 표시하고 종료 코드 2를 반환합니다. `stale`은 판정이 틀렸다는 뜻이 아니라 지금 입력으로 다시 판정하라는 뜻입니다.

원본을 함께 주면 판정에 적힌 기준으로 다시 계산해 비교합니다. 결과가 다르면 `differs`와 다른 항목을 표시하고 종료 코드 2를 반환합니다. 판정이 고쳐졌거나 다른 버전의 도구가 만들었다는 뜻이므로 **`differs`인 판정의 숫자는 쓰지 마세요.** 규칙이 틀려서 철회한 경우는 위의 `withdrawalImpact`가 찾습니다. 판정도 기본은 서명이 없고 `contracts judgmentProfile --sign-key`로 붙입니다. 확인할 때는 `judgmentStaleness`에 `--verify-key`를 줍니다([사용법](signing.md)). 판정이 `graphDepth`에서 멈췄으면 `JUDGMENT_DEPTH_LIMITED`로 알리고, 옛 판정이 기본 프로파일의 이름에 다른 결정을 담았으면 `PROFILE_NAME_TAKEN`으로 검토를 요청합니다.

<a id="evidence-tiers"></a>
### 증거 층위와 표 보고서

검증 케이스가 많다고 근거가 고른 것은 아닙니다. `evidenceCoverage`는 케이스마다 무엇과 대조했는지를 층위로 나눠 보여 줍니다.

```sh
node scripts/epcis.cjs contracts evidenceCoverage
node scripts/epcis.cjs contracts tableReport
```

| 층위 | 뜻 | 케이스 |
|---|---|---:|
| `standard-clause` | EPCIS 2.0.1·CBV 2.0.0 본문이 규칙을 직접 정합니다. | 적합성 스위트 24개 |
| `synthetic-fixture` | 이 프로젝트의 프로파일·정책 선택을 합성 케이스로 고정합니다. | 적합성 스위트 14개, 센서 벤치마크 18개 |
| `planted-error` | 규칙 파일 사본에 오류를 하나씩 심고 검사가 알아채는지 봅니다. | 404개 |
| `external-reference` | 외부 표·등록부 스냅샷이 기대값을 정합니다. | 적합성 스위트 4개, 표준 스냅샷 대조 2건 |

적합성 스위트 출력의 케이스마다 `evidenceTier`가 붙고, 층위별 합계가 `evidenceTiers`에 나옵니다. 심은 오류와 센서 벤치마크 수치는 레지스트리 기록이며, 시험이 실제 스크립트로 다시 세어 대조하므로 낡은 기록은 빌드에서 실패합니다. **층위는 근거의 출처이지 강도 등급이 아닙니다.** 합성 fixture가 지역 정책을 정확히 고정할 수도 있고, 표준 조항을 잘못 읽었을 수도 있습니다. 외부 참조 항목은 고정한 스냅샷을 가리킬 뿐 이 명령이 다시 받아 대조하지 않으므로, 원본이 그 뒤로 움직인 것은 드러나지 않습니다.

`tableReport`는 판정이 기대는 두 표 자체를 검사합니다. 어휘표는 그룹별 개수와 합계 180개, 두 어휘에 같은 철자가 있는 경우, 한국어 라벨과 사건 필드가 빠진 항목을 보고합니다. 단위표는 측정 유형 72개, 단위 코드 112개, 검토한 조합 127개와 함께, 한 코드가 두 차원에 걸친 경우와 차원 벡터 모양이 틀린 경우를 찾습니다. 에너지와 토크처럼 차원이 같은 측정 유형 묶음도 표시하지만, 차원이 같다고 서로 바꿔 쓸 수 있는 것은 아닙니다. 두 표의 해시는 [검증 기록](#receipt)이 고정하는 `terms`, `unitTable` 값과 같아서, 보고서가 어느 표를 검사했는지 검증 기록과 대조할 수 있습니다. 다만 이 보고서는 표를 자기 자신과 대조할 뿐 GS1·QUDT 원본과 다시 맞추지 않습니다. 원본 대조는 `verify-standards.py`와 `verify-unit-table.py`가 맡습니다. 무결성 발견이 있으면 종료 코드 2를 반환합니다.

## 3. 원본을 보존하며 표기 바꾸기

```sh
node scripts/epcis.cjs cbv normalize --file kits/full/examples/cbv/xyz.json --to web
node scripts/epcis.cjs cbv normalize --file kits/full/examples/cbv/route.json --to compact
```

변환한 문서 전체를 표준 출력으로 받습니다. 결과를 보관할 때는 원본과 다른 새 파일을 선택하세요. 출력에는 원본의 식별자와 사설 필드도 들어갑니다. `lookup`은 세 표기를 모두 읽지만, JSON 검사는 유형별 URN을 `LegacyUrn`으로 보고합니다. `normalize`에 정확한 필드와 일치하는 URN을 주면 축약값 또는 웹 URI로 바꿉니다. 전체 XML 문서나 구판 EPCIS 문서를 이전하는 기능은 없습니다.

구형 EPC URN, CBV 1.2.2 용어, `ErrorDeclaration` 정정 사건 ID에서 현행 Digital Link·CBV 2.0 용어·대체 사건으로 가는 제안 체인은 `node scripts/epcis.cjs contracts identifierRetirementChain --identifier <URN> | --term-group <group> --term <value> | --event-id <ID>`로 확인합니다. 결과는 `mapped`/`ambiguous`/`unmapped`/`fail-closed` 상태와 근거이며 자동 적용하지 않습니다.

변환 범위는 위 표의 어휘 필드입니다. `action`, 단위, 수량, 일련번호, 사건 ID, 문서·거래·당사자 식별자, 확장 속성을 어휘로 바꾸지 않습니다. JSON의 공백과 숫자 표시는 달라질 수 있습니다. 결과에 CBV 검사를 다시 실행하고 보존본과 비교하세요. 이미 수집한 같은 사건 ID를 다른 표기로 다시 넣으면 저장소의 내용 충돌 검사에 걸릴 수 있습니다.

`x_partner:unloading`처럼 밑줄이 있는 접두사는 URI 스킴으로 쓸 수 없습니다. 업무 어휘는 `CurieRequiresWeb`으로 보류합니다. 컨텍스트에 `"x_partner": "https://example.org/work/"`가 선언돼 있다면 `--to web`이 `https://example.org/work/unloading`으로 명시적으로 확장합니다. 사설 주소를 임의의 축약값으로 되돌리지는 않습니다. 표준 이름공간을 사설 접두사로 가리켜도 사설 어휘가 되지 않습니다.

## 4. 사례별 확인 사항

| 문서 | 확인할 점 |
|---|---|
| [출하](../kits/full/examples/cbv/base.json) | 업무 단계와 직후 상태를 구분합니다. 이 사건의 해시 입력은 293바이트입니다. |
| [거래처와 장소](../kits/full/examples/cbv/route.json) | 물류 단위 SSCC, 소유 당사자 PGLN, 장소 SGLN과 발주 참조를 구분합니다. |
| [포장 검사](../kits/full/examples/cbv/check.json) | 부모만 관측했을 때 `completeness_inferred`를 설정합니다. 실물을 모두 확인한 뒤 `inspecting`에서 추정 상태를 해제하고 `completeness_verified`를 설정합니다. |
| [온도와 경보](../kits/full/examples/cbv/temp.json) | `8.6 CEL`과 `ALARM_CONDITION`은 별도 보고입니다. 경보가 있었다는 사실만으로 온도 이탈을 확정할 수 없습니다. |
| [3축 가속도](../kits/full/examples/cbv/xyz.json) | `Acceleration`과 `MSK`, 소문자 `x`·`y`·`z`를 확인합니다. 수치 0도 보존합니다. |
| [오류 선언과 대체 사건](../kits/full/examples/cbv/fix.json) | `base.json`과 함께 검사하면 기존 ID의 원본과 선언을 남기고 대체 사건 하나를 유효 이력으로 봅니다. |

### 포장과 정정 이력

[CBV 2.0 44~45쪽](https://ref.gs1.org/standards/cbv/2.0.0/#page=44)은 포장 상태를 추정할 때 `AggregationEvent`도 설명합니다. [EPCIS 2.0.1 63쪽](https://ref.gs1.org/standards/epcis/2.0.1/#page=63)의 지속 상태 적용 표는 이 사건의 적용 대상을 지정하지 않습니다. 공식 JSON 스키마 검사를 통과하는 경우에도 이 제품은 `AggregationStateTarget`으로 보류합니다. 부모에 대한 관측만 있는 경우 `ObjectEvent OBSERVE`를 사용합니다. 실제 해체 시에는 `AggregationEvent DELETE`와 `unpacking`에서 일반 `disposition`에 확인 상태를 기록할 수 있습니다. 실물 확인 근거는 사용자가 보관해야 합니다.

물건·장소·당사자 역할 검사에서는 알려진 EPC 형식과 `id.gs1.org`의 대표 AI를 구별합니다. [GS1 TDS 2.3](https://ref.gs1.org/standards/tds/2.3.0/)의 SGTIN·LGTIN·SSCC·SGLN·PGLN에서 숫자 구성 길이와 필수 접미사를 점검합니다. Digital Link 경로의 중복 AI와 빈 값도 거부합니다. 전체 TDS 문법, 업체 코드 배정, 발급 권한이나 모든 사설 도메인은 검사하지 않습니다.

같은 상태를 한 사건의 `set`과 `unset`에 동시에 넣지 마세요. 오류 선언의 시간은 사건보다 이르면 안 됩니다. 같은 사건 ID의 다른 내용과 정정 순환은 오류입니다. 원본이 없으면 `AbsentOriginal`, 대체 사건이 없으면 `UnresolvedCorrection` 경고를 냅니다. 원본을 만들어 채우지 않습니다.

### 센서와 사건 ID

- [EPCIS 2.0.1 센서 필드](https://ref.gs1.org/standards/epcis/2.0.1/#page=68)에 따라 성분에는 `value`와 `uom`이 필요합니다. 표준편차에는 평균, 백분위에는 순위와 값이 함께 필요합니다. 측정값과 통계량이 모두 없으면 단위를 쓰지 않습니다. 물질과 미생물 식별자는 다른 보고로 나눕니다.
- 센서 측정 유형과 단위는 [검토한 조합](#unit-table)으로 확인합니다. 장비 교정 여부와 경보 기준은 별도 확인 사항입니다.
- 경보에는 `booleanValue` 또는 `uriValue` 하나를 사용합니다. 배포 스키마에 맞춰 `exception`이 있어도 `type`은 필요합니다. 사설 측정량은 웹 URI 또는 선언된 접두사로 받고 경고합니다. JSON Schema의 URI 형식 검사와 호환되도록 전송 전에 `--to web`을 사용하세요.
- 발신 검사에서 `chemicalSubstance`는 InChIKey URI, `microorganism`은 NCBI taxonomy URI 표기를 검사합니다. 등록 사실을 조회하지 않습니다. `coordinateReferenceSystem`은 URI 형식만 검사합니다.
- `eventID` 형식 검사와 해시 일치 검사는 다릅니다. `hash`는 CBV 2.0 8.9.2절의 규칙으로 표준 필드와 확장을 계산합니다. `exception`과 `coordinateReferenceSystem`은 표준의 [속성 순서](https://ref.gs1.org/standards/cbv/2.0.0/#page=96)에 없어서 공개 참조 구현의 자리를 따릅니다. `certificationInfo`와 `recordTime`은 해시에 들어가지 않으므로 바뀌어도 해시는 같습니다. 표준과 참조 구현 어느 쪽도 표기를 정하지 않은 값이 있으면 필드 이름을 알리고 멈춥니다. 필드를 삭제해서 맞추지 마세요. 선언은 원 사건 ID를 유지합니다.

```sh
node scripts/epcis.cjs hash --file kits/full/examples/cbv/xyz.json --index 0
```

[독립 계산기](https://github.com/RalphTro/epcis-event-hash-generator/tree/1ec22c7769c67b145c1ba67058f85d846a5714a7)와 대조한 이 사건의 입력은 631바이트입니다. [회귀 테스트](../test/cbv.test.cjs)에 출하·거래처·가속도 세 비교값이 있습니다.

<a id="unit-table"></a>
### 측정 유형과 단위 조합

[검토표](../kits/full/epcis/cbv/unit-table.json) 버전 `2026-12-20`은 GS1 CBV 2.0 측정 유형 72개와 단위 코드 112개에서 검토한 조합 127개를 담습니다. 값이나 단위를 변환하지 않습니다. `cbv validate`와 `--cbv`를 지정한 검증·수집에 같은 규칙이 적용됩니다. `compliant`와 `compatible` 모두 다음처럼 판정합니다.

| 측정 유형과 단위 | 결과 | 처리 |
|---|---|---|
| `Voltage`와 `VLT`, `Temperature`와 `CEL` | `matched` | 명시적으로 검토한 조합입니다. |
| `Voltage`와 `CEL`, `Mass`와 `VLT` | `conflicts` | 알려진 물리적 차원이 다르므로 `UnitMismatch` 오류입니다. CBV 수집 시 선택한 실패 정책을 따릅니다. |
| `Temperature`와 `ZZZ`, `Torque`와 `JOU` | `unverified` | 코드가 표 밖이거나 같은 차원에서 의미가 확인되지 않았습니다. `UnitNotChecked` 경고를 남깁니다. |

보고서의 `unitChecks`는 대조한 조합이 있을 때 버전과 `checked`, `matched`, `conflicts`, `unverified` 합계를 제공합니다. `checked`에는 단위가 있는 CBV 측정 유형만 포함됩니다. 필수 필드나 어휘 검사를 먼저 통과해야 합니다. 거래처 확장 측정 유형과 입력하지 않은 단위는 별도 규칙을 확인하세요.

[CBV 2.0 56~61쪽](https://ref.gs1.org/standards/cbv/2.0.0/#page=56)을 기준으로 사람이 조합을 검토했습니다. 58쪽의 `Exposure`는 빛에 대한 노광량으로 `B64`(럭스초)·`B63`(럭스시)을 받습니다. 에너지와 토크는 물리적 차원이 같아도 서로 바꿔 쓰지 않습니다. `B38`처럼 거래처가 용도를 확인해야 할 코드는 검토표 밖에 둡니다.

```text
node --test test/v090.test.cjs
python -B scripts/verify-unit-table.py --download
```

첫 명령은 오프라인으로 동작합니다. 둘째 명령은 [출처 목록](references.md#evidence-v090)의 두 공개 스냅샷만 받아 SHA-256과 코드 존재·차원을 대조합니다. `--local DIR`에는 `rec20.jsonld`와 `VOCAB_QUDT-UNITS-ALL.ttl`을 둡니다. 실제 사건은 전송하지 않습니다. 이 검사는 거래처 계약상의 허용 범위, 모든 UN/CEFACT 코드 또는 GS1 인증을 보증하지 않습니다.

## 5. 소유 당사자와 법인 기록 대조하기

GS1의 CBV는 사건에 쓰는 표준 어휘입니다. EU [SEMIC Core Business Vocabulary 2.3.0](https://semiceu.github.io/Core-Business-Vocabulary/releases/2.3.0/)은 법인 정보를 기술합니다. 같은 약칭을 쓰는 두 모델을 연결하려면 확인한 대응표가 필요합니다.

```sh
node scripts/epcis.cjs cbv party --file kits/full/examples/cbv/route.json --mapping kits/full/examples/cbv/mapping.json --entity kits/full/examples/cbv/entity.jsonld
```

1. 수신 검사를 통과한 단일 출하 사건에서 `destinationList`의 `owning_party` 한 곳만 찾습니다. 장소와 점유자로 소유자를 추정하지 않습니다.
2. PGLN URN 또는 체크 숫자가 맞는 표준 AI 417 주소로 [대응표](../kits/full/examples/cbv/mapping.json)를 조회합니다. 역할과 당사자가 같고 `validFrom ≤ eventTime < validUntil`인 행이 하나여야 합니다. 도착 시각이나 조회 시각을 쓰지 않습니다. 다른 유효 행이 겹치면 보류합니다.
3. `approved`가 불리언 `true`인 행의 법인 URI·발급기관·등록 체계·문자열 등록번호를 [법인 예제](../kits/full/examples/cbv/entity.jsonld)와 대조합니다. `0042`와 `42`를 구별합니다. 성공하면 `matched`, 매핑 버전과 행 번호, 사건·당사자·법인 식별자를 출력합니다.
4. 도착 소유자가 여럿이면 `OwnerCount`, 승인 전이면 `ApprovalRequired`, 유효 기간 밖이면 `NoActiveMapping`, 중복이면 `OverlappingMappings`, 등록정보 누락은 `RegistrationRequired`, 불일치는 `RegistrationMismatch`로 보류합니다.

이 명령은 예제와 같은 고정 컨텍스트의 단일 `LegalEntity` 및 단일 `Identifier` 구조만 받습니다. 다른 필드, 추가 그래프, 별칭, 중첩 컨텍스트가 섞인 자료는 보류합니다. 운영 기록은 원본을 보존한 채 출처가 확인된 별도 입력으로 준비하세요. 대응표를 승인하는 기능이나 법인 등기·영업 상태를 증명하는 기능은 없습니다. 예제의 승인값과 법인은 가상입니다.

## 6. PostgreSQL과 로컬 수신

[Full 저장과 HTTP 실습](epcis.md)에 쓰는 `capture` 또는 `serve` 명령에 `--cbv compliant`나 `--cbv compatible`을 추가합니다. 수신 규칙은 서버를 시작하는 사람이 고릅니다. 요청 헤더로 바꿀 수 없습니다. `POST /events`와 `POST /capture` 모두 적용됩니다. 묶음은 202를 받은 후 작업 결과를 조회하세요.

기본 `rollback`은 오류 시 문서 전체를 저장하지 않습니다. `proceed`에서는 정상 사건만 저장하고 오류 인덱스를 반환합니다. 오류 선언이 하나라도 있으면 `rollback`만 허용합니다. 저장 단계의 CBV 검사는 오류를 차단합니다. 경고와 사용 어휘는 사전에 `cbv validate`로 확인하세요.

플래그를 생략하면 일반 EPCIS 입력 검사를 사용합니다. 기존 v0.4.0 테이블, SQL 함수와 저장 ID는 유지됩니다. SQL 함수를 직접 호출하면 애플리케이션의 선택 검사 단계는 지나지 않습니다. Lite에서는 공통 CLI의 파일 기능을 사용합니다.

## 7. 시험 결과 재현하기

```text
node scripts/verify-cbv.cjs
python -m pip install -r test/requirements.txt
python -B scripts/verify-standards.py --download --examples
```

첫 명령은 합성 사례 40개의 판정과 오류 코드를 로컬에서 대조합니다. 마지막 명령은 [고정한 파일 목록과 SHA-256](../scripts/verify-standards.py)에 따라 참조 파일 6개와 [공개 예제 4개](https://ref.gs1.org/standards/epcis/2.0.1/artefacts)를 가져와 검사합니다. 이미 파일이 있으면 `--download` 대신 `--local <폴더>`를 지정할 수 있습니다. 사용자 문서는 전송하지 않습니다.

| 대조 대상 | 문서 수 | 발신 허용 | 수신 허용 |
|---|---:|---:|---:|
| 원본 합성 예제 | 6 | 6 | 6 |
| 값 바꾸기·생략·순서 변경 등 | 34 | 9 | 14 |
| GS1 공개 예제 | 4 | 0 | 0 |
| 합계 | 44 | 15 | 20 |

검증 도구는 **44개 모두에서 예상한 결과가 확인되어야 성공**합니다. 의도적으로 잘못된 코드와 역할을 넣은 문서도 있으므로 허용 건수는 품질 점수가 아닙니다. GS1 예제 4개는 공식 JSON 스키마에는 맞지만 여기서 허용하는 컨텍스트 판본 또는 확장 접두사 범위를 벗어납니다. 원본을 바꾸지 않고 해당 경계가 유지되는지 시험합니다.

<a id="planted-errors"></a>
### 심은 오류로 시험을 시험하기

```text
npm run verify:planted
node scripts/verify-planted.cjs --kind rename --file cbv/review.cjs
```

시험이 모두 통과해도 규칙이 망가졌을 때 알아챈다는 보장은 없습니다. 이 명령은 규칙 파일 7개의 임시 사본에 오류를 하나씩 심고, 적합성 스위트와 관련 시험이 실패하는지 확인합니다. 저장소 파일은 바꾸지 않습니다. 놓친 오류가 있으면 `missed`에 파일과 줄을 표시하고 종료 코드 2를 반환합니다.

| 심는 오류 | 예 | 심은 수 | v0.10.0 시험이 놓친 수 | 현재 놓친 수 |
|---|---|---:|---:|---:|
| `rename` 규칙 코드 이름 변경 | `CompletenessUse` → `Mutated` | 39 | 3 | 0 |
| `silence` 검사 끄기 | `issue(...)`가 아무것도 보고하지 않음 | 80 | 17 | 0 |
| `severity` 오류와 경고 뒤집기 | `!strict` → `strict` | 14 | 5 | 0 |
| `compare` 같음과 다름 뒤집기 | `===` → `!==` | 114 | 9 | 0 |
| `logic` 그리고와 또는 뒤집기 | `&&` → `\|\|` | 106 | 18 | 0 |
| `bound` 경계값 포함 여부 변경 | `<` → `<=` | 23 | 9 | 0 |
| `negate` 조건의 부정 제거 | `if (!x)` → `if (x)` | 28 | 2 | 0 |
| 합계 | | 404 | 63 | 0 |

적합성 스위트는 스캐폴드한 프로젝트에서도 실행되므로 규칙 코드의 이름, 보고 여부, 심각도가 바뀌면 스위트만으로 알아채야 합니다. 이 조건은 `npm test`에서 매번 확인합니다. 나머지는 [경계 시험](../test/rule-boundaries.test.cjs)과 기존 시험이 맡습니다.

**0건은 규칙이 옳다는 뜻이 아닙니다.** 위 일곱 종류의 한 곳짜리 변경을 알아챈다는 뜻입니다. 애초에 표준을 잘못 옮긴 규칙이나 여러 곳이 함께 틀린 경우는 드러나지 않습니다. 정규식 내용, 숫자 상수, 어휘와 단위표의 값은 심지 않습니다. 표의 값은 `verify-standards.py`와 `verify-unit-table.py`가 고정한 원본과 따로 대조합니다.
