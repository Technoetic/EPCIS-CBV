'use strict';

// Does the check notice when a protection is taken out of the kit, and does it say
// so when it could not look? A pass must be backed by something that was read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { evaluateControls, CONTROL_DEFS } = require('../lib/controls.cjs');
const { LIMITS, classifyFile, scanWorkspace } = require('../lib/workspace.cjs');
const { checkExitCode, formatCheckReport, run, runCheck } = require('../scripts/epcis.cjs');

const ROOT = path.resolve(__dirname, '..');
const full = scanWorkspace(path.join(ROOT, 'kits', 'full'));
const F = (name, text) => ({ path: name, kind: classifyFile(name), text });
// The command inside this process: starting node takes seconds on a busy machine.
function cli(...args) {
  const { log, error } = console;
  const before = process.exitCode;
  const out = { status: 0, stdout: '', stderr: '' };
  process.exitCode = 0;
  console.log = (s) => { out.stdout += `${s}\n`; };
  console.error = (s) => { out.stderr += `${s}\n`; };
  try {
    run(args);
    out.status = process.exitCode;
  } finally {
    Object.assign(console, { log, error });
    process.exitCode = before;
  }
  return out;
}
const control = (report, id) => report.controls.find((c) => c.id === id);

function project(files, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-check-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// [control, file, what stands there, what replaces it]
const REMOVED = [
  ['T01', /99-traceability\.conf$/, /$/, "\nio_method = 'worker'\n"],
  ['T02', /99-traceability\.conf$/, /^jit = off$/m, 'jit = on'],
  ['T03', /patroni\.yml$/, '10.10.20.0/24 scram-sha-256', '0.0.0.0/0 scram-sha-256'],
  ['T04', /(?:pg_hba\.conf|patroni\.yml)$/, /^.*postgres_exporter\s+127\.0\.0\.1.*$/m, ''],
  ['T05', /02_partitions_/, /[\s\S]*/, ''],
  ['T06', /partman\.sql$/, /'range'/g, "'native'"],
  ['T07', /01_schema_core\.sql$/, 'CREATE UNIQUE INDEX uq_gen_single_mounted_child', 'CREATE INDEX uq_gen_single_mounted_child'],
  ['T08', /01_schema_core\.sql$/, 'CREATE TABLE mes.shipment_units', 'CREATE TABLE mes.other_units'],
  ['T09', /q01_.*\.sql$/, /^CYCLE .*$/m, ''],
  ['T10', /q04_.*\.sql$/, /^\s*WHERE EXISTS \(SELECT 1 FROM unmounted\)$/m, ''],
  ['T11', /03_functions\.sql$/, 'PERFORM pg_advisory_xact_lock(', 'PERFORM pg_advisory_lock('],
  ['T12', /03_functions\.sql$/, /mes\.valid_gtin14\(v_val\)/g, 'true'],
  ['T13', /edge_store_and_forward\.py$/, "set_config('app.plant_id', %s, true)", "set_config('app.plant_id', %s, false)"],
  ['T14', /edge_store_and_forward\.py$/, /BEGIN IMMEDIATE/g, 'BEGIN'],
  ['T15', /edge_store_and_forward\.py$/, 'psycopg.connect(dsn, connect_timeout=timeout)', 'psycopg.connect(dsn)'],
  ['T16', /05_rls_and_grants\.sql$/, /^.*FORCE ROW LEVEL SECURITY.*$/gm, ''],
  ['T17', /05_rls_and_grants\.sql$/, /^ALTER TABLE audit\.(?:trace_events|chain_heads)\s+ENABLE ROW LEVEL SECURITY;$/gm, ''],
  ['T18', /04_audit_ledger\.sql$/, /^SET search_path = pg_catalog, pg_temp/gm, 'SET search_path = public'],
  ['T19', /04_audit_ledger\.sql$/, 'BEFORE TRUNCATE ON audit.trace_events', 'BEFORE UPDATE ON audit.trace_events'],
  ['T20', /03_functions\.sql$/, 'AND NOT rolsuper', ''],
  ['T21', /patroni\.yml$/, "ssl: 'on'", "ssl: 'off'"],
  ['T22', /pgbackrest-repo\.conf$/, /^repo1-retention-full=5/m, 'repo1-retention-full=1'],
  ['T23', /exporter\.service$/, '--datasource.uri="', '--datasource.uri="postgresql://'],
  ['T24', /alerts\.yml$/, 'and on (instance)', 'and'],
];

test('each of the 24 controls reports its protection when it is taken out of the kit', () => {
  assert.deepEqual(REMOVED.map((r) => r[0]), CONTROL_DEFS.map((d) => d.id));
  for (const [id, where, from, to] of REMOVED) {
    let changed = 0;
    const files = full.files.map((f) => {
      const text = where.test(f.path) ? f.text.replace(from, to) : f.text;
      if (text !== f.text) changed++;
      return { ...f, text };
    });
    assert.ok(changed, `${id}: the kit no longer contains the text this test removes`);
    const report = evaluateControls({ ...full, files });
    assert.equal(control(report, id).status, 'fail', id);
    assert.equal(report.verdict, 'fail', id);
  }
});

test('a statement added after the installation that undoes a protection is reported where it stands', () => {
  for (const [id, sql] of [
    ['T16', 'ALTER TABLE mes.material_lots DISABLE ROW LEVEL SECURITY;'],
    ['T16', 'ALTER TABLE trace.unit_genealogy NO FORCE ROW LEVEL SECURITY;'],
    ['T16', 'ALTER ROLE mes_app_rw BYPASSRLS;'],
    ['T07', 'DROP INDEX trace.uq_gen_single_mounted_child;'],
    ['T07', 'ALTER TABLE master.equipment_calibrations DROP CONSTRAINT ex_equip_cal_no_overlap;'],
    ['T19', 'ALTER TABLE audit.trace_events DISABLE TRIGGER ALL;'],
    ['T08', 'DROP TABLE mes.shipment_units;'],
    ['T18', 'GRANT EXECUTE ON FUNCTION audit.capture_tamper_evident_change() TO PUBLIC;'],
  ]) {
    const report = evaluateControls({ ...full, files: [...full.files, F('sql/99_patch.sql', sql)] });
    assert.equal(control(report, id).status, 'fail', sql);
    assert.ok(control(report, id).findings.some((f) => f.file === 'sql/99_patch.sql'), sql);
  }
});

test('the kit under other names is judged by its objects and never called complete', () => {
  const names = { trace: 'hist', mes: 'prod', audit: 'journal', master: 'base', serialized_units: 'products', unit_genealogy: 'links', trace_events: 'change_log', chain_heads: 'log_heads' };
  const rename = (text) => text.replace(new RegExp(`(?<![\\w])(${Object.keys(names).join('|')})(?![\\w])`, 'g'), (m) => names[m]);
  const files = full.files.map((f) => ({ ...f, text: rename(f.text) }));
  const report = evaluateControls({ ...full, files });
  assert.equal(report.detectedProfile, 'unknown');
  assert.equal(report.verdict, 'incomplete');
  assert.equal(report.summary.failed, 0, JSON.stringify(report.controls.filter((c) => c.status === 'fail').map((c) => c.findings)));
  assert.ok(report.controls.filter((c) => c.status === 'pass').every((c) => c.evidence.length));
  const undone = evaluateControls({ ...full, files: [...files, F('sql/99_patch.sql', 'ALTER TABLE journal.change_log DISABLE TRIGGER ALL;')] });
  assert.equal(control(undone, 'T19').status, 'fail');
});

test('a schema this check does not know is incomplete, and names what was not judged', () => {
  project({ 'db/schema.sql': 'CREATE TABLE production_order (id int PRIMARY KEY);\nCREATE TABLE lot_use (order_id int, lot text);\nCREATE TABLE delivery (id int, customer text);\n' }, (dir) => {
    const report = runCheck(dir);
    assert.equal(report.verdict, 'incomplete');
    assert.equal(report.summary.failed, 0);
    for (const id of ['T07', 'T08', 'T10', 'T12']) {
      assert.equal(control(report, id).status, 'not_checked', id);
      assert.equal(control(report, id).scope, 'this kit and copies of it');
    }
    const text = formatCheckReport(report);
    assert.match(text.split('\n')[0], /^Verdict: INCOMPLETE\./);
    assert.match(text, /\[NOT CHECKED\] T08/);
  });
});

test('nothing read is never a pass: empty folder, CP949, too large, packed dump', () => {
  // "CREATE TABLE" with a Korean comment, saved as CP949.
  const cp949 = Buffer.concat([Buffer.from('-- '), Buffer.from([0xc7, 0xb0, 0xb8, 0xf1]), Buffer.from('\nCREATE TABLE item (id int);\n')]);
  for (const [label, files, reason] of [
    ['empty', {}, null],
    ['CP949', { 'a.sql': cp949 }, 'INVALID_UTF8'],
    ['too large', { 'a.sql': Buffer.alloc(LIMITS.fileBytes + 1, 0x20) }, 'OVERSIZED_FILE'],
    ['packed', { 'dump.sql.gz': Buffer.from([0x1f, 0x8b]) }, 'UNSUPPORTED_FORMAT'],
  ]) {
    project(files, (dir) => {
      const report = runCheck(dir);
      assert.equal(report.verdict, 'incomplete', label);
      assert.deepEqual([checkExitCode(report, false), checkExitCode(report, true)], [3, 3], label);
      assert.ok(report.incompleteReasons.length, label);
      if (!reason) return;
      assert.equal(report.skippedByReason[reason], 1, label);
      assert.ok(report.skipped[0].hint, label);
    });
  }
});

test('one unreadable file next to a sound kit takes the pass away', () => {
  const skipped = [{ file: 'old.sql', reason: 'INVALID_UTF8' }];
  const report = evaluateControls({ ...full, skipped, skippedByReason: { INVALID_UTF8: 1 } });
  assert.equal(report.summary.failed, 0);
  assert.equal(report.verdict, 'incomplete');
  assert.match(report.incompleteReasons.join(), /old\.sql/);
});

test('UTF-16 files with a byte order mark are read', () => {
  const sql = 'CREATE FUNCTION f() RETURNS int LANGUAGE sql\nSECURITY DEFINER\nAS $$ SELECT 1 $$; -- 품목\n';
  const little = Buffer.from(`\ufeff${sql}`, 'utf16le');
  for (const [label, bytes] of [['little endian', little], ['big endian', Buffer.from(little).swap16()]]) {
    project({ 'a.sql': bytes }, (dir) => {
      const report = runCheck(dir);
      assert.equal(report.summary.filesSkipped, 0, label);
      assert.equal(control(report, 'T18').status, 'fail', label);
      assert.equal(control(report, 'T18').findings[0].line, 1, label);
    });
  }
});

test('exit codes and an unknown profile on the command line', () => {
  const check = (...args) => cli('check', ...args);
  project({ 'a.sql': "SELECT to_date(x, 'YYMMDD') FROM t;" }, (dir) => {
    // The tables of the kits are missing here, so not everything could be checked.
    assert.equal(check('--project', dir).status, 3);
    assert.equal(check('--project', dir, '--fail-on-finding').status, 2);
    const wrong = check('--project', dir, '--profile', 'fulll');
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /Unknown profile "fulll"/);
  });
  project({}, (dir) => assert.equal(check('--project', dir).status, 3));
});

test('every control has a scope, and SECURITY.md states the limits of the scanner', () => {
  const scopes = new Set(CONTROL_DEFS.map((d) => d.scope));
  assert.deepEqual([...scopes].sort(), ['any PostgreSQL project', 'this kit and copies of it']);
  const text = fs.readFileSync(path.join(ROOT, 'SECURITY.md'), 'utf8');
  const [, file, total, count] = /\((\d+) MiB\) and total scan \((\d+) MiB \/ ([\d,]+) files\)/.exec(text) || [];
  assert.deepEqual([Number(file) * 1024 ** 2, Number(total) * 1024 ** 2, Number(count?.replace(/,/g, ''))], [LIMITS.fileBytes, LIMITS.totalBytes, LIMITS.files]);
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'controls.md'), 'utf8');
  for (const d of CONTROL_DEFS) {
    const row = doc.split('\n').find((l) => l.startsWith(`| \`${d.id}\` | ${d.scope === 'any PostgreSQL project' ? '일반' : '키트'} |`));
    assert.ok(row, `docs/controls.md states the scope of ${d.id}`);
  }
});
