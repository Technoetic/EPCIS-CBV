# 결과 읽는 법

명령은 JSON을 화면에 냅니다. 숫자를 옮겨 적기 전에 아래 네 가지를 차례로 확인하세요.

1. **종료 코드**가 0인가
2. **`reviewRequired`** 가 `false`인가
3. `true`라면 **`alerts`** 에 무슨 이유가 적혔는가
4. **`observed`** 가 `true`인가(찾던 로트나 제품이 문서에 나오기는 하는가)

> [!IMPORTANT]
> **경고와 함께 나온 0은 "없음"이 아닙니다.** `shipped: 0`에 `alerts`가 붙어 있으면 "출하되지 않았다"가 아니라 "출하됐는지 이 문서로는 알 수 없다"입니다.

<a id="review"></a>
## 검토가 필요하다는 표시

| 필드 | 뜻 | 할 일 |
|---|---|---|
| `alerts` | 답이 틀렸거나 빠진 것이 있을 수 있습니다. | 사람이 확인합니다. |
| `reviewRequired` | `alerts`가 하나라도 있으면 `true`입니다. | `true`인 동안에는 결과를 결론으로 쓰지 않습니다. |
| `notices` | 정상적인 사실입니다. 예를 들어 팔레트를 전부 비운 기록이 있습니다. | 읽어 두면 됩니다. |

각 항목에는 대문자로 쓴 이유 `reason`이 있고, 관련 사건 `eventID`나 대상 `id`가 붙습니다. 같은 이유가 여러 번 나오면 `count`로 묶습니다.

로트 번호를 `R7` 대신 `R8`로 잘못 친 예입니다. 아래는 결과의 일부입니다.

```sh
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R8
```

```text
"observed": false,
"reviewRequired": true,
"counts": { "produced": 0, "producedLots": 0, "shipped": 0, "shippedLots": 0,
            "received": 0, "receivedLots": 0, "nonConformant": 0 },
"alerts": [ { "reason": "ROOT_NOT_OBSERVED", "candidates": [
  { "id": "https://id.gs1.org/01/09520123456795/10/R7", "why": "same item" } ] } ]
```

출하가 0건인 것이 아니라 찾는 로트가 문서에 없습니다. `candidates`에 같은 품목의 R7이 나오므로 번호를 잘못 친 것을 알 수 있습니다.

### 출하 추적(`trace`)에서 자주 보는 이유

| `reason` | 무슨 일인가 | 확인할 것 |
|---|---|---|
| `ROOT_NOT_OBSERVED` | 찾는 번호가 문서에 없습니다. 비슷한 번호가 있으면 세 개까지 함께 보여 줍니다. | 번호의 철자, 빠진 파일 |
| `NO_KNOWN_CONTENTS` | 스캔한 팔레트나 상자에 무엇이 들었는지 기록이 없고, 그때 행방을 모르는 대상 물건이 있었습니다. 대상 물건이 들어 있을 수 없었다면 `notices`에 나옵니다. 도착한 뒤 나간 기록이 없는 물건은 그 장소에 있는 것으로 보므로, 다른 장소에서 나간 팔레트는 묻지 않습니다. 상자 단위 품목(GTIN 첫 자리 1~8)은 속에 든 품목이나 로트 번호가 대상과 같을 때만 묻고 `candidates`에 적습니다. 대상 상자의 속 품목이 낱개로 나가거나 쓰여도 묻고, 그 낱개를 `other`에 적습니다. | 포장 기록, 상자를 뜯은 기록 |
| `CONTENTS_NOT_FOLLOWED` | 팔레트나 상자의 번호로 찾았는데, 그 안의 물건이 꺼내졌거나 따로 움직였습니다. 결과는 그 용기의 움직임만 셉니다. 모두 든 채로 있으면 `notices`에 나옵니다. | 속 물건 하나하나를 `trace`로 다시 찾기. 무엇이 들어 있었는지는 `blastRadius`가 보여 줍니다. |
| `UNKNOWN_INPUT_CONTENTS` | 용기째 공정에 넣었는데 용기의 내용물을 모릅니다. 대상 물건이 들어 있을 수 없었다면 `notices`에 나옵니다. | 포장 기록, 투입 로트 |
| `ORDER_AT_SAME_TIME_UNKNOWN` | 용기를 비우거나 쓴 시각이 채우거나 내보낸 시각과 똑같아 어느 것이 먼저인지 알 수 없습니다. | 실제 순서, 기록한 시계의 단위 |
| `OLD_LOAD_MAY_REMAIN` | 나갔던 용기를 비운 기록 없이 다시 채워 보내거나 썼습니다. 전에 담은 물건(`ids`)도 들어 있는 것으로 셉니다. | 해체 기록 누락 |
| `LEFT_BEFORE_USE` | 이미 나간 제품이 돌아온 기록 없이 용기에 든 채 공정에 들어간 것으로 적혀 있습니다. | 용기에서 꺼낸 기록, 반품 기록 |
| `PREPARED_NOT_SHIPPED` | 상차나 출하 대기 기록은 있는데 출하 기록이 없습니다. | 출하 도크의 기록 |
| `UNKNOWN_BUSINESS_STEP` | 표준에 없는 업무 단계를 거친 뒤 행방을 모르는 대상 제품이 있습니다. 그 단계가 출하를 뜻할 수도 있습니다. 모두 나갔거나 쓰였으면, 또는 생산·포장 기록이면 `notices`에 나옵니다. 이미 나간 제품이 도착한 곳에서 거친 단계도 `notices`입니다. | 그 값을 만든 시스템의 담당자 |
| `OBSERVED_WITHOUT_STEP` | 업무 단계 없이 스캔했고 나간 기록이 없습니다. | 그 스캔이 출하인지 |
| `POSSIBLE_SHIPMENT` | 운송 중이라는 표시는 있는데 출하 기록이 없습니다. | 출하 도크의 기록 |
| `PACKED_AFTER_LEAVING` | 상자가 나간 뒤에 포장 기록이 적혔습니다. | 스캐너의 시계, 포장 순서 |
| `OBSERVED_NOT_PACKED` | 상자 안에서 봤지만 넣은 기록이 없습니다. | 포장 기록 |
| `LOT_SHIPMENT_MAY_INCLUDE_SERIAL` | 대상 제품의 로트가 수량으로만 출하됐습니다. 대상 일련번호의 로트를 모르는데, 같은 품목이면서 생산 기록이 없는 로트가 출하된 때도 나옵니다. | 출하 명세의 일련번호, 일련번호의 로트 |
| `LOT_RECEIPT_MAY_INCLUDE_SERIAL`, `LOT_INPUT_MAY_INCLUDE_SERIAL` | 위와 같은 로트가 수량으로만 도착했거나 공정에 투입됐습니다. | 입고 명세, 투입한 일련번호 |
| `CLASS_SHIPMENT_WITHOUT_LOT` | 로트 번호 없이 품목으로만 출하했습니다. | 출하 명세의 로트 번호 |
| `CLASS_WITHOUT_LOT` | 대상 제품은 품목으로만 적혀 있는데 같은 품목의 로트나 일련번호(`other`)가 나갔거나 도착했거나 쓰였습니다. 같은 물건인지 알 수 없습니다. | 빠진 로트 번호 |
| `LOT_MAY_BE_COUNTED_TWICE` | 같은 로트의 같은 수량이 두 단계, 두 종류의 기록(도크 스캔과 출하 명세), 또는 나간 용기의 내용물과 따로 적은 수량에 있습니다. 한 번 나간 것을 두 번 적었을 수 있습니다. | 출하 명세의 건수 |
| `LOT_LEFT_MORE_THAN_MADE` | 만든 수량보다 많이 나갔습니다. 돌아온 것은 다시 나갈 수 있고, 나간 것을 다른 공장이 쓴 것은 두 번 세지 않습니다. `eventID`는 수량이 처음 모자란 기록입니다. | 생산 수량, 중복된 출하 |
| `GONE_BEFORE_SCAN` | 이미 쓰였거나 폐기된 물건이 문서에서는 스캔한 용기 안에 남아 있습니다. | 용기에서 꺼낸 기록 |
| `USED_LOT_MAY_REMAIN` | 용기에 담은 로트를 쓴 기록이 있는데, 그 용기에서 꺼낸 것인지 남은 양이 얼마인지 모릅니다. 만든 수량이 쓴 것과 남은 것을 모두 채우면 `notices`에 나옵니다. | 용기에서 꺼낸 기록, 입고 수량 |
| `UNKNOWN_RECORD_TIME` | 저장 시각을 모르는 기록이 기준 시각 조회에 걸렸습니다. | 저장소의 수신 시각 |
| `PACKING_PARENT_CONFLICT` | 한 제품이 동시에 두 곳에 포장돼 있습니다. `--single-parent`를 주면 경고이고, 주지 않으면 `notices`에 나옵니다. | 해체 기록 누락 |
| `REVIEW_VOID_SHIPPING` | 출하 취소가 어느 출하를 취소하는지 확실하지 않습니다. 취소한 물건이 다른 단계, 용기, 출하 명세에 나간 것으로 남아 있을 때, 같은 출하를 한 번 더 취소한 것인지 그 뒤에 나간 물건의 일부를 취소한 것인지 모를 때도 나옵니다. | 취소 기록의 대상 목록 |
| `LOT_AMOUNT_UNCERTAIN` | 한 기록에 용기와 로트 수량을 함께 적었는데 용기에 담은 수량과 다릅니다. 둘을 더해 셉니다. | 용기 밖에 따로 있던 수량인지 |
| `CLASS_MEMBERSHIP_NOT_SERIALIZED` | 나가거나 도착한 용기에 로트가 들어 있는데 수량을 적지 않았습니다. | 포장 기록의 수량 |
| `SERIAL_WITHOUT_LOT` | 대상 로트와 같은 품목인데 로트를 적지 않은 일련번호가 나갔거나 도착했거나 쓰였습니다. 대상 로트의 제품일 수 있습니다. | 일련번호의 로트 |
| `CLASS_ROOT_NOT_EXPANDED` | 품목 번호(GTIN)만으로 찾았습니다. 문서에 따로 있는 그 품목의 로트와 일련번호(`examples`)는 결과에 넣지 않았습니다. | 로트 번호나 일련번호로 다시 찾기 |
| `PROCESS_WITHOUT_OUTPUT` | 대상 물건이 들어간 공정에 산출 기록이 없습니다. 무엇이 됐는지 문서로는 알 수 없습니다. 기준 시각에 아직 진행 중이던 공정이면 `notices`에 나옵니다. | 그 공정의 산출 기록 |
| `PROCESS_WITHOUT_INPUT` | 공정에 산출 기록만 있고 투입 기록이 없습니다. 대상 물건이 들어갔을 수 있습니다. 그럴 수 없었다면 `notices`에 나옵니다. | 그 공정의 투입 기록 |
| `ARRIVED_WITHOUT_LEAVING` | 대상 물건이 다른 장소에 도착했는데 나간 기록이 없습니다. `shipped`에 세지 않았으므로 실제로는 나간 것입니다. 전에 있던 장소를 모르거나 같은 장소이면 `notices`에 나옵니다. | 빠진 출하 기록 |
| `ENDED_NOT_DESTROYED` | 번호를 없앤 기록(`decommissioning`)만 있고 물건을 폐기한 기록이 없는데, 같은 품목의 새 번호가 그 뒤에 나타났습니다(`candidates`). 라벨을 바꿔 붙인 물건일 수 있습니다. 새 번호가 없으면 `notices`에 나옵니다. | 새 라벨을 붙인 기록 |
| `OUTPUT_AFTER_SCAN` | 제품이 만들어지기 전의 시각으로 스캔 기록이 있어 그 스캔을 세지 않았습니다. | 생산과 스캔의 시각 |
| `LATE_TRANSFORMATION_INPUT` | 제품이 나가거나 도착한 뒤의 시각으로 원료 투입 기록이 있습니다. 공정을 늦게 적은 것으로 보고, 이미 나간 것도 대상 제품으로 셉니다. 그 사이에 나가거나 도착한 스캔이 없으면 `notices`에 나옵니다. | 투입 시각, 제품이 돌아온 기록 |
| `UNMATCHED_DELETE`, `UNMATCHED_DELETE_ALL` | 넣은 기록이 없는 물건을 용기에서 꺼냈거나, 무엇이 들었는지 모르는 용기를 비웠습니다. 앞서 나간 용기에 그 물건이 들어 있었을 수 있습니다. 꺼낸 용기를 잘못 적었다면, 그 물건은 기록과 달리 다른 용기에 없습니다. | 빠진 포장 기록, 꺼낸 용기의 번호 |
| `UNSUPPORTED_SHIPMENT_OBSERVATION` | 출하나 도착 단계가 생산 기록이나 주문에서 뺀 기록에 적혀 있어 세지 않았습니다. | 실제로 나가거나 도착했는지 |
| `UNRESOLVED_EPC_SCHEME` | 읽지 못한 번호가 대상의 다른 표기일 수 있습니다. 결과에 영향을 주지 않으면 `notices`에 나옵니다. | 번호의 자릿수와 표기 |
| `MISSING_ORIGINALS` | 잘못 적었다는 선언만 있고 원래 기록이 문서에 없습니다. | 빠진 파일 |
| `PACKING_CYCLE` | 두 용기가 서로를 담고 있는 것으로 적혀 있습니다. | 포장 기록 |

로트를 수량으로 관리한다면 `counts.shipped`(일련번호가 있는 제품 수)만 보지 말고 `counts.shippedLots`와 `lots`의 수량을 함께 보세요.

경고는 아니지만 **회수할 때 꼭 읽어야 하는** `notices`도 있습니다.

| `reason` | 무슨 일인가 |
|---|---|
| `LEFT_BY_OTHER_STEP` | 출하가 아닌 방법으로 나갔습니다. 매장에서 팔았거나(`retail_selling`), 소비자에게 내어 줬거나(`dispensing`), 매장 출입구를 지났거나(`entering_exiting`), 수거해 갔습니다(`collecting`). `shipped`에는 세지 않으므로 **이미 나간 것으로 따로 챙기세요.** |
| `NOT_SEEN_LEAVING` | 만들었지만 나간 기록이 없습니다. `notLeft`와 같은 대상입니다. 로트의 일부만 나갔으면 그 로트도 들어가며, 남은 수량은 `lots`의 `notLeft`에 있습니다. |
| `CAME_BACK` | 나갔던 물건이 돌아왔고 다시 나간 기록이 없습니다. `shipped`에는 그대로 셉니다. **지금은 돌아온 곳에 있으므로 고객에게 찾기 전에 창고부터 보세요.** 일련번호가 있는 물건만 나옵니다. 수량으로 적은 로트가 돌아왔는지는 `lots`의 `received`를 보세요. |
| `EARLIER_THAN_REWORK` | 대상 원료가 수리나 재작업에서 들어간 제품입니다. 그 전에 나갔거나 쓰인 것(`eventID`)은 그때 대상 원료가 없었으므로 세지 않았습니다. 재작업 시각이 틀렸다면 이 기록도 대상입니다. |
| `NOT_SEEN_USED` | 찾은 원료 로트가 문서에 나오지만, 쓴 기록도 나간 기록도 없습니다. 아직 재고이거나 투입 기록이 빠졌습니다. |
| `ROOT_ITSELF_MOVED` | 찾은 대상 자신이 출하되거나 도착했고, `countedIn`에 적힌 숫자에 들어 있습니다. 예를 들어 원료 로트를 찾았을 때 그 원료를 납품받은 기록이 있으면, 완제품이 하나도 안 나갔어도 `shippedLots`는 1입니다. `lots`에서는 `isRoot: true`로 표시합니다. |

`notices`의 `LOT_COUNTED_AT_EACH_SCAN`은 `lots`의 수량이 스캔할 때마다 더해졌다는 뜻입니다. 물류센터에서 받아 다시 포장해 보낸 100개는 나간 수량이 200개로 나옵니다. `arrivals`가 `true`이면 도착한 수량이 그렇습니다.

나머지는 계산을 어떻게 했는지 알려 주는 것이라 그냥 지나가도 됩니다.

| `reason` | 무슨 일인가 |
|---|---|
| `DELETE_ALL`, `EMPTY_CONTAINER_SCANNED` | 용기를 전부 비웠거나, 비어 있는 용기를 스캔했습니다. |
| `OBSERVATION_ONLY` | 용기 안의 물건을 보기만 한 기록(`OBSERVE`)이라 포장으로 세지 않았습니다. |
| `MOVEMENT_ON_OTHER_EVENT` | 출하나 도착이 보통의 스캔(`ObjectEvent`, `OBSERVE`)이 아닌 기록에 적혀 있습니다. 출하나 도착으로 셌습니다. |
| `LOT_NAMED_WITH_ITS_CONTAINER` | 용기와 그 안의 로트 수량을 한 기록에 함께 적었습니다. 한 번만 셌습니다. |
| `LOT_AMOUNT_NOT_STATED` | 출하나 도착 기록에 로트는 있는데 수량이 없습니다. |

경고 없이 지나가는 경우도 있습니다. 로트를 수량으로만 적었다면 상차 8개와 출하 8개를 같은 물건으로 봅니다. 상차를 5개와 3개로 나눠 적었어도 합이 같으면 그렇습니다. 상차한 8개가 기록 없이 나가고 다른 8개가 나중에 출하됐어도 문서에는 똑같이 적히므로 구별할 수 없습니다.

### 회수 범위(`blastRadius`, `weightedBlastRadius`, `judgmentProfile`)에서 자주 보는 이유

| `reason` | 무슨 일인가 | 확인할 것 |
|---|---|---|
| `ROOT_NOT_OBSERVED` | 찾는 번호가 문서에 없습니다. 비슷한 번호를 세 개까지 보여 줍니다. | 번호의 철자, 빠진 파일 |
| `NO_KNOWN_CONTENTS` | 대상이거나 영향받은 용기에 무엇이 들었는지 기록이 없습니다. 영향받은 품목이 들었을 상자를 수량으로만 적은 것도 해당하며, 그 품목은 `candidates`에 나옵니다. 영향받은 상자의 속 품목이 낱개로 쓰이거나 나갔으면 그 낱개를 `other`에 적습니다. | 포장 기록, 상자를 뜯은 기록 |
| `PROCESS_WITHOUT_OUTPUT` | 영향받은 물건이 들어간 공정에 산출 기록이 없습니다. 거기서 만든 것이 목록에 빠져 있습니다. | 그 공정의 산출 기록 |
| `PROCESS_WITHOUT_INPUT` | 공정에 투입 기록이 없어 무엇으로 만들었는지 모릅니다. 영향받은 물건이 들어갔을 수 있습니다. | 그 공정의 투입 기록 |
| `UNKNOWN_INPUT_CONTENTS` | 용기째 공정에 넣었는데 내용물을 모릅니다. 영향받은 물건이 함께 들어갔을 수 있습니다. | 포장 기록, 투입 로트 |
| `CONTENTS_USED_TWICE` | 채운 기록 없이 용기를 다시 써서, 일련번호 하나가 두 번 투입된 것으로 나옵니다. | 두 번째 투입 전의 포장 기록 |
| `ORDER_AT_SAME_TIME_UNKNOWN` | 용기를 비우거나 쓴 시각과 채운 시각이 똑같아 어느 것이 먼저인지 알 수 없습니다. | 실제 순서, 기록한 시계의 단위 |
| `PACKING_NOT_RECORDED` | 용기에서 꺼냈거나 본 기록은 있는데 넣은 기록이 없습니다. | 빠진 포장 기록 |
| `LOT_MAY_INCLUDE_SERIAL` | 영향받은 일련번호의 로트를 수량으로만 쓰거나 포장했습니다. 일련번호의 로트를 모르면 같은 품목이면서 생산 기록이 없는 로트도 나옵니다. | 그 수량에 든 일련번호, 일련번호의 로트 |
| `CLASS_WITHOUT_LOT` | 같은 품목이 어디서는 로트 번호가 있고 어디서는 없습니다. 다른 원료로 만든 기록이 있는 로트와 일련번호는 빼고 봅니다. | 빠진 로트 번호 |
| `UNREADABLE_IDENTIFIER` | 대상과 이어진 번호가 GS1 번호처럼 보이지만 읽을 수 없습니다. | 자릿수, 검증 숫자 |
| `TRUNCATED` | `--budget`에서 잘렸습니다. 몇 개가 빠졌는지와 필요한 값이 함께 나옵니다. | 안내에 나온 값으로 다시 실행 |

회수 범위의 `notices`에는 `detail`에 설명이 함께 나옵니다. `--exclude`로 뺀 번호가 하나도 없으면 `EXCLUDE_MATCHED_NOTHING`, 대상이 문서에 있지만 다른 것과 이어지지 않으면 `NOTHING_LINKED`입니다. `LATE_TRANSFORMATION_INPUT`은 늦게 적은 것으로 본 공정이고, 그 제품으로 전에 만든 것까지 목록에 넣었습니다. `EARLIER_THAN_REWORK`은 반대로 재작업 전에 쓰인 것이라 목록에서 뺐습니다.

### 그 밖의 명령

`statusBasis`는 `trace`의 이유에 두 가지를 더합니다.

- `ONLY_RETRACTED_EVIDENCE`: 그 물건을 적은 기록이 모두 "잘못 적었다"고 취소됐습니다. 물건이 정말 없는지 확인하세요. 이미 확인했다면 `--no-retracted`로 뺍니다.
- `STATE_WITHOUT_DIRECT_SCAN`(`notices`): 출하나 도착을 물건이 아니라 담은 용기의 기록에서 알아냈습니다.

`fold`는 짝이 없는 정정(`UNRESOLVED_CORRECTIONS`, `MISSING_ORIGINALS`)과 저장 시각을 몰라 뺀 기록(`UNKNOWN_RECORD_TIME`)을 이유로 적습니다.

`lotCooccurrence`, `sensorTraceAnomaly`, `identifierRetirementChain`에는 `alerts`가 없습니다. 이 명령들은 답이 아니라 사람이 판단할 후보를 내며, 후보는 `pairs`, `anomalies`, `steps`에 있습니다.

<a id="exit-codes"></a>
## 종료 코드

| 코드 | 뜻 | 예 |
|---:|---|---|
| 0 | 명령이 끝났습니다. **검토할 것이 남아 있을 수 있습니다.** | `trace`가 `reviewRequired: true`를 내도 0입니다. |
| 1 | 입력이나 명령줄이 잘못됐거나 이 도구가 읽지 못하는 형식입니다. | 없는 파일, 잘못된 JSON, 모르는 옵션 |
| 2 | 검사 결과가 "아니오"입니다. | 해시 불일치, 서명 불일치, CBV 오류, 보류된 연결 |
| 3 | 확인한 것이 없거나 판단하기에 너무 적습니다. | 읽은 파일이 없는 점검, 믿을 근거가 없는 로그 |

종료 코드 3과 아래의 `--fail-on-review`는 v0.15.0에서 생겼습니다. 그 전 버전은 0, 1, 2만 썼습니다.

자동화에서는 종료 코드만 보고 넘기지 말고 `--fail-on-review`를 붙이세요. 검토할 것이 있으면 `trace`, `statusBasis`, `blastRadius`, `weightedBlastRadius`, `judgmentProfile`이 2로 끝납니다. 이유 한 줄은 이 옵션이 없어도 표준 오류에 나옵니다.

```sh
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R8 --fail-on-review  # 종료 코드 2
```

```text
epcis: review required — 1 reason(s): ROOT_NOT_OBSERVED
```

<a id="errors"></a>
## 오류 메시지

| 코드 | 뜻 | 할 일 |
|---|---|---|
| `InvalidInput` | 표준이나 이 도구의 규칙에 맞지 않습니다. 어느 필드인지 함께 나옵니다. | 그 필드를 고칩니다. |
| `Unsupported` | 표준은 허용하지만 이 도구가 처리하지 않습니다. 문서가 틀렸다는 뜻이 아닙니다. | [다른 도구](../README.md#scope)를 확인합니다. |
| `TooLarge` | 크기나 건수 한도를 넘었습니다. | 안내에 나온 대로 기간이나 로트로 나눕니다. |

<a id="limits"></a>
## 크기 한도

| 대상 | 한도 |
|---|---|
| 입력 파일 | `.json` 또는 `.jsonld`, 파일마다 4 MiB, 한 번에 16개 |
| 수집 문서(`EPCISDocument`) | 사건 1,000건 |
| 조회 결과 문서(`EPCISQueryDocument`) | 사건 10,000건 |
| PostgreSQL 조회 | 사건 10,000건 |
| 검증 기록, 판정, 투명성 로그, 서명하거나 가린 파일 | 64 MiB |

<a id="save"></a>
## 결과를 파일로 저장하기

**Windows PowerShell 5.1**(Windows에 기본으로 들어 있는 파란 창)에서는 `>`를 쓰지 마세요. `>`는 UTF-16으로 저장하므로 그 파일을 읽는 다음 명령이 `JSON — invalid UTF-8`, 종료 코드 1로 멈춥니다. 창을 열고 첫 줄을 한 번 실행한 뒤 `Out-File`로 저장하세요.

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
node scripts/epcis.cjs cbv validate --file kits/full/examples/epcis/r7.json --profile compatible --receipt | Out-File -Encoding utf8 receipt.json
node scripts/epcis.cjs contracts verifyReceipt --receipt receipt.json --file kits/full/examples/epcis/r7.json
```

첫 줄을 빼면 결과에 든 한글이 깨진 채 저장됩니다. 서명한 문서라면 글자가 바뀌어 서명도 맞지 않게 됩니다.

명령 프롬프트(cmd), macOS·Linux 셸, PowerShell 7.4 이상에서는 `>`로 저장합니다.

```sh
node scripts/epcis.cjs cbv validate --file kits/full/examples/epcis/r7.json --profile compatible --receipt > receipt.json
```

버전은 `$PSVersionTable.PSVersion`으로 확인합니다.
