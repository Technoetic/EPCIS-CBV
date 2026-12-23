# EPCIS & CBV 설치와 이전

v0.12.0 제품명은 [EPCIS & CBV](https://github.com/Technoetic/EPCIS-CBV)입니다. GS1 EPCIS 2.0과 CBV 2.0을 지원하는 Technoetic의 독립 플러그인입니다.

**v0.8.0 이하 사용자**는 같은 저장소에서 v0.12.0으로 플러그인을 갱신하세요. 기존 `epcis@epcis-local` ID와 `epcis` 명령은 유지됩니다. 설치 버전을 고정했다면 새 태그를 지정합니다. 새 세션에서 `cbv` 스킬을 선택하거나 새 버전의 루트에서 `node scripts/epcis.cjs cbv demo`를 실행합니다. DB 이전은 필요 없습니다. [일반 사건 검사](epcis.md#scope)와 [선택하는 CBV 검사](cbv.md)의 차이를 확인하세요.

**v0.10.0에서 `--receipt`로 발행한 영수증**은 v0.11.0부터 기본으로 거절됩니다. 원본 문서로 다시 발행하세요. [이전 영수증 다루기](cbv.md#receipt)

v0.9.0부터 CBV 검사를 사용하는 수집 경로에서 측정 유형과 단위 차원이 충돌하면 거부될 수 있습니다. 먼저 `node scripts/epcis.cjs cbv validate --profile compatible --file input.json`으로 기존 메시지의 `UnitMismatch`를 확인하세요. 센서 분석에서 공백을 넘던 창은 제외되며 기록 시점 조회의 보고서에는 관련 누락 근거가 표시됩니다.

**v0.3.1 이전 설치**에서 다음 항목은 v0.4.0에 바뀌었습니다.

| 항목 | v0.3.1까지 | v0.4.0부터 |
|---|---|---|
| 설치 ID | `pg-traceability` | `epcis` |
| Codex와 Claude Code 선택자 | `pg-traceability@pg-traceability-local` | `epcis@epcis-local` |
| 사건 추적 스킬 | `epcis` | `epcis` |
| 제조 스키마 점검 스킬 | `pg-traceability` | `traceability` |
| 명령 예시 | `node scripts/pg-trace.cjs epcis demo` | `node scripts/epcis.cjs demo` |

## 저장소와 설치

현재 저장소는 `Technoetic/EPCIS-CBV`입니다. 이전 주소 `Technoetic/epcis`와 `Technoetic/pg-traceability`는 새 주소로 연결됩니다. 기존 복제본의 폴더 이름과 `epcis@epcis-local`은 그대로 사용하세요.

`git remote -v`로 원격 저장소를 확인합니다. `origin`이 Technoetic의 이전 주소일 때만 다음 명령을 사용하세요. 개인 포크의 `origin`은 변경하지 마세요.

```sh
git remote set-url origin https://github.com/Technoetic/EPCIS-CBV.git
git fetch origin --tags
```

`pg-traceability` ID로 설치한 경우 호스트에서 새 플러그인을 한 번 등록합니다. 기존 설치를 그대로 갱신하면 새 ID가 자동으로 적용되지 않을 수 있습니다. 새 버전을 확인한 뒤 이전 등록을 정리하세요. 아래는 사용자 범위에서 설치한 경우입니다.

### Codex

```sh
codex plugin marketplace add Technoetic/EPCIS-CBV@v0.13.0
codex plugin add epcis@epcis-local
codex plugin list
```

새 세션에서 `$epcis:cbv`로 어휘 검사, `$epcis:epcis`로 R7 실습을 실행해 보세요. 이전 설치도 있는 경우 `codex plugin remove pg-traceability@pg-traceability-local`을 실행합니다. 이전 전용 마켓플레이스에 더 사용할 항목이 없으면 `codex plugin marketplace remove pg-traceability-local`로 정리할 수 있습니다.

### Claude Code

```sh
claude plugin marketplace add Technoetic/EPCIS-CBV
claude plugin install epcis@epcis-local
claude plugin list
```

`/epcis:cbv`로 발신·수신 규칙을 비교합니다. `/epcis:epcis`로 사건 이력을 추적하고 `/epcis:traceability`로 제조 스키마를 점검합니다. 기존 설치가 있으면 설치했던 범위에서 `claude plugin uninstall pg-traceability@pg-traceability-local`로 정리합니다.

### Antigravity CLI

새 [ZIP](https://github.com/Technoetic/EPCIS-CBV/releases/download/v0.12.0/epcis-0.12.0.zip)을 풀고 플러그인 루트에서 `agy plugin install .`과 `agy plugin list`를 실행합니다. 이전 ID가 함께 보이면 `agy plugin disable pg-traceability`로 비활성화합니다.

<a id="cli"></a>

## CLI

저장소 또는 ZIP 루트에서 Node.js 22.16 이상으로 실행합니다. 호스트 플러그인 설치와 셸 명령 등록은 별개입니다.

```sh
node scripts/epcis.cjs --version
node scripts/epcis.cjs cbv lookup shipping
node scripts/epcis.cjs demo
node scripts/epcis.cjs check --project kits/full --profile full --fail-on-finding
```

셸에서 짧은 `epcis` 명령을 쓰려면 이 루트에서 `npm install --global .`을 실행할 수 있습니다. 로컬 폴더를 참조하므로 폴더를 유지하고 npm의 전역 실행 경로가 PATH에 있는지 확인합니다. 같은 이름의 기존 명령이 있는 경우에는 위의 Node.js 실행 방법을 사용하세요. 공개 npm 레지스트리에서 동명의 패키지를 받을 필요가 없습니다.

```sh
epcis --version
epcis cbv demo
epcis demo
epcis trace --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7
```

## 호환성

- 기존 `scripts/pg-trace.cjs` 진입점과 `scripts/install.cjs --skill pg-traceability` 인자를 계속 처리합니다. 새 자동화에는 `scripts/epcis.cjs`와 `--skill traceability`를 사용하세요.
- 기존 검증 도구의 `pg-traceability/…` JSON 스키마 식별자, `.pg-traceability/manifest.json`, `PGTRACE_*` 환경 변수와 공장별 SQL 인터페이스는 유지합니다.
- Full v0.3.x·v0.4.0과 Lite는 개명을 위한 DB 변경이 없습니다. 독립 복사한 Full 키트는 사용자 수정 사항과 `kits/full/epcis/` 코드와 `kits/full/examples/cbv/` 예제를 비교해 필요한 파일만 갱신합니다. v0.1.0·v0.2.0은 [버전별 DB 이전 안내](epcis.md#upgrade)를 따릅니다.
- 이전 버전을 재현하려면 [v0.3.1](https://github.com/Technoetic/EPCIS-CBV/releases/tag/v0.3.1)을 별도 폴더에 풉니다. 설치 ID 전환으로 DB를 다시 초기화할 필요가 없습니다.
