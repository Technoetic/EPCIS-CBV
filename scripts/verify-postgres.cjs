#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { verifyFull, verifyLite } = require('./verify-scenarios.cjs');

const PLUGIN_ROOT = path.resolve(__dirname, '..');

const USAGE = [
  'Usage:',
  '  node scripts/verify-postgres.cjs --disposable postgresql://USER@127.0.0.1:PORT/DATABASE [--profile full|lite|both] [--pg-bin <dir>] [--integration-python <python>] [--upgrade-test] [--json]',
  '  node scripts/verify-postgres.cjs --pg-bin <dir> [--profile full|lite|both] [--integration-python <python>] [--upgrade-test] [--json]',
  '',
  'Safety: Only loopback hosts (127.0.0.1 / ::1) are permitted. Supply fixture password via PGTRACE_FIXTURE_PASSWORD or PGPASSWORD.',
].join('\n');

function parseArgs(argv) {
  const opts = { profile: 'both', json: false, disposable: '', pgBin: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--json') opts.json = true;
    else if (a === '--disposable') opts.disposable = argv[++i] || '';
    else if (a === '--pg-bin') opts.pgBin = argv[++i] || '';
    else if (a === '--upgrade-test') opts.upgradeTest = true;
    else if (a === '--integration-python') {
      opts.integrationPython = argv[++i];
      if (!opts.integrationPython || opts.integrationPython.startsWith('-')) throw new Error('Expected a Python executable');
    }
    else if (a === '--profile') opts.profile = argv[++i] || '';
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!['full', 'lite', 'both'].includes(opts.profile)) {
    throw new Error(`Invalid --profile "${opts.profile}": expected full, lite, or both`);
  }
  if ((opts.integrationPython || opts.upgradeTest) && opts.profile === 'lite') throw new Error('Integration checks require the Full kit');
  if (!opts.disposable && !opts.pgBin) throw new Error(USAGE);
  return opts;
}

function parseLoopbackDsn(raw) {
  const u = new URL(raw);
  if (!['postgres:', 'postgresql:'].includes(u.protocol)) {
    throw new Error('DSN must use postgres:// or postgresql://');
  }
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname)) {
    throw new Error(`Refusing non-loopback host "${u.hostname}". Only disposable loopback fixtures are allowed.`);
  }
  if (u.password) {
    throw new Error('Do not pass passwords inside the URL; set PGTRACE_FIXTURE_PASSWORD or PGPASSWORD instead.');
  }
  const db = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (u.search || u.hash || !/^[a-zA-Z_][a-zA-Z_0-9-]{0,62}$/.test(db) ||
      !/^[a-zA-Z_][a-zA-Z_0-9-]{0,62}$/.test(decodeURIComponent(u.username))) {
    throw new Error('Use plain user and database names without DSN parameters.');
  }
  if (!u.port || !u.username || !db || Number(u.port) === 0) {
    throw new Error('Loopback DSN must include explicit port, user, and database.');
  }
  return {
    host: u.hostname === '[::1]' ? '::1' : '127.0.0.1',
    port: Number(u.port),
    user: decodeURIComponent(u.username),
    database: db,
  };
}

function pgTool(pgBin, name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  return pgBin ? path.join(pgBin, exe) : exe;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// Keep inherited libpq routing options out of the disposable cluster. Explicit
// PGHOSTADDR and PGSERVICE settings can otherwise override a loopback host.
function fixtureEnvironment(env = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)));
  return { ...inherited, PGCLIENTENCODING: 'UTF8', ...env };
}

function runProc(cmd, args, { env, input } = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    env: fixtureEnvironment(env),
    input,
    windowsHide: true,
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return res;
}

function psqlExec(conn, pgBin, { db, user, file, sql, vars = {}, expectFail = false }) {
  const password = process.env.PGTRACE_FIXTURE_PASSWORD || process.env.PGPASSWORD || '';
  const args = [
    '-X',
    '-q',
    '-v', 'ON_ERROR_STOP=1',
    '-h', conn.host,
    '-p', String(conn.port),
    '-U', user || conn.user,
    '-d', db || conn.database,
    '-A',
    '-t',
    '-F', '|',
  ];
  for (const [k, v] of Object.entries(vars)) {
    args.push('-v', `${k}=${v}`);
  }
  if (file) args.push('-f', file);
  const res = runProc(pgTool(pgBin, 'psql'), args, {
    env: password ? { PGPASSWORD: password } : {},
    input: file ? undefined : sql,
  });
  if (expectFail) {
    assert.notEqual(res.status, 0, `Expected psql failure but succeeded.\nSQL: ${sql || file}\nOUT: ${res.stdout}`);
    return res;
  }
  if (res.status !== 0) {
    throw new Error(`psql failed (${res.status}) on ${file || 'inline SQL'}:\n${res.stderr}\n${res.stdout}`);
  }
  return res;
}

function linesOf(stdout) {
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

async function startDisposableCluster(pgBin) {
  const port = await getFreePort();
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtrace-pg-'));
  const dataDir = path.join(baseDir, 'data');
  const logFile = path.join(baseDir, 'pg.log');

  const password = crypto.randomBytes(32).toString('hex');
  const pwfile = path.join(baseDir, 'initial-password');
  fs.writeFileSync(pwfile, password + '\n', { flag: 'wx', mode: 0o600 });
  let init;
  try {
    init = runProc(pgTool(pgBin, 'initdb'), [
      '-D', dataDir, '-U', 'postgres',
      '--encoding=UTF8', '--locale=C', '--data-checksums',
      '--auth=scram-sha-256', '--pwfile', pwfile,
    ]);
  } finally {
    fs.unlinkSync(pwfile);
  }
  if (init.status !== 0) {
    fs.rmSync(baseDir, { recursive: true, force: true });
    throw new Error(`initdb failed:\n${init.stderr}\n${init.stdout}`);
  }

  fs.appendFileSync(
    path.join(dataDir, 'postgresql.conf'),
    `\nlisten_addresses = '127.0.0.1'\nport = ${port}\nshared_preload_libraries = 'pg_stat_statements'\n`,
    'utf8',
  );

  // Use stdio: 'ignore' so background postgres.exe does not inherit spawnSync pipes on Windows
  const start = spawnSync(pgTool(pgBin, 'pg_ctl'), [
    '-D', dataDir,
    '-l', logFile,
    '-w',
    'start',
  ], {
    stdio: 'ignore',
    env: fixtureEnvironment(),
    windowsHide: true,
    shell: false,
  });
  if (start.error) {
    fs.rmSync(baseDir, { recursive: true, force: true });
    throw start.error;
  }
  if (start.status !== 0) {
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    fs.rmSync(baseDir, { recursive: true, force: true });
    throw new Error(`pg_ctl start failed (${start.status}):\n${log}`);
  }

  return {
    password,
    conn: { host: '127.0.0.1', port, user: 'postgres', database: 'postgres' },
    stop() {
      const stopped = runProc(pgTool(pgBin, 'pg_ctl'), ['-D', dataDir, '-m', 'fast', '-w', 'stop']);
      if (stopped.status !== 0 || fs.existsSync(path.join(dataDir, 'postmaster.pid'))) throw new Error('Disposable cluster did not stop');
      assert.equal(path.dirname(path.resolve(baseDir)), path.resolve(os.tmpdir()));
      fs.rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

// The migration test uses only the released v0.1.0 SQL from this repository.
function verifyUpgrade(exec, db, kitSql, checks) {
  const base = 'a45ac9644b3bd89e07f8194a0b1bcc4a04ff738f';
  const sources = ['00_database_roles', '01_schema_core', '02_partitions_native', '03_functions',
    '04_audit_ledger', '05_rls_and_grants', '06_autovacuum', '07_demo_seed'];
  const original = sources.map(name => {
    const result = runProc('git', ['-C', PLUGIN_ROOT, 'show', `${base}:kits/full/sql/${name}.sql`]);
    assert.equal(result.status, 0, 'Upgrade test needs the published v0.1.0 Git commit in the checkout');
    return result.stdout;
  });
  exec({ sql: `CREATE DATABASE "${db}" TEMPLATE = template0 ENCODING = 'UTF8';` });
  const sql = text => linesOf(exec({ db, sql: text }).stdout);
  const file = path.join(kitSql, '..', 'migrations', 'from_0_1_0.sql');
  const migrate = (expectFail = false) => exec({ db, file, expectFail });
  sql(original.join('\n'));
  const duplicates = sql(`INSERT INTO trace.test_measurements
    SELECT meas_id, plant_id, exec_id, unit_id, test_step_code, spec_version, overall_pass,
           measurements, '2027-01-11 10:00+00' FROM trace.test_measurements LIMIT 1 RETURNING meas_id;`);
  assert.equal(duplicates.length, 1);
  assert.match(migrate(true).stderr, /legacy duplicate/);
  assert.deepEqual(sql(`SELECT to_regclass('trace.ingest_receipts') IS NULL,count(*)
     FROM trace.test_measurements;`), ['t|6']);
  sql("DELETE FROM trace.test_measurements WHERE measured_at='2027-01-11 10:00+00';");
  // Force a late error after receipt backfill to exercise transactional rollback.
  sql('CREATE TABLE trace.flow_edges(sentinel int);');
  assert.match(migrate(true).stderr, /flow_edges/);
  assert.deepEqual(sql(`SELECT to_regclass('trace.ingest_receipts') IS NULL,
    pg_get_userbyid(proowner) FROM pg_proc WHERE oid='trace.enforce_equipment_calibration()'::regprocedure;`),
  ['t|trace_ri_guard']);
  sql('DROP TABLE trace.flow_edges;');
  sql(`CREATE TABLE archive.test_measurements_p20250901 AS
      SELECT gen_random_uuid() AS meas_id, plant_id, '2025-09-16 00:00Z'::timestamptz AS measured_at
      FROM trace.test_measurements LIMIT 1;`);
  checks.push('full.24_upgrade_duplicate_preflight_and_late_failure_rollback');

  const totals = `SELECT (SELECT count(*) FROM mes.serialized_units),
      (SELECT count(*) FROM trace.unit_genealogy), (SELECT count(*) FROM trace.operation_executions),
      (SELECT count(*) FROM trace.test_measurements), (SELECT count(*) FROM audit.trace_events);`;
  const before = sql(totals);
  assert.equal(linesOf(migrate().stdout).length, 0);
  assert.deepEqual(sql(totals), before);
  assert.deepEqual(sql('SELECT stream,count(*) FROM trace.ingest_receipts GROUP BY stream ORDER BY stream;'),
    ['measurement|6','operation|9']);
  assert.deepEqual(sql(`BEGIN; SET LOCAL ROLE mes_app_rw; SET LOCAL app.plant_id='10';
    SELECT count(*) FROM trace.recall_nodes(10,trace.recall_root(10,'SUP-LOT-99881')) WHERE node_type='U';
    SELECT result_status FROM trace.record_operation_with_interlock(10::smallint,
    'FG-20261215-000121','EOL_TEST',20::smallint,10::smallint,
    (SELECT equip_id FROM master.equipment_hierarchy WHERE equip_code='ST-AOI-01'),
    'op.demo','PASS',NULL,'2026-12-15 08:20+09','2026-12-15 08:20:05+09','DEMO-FG000121-20');
    ROLLBACK;`), ['4','IDEMPOTENCY_CONFLICT']);
  assert.match(migrate(true).stderr, /already applied/);
  assert.deepEqual(sql(totals), before);
  checks.push('full.25_upgrade_backfill_preservation_and_reentry_guard');
}

// v0.2.0 databases may already have URI mappings, corrections and live
// transformation edges. Check a failed upgrade as well as an actual one.
function verifyEpcisUpgrade(exec, db, kitSql, checks) {
  const base = '942f41ef799ef5c28a5a1d514477d9197398b28c';
  function previous(file) {
    const r = runProc('git', ['-C', PLUGIN_ROOT, 'show', base + ':kits/full/' + file]);
    assert.equal(r.status, 0, 'The v0.2.0 Git commit is required for --upgrade-test');
    return r.stdout;
  }
  const fixture = name => "'" + previous('examples/epcis/' + name + '.json').replaceAll("'", "''") + "'::jsonb";
  const original = previous('install.sql').replace(/^\\ir (sql\/\w+\.sql)\s*$/gm, (_, file) => previous(file) + '\n');
  exec({ sql: `CREATE DATABASE "${db}" TEMPLATE = template0 ENCODING = 'UTF8';` });
  const sql = text => linesOf(exec({ db, sql: text }).stdout);
  const app = "BEGIN; SET LOCAL ROLE mes_app_rw; SET LOCAL app.plant_id='10';";
  const bind = name => `SELECT * FROM trace.capture_transformations(10,${fixture(name)},${fixture('bindings')});`;
  sql(original + '\n' + previous('sql/07_demo_seed.sql'));
  assert.deepEqual(sql(app + bind('transformation') + bind('correction') + 'COMMIT;'), ['1|0|0', '1|0|1']);
  const snapshot = 'SELECT * FROM trace.epcis_materials ORDER BY node_id,side,epc;' +
    'SELECT plant_id,event_id,node_id,event_at,body,declaration FROM trace.epcis_events ORDER BY event_id;';
  const before = sql(snapshot);
  const file = path.join(kitSql, '..', 'migrations', 'from_0_2_0.sql');
  const migrate = (expectFail = false) => exec({ db, file, expectFail });
  sql('CREATE TABLE trace.epcis_history (sentinel int);');
  assert.match(migrate(true).stderr, /epcis_history/);
  assert.deepEqual(sql("SELECT count(*) FROM pg_attribute WHERE attrelid='trace.epcis_events'::regclass AND attname='recorded_at';"), ['0']);
  assert.deepEqual(sql(snapshot), before);
  sql('DROP TABLE trace.epcis_history;');
  migrate();
  assert.deepEqual(sql(snapshot), before);
  assert.deepEqual(sql(app + bind('correction') +
    'SELECT count(*),bool_and(migrated),bool_and(recorded_at IS NOT NULL) FROM trace.epcis_history;' +
    'SELECT count(*) FROM trace.epcis_effective; ROLLBACK;'), ['0|2|0', '3|t|t', '1']);
  assert.match(migrate(true).stderr, /already applied/);
  assert.deepEqual(sql(snapshot), before);
  checks.push('full.35_epcis_02_upgrade_rollback_existing_corrections_and_reentry');
}

function verifyRecallLogin(conn, pgBin, dbName, checks) {
  // Never change the password or memberships of an operator-owned role.
  // A short-lived login must be able to read under the kit's existing QA grants.
  const user = 'pgtrace_recall_' + crypto.randomBytes(10).toString('hex');
  const pwd = crypto.randomBytes(32).toString('hex');
  const host = conn.host === '::1' ? '[::1]' : conn.host;
  const endpoint = `postgresql://${user}@${host}:${conn.port}/${dbName}`;
  const cli = (command, ...args) => runProc(process.execPath, [
    path.join(__dirname, 'epcis.cjs'), command, '--db', endpoint, '--plant', '10',
    ...(pgBin ? ['--pg-bin', pgBin] : []), ...args,
  ], { env: { PGPASSWORD: pwd } });
  const example = file => path.join(PLUGIN_ROOT, 'kits', 'full', 'examples', 'epcis', file);
  const root = JSON.parse(fs.readFileSync(example('r7.json'), 'utf8')).epcisBody.eventList[0].inputQuantityList[0].epcClass;
  const expiry = new Date(Date.now() + 5 * 60000).toISOString();
  psqlExec(conn, pgBin, { sql: `CREATE ROLE ${user} LOGIN NOINHERIT PASSWORD '${pwd}' VALID UNTIL '${expiry}' IN ROLE qa_recall_ro;` });
  try {
    const query = cli('query', '--where', example('r7-query.json'));
    assert.equal(query.status, 0, query.stderr);
    assert.equal(JSON.parse(query.stdout).epcisBody.queryResults.resultsBody.eventList.length, 1);
    const recall = cli('trace', '--root', root);
    assert.equal(recall.status, 0, recall.stderr);
    assert.deepEqual(JSON.parse(recall.stdout).counts, { produced: 2, producedLots: 0, shipped: 1, shippedLots: 0,
      received: 1, receivedLots: 0, nonConformant: 1 });
    const denied = cli('capture', '--file', example('r7.json'));
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /42501/);
    assert.ok(!denied.stderr.includes(pwd));
    checks.push('full.36_epcis_qa_login_query_trace_and_write_denied');
  } finally {
    psqlExec(conn, pgBin, { sql: `DROP ROLE ${user};` });
  }
}

function verifyFullProfile(conn, pgBin, integrationPython = '', upgradeTest = false) {
  const tag = crypto.randomBytes(4).toString('hex');
  const dbName = `pgtrace_full_${tag}`;
  const upgradeDb = `pgtrace_upgrade_${tag}`;
  const epcisUpgradeDb = `pgtrace_upgrade02_${tag}`;
  const restoreDb = `pgtrace_restore_${tag}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtrace-dump-'));
  const kitSql = path.join(PLUGIN_ROOT, 'kits', 'full', 'sql');
  const checks = [];

  try {
    psqlExec(conn, pgBin, {
      sql: `CREATE DATABASE "${dbName}" ENCODING = 'UTF8' LOCALE_PROVIDER = builtin BUILTIN_LOCALE = 'C.UTF-8' LOCALE = 'C' TEMPLATE = template0;`,
    });

    const installation = psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, '..', 'install.sql') });
    assert.equal(linesOf(installation.stdout).length, 0, 'Full installation must report zero missing RLS policies');
    psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, '07_demo_seed.sql') });
    checks.push('full.01_apply_all_scripts_and_zero_missing_rls');

    // UUIDv7 RFC 9562 version/variant verification
    const u7 = linesOf(psqlExec(conn, pgBin, { db: dbName, sql: 'SELECT trace.uuidv7()::text;' }).stdout)[0];
    assert.match(u7, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    checks.push('full.02_uuidv7_rfc9562_format');

    // Backward genealogy (Query 1 -> 3 rows)
    const q1 = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q01_backward_genealogy.sql') }).stdout);
    assert.equal(q1.length, 3, `Query 1 expected 3 rows, got ${q1.length}`);
    assert.ok(q1.some((l) => l.includes('SUP-LOT-99881')), 'Query 1 must reach SUP-LOT-99881');
    checks.push('full.03_backward_genealogy_3_rows');

    // Forward recall + customer notification (Query 2)
    const q2 = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q02_forward_recall.sql') }).stdout);
    assert.ok(q2.some((l) => l.startsWith('FG-MOD-01|MOUNTED|2|1|1|')), `Unexpected Q2 summary: ${q2.join('\n')}`);
    assert.ok(q2.some((l) => l.startsWith('CUST-A|Demo Customer A|1|{SHP-20261216-001}|')), 'Q2 must notify CUST-A');
    assert.ok(!q2.some((l) => l.includes('CUST-B')), 'Q2 must exclude clean CUST-B');
    checks.push('full.04_forward_recall_and_customer_notification');
    verifyFull({ kitSql, linesOf, checks, exec: args => psqlExec(conn, pgBin, { ...args, db: dbName }) });

    // Calibration overlap & expired calibration negative tests
    const overlap = psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `INSERT INTO master.equipment_calibrations (equip_id, valid_period, cert_no, calibrated_by, calibration_status)
            SELECT equip_id, '[2026-07-01 00:00+09,2026-08-01 00:00+09)'::tstzrange, 'CAL-DUP', 'lab', 'VALID'
            FROM master.equipment_hierarchy WHERE equip_code = 'ST-AOI-01';`,
    });
    assert.match(overlap.stderr, /ex_equip_cal_no_overlap|conflicting key value/i);

    const expired = psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `SELECT * FROM trace.record_operation_with_interlock(
              10::smallint, 'FG-20261215-000123', 'EOL_TEST', 20::smallint, 10::smallint,
              (SELECT equip_id FROM master.equipment_hierarchy WHERE equip_code = 'ST-TRQ-02'),
              'op.kim', 'PASS', NULL, '2026-12-15 14:00:00+09', '2026-12-15 14:00:04+09', 'K-EXPIRED-1');`,
    });
    assert.match(expired.stderr, /Calibration violation/i);

    const delCal = psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `DELETE FROM master.equipment_calibrations WHERE cert_no = 'CAL-AOI-2026-01';`,
    });
    assert.match(delCal.stderr, /Calibration in use/i);
    checks.push('full.05_calibration_exclusion_and_trigger_enforcement');

    // Hold containment propagation (idempotent) + interlock negative & positive cases
    const h1 = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q03_contain_in_plant_holds.sql') }).stdout);
    assert.equal(h1.length, 1, 'Expected 1 in-plant UNIT hold created for FG-20261215-000123');
    const h2 = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q03_contain_in_plant_holds.sql') }).stdout);
    assert.equal(h2.length, 0, 'Second containment run must be idempotent (0 rows)');

    const ilHold = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      sql: `SELECT result_status FROM trace.record_operation_with_interlock(
              10::smallint, 'FG-20261215-000123', 'EOL_TEST', 20::smallint, 10::smallint,
              (SELECT equip_id FROM master.equipment_hierarchy WHERE equip_code = 'ST-AOI-01'),
              'op.kim', 'PASS', NULL, '2026-12-15 14:00:00+09', '2026-12-15 14:00:04+09', 'K-HELD-1');`,
    }).stdout)[0];
    assert.equal(ilHold, 'INTERLOCK_HOLD');

    const ilShip = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      sql: `SELECT result_status FROM trace.record_operation_with_interlock(
              10::smallint, 'FG-20261215-000121', 'EOL_TEST', 30::smallint, 20::smallint,
              (SELECT equip_id FROM master.equipment_hierarchy WHERE equip_code = 'ST-AOI-01'),
              'op.kim', 'PASS', NULL, '2026-12-16 14:00:00+09', '2026-12-16 14:00:04+09', 'K-SHIP-1');`,
    }).stdout)[0];
    assert.equal(ilShip, 'INTERLOCK_SHIPPED');

    // Release unit hold, test routing skip -> OK -> DUPLICATE_IGNORED
    psqlExec(conn, pgBin, {
      db: dbName,
      sql: `UPDATE trace.quality_holds SET hold_status = 'RELEASED', released_by = 'qa.mgr', released_at = now()
            WHERE target_unit_id = '019b21c0-0001-7000-8000-000000000001'::uuid;`,
    });
    const ilRoute = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      sql: `SELECT result_status FROM trace.record_operation_with_interlock(
              10::smallint, 'FG-20261215-000123', 'PACK', 30::smallint, 20::smallint,
              (SELECT equip_id FROM master.equipment_hierarchy WHERE equip_code = 'ST-AOI-01'),
              'op.kim', 'PASS', NULL, '2026-12-15 14:00:00+09', '2026-12-15 14:00:04+09', 'K-ROUTE-1');`,
    }).stdout)[0];
    assert.equal(ilRoute, 'INTERLOCK_ROUTING');

    const ilOk = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      sql: `SELECT result_status || '|' || result_exec_id::text FROM trace.record_operation_with_interlock(
              10::smallint, 'FG-20261215-000123', 'EOL_TEST', 20::smallint, 10::smallint,
              (SELECT equip_id FROM master.equipment_hierarchy WHERE equip_code = 'ST-AOI-01'),
              'op.kim', 'PASS', NULL, '2026-12-15 14:00:00+09', '2026-12-15 14:00:04+09', 'K-FG000123-20');`,
    }).stdout)[0];
    const [okStatus, okExecId] = ilOk.split('|');
    assert.equal(okStatus, 'OK');

    const ilDup = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      sql: `SELECT result_status || '|' || result_exec_id::text FROM trace.record_operation_with_interlock(
              10::smallint, 'FG-20261215-000123', 'EOL_TEST', 20::smallint, 10::smallint,
              (SELECT equip_id FROM master.equipment_hierarchy WHERE equip_code = 'ST-AOI-01'),
              'op.kim', 'PASS', NULL, '2026-12-15 14:00:00+09', '2026-12-15 14:00:04+09', 'K-FG000123-20');`,
    }).stdout)[0];
    assert.equal(ilDup, `DUPLICATE_IGNORED|${okExecId}`);
    checks.push('full.06_containment_and_interlock_matrix');

    // Rework atomic replacement + WHERE EXISTS no-op guard + double-mount constraint
    const rw1 = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q04_rework_replace.sql') }).stdout);
    assert.equal(rw1.length, 1, 'First rework swap must return 1 combined row');

    const rwNoop = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      file: path.join(kitSql, 'queries', 'q04_rework_replace.sql'),
      vars: { bom_position: 'NON_EXISTENT_SLOT' },
    }).stdout);
    assert.equal(rwNoop.length, 0, 'Invalid slot rework must be a 0-row no-op');

    const dblMount = psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `INSERT INTO trace.unit_genealogy (plant_id, parent_unit_id, child_unit_id, bom_position)
            VALUES (10, '019b21c0-0001-7000-8000-000000000122'::uuid, '019b21c0-0009-7000-8000-000000000099'::uuid, 'PCB_ALT');`,
    });
    assert.match(dblMount.stderr, /uq_gen_single_mounted_child/i);
    checks.push('full.07_atomic_rework_where_exists_and_single_mount');

    // GS1 parser, YYMMDD DD=00 date converter & serial block pre-allocation
    const gs1Res = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      sql: `SELECT (mes.parse_gs1_barcode(']d2010880123456789310LOT-A' || chr(29) || '1727120021SN-99')->>'lot_no')
              || '|' || mes.gs1_yymmdd_to_date('271200', DATE '2026-12-15')::text
              || '|' || mes.gs1_yymmdd_to_date('280200', DATE '2026-12-15')::text
              || '|' || mes.gs1_yymmdd_to_date('990101', DATE '2026-12-15')::text;`,
    }).stdout)[0];
    assert.equal(gs1Res, 'LOT-A|2027-12-31|2028-02-29|1999-01-01');

    const blk = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      sql: `SELECT start_seq || '-' || end_seq FROM mes.allocate_serial_block(10::smallint, 'LINE-A', DATE '2026-12-15', 500)
            UNION ALL
            SELECT start_seq || '-' || end_seq FROM mes.allocate_serial_block(10::smallint, 'LINE-A', DATE '2026-12-15', 500);`,
    }).stdout);
    assert.deepEqual(blk, ['1-500', '501-1000']);

    psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `SELECT * FROM mes.allocate_serial_block(10::smallint, 'LINE-A', DATE '2026-12-15', 0);`,
    });
    checks.push('full.08_gs1_parser_eom_date_and_serial_blocks');

    // Multi-plant RLS isolation (Plant 10 vs Plant 20 + unset + post-tx empty + leaf direct deny)
    psqlExec(conn, pgBin, {
      db: dbName,
      sql: `INSERT INTO master.plants (plant_id, plant_code, plant_name) VALUES (20, 'P20', 'Plant 20');
            INSERT INTO mes.serialized_units (plant_id, item_id, serial_no, work_date, shift_code)
            SELECT 20, item_id, 'FG-P20-0001', DATE '2026-12-15', 'DAY' FROM master.items WHERE item_code = 'FG-MOD-01';`,
    });

    const rlsChecks = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      sql: `SET ROLE mes_app_rw;
            SELECT 'unset|' || (SELECT count(*) FROM mes.serialized_units) || '|' || (SELECT count(*) FROM audit.trace_events) || '|' || (SELECT count(*) FROM mes.shipments);
            BEGIN;
            SELECT set_config('app.plant_id', '10', true);
            SELECT 'p10|' || (SELECT count(*) FROM mes.serialized_units) || '|' || (SELECT count(*) FROM mes.shipments);
            SELECT set_config('app.plant_id', '20', true);
            SELECT 'p20|' || (SELECT count(*) FROM mes.serialized_units) || '|' || (SELECT count(*) FROM mes.shipments);
            COMMIT;
            SELECT 'after|' || (SELECT count(*) FROM mes.serialized_units);`,
    }).stdout);
    assert.ok(rlsChecks.includes('unset|0|0|0'), `Expected unset 0 rows, got: ${rlsChecks}`);
    assert.ok(rlsChecks.includes('p10|7|2'), `Expected Plant 10 rows (7 units, 2 shipments), got: ${rlsChecks}`);
    assert.ok(rlsChecks.includes('p20|1|0'), `Expected Plant 20 rows (1 unit, 0 shipments), got: ${rlsChecks}`);
    assert.ok(rlsChecks.includes('after|0'), `Expected post-tx 0 rows via NULLIF guard, got: ${rlsChecks}`);

    psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `SET ROLE mes_app_rw; SELECT count(*) FROM trace.operation_executions_p20261201;`,
    });
    psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `SET ROLE mes_app_rw; SET row_security = off; SELECT count(*) FROM mes.serialized_units;`,
    });
    checks.push('full.09_multi_plant_rls_and_leaf_isolation');

    // Audit ledger immutability, PUBLIC revoke, chain verify & simulated tamper/tail-truncation detection
    psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `DELETE FROM audit.trace_events WHERE audit_id = (SELECT min(audit_id) FROM audit.trace_events);`,
    });
    psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `SET ROLE mes_app_rw;
            CREATE TEMP TABLE pg_temp.forged (plant_id smallint, hold_id text);
            CREATE TRIGGER trg_forge AFTER INSERT ON pg_temp.forged FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();`,
    });
    const auditClean = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q06_audit_integrity_verify.sql') }).stdout);
    assert.equal(auditClean.length, 0, `Audit chain must be clean (0 rows), got: ${auditClean}`);

    // Simulate tail deletion under session_replication_role = replica inside rolled-back tx -> Check B catches it!
    const tailDetect = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      sql: `BEGIN;
            SET LOCAL session_replication_role = replica;
            DELETE FROM audit.trace_events
            WHERE (plant_id, stream_key, chain_seq) IN (
              SELECT plant_id, stream_key, max(chain_seq)
              FROM audit.trace_events GROUP BY 1, 2 LIMIT 1
            );
            SELECT count(*) FROM audit.chain_heads h
            LEFT JOIN (SELECT plant_id, stream_key, max(chain_seq) AS max_seq FROM audit.trace_events GROUP BY 1, 2) t
              USING (plant_id, stream_key)
            WHERE COALESCE(t.max_seq, 0) <> h.last_seq;
            ROLLBACK;`,
    }).stdout);
    assert.equal(tailDetect[tailDetect.length - 1], '1', 'Tail-truncation check must catch deleted tail row');
    checks.push('full.10_audit_immutability_revoke_and_tail_detection');

    // PgBouncer user_lookup + Inspection certificate + Day-2 diagnostics + Partition pruning
    const lookup = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      sql: `SELECT count(*) FROM pgbouncer.user_lookup('mes_app_rw')
            UNION ALL SELECT count(*) FROM pgbouncer.user_lookup('postgres')
            UNION ALL SELECT count(*) FROM pgbouncer.user_lookup('trace_owner');`,
    }).stdout);
    assert.deepEqual(lookup, ['1', '0', '0']);

    const cert = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q05_inspection_certificate.sql') }).stdout);
    assert.equal(cert.length, 2, `Expected 2 inspection rows for FG-20261215-000121, got ${cert.length}`);

    psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q07_day2_diagnostics.sql') });

    const plan = psqlExec(conn, pgBin, {
      db: dbName,
      sql: `EXPLAIN (COSTS OFF) SELECT count(*) FROM trace.operation_executions
            WHERE executed_at >= '2026-12-01 00:00+09' AND executed_at < '2026-12-31 00:00+09';`,
    }).stdout;
    assert.match(plan, /operation_executions_p20261201/);
    assert.doesNotMatch(plan, /operation_executions_p20261001/);
    checks.push('full.11_pgbouncer_lookup_diagnostics_and_pruning');

    if (integrationPython) {
      const result = runProc(integrationPython, ['-B', '-X', 'utf8', path.join(__dirname, 'verify-edge.py')], {
        env: { PGPASSWORD: process.env.PGTRACE_FIXTURE_PASSWORD || process.env.PGPASSWORD || '' },
        input: JSON.stringify({ host: conn.host, port: conn.port, user: conn.user, database: dbName }),
      });
      assert.equal(result.status, 0, 'Live edge and history checks failed.\n' + result.stderr);
      assert.equal(result.stdout.trim(), 'OK');
      checks.push('full.21_live_edge_verified_retries_cold_receipts_and_quarantine');
      checks.push('full.22_concurrent_retries_and_operation_conflicts');
      checks.push('full.23_generated_split_rework_shipment_histories');
    }

    // Cold partition pg_dump --compress=zstd:3 + filtered pg_restore parity
    const dumpPath = path.join(tmpDir, 'opexec_20261201.dump.zst');
    const listPath = path.join(tmpDir, 'restore.list');
    const expectedRows = Number(
      linesOf(psqlExec(conn, pgBin, { db: dbName, sql: 'SELECT count(*) FROM trace.operation_executions_p20261201;' }).stdout)[0],
    );
    psqlExec(conn, pgBin, {
      db: dbName,
      sql: `ALTER TABLE trace.operation_executions DETACH PARTITION trace.operation_executions_p20261201;
            ALTER TABLE trace.operation_executions_p20261201 SET SCHEMA archive;
            ALTER TABLE archive.operation_executions_p20261201 ALTER COLUMN exec_id DROP DEFAULT;`,
    });
    const pwEnv = process.env.PGTRACE_FIXTURE_PASSWORD || process.env.PGPASSWORD
      ? { PGPASSWORD: process.env.PGTRACE_FIXTURE_PASSWORD || process.env.PGPASSWORD }
      : {};
    const dumpRes = runProc(
      pgTool(pgBin, 'pg_dump'),
      ['-h', conn.host, '-p', String(conn.port), '-U', conn.user, '-d', dbName, '-t', 'archive.operation_executions_p20261201', '--format=custom', '--compress=zstd:3', '-f', dumpPath],
      { env: pwEnv },
    );
    assert.equal(dumpRes.status, 0, `pg_dump failed: ${dumpRes.stderr}`);

    const listRes = runProc(pgTool(pgBin, 'pg_restore'), ['-l', dumpPath], { env: pwEnv });
    assert.equal(listRes.status, 0, `pg_restore -l failed: ${listRes.stderr}`);
    const filteredList = listRes.stdout
      .split(/\r?\n/)
      .filter((l) => !/(FK CONSTRAINT|POLICY|ROW SECURITY)/i.test(l))
      .join('\n');
    fs.writeFileSync(listPath, filteredList, 'utf8');

    psqlExec(conn, pgBin, { sql: `CREATE DATABASE "${restoreDb}" TEMPLATE = template0 ENCODING = 'UTF8';` });
    psqlExec(conn, pgBin, { db: restoreDb, sql: 'CREATE SCHEMA archive;' });
    const restRes = runProc(
      pgTool(pgBin, 'pg_restore'),
      ['-h', conn.host, '-p', String(conn.port), '-U', conn.user, '--no-owner', '--no-privileges', '-L', listPath, '-d', restoreDb, dumpPath],
      { env: pwEnv },
    );
    assert.equal(restRes.status, 0, `pg_restore failed: ${restRes.stderr}`);
    const restoredRows = Number(
      linesOf(psqlExec(conn, pgBin, { db: restoreDb, sql: 'SELECT count(*) FROM archive.operation_executions_p20261201;' }).stdout)[0],
    );
    assert.equal(restoredRows, expectedRows);
    checks.push('full.12_cold_partition_zstd_dump_and_filtered_restore');

    require('./verify-epcis.cjs').verifyExchange({
      exec: args => psqlExec(conn, pgBin, { ...args, db: dbName }), checks, linesOf,
    });
    const host = conn.host === '::1' ? '[::1]' : conn.host;
    const db = `postgresql://${conn.user}@${host}:${conn.port}/${dbName}`;
    const httpResult = runProc(process.execPath, [path.join(__dirname, 'verify-epcis.cjs')], {
      env: { PGPASSWORD: process.env.PGTRACE_FIXTURE_PASSWORD || process.env.PGPASSWORD || '' },
      input: JSON.stringify({ db, pgBin }),
    });
    assert.equal(httpResult.status, 0, httpResult.stderr);
    checks.push(...JSON.parse(httpResult.stdout));
    verifyRecallLogin(conn, pgBin, dbName, checks);

    if (upgradeTest) {
      verifyUpgrade(args => psqlExec(conn, pgBin, args), upgradeDb, kitSql, checks);
      verifyEpcisUpgrade(args => psqlExec(conn, pgBin, args), epcisUpgradeDb, kitSql, checks);
    }

    return { profile: 'full', passed: checks.length, checks: checks.sort() };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const d of [dbName, restoreDb, ...(upgradeTest ? [upgradeDb, epcisUpgradeDb] : [])]) {
      runProc(pgTool(pgBin, 'psql'), [
        '-X', '-h', conn.host, '-p', String(conn.port), '-U', conn.user, '-d', conn.database,
        '-c', `DROP DATABASE IF EXISTS "${d}" WITH (FORCE);`,
      ], { env: process.env.PGTRACE_FIXTURE_PASSWORD || process.env.PGPASSWORD ? { PGPASSWORD: process.env.PGTRACE_FIXTURE_PASSWORD || process.env.PGPASSWORD } : {} });
    }
  }
}

function verifyLiteProfile(conn, pgBin) {
  const tag = crypto.randomBytes(4).toString('hex');
  const dbName = `pgtrace_lite_${tag}`;
  const restoreDb = `pgtrace_lite_restore_${tag}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtrace-lite-dump-'));
  const kitSql = path.join(PLUGIN_ROOT, 'kits', 'lite', 'sql');
  const checks = [];

  try {
    psqlExec(conn, pgBin, {
      sql: `CREATE DATABASE "${dbName}" ENCODING = 'UTF8' LOCALE_PROVIDER = builtin BUILTIN_LOCALE = 'C.UTF-8' LOCALE = 'C' TEMPLATE = template0;`,
    });
    for (const f of ['00_roles.sql', '01_schema.sql', '02_demo_seed.sql']) {
      psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, f) });
    }
    const counts = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      sql: `SELECT (SELECT count(*) FROM trace.trace_object) || '|' || (SELECT count(*) FROM trace.trace_event) || '|' || (SELECT count(*) FROM trace.genealogy_edge);`,
    }).stdout)[0];
    assert.equal(counts, '8|12|6');
    checks.push('lite.01_schema_and_demo_seed_8_12_6');

    const fwd = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q01_forward_lot.sql') }).stdout);
    assert.equal(fwd.length, 2);
    assert.ok(fwd.some((l) => l.includes('|F1|SHIP-001|')) && fwd.some((l) => l.includes('|F2|SHIP-001|')));
    assert.ok(!fwd.some((l) => l.includes('|F3|')));

    const bwd = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q02_backward_serial.sql') }).stdout);
    assert.equal(bwd.length, 3);
    assert.ok(bwd[2].includes('|R1|SUP-A'));

    const ship = linesOf(psqlExec(conn, pgBin, {
      db: dbName,
      file: path.join(kitSql, 'queries', 'q03_effective_shipment.sql'),
      vars: { shipment_no: 'SHIP-001' },
    }).stdout);
    assert.equal(ship.length, 2);
    checks.push('lite.02_forward_backward_and_shipment_queries');
    verifyLite({ kitSql, linesOf, checks, exec: args => psqlExec(conn, pgBin, { ...args, db: dbName }) });

    // Idempotent ingest + replay under trace_writer
    const ing1 = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q04_idempotent_ingest.sql') }).stdout);
    assert.ok(ing1.some((l) => l.endsWith('|t')), 'First ingest must verify same_content = t');
    const ing2 = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q04_idempotent_ingest.sql') }).stdout);
    assert.ok(ing2.some((l) => l.endsWith('|t')), 'Idempotent replay must return same_content = t without duplicating');
    checks.push('lite.03_idempotent_ingest_and_replay');

    // Append-only correction: VOID assemble-F2 -> forward recall drops F2 and keeps only F1
    psqlExec(conn, pgBin, {
      db: dbName,
      sql: `INSERT INTO trace.event_correction (site_code, source_system, source_correction_id, target_event_id, action, reason, occurred_at)
            SELECT 'P1', 'DEMO', 'corr-void-f2', event_id, 'VOID', 'wrong component scanned', '2026-12-15 16:20+09'
            FROM trace.trace_event WHERE source_event_id = 'assemble-F2';`,
    });
    const fwdAfterVoid = linesOf(psqlExec(conn, pgBin, { db: dbName, file: path.join(kitSql, 'queries', 'q01_forward_lot.sql') }).stdout);
    assert.equal(fwdAfterVoid.length, 1);
    assert.ok(fwdAfterVoid[0].includes('|F1|'));
    checks.push('lite.04_append_only_correction_and_effective_genealogy');

    // Cross-site FK rejection & RBAC boundaries
    psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `INSERT INTO trace.trace_event (site_code, source_system, source_event_id, event_type, subject_object_id, occurred_at, location_code)
            SELECT 'P2', 'MES', 'xsite-1', 'TEST', object_id, now(), 'QA-2'
            FROM trace.trace_object WHERE site_code = 'P1' AND trace_code = 'F1';`,
    });
    psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `SET ROLE trace_writer; DELETE FROM trace.trace_event;`,
    });
    psqlExec(conn, pgBin, {
      db: dbName,
      expectFail: true,
      sql: `SET ROLE trace_reader; INSERT INTO trace.trace_object (site_code, object_type, part_no, trace_code) VALUES ('P1','LOT','X','Y');`,
    });
    checks.push('lite.05_cross_site_fk_and_rbac_boundaries');

    // pg_dump -Fc -> pg_restore --no-owner parity
    const dumpPath = path.join(tmpDir, 'trace_lite.dump');
    const pwEnv = process.env.PGTRACE_FIXTURE_PASSWORD || process.env.PGPASSWORD
      ? { PGPASSWORD: process.env.PGTRACE_FIXTURE_PASSWORD || process.env.PGPASSWORD }
      : {};
    assert.equal(
      runProc(pgTool(pgBin, 'pg_dump'), ['-h', conn.host, '-p', String(conn.port), '-U', conn.user, '-Fc', '-f', dumpPath, dbName], { env: pwEnv }).status,
      0,
    );
    psqlExec(conn, pgBin, { sql: `CREATE DATABASE "${restoreDb}" TEMPLATE = template0 ENCODING = 'UTF8';` });
    assert.equal(
      runProc(pgTool(pgBin, 'pg_restore'), ['-h', conn.host, '-p', String(conn.port), '-U', conn.user, '--no-owner', '--no-privileges', '-d', restoreDb, dumpPath], { env: pwEnv }).status,
      0,
    );
    const restoredFwd = linesOf(psqlExec(conn, pgBin, { db: restoreDb, file: path.join(kitSql, 'queries', 'q01_forward_lot.sql') }).stdout);
    assert.equal(restoredFwd.length, 1);
    assert.ok(restoredFwd[0].includes('|F1|'));
    checks.push('lite.06_pg_dump_restore_roundtrip');

    return { profile: 'lite', passed: checks.length, checks: checks.sort() };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const d of [dbName, restoreDb]) {
      runProc(pgTool(pgBin, 'psql'), [
        '-X', '-h', conn.host, '-p', String(conn.port), '-U', conn.user, '-d', conn.database,
        '-c', `DROP DATABASE IF EXISTS "${d}" WITH (FORCE);`,
      ], { env: process.env.PGTRACE_FIXTURE_PASSWORD || process.env.PGPASSWORD ? { PGPASSWORD: process.env.PGTRACE_FIXTURE_PASSWORD || process.env.PGPASSWORD } : {} });
    }
  }
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return;
  }

  let disposableCluster = null;
  let conn;
  try {
    if (opts.disposable) {
      conn = parseLoopbackDsn(opts.disposable);
    } else {
      disposableCluster = await startDisposableCluster(opts.pgBin);
      conn = disposableCluster.conn;
      process.env.PGTRACE_FIXTURE_PASSWORD = disposableCluster.password;
    }

    const version = linesOf(psqlExec(conn, opts.pgBin, { sql: 'SHOW server_version;' }).stdout)[0];
    const results = [];
    if (opts.profile === 'full' || opts.profile === 'both') results.push(verifyFullProfile(conn, opts.pgBin, opts.integrationPython, opts.upgradeTest));
    if (opts.profile === 'lite' || opts.profile === 'both') results.push(verifyLiteProfile(conn, opts.pgBin));

    const summary = {
      schema: 'pg-traceability/verify-postgres/v1',
      serverVersion: version,
      profiles: results,
      totalPassed: results.reduce((acc, r) => acc + r.passed, 0),
    };
    console.log(opts.json ? JSON.stringify(summary, null, 2) : `PostgreSQL ${version} verification PASSED (${summary.totalPassed} checks):\n${results.map((r) => `  - ${r.profile}: ${r.passed} checks`).join('\n')}`);
  } finally {
    if (disposableCluster) disposableCluster.stop();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { fixtureEnvironment, parseLoopbackDsn, verifyFullProfile, verifyLiteProfile };
