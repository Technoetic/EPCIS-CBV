# Lite 키트 안내 (PostgreSQL 17)

공장 한 곳에서 로트와 시리얼을 추적하는 작은 구성입니다. 이 폴더에서 명령을 실행합니다.

## 무엇이 들어 있나

| 경로 | 내용 |
|---|---|
| `sql/00_roles.sql` | 역할 세 개(`trace_owner`, `trace_writer`, `trace_reader`) |
| `sql/01_schema.sql` | 물품, 이벤트, 계보, 정정 테이블과 유효 이벤트 뷰 |
| `sql/02_demo_seed.sql` | 합성 시험 데이터. 운영 데이터베이스에는 넣지 않습니다 |
| `sql/queries/` | 로트에서 출하 찾기(q01), 시리얼에서 원자재 찾기(q02), 유효 출하(q03), 중복 없는 수집(q04) |
| `ops/` | `postgresql.conf`와 `pg_hba.conf`에 넣을 설정 예제 |

공장별 접근 제한과 감사 원장은 없습니다. 필요하면 Full 키트를 씁니다.

## 설치 순서

먼저 시험용 PostgreSQL 17에서 관리자 계정으로 실행합니다.

```sh
createdb trace_db
psql -X -v ON_ERROR_STOP=1 -d trace_db -f sql/00_roles.sql
psql -X -v ON_ERROR_STOP=1 -d trace_db -f sql/01_schema.sql
```

시험 데이터가 필요하면 빈 시험 데이터베이스에서만 다음을 실행합니다.

```sh
psql -X -v ON_ERROR_STOP=1 -d trace_db -f sql/02_demo_seed.sql
```

## 바꿀 값

| 찾을 글자 | 파일 | 바꿀 값 |
|---|---|---|
| `10.10.` | `ops/pg_hba.lite.conf`, `ops/postgresql.lite.conf` | 현장 서버와 접속 PC의 주소 |
| `trace_db` | `ops/pg_hba.lite.conf` | 데이터베이스 이름을 바꿨다면 그 이름 |
| `trace_lite` | `ops/postgresql.lite.conf` | pgBackRest 스탠자 이름 |

역할은 비밀번호 없이 만들어집니다. `psql`에서 `\password trace_writer`와 `\password trace_reader`로 정합니다. 비밀번호는 파일에 적지 않습니다.

## 확인하기

EPCIS & CBV 플러그인 폴더에서 정적 점검을 실행합니다. `<이 폴더>`는 이 안내가 있는 폴더입니다.

```sh
node scripts/epcis.cjs check --project "<이 폴더>" --profile lite --fail-on-finding
```

종료 코드는 0이 통과, 2가 지적 있음, 3이 다 확인하지 못함입니다. 시험 데이터를 넣었다면 다음 조회가 출하와 시리얼을 보여 줍니다.

```sh
psql -X -d trace_db -f sql/queries/q01_forward_lot.sql
```

## 새 버전으로 올리기

1. 새 버전을 같은 프로젝트의 다른 폴더에 만듭니다(`--out traceability-new`). `--force`는 고친 설정까지 덮어씁니다.
2. 두 폴더를 비교해 현장에서 바꾼 값을 옮깁니다. 처음 받은 파일의 SHA-256은 프로젝트 폴더의 `.pg-traceability/manifest-<만든 시각>.json`에 있습니다. 지금 파일의 SHA-256이 그 값과 다르면 현장에서 고친 파일입니다. `manifest.json`은 방금 만든 폴더의 목록입니다.
3. 데이터베이스는 파일을 바꿔도 그대로입니다. SQL이 바뀌었으면 백업에서 복구한 사본에서 먼저 시험합니다.
