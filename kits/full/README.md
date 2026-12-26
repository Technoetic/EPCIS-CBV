# Full 키트 안내 (PostgreSQL 17)

여러 공장의 제조 이력 데이터베이스를 만드는 SQL, 운영 설정, 수집기입니다. 이 폴더에서 명령을 실행합니다.

## 무엇이 들어 있나

| 경로 | 내용 |
|---|---|
| `install.sql` | 빈 데이터베이스에 전체 구조를 만드는 설치 파일 |
| `sql/` | 역할, 테이블, 파티션, 함수, 감사 원장, 공장별 접근 제한. 번호 순서로 실행됩니다 |
| `sql/queries/` | 역추적(q01), 리콜 범위(q02), 보류(q03), 부품 교체(q04), 감사 점검(q06) 등 조회 예제 |
| `sql/07_demo_seed.sql` | 합성 시험 데이터. 운영 데이터베이스에는 넣지 않습니다 |
| `migrations/` | 예전 버전에서 올리는 스크립트 |
| `ops/` | PostgreSQL, Patroni, PgBouncer, HAProxy, Keepalived, pgBackRest, 모니터링 설정 예제 |
| `edge/` | 현장 수집기(Python). 끊겨도 SQLite에 모았다가 보냅니다 |
| `epcis/`, `examples/` | EPCIS 이벤트 도구와 합성 예제 |

## 설치 순서

먼저 시험용 PostgreSQL 17에서 해 봅니다. 확장 `btree_gist`, `pgcrypto`, `pg_stat_statements`, `pgstattuple`이 필요합니다.

```sh
createdb mes_traceability
psql -X -v ON_ERROR_STOP=1 -d mes_traceability -f install.sql
```

`install.sql`은 관리자 계정으로 한 번만 실행합니다. 중간에 실패하면 전부 취소됩니다.

시험 데이터가 필요하면 빈 시험 데이터베이스에서만 다음을 실행합니다.

```sh
psql -X -v ON_ERROR_STOP=1 -d mes_traceability -f sql/07_demo_seed.sql
```

월별 파티션은 2026년 10월부터 2027년 3월까지만 만들어집니다. 그 뒤의 달은 `sql/02_partitions_native.sql`의 날짜를 고쳐 미리 만들고, 만든 뒤 `sql/05_rls_and_grants.sql`과 `sql/06_autovacuum.sql`을 다시 실행합니다. `pg_partman`을 쓰려면 `sql/02_partitions_partman.sql`을 네이티브 파일 대신 사용합니다. 둘을 함께 쓰지 않습니다.

## 바꿀 값

| 찾을 글자 | 파일 | 바꿀 값 |
|---|---|---|
| `REPLACE_WITH_` | `ops/patroni.yml`, `ops/pgbackrest-repo.conf` | 비밀번호와 저장소 키. 비밀 관리 도구로 넣고 저장소에 커밋하지 않습니다 |
| `auth_pass` | `ops/keepalived.conf` | 8자 이내의 새 값. `#`과 `!`는 쓰지 않습니다 |
| `10.10.20.` | `ops/` 전체 | 현장 서버 주소 |
| `mes_traceability` | `ops/` 전체 | 데이터베이스 이름을 바꿨다면 그 이름 |

역할(`mes_app_rw`, `edge_ingest_rw`, `qa_recall_ro` 등)은 비밀번호 없이 만들어집니다. `psql`에서 `\password mes_app_rw`처럼 정합니다. 수집기의 접속 정보는 환경 변수 `EDGE_PG_DSN`으로 줍니다.

남은 자리 표시를 찾습니다.

```sh
grep -rn "REPLACE_WITH_" ops
```

## 확인하기

EPCIS & CBV 플러그인 폴더에서 정적 점검을 실행합니다. `<이 폴더>`는 이 안내가 있는 폴더입니다.

```sh
node scripts/epcis.cjs check --project "<이 폴더>" --profile full --fail-on-finding
```

종료 코드는 0이 통과, 2가 지적 있음, 3이 다 확인하지 못함입니다. 이 점검은 파일만 읽습니다. 설치된 데이터베이스는 다음 조회로 확인합니다. 두 결과 모두 0행이어야 합니다.

```sh
psql -X -d mes_traceability -f sql/queries/q06_audit_integrity_verify.sql
```

## 새 버전으로 올리기

1. 새 버전을 같은 프로젝트의 다른 폴더에 만듭니다(`--out traceability-new`). `--force`는 고친 설정까지 덮어씁니다.
2. 두 폴더를 비교해 현장에서 바꾼 값을 옮깁니다. 처음 받은 파일의 SHA-256은 프로젝트 폴더의 `.pg-traceability/manifest-<만든 시각>.json`에 있습니다. 지금 파일의 SHA-256이 그 값과 다르면 현장에서 고친 파일입니다. `manifest.json`은 방금 만든 폴더의 목록입니다.
3. 데이터베이스는 파일을 바꿔도 그대로입니다. 맞는 `migrations/` 스크립트를 백업에서 복구한 사본에 먼저 실행합니다.
