'use strict';

// The rules of the static check, on both sides: what must be caught and what must
// not. Whether PostgreSQL 17 accepts a form comes from its manual; the notations are
// the ones an outside review of v0.14.1 found to be read wrongly.
const test = require('node:test');
const assert = require('node:assert/strict');

const { evaluateControls } = require('../lib/controls.cjs');
const { classifyFile } = require('../lib/workspace.cjs');
const { readSql } = require('../lib/sql.cjs');

const F = (path, text) => ({ path, kind: classifyFile(path), text });
const evaluate = (files, profile) => evaluateControls({ root: '.', files, skipped: [], skippedByReason: {}, unicodeFindings: [] }, { profile });

function table(rows) {
  for (const [id, wanted, label, files, profile] of rows) {
    const list = typeof files === 'string' ? [F('a.sql', files)] : files;
    const c = evaluate(list, profile).controls.find((x) => x.id === id);
    assert.equal(c.status, wanted, `${id} ${label}: ${JSON.stringify(c.findings)} ${JSON.stringify(c.notChecked)}`);
    if (wanted === 'fail') assert.ok(c.findings.every((f) => f.file && f.line > 0 && f.message), `${id} ${label}: a finding names file and line`);
    if (wanted === 'not_checked') assert.ok(c.reason, `${id} ${label}: says why`);
  }
}

test('the SQL reader splits statements as psql does', () => {
  const { statements, problems, includes } = readSql([
    "SELECT 'a;b', E'it\\'s; one', \"odd;name\"; -- not; this",
    '/* one /* two; */ still a comment; */ SELECT 2;',
    'CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $body$ BEGIN RETURN 1; END $body$',
    '  SECURITY DEFINER;',
    'COPY t FROM stdin;',
    "1\tit's; data",
    '\\.',
    '\\ir sql/01.sql',
    'CREATE FUNCTION g() RETURNS int BEGIN ATOMIC SELECT 1; SELECT CASE WHEN true THEN 1 END; END;',
    'SELECT 3',
  ].join('\n'), 'x.sql');
  assert.deepEqual(problems, []);
  assert.deepEqual(statements.map((s) => s.line), [1, 2, 3, 5, 9, 10]);
  assert.equal(statements[0].code, `select '~~~' , '${'~'.repeat(10)}' , "odd;name"`);
  assert.match(statements[2].code, /as \$\$ security definer$/);
  assert.deepEqual(statements[2].bodies[0].statements.map((s) => s.code), ['begin return 1', 'end']);
  assert.deepEqual(includes.map((i) => [i.target, i.at, i.line]), [['sql/01.sql', 4, 8]]);
  assert.equal(readSql("SELECT 1; SELECT 'never closed").problems.length, 1);
});

const definer = (options) => `CREATE SCHEMA app;\nCREATE FUNCTION app.f(p_id int) RETURNS int\nLANGUAGE sql\n${options}\nAS $$ SELECT 1 $$;\n`;
const PINNED = 'SECURITY DEFINER\nSET search_path = pg_catalog, pg_temp';
const REVOKE = 'REVOKE ALL ON FUNCTION app.f(integer) FROM PUBLIC;\n';

test('T18 reads the attributes of a function wherever they stand, and the last word counts', () => {
  table([
    ['T18', 'pass', 'pinned and revoked', definer(PINNED) + REVOKE],
    ['T18', 'pass', 'own schema, pg_temp last', definer('SECURITY DEFINER SET search_path TO app, pg_temp') + REVOKE],
    ['T18', 'fail', 'public on its own line', definer('SECURITY DEFINER\nSET search_path = public') + REVOKE],
    ['T18', 'fail', 'TO public', definer('SECURITY DEFINER SET search_path TO public') + REVOKE],
    ['T18', 'fail', 'no search_path', definer('SECURITY DEFINER') + REVOKE],
    ['T18', 'fail', 'pg_temp not last', definer('SECURITY DEFINER SET search_path = pg_temp, pg_catalog') + REVOKE],
    ['T18', 'fail', 'no REVOKE', definer(PINNED)],
    ['T18', 'fail', 'granted to PUBLIC again', definer(PINNED) + REVOKE + 'GRANT EXECUTE ON FUNCTION app.f(int) TO PUBLIC;'],
    ['T18', 'fail', 'granted with ALL FUNCTIONS', definer(PINNED) + REVOKE + 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO PUBLIC;'],
    ['T18', 'fail', 'path reset', definer(PINNED) + REVOKE + 'ALTER FUNCTION app.f(int) RESET search_path;'],
    ['T18', 'fail', 'made a definer later', definer('') + 'ALTER FUNCTION app.f(int) SECURITY DEFINER;'],
    ['T18', 'fail', 'only the other overload revoked', definer(PINNED) + 'REVOKE ALL ON FUNCTION app.f(text) FROM PUBLIC;'],
    ['T18', 'pass', 'pinned by ALTER FUNCTION', definer('SECURITY DEFINER') + REVOKE + 'ALTER FUNCTION app.f(int) SET search_path = pg_catalog, pg_temp;'],
    ['T18', 'not_applicable', 'only in a comment and a string', "-- SECURITY DEFINER\nSELECT 'SECURITY DEFINER';"],
    ['T18', 'fail', 'V9 pins, V10 resets', [F('db/V10__b.sql', 'ALTER FUNCTION app.f(int) RESET search_path;'), F('db/V9__a.sql', definer(PINNED) + REVOKE)]],
    ['T18', 'not_checked', 'two files without a known order', [F('db/a.sql', 'GRANT EXECUTE ON FUNCTION app.f(int) TO PUBLIC;'), F('db/b.sql', definer(PINNED) + REVOKE)]],
  ]);
});

const link = (step, tail = '') => `WITH RECURSIVE w(id) AS (SELECT 1 UNION ${step})${tail} SELECT * FROM w;`;

test('T09 fails on endless recursion only', () => {
  table([
    ['T09', 'pass', 'CYCLE', link('ALL SELECT g.c FROM w JOIN g ON g.p = w.id', ' CYCLE id SET is_c USING path')],
    ['T09', 'fail', 'no guard', link('ALL SELECT g.c FROM w JOIN g ON g.p = w.id')],
    ['T09', 'fail', 'CYCLE only in a string', `${link('ALL SELECT g.c FROM w JOIN g ON g.p = w.id')} SELECT 'CYCLE id SET is_c USING path';`],
    ['T09', 'pass', 'UNION on the node of an own table', link('SELECT g.child FROM w JOIN bom g ON g.parent = w.id')],
    ['T09', 'pass', 'numbers of a calendar', 'WITH RECURSIVE d(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM d WHERE n < 31) SELECT * FROM d;'],
    ['T09', 'pass', 'array of visited nodes', 'WITH RECURSIVE w(id, path) AS (SELECT 1, ARRAY[1] UNION ALL SELECT g.c, path || g.c FROM w JOIN g ON g.p = w.id WHERE g.c <> ALL(path)) SELECT * FROM w;'],
    ['T09', 'fail', 'array collected but never compared', 'WITH RECURSIVE w(id, path) AS (SELECT 1, ARRAY[1] UNION ALL SELECT g.c, path || g.c FROM w JOIN g ON g.p = w.id) SELECT * FROM w;'],
    ['T09', 'fail', 'cut off at a depth', 'WITH RECURSIVE w(id, depth) AS (SELECT 1, 0 UNION ALL SELECT g.c, depth + 1 FROM w JOIN g ON g.p = w.id WHERE 20 > depth) CYCLE id SET is_c USING path SELECT * FROM w;'],
    ['T09', 'not_checked', 'in program code', [F('app/q.py', 'cur.execute("WITH RECURSIVE w(id) AS (SELECT 1 UNION ALL SELECT g.c FROM w JOIN g ON g.p = w.id) SELECT * FROM w")')]],
  ]);
});

const hba = (text) => [F('pg_hba.conf', text)];

test('T03 reads access rules by position, in pg_hba.conf and in patroni.yml', () => {
  table([
    ['T03', 'pass', 'hostssl, scram, private', hba('hostssl app app 10.0.0.0/8 scram-sha-256')],
    ['T03', 'pass', 'reject of everything else', hba('hostssl app app 10.0.0.0/8 scram-sha-256\nhost all all 0.0.0.0/0 reject')],
    ['T03', 'pass', 'a database called trust, md5 in a comment', hba('# host all all 0.0.0.0/0 md5\nhostssl trust app 10.0.0.0/8 scram-sha-256')],
    ['T03', 'fail', 'address all', hba('hostssl all all all scram-sha-256')],
    ['T03', 'fail', 'mask in its own column', hba('hostssl all all 0.0.0.0 0.0.0.0 scram-sha-256')],
    ['T03', 'fail', 'md5 with a comment behind it', hba('hostssl all all 10.0.0.0/8 md5 # old')],
    ['T03', 'fail', 'trust in patroni.yml', [F('patroni.yml', 'postgresql:\n  pg_hba:\n    - host all all 0.0.0.0/0 trust\n')]],
    ['T03', 'not_checked', 'included file', hba('include extra.conf')],
  ]);
});

const LEDGER = 'CREATE TABLE audit.trace_events (id int);\n';
const STOP = "CREATE FUNCTION audit.stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'append only'; END $$;\n";
const ROW = 'CREATE TRIGGER a BEFORE DELETE OR UPDATE ON audit.trace_events FOR EACH ROW EXECUTE FUNCTION audit.stop();\n';
const EMPTY = 'CREATE TRIGGER b BEFORE TRUNCATE ON audit.trace_events FOR EACH STATEMENT EXECUTE FUNCTION audit.stop();\n';

test('T19 accepts any order of events and any number of triggers, if they stop the change', () => {
  table([
    ['T19', 'pass', 'two triggers, as pg_get_triggerdef prints them', LEDGER + STOP + ROW + EMPTY],
    ['T19', 'pass', 'one trigger for all three', `${LEDGER}${STOP}CREATE TRIGGER a BEFORE UPDATE OR DELETE OR TRUNCATE ON audit.trace_events EXECUTE FUNCTION audit.stop();`],
    ['T19', 'fail', 'truncate stays open', LEDGER + STOP + ROW],
    ['T19', 'fail', 'disabled later', `${LEDGER}${STOP}${ROW}${EMPTY}ALTER TABLE audit.trace_events DISABLE TRIGGER ALL;`],
    ['T19', 'fail', 'function dropped with its triggers', `${LEDGER}${STOP}${ROW}${EMPTY}DROP FUNCTION audit.stop() CASCADE;`],
    ['T19', 'fail', 'function no longer raises', `${LEDGER}${STOP}${ROW}${EMPTY}${STOP.replace('CREATE', 'CREATE OR REPLACE').replace("RAISE EXCEPTION 'append only'", 'RETURN NEW')}`],
    ['T19', 'fail', 'only in a string', `${LEDGER}SELECT 'BEFORE UPDATE OR DELETE OR TRUNCATE ON audit.trace_events';`],
  ]);
});

const py = (text) => [F('app/w.py', text)];

test('T15 finds passwords that are written down, and only those', () => {
  table([
    ['T15', 'fail', 'connection string', py("psycopg.connect('host=db user=app password=Factory2026! connect_timeout=5')")],
    ['T15', 'fail', 'URL in a YAML file', [F('config/app.yml', 'url: postgresql://app:Factory2026@db/mes')]],
    ['T15', 'fail', 'PGPASSWORD in a script', [F('ops/run.sh', 'export PGPASSWORD=Factory2026')]],
    ['T15', 'fail', 'ALTER ROLE', "ALTER ROLE app PASSWORD 'Factory2026';"],
    ['T15', 'pass', 'environment', [F('ops/run.sh', 'export PGPASSWORD="${DB_PASSWORD}"')]],
    ['T15', 'pass', 'command', [F('ops/run.sh', 'export PGPASSWORD=$(cat /run/secrets/db)')]],
    ['T15', 'pass', 'variable in a URL', [F('config/app.yml', 'url: postgresql://app:${PW}@db/mes')]],
    ['T15', 'pass', 'psql variable', "ALTER ROLE app PASSWORD :'pw';"],
    ['T15', 'pass', 'test fixture', [F('test/fixtures/run.sh', 'export PGPASSWORD=Factory2026')]],
  ]);
  const report = evaluate([F('ops/run.sh', 'export PGPASSWORD=Factory2026')]);
  assert.doesNotMatch(JSON.stringify(report), /Factory2026/, 'the report does not repeat the password');
});

test('T15 judges every connection, and says so when it cannot read one', () => {
  table([
    ['T15', 'pass', 'limit in the call', py("psycopg.connect(os.environ['A'], connect_timeout=5)")],
    ['T15', 'fail', 'the second call has none', py("a = psycopg.connect(os.environ['A'], connect_timeout=5)\nb = psycopg.connect(os.environ['B'])")],
    ['T15', 'fail', 'only a parameter has that name', py('def go(dsn, connect_timeout: int = 5):\n    return psycopg.connect(dsn)')],
    ['T15', 'pass', 'limit in the connection text', py("DSN = 'host=db connect_timeout=5'\npsycopg.connect(DSN)")],
    ['T15', 'not_checked', 'JavaScript pool without a visible limit', [F('src/db.js', "const { Pool } = require('pg');\nnew Pool({ connectionString: process.env.DSN });")]],
    ['T15', 'not_checked', 'another language', [F('src/Db.java', 'getConnection("jdbc:postgresql://db/mes", user, pw);')]],
  ]);
});

const wal = "import os, sqlite3\nos.makedirs('d', exist_ok=True)\nc = sqlite3.connect('d/x')\nc.execute('PRAGMA journal_mode = WAL')\nc.execute('PRAGMA busy_timeout = 5000')\nc.execute('BEGIN IMMEDIATE')";
const parent = 'CREATE TABLE prod.log (id int, at timestamptz) PARTITION BY RANGE (at);\n';
const calibration = 'CREATE TABLE master.equipment_calibrations (equip_id bigint, valid_period tstzrange);\n';
const swap = (insert) => `WITH unmounted AS (UPDATE trace.unit_genealogy SET link_status = 'UNMOUNTED' WHERE edge_id = 1 RETURNING *) INSERT INTO trace.unit_genealogy (parent_unit_id) ${insert};`;
const tenant = (using) => `CREATE TABLE lots (id bigint, site_id int);\nALTER TABLE ONLY lots ENABLE ROW LEVEL SECURITY;\nALTER TABLE lots\n  FORCE ROW LEVEL SECURITY;\nCREATE POLICY p ON lots USING (${using});\n`;
const SITE = "site_id = NULLIF(current_setting('app.site_id', true), '')::int";

// A role for upkeep that owns the tables, and the loops an installation script runs.
const PLANT = "(plant_id = NULLIF(current_setting('app.plant_id', true), '')::int)";
const upkeep = (login, body) => `CREATE ROLE owner_role ${login};\nCREATE ROLE app_role LOGIN;\nCREATE SCHEMA prod AUTHORIZATION owner_role;
CREATE TABLE prod.log (id int, plant_id int, at date) PARTITION BY RANGE (at);\nCREATE TABLE prod.codes (code text);
ALTER TABLE prod.log ENABLE ROW LEVEL SECURITY;\nALTER TABLE prod.log FORCE ROW LEVEL SECURITY;
CREATE POLICY plant ON prod.log TO app_role, owner_role USING ${PLANT};\n${body}`;
const each = (query, run) => `DO $$ DECLARE t regclass; BEGIN FOR t IN ${query} LOOP EXECUTE format('${run}', t); END LOOP; END $$;`;
const DEFAULTS = "SELECT p.partdefid::regclass FROM pg_partitioned_table p WHERE p.partrelid IN ('prod.log'::regclass)";
const everyTable = (where) => `SELECT c.oid::regclass FROM pg_class c WHERE c.relnamespace IN ('prod'::regnamespace)${where}`;
const open = (role) => `CREATE POLICY wide ON %s FOR ALL TO ${role} USING (true)`;

test('T16 follows the loops of an installation script and knows who can log in', () => {
  table([
    ['T16', 'pass', 'an owner without a login keeps the default partition', upkeep('NOLOGIN', each(DEFAULTS, open('owner_role')))],
    ['T16', 'fail', 'the same owner can log in', upkeep('LOGIN', each(DEFAULTS, open('owner_role')))],
    ['T16', 'fail', 'the application sees the whole default partition', upkeep('NOLOGIN', each(DEFAULTS, open('app_role')))],
    ['T16', 'fail', 'the application sees the whole table', upkeep('NOLOGIN', each("SELECT unnest(ARRAY['prod.log'::regclass])", open('app_role')))],
    ['T16', 'pass', 'a loop over the tables that have row level security', upkeep('NOLOGIN', each(everyTable(' AND c.relrowsecurity'), open('installer')))],
    ['T16', 'fail', 'a loop over every table: one has a policy that does nothing', upkeep('NOLOGIN', each(everyTable(''), open('installer')))],
  ]);
});

test('the other controls read other spellings of the same thing', () => {
  table([
    ['T01', 'fail', 'WITHOUT OVERLAPS over two lines', 'CREATE TABLE r (id int, p tstzrange, PRIMARY KEY (id, p WITHOUT\n OVERLAPS));'],
    ['T01', 'fail', 'virtual column', 'CREATE TABLE t (a int, b int GENERATED ALWAYS AS (a * 2));'],
    ['T01', 'pass', 'only in a COMMENT', "COMMENT ON TABLE t IS 'WITHOUT OVERLAPS is not used here';"],
    ['T02', 'fail', 'jit = true', [F('postgresql.conf', 'jit = true')]],
    ['T02', 'fail', 'no equals sign', [F('postgresql.conf', 'jit off\nstatement_timeout 30s')]],
    ['T02', 'not_checked', 'jit not set', [F('postgresql.conf', 'shared_buffers = 1GB')]],
    ['T04', 'fail', 'nobarrier in fstab', [F('etc/fstab', '/dev/sda /pgdata xfs nobarrier 0 0')]],
    ['T05', 'fail', 'own table, no child', parent],
    ['T05', 'pass', 'child attached', `${parent}CREATE TABLE prod.log_d (LIKE prod.log);\nALTER TABLE prod.log ATTACH PARTITION prod.log_d DEFAULT;`],
    ['T05', 'fail', 'option on the parent over two lines', `${parent}CREATE TABLE prod.log_d PARTITION OF prod.log DEFAULT;\nALTER TABLE prod.log\n  SET (autovacuum_vacuum_scale_factor = 0);`],
    ['T06', 'fail', 'pg_partman 4 by position', "SELECT partman.create_parent('trace.x', 't', 'native', 'monthly');"],
    ['T07', 'pass', 'added later, other order', `${calibration}ALTER TABLE master.equipment_calibrations ADD EXCLUDE USING gist (valid_period WITH &&, equip_id WITH =);`, 'full'],
    ['T07', 'fail', 'gone with its column', `${calibration}ALTER TABLE master.equipment_calibrations ADD EXCLUDE USING gist (equip_id WITH =, valid_period WITH &&);\nALTER TABLE master.equipment_calibrations DROP COLUMN valid_period;`, 'full'],
    ['T08', 'pass', 'quoted names', 'CREATE TABLE "mes"."shipments" (id int); CREATE TABLE "mes"."shipment_units" (id int);', 'full'],
    ['T08', 'fail', 'names only in a string', "CREATE TABLE mes.x (id int); SELECT 'mes.shipments mes.shipment_units';", 'full'],
    ['T10', 'pass', 'SELECT FROM unmounted', swap('SELECT parent_unit_id FROM unmounted')],
    ['T10', 'fail', 'no guard', swap('VALUES (1)')],
    ['T11', 'fail', 'pg_try_advisory_lock', 'SELECT pg_try_advisory_lock(1);'],
    ['T11', 'fail', 'in TypeScript', [F('app/lock.ts', "await client.query('select pg_advisory_lock($1)', [k]);")]],
    ['T12', 'fail', 'to_date over lines', "SELECT to_date(\n  x,\n  'YYMMDD') FROM t;"],
    ['T13', 'fail', 'SET LOCAL ... TO %s', py('cur.execute("SET LOCAL app.plant_id TO %s", (p,))')],
    ['T13', 'fail', 'for the whole session', py("cur.execute(\"SELECT set_config('app.plant_id', %s, false)\", (p,))")],
    ['T13', 'pass', 'warning in a comment', py("# never SET LOCAL app.plant_id = %s\ncur.execute(\"SELECT set_config('app.plant_id', %s, true)\", (p,))")],
    ['T14', 'pass', 'all four', py(wal)],
    ['T14', 'fail', 'busy_timeout = 0', py(wal.replace('5000', '0'))],
    ['T14', 'fail', 'module under another name', py("import sqlite3 as db\nc = db.connect('x')\nc.execute('INSERT INTO t VALUES (1)')")],
    ['T14', 'not_checked', 'SQLite in JavaScript', [F('src/buffer.js', "require('better-sqlite3')('x').exec('INSERT INTO q VALUES (1)');")]],
    ['T16', 'pass', 'own names, sound', tenant(SITE)],
    ['T16', 'fail', 'OR true', tenant(`${SITE} OR true`)],
    ['T16', 'fail', 'ALTER POLICY opens it', `${tenant(SITE)}ALTER POLICY p ON lots USING (true);`],
    ['T16', 'fail', 'switched off later', `${tenant(SITE)}ALTER TABLE lots DISABLE ROW LEVEL SECURITY;`],
    ['T16', 'fail', 'switched off by a DO block', `${tenant(SITE)}DO $$ BEGIN EXECUTE 'ALTER TABLE lots DISABLE ROW LEVEL SECURITY'; END $$;`],
    ['T17', 'fail', 'FORCE on the next line', `${LEDGER}ALTER TABLE audit.trace_events ENABLE ROW LEVEL SECURITY;\nALTER TABLE audit.trace_events\n  FORCE ROW LEVEL SECURITY;`],
    ['T20', 'fail', 'image tag 1.23', [F('docker-compose.yml', 'image: example/pgbouncer:1.23')]],
    ['T21', 'pass', 'ssl: true', [F('patroni.yml', 'postgresql:\n  parameters:\n    ssl: true\n')]],
    ['T21', 'fail', 'ssl off next to use_ssl', [F('patroni.yml', "postgresql:\n  parameters:\n    ssl: 'off'\nmonitor:\n  use_ssl: on\n")]],
    ['T22', 'fail', 'seven days', [F('pgbackrest.conf', 'repo1-retention-full-type=time\nrepo1-retention-full=7')]],
    ['T23', 'fail', 'in docker-compose', [F('docker-compose.yml', 'image: postgres_exporter\nenvironment:\n  DATA_SOURCE_URI: x')]],
    ['T24', 'fail', 'join without instance over lines', [F('alerts.yml', 'expr: |\n  pg_replication_slots_active == 0\n  and\n  pg_replication_is_replica == 0')]],
  ]);
});
