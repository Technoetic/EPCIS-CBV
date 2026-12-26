'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scanWorkspace } = require('../lib/workspace.cjs');
const { evaluateControls, CONTROL_DEFS, CATEGORIES } = require('../lib/controls.cjs');
const { scanHiddenUnicode } = require('../lib/unicode.cjs');

const ROOT = path.resolve(__dirname, '..');

function makeTempProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtrace-ctrl-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runOnFiles(files, profile = 'auto') {
  const dir = makeTempProject(files);
  try {
    const ws = scanWorkspace(dir);
    return evaluateControls(ws, { profile });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function controlById(report, id) {
  return report.controls.find((c) => c.id === id);
}

test('CONTROL_DEFS defines 24 unique controls across 6 categories', () => {
  assert.equal(CONTROL_DEFS.length, 24);
  assert.equal(CATEGORIES.length, 6);
  const ids = new Set(CONTROL_DEFS.map((c) => c.id));
  assert.equal(ids.size, 24);
});

test('Bundled PG 17 Full kit passes all 24 controls with 0 findings', () => {
  const ws = scanWorkspace(path.join(ROOT, 'kits', 'full'));
  const report = evaluateControls(ws, { profile: 'full' });
  assert.equal(report.targetPgMajor, 17);
  assert.equal(report.detectedProfile, 'full');
  assert.equal(report.summary.unicodeFindings, 0);
  assert.equal(report.summary.totalFindings, 0, JSON.stringify(report.controls.filter((c) => c.findings.length), null, 2));
  assert.equal(report.summary.passed, 24);
  assert.equal(report.summary.failed, 0);
});

test('Bundled PG 17 Lite kit passes applicable controls with 0 findings', () => {
  const ws = scanWorkspace(path.join(ROOT, 'kits', 'lite'));
  const report = evaluateControls(ws, { profile: 'lite' });
  assert.equal(report.detectedProfile, 'lite');
  assert.equal(report.summary.unicodeFindings, 0);
  assert.equal(report.summary.totalFindings, 0, JSON.stringify(report.controls.filter((c) => c.findings.length), null, 2));
  assert.equal(report.summary.failed, 0);
  assert.ok(report.summary.passed >= 5);
});

test('T01 flags PG 16/17 removed params and PG 18-only SQL/config syntax', () => {
  const report = runOnFiles({
    'postgresql.conf': 'vacuum_defer_cleanup_age = 100\nio_method = worker\n',
    'schema.sql': `
      CREATE TABLE t1 (id uuid DEFAULT uuidv7(), equip_id int, valid_period tstzrange,
        PRIMARY KEY (equip_id, valid_period WITHOUT OVERLAPS));
      CREATE TABLE t2 (equip_id int, exec_period tstzrange,
        FOREIGN KEY (equip_id, PERIOD exec_period) REFERENCES t1 (equip_id, PERIOD valid_period));
      UPDATE t1 SET equip_id = 2 RETURNING WITH (OLD AS o, NEW AS n) o.equip_id;
      SELECT * FROM pg_aios;
      SELECT num_done, slru_written FROM pg_stat_checkpointer;
    `,
  });
  const c = controlById(report, 'T01');
  assert.equal(c.status, 'fail');
  assert.ok(c.findings.length >= 7, `Expected >=7 findings, got ${c.findings.length}`);
});

test('T02 flags global timeouts, jit=on, and non-UTC timezone', () => {
  const report = runOnFiles({
    'postgresql.conf': "statement_timeout = '5s'\njit = on\ntimezone = 'Asia/Seoul'\n",
  });
  const c = controlById(report, 'T02');
  assert.equal(c.status, 'fail');
  assert.equal(c.findings.length, 3);
});

test('T03 flags md5/trust, 0.0.0.0/0, non-SSL host, and ssl=off', () => {
  const report = runOnFiles({
    'pg_hba.conf': 'host all all 0.0.0.0/0 md5\n',
    'postgresql.conf': 'password_encryption = md5\nssl = off\n',
  });
  const c = controlById(report, 'T03');
  assert.equal(c.status, 'fail');
  assert.ok(c.findings.length >= 5);
});

test('T04 flags missing local exporter pg_hba rule, XFS nobarrier, and offline HugePages cmd', () => {
  const report = runOnFiles({
    'postgres_exporter.service': 'ExecStart=/usr/bin/postgres_exporter --datasource.uri="127.0.0.1:5432/db"\n',
    'pg_hba.conf': 'hostssl all mes_app_rw 10.20.0.0/16 scram-sha-256\n',
    'setup.sh': 'mount -o nobarrier /dev/nvme0n1 /pgdata\npostgres -D /pgdata/17/main -C shared_memory_size_in_huge_pages\n',
  });
  const c = controlById(report, 'T04');
  assert.equal(c.status, 'fail');
  assert.equal(c.findings.length, 3);
});

test('T05 flags autovacuum on partitioned parent and missing child partitions', () => {
  const report = runOnFiles({
    'schema.sql': `
      CREATE TABLE trace.operation_executions (id uuid, started_at timestamptz) PARTITION BY RANGE (started_at);
      ALTER TABLE trace.operation_executions SET (autovacuum_vacuum_scale_factor = 0.01);
    `,
  });
  const c = controlById(report, 'T05');
  assert.equal(c.status, 'fail');
  assert.equal(c.findings.length, 2);
});

test('T06 flags pg_partman 4.x syntax, child_tablename, _pYYYY_MM, and partial ON ONLY index', () => {
  const report = runOnFiles({
    'partman.sql': `
      SELECT partman.create_parent(p_parent_table => 'trace.operation_executions', p_type => 'native', p_interval => 'monthly');
      SELECT child_tablename FROM partman.show_partitions('trace.operation_executions');
      CREATE INDEX idx_bad ON ONLY trace.operation_executions (unit_id);
      ALTER INDEX idx_bad ATTACH PARTITION trace.operation_executions_p2026_12;
    `,
  });
  const c = controlById(report, 'T06');
  assert.equal(c.status, 'fail');
  assert.ok(c.findings.length >= 4);
});

test('T07 flags missing btree_gist EXCLUDE, missing single-mounted-child index, and TimescaleDB duplicate policy', () => {
  const report = runOnFiles({
    'schema.sql': `
      CREATE TABLE mes.serialized_units (unit_id uuid);
      CREATE TABLE master.equipment_calibrations (equip_id int, valid_period tstzrange);
      CREATE TABLE trace.unit_genealogy (parent_unit_id uuid, child_unit_id uuid, link_status text);
      CREATE TABLE telemetry (ts timestamptz) WITH (tsdb.hypertable);
      SELECT add_compression_policy('telemetry', INTERVAL '7 days');
    `,
  }, 'full');
  const c = controlById(report, 'T07');
  assert.equal(c.status, 'fail');
  assert.equal(c.findings.length, 3);
});

test('T08 flags missing Full shipments or Lite event_correction / default privileges', () => {
  const fullRep = runOnFiles({ 'schema.sql': 'CREATE TABLE mes.serialized_units (unit_id uuid);' }, 'full');
  assert.equal(controlById(fullRep, 'T08').status, 'fail');

  const liteRep = runOnFiles({ 'schema.sql': 'CREATE TABLE trace.trace_object (id bigint);' }, 'lite');
  const liteC = controlById(liteRep, 'T08');
  assert.equal(liteC.status, 'fail');
  assert.equal(liteC.findings.length, 2);
});

test('T09 flags missing CYCLE, SEARCH+CYCLE duplicate, and unwrapped multi-anchor UNION ALL', () => {
  const report = runOnFiles({
    'q1.sql': 'WITH RECURSIVE tree(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM tree) SELECT * FROM tree;',
    'q2.sql': `
      WITH RECURSIVE imp(unit_id) AS (
        SELECT 1
        UNION ALL
        SELECT 2
        UNION ALL
        SELECT unit_id + 1 FROM imp
      ) SEARCH DEPTH FIRST BY unit_id SET ord
      CYCLE unit_id SET is_cycle USING path
      SELECT * FROM imp;
    `,
  });
  const c = controlById(report, 'T09');
  assert.equal(c.status, 'fail');
  assert.equal(c.findings.length, 3);
});

test('T10 flags rework replacement missing WHERE EXISTS (SELECT 1 FROM unmounted)', () => {
  const report = runOnFiles({
    'rework.sql': `
      WITH unmounted AS (
        UPDATE trace.unit_genealogy SET link_status = 'UNMOUNTED_REWORK' RETURNING *
      )
      INSERT INTO trace.unit_genealogy (parent_unit_id, child_unit_id) VALUES ('a', 'b');
    `,
  });
  assert.equal(controlById(report, 'T10').status, 'fail');
});

test('T11 flags session pg_advisory_lock and missing p_block_size <= 0 check', () => {
  const report = runOnFiles({
    'fn.sql': `
      CREATE FUNCTION mes.allocate_serial_block(p_block_size INT) RETURNS INT LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_lock(1); RETURN p_block_size; END; $$;
    `,
  });
  const c = controlById(report, 'T11');
  assert.equal(c.status, 'fail');
  assert.equal(c.findings.length, 2);
});

test('T12 flags unsafe to_date YYMMDD and Lite FOR UPDATE on trace_object', () => {
  const report = runOnFiles({
    'gs1.sql': `
      CREATE TABLE trace.trace_object (id bigint);
      SELECT to_date('271200', 'YYMMDD');
      SELECT id FROM trace.trace_object WHERE id = 1 FOR UPDATE;
    `,
  }, 'lite');
  const c = controlById(report, 'T12');
  assert.equal(c.status, 'fail');
  assert.equal(c.findings.length, 2);
});

test('T13, T14, T15 flag parameterized SET LOCAL, weak SQLite buffer, missing timeout/ON CONFLICT, and ChangeMe creds', () => {
  const report = runOnFiles({
    'edge.py': `
import sqlite3, psycopg
conn = sqlite3.connect('/var/lib/edge/buf.db')
with psycopg.connect('host=10.0.0.1 password=ChangeMe_App_123!') as pg:
    cur = pg.cursor()
    cur.execute('SET LOCAL app.plant_id = %s', ('10',))
    cur.copy('COPY _stg_meas FROM STDIN')
    cur.execute('INSERT INTO trace.test_measurements SELECT * FROM _stg_meas')
`,
  });
  assert.equal(controlById(report, 'T13').status, 'fail');
  assert.equal(controlById(report, 'T14').status, 'fail');
  assert.equal(controlById(report, 'T14').findings.length, 4);
  assert.equal(controlById(report, 'T15').status, 'fail');
  assert.equal(controlById(report, 'T15').findings.length, 4);
  assert.match(JSON.stringify(controlById(report, 'T15').findings), /durable quarantine/);
});

test('T16, T17, T18, T19 flag incomplete RLS, audit FORCE RLS, unsafe SECURITY DEFINER, and missing tail check', () => {
  const report = runOnFiles({
    'audit_rls.sql': `
      CREATE TABLE mes.serialized_units (plant_id smallint);
      ALTER TABLE mes.serialized_units ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p1 ON mes.serialized_units USING (plant_id = current_setting('app.plant_id')::smallint);
      CREATE TABLE audit.trace_events (plant_id smallint);
      ALTER TABLE audit.trace_events FORCE ROW LEVEL SECURITY;
      CREATE FUNCTION audit.capture_tamper_evident_change() RETURNS TRIGGER LANGUAGE plpgsql
        SECURITY DEFINER SET search_path = public AS $$ BEGIN RETURN NEW; END; $$;
      SELECT expected_prev_hash FROM audit.trace_events;
    `,
  }, 'full');
  assert.equal(controlById(report, 'T16').status, 'fail');
  assert.equal(controlById(report, 'T17').status, 'fail');
  assert.equal(controlById(report, 'T18').status, 'fail');
  assert.equal(controlById(report, 'T19').status, 'fail');
});

test('T20, T21, T22, T23, T24 flag PgBouncer/Patroni/Keepalived/pgBackRest/Exporter/Prometheus misconfigs', () => {
  const report = runOnFiles({
    'pgbouncer.ini': 'pool_mode = transaction\nserver_reset_query = DISCARD ALL\nauth_type = md5\n',
    'Dockerfile': 'FROM edoburu/pgbouncer:1.25.0\n',
    'lookup.sql': 'CREATE FUNCTION pgbouncer.user_lookup(p_user text) RETURNS text LANGUAGE sql AS $$ SELECT rolpassword FROM pg_authid $$;',
    'patroni.yml': `
bootstrap:
  dcs:
    postgresql:
      parameters:
        max_connections: 100
  pg_hba:
    - hostssl all all 10.0.0.0/8 scram-sha-256
  initdb:
    - waldir: /pgwal/17/main
postgresql:
  basebackup:
    - checkpoint: fast
`,
    'keepalived.conf': 'authentication { auth_pass TooLongPass#1 }\n',
    'pgbackrest.conf': '[global:archive-push]\ncompress-type=zstd\nrepo1-retention-full=4\npg1-host=10.0.0.10\n',
    'restore.sh': 'pgbackrest restore --recovery-option="archive_mode=off"\n',
    'postgres_exporter.service': 'Environment="DATA_SOURCE_URI=localhost:5432/db"\nExecStart=/usr/bin/postgres_exporter --datasource.uri="postgresql://127.0.0.1:5432/db"\n',
    'postgresql_alerts.yml': `
groups:
  - name: pg
    rules:
      - alert: Lag
        expr: pg_replication_lag > 30
      - alert: Slot
        expr: pg_replication_slots_active == 0 and pg_replication_is_replica == 0
`,
  });
  for (const id of ['T20', 'T21', 'T22', 'T23', 'T24']) {
    const c = controlById(report, id);
    assert.equal(c.status, 'fail', `Expected ${id} to fail`);
    assert.ok(c.findings.length >= 2, `Expected >=2 findings for ${id}, got ${c.findings.length}`);
  }
});

test('Hidden Unicode BiDi control characters are detected and symlinks are skipped safely', t => {
  const bidiHits = scanHiddenUnicode('SELECT \u202E1;', 'bad.sql');
  assert.equal(bidiHits.length, 1);
  assert.equal(bidiHits[0].codePoint, 'U+202E');

  const dir = makeTempProject({ 'clean.sql': 'SELECT \u200B1;' });
  const outside = makeTempProject({ 'secret.sql': 'SELECT 1;' });
  try {
    try {
      fs.symlinkSync(path.join(outside, 'secret.sql'), path.join(dir, 'link.sql'));
    } catch (error) {
      // Windows without developer mode may refuse to create one.
      t.diagnostic('The symbolic link part was skipped: ' + error.message);
    }
    const ws = scanWorkspace(dir);
    assert.equal(ws.unicodeFindings.length, 1);
    assert.ok(!ws.files.some((f) => f.path === 'link.sql'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('T09 accepts finite typed UNION and CYCLE but rejects a growing key or silent cap', () => {
  const good = 'WITH RECURSIVE v(id) AS (SELECT 1 UNION SELECT e.output_object_id FROM v x JOIN trace.genealogy_edge e ON e.input_object_id=x.id) SELECT * FROM v;';
  const path = 'WITH RECURSIVE v(kind,id) AS (SELECT 1,2 UNION ALL SELECT kind,id FROM v) CYCLE kind, id SET cy USING p SELECT * FROM v;';
  const correction = 'WITH RECURSIVE w(id) AS (SELECT 1 UNION SELECT c.corrective_id FROM w a JOIN trace.epcis_corrections c ON c.event_id=a.id) SELECT * FROM w;';
  for (const sql of [good, path, correction]) {
    assert.equal(controlById(runOnFiles({ 'q.sql': sql }, 'lite'), 'T09').status, 'pass');
  }
  for (const sql of [correction.replace('UNION', 'UNION ALL'), correction.replace('c.corrective_id', 'a.id'),
    good.replace('UNION', 'UNION ALL'), good.replace('e.output_object_id', 'x.id + 1'),
    path.replace('id FROM v', 'id FROM v WHERE v.depth < 20')]) {
    assert.equal(controlById(runOnFiles({ 'q.sql': sql }, 'lite'), 'T09').status, 'fail');
  }
});

test('T12 reports a Full parser that only slices the input', () => {
  const report = runOnFiles({
    'func.sql': "CREATE FUNCTION mes.parse_gs1_barcode(t text) RETURNS text AS $$ SELECT substr(t, 1, 14) $$ LANGUAGE sql;",
  }, 'full');
  assert.equal(controlById(report, 'T12').status, 'fail');
});
