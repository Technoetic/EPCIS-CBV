'use strict';

// 24 deterministic PostgreSQL 17 manufacturing traceability controls across 6 categories.
// Every control corresponds to an execution-verified or primary-doc-verified failure mode.

const CATEGORIES = Object.freeze([
  { id: 'pg17-core', label: 'PostgreSQL 17 코어·튜닝·접속 보안', range: ['T01', 'T04'] },
  { id: 'schema-part', label: '스키마·교정 제약·파티셔닝', range: ['T05', 'T08'] },
  { id: 'genealogy-gs1', label: '계보 재귀·리콜·인터락·GS1', range: ['T09', 'T12'] },
  { id: 'edge-ingest', label: '엣지 Store-and-Forward·배치 적재', range: ['T13', 'T15'] },
  { id: 'audit-rls', label: 'ALCOA+ 감사 원장·다중 공장 RLS', range: ['T16', 'T19'] },
  { id: 'ha-ops', label: 'HA·풀링·백업·모니터링', range: ['T20', 'T24'] },
]);

const CONTROL_DEFS = Object.freeze([
  {
    id: 'T01',
    category: 'pg17-core',
    severity: 'blocking',
    title: 'PostgreSQL 17 파라미터·SQL 호환성 (폐기 항목 및 PG 18 전용 구문 차단)',
    remediation: 'PG 16/17 제거 파라미터(vacuum_defer_cleanup_age, old_snapshot_threshold)와 PG 18 전용 구문/파라미터(io_method, io_workers, io_max_concurrency, pg_aios, WITHOUT OVERLAPS, PERIOD FK, RETURNING WITH OLD/NEW, pg_stat_checkpointer.num_done/slru_written)를 PG 17 호환 구현으로 교체하세요.',
  },
  {
    id: 'T02',
    category: 'pg17-core',
    severity: 'major',
    title: '역할별 타임아웃 분리 및 OLTP JIT·UTC 고정',
    remediation: 'statement_timeout·lock_timeout·transaction_timeout은 postgresql.conf 전역 대신 ALTER ROLE ... SET으로 분리하고 jit = off, timezone = UTC를 유지하세요.',
  },
  {
    id: 'T03',
    category: 'pg17-core',
    severity: 'blocking',
    title: 'TLS 강제(hostssl) 및 SCRAM-SHA-256 인증 (md5·trust·0.0.0.0/0 금지)',
    remediation: 'pg_hba.conf에서 md5·trust·0.0.0.0/0·비암호화 host 규칙을 제거하고 사설 대역 hostssl + scram-sha-256만 허용하세요.',
  },
  {
    id: 'T04',
    category: 'pg17-core',
    severity: 'major',
    title: '로컬 Exporter 접속 규칙·HugePages 조회 명령·XFS 마운트 옵션 정합성',
    remediation: 'postgres_exporter 로컬 접속용 127.0.0.1/32 hostssl 규칙을 추가하고, 기동 서버에는 SHOW shared_memory_size_in_huge_pages를 사용하며 XFS nobarrier 옵션을 쓰지 마세요.',
  },
  {
    id: 'T05',
    category: 'schema-part',
    severity: 'blocking',
    title: '파티션 자식 사전 생성 및 잎 파티션 단위 Autovacuum 적용',
    remediation: '파티션 부모(operation_executions, test_measurements)에 직접 ALTER TABLE ... SET (autovacuum_...)을 실행하지 말고 pg_partition_tree() 잎 파티션에 적용하며, 첫 INSERT 전에 자식 파티션(_pYYYYMMDD + DEFAULT)을 생성하세요.',
  },
  {
    id: 'T06',
    category: 'schema-part',
    severity: 'major',
    title: 'pg_partman 5.x 문법·출력 열·전체 잎 파티션 무중단 인덱스 부착',
    remediation: "pg_partman 5.x에서는 p_type => 'range', p_interval => '1 month', partition_schemaname/partition_tablename 열, _pYYYYMMDD 파티션 이름을 사용하고 모든 잎 파티션(DEFAULT 포함)에 인덱스를 부착해 indisvalid = true를 확인하세요.",
  },
  {
    id: 'T07',
    category: 'schema-part',
    severity: 'major',
    title: '설비 교정 기간 비중복 제약·이중 장착 차단·TimescaleDB 2.23+ 정책 정합성',
    remediation: 'PG 17에서는 btree_gist EXCLUDE USING gist + 교정 검증 트리거로 유효기간을 강제하고, uq_gen_single_mounted_child 부분 고유 인덱스를 유지하며, TimescaleDB 2.23+에서는 중복 add_compression_policy 호출을 피하세요.',
  },
  {
    id: 'T08',
    category: 'schema-part',
    severity: 'minor',
    title: '출하처·고객 리콜 매핑(Full) 또는 추가 전용 정정 뷰·기본 권한(Lite)',
    remediation: 'Full 프로파일에는 mes.shipments/mes.shipment_units를, Lite 프로파일에는 trace.event_correction·trace.v_effective_event·ALTER DEFAULT PRIVILEGES를 포함하세요.',
  },
  {
    id: 'T09',
    category: 'genealogy-gs1',
    severity: 'blocking',
    title: '계보 순환 방지, 고정 깊이 제한 및 다중 앵커 검사',
    remediation: '모든 WITH RECURSIVE 계보 쿼리에 CYCLE 절을 선언하고, 복수 앵커 UNION ALL은 FROM (...) 하위 질의로 감싼 뒤 UNION ALL로 재귀 항과 결합하며 SEARCH DEPTH FIRST와 CYCLE을 중복 선언하지 마세요.',
  },
  {
    id: 'T10',
    category: 'genealogy-gs1',
    severity: 'blocking',
    title: '재작업 부품 교체 시 탈거 존재 여부(WHERE EXISTS) 원자적 가드',
    remediation: '재작업 교체 CTE의 재장착 INSERT는 반드시 SELECT ... WHERE EXISTS (SELECT 1 FROM unmounted)로 가드해 탈거 0건 시 중복 장착을 차단하세요.',
  },
  {
    id: 'T11',
    category: 'genealogy-gs1',
    severity: 'blocking',
    title: '트랜잭션 범위 어드바이저리 락 및 양수 시리얼 블록 크기 검증',
    remediation: '커넥션 풀 누수를 막기 위해 pg_advisory_lock 대신 pg_advisory_xact_lock을 사용하고, allocate_serial_block에 p_block_size > 0 검증을 넣으세요.',
  },
  {
    id: 'T12',
    category: 'genealogy-gs1',
    severity: 'major',
    title: 'GS1 체크 숫자·길이·중복·날짜 검사 및 Lite 수집 계정 잠금',
    remediation: "GS1 날짜는 to_date(..., 'YYMMDD') 대신 mes.gs1_yymmdd_to_date()로 말일(DD=00)을 처리하고, UPDATE 권한 없는 Lite trace_writer에서는 SELECT ... FOR UPDATE 대신 pg_advisory_xact_lock을 사용하세요.",
  },
  {
    id: 'T13',
    category: 'edge-ingest',
    severity: 'blocking',
    title: '엣지 워커 트랜잭션 공장 컨텍스트 바인딩 (set_config 사용)',
    remediation: "psycopg 3/pg에서 SET LOCAL app.plant_id = %s/$1은 구문 오류로 실패하므로 SELECT set_config('app.plant_id', %s, true)를 사용하세요.",
  },
  {
    id: 'T14',
    category: 'edge-ingest',
    severity: 'major',
    title: '엣지 SQLite WAL 버퍼 내구성·동시성·디렉터리 자동 생성',
    remediation: 'SQLite 엣지 버퍼는 os.makedirs 후 PRAGMA journal_mode = WAL, busy_timeout, BEGIN IMMEDIATE 트랜잭션으로 동시 쓰기 SQLITE_BUSY를 방지하세요.',
  },
  {
    id: 'T15',
    category: 'edge-ingest',
    severity: 'blocking',
    title: '엣지 DB 접속 설정, COPY 재전송 검증과 충돌 보존',
    remediation: 'PG 접속에 connect_timeout을 지정하고 자격증명은 환경 변수/비밀 저장소로 분리하며 TEMP 스테이징 병합에 ON CONFLICT ... DO NOTHING을 유지하세요.',
  },
  {
    id: 'T16',
    category: 'audit-rls',
    severity: 'blocking',
    title: '전 공장 테이블·잎 파티션 완전 RLS + FORCE + NULLIF 빈 문자열 가드',
    remediation: 'plant_id를 가진 모든 테이블과 파티션 자식에 ENABLE/FORCE ROW LEVEL SECURITY와 NULLIF(current_setting(\'app.plant_id\', true), \'\')::smallint 정책을 적용하고 자식 직접 권한을 회수하세요.',
  },
  {
    id: 'T17',
    category: 'audit-rls',
    severity: 'blocking',
    title: '감사 원장 읽기 전용 공장 격리(FORCE RLS 금지로 트리거 기록 보장)',
    remediation: 'audit.trace_events·audit.chain_heads에는 SELECT 전용 공장 RLS를 걸되 FORCE ROW LEVEL SECURITY는 걸지 않아 SECURITY DEFINER 트리거가 정상 기록되도록 유지하세요.',
  },
  {
    id: 'T18',
    category: 'audit-rls',
    severity: 'blocking',
    title: 'SECURITY DEFINER 트리거 함수 PUBLIC 실행 회수 및 안전한 search_path',
    remediation: '감사·교정 SECURITY DEFINER 함수는 SET search_path = pg_catalog, pg_temp로 고정하고 REVOKE EXECUTE ... FROM PUBLIC으로 임시 테이블 트리거 주입을 차단하세요.',
  },
  {
    id: 'T19',
    category: 'audit-rls',
    severity: 'major',
    title: '감사 원장 Append-Only 차단 트리거 및 꼬리 절단·순번 공백 무결성 점검',
    remediation: 'UPDATE/DELETE/TRUNCATE 차단 트리거를 유지하고, 일일 무결성 검증에 audit.chain_heads와 audit.trace_events의 꼬리(last_seq/last_hash) 대조를 포함하세요.',
  },
  {
    id: 'T20',
    category: 'ha-ops',
    severity: 'blocking',
    title: 'PgBouncer 1.26.1+ 보안 기준·트랜잭션 풀 정리·user_lookup 만료/슈퍼유저 차단',
    remediation: 'PgBouncer는 CVE-2026-107350이 수정된 1.26.1 이상을 사용하고, transaction 모드에서 불필요한 server_reset_query를 제거하며, user_lookup에서 NOT rolsuper 및 rolvaliduntil 만료 검사를 강제하세요.',
  },
  {
    id: 'T21',
    category: 'ha-ops',
    severity: 'blocking',
    title: 'Patroni DCS TLS 파라미터·지속 관리 pg_hba·분리 WAL 경로 보존',
    remediation: 'patroni.yml에서 ssl 파라미터를 bootstrap.dcs.postgresql.parameters에, 접속 규칙을 postgresql.pg_hba에 두고, basebackup에 waldir을 명시하세요.',
  },
  {
    id: 'T22',
    category: 'ha-ops',
    severity: 'major',
    title: 'Keepalived 8자 암호 제한 및 pgBackRest 호스트 분리·28일 PITR 보존·압축 표기',
    remediation: 'Keepalived auth_pass는 8자 이내(#/! 제외)로 설정하고, pgBackRest는 compress-type=zst, 28일 PITR용 repo1-retention-full=5, --archive-mode=off, DB 노드와 백업 호스트 설정 분리를 지키세요.',
  },
  {
    id: 'T23',
    category: 'ha-ops',
    severity: 'major',
    title: 'postgres_exporter CLI 플래그 전환 및 datasource.uri 스킴 제거',
    remediation: '폐기 예정인 PG_EXPORTER_*/DATA_SOURCE_URI 환경 변수 대신 --datasource.uri="host:port/db?..."(postgresql:// 제외) CLI 플래그를 사용하세요.',
  },
  {
    id: 'T24',
    category: 'ha-ops',
    severity: 'major',
    title: 'Prometheus 복제 지연 지표명 및 비활성 슬롯 on (instance) 레이블 결합',
    remediation: 'pg_replication_lag 대신 pg_replication_lag_seconds를 사용하고, pg_replication_slots_active와 pg_replication_is_replica 결합 시 and on (instance)를 명시하세요.',
  },
]);

function stripSqlComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--[^\n]*/g, '');
}

function stripHashComments(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)#.*$/, ''))
    .join('\n');
}

// Whitelist the two finite-key projections used by the kits. UNION alone is
// insufficient: a depth counter, path or generated key can grow without bound.
function finiteReachability(chunk) {
  const query = chunk.split(';', 1)[0].replace(/'(?:''|[^'])*'/g, "''");
  const head = query.match(/^WITH\s+RECURSIVE\s+(\w+)\s*\(([^)]+)\)\s+AS\s*\(/i);
  if (!head || (query.match(/\bUNION\b/gi) || []).length !== 1) return false;
  const body = query.slice(head[0].length);
  const match = body.match(/\bUNION\s+(?:DISTINCT\s+)?SELECT\s+([\w.,\s]+?)\s+FROM\s+(\w+)\s+\w+\s+JOIN\s+trace\.(genealogy_edge|flow_edges|epcis_corrections)\s+(\w+)\s+ON\b/i);
  if (!match || head[1].toLowerCase() !== match[2].toLowerCase()) return false;
  const fields = match[1].toLowerCase().replace(/\s+/g, '');
  const alias = match[4].toLowerCase();
  if (match[3].toLowerCase() === 'epcis_corrections') {
    return !head[2].includes(',') && fields === alias + '.corrective_id';
  }
  if (match[3].toLowerCase() === 'flow_edges') {
    return fields === alias + '.dst_type,' + alias + '.dst_id' && head[2].split(',').length === 2;
  }
  return !head[2].includes(',') && [alias + '.input_object_id', alias + '.output_object_id'].includes(fields);
}

function findLineMatches(text, regex) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const flags = regex.flags.replace('g', '');
    const re = new RegExp(regex.source, flags);
    if (re.test(lines[i])) {
      out.push({ line: i + 1, snippet: lines[i].trim().slice(0, 140) });
    }
  }
  return out;
}

function detectProfile(files, requestedProfile) {
  if (requestedProfile === 'full' || requestedProfile === 'lite') return requestedProfile;
  const allSql = files
    .filter((f) => f.kind === 'sql')
    .map((f) => f.text)
    .join('\n');
  const hasFull =
    /mes\.serialized_units|trace\.operation_executions|trace\.unit_genealogy|audit\.trace_events/i.test(allSql);
  const hasLite =
    /trace\.trace_object|trace\.trace_event|trace\.genealogy_edge/i.test(allSql);
  if (hasFull && !hasLite) return 'full';
  if (hasLite && !hasFull) return 'lite';
  if (hasFull && hasLite) return 'mixed';
  return 'unknown';
}

function makeControlResult(def) {
  return {
    id: def.id,
    category: def.category,
    severity: def.severity,
    title: def.title,
    status: 'not_applicable',
    findings: [],
    evidence: [],
    remediation: def.remediation,
  };
}

function evaluateControls(workspace, { profile = 'auto' } = {}) {
  const detectedProfile = detectProfile(workspace.files, profile);
  const results = new Map(CONTROL_DEFS.map((d) => [d.id, makeControlResult(d)]));

  const sqlFiles = workspace.files.filter((f) => f.kind === 'sql');
  const pyFiles = workspace.files.filter((f) => f.kind === 'python');
  const pgConfFiles = workspace.files.filter((f) => f.kind === 'pg_conf');
  const hbaFiles = workspace.files.filter((f) => f.kind === 'pg_hba');
  const patroniFiles = workspace.files.filter((f) => f.kind === 'patroni');
  const pgbouncerFiles = workspace.files.filter((f) => f.kind === 'pgbouncer');
  const pgbackrestFiles = workspace.files.filter((f) => f.kind === 'pgbackrest');
  const keepalivedFiles = workspace.files.filter((f) => f.kind === 'keepalived');
  const systemdFiles = workspace.files.filter((f) => f.kind === 'systemd');
  const promFiles = workspace.files.filter((f) => f.kind === 'prometheus');
  const shellFiles = workspace.files.filter((f) => f.kind === 'shell');
  const dockerFiles = workspace.files.filter((f) => f.kind === 'docker');

  const allSqlCode = sqlFiles.map((f) => stripSqlComments(f.text)).join('\n');

  function addFinding(id, file, line, message) {
    const r = results.get(id);
    r.status = 'fail';
    r.findings.push({ file, line, message });
  }

  function markPass(id, detail) {
    const r = results.get(id);
    if (r.status !== 'fail') r.status = 'pass';
    if (detail) r.evidence.push(detail);
  }

  // --- T01: PG 17 compatibility (removed PG 16/17 params + PG 18-only features) ---
  const t01Targets = [...pgConfFiles, ...sqlFiles, ...patroniFiles];
  if (t01Targets.length) {
    markPass('T01', `Inspected ${t01Targets.length} SQL/PostgreSQL config file(s) for PG 17 compatibility`);
    for (const f of [...pgConfFiles, ...patroniFiles]) {
      const clean = stripHashComments(f.text);
      for (const hit of findLineMatches(clean, /\b(vacuum_defer_cleanup_age|old_snapshot_threshold)\b\s*[:=]/i)) {
        addFinding('T01', f.path, hit.line, `Removed PG 16/17 parameter will abort startup: ${hit.snippet}`);
      }
      for (const hit of findLineMatches(clean, /\b(io_method|io_workers|io_max_concurrency|io_max_combine_limit|md5_password_warnings)\b\s*[:=]/i)) {
        addFinding('T01', f.path, hit.line, `PostgreSQL 18-only parameter incompatible with PG 17: ${hit.snippet}`);
      }
    }
    for (const f of sqlFiles) {
      const clean = stripSqlComments(f.text);
      for (const hit of findLineMatches(clean, /\bWITHOUT\s+OVERLAPS\b/i)) {
        addFinding('T01', f.path, hit.line, 'WITHOUT OVERLAPS is PG 18+; use btree_gist EXCLUDE USING gist in PG 17');
      }
      for (const hit of findLineMatches(clean, /\bFOREIGN\s+KEY\s*\([^)]*\bPERIOD\b/i)) {
        addFinding('T01', f.path, hit.line, 'PERIOD FOREIGN KEY is PG 18+; use calibration BEFORE INSERT/UPDATE trigger in PG 17');
      }
      for (const hit of findLineMatches(clean, /\bRETURNING\s+WITH\s*\(\s*OLD\s+AS\b/i)) {
        addFinding('T01', f.path, hit.line, 'RETURNING WITH (OLD AS ...) is PG 18+; use PG 17 CTE RETURNING');
      }
      for (const hit of findLineMatches(clean, /\bFROM\s+pg_aios\b/i)) {
        addFinding('T01', f.path, hit.line, 'pg_aios view is PG 18+; not available in PG 17');
      }
      for (const hit of findLineMatches(clean, /\bDEFAULT\s+uuidv7\s*\(\s*\)/i)) {
        addFinding('T01', f.path, hit.line, 'Unqualified uuidv7() is PG 18 built-in; use trace.uuidv7() in PG 17');
      }
      if (/\bpg_stat_checkpointer\b/i.test(clean) && /\b(num_done|slru_written)\b/i.test(clean)) {
        for (const hit of findLineMatches(clean, /\b(num_done|slru_written)\b/i)) {
          addFinding('T01', f.path, hit.line, 'pg_stat_checkpointer.num_done/slru_written were added in PG 18; omit on PG 17');
        }
      }
    }
  }

  // --- T02: Per-role timeouts & OLTP JIT/UTC ---
  if (pgConfFiles.length) {
    markPass('T02', `Inspected ${pgConfFiles.length} postgresql.conf file(s)`);
    for (const f of pgConfFiles) {
      const clean = stripHashComments(f.text);
      for (const hit of findLineMatches(clean, /^\s*(statement_timeout|lock_timeout|transaction_timeout)\s*=/i)) {
        addFinding('T02', f.path, hit.line, `Global timeout in postgresql.conf affects DBA/migration sessions; move to ALTER ROLE ... SET: ${hit.snippet}`);
      }
      for (const hit of findLineMatches(clean, /^\s*jit\s*=\s*'?on'?\b/i)) {
        addFinding('T02', f.path, hit.line, 'jit = on can introduce compilation stalls on partitioned OLTP queries; set jit = off');
      }
      for (const hit of findLineMatches(clean, /^\s*timezone\s*=\s*'(?!UTC')[^']+'/i)) {
        addFinding('T02', f.path, hit.line, `Non-UTC server timezone risks DST aggregation drift: ${hit.snippet}`);
      }
    }
  }

  // --- T03: TLS hostssl & SCRAM-SHA-256 ---
  const authFiles = [...hbaFiles, ...pgConfFiles, ...patroniFiles];
  if (authFiles.length) {
    markPass('T03', `Inspected ${authFiles.length} auth/TLS configuration file(s)`);
    for (const f of hbaFiles) {
      const clean = stripHashComments(f.text);
      for (const hit of findLineMatches(clean, /\b(md5|trust|password)\b/i)) {
        addFinding('T03', f.path, hit.line, `Weak pg_hba auth method (require scram-sha-256/peer): ${hit.snippet}`);
      }
      for (const hit of findLineMatches(clean, /\b0\.0\.0\.0\/0\b|::\/0\b/)) {
        addFinding('T03', f.path, hit.line, `Overly broad network CIDR in pg_hba.conf: ${hit.snippet}`);
      }
      for (const hit of findLineMatches(clean, /^\s*(host|hostnossl)\s+/i)) {
        addFinding('T03', f.path, hit.line, `Unencrypted host rule in pg_hba.conf; require hostssl: ${hit.snippet}`);
      }
    }
    for (const f of pgConfFiles) {
      const clean = stripHashComments(f.text);
      for (const hit of findLineMatches(clean, /^\s*password_encryption\s*=\s*'?md5'?\b/i)) {
        addFinding('T03', f.path, hit.line, 'password_encryption = md5 is deprecated; use scram-sha-256');
      }
      for (const hit of findLineMatches(clean, /^\s*ssl\s*=\s*'?off'?\b/i)) {
        addFinding('T03', f.path, hit.line, 'ssl = off disables transport encryption');
      }
    }
  }

  // --- T04: Local exporter pg_hba rule, offline HugePages cmd, XFS nobarrier ---
  const t04Targets = [...hbaFiles, ...shellFiles, ...systemdFiles];
  if (t04Targets.length) {
    markPass('T04', `Inspected ${t04Targets.length} host/HBA/script file(s)`);
    const hasExporterSvc = systemdFiles.some((f) => /postgres_exporter/i.test(f.text));
    if (hasExporterSvc && hbaFiles.length) {
      const hasLocalExporter = hbaFiles.some((f) =>
        /hostssl\s+\S+\s+postgres_exporter\s+127\.0\.0\.1\/32\s+scram-sha-256/i.test(stripHashComments(f.text)),
      );
      if (!hasLocalExporter) {
        addFinding('T04', hbaFiles[0].path, 1, 'postgres_exporter service detected without 127.0.0.1/32 hostssl rule in pg_hba.conf');
      }
    }
    for (const f of shellFiles) {
      const clean = stripHashComments(f.text);
      for (const hit of findLineMatches(clean, /\bnobarrier\b/i)) {
        addFinding('T04', f.path, hit.line, 'XFS nobarrier option was removed in Linux 4.19 and risks corruption');
      }
      for (const hit of findLineMatches(clean, /postgres\s+-D\s+\/pgdata\/.*-C\s+shared_memory_size_in_huge_pages/i)) {
        addFinding('T04', f.path, hit.line, 'Use SHOW shared_memory_size_in_huge_pages on running server or /etc/postgresql/17/main when stopped');
      }
    }
  }

  // --- T05: Partitions created & leaf-only Autovacuum ---
  if (sqlFiles.length) {
    const hasPartitioned = /CREATE\s+TABLE[\s\S]*?trace\.(operation_executions|test_measurements)[\s\S]*?PARTITION\s+BY\s+RANGE/i.test(allSqlCode);
    if (hasPartitioned) {
      markPass('T05', 'Partitioned fact tables checked for child partitions and leaf-only autovacuum');
      for (const f of sqlFiles) {
        const clean = stripSqlComments(f.text);
        for (const hit of findLineMatches(clean, /ALTER\s+TABLE\s+trace\.(operation_executions|test_measurements)\s+SET\s*\(/i)) {
          addFinding('T05', f.path, hit.line, 'PostgreSQL rejects storage parameters on partitioned parent tables; iterate pg_partition_tree() leaf partitions');
        }
      }
      const hasChildCreation =
        /PARTITION\s+OF\s+trace\.(operation_executions|test_measurements)|partman\.(create_parent|create_partition)|CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+trace\.%I\s+PARTITION\s+OF/i.test(
          allSqlCode,
        );
      if (!hasChildCreation) {
        addFinding('T05', sqlFiles[0].path, 1, 'Partitioned fact tables declared without child partition creation script (first INSERT will fail with SQLSTATE 23514)');
      }
    }
  }

  // --- T06: pg_partman 5.x syntax & all-leaf index attach ---
  const partmanSql = sqlFiles.filter((f) => /partman\.|CREATE\s+INDEX[\s\S]*?ON\s+ONLY\s+trace\./i.test(f.text));
  if (partmanSql.length) {
    markPass('T06', `Inspected ${partmanSql.length} partitioning/index script(s)`);
    for (const f of partmanSql) {
      const clean = stripSqlComments(f.text);
      for (const hit of findLineMatches(clean, /p_type\s*=>\s*'native'|p_interval\s*=>\s*'monthly'/i)) {
        addFinding('T06', f.path, hit.line, "pg_partman 5.x removed 4.x syntax; use p_type => 'range' and p_interval => '1 month'");
      }
      for (const hit of findLineMatches(clean, /\bchild_tablename\b/i)) {
        addFinding('T06', f.path, hit.line, 'partman.show_partitions() returns partition_schemaname, partition_tablename (not child_tablename)');
      }
      for (const hit of findLineMatches(clean, /operation_executions_p\d{4}_\d{2}\b/i)) {
        addFinding('T06', f.path, hit.line, 'pg_partman 5.x monthly suffix is _pYYYYMMDD (not _pYYYY_MM)');
      }
      if (/CREATE\s+INDEX[\s\S]*?ON\s+ONLY\s+trace\./i.test(clean) && !/pg_partition_tree\s*\(/i.test(clean)) {
        addFinding('T06', f.path, 1, 'ON ONLY partitioned index requires attaching ALL leaf partitions (via pg_partition_tree) for indisvalid = true');
      }
    }
  }

  // --- T07: Calibration exclusion, single-mounted-child, TimescaleDB 2.23+ ---
  if (detectedProfile === 'full' || detectedProfile === 'mixed') {
    markPass('T07', 'Checked Full schema calibration exclusion & double-mount protection');
    const hasCalTable = /CREATE\s+TABLE[\s\S]*?master\.equipment_calibrations/i.test(allSqlCode);
    if (hasCalTable && !/EXCLUDE\s+USING\s+gist\s*\(\s*equip_id\s+WITH\s*=\s*,\s*valid_period\s+WITH\s*&&\s*\)/i.test(allSqlCode)) {
      addFinding('T07', sqlFiles[0].path, 1, 'master.equipment_calibrations missing btree_gist EXCLUDE USING gist (equip_id WITH =, valid_period WITH &&)');
    }
    const hasGenTable = /CREATE\s+TABLE[\s\S]*?trace\.unit_genealogy/i.test(allSqlCode);
    if (hasGenTable && !/CREATE\s+UNIQUE\s+INDEX[\s\S]*?trace\.unit_genealogy\s*\(\s*child_unit_id\s*\)[\s\S]*?link_status\s*=\s*'MOUNTED'/i.test(allSqlCode)) {
      addFinding('T07', sqlFiles[0].path, 1, 'trace.unit_genealogy missing partial unique index uq_gen_single_mounted_child for double-mount prevention');
    }
    for (const f of sqlFiles) {
      const clean = stripSqlComments(f.text);
      if (/tsdb\.hypertable/i.test(clean) && /add_compression_policy\s*\(/i.test(clean) && !/remove_columnstore_policy/i.test(clean)) {
        for (const hit of findLineMatches(clean, /add_compression_policy\s*\(/i)) {
          addFinding('T07', f.path, hit.line, 'TimescaleDB 2.23+ auto-creates columnstore policy on tsdb.hypertable; use remove_columnstore_policy + add_columnstore_policy');
        }
      }
    }
  }

  // --- T08: Customer shipment mapping (Full) / event_correction & default privileges (Lite) ---
  if (detectedProfile === 'full') {
    markPass('T08', 'Full profile shipment mapping checked');
    if (!/CREATE\s+TABLE[\s\S]*?mes\.shipments/i.test(allSqlCode) || !/CREATE\s+TABLE[\s\S]*?mes\.shipment_units/i.test(allSqlCode)) {
      addFinding('T08', sqlFiles[0]?.path || '.', 1, 'Full profile missing mes.shipments / mes.shipment_units tables required for customer recall notification');
    }
  } else if (detectedProfile === 'lite') {
    markPass('T08', 'Lite profile correction view and default privileges checked');
    if (!/CREATE\s+TABLE[\s\S]*?trace\.event_correction/i.test(allSqlCode) || !/CREATE\s+(?:OR\s+REPLACE\s+)?VIEW[\s\S]*?trace\.v_effective_event/i.test(allSqlCode)) {
      addFinding('T08', sqlFiles[0]?.path || '.', 1, 'Lite profile missing append-only trace.event_correction table and trace.v_effective_event view');
    }
    if (!/ALTER\s+DEFAULT\s+PRIVILEGES/i.test(allSqlCode)) {
      addFinding('T08', sqlFiles[0]?.path || '.', 1, 'Lite schema missing ALTER DEFAULT PRIVILEGES so future tables/views inherit trace_writer/trace_reader grants');
    }
  }

  // --- T09: Recursive CTE CYCLE & multi-anchor subquery wrap ---
  const rcteFiles = sqlFiles.filter((f) => /WITH\s+RECURSIVE\b/i.test(stripSqlComments(f.text)));
  if (rcteFiles.length) {
    markPass('T09', `Inspected ${rcteFiles.length} recursive genealogy SQL file(s)`);
    for (const f of rcteFiles) {
      const clean = stripSqlComments(f.text);
      const chunks = clean.split(/(?=WITH\s+RECURSIVE\b)/i).filter((c) => /^WITH\s+RECURSIVE\b/i.test(c));
      for (const chunk of chunks) {
        if (/\b(?:depth|level|hop_count)\s*(?:<|<=)\s*\d+/i.test(chunk.split(';', 1)[0])) {
          addFinding('T09', f.path, 1, 'Fixed recursive depth can silently truncate recall results. Use finite keys or CYCLE.');
        }
        if (!/\bCYCLE\s+\w+(?:\s*,\s*\w+)*\s+SET\s+\w+\s+USING\s+\w+/i.test(chunk) && !finiteReachability(chunk)) {
          addFinding('T09', f.path, 1, 'Recursive query needs CYCLE or a recognized finite identity UNION');
        }
        if (/\bSEARCH\s+DEPTH\s+FIRST\b/i.test(chunk) && /\bCYCLE\b/i.test(chunk)) {
          addFinding('T09', f.path, 1, 'Avoid combining SEARCH DEPTH FIRST with CYCLE (computes duplicate path arrays); ORDER BY cycle path instead');
        }
        // Detect direct 3-way UNION ALL at top level of recursive CTE with CYCLE (original Query 2 bug)
        const bodyMatch = chunk.match(/WITH\s+RECURSIVE\s+\w+\s*\([^)]*\)\s*AS\s*\(([\s\S]*?)\)\s*(?:SEARCH\s+(?:BREADTH|DEPTH)\s+FIRST[\s\S]*?)?\bCYCLE\b/i);
        if (bodyMatch) {
          const body = bodyMatch[1];
          let depth = 0;
          let topUnions = 0;
          for (let i = 0; i < body.length; i++) {
            const ch = body[i];
            if (ch === '(') depth++;
            else if (ch === ')') depth = Math.max(0, depth - 1);
            else if (depth === 0 && /^UNION\s+ALL\b/i.test(body.slice(i))) {
              topUnions++;
              i += 8;
            }
          }
          if (topUnions > 1) {
            addFinding('T09', f.path, 1, 'Multi-anchor UNION ALL directly before CYCLE fails in PostgreSQL; wrap anchors in SELECT ... FROM (...) a');
          }
        }
      }
    }
  }

  // --- T10: Rework replacement WHERE EXISTS guard ---
  const reworkFiles = sqlFiles.filter((f) => /UNMOUNTED_REWORK/i.test(stripSqlComments(f.text)) && /INSERT\s+INTO\s+trace\.unit_genealogy/i.test(stripSqlComments(f.text)));
  if (reworkFiles.length) {
    markPass('T10', `Inspected ${reworkFiles.length} rework SQL file(s)`);
    for (const f of reworkFiles) {
      const clean = stripSqlComments(f.text);
      if (!/WHERE\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+unmounted\s*\)/i.test(clean)) {
        addFinding('T10', f.path, 1, 'Rework remount INSERT must use SELECT ... WHERE EXISTS (SELECT 1 FROM unmounted) to prevent silent double-mount');
      }
    }
  }

  // --- T11: Transaction-scoped advisory lock & positive serial block size ---
  if (sqlFiles.length) {
    const hasLocksOrBlock = /pg_advisory_|allocate_serial_block/i.test(allSqlCode);
    if (hasLocksOrBlock) {
      markPass('T11', 'Checked advisory lock scope and serial block allocation guard');
      for (const f of sqlFiles) {
        const clean = stripSqlComments(f.text);
        for (const hit of findLineMatches(clean, /\bpg_advisory_lock\s*\(/i)) {
          addFinding('T11', f.path, hit.line, 'Session-level pg_advisory_lock leaks under PgBouncer transaction pooling; use pg_advisory_xact_lock');
        }
        if (/FUNCTION\s+mes\.allocate_serial_block/i.test(clean) && !/p_block_size\s*<=\s*0/i.test(clean)) {
          addFinding('T11', f.path, 1, 'mes.allocate_serial_block missing p_block_size <= 0 validation (zero/negative block corrupts counter)');
        }
      }
    }
  }

  // --- T12: GS1 date safety & Lite trace_writer lock compatibility ---
  if (sqlFiles.length) {
    const hasGs1OrLite = /parse_gs1_barcode|gs1_yymmdd_to_date|to_date\s*\([^)]*YYMMDD|trace\.trace_object/i.test(allSqlCode);
    if (hasGs1OrLite) {
      markPass('T12', 'Checked GS1 validation and Lite writer lock compatibility');
      if (/\bFUNCTION\s+mes\.parse_gs1_barcode\b/i.test(allSqlCode) &&
          (!/\bmes\.valid_gtin14\s*\(\s*v_val\s*\)/i.test(allSqlCode) ||
           !/length\s*\(\s*v_val\s*\)\s+NOT\s+BETWEEN\s+1\s+AND\s+20/i.test(allSqlCode) ||
           !/v_res\s*\?\s*v_key/i.test(allSqlCode))) {
        addFinding('T12', sqlFiles.find((f) => /FUNCTION\s+mes\.parse_gs1_barcode/i.test(f.text))?.path || '.', 1,
          'Verify GTIN check digits, AI 10/21 lengths and duplicate AIs in the Full parser');
      }
      for (const f of sqlFiles) {
        const clean = stripSqlComments(f.text);
        for (const hit of findLineMatches(clean, /to_date\s*\([^)]*'YYMMDD'/i)) {
          addFinding('T12', f.path, hit.line, "to_date(..., 'YYMMDD') silently turns DD=00 into day 1; use mes.gs1_yymmdd_to_date()");
        }
        if (detectedProfile === 'lite' && /FROM\s+trace\.trace_object[\s\S]*?FOR\s+UPDATE/i.test(clean)) {
          addFinding('T12', f.path, 1, 'Lite trace_writer has no UPDATE privilege so SELECT ... FOR UPDATE on trace.trace_object fails; use pg_advisory_xact_lock');
        }
      }
    }
  }

  // --- T13: Edge set_config instead of parameterized SET LOCAL ---
  const edgeCodeFiles = [...pyFiles, ...workspace.files.filter((f) => f.kind === 'js_ts')];
  if (edgeCodeFiles.length) {
    markPass('T13', `Inspected ${edgeCodeFiles.length} application/edge code file(s) for RLS parameter binding`);
    for (const f of edgeCodeFiles) {
      for (const hit of findLineMatches(f.text, /SET\s+LOCAL\s+app\.plant_id\s*=\s*(%s|\$1|\?)/i)) {
        addFinding('T13', f.path, hit.line, "Parameterized SET LOCAL fails in psycopg 3/pg (42601); use SELECT set_config('app.plant_id', %s, true)");
      }
    }
  }

  // --- T14: Edge SQLite WAL, busy_timeout, BEGIN IMMEDIATE, makedirs ---
  const sqlitePyFiles = pyFiles.filter((f) => /\bsqlite3\b/i.test(f.text));
  if (sqlitePyFiles.length) {
    markPass('T14', `Inspected ${sqlitePyFiles.length} SQLite edge buffer worker(s)`);
    for (const f of sqlitePyFiles) {
      if (!/journal_mode\s*=\s*WAL/i.test(f.text)) {
        addFinding('T14', f.path, 1, 'Edge SQLite buffer missing PRAGMA journal_mode = WAL');
      }
      if (!/busy_timeout\s*=\s*\d+/i.test(f.text)) {
        addFinding('T14', f.path, 1, 'Edge SQLite buffer missing PRAGMA busy_timeout (risks immediate SQLITE_BUSY)');
      }
      if (!/BEGIN\s+IMMEDIATE/i.test(f.text)) {
        addFinding('T14', f.path, 1, 'Edge SQLite buffer missing BEGIN IMMEDIATE write transaction');
      }
      if (!/os\.makedirs|Path\([^)]*\)\.parent\.mkdir/i.test(f.text)) {
        addFinding('T14', f.path, 1, 'Edge SQLite buffer does not auto-create parent directory before sqlite3.connect()');
      }
    }
  }

  // --- T15: connect_timeout, no hardcoded prod credentials, idempotent COPY merge ---
  if (pyFiles.length || patroniFiles.length || pgbackrestFiles.length) {
    markPass('T15', 'Checked edge connect_timeout, credential hygiene, and idempotent COPY merge');
    for (const f of pyFiles) {
      if (/psycopg\.connect\s*\(/i.test(f.text)) {
        if (!/connect_timeout/i.test(f.text)) {
          addFinding('T15', f.path, 1, 'psycopg.connect() missing connect_timeout (stalled proxy can freeze flush loop)');
        }
        if (/COPY\s+_stg_meas/i.test(f.text) && /INSERT\s+INTO\s+trace\.test_measurements/i.test(f.text) &&
            (!/trace\.ingest_receipts/i.test(f.text) || !/IS\s+DISTINCT\s+FROM/i.test(f.text) ||
             !/INSERT\s+INTO\s+measurement_conflicts/i.test(f.text))) {
          addFinding('T15', f.path, 1, 'Measurement retries need cross-partition receipts, content comparison and durable quarantine');
        }
        if (/COPY\s+_stg_/i.test(f.text) && !/ON\s+CONFLICT[\s\S]*?DO\s+NOTHING/i.test(f.text)) {
          addFinding('T15', f.path, 1, 'Staging COPY merge missing ON CONFLICT ... DO NOTHING idempotency guard');
        }
      }
    }
    for (const f of [...pyFiles, ...sqlFiles, ...patroniFiles, ...pgbackrestFiles]) {
      for (const hit of findLineMatches(f.text, /ChangeMe_[A-Za-z0-9_#!-]+/i)) {
        addFinding('T15', f.path, hit.line, 'Example hardcoded ChangeMe_* credential detected; inject via environment/secret manager');
      }
    }
  }

  // --- T16: Complete multi-plant RLS (all plant_id tables + FORCE + NULLIF) ---
  const rlsSqlFiles = sqlFiles.filter((f) => /ROW\s+LEVEL\s+SECURITY/i.test(stripSqlComments(f.text)));
  if (rlsSqlFiles.length || detectedProfile === 'full') {
    markPass('T16', 'Checked multi-plant RLS coverage, FORCE RLS, and NULLIF empty-string guard');
    if (detectedProfile === 'full' && !rlsSqlFiles.length) {
      addFinding('T16', sqlFiles[0]?.path || '.', 1, 'Full multi-plant profile missing Row-Level Security (RLS) configuration');
    } else if (rlsSqlFiles.length) {
      const rlsText = rlsSqlFiles.map((f) => stripSqlComments(f.text)).join('\n');
      const coversAllPlantTables =
        /pg_attribute[\s\S]*?'plant_id'[\s\S]*?ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(rlsText) ||
        (/mes\.material_lots/i.test(rlsText) && /trace\.unit_genealogy/i.test(rlsText) && /trace\.operation_executions/i.test(rlsText));
      if (!coversAllPlantTables) {
        addFinding('T16', rlsSqlFiles[0].path, 1, 'RLS policy appears limited to a subset of tables (must cover all plant_id tables and leaf partitions)');
      }
      if (!/FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(rlsText)) {
        addFinding('T16', rlsSqlFiles[0].path, 1, 'Missing FORCE ROW LEVEL SECURITY on business tables');
      }
      if (!/NULLIF\s*\(\s*current_setting\s*\(\s*'app\.plant_id'\s*,\s*true\s*\)\s*,\s*''\s*\)/i.test(rlsText)) {
        addFinding('T16', rlsSqlFiles[0].path, 1, "RLS policy missing NULLIF(current_setting('app.plant_id', true), '') guard (fails on PgBouncer reused connections)");
      }
    }
  }

  // --- T17: Audit table read-only RLS without FORCE ---
  if (/CREATE\s+TABLE[\s\S]*?audit\.trace_events/i.test(allSqlCode)) {
    markPass('T17', 'Checked audit.trace_events / audit.chain_heads RLS configuration');
    if (!/ALTER\s+TABLE\s+audit\.trace_events\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(allSqlCode)) {
      addFinding('T17', sqlFiles[0].path, 1, 'audit.trace_events missing read-only plant_isolation_read RLS (cross-plant audit leakage)');
    }
    for (const f of sqlFiles) {
      const clean = stripSqlComments(f.text);
      for (const hit of findLineMatches(clean, /ALTER\s+TABLE\s+audit\.(trace_events|chain_heads)\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i)) {
        addFinding('T17', f.path, hit.line, 'Do NOT enable FORCE ROW LEVEL SECURITY on audit tables (blocks SECURITY DEFINER audit trigger owner)');
      }
    }
  }

  // --- T18: SECURITY DEFINER REVOKE EXECUTE FROM PUBLIC & safe search_path ---
  const secDefFiles = sqlFiles.filter((f) => /SECURITY\s+DEFINER/i.test(stripSqlComments(f.text)));
  if (secDefFiles.length) {
    markPass('T18', `Inspected ${secDefFiles.length} SECURITY DEFINER SQL file(s)`);
    for (const f of secDefFiles) {
      const clean = stripSqlComments(f.text);
      for (const hit of findLineMatches(clean, /SECURITY\s+DEFINER[\s\S]*?SET\s+search_path\s*=\s*[^;\n]*\bpublic\b/i)) {
        addFinding('T18', f.path, hit.line, 'SECURITY DEFINER search_path includes writable schema public; restrict to pg_catalog, pg_temp');
      }
      if (/FUNCTION\s+audit\.capture_tamper_evident_change\s*\(\s*\)/i.test(clean) &&
          !/REVOKE\s+(?:ALL|EXECUTE)\s+ON\s+FUNCTION\s+audit\.capture_tamper_evident_change\s*\(\s*\)\s+FROM\s+PUBLIC/i.test(allSqlCode)) {
        addFinding('T18', f.path, 1, 'audit.capture_tamper_evident_change() missing REVOKE EXECUTE FROM PUBLIC (temp-table audit injection risk)');
      }
    }
  }

  // --- T19: Audit append-only triggers & tail-truncation verification ---
  if (/CREATE\s+TABLE[\s\S]*?audit\.trace_events/i.test(allSqlCode)) {
    markPass('T19', 'Checked audit append-only triggers and tail-truncation integrity verification');
    if (!/BEFORE\s+UPDATE\s+OR\s+DELETE\s+ON\s+audit\.trace_events/i.test(allSqlCode) ||
        !/BEFORE\s+TRUNCATE\s+ON\s+audit\.trace_events/i.test(allSqlCode)) {
      addFinding('T19', sqlFiles[0].path, 1, 'audit.trace_events missing BEFORE UPDATE/DELETE and BEFORE TRUNCATE block triggers');
    }
    const hasChainCheck = /expected_prev_hash/i.test(allSqlCode);
    const hasTailCheck = /tail_seq_mismatch|tail_hash_mismatch/i.test(allSqlCode);
    if (hasChainCheck && !hasTailCheck) {
      addFinding('T19', sqlFiles[0].path, 1, 'Audit verification checks chain links but misses audit.chain_heads tail-truncation / sequence-gap check');
    }
  }

  // --- T20: PgBouncer >= 1.26.1, no unused server_reset_query, user_lookup ---
  if (pgbouncerFiles.length || dockerFiles.length || /pgbouncer\.user_lookup/i.test(allSqlCode)) {
    markPass('T20', 'Checked PgBouncer configuration, version pins, and user_lookup security');
    for (const f of pgbouncerFiles) {
      const clean = stripHashComments(f.text);
      if (/pool_mode\s*=\s*transaction/i.test(clean) && /^\s*server_reset_query\s*=/im.test(clean)) {
        for (const hit of findLineMatches(clean, /^\s*server_reset_query\s*=/i)) {
          addFinding('T20', f.path, hit.line, 'server_reset_query is ignored in pool_mode = transaction; remove to avoid false security assumptions');
        }
      }
      if (/auth_type\s*=\s*(md5|trust|any)/i.test(clean)) {
        for (const hit of findLineMatches(clean, /auth_type\s*=\s*(md5|trust|any)/i)) {
          addFinding('T20', f.path, hit.line, 'PgBouncer auth_type must be scram-sha-256');
        }
      }
    }
    for (const f of [...dockerFiles, ...shellFiles]) {
      for (const hit of findLineMatches(f.text, /pgbouncer[:=_-]?(1\.(?:1\d|2[0-5])\.\d+|1\.26\.0)\b/i)) {
        addFinding('T20', f.path, hit.line, `PgBouncer version below 1.26.1 is exposed to CVE-2026-107350: ${hit.snippet}`);
      }
    }
    if (/FUNCTION\s+pgbouncer\.user_lookup/i.test(allSqlCode)) {
      if (!/NOT\s+rolsuper/i.test(allSqlCode) || !/rolvaliduntil\s*<\s*now\(\)/i.test(allSqlCode)) {
        addFinding('T20', sqlFiles[0].path, 1, 'pgbouncer.user_lookup must enforce NOT rolsuper and rolvaliduntil < now() expiration check');
      }
    }
  }

  // --- T21: Patroni TLS parameters, postgresql.pg_hba, basebackup waldir ---
  if (patroniFiles.length) {
    markPass('T21', `Inspected ${patroniFiles.length} Patroni config file(s)`);
    for (const f of patroniFiles) {
      const clean = stripHashComments(f.text);
      if (!/ssl\s*:\s*['"]?on['"]?/i.test(clean)) {
        addFinding('T21', f.path, 1, 'patroni.yml missing ssl: on inside bootstrap.dcs.postgresql.parameters');
      }
      if (/^\s{2}pg_hba\s*:/m.test(clean) && !/^postgresql:[\s\S]*?^\s{2}pg_hba\s*:/m.test(clean)) {
        addFinding('T21', f.path, 1, 'Use postgresql.pg_hba instead of one-shot bootstrap.pg_hba so Patroni continuously manages HBA rules');
      }
      if (/waldir\s*:/i.test(clean) && /basebackup\s*:/i.test(clean)) {
        const afterBase = clean.split(/basebackup\s*:/i)[1] || '';
        const block = afterBase.split(/^\S/m)[0] || '';
        if (!/waldir\s*:/i.test(block)) {
          addFinding('T21', f.path, 1, 'patroni.yml initdb sets waldir but basebackup lacks waldir (rebuilt standbys would place WAL inside PGDATA)');
        }
      }
    }
  }

  // --- T22: Keepalived auth_pass <= 8 chars, pgBackRest zst/retention/archive-mode/host split ---
  if (keepalivedFiles.length || pgbackrestFiles.length || shellFiles.length) {
    markPass('T22', 'Checked Keepalived auth_pass and pgBackRest configuration');
    for (const f of keepalivedFiles) {
      const clean = stripHashComments(f.text);
      for (const hit of findLineMatches(clean, /auth_pass\s+\S+/i)) {
        const m = hit.snippet.match(/auth_pass\s+(\S+)/i);
        if (m && (m[1].length > 8 || /[#!]/.test(m[1]))) {
          addFinding('T22', f.path, hit.line, `Keepalived auth_pass "${m[1]}" exceeds 8 chars or contains #/! (silently truncated)`);
        }
      }
    }
    for (const f of pgbackrestFiles) {
      const clean = stripHashComments(f.text);
      for (const hit of findLineMatches(clean, /compress-type\s*=\s*zstd\b/i)) {
        addFinding('T22', f.path, hit.line, 'pgBackRest uses compress-type=zst (zstd is invalid)');
      }
      for (const hit of findLineMatches(clean, /repo1-retention-full\s*=\s*([1-4])\b/i)) {
        addFinding('T22', f.path, hit.line, 'repo1-retention-full < 5 yields a 21-28 day fluctuating PITR window; set 5 for guaranteed 28 days');
      }
      if (/\[global:archive-push\]/i.test(clean) && /pg1-host\s*=/i.test(clean)) {
        addFinding('T22', f.path, 1, 'Do not mix pg1-host (backup repo host stanza) and [global:archive-push] (DB node config) in one pgbackrest.conf');
      }
    }
    for (const f of [...pgbackrestFiles, ...shellFiles]) {
      for (const hit of findLineMatches(f.text, /--recovery-option=["']?archive_mode=off/i)) {
        addFinding('T22', f.path, hit.line, 'Use dedicated pgBackRest restore flag --archive-mode=off instead of --recovery-option="archive_mode=off"');
      }
    }
  }

  // --- T23: postgres_exporter CLI flags & URI format ---
  if (systemdFiles.length) {
    const expFiles = systemdFiles.filter((f) => /postgres_exporter/i.test(f.text));
    if (expFiles.length) {
      markPass('T23', `Inspected ${expFiles.length} postgres_exporter systemd unit(s)`);
      for (const f of expFiles) {
        const clean = stripHashComments(f.text);
        for (const hit of findLineMatches(clean, /\b(PG_EXPORTER_|DATA_SOURCE_URI)\b/)) {
          addFinding('T23', f.path, hit.line, 'Deprecated postgres_exporter env var; switch to --datasource.* / --collector.* CLI flags');
        }
        for (const hit of findLineMatches(clean, /--datasource\.uri=["']?postgres(ql)?:\/\//i)) {
          addFinding('T23', f.path, hit.line, '--datasource.uri expects host:port/db?params without the postgresql:// scheme prefix');
        }
      }
    }
  }

  // --- T24: Prometheus alert metric names & label matching ---
  if (promFiles.length) {
    markPass('T24', `Inspected ${promFiles.length} Prometheus alert rule file(s)`);
    for (const f of promFiles) {
      const clean = stripHashComments(f.text);
      for (const hit of findLineMatches(clean, /\bpg_replication_lag\b(?!_seconds)/)) {
        addFinding('T24', f.path, hit.line, 'Use pg_replication_lag_seconds (pg_replication_lag is not emitted by default replication collector)');
      }
      for (const hit of findLineMatches(clean, /pg_replication_slots_active[\s\S]*?and\s+(?!on\s*\(\s*instance\s*\))[\s\S]*?pg_replication_is_replica/i)) {
        addFinding('T24', f.path, hit.line, 'Missing on (instance) join between pg_replication_slots_active and pg_replication_is_replica (alert never fires)');
      }
    }
  }

  const controls = CONTROL_DEFS.map((d) => results.get(d.id));
  const summary = {
    totalControls: controls.length,
    passed: controls.filter((c) => c.status === 'pass').length,
    failed: controls.filter((c) => c.status === 'fail').length,
    notApplicable: controls.filter((c) => c.status === 'not_applicable').length,
    totalFindings: controls.reduce((acc, c) => acc + c.findings.length, 0),
    blockingFindings: controls
      .filter((c) => c.severity === 'blocking')
      .reduce((acc, c) => acc + c.findings.length, 0),
    unicodeFindings: workspace.unicodeFindings.length,
    filesScanned: workspace.files.length,
    filesSkipped: workspace.skipped.length,
  };

  return {
    schema: 'pg-traceability/check-report/v1',
    targetPgMajor: 17,
    detectedProfile,
    root: workspace.root,
    summary,
    categories: CATEGORIES,
    controls,
    unicodeFindings: workspace.unicodeFindings,
    skipped: workspace.skipped,
    skippedByReason: workspace.skippedByReason,
  };
}

module.exports = {
  CATEGORIES,
  CONTROL_DEFS,
  evaluateControls,
};
