'use strict';

// 24 deterministic PostgreSQL 17 manufacturing traceability controls across 6 categories.
// Every control corresponds to an execution-verified or primary-doc-verified failure mode.
// This file holds the list, the four outcomes and the verdict. The rules themselves
// are in rules-sql.cjs and rules-ops.cjs, what they read in schema.cjs and config.cjs.

const path = require('node:path');
const { codeOnly, isTestPath, lineOf } = require('./config.cjs');
const { Schema } = require('./schema.cjs');
const { FULL_TABLES, LITE_TABLES, RULES: SQL_RULES } = require('./rules-sql.cjs');
const { RULES: OPS_RULES, readOps } = require('./rules-ops.cjs');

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

const KIT = 'this kit and copies of it';
const ANY = 'any PostgreSQL project';
// These four look for the tables and functions of the kits (or close copies).
const KIT_BOUND = new Set(['T07', 'T08', 'T10', 'T12']);
for (const def of CONTROL_DEFS) {
  def.scope = KIT_BOUND.has(def.id) ? KIT : ANY;
  Object.freeze(def);
}

const PROFILES = Object.freeze(['auto', 'full', 'lite']);

// What a rule may say about a control. A finding beats everything; something
// that could not be read beats a pass, so no gap ends up under a pass.
class Notes {
  constructor() {
    this.of = new Map(CONTROL_DEFS.map((d) => [d.id, { findings: [], notChecked: [], evidence: [], reason: null, passed: false }]));
  }

  finding(id, file, line, message) {
    const list = this.of.get(id).findings;
    if (!list.some((f) => f.file === file && f.line === line && f.message === message)) list.push({ file, line, message });
  }

  pass(id, evidence) {
    const n = this.of.get(id);
    n.passed = true;
    if (evidence && n.evidence.length < 50 && !n.evidence.includes(evidence)) n.evidence.push(evidence);
  }

  unsure(id, reason, file = null, line = null) {
    const list = this.of.get(id).notChecked;
    if (!list.some((u) => u.reason === reason && u.file === file)) list.push({ file, line, reason });
  }

  absent(id, reason) {
    this.of.get(id).reason ??= reason;
  }
}

function detectProfile(schema) {
  // An ALTER TABLE alone names a table, but does not show that it is there.
  const has = (names) => names.some((n) => schema.tables.get(n)?.known);
  if (has(FULL_TABLES)) return has(LITE_TABLES) ? 'mixed' : 'full';
  return has(LITE_TABLES) ? 'lite' : 'unknown';
}

// SQL below a test folder is not part of the installed schema, and neither is the
// buffer of an edge device written for SQLite, unless other SQL includes it.
function otherSql(sql) {
  const { posix } = path;
  const left = new Map();
  for (const f of sql) {
    if (isTestPath(f.path)) left.set(f.path, f);
    else if (/\b(?:AUTOINCREMENT|PRAGMA)\b/i.test(f.text)) {
      const text = f.text.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, ' ');
      // PostgreSQL refuses both words. Next to words that SQLite does not have, the file stays.
      if (/\bPRIMARY\s+KEY\s+(?:(?:ASC|DESC)\s+)?AUTOINCREMENT\b|(?:^|;)\s*PRAGMA\s+\w/i.test(text) && !/\$\$|^\s*\\|\b(?:ROW\s+LEVEL|POLICY|GRANT|REVOKE|EXTENSION|SCHEMA|FUNCTION|ROLE)\b|\b(?:TABLE|EXISTS)\s+"?\w+"?\s*\./im.test(text)) left.set(f.path, f);
    }
  }
  if (!left.size) return left;
  const queue = sql.filter((f) => !left.has(f.path));
  for (const f of queue) {
    for (const m of f.text.matchAll(/\\(?:ir?|include(?:_relative)?)\s+(?:'([^'\n]+)'|(\S+))/g)) {
      const name = (m[1] || m[2]).replace(/\\/g, '/');
      for (const p of [posix.join(posix.dirname(f.path), name), posix.normalize(name)]) {
        if (!left.has(p)) continue;
        queue.push(left.get(p));
        left.delete(p);
      }
    }
  }
  return left;
}

// The tables of SQLAlchemy classes. Where none is written, Flask-SQLAlchemy makes the
// name scrap_line of ScrapLine, and SQLModel scrapline.
function mappedTables({ kind, code }) {
  if (kind !== 'python') return [];
  const names = [...code.matchAll(/^[ \t]*(?:__tablename__\s*(?::[^=\n]+)?=|def\s+__tablename__)\s*(?:["']([\w.]+)["'])?/gm)].map((m) => m[1]);
  if (/\bsqlalchemy\b|\bsqlmodel\b|\bmeta_?data\b/i.test(code)) names.push(...[...code.matchAll(/(?<![\w.])(?:(?:sa|db|sqlalchemy)\.)?Table\(\s*["']([\w.]+)/g)].map((m) => m[1]));
  for (const [, name, bases, body] of code.matchAll(/^class\s+(\w+)\(([^)]*)\):([^\n]*(?:\n(?:[ \t\r][^\n]*)?)*)/gm)) {
    if (/__(?:tablename|table|abstract)__/.test(body)) continue;
    if (/\bdb\.Model\b/.test(bases)) names.push(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
    else if (/\btable\s*=\s*True\b/.test(bases)) names.push(name.toLowerCase());
  }
  return names;
}

// Program code that creates tables this check does not see. A call that names only
// tables the SQL creates too is no reason to ask.
function makesTables(f, schema, mapped, joined) {
  const code = /\.rb$/i.test(f.path) ? f.code.replace(/^[ \t]*#.*$/gm, '') : f.code;
  if (/\bsqlite3\b|\bandroidx\.room\b/.test(code)) return false;
  if (/\bop\.create_table\s*\(|\bcreateTable\s*\(|\bmodels\.Model\b|\bCREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\s+\w+\s*$)[\w".]+\s*\(/i.test(code)) return true;
  // The buffer of an edge device: SQLite, and no word of a database that is set elsewhere.
  if (/\bsqlite(?:\+\w+)?:\/\/|\bSqlite\w*Database\b|\bUseSqlite\b|\bdriver\/sqlite\b/.test(code) && !/postgres|psycopg|environ|getenv|process\.env|settings|config|startswith|_url\b/i.test(code)) return false;
  // These calls do not name the tables: GORM, Sequelize, Peewee, Tortoise, EF Core, Exposed.
  if (/\.AutoMigrate\s*\(|\bsequelize\.sync\s*\(|\.create_tables\s*\(|\bgenerate_schemas\s*\(|\bEnsureCreated(?:Async)?\s*\(|\bSchemaUtils\.create\w*\s*\(/.test(code)) return true;
  const names = [];
  const take = (regex, name) => {
    for (const m of code.matchAll(regex)) names.push(name(m));
  };
  // Rails: create_table "a.b" or create_table :b. Laravel: Schema::create('b', ...).
  if (/\.rb$/i.test(f.path)) take(/\bcreate_table\b[ \t(]*(?:(["'])([\w.]+)\1|:(\w+))?/g, (m) => m[2] || m[3]);
  take(/\bSchema::(?:connection\([^)]*\)->)?create\s*\(\s*(?:(["'])([\w.]+)\1)?/g, (m) => m[2]);
  // Drizzle: pgTable('b', ...), or pgSchema('a').table('b', ...).
  take(/\bpgTable\s*\(\s*(?:(["'`])(\w+)\1)?/g, (m) => m[2]);
  if (/\bpgSchema\s*\(/.test(code)) take(/\.table\s*\(\s*(["'`])(\w+)\1/g, (m) => m[2]);
  // SQLAlchemy makes the tables of all its classes. Without that call, a class for a
  // table that no SQL creates still says that there is one more table.
  names.push(...mappedTables(f));
  if (/\bmetadata\.create_all\b|\bdb\.create_all\s*\(/.test(code)) names.push(...(mapped.length ? mapped : [undefined]));
  // TypeORM, MikroORM and JPA: @Entity('b'), @Entity({ name: 'b', schema: 'a' }), @Table(name = "b").
  if (/typeorm|mikro-orm|\b(?:javax|jakarta)\.persistence\b/.test(code)) {
    take(/@Entity\b\s*(?:\(([^)]*)\))?([\s\S]{0,3000}?)\bclass\s+(\w+)/g, ({ 1: own = '', 2: between, 3: of, index }) => {
      // @Table may stand before @Entity too, and may hold @Index(name = "...").
      const above = code.slice(Math.max(0, index - 3000), index);
      const marks = above.slice(Math.max(above.lastIndexOf(';'), above.lastIndexOf('\n}')) + 1) + between;
      const table = /@Table\s*\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/.exec(marks)?.[1].replace(/\((?:[^()]|\([^()]*\))*\)/g, '') || '';
      // Without @Table a subclass with its own mark is kept in the table of its parent.
      if (!table && !joined && /@DiscriminatorValue\b/.test(marks) && !/@Inheritance\b/.test(marks)) return null;
      const more = table + own;
      const name = /\b(?:name|tableName)\s*[:=]\s*["'`]([\w.]+)/.exec(more)?.[1] || /^\s*["'`]([\w.]+)/.exec(own)?.[1] || of.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      const from = /\bschema\s*[:=]\s*["'`](\w+)/.exec(more)?.[1];
      return from ? `${from}.${name}` : name;
    });
  }
  if (names.every((n) => n === null)) return false;
  const known = new Set();
  for (const [name, t] of [...schema.tables, ...[...schema.views].map(([n]) => [n, { known: true }])]) if (t.known) known.add(name).add(name.slice(name.lastIndexOf('.') + 1));
  return names.some((n) => n !== null && (!n || !known.has(n.toLowerCase())));
}

function evaluateControls(workspace, { profile = 'auto' } = {}) {
  if (!PROFILES.includes(profile)) {
    const error = new Error(`Unknown profile "${profile}". Use auto, full or lite.`);
    error.code = 'InvalidInput';
    throw error;
  }
  const { files } = workspace;
  const allSql = files.filter((f) => f.kind === 'sql');
  const other = otherSql(allSql);
  const sql = allSql.filter((f) => !other.has(f.path));
  const schema = new Schema(sql);
  const recognised = detectProfile(schema);
  const detectedProfile = profile === 'auto' ? recognised : profile;
  const note = new Notes();
  // Program code without comments. Test code is not part of what is judged, and named.
  const programs = files.filter((f) => ['python', 'js_ts', 'other_code'].includes(f.kind));
  const tests = new Set(programs.filter((f) => isTestPath(f.path, f.text)).map((f) => f.path));
  const code = programs.filter((f) => !tests.has(f.path))
    .map((f) => ({ path: f.path, kind: f.kind, code: codeOnly(f.text, f.kind) }));
  for (const f of code) f.lineOf = (at) => lineOf(f.code, at);

  const context = { files, sql, code, schema, profile: detectedProfile, note };
  context.ops = readOps(context);
  for (const rule of [...SQL_RULES, ...OPS_RULES]) rule(context);

  const tables = [...schema.tables.values()].filter((t) => t.known);
  const controls = CONTROL_DEFS.map((def) => {
    const n = note.of.get(def.id);
    let status = 'not_applicable';
    let { reason } = n;
    if (n.findings.length) status = 'fail';
    else if (n.notChecked.length) status = 'not_checked';
    else if (n.passed) status = 'pass';
    else if (def.scope === KIT && detectedProfile === 'unknown' && tables.length) {
      status = 'not_checked';
      reason = `${reason || 'nothing was recognised'}; this control knows the tables of the kits, and the ${tables.length} table(s) here have other names`;
    }
    if (status === 'not_checked' && n.notChecked.length) reason = n.notChecked[0].reason;
    return {
      id: def.id, category: def.category, severity: def.severity, scope: def.scope, title: def.title, status,
      reason: status === 'pass' || status === 'fail' ? null : reason || 'the project has nothing this control is about',
      findings: n.findings, notChecked: n.notChecked, evidence: n.evidence, remediation: def.remediation,
    };
  });

  const count = (status) => controls.filter((c) => c.status === status).length;
  const skippedByReason = workspace.skippedByReason || {};
  const filesSkipped = Math.max(workspace.skipped.length, Object.values(skippedByReason).reduce((a, b) => a + b, 0));
  const summary = {
    totalControls: controls.length,
    passed: count('pass'),
    failed: count('fail'),
    notApplicable: count('not_applicable'),
    notChecked: count('not_checked'),
    totalFindings: controls.reduce((acc, c) => acc + c.findings.length, 0),
    blockingFindings: controls.filter((c) => c.severity === 'blocking').reduce((acc, c) => acc + c.findings.length, 0),
    unicodeFindings: workspace.unicodeFindings.length,
    filesScanned: files.length,
    filesSkipped,
  };

  const incomplete = [];
  const list = (items) => items.slice(0, 5).join(', ') + (items.length > 5 ? ` and ${items.length - 5} more` : '');
  if (!files.length) incomplete.push('no file that this check can read was found');
  if (filesSkipped) incomplete.push(`${filesSkipped} file(s) could not be read: ${list(workspace.skipped.map((s) => `${s.file} (${s.reason})`))}`);
  if (files.length && detectedProfile === 'unknown') incomplete.push('the tables of the Full or Lite kit were not found, so the rules that know those tables had nothing to judge');
  if (profile !== 'auto' && recognised !== profile && recognised !== 'mixed') incomplete.push(`--profile ${profile} was asked for, but its tables were not found (recognised: ${recognised})`);
  const { problems, missing, notApplied } = schema.order;
  if (problems.length) incomplete.push(`SQL that could not be read to the end: ${list(problems.map((p) => `${p.file}:${p.line} (${p.message})`))}`);
  if (missing.length) incomplete.push(`SQL files named by an install script are missing: ${list(missing.map((p) => `${p.file}:${p.line} (${p.message})`))}`);
  const mapped = code.flatMap(mappedTables);
  const joined = code.some((f) => /\bInheritanceType\.(?:JOINED|TABLE_PER_CLASS)\b/.test(f.code));
  const programTables = code.filter((f) => makesTables(f, schema, mapped, joined));
  if (programTables.length) incomplete.push(`tables defined in program code are not read: ${list(programTables.map((f) => f.path))}`);
  const blind = controls.filter((c) => c.status === 'not_checked' && c.severity === 'blocking');
  if (blind.length) incomplete.push(`blocking control(s) that could not be judged: ${blind.map((c) => c.id).join(', ')}`);
  const judged = summary.passed + summary.failed;
  if (judged * 2 < judged + summary.notChecked) incomplete.push(`only ${judged} of ${judged + summary.notChecked} controls that concern this project could be judged`);

  const found = summary.totalFindings + summary.unicodeFindings;
  return {
    schema: 'pg-traceability/check-report/v2',
    targetPgMajor: 17,
    verdict: found ? 'fail' : incomplete.length ? 'incomplete' : 'pass',
    incompleteReasons: incomplete,
    detectedProfile,
    root: workspace.root,
    summary,
    categories: CATEGORIES,
    controls,
    unicodeFindings: workspace.unicodeFindings,
    skipped: workspace.skipped,
    skippedByReason,
    // Left alone on purpose: dependency folders, hidden folders, .env files.
    notOpened: workspace.notOpened || [],
    notOpenedCount: workspace.notOpenedCount || 0,
    // Scripts that take the schema away again (down, rollback, reset) are read, not applied.
    notApplied,
    // Program code and SQL that count as a test or an example, and SQL for SQLite: read,
    // but not judged.
    notJudged: [...tests, ...other.keys()],
  };
}

module.exports = {
  CATEGORIES,
  CONTROL_DEFS,
  PROFILES,
  evaluateControls,
};
