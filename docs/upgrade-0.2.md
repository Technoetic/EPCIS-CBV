# EPCIS & CBV 제조 계보와 기존 변환 어댑터

이 문서는 v0.2.0에 도입한 MES 계보와 매핑 동작을 설명합니다. v0.3.0에서 추가한 **다섯 유형 일반 수집**, 표준 조회와 이전 순서는 [EPCIS 안내](epcis.md)를 먼저 읽으세요.

## 선택할 변경 경로

| 현재 상태 | 적용 방법 |
|---|---|
| 새 Full DB | [install.sql](../kits/full/install.sql)로 네이티브 파티션과 업무 테이블 14개, 수신·EPCIS 테이블 3개, 감사 테이블 2개를 만듭니다. |
| 표준 Full v0.1.0 | [이전 스크립트](../kits/full/migrations/from_0_1_0.sql)를 복구한 사본에서 먼저 실행합니다. 수집기와 조회 파일도 같은 버전으로 맞춥니다. |
| 기본 Full v0.2.0 | [DB 이전 안내](epcis.md#upgrade)를 따릅니다. |
| 수정한 Full 스키마 | 기존 역할·소유자, 정책, 트리거, 열 이름과 자료형을 비교합니다. 사용자 변경을 보존한 이전 계획을 검토합니다. |
| 기존 Lite | 스키마 변경은 없습니다. [질의 파일](../kits/lite/sql/queries)만 교체하고 조회 기준을 확인합니다. |

플러그인 업그레이드와 데이터베이스 이전은 별개입니다. 이전에 생성한 프로젝트는 새 디렉터리에 스캐폴드한 뒤 차이를 검토하세요. 기존 프로젝트에 `--force`를 실행하면 현장 설정을 덮어쓸 수 있습니다.

### 새 Full 데이터베이스

명령 예시는 저장소 루트에서 실행합니다. DB 역할을 만들거나 변경하므로 먼저 격리된 PostgreSQL 17 시험 클러스터에서 설치 관리자 계정으로 검증합니다. 운영 도구와 포트, 인증서는 별도 구성합니다.

```text
createdb pgtrace_demo
psql -X -v ON_ERROR_STOP=1 -d pgtrace_demo -f kits/full/install.sql
# 다음 명령은 합성 시험 데이터가 필요한 빈 데모에서만 실행합니다.
psql -X -v ON_ERROR_STOP=1 -d pgtrace_demo -f kits/full/sql/07_demo_seed.sql
```

네이티브 예제의 월별 파티션은 2026년 10월부터 2027년 3월까지 생성됩니다. **그 밖의 날짜는 알림 없이 기본(DEFAULT) 파티션에 쌓입니다.** 한 번 쌓인 달은 그 행을 옮기기 전에는 파티션을 만들 수 없으니, 쓰기 전에 현장 달력에 맞춰 미리 만드세요. `pg_partman` 구성은 설치 파일에서 `02_partitions_native.sql` 한 줄을 `02_partitions_partman.sql`로 교체해 별도 시험합니다. 두 경로에 모두 `02_integrity.sql`이 필요합니다.

### 기존 Full 데이터베이스

1. 파일 백업과 DB 백업을 확보하고 복구를 시험합니다. 수집기와 쓰기 작업을 멈춥니다. SQLite 대기열은 WAL을 포함해 보존합니다. 기존 로컬 시각에 UTC 오프셋이 없으면 원천 시각을 확인합니다.
2. 공장별 공정 키 또는 측정 UUID가 여러 번 사용됐는지 확인합니다. 동일 키의 여러 행에서 어느 기록을 살릴지는 현장에서 판정합니다. 스크립트는 자동 삭제나 임의 병합을 하지 않습니다.
3. 표준 `archive` 스키마의 분리된 월별 파티션까지 수신 기록을 만듭니다. 외부 파일 저장소에만 있는 과거 데이터는 접근할 수 없습니다. 재전송 허용 기간 안의 외부 키는 별도로 대조하고 보관 기록에서 수신 이력을 복구한 뒤 전송을 재개하세요.
4. 표준 스키마의 이전은 하나의 트랜잭션에서 실행합니다. 테이블 잠금을 획득하는 제한 시간은 10초이며, 전체 이력 검사·색인 생성·기록 적재에는 추가 시간과 저장 공간이 필요합니다. 오류가 발생하면 연결을 종료하고 원인을 정리합니다. 완료 이후 되돌려야 할 때는 백업에서 복구한 뒤 동일 시점의 대기열과 대조합니다.

```text
psql -X -v ON_ERROR_STOP=1 -d pgtrace_restored -f kits/full/migrations/from_0_1_0.sql
```

```sql
-- 관리자 검증 예시
SELECT plant_id, stream, count(*) FROM trace.ingest_receipts GROUP BY 1, 2 ORDER BY 1, 2;
SELECT count(*) AS legacy_bad_gtin FROM master.items WHERE NOT mes.valid_gtin14(gtin14::text);
-- 기존 오류를 원천과 대조한 후 0건일 때 실행합니다.
ALTER TABLE master.items VALIDATE CONSTRAINT ck_items_gtin14_check_digit;
```

기존 공정의 필수 선행 공정 번호와 요청 당시 종료 시각은 무손실 복원이 어렵습니다. 이전한 공정의 키는 보존하고 해당 키의 재시도는 `IDEMPOTENCY_CONFLICT`로 돌려줍니다. 새 공정은 두 값까지 기록합니다. 앱 역할은 이미 수집된 공정과 측정 내용을 직접 수정할 수 없습니다. 기존 SQL에서 열 순서를 가정한 `SELECT *` 또는 전체 행 복사를 사용했다면 두 열이 추가된 점도 대조하세요.

## 분할과 회수 범위

공급사 원료를 두 로트로 나눈 뒤 한쪽만 완제품에 넣었다면, 나누기 전 번호로도 출하품을 찾을 수 있어야 합니다. 질문마다 쓰는 조회문이 다릅니다.

| 현장에서 묻는 질문 | 실행 방법 |
|---|---|
| 같은 번호를 쓰는 공급사·품목은 무엇인가요? | [후보 목록 q09](../kits/full/sql/queries/q09_lot_candidates.sql)에서 로트 ID를 고릅니다. 모호한 번호로 보류를 실행하면 중단됩니다. |
| 과거에 장착했던 완제품과 출하처는 어디인가요? | [정방향 q02](../kits/full/sql/queries/q02_forward_recall.sql)로 고객 후보와 분산 범위를 확인합니다. [역방향 q01](../kits/full/sql/queries/q01_backward_genealogy.sql)로 부모 로트를 확인합니다. |
| 출하 당시와 현재 구성은 어떻게 다른가요? | [시점 비교 q08](../kits/full/sql/queries/q08_shipment_membership.sql)은 과거 노출, 출하 시점, 현재 상태를 나란히 반환합니다. [보류 q03](../kits/full/sql/queries/q03_contain_in_plant_holds.sql)은 현재 공장 안에 남은 대상에만 기록합니다. |
| 같은 측정 ID에 값이 다르면 어떻게 되나요? | [수집기](../kits/full/edge/edge_store_and_forward.py)가 신규·동일 재전송·충돌 수를 분리합니다. 원본은 보존하고 충돌은 SQLite에 격리합니다. |

**조회문은 일련번호로 출하를 연결한 제품만 셉니다.** 일련번호 없이 로트와 수량으로만 출하한 기록은 이 스키마에 적을 곳이 없으므로 출하 명세를 따로 확인하세요.

Full의 `parent_lot_id`는 **물리적으로 분할된 원료의 상위 로트**로 해석합니다. 분류 코드나 창고 소속을 나타낸다면 이 전제를 먼저 정리하세요. 분할과 시리얼 배정에는 유효 시각 열이 없어 영구 관계로 봅니다. 여러 입력과 출력을 갖는 혼합에는 아래 변환 이벤트를 씁니다.

```sql
-- 저장소 루트에서 시작한 psql 세션. 데모용 트랜잭션을 폐기합니다.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE mes_app_rw;
SET LOCAL app.plant_id = '10';
\set plant_id 10
\set supplier_lot_no 'SUP-LOT-99881'
\i kits/full/sql/queries/q09_lot_candidates.sql
\set supplier_code 'SUPA'
\set item_code 'RAW-SOLDER-01'
\i kits/full/sql/queries/q02_forward_recall.sql
\i kits/full/sql/queries/q08_shipment_membership.sql
\i kits/full/sql/queries/q03_contain_in_plant_holds.sql
\i kits/full/sql/queries/q03_contain_in_plant_holds.sql
ROLLBACK;
```

- 후보가 둘 이상이면 공급사와 품목 또는 `root_lot_id` 하나를 지정합니다. UUID만 입력할 때는 기존 psql 세션의 `supplier_lot_no`, `supplier_code`, `item_code`를 빈 문자열로 설정합니다. 범위가 모호하면 `21000`, 해당 로트가 보이지 않으면 `P0002`로 실패합니다.
- q02는 유효한 변환을 기준으로 과거에 한 번이라도 연결된 제품을 추적합니다. 네 번째 결과는 여러 경로로 도달한 완제품, 출하 매핑이 있는 제품, 출하 건, 고객과 확인된 배송지를 각각 중복 없이 셉니다. 상태, 출하 시각, 출하 매핑 중 하나라도 출하를 가리키면 보류 대상에서 제외하고 공정 진행도 차단합니다. 출하 근거가 있지만 상태가 다른 수량은 `stale_status_cnt`로 확인합니다. 통지 후보만 제공하며 외부 발송은 하지 않습니다.
- q08은 각 출하 헤더의 시각을 경로 전체에 적용합니다. 장착 시각은 포함하고 탈거 시각은 제외합니다. 출하 정각에 탈거된 부품의 과거 노출은 참이고 출하 당시 장착은 거짓입니다. 누락된 탈거 시각은 복원할 수 없습니다. 정정 전 지식 상태의 복원은 별도 문제입니다.
- q01의 `as_of`에 오프셋을 포함한 시각을 넣으면 같은 규칙으로 역추적합니다. 입력 유형과 ID를 구별해 순환 경로를 닫습니다. q01은 경로별 근거를 보여 주므로 합류 경로의 수량을 단순 합산하지 마세요.
- q03은 현재 장착 상태와 출하 매핑을 확인하고 공장 내 최상위 대상에 원료별 활성 보류를 만듭니다. 출하품, 폐기품, 현재 다른 제품에 들어 있는 중간품은 제외합니다. 새 보류와 출하의 현장 동시 제어는 출하 확정 트랜잭션에서도 확인하세요. 데모는 첫 실행에서 한 건, 두 번째에 0건입니다.
- Lite의 q01 기본 대상은 유효한 출하가 있거나 이후 사용 이력이 전혀 없는 시리얼입니다. 무효화된 조립만 있는 중간품을 자동으로 완제품으로 승격하지 않습니다. 실제 완제품 코드가 확정돼 있다면 `-v finished_part_no=품목코드`로 명시하세요. q02는 단계마다 처음 도달한 대상만 다음 단계에 넘겨 가장 짧은 깊이를 표시합니다. 경로가 매우 많은 구조는 조회 제한 시간과 실행 계획을 검토하세요. 시간 초과는 조회 실패로 처리해야 합니다.

## 수집기 재전송과 확인

생산자가 최초에 생성한 전역 고유 `meas_id`, UTC 오프셋이 포함된 `measured_at`을 재전송 때도 사용합니다. PostgreSQL은 공장·종류·원천 키로 수신 기록을 찾습니다. 측정값과 `JSONB` 내용까지 일치하는지 확인합니다. 원천이 여럿이면 공정 키에 원천을 포함하고 128자 이내로 관리합니다.

| 결과 | 의미와 현장 처리 |
|---|---|
| `inserted` | 이번에 새로 저장하고 확인했습니다. |
| `replayed` | 기존 행에서 같은 키, 시각과 내용이 확인됐습니다. |
| `quarantined` | 값, 시각, 원본 확인에 문제가 있어 원문을 SQLite `measurement_conflicts`에 보존했습니다. 현장 담당자가 사유와 원천 기록을 대조합니다. |
| 전송 오류 | 서버와 로컬 저장에 실패하면 미확인 행이 대기열에 남습니다. 서버 커밋 직후 중단된 경우 다음 전송이 기존 기록을 확인합니다. |

`flush_batch_report`가 세 수치를 제공합니다. 기존 `flush_batch_to_postgres`는 확인된 신규·재전송 수를 반환하며 격리가 있으면 `MeasurementConflict`를 발생시킵니다. 이미 대기 중인 ID와 내용이 다르면 `enqueue_local`도 충돌 원문을 저장하고 예외를 발생시킵니다. 동일한 로컬 대기열에는 전역 고유한 UUID를 사용하세요. 기존 원본, 격리 행과 백업은 접근을 제한하고 보존 기한을 정하세요.

공정 함수는 같은 요청에 `DUPLICATE_IGNORED`와 최초 실행 ID를, 같은 키의 다른 내용에는 `IDEMPOTENCY_CONFLICT`와 기존 실행 ID를 반환합니다. 충돌 시 새 키로 자동 재시도하지 마세요. 장기 보관으로 원본이 분리된 측정은 `ORIGINAL_UNAVAILABLE`로 격리합니다. `capacity`는 수신 기록이 장기 누적되는 비용을 포함합니다. 감사·EPCIS·로컬 격리 용량은 현장 자료로 별도 산정합니다.

## GS1과 설비 교정

- 지원 필드는 AI 01·10·11·17·21입니다. 체크 숫자, 길이, CSET 82, 중복과 실제 날짜를 검사합니다. 가변 길이 필드 다음에 다른 필드가 오면 그룹 구분자 ASCII 29를 포함해야 합니다. 단독 로트 스캔을 허용하므로 거래 품목 전체의 GS1 조합 규칙은 별도로 검증합니다.
- 재실행에는 `mes.parse_gs1_barcode(scan, reference_date)`로 기준일을 지정합니다. 한 인수 호출은 현재 날짜를 사용합니다. `DD=00`은 기존 말일 변환 규칙을 유지합니다.
- 작업의 처음부터 끝까지 하나의 교정 기록이 덮어야 합니다. 맞닿은 두 기록의 합집합만 작업 전체를 덮으면 거부합니다. 1밀리초 미만인 작업도 실제 종료 시각을 유지합니다. 시작과 종료가 같으면 닫힌 한 시점으로 봅니다. 공장과 설비를 함께 확인하며 기간 축소나 삭제도 검사합니다. [PostgreSQL 18 기간 외래 키](https://www.postgresql.org/docs/18/sql-createtable.html)로 옮길 때 이 정책 차이를 검토하세요.

## 매핑 전용 어댑터로 EPCIS 2.0 변환 이벤트 가져오기와 내보내기

Full은 [예시](../kits/full/examples/epcis/transformation.json), [정정](../kits/full/examples/epcis/correction.json), [현장 매핑](../kits/full/examples/epcis/bindings.json)을 제공합니다. 매핑에는 외부 클래스 URI별 로트 UUID와 인스턴스 URI별 시리얼 UUID를 명시합니다. 아래는 데모 DB에서 이벤트를 입력한 뒤 롤백하는 Python 예시입니다.

```python
from pathlib import Path
import psycopg

examples = Path("kits/full/examples/epcis")
bindings = (examples / "bindings.json").read_text("utf8")
with psycopg.connect(dbname="pgtrace_demo", host="127.0.0.1") as db:
    with db.transaction(force_rollback=True):
        db.execute("SET LOCAL ROLE mes_app_rw")
        db.execute("SET LOCAL app.plant_id = '10'")
        for filename in ("transformation.json", "correction.json"):
            document = (examples / filename).read_text("utf8")
            counts = db.execute(
                "SELECT * FROM trace.capture_transformations(10,%s::jsonb,%s::jsonb)",
                (document, bindings),
            ).fetchone()
            print(counts)
        exported = db.execute("SELECT trace.export_transformations(10)").fetchone()[0]
        print(len(exported["epcisBody"]["eventList"]))
```

예상 결과는 입력·재전송·정정 순으로 `(1, 0, 0)`, `(1, 0, 1)`이고 내보낸 이벤트는 2개입니다. 원문은 유지하고 정정 선언이 붙은 변환은 유효 계보에서 제외합니다. `SUP-LOT-99881`의 대상 완제품은 첫 입력 후 3개, 정정 후 2개입니다.

- 표준 컨텍스트의 EPCISDocument 2.0 중 양쪽 입력과 출력이 모두 있는 TransformationEvent만 지원합니다. 이벤트 ID와 명시한 시간대, 양수인 수량이 필요합니다. 단위가 없는 개수는 EA로 다룹니다. 단위 변환과 원료별 투입 비율의 추정은 하지 않습니다.
- 한 번에 1~1,000개 이벤트를 가져옵니다. 같은 transformationID를 여러 활성 이벤트로 나누는 표현, 원격 컨텍스트 해석, 다른 이벤트 유형과 저장소 REST API는 지원 범위 밖입니다. 내보내기는 공장별 이벤트 전체를 새 문서에 담으므로 대량 교환 시 수신 측 제한에 맞게 나누세요.
- 오류 선언이 참조하는 정정은 같은 공장에 있거나 같은 입력에 포함돼야 합니다. 누락·자기 참조·순환 참조, 기존 ID의 내용 변경과 기존 매핑 변경을 거부합니다. 이벤트 시각은 마이크로초까지 사용합니다.
- 외부 문서는 신뢰된 상위 시스템에서 [GS1 공식 스키마](https://github.com/gs1/EPCIS/blob/6f71468231838e424bb5dfa836e006e8dc69615c/EPCIS-JSON-Schema.json)와 현장별 필수 속성으로 검증하고, 요청 크기와 공장 접근 권한을 제한하세요. 수집 함수는 지원하는 하위 집합의 업무 조건을 확인합니다. 세션의 `app.plant_id` 값은 신뢰된 서비스가 인증한 공장에 한해 설정해야 합니다. 이 값만으로 호출자를 인증할 수는 없습니다.
