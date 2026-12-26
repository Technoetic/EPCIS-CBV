# EPCIS & CBV 설치와 이전

이 문서는 플러그인을 설치하고, 새 버전으로 올리고, 지우는 방법과 옛 이름 `pg-traceability`에서 옮기는 방법을 설명합니다. 현재 버전은 [v0.15.0](releases/v0.15.0.md)입니다.

| 지금 상태 | 볼 곳 |
|---|---|
| 처음 설치 | [설치](#hosts) |
| `epcis`를 이미 설치함 | [새 버전으로 올리기](#update) |
| 그만 쓰고 싶음 | [지우기](#remove) |
| `pg-traceability`로 설치함(v0.3.1 이전) | [옛 이름에서 옮기기](#old-name) |
| 플러그인 없이 명령만 쓰고 싶음 | [CLI](#cli) |

플러그인을 설치하거나 올려도 데이터베이스는 바뀌지 않습니다.

<a id="hosts"></a>

## 설치

사용자 계정 전체에 설치하는 명령입니다. 설치한 뒤에는 **새 세션**을 열어야 스킬이 보입니다.

### Claude Code

```text
claude plugin marketplace add Technoetic/EPCIS-CBV
claude plugin install epcis@epcis-local
claude plugin list
```

`/epcis:cbv`는 어휘 검사, `/epcis:epcis`는 이력 추적, `/epcis:traceability`는 데이터베이스 점검입니다.

### Codex

```text
codex plugin marketplace add Technoetic/EPCIS-CBV@v0.15.0
codex plugin add epcis@epcis-local
codex plugin list
```

스킬 이름은 `$epcis:cbv`, `$epcis:epcis`, `$epcis:traceability`입니다.

### Antigravity CLI

[epcis-0.15.0.zip](https://github.com/Technoetic/EPCIS-CBV/releases/download/v0.15.0/epcis-0.15.0.zip)을 풀고 그 폴더에서 실행합니다. 저장소를 복제한 폴더도 됩니다.

```text
agy plugin install .
agy plugin list
```

<a id="update"></a>

## 새 버전으로 올리기

[버전별로 달라진 점](whats-new.md)에서 결과가 달라지는 항목을 먼저 확인하세요. 올린 뒤 새 세션을 엽니다.

**Claude Code**

```text
claude plugin marketplace update epcis-local
claude plugin update epcis@epcis-local
```

**Codex**는 등록할 때 적은 버전 번호에 묶여 있습니다. 목록을 지우고 새 번호로 다시 등록합니다.

```text
codex plugin marketplace remove epcis-local
codex plugin marketplace add Technoetic/EPCIS-CBV@v0.15.0
codex plugin add epcis@epcis-local
```

**Antigravity CLI**는 새 ZIP을 새 폴더에 풀고 `agy plugin install .`을 다시 실행합니다. 이미 설치돼 있어 거절되면 앱을 닫고 다시 시도하세요.

**저장소를 복제해 쓴다면** 새 태그를 받아 옮깁니다. 직접 고친 파일이 있으면 먼저 보관하세요.

```text
git fetch origin --tags
git checkout v0.15.0
```

### 옛 버전에서 올릴 때 달라지는 결과

**v0.14.1 이하**에서 올리면 다음이 달라집니다. 나머지는 [v0.15.0 안내](releases/v0.15.0.md)에 있습니다.

- 추적(`trace`)에서 출하가 전보다 많이 나올 수 있습니다. 놓치던 출하 기록을 이제 셉니다. 지난 회수 조사는 원본 문서로 다시 돌려 보세요.
- 저장한 `blastRadius`, `weightedBlastRadius` 결과와 판정도 다시 계산하세요. `judgmentStaleness`는 옛 판정에 `lineage-calculation-changed`를 표시합니다. 결과를 읽는 프로그램은 `schema`가 `2.0`으로 바뀐 것과 `massBalance[].eventIDs`를 확인하세요.
- `hash`가 옛 버전으로 만든 사건 ID를 `mismatch`로 표시할 수 있습니다. 확장 필드가 든 사건의 계산이 표준과 달랐습니다. 내용이 바뀐 것이 아니니 다시 계산해 바꾸세요.
- `dte mask`, `--mask`, `judgmentProfile --profile strict`는 비밀값이 없으면 멈춥니다. `epcis dte secret --out <새 파일>`로 만들어 `--secret-file`로 주세요. **옛 버전으로 가려서 이미 보낸 파일에는 원래 값이 남아 있을 수 있습니다.**
- `authenticated`를 보던 자동화는 `--key-owner`를 더해야 합니다. 없으면 서명이 맞아도 `false`입니다.
- 옛 버전으로 만든 검증 기록(receipt)은 `verifyReceipt`에서 `code`가 다르다고 나오고 종료 코드 2입니다. 원본이 바뀐 것이 아니라 검사 코드가 바뀐 것입니다. `--file`로 원본을 주었을 때 `checks.verdict`가 `reproduced`이면 판정은 그대로입니다. 계속 쓸 기록은 새로 발행하세요.
- 종료 코드를 보는 자동화는 [달라진 종료 코드](releases/v0.15.0.md#exit-codes)를 확인하세요. 기간이 지난 봉투에 `dte verify`를 쓰면 0이 아니라 2가 나오고, `check`는 다 확인하지 못하면 3으로 끝납니다. 보는 곳이 늘어서 전에 통과하던 프로젝트에 지적이 새로 나올 수도 있습니다.

그 전 버전에서 바뀐 것도 있습니다.

- **v0.12.0**에서 저장한 `weightedBlastRadius` 결과와 판정은 원본으로 다시 계산하세요. 포장을 원료 이동으로 잘못 계산한 버전입니다.
- **v0.10.0**에서 `--receipt`로 만든 검증 기록(receipt)은 기본으로 거절됩니다. 원본 문서로 다시 발행하세요. [이전 검증 기록 다루기](cbv.md#receipt)
- **v0.8.0 이하**에서 올리면 CBV 검사가 측정 유형과 맞지 않는 단위를 거부할 수 있습니다. 먼저 `cbv validate --profile compatible`로 기존 파일의 `UnitMismatch`를 확인하세요.

<a id="remove"></a>

## 지우기

플러그인을 지운 뒤, 설치 출처로 등록한 목록(마켓플레이스)도 지웁니다.

**Claude Code**

```text
claude plugin uninstall epcis@epcis-local
claude plugin marketplace remove epcis-local
```

프로젝트 범위로 설치했다면 그 폴더에서 첫 명령에 `--scope project`를 붙입니다.

**Codex**

```text
codex plugin remove epcis@epcis-local
codex plugin marketplace remove epcis-local
```

**Antigravity CLI**는 다음 명령으로 끕니다. 지우는 명령은 설치된 버전의 `agy plugin --help`에서 확인하세요.

```text
agy plugin disable epcis
```

`npm install --global .`로 짧은 명령을 등록했다면 `npm uninstall --global epcis`로 뺍니다. 프로젝트에 복사한 키트와 데이터베이스는 남습니다. 복사한 파일의 목록은 그 프로젝트의 `.pg-traceability/` 폴더에 있습니다.

<a id="cli"></a>

## CLI

플러그인을 등록하지 않아도 저장소나 ZIP을 푼 폴더에서 Node.js 22.16 이상으로 실행할 수 있습니다.

```sh
node scripts/epcis.cjs --version
node scripts/epcis.cjs cbv lookup shipping
node scripts/epcis.cjs demo
node scripts/epcis.cjs check --project kits/full --profile full --fail-on-finding
```

짧은 `epcis` 명령을 쓰려면 이 폴더에서 `npm install --global .`을 실행합니다. 폴더를 가리키는 연결만 만들므로 폴더를 지우지 마세요. 공개 npm 저장소에는 이 도구를 올리지 않았습니다. `npm install epcis`로 받지 마세요.

```text
epcis --version
epcis demo
```

<a id="old-name"></a>

## 옛 이름 `pg-traceability`에서 옮기기

v0.4.0에서 이름이 바뀌었습니다.

| 항목 | v0.3.1까지 | v0.4.0부터 |
|---|---|---|
| 설치 ID | `pg-traceability` | `epcis` |
| Codex와 Claude Code 선택자 | `pg-traceability@pg-traceability-local` | `epcis@epcis-local` |
| 제조 스키마 점검 스킬 | `pg-traceability` | `traceability` |
| 명령 예시 | `node scripts/pg-trace.cjs epcis demo` | `node scripts/epcis.cjs demo` |

옛 ID를 갱신해도 새 ID로 바뀌지 않습니다. [새로 설치](#hosts)하고 동작을 확인한 뒤 옛 등록을 지우세요.

| 호스트 | 옛 등록 지우기 |
|---|---|
| Claude Code | `claude plugin uninstall pg-traceability@pg-traceability-local` |
| Codex | `codex plugin remove pg-traceability@pg-traceability-local`, 다른 플러그인이 없으면 `codex plugin marketplace remove pg-traceability-local` |
| Antigravity CLI | `agy plugin disable pg-traceability` |

### 복제한 저장소의 주소

옛 주소 `Technoetic/epcis`와 `Technoetic/pg-traceability`는 새 주소로 연결됩니다. `git remote -v`로 확인해 `origin`이 옛 주소일 때만 바꿉니다. 개인 포크의 `origin`은 바꾸지 마세요.

```text
git remote set-url origin https://github.com/Technoetic/EPCIS-CBV.git
git fetch origin --tags
```

### 출력에 옛 이름이 남아 있는 이유

이미 저장된 결과와 자동화가 깨지지 않도록 다음 이름은 바꾸지 않았습니다. 잘못 설치된 것이 아닙니다.

| 남아 있는 이름 | 어디에 보이나 |
|---|---|
| `pg-traceability/epcis/2.0` 같은 값 | `validate`의 `profile`, `check`와 `scaffold`의 `schema` |
| `.pg-traceability/` 폴더 | 키트를 복사한 프로젝트 |
| `PGTRACE_…` 환경 변수 | 로컬 HTTP와 데이터베이스 시험 |
| `scripts/pg-trace.cjs`, `--skill pg-traceability` | 옛 명령을 쓰는 자동화. 새로 만들 때는 `scripts/epcis.cjs`와 `--skill traceability`를 쓰세요. |

### 데이터베이스

Full v0.3.x 이후와 Lite는 이름 변경 때문에 할 일이 없습니다. Full v0.1.0과 v0.2.0은 [버전별 DB 이전 안내](epcis.md#upgrade)를 따릅니다. 프로젝트에 복사해 고친 키트는 새 폴더에 다시 복사해 차이를 비교한 뒤 필요한 파일만 옮기세요.
