# EPCIS 2.0 수집과 출하 이력 재현

EPCIS & CBV의 설치 ID와 대표 명령은 `epcis`입니다. 이전 버전 사용자는 [전환 안내](rename.md)를 확인하세요. 일반 수집은 외부 식별자를 그대로 보존합니다. MES의 자재와 연결할 변환 사건만 골라 내부 UUID를 매핑할 수 있습니다.

- [CBV 사전, 어휘 검사, 명시적 표기 변환과 당사자 대조](cbv.md)
- [결과와 종료 코드 읽는 법](results.md) · [서명, 투명성 로그, 식별자 가리기](signing.md)
- [오프라인 실습](#demo)
- [Full 설치와 업그레이드](#upgrade)
- [PostgreSQL 수집과 조회](#postgres)
- [로컬 HTTP 실습](#http)
- [사건별 규칙](#profile)
- [식별자 변환, 시점 재구성, 봉투, 선택 기능](#v060)
- [검증한 범위와 운영 전 확인 사항](#scope)

<a id="demo"></a>

## 1. R7로 만든 두 제품의 행선지

저장소 루트에서 Node.js 22.16 이상으로 실행합니다. 설치한 플러그인이라면 `scripts/epcis.cjs` 앞에 플러그인 루트의 절대 경로를 붙입니다. 프로젝트에 복사한 Full 키트에서는 `node epcis/cli.cjs demo`처럼 실행합니다.

```sh
node scripts/epcis.cjs demo
node scripts/epcis.cjs demo --out r7.html
```

첫 명령은 JSON을 출력합니다. 둘째 명령은 새 파일에만 쓰며, 내장 합성 예제로 만든 독립 HTML을 저장합니다. 브라우저로 열어 **기준 이력**, **해체 기록 지연**, **출하 도크 정정**을 비교합니다. 외부 서버와 통신하지 않습니다.

| 한국 시각 | 기록 | 추적 결과 |
|---|---|---|
| 13:00 | 원료 R7 2 kg 투입, A·B 산출 | 두 시리얼 모두 영향 후보입니다. 개별 투입량은 알 수 없습니다. |
| 13:05 ~ 13:10 | 팔레트 P 등록, A·B 포장 | P의 확인된 구성은 A와 B입니다. |
| 13:20 ~ 13:25 | B만 꺼낸 뒤 검사 | P에 A만 남고 B에 `non_conformant`가 설정됩니다. |
| 14:30 | P 스캔 후 출하 | 직접 읽은 식별자는 P입니다. A의 출하는 포장 관계에서 추론합니다. |
| 17:00 ~ 17:10 | P 수령 후 A 해체 | 최종 잔량 0개와 출하 당시 1개를 구분합니다. |

**직접 실행할 명령**은 다음과 같습니다. 파일을 여러 개 줄 때는 `--file`을 반복합니다.

```sh
node scripts/epcis.cjs validate --file kits/full/examples/epcis/r7.json
node scripts/epcis.cjs query --file kits/full/examples/epcis/r7.json --where kits/full/examples/epcis/r7-query.json
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7.json --file kits/full/examples/epcis/r7-correction.json --root https://id.gs1.org/01/09520123456795/10/R7
node scripts/epcis.cjs hash --file kits/full/examples/epcis/r7.json --index 5
node scripts/epcis.cjs validate --file kits/full/examples/epcis/links.json --target 1.2  # 종료 코드 2
```

마지막 명령은 `AssociationEvent` 두 건에서 1.2 전송 시 의미가 손실될 수 있음을 알리고 종료 코드 2를 반환합니다. 변환 파일은 생성하지 않습니다. 수집 문서별로 `sensorElementList`, `persistentDisposition`, `certificationInfo`도 검사합니다. 경고가 없어도 1.2와의 완전한 호환성을 뜻하지 않습니다.

<a id="read-trace"></a>
### 결과를 읽는 법

숫자보다 `reviewRequired`, `alerts`, `observed`를 먼저 확인합니다. **경고와 함께 나온 0은 "없음"이 아닙니다.** 이유별 설명과 종료 코드는 [결과 읽는 법](results.md)에 있습니다.

| 필드 | 뜻 |
|---|---|
| `counts` | 만든 것, 나간 것, 도착한 것의 수입니다. 일련번호가 있는 제품은 `produced`, `shipped`, `received`에, 수량으로만 적은 로트는 `producedLots`, `shippedLots`, `receivedLots`에 셉니다. 찾은 대상 자신이 나갔거나 도착했으면 그것도 셉니다. |
| `lots` | 로트마다 만든 수량, 나간 수량, 도착한 수량입니다. 용기에 든 것은 그 용기를 여러 번 스캔해도 한 번 세고, 한 기록에 용기와 그 안의 수량을 함께 적어도 한 번 셉니다. 꺼내서 다시 포장해 보내면 나갈 때마다 셉니다. 수량을 알 수 없으면 `unknownQuantity`가 `true`이고, 찾은 대상 자신이면 `isRoot`가 `true`입니다. `notLeft`는 만든 것 중 나가지도 쓰이지도 폐기되지도 않은 수량입니다. 문서로 알 수 없으면 `null`이며, 사 온 원료의 재고는 계산하지 않으므로 늘 `null`입니다. |
| `notLeft` | 만들었지만 나간 기록이 없는 대상입니다. 이미 다음 공정에 쓴 것은 `used`에, 폐기했거나 번호를 없앤 것은 `ended`에 따로 셉니다. 매장 판매처럼 출하가 아닌 방법으로 나간 것은 `notices`의 `LEFT_BY_OTHER_STEP`에 있습니다. |
| `steps` | 대상 제품이 거친 업무 단계별 개수입니다. |
| `shipments[].direct` | 대상 중 직접 스캔한 것입니다. |
| `shipments[].inferred` | 포장 기록으로 추론한 것입니다. 담겨 있던 용기와 근거 사건 ID가 함께 나옵니다. 팔레트 P와 그 안의 제품 A를 두 개로 세지 않습니다. |
| `contributingInputs` | `--root`에 제품을 줬을 때 거슬러 올라간 원료입니다. |
| `transformations[].balance` | 투입과 산출이 같은 단위의 수량으로만 적혀 있을 때 두 합계를 비교합니다. |

- **나간 것으로 세는 업무 단계**는 `shipping`, `departing`, `consigning`이고 **도착한 것**은 `receiving`, `arriving`, `accepting`입니다. 한 제품에 `departing`과 `shipping`이 모두 있어도 한 번만 셉니다. 상차(`loading`)나 출하 대기(`staging_outbound`)까지만 있으면 나간 것으로 세지 않고 `PREPARED_NOT_SHIPPED`로 알립니다.
- 용기를 통째로 투입하면 안에 있던 것이 모두 투입된 것으로 봅니다(`transformations[].contents`).
- `trace` 명령에 `--at 2026-12-16T13:10:00+09:00`을 추가하면 그 시각까지의 포장 상태를 봅니다. 이 시각은 발생 기준입니다. 뒤늦게 받은 정정도 적용하므로 과거에 담당자가 알고 있던 정보와는 차이가 있을 수 있습니다.
- 파일 검사와 추적에는 관련 이력을 함께 제공합니다. 원료만 골라낸 조회 결과에는 포장·해체 기록이 빠져 있습니다. `validate`는 별도 정정 문서에 원본이 없을 때 `absentOriginals`에 알립니다. 대체 사건이 빠지면 `trace`와 `query --effective`는 중단합니다.
- 나간 기록이 0건이어도 안전하다고 단정하지 마세요. 생산·출하 원장과 대조합니다.

<a id="trace-evidence"></a>
### v0.9.0 출하 시점의 판단 근거

[저장 시각 미상과 이중 포장을 담은 R7 예제](../kits/full/examples/epcis/r7-review.json)는 기록 시점에 따라 어떤 근거를 확인할 수 있는지 보여 줍니다.

```sh
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7-review.json --root https://id.gs1.org/01/09520123456795/10/R7 --as-of-record-time 2026-12-16T06:00:00Z --single-parent --disclosure --lead-time
```

1001과 1002 두 제품이 출하 후보입니다. 1001은 직접 스캔한 두 팔레트에 모두 연결됩니다. 1002는 오후 1시 20분 해체 기록의 저장 시각을 알 수 없어 이 조회에서는 팔레트 안에 남습니다. 같은 명령에서 `--as-of-record-time`과 그 값을 빼면 파일의 해체 기록도 반영되어 1001만 남습니다.

| 결과 | 판독 방법 |
|---|---|
| `evidencePolicy` | `--disclosure`에서 검토 규칙 버전과 `singleParent` 적용 여부를 표시합니다. 저장 시각 기준을 주면 `recordWindow.at`, 관련 미상 건수 `unknown`과 기준 시각 뒤에 저장된 건수 `later`를 구분합니다. |
| `UNKNOWN_RECORD_TIME` | `reviewRequired=true`입니다. `impact`로 포장, 부적합 등 지속 상태, 계보, 출하·입고 등 영향을 받을 조회 항목을 구분합니다. 한 사건이 여러 항목에 관여할 수 있습니다. |
| `shipments[].packingEvidence`, `receipts[].packingEvidence` | `edges`는 그 시점에 유효한 부모·자식·포장 사건의 연결입니다. `routes[].scannedPaths`는 실제로 스캔된 지점에서 그 제품으로 가는 경로 수입니다. 제품 자체를 스캔한 경우 길이 0인 경로도 한 개입니다. |
| `PACKING_PARENT_CONFLICT` | 사업장에서 한 물체의 동시 직속 포장을 하나만 허용한다면 `--single-parent`를 켭니다. 제품 또는 상위 포장의 동시 직속 부모가 둘 이상이면 검토합니다. 정상 중첩과 해체 후 재포장은 허용합니다. |
| `PACKING_CYCLE` | 상위 포장이 순환하면 추적을 멈추고 경고합니다. 순환의 영향을 받거나 정수 정밀도를 초과한 경로 수는 `null`입니다. |

`--disclosure`에서는 각 스캔의 근거를 표시합니다. 플래그를 생략해도 경쟁하는 포장이나 순환이 있으면 근거를 남깁니다. `scanned`의 원래 순서는 유지하고, `inferred[].container`에는 정렬한 스캔 중 해당 제품에 도달하는 첫 경로의 대표 포장만 표시합니다. 전체 근거는 `edges`로 확인합니다. 스캔되지 않은 다른 부모의 출하를 단정할 수 없습니다. 취소한 출하는 `voided[].prior`에서 당시의 근거를 확인합니다.

조회 범위에는 요청한 대상, 생산 계보와 관련 변환 그룹, 해당 시점에 관련 물건을 담은 포장이 들어갑니다. 누락 시각을 임의로 채우거나 숨겨진 사건을 출하 수량에 더하지 않습니다. `later` 자체는 경고 사유가 아닙니다. `trace --lead-time`에서는 관련 기록이 가려지면 계산을 보류하며, 미확인 사건의 식별자는 가립니다. `fold` 및 단독 `contracts lineageLeadTime`은 전체 입력의 누락을 조사하는 진단 명령이므로 외부에 전달하기 전에 식별자를 확인하세요.

자바스크립트에서 `foldState` 결과를 직렬화한 뒤 복원하면 제외된 사건의 비공개 색인이 없습니다. 이때 `scope_unavailable`은 검토 범위를 좁힐 근거가 없다는 뜻입니다. 원본 문서로 다시 계산할 수 있습니다. 입력에 전혀 없는 사건, 거래처 간 수집 지연, 현물의 실제 위치는 이 검사로 확정할 수 없습니다.

<a id="upgrade"></a>

## 2. PostgreSQL 17 Full 설치와 업그레이드

[기본 설치 안내](upgrade-0.2.md)의 준비 사항을 먼저 확인합니다. 중복 설치를 피하려면 현재 스키마에 맞는 **명령 하나만** 선택합니다. 설치 관리자 권한으로 별도 실습 클러스터에서 검증합니다. 아래에서 `PGTRACE_LAB_DB`는 비밀번호를 포함하지 않는 루프백 접속 문자열입니다. 예제는 POSIX 셸 문법입니다.

| 시작 상태 | 실행 명령 |
|---|---|
| 기존 Full v0.3.x | [EPCIS로 플러그인 전환](rename.md) 후 실행합니다. 별도 SQL 실행이나 권한 변경이 필요 없습니다. |
| 빈 Full DB | `psql -X -v ON_ERROR_STOP=1 -d "$PGTRACE_LAB_DB" -f kits/full/install.sql` |
| 기본 Full v0.1.0 | `psql -X -v ON_ERROR_STOP=1 -d "$PGTRACE_LAB_DB" -f kits/full/migrations/from_0_1_0.sql` |
| 기본 Full v0.2.0 | `psql -X -v ON_ERROR_STOP=1 -d "$PGTRACE_LAB_DB" -f kits/full/migrations/from_0_2_0.sql` |
| Lite | DB 변경이 없습니다. 파일 검사·조회·추적과 실습은 플러그인에서 실행합니다. |

이전 스크립트는 v0.1.0 또는 v0.2.0에서 v0.3과 v0.4가 공유하는 스키마로 직접 이전합니다. 대상 서버가 수정된 스키마라면 역할·소유자·제약·정책을 먼저 비교합니다. 백업을 복구한 사본에서 기존 행, 매핑과 감사 이력을 확인하고 쓰기를 중단한 뒤 실행합니다. 실패 시 트랜잭션은 롤백됩니다. 커밋 후 원상 복구는 검증한 백업과 이전 애플리케이션으로 합니다. 스캐폴딩으로 기존 DB를 이전할 수는 없습니다.

- 기존 `event_id`와 `node_id`, 원 사건 JSON, 정정과 매핑을 보존합니다. 과거 수신 시각을 알 수 없는 행의 `recorded_at`은 이전 작업에서 처음 노출된 시각이고 `migrated=true`입니다. 사전에 저장한 발생 시각은 바뀌지 않습니다.
- [합성 시드](../kits/full/sql/07_demo_seed.sql)는 새로 만든 빈 실습 DB에만 따로 적용합니다. 기존 DB와 운영 데이터에 혼합하지 않습니다. 아래 예시의 공장은 10입니다.
- Full과 Lite의 기존 설치 명령과 `check`, `scaffold`, `capacity`의 명령은 그대로입니다. v0.15.0부터 `check`는 다 확인하지 못하면 종료 코드 3으로 끝나고, `capacity`의 기본 행 크기가 바뀌었습니다. 기존 매핑용 `trace.capture_transformations`도 두 컨텍스트 URL을 받습니다.

<a id="postgres"></a>

## 3. 수집, 조회와 MES 연결

`psql` 17을 PATH에 넣거나 `--pg-bin`으로 실행 파일이 있는 폴더를 지정합니다. 실습 전용 `mes_app_rw` 계정의 인증은 관리자가 설정합니다. CLI는 `PGPASSWORD`로 비밀번호를 받습니다. 셸 기록, URL이나 명령 인자에 넣지 마세요. 아래 명령은 이미 Full 스키마와 공장 10이 있는 로컬 실습 DB를 가정합니다. PowerShell에서는 첫 줄을 `$DB = "postgresql://…"`로 바꾸고 비밀번호는 `$env:PGPASSWORD`에 넣습니다.

```text
DB=postgresql://mes_app_rw@127.0.0.1:5432/epcis_lab
node scripts/epcis.cjs capture --db "$DB" --plant 10 --file kits/full/examples/epcis/r7.json
node scripts/epcis.cjs query --db "$DB" --plant 10 --where kits/full/examples/epcis/r7-query.json
node scripts/epcis.cjs capture --db "$DB" --plant 10 --file kits/full/examples/epcis/r7-correction.json
node scripts/epcis.cjs trace --db "$DB" --plant 10 --root https://id.gs1.org/01/09520123456795/10/R7
```

기준 문서 수집 결과는 `inserted=8`입니다. 같은 문서를 재전송하면 `replayed=8`이고 신규 행은 없습니다. 정정 문서는 새 사건 1건과 오류 선언 1건을 남깁니다. 원본을 포함한 일반 조회는 10건이고 `--effective` 조회는 8건입니다. `trace`는 유효 이력으로 계산합니다.

### 조회 전용 계정으로 확인하기

v0.3.1부터 CLI가 접속 계정의 역할 전환 권한을 확인합니다. 조회에는 `qa_recall_ro`를 우선 사용하고, 이 역할로 전환할 수 없는 기본 수집 계정은 `mes_app_rw`로 조회합니다. 두 경우 모두 읽기 전용 트랜잭션에서 공장 범위를 적용합니다. `capture`와 `serve`에는 `mes_app_rw`로 전환할 수 있는 계정이 필요합니다.

별도 셸에서 조회 전용 실습 계정의 비밀번호를 `PGPASSWORD`로 주입하고 다음 명령을 실행하세요. 수집 계정의 비밀번호는 재사용하지 마세요.

```text
READ_DB=postgresql://qa_recall_ro@127.0.0.1:5432/epcis_lab
node scripts/epcis.cjs query --db "$READ_DB" --plant 10 --where kits/full/examples/epcis/r7-query.json
node scripts/epcis.cjs trace --db "$READ_DB" --plant 10 --root https://id.gs1.org/01/09520123456795/10/R7
```

첫 명령은 원료를 사용한 변환 한 건을 찾습니다. 두 번째 명령은 관련 포장·해체·출하 이력까지 읽습니다. v0.3.0 CLI에서 조회 전용 로그인으로 `42501`이 발생했다면 플러그인을 업데이트하세요. 조회 담당자에게 쓰기 역할을 추가할 필요가 없습니다.

### SQL 인터페이스

드라이버로 `SELECT * FROM trace.capture_epcis(%s, %s::jsonb, %s)`를 실행할 때 공장 ID, 문서, 오류 정책을 매개변수로 전달합니다. 같은 트랜잭션에 신뢰된 서버가 `SET LOCAL app.plant_id`를 설정해야 합니다. 사용자가 직접 바꿀 수 있는 세션 설정은 인증 수단으로 쓸 수 없습니다. 기본 수집 함수는 `mes_app_rw`에만 허용됩니다. 조회는 `qa_recall_ro`도 가능합니다.

```sql
BEGIN;
SET LOCAL ROLE qa_recall_ro;
SET LOCAL app.plant_id = '10';

SELECT trace.query_epcis(10, '{
  "MATCH_anyEPCClass": ["https://id.gs1.org/01/09520123456795/10/R7"],
  "GE_eventTime": "2026-12-16T04:00:00Z",
  "LT_eventTime": "2026-12-16T09:00:00Z"
}'::jsonb);

SELECT event_id, event_at, recorded_at, is_declaration, effective
FROM trace.epcis_history
WHERE event->>'bizStep' = 'shipping'
ORDER BY recorded_at, event_id;

SELECT trace.export_epcis(10, true);
COMMIT;
```

| 인터페이스 | 쓰임 |
|---|---|
| `trace.capture_epcis(plant, doc, policy)` | 기본 `rollback`은 오류 시 문서 전체를 취소합니다. `proceed`는 독립 사건별로 처리하고 오류의 0부터 시작하는 위치를 돌려줍니다. 정정이 있는 문서는 `rollback`만 허용합니다. |
| `trace.query_epcis(plant, filter, effective)` | 기본 `false`로 원본과 오류 선언을 각각 반환합니다. 결과는 `EPCISQueryDocument`의 `epcisBody.queryResults.resultsBody.eventList`에 있습니다. |
| `trace.export_epcis(plant, effective)` | 새 `EPCISDocument`에 `epcisBody.eventList`를 담습니다. 기본은 전체 이력입니다. 다른 저장소로 옮길 때는 1,000건 이하로 분할하고 선언·대체 관계를 유지합니다. |
| `trace.epcis_history` · `trace.epcis_effective` | 공장별 전체 이력과 현재 유효한 주장입니다. 수신 시각은 DB가 부여합니다. |
| `trace.epcis_corrections` | 잘못된 사건 ID와 대체 사건 ID 사이의 연결입니다. |
| `trace.capture_transformations` | [명시한 자재 UUID](upgrade-0.2.md)로 입력·출력이 완전한 변환만 MES 계보에 연결합니다. 같은 사건을 먼저 일반 수집해도 기존 행을 사용합니다. 매핑된 변환만 `trace.export_transformations`에 나타납니다. |

동일 공장과 ID의 비교에서는 `recordTime`을 제외합니다. 최초 본문을 덮어쓰지 않습니다. 오류 선언은 시각과 선언 자체를 제외한 나머지 필드가 원 사건과 동일해야 합니다. 원 사건은 이미 존재하거나 함께 들어와야 합니다. `correctiveEventIDs`가 있다면 대체 사건도 같은 조건을 만족해야 합니다. 자기 참조, 순환과 기존 선언 변경을 거부합니다. 정정 선언은 원 사건과 같은 ID를 사용합니다. 실제로 나중에 발생한 출하 취소와 구분합니다.

일반 수집은 물리 재고, 품질 보류, 설비 보정 기록이나 내부 출하 테이블을 변경하지 않습니다. 보관 단위는 JSONB 사건이며 입력 문서의 바이트, 전체 머리말이나 서명을 보관하지 않습니다. 서명·감사 증거가 필요하면 수집 전 원문을 별도로 보존하세요.

<a id="http"></a>

## 4. 로컬 HTTP 실습

이미 준비한 실습 DB에만 연결합니다. 로컬 인터페이스는 **공장 하나**를 다루며 주소는 `127.0.0.1`로 고정합니다. 포트를 생략하면 운영체제가 선택한 주소를 시작 시 출력합니다. 예제는 POSIX 셸과 Node.js를 사용합니다. `PGPASSWORD`는 실습용 자격 증명 관리 수단에서 주입합니다.

```text
export PGTRACE_EPCIS_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
export PGTRACE_EPCIS_READ_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
node scripts/epcis.cjs serve --db "$DB" --plant 10 --port 8091
```

같은 실습용 토큰을 환경에서 전달받은 클라이언트에서 다음 예제를 실행합니다. `PGTRACE_EPCIS_READ_TOKEN`은 선택 사항이며 `GET /events`, `GET /events/{eventID}`와 해당 `OPTIONS`만 허용합니다. 두 토큰이 읽는 사건의 공장과 필드 범위는 같습니다. 별도 거래처용 접근 통제를 제공하지 않습니다.

```js
// Save as demo-client.mjs in the checkout. Use an empty EPCIS event store.
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
const base = 'http://127.0.0.1:8091';
async function call(path, method = 'GET', body) {
  const url = new URL(path, base);
  if (url.origin !== base) throw Error('Unexpected origin');
  const res = await fetch(url, {
    method, body, redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { Authorization: 'Bearer ' + process.env.PGTRACE_EPCIS_TOKEN,
      'Content-Type': 'application/json', Accept: 'application/json' }
  });
  if (!res.ok) throw Error('HTTP ' + res.status);
  return res;
}
const input = await readFile('kits/full/examples/epcis/r7.json');
const receipt = await call('/capture', 'POST', input);
if (receipt.status !== 202 || !receipt.headers.get('location')) throw Error('Missing receipt');
let job;
for (let i = 0; i < 100; i++) {
  job = await (await call(receipt.headers.get('location'))).json();
  if (!job.running) break;
  await delay(100);
}
if (job.running || !job.success) throw Error('Check final capture status');
let next = '/events?perPage=3';
let count = 0;
while (next) {
  const page = await call(next);
  count += (await page.json()).epcisBody.queryResults.resultsBody.eventList.length;
  next = /<([^>]+)>; rel="next"/.exec(page.headers.get('link'))?.[1];
}
console.log(job.counts, count);
```

| 경로 | 동작 |
|---|---|
| `OPTIONS /capture`, `OPTIONS /events` | 지원 버전, 수집 크기와 정책을 확인합니다. |
| `POST /events` | 최상위 `@context`와 ID가 있는 단일 사건을 받아 성공 시 201과 `Location`을 반환합니다. |
| `POST /capture` → `GET /capture/{captureID}` | 문서 접수는 202입니다. `running=false`가 될 때까지 확인하고 `success`, `counts`, `errors`를 읽습니다. 헤더 `GS1-Capture-Error-Behaviour`로 `rollback` 또는 `proceed`를 지정합니다. |
| `GET /events`, `GET /events/{eventID}` | 전체 이력에서 조회합니다. URI를 경로에 넣을 때는 `encodeURIComponent`로 한 번 인코딩합니다. |
| `POST /queries` | `{"name":"R7-transform","query":{...}}` 형태입니다. `query`에 [실습 조건](../kits/full/examples/epcis/r7-query.json)을 넣습니다. |
| `GET /queries`, `GET /queries/{name}`, `GET /queries/{name}/events`, `DELETE /queries/{name}` | 등록 목록·조건 확인, 실행과 삭제입니다. 삭제해도 사건은 보존됩니다. |

- `application/json`만 받습니다. 초과 본문은 413, 너무 긴 조회 URL은 414, 지원하지 않는 요청 형식은 415입니다. 조회 중 한 페이지의 기본 크기는 30건, 최대는 1,000건입니다. 다음 주소는 응답 `Link`의 `rel="next"`를 그대로 따릅니다.
- 페이지는 첫 조회 시점의 결과를 60초간 고정합니다. 만료 시 처음부터 같은 구간을 다시 조회하고 ID와 선언 여부로 중복을 제거합니다. 모든 페이지를 끝낸 다음에만 수신 시각 체크포인트를 갱신합니다. 지연 커밋을 고려해 구간을 겹쳐 읽고 원장과 대조합니다.
- 서버를 종료하면 진행 상태, 등록한 조회와 페이지가 사라집니다. 완료된 접수 정보의 보관 시간은 15분입니다. 저장한 사건은 PostgreSQL에 남습니다. 프로세스 중단 후에는 원장과 대조합니다. 실습 서버를 외부로 노출하지 마세요.

<a id="profile"></a>

## 5. 수집 규칙과 조회 범위

[GS1 EPCIS 2.0.1 배포 파일](https://ref.gs1.org/standards/epcis/2.0.1/artefacts)을 기준으로 한 제조 실습용 하위 집합입니다. 문서의 `schemaVersion`은 문자열 `"2.0"`입니다. 기본 이벤트 모델의 선택 필드인 `eventID`를 이 프로파일에서는 재전송과 정정을 위해 요구합니다. 절대 URI를 허용하므로 이 검사만으로 CBV의 모든 발급 규칙을 검증할 수는 없습니다.

| 사건 | 지원하는 조건과 계산 |
|---|---|
| `ObjectEvent` | `action`과 객체 목록 또는 수량을 받습니다. 물리적 위치 관측은 `OBSERVE`, 센서와 `readPoint`가 있으면 객체를 생략할 수 있습니다. 나가고 들어온 기록에서 직접 스캔한 것과 포장으로 추론한 것을 구분합니다. |
| `AggregationEvent` | `ADD`와 `DELETE`는 부모가 필요합니다. `OBSERVE`는 이전 구성을 덮어쓰지 않습니다. `DELETE`에서 두 자식 목록을 모두 비우거나 생략하면 전량 해체입니다. |
| `AssociationEvent` | 모든 동작에서 부모가 필요합니다. 부착 관계는 포장과 나눠 `associations`에 보여 줍니다. 조립품에 붙인 부품은 조립품과 함께 나간 것으로 셉니다. |
| `TransactionEvent` | 비어 있지 않은 거래 목록이 필요합니다. 지정한 부모도 거래 대상에 포함합니다. 대상 목록을 모두 비우고 부모도 생략한 `DELETE`는 전체 연결을 해제합니다. |
| `TransformationEvent` | `action`을 쓰지 않습니다. 입력과 출력이 있어야 합니다. 같은 `transformationID`로 나눠 기록할 때는 한쪽만 있는 사건도 처리합니다. 산출·출하 뒤에 투입이 기록되면 가능한 기여 관계를 표시하고 검토를 요청합니다. 이곳에 있던 제품이나 돌아온 제품이 대상 원료와 함께 다시 공정에 들어가 그대로 나오면(수리·재작업) 그 공정부터 대상으로 봅니다. 그 전의 출하와 그 전에 만든 제품은 넣지 않고 `EARLIER_THAN_REWORK`로 알립니다. 제품이 이미 나갔거나 다 쓰였는데 돌아온 기록이 없으면 공정을 늦게 적은 것으로 보고 처음부터 대상으로 셉니다(`LATE_TRANSFORMATION_INPUT`). 거래처가 자기 장소에서 받은 기록은 돌아온 기록이 아닙니다. |

- `eventTime`은 명시적 시차와 최대 마이크로초 단위(소수점 아래 6자리)로 받습니다. 표준은 더 긴 자리와 중첩되거나 반복된 확장도 허용하지만 이 버전은 읽지 못합니다. GS1 접두사가 붙은 필드(`cbvmda:lotNumber`, `gs1:hasBatchLotNumber`)도 이 버전은 읽지 못합니다. 이때는 문서가 틀렸다고 하지 않고 `Unsupported`와 필드 이름을 알립니다. GS1 접두사 대신 자기 접두사로 `ext:lotNumber`처럼 적으면 읽습니다. `eventTimeZoneOffset`은 현장의 숫자 시차입니다. 센서 시각은 사건 시각을 넘을 수 없습니다. 구간의 시작은 끝보다 앞서야 합니다.
- 수량만 있으면 양의 정수 개수, 단위가 있으면 양의 수입니다. 수량과 단위가 모두 빠지면 미상입니다. `childQuantityList`를 개별 시리얼로 환산하지 않습니다. 로트 수량은 단위별로 더해 `lots`에 보여 줍니다. 한 목록에 같은 로트가 두 줄이면 단위가 같은 줄끼리 더합니다. 데이터베이스는 로트마다 한 줄만 저장하므로 `epcis capture`와 `POST /capture`는 이런 사건을 `Unsupported`로 거절합니다. 수량을 한 줄로 더해 보내세요. 클래스 수량에 대한 잔량 원장이 필요하면 별도의 단위·감모 규칙을 확정합니다.
- `persistentDisposition`의 `set`과 `unset`은 품질 상태를 갱신합니다. 이동 사실만으로 부적합을 해제하지 않습니다. 포장 관계는 추가 시각 포함·삭제 시각 제외로 계산합니다. 같은 시각에는 포장, 해체, 스캔 순서로 평가합니다. 이는 실습의 운영 규칙입니다. 분 단위 시계를 위한 예외가 셋 있습니다. 자식 목록 없는 `DELETE`는 그 시각 전부터 있던 것만 비우고, 같은 시각에 넣은 것은 남깁니다. 도착 스캔은 그 시각까지 들어 있던 것을 셉니다. 이미 채워진 용기를 같은 시각에 쓰고 다시 채웠다면 먼저 쓴 것으로 봅니다. 순서에 따라 답이 달라지면 `ORDER_AT_SAME_TIME_UNKNOWN`으로 검토를 요청합니다.
- `void_shipping`(출하 취소)은 원료로 조회 범위를 좁히기 전의 **전체 출하 이력**을 확인합니다. 앞선 출하 한 건에서 스캔한 물건의 전부 또는 일부를 취소하면 그만큼만 뺍니다. 취소 근거는 `voided`에 남습니다. 어느 출하를 취소하는지 확실하지 않으면 출하를 그대로 두고 `REVIEW_VOID_SHIPPING`을 표시합니다. 한 출하를 두 번 적고(`shipping`과 `departing`, 수량과 그 수량이 든 용기, 출하 명세와 도크 스캔) 하나만 취소했을 때도 표시합니다. 이때는 취소한 기록만 빼고 나머지는 남겨 둡니다.
- `@context`에는 GS1의 [고정 주소](https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld) 또는 [표준 주소](https://ref.gs1.org/standards/epcis/epcis-context.jsonld)를 사용합니다. 두 번째 원소로 `ext` 또는 `x_name` 접두사를 HTTPS 네임스페이스에 연결할 수 있습니다. [센서 예제](../kits/full/examples/epcis/cold-chain.json)를 참고하세요. 중첩 컨텍스트를 읽거나 외부 자원을 내려받지 않습니다.
- 파일·HTTP 입력은 한 건에 4 MiB, 수집 문서는 최대 1,000사건입니다. 파일은 16개까지 함께 읽습니다. CLI는 중복 JSON 키, 일부 숫자의 정밀도 손실, 잘못된 UTF-8을 거부합니다. SQL에 JSONB를 직접 넘기면 이미 변환된 값을 받으므로 원본에서 먼저 검사합니다.
- `id.gs1.org`의 AI 00·01·414·417은 자리수와 검증 숫자를 별도로 확인합니다. 발급 주체나 소유권은 검증하지 않습니다. 리콜 계산은 [16개 스킴](#dl)의 URN과 회사 도메인 주소를 `https://id.gs1.org` 주소로 연결하고 `aliases`에 표시합니다. 회사 주소에 GS1 번호처럼 보이는 숫자가 여럿이면 끝에서부터 찾아 처음으로 형식이 맞는 식별자를 씁니다. `https://example.com/room/401/A1`처럼 회사 코드가 없는 주소는 GS1 식별자로 읽지 않고 그대로 둡니다. 옛 짧은 이름(`/gtin/…/lot/…/ser/…`)은 번호(`/01/…/10/…/21/…`)와 같게 읽습니다.
- GS1 번호 뒤에 다른 숫자 쌍이 붙은 주소는 그 쌍이 무엇인지에 따라 다르게 읽습니다. 날짜(`/17/271231`), 중량·치수(`/3103/000195`), 제품 변형(`/22/2A`)은 빼고 읽습니다. 그 밖의 GS1 번호(AI)는 일련번호가 함께 있을 때만 빼고 읽습니다. `/01/<GTIN>/2026/1`처럼 GS1 번호가 아닌 숫자가 붙으면 주소 전체를 그 물건의 이름으로 씁니다. 그래서 `/2026/1`과 `/2026/2`는 서로 다른 물건입니다. 해시는 이런 주소를 이유와 함께 거절합니다.
- 읽지 못한 번호는 `UNRESOLVED_EPC_SCHEME`으로 알립니다. 대상과 같은 사건에 있거나, 대상이 나간 기록이 없는데 그 번호가 출하·입고·포장·투입에 나오면 대상의 다른 표기일 수 있으므로 경고(`alerts`)입니다. 품목이 다르다고 읽히거나 이동하지 않은 번호는 참고(`notices`)입니다. 회사 도메인 주소도 GS1 번호를 적으려던 것으로 보이면 같은 규칙을 따릅니다. 검증 숫자가 틀린 `/01/<GTIN>/21/A1`이나 뒤에 다른 말이 붙은 `/01/<GTIN>/21/A1/info`가 그렇습니다. `/01/<GTIN>/units/17`처럼 맞는 GS1 번호 뒤에 회사가 정한 이름을 붙인 주소는 적힌 그대로 추적합니다. 그 물건이 나간 기록이 있으면 참고이고, 나간 기록이 없을 때만 경고입니다. 방·주문·공정 주소처럼 GS1 번호로 보이지 않는 주소와 `/machine/402/202612260001`처럼 날짜로 시작하는 번호는 알리지 않습니다.

<a id="query"></a>
### 조회 조건

`--where`에는 [조건 객체](../kits/full/examples/epcis/r7-query.json) 또는 `name`과 `query`를 가진 조회 정의를 줍니다. 필드 사이에는 AND, 한 필드의 목록 안에는 OR를 적용합니다. HTTP GET은 쉼표로 구분한 목록을 URL 인코딩합니다. 시차의 더하기 기호도 인코딩합니다.

| 조건 | 예시 결과와 범위 |
|---|---|
| `eventType`, `EQ_action`, `EQ_eventID`, `EQ_bizStep`, `EQ_disposition` | 기준 이력에서 `EQ_bizStep=["shipping"]`은 6번 사건 하나입니다. |
| `GE_eventTime`, `LT_eventTime`, `GE_recordTime`, `LT_recordTime` | 시작 포함·끝 제외입니다. 파일에는 `recordTime`이 없을 수 있습니다. |
| `MATCH_epc`, `MATCH_parentID`, `MATCH_inputEPC`, `MATCH_outputEPC`, `MATCH_anyEPC` | P를 `MATCH_epc`로 찾으면 2·6·7번입니다. `MATCH_anyEPC`에는 3·4·8번의 부모도 포함됩니다. URI는 원문과 정확히 비교합니다. |
| `MATCH_epcClass`, `MATCH_inputEPCClass`, `MATCH_outputEPCClass`, `MATCH_anyEPCClass` | R7은 변환 입력에 있으므로 `MATCH_epcClass`에는 없고 `MATCH_anyEPCClass`에 한 번 나타납니다. |
| `EQ_readPoint`, `EQ_bizLocation`, `EQ_transformationID`, `EXISTS_sensorElementList` | 판독 지점과 업무 위치를 구분합니다. `EXISTS`는 정수 플래그의 존재로 동작합니다. |
| `EXISTS_errorDeclaration`, `EQ_errorReason`, `EQ_correctiveEventID` | 선언이 있는 사건에 적용합니다. 원본과 대체 사건 전체를 보려면 필터를 넓힙니다. |

CLI와 HTTP는 추가로 `EQ_persistentDisposition_set`과 `EQ_persistentDisposition_unset`, `GE_errorDeclaration_Time`과 `LT_errorDeclaration_Time`, 거래·출발·도착 유형별 필터(예를 들어 `EQ_bizTransaction_prodorder`), `orderBy`, `orderDirection`, `eventCountLimit`, `maxEventCount`를 지원합니다. SQL 함수는 위 표의 조건을 처리합니다. PostgreSQL 기본 조회가 10,000건을 넘으면 더 좁은 구간을 요청해야 합니다. 추가 필터와 페이지 분할은 그 이후에 적용됩니다. 알 수 없는 조건과 EPC 패턴 질의는 거부합니다.

<a id="hash"></a>
### 해시를 확인하는 방법

[CBV 2.0 8.9절](https://ref.gs1.org/standards/cbv/2.0.0/#page=93)의 속성 순서, 목록 정렬, UTC 밀리초, CBV 표기, 식별자 변환을 적용합니다. EPC URN과 회사 도메인의 GS1 Digital Link는 어느 필드에 있든 `https://id.gs1.org` 주소로 바꿔 계산합니다. 장소와 센서 안의 확장도 들어갑니다. 밀리초보다 자세한 시각은 반올림합니다. 실습 출하 사건의 해시 입력은 293바이트입니다. 회사 도메인 주소에 GS1 번호가 둘 이상이고 참조 구현과 다르게 읽히면 계산하지 않습니다.

```text
ni:///sha-256;a33fa24f9f5ede15322e6434ede5f851689c1c7522dfc536f6d84656bbdfe009?ver=CBV2.0
```

문서에 사건이 여럿이면 사건마다 `match`(일치), `mismatch`(불일치), `no-hash-id`(사건 ID가 해시가 아님), `declaration`(오류 선언), `unsupported`(계산하지 못함)로 표시합니다. 불일치가 있으면 종료 코드 2, 계산하지 못한 사건이 있으면 3입니다. **해시가 맞다는 것은 내용이 ID와 같다는 뜻이지 누가 만들었는지를 증명하지 않습니다.** 저장할 때는 해시를 자동으로 검사하지 않으므로 필요하면 먼저 확인하세요.

**`match`는 글자까지 같다는 뜻이 아닙니다.** 표준은 숫자로 읽히는 글을 숫자로 바꿔 계산합니다. 그래서 로트 번호 `0100`, `+100`, `100.0`, `100`은 해시가 모두 같고, 누가 `0100`을 `100`으로 고쳐도 `match`입니다. 이렇게 바뀐 글이 있으면 그 위치를 `respelled`에 적습니다. 원래 `100`이라고 적힌 값에는 표시가 없습니다. 로트 번호를 구분해야 하면 `L0100`처럼 글자를 넣거나 서명된 봉투로 원본을 확인하세요. `hexBinaryValue`도 같아서 `0012`와 `12`의 해시가 같습니다.

오류 선언에는 원 사건 ID를 사용합니다. [공개 참조 구현](https://github.com/RalphTro/epcis-event-hash-generator)의 예제와 만들어 낸 사건으로 [비교](../test/vectors/README.md)했습니다. 계산 방법이 정해지지 않은 필드가 있으면 추측하지 않고 어느 필드인지, 대신 어떻게 적으면 되는지 알리며 멈춥니다. 글의 처음이나 끝에 보이지 않는 문자(U+FEFF, U+0085, U+001C~U+001F)가 있을 때, 주소가 빗금으로 끝날 때, `hexBinaryValue`가 `12e4`처럼 지수로 읽힐 때도 멈춥니다. XML 문서는 [참조 해시 계산기](https://github.com/RalphTro/epcis-event-hash-generator)를 쓰세요.

<a id="v060"></a>
### 식별자 변환, 시점 재구성, 봉투, 선택 기능

이 절의 기능은 새 하위 명령이나 옵션을 줄 때만 동작합니다.

<a id="dl"></a>
#### EPC URN ↔ GS1 Digital Link

```sh
node scripts/epcis.cjs dl translate --value urn:epc:id:sgtin:234567890.1123.9999 --to dl
node scripts/epcis.cjs dl translate --value https://id.gs1.org/00/012345666638689852 --to urn --gcp-length 6
node scripts/epcis.cjs dl validate --value https://id.gs1.org/414/1234567890111/254/1111 --gcp-length 10
node scripts/epcis.cjs dl schemes
```

SGTIN, LGTIN, SSCC, SGLN, PGLN, GRAI, GIAI, GSRN, GSRNP, GDTI, CPI, SGCN, GINC, GSIN, ITIP, UPUI 16개 스킴을 지원합니다. 체크디지트, 길이, 쓸 수 있는 문자를 두 방향에서 같은 표로 검증합니다. 체크디지트가 없는 GIAI·CPI·GINC는 `checkDigit`이 `none-in-this-key`입니다. 회사 도메인 주소와 물음표 뒤의 값이 붙은 주소도 읽으며, 식별자에 들어가지 않은 부분은 `dropped`에 적습니다. URN에는 체크디지트가 없으므로 URN→Digital Link에서 계산하고, Digital Link→URN에서는 검증합니다. Digital Link→URN에는 회사 코드(GS1 Company Prefix)의 길이가 필요합니다. 자동으로 찾지 않으니 `--gcp-length`, 반복 `--gcp-prefix <prefix>=<length>`, 또는 `--gcp-table <json>`으로 주세요. 없으면 추측하지 않고 `GcpLengthRequired`, 종료 코드 2로 멈춥니다. 확장이 없는 장소는 `urn:epc:id:sgln:9521234.56789.0`처럼 `.0`으로, 일련번호가 없는 자산·문서·쿠폰은 `urn:epc:idpat:grai:9521234.56789.*`처럼 종류를 가리키는 URN으로 적습니다. 일련번호·로트·장소 확장이 `.`이나 `..`뿐이면 두 방향 모두 거절합니다. 웹 주소에서는 폴더 이동으로 읽혀 사라지기 때문입니다. 회사 코드 등기 조회와 태그(TDS binary) 변환은 다루지 않습니다.

<a id="fold"></a>
#### 특정 시점의 이력 재구성(`fold`)

사건이 **일어난** 시각(`eventTime`)과 저장소가 그 사건을 **알게 된** 시각(`recordTime`)은 다릅니다. `fold`는 둘을 나눠 "그때 무엇을 알고 있었나"를 다시 만듭니다.

```sh
node scripts/epcis.cjs fold --file kits/full/examples/epcis/r7.json --at 2026-12-16T13:10:00+09:00
node scripts/epcis.cjs fold --file kits/full/examples/epcis/r7-review.json --as-of-record-time 2026-12-16T06:00:00Z
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7-review.json --root https://id.gs1.org/01/09520123456795/10/R7 --as-of-record-time 2026-12-16T06:00:00Z
```

`recordTime`이 없는 사건은 추정하지 않고 빼며 `unknownRecordTime`에 남깁니다. 그래서 저장 시각이 하나도 없는 파일(`r7.json`)에 `--as-of-record-time`을 쓰면 유효 사건이 0건으로 나옵니다. 사건이 없다는 뜻이 아니며, `alerts`에 `UNKNOWN_RECORD_TIME`이 붙습니다. 오류 선언은 선언 시각과 저장 시각(있을 때)이 모두 기준 이전일 때만 적용합니다. 원본 누락은 `absentOriginals`, 오지 않은 대체 사건은 `unresolvedCorrections`에 표시하고, 돌고 도는 정정은 거부합니다. `stateDigest`는 유효 사건 목록의 SHA-256으로, 두 결과가 같은지 비교할 때 씁니다. 원본이나 대체 사건이 빠졌으면 종료 코드 2입니다. DB 이력도 조회에서 읽은 `recordTime`으로 같은 방식을 씁니다.

<a id="dte"></a>
#### UNTP DTE / W3C 증명서 봉투와 가리기

```sh
node scripts/epcis.cjs dte wrap --file kits/full/examples/epcis/r7.json --id https://example.org/credentials/dte-r7 --issuer did:web:example.org --issuer-name "Example Org" > credential.json
node scripts/epcis.cjs dte verify --file credential.json --source kits/full/examples/epcis/r7.json
```

`dte wrap`은 원본 사건을 고치지 않고 `[DigitalTraceabilityEvent, VerifiableCredential]` 봉투의 `credentialSubject` 배열에 넣습니다. 컨텍스트는 W3C VC v2, UNTP 0.8.0, GS1 EPCIS 2.0.1 순서이며 `ext`/`x_name` 확장 컨텍스트도 보존합니다. `dte verify --source`는 원본 사건과 비교해 바뀐 곳(`EVENT_MODIFIED`)을 찾습니다.

위 예제의 봉투에는 서명이 없어 `notices`에 `UNSIGNED_ENVELOPE`이 나옵니다. 서명은 `dte wrap --sign-key`로 붙이고 `dte verify --verify-key`로 확인합니다. 서명이 있는데 키를 주지 않으면 확인하지 않았다고 알립니다. DID 문서·컨텍스트·키를 인터넷에서 내려받지 않습니다. 키 만들기부터 가리기(`dte mask`, `dte prove`)까지 [서명 안내](signing.md)에 순서대로 있습니다.

<a id="contracts"></a>
#### 동시 출현, 옛 식별자, 조회 범위, 센서 이상

방법의 일부는 생물·천문 자료 서비스(BioQ, AstroQ)에서 착안했습니다. 외부 서비스를 부르지 않습니다.

```sh
node scripts/epcis.cjs contracts lotCooccurrence --file kits/full/examples/epcis/r7.json
node scripts/epcis.cjs contracts identifierRetirementChain --term-group BizStep --term shipping
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain.json --window-size 4 --k 2
node scripts/epcis.cjs query --file kits/full/examples/epcis/r7.json --where kits/full/examples/epcis/r7-query.json --disclosure
```

예제 [cold-chain.json](../kits/full/examples/epcis/cold-chain.json)에는 측정값이 하나뿐이라 세 번째 명령은 점수를 매기지 않고 `insufficient: true`를 냅니다. 값이 여러 개인 파일로 바꿔 보세요.

- `lotCooccurrence`: 같은 변환(`transformationID`)·집계 묶음 안의 원료·설비·공급사 동시 출현을 `pairs`로, 희귀 조합·혼입 의심(`MIXED_SUPPLIER`)·미매핑 자원(`UNMAPPED_RESOURCE`)을 `anomalies`로 반환합니다. `reviewRequired`는 항상 `true`이고 동시 출현은 인과·오염 증명이 아닙니다.
- `identifierRetirementChain`: 구형 EPC URN→Digital Link, CBV 1.2.2 용어→CBV 2.0 웹 URI, `ErrorDeclaration` 정정 사건 ID→대체 사건 체인을 `steps`로 반환합니다. `transforming`처럼 CBV 2.0에서 제거된 용어, 잘못된 어휘군, 미지원 스킴은 `fail-closed`/`unmapped`이며 자동 적용하지 않습니다.
- `queryWindowDisclosure`: `query --disclosure`와 `trace --disclosure`가 기존 응답 구조를 유지한 채 최상위 `disclosure` 객체를 추가합니다. 적용 필터, 정렬, 시간 창, `eventCountLimit` 절단·생략 수, 경고(`LIMIT_APPLIED` 등)를 기록합니다. 플래그를 생략하면 기존과 바이트 단위로 같은 출력입니다.
- `sensorTraceAnomaly`: `sensorElementList`의 수치 시계열을 z-score 정규화한 슬라이딩 창으로 k-NN 거리(유클리드/DTW)를 계산합니다. `UNIT_GAP`, `TIME_GAP`, `KNN_DISTANCE` 구간을 점수화하고 표본이 부족하면 `insufficient: true`로 점수를 만들지 않습니다. 통계 신호이며 물리적 부적합 판정이 아닙니다.
- `statusBasis`: 제품마다 출하·도착 상태가 무엇에서 나왔는지 적습니다. 직접 스캔한 기록, 수량으로 적은 기록, 공정의 산출, 담은 용기의 기록, 취소된 기록 순으로 근거가 약해집니다. 종료 코드와 이유는 [결과 읽는 법](results.md#review)에 있습니다.

<a id="v080"></a>
#### 소요 시간, 결측 구분, 요약 봉투, 보조 점수

옵션을 준 경우에만 결과에 추가됩니다. 센서 예제는 측정값이 하나뿐인 파일이라 점수 대신 `insufficient`가 나옵니다.

```sh
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7 --lead-time
node scripts/epcis.cjs contracts lineageLeadTime --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain.json --classify --score-axes --envelope
node scripts/epcis.cjs contracts lotCooccurrence --file kits/full/examples/epcis/r7.json --adjust --adjust-max-rank-drop 1
node scripts/epcis.cjs fold --file kits/full/examples/epcis/r7.json --content-key-order
node scripts/epcis.cjs query --file kits/full/examples/epcis/r7.json --where kits/full/examples/epcis/r7-query.json --disclosure --budget-milestones --envelope
node scripts/epcis.cjs dte verify --file credential.json --source kits/full/examples/epcis/r7.json --envelope --budget-milestones
```

마지막 명령의 `credential.json`은 [위 절](#dte)에서 만든 파일입니다.

- **`lineageLeadTime` / `trace --lead-time`**: 변환 그룹(`process:`/`event:`)의 기간은 그룹 내 사건의 `[최초 eventTime, 최종 eventTime]`이며 사건이 하나뿐인 변환은 기간 0입니다. 루트 자원에서 출발한 병렬 분기는 `max`, 직렬 구간은 합으로 누적해 `schema: epcis/lineage-lead-time/1.0` 결과(`root`, `complete`, `leadTimeMinutes`, `criticalPath[]`, `parallel{branches,slowestBranch}`, `missing[]`)를 냅니다. `criticalPath[]`는 루트와 루트로 만든 것만 지나갑니다. 단계마다 따로 사 온 부품은 그 단계를 시작할 때 있었던 것으로 보고 경로에 넣지 않습니다. 시점 폴딩에서 보이지 않는 사건(`NOT_YET_RECORDED`·`UNKNOWN_RECORD_TIME`·`absentOriginals`·`unresolvedDetails`)이나 미해결 정정이 있으면 기간을 0이나 추정값으로 채우지 않고 `complete:false`, `leadTimeMinutes:null`로 닫습니다(명시적 `--at`으로 제외된 `AFTER_EVENT_TIME`은 누락으로 보지 않음). 이 값은 기록된 사건 시각의 차이이며 물리적 경과 시간의 계측이 아닙니다.
- **`classify`**: `sensorTraceAnomaly`의 각 이상 항목에 사유 문자열을 바꾸지 않고 `class`만 파생합니다(`TIME_GAP`·`UNIT_GAP`·미채점 `data_gap`, `KNN_DISTANCE` `deviation`). `classification`에 건수 요약이 붙습니다.
- **`envelope: "source-advisory"` (`--envelope`)**: 네 계약과 `dte mask`/`dte verify` 결과를 `schema`(예: `epcis/sensor-trace-anomaly/2.0-source-advisory`), `source`(원본 사건 참조 또는 입력), `advisory`(파생 통계·검증 결과·제안), `summary`(건수와 `sha256:` 지문) 봉투로 분리합니다. 원본 사건은 재작성하지 않으며 `dte verify --source`의 `EVENT_MODIFIED` 탐지는 봉투에서도 `advisory.errors`에 그대로 나타납니다.
- **`budgetMilestones`**: `queryWindowDisclosure`의 `disclosure`와 `dte wrap`/`verify`에 기존 한도 대비 사용량(`{limit, used, ratio, crossed, next}`)을 50/75/90/95% 경계 포함으로 보고합니다. 교차 시 `BUDGET_MILESTONE_50` 같은 경고를 남기지만 반환 건수·절단·종료 코드는 바꾸지 않으며 상태를 저장하지 않습니다.
- **`scoreAxes` (`--score-axes`)**: `score`는 기존 `kth/median(kth)`이며, `z=(S−m(L))/(0.5·m(L))`는 같은 호출의 채점 창 또는 `calibration` 입력에 `(L, kthDistance)` 표본이 20건 이상·길이 구간 2개 이상일 때만 구간 중앙값 선형 보간으로 계산합니다. 조건을 못 채우면 `z:null`, `band:"unknown"`, `m:null`로 두고 값을 지어내지 않습니다. `scoreBands {high, medium}`를 명시하고 보정된 경우에만 `score+z` 합으로 3단계 밴드를 매기며, 미설정 시 `uncalibrated`입니다. 순위 불일치는 `scoreAxes.disagreement`와 `rankScore`/`rankZ`로만 보고하며 기본 경보·순서는 바꾸지 않습니다. 단백질 도메인 상수(20/12 등)는 이식하지 않았습니다.
- **`lotCooccurrence adjust` (`--adjust`)**: 기본 꺼짐. 켜면 기존 동시 출현 쌍을 Jaccard 링크 강도로 보고, `a`·`b` 각각의 상위 `maxNeighbors` 이웃에 함께 들어 있는 제3 자원 `c`를 경유한 `A → C → B` 후보의 경로 강도를 `min(w(a,c), w(c,b))`로 계산해 상위 `maxWays` 경로를 투표합니다. `adj=(1−voteWeight)·base+voteWeight·voteShare`이며 순위 하락이 `maxRankDrop`을 넘거나 점수 하락이 `maxScoreDropRatio·max(base)`를 넘으면 조정을 버리고 기존 값을 씁니다(`guardBlocked`). 기존 `pairs`·`anomalies`는 조정 켜짐/꺼짐에서 동일하고 새 `viaProposals`·`adjust` 블록만 추가됩니다. `TRANSITIVE_CAVEAT`: 2-hop 경유 동시 출현은 후보 순위 제안일 뿐 인과·오염의 증거가 아닙니다.
- **`contentKeyOrder` (`--content-key-order`)**: `eventID`를 제외한 사건 내용의 정규 JSON SHA-256(`contentKey`)으로 같은 시각의 동률을 정리합니다. `foldState`는 `stateDigest`도 `eventTime`+`contentKey` 목록으로 계산해, 같은 내용에 `eventID`만 새로 발급해도 정렬 순서·점수·구간·사유·`stateDigest`가 유지됩니다. `effectiveEventIDs` 같은 식별자 목록은 실제 `eventID`를 그대로 담습니다.
- **벤치마크**: `hygiene`·`errorAsZero`/`scoreable`·`leakageAudit`(외부 입력 시)·`scoreAxes` 관찰·`truncationMonotonicity` 블록과 `knn-score-z` 비교 메서드는 [센서 벤치마크 안내](sensor-benchmark.md)에 정리했습니다. 중앙값 정규화가 호출 범위에 의존하므로 부분 창 결과는 전체 창 결과의 접두사가 아니며, 합성 수치는 현장 성능·GS1 인증·제품 적합성 판정이 아닙니다.

#### v0.9.0 센서 공백과 구간별 채점

`TIME_GAP`을 넘는 창은 제외합니다. 정규화, 거리 이웃 탐색과 경보 병합을 연속 구간 안에서 수행합니다. `series[].gapAudit`과 `segments`로 남은 창과 실제 채점된 창을 확인하세요. [공백 판단 및 재현 방법](sensor-benchmark.md#time-gaps)과 [측정 단위 검사](cbv.md#unit-table)를 함께 확인할 수 있습니다.

<a id="scope"></a>

## 6. 실측 범위

| 시험 | 확인한 결과 |
|---|---|
| R7 정순·역순, 일부·전체 해체, 지연 도착 | 생산 2개, 출하 1개, 최종 팔레트 잔량 0개를 재현했습니다. 해체 기록이 늦으면 2개를 후보로 잡습니다. |
| 수량·재투입·시간 경계 | 2 kg과 1.8 + 0.2 kg을 비교했습니다. 순환과 합류 경로에서 한 시리얼을 한 번만 세고 출하와 같은 시각의 탈거를 반영했습니다. |
| 재전송·정정·부정 입력 | 충돌과 순환 정정을 막고 원본·오류 선언·대체 사건을 분리했습니다. 잘못된 SSCC와 센서 시각도 별도로 검사했습니다. |
| 조회 전용 로그인 | 임시 조회 계정으로 원료 질의·출하 추적과 수집 거부를 확인합니다. 검증 스크립트가 만드는 임시 로그인은 5분 뒤 암호가 만료되며 시험 직후 삭제합니다. |
| 로컬 API | 동시 수집, 202 접수 후 최종 상태, 두 오류 정책, 조회 등록과 삭제, 같은 페이지 재요청, 만료, 다른 공장과 읽기 권한을 검사했습니다. |
| 설치·이전 | 빈 DB와 공개 v0.1.0·v0.2.0에서 PG 17 이전과 실패 시 롤백을 시험했습니다. |

[검증 명령](../README.md#commands)과 [표준 근거](references.md)를 참고하세요. `verify-standards.py --download`는 공개 스키마·사전·온톨로지 등 6개만 받아 지문을 확인합니다. 로컬 파일은 보내지 않습니다. `python -m pip install -r test/requirements.txt`로 URI와 날짜 형식 검사 의존성까지 설치하세요. 오프라인 실행은 동일한 파일을 스크립트의 `REFERENCES` 이름대로 저장한 뒤 `--local <폴더>`로 실행합니다.

**운영 전에는** 거래처별 필드 공개 범위, 위임 인증, 전송 암호화, 작업 큐 복구, 동시성·성능·백업 복구를 실제 환경에서 시험해야 합니다. 이 도구는 외부 거래처 전송, WebSocket·웹훅 구독, SOAP, XML 읽기와 변환, 마스터데이터 교환과 GS1 적합성 인증을 제공하지 않습니다. [대신 쓸 도구](../README.md#scope)를 README에 적었습니다. 전체 JSON Schema·SHACL 검사와 현장별 필수 데이터 검사는 외부 교환 절차에 포함하세요. **서명은 여러분이 준 공개키로 오프라인에서 확인합니다**([사용법](signing.md)). 그 키가 누구 것인지 DID 문서나 폐지 목록에서 찾지 않으며, 회사 코드 등기도 조회하지 않습니다. 값을 숨긴 채 조건만 증명하는 영지식 증명도 없습니다. 관련 자료는 [참고문헌](references.md)에 정리했습니다.
