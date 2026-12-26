'use strict';

// What the last review of v0.15.0 found in the rules about SQL files. Every group
// has a wrong side, which must be told, and the neighbouring normal cases.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { evaluateControls } = require('../lib/controls.cjs');
const { classifyFile, scanWorkspace } = require('../lib/workspace.cjs');

const T = 'mes.serialized_units';
const L = 'audit.trace_events';
const OFF = `ALTER TABLE ${T} DISABLE ROW LEVEL SECURITY`;
const P = "NULLIF(current_setting('app.plant_id', true), '')::smallint";
const isolated = (t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;\nALTER TABLE ${t} FORCE ROW LEVEL SECURITY;\nCREATE POLICY plant_isolation ON ${t} USING (plant_id = ${P});\n`;
const F = (name, text) => ({ path: name, kind: classifyFile(name), text });
const BASE = {
  full: [F('sql/01_schema.sql', `
CREATE TABLE ${T} (id bigint PRIMARY KEY, plant_id smallint NOT NULL, serial_no text, created_at timestamptz);
${isolated(T)}CREATE TABLE mes.shipments (id bigint PRIMARY KEY, customer text);
CREATE TABLE ${L} (seq bigint PRIMARY KEY, plant_id smallint, prev_hash bytea, row_hash bytea);
CREATE TABLE audit.chain_heads (plant_id smallint, last_seq bigint, last_hash bytea);
ALTER TABLE ${L} ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.chain_heads ENABLE ROW LEVEL SECURITY;
CREATE POLICY r ON ${L} FOR SELECT USING (plant_id = ${P});
CREATE POLICY r ON audit.chain_heads FOR SELECT USING (plant_id = ${P});
CREATE FUNCTION audit.stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'append-only'; END $$;
CREATE TRIGGER trg_stop BEFORE UPDATE OR DELETE ON ${L} FOR EACH ROW EXECUTE FUNCTION audit.stop();
CREATE TRIGGER trg_stop_all BEFORE TRUNCATE ON ${L} FOR EACH STATEMENT EXECUTE FUNCTION audit.stop();
`)],
  lite: scanWorkspace(path.join(__dirname, '..', 'kits', 'lite')).files,
};
const sql = (s) => ({ 'sql/99_later.sql': s });
const py = (s) => ({ 'alembic/versions/0008.py': `from alembic import op\ndef upgrade():\n    ${s}\n` });
const js = (s) => ({ 'src/migrations.js': s });

const run = (files) => evaluateControls({ root: '.', files, skipped: [], skippedByReason: {}, unicodeFindings: [] }, { profile: 'auto' });
const of = (report) => report.controls.filter((c) => ['T16', 'T17', 'T18', 'T19'].includes(c.id));
const before = { full: of(run(BASE.full)), lite: of(run(BASE.lite)) };

// quiet: the four controls answer as without these files. fail: a finding.
// asks: no finding, but not_checked, and it reaches the verdict.
function each(cases) {
  const wrong = [];
  for (const [want, name, files, kit = 'full'] of cases) {
    const report = run([...BASE[kit], ...Object.entries(files).map(([p, text]) => F(p, text))]);
    const now = of(report);
    const status = now.map((c) => c.status);
    const got = status.includes('fail') ? 'fail' : status.some((s, i) => s === 'not_checked' && before[kit][i].status !== s) ? 'asks' : 'quiet';
    if (got !== want) wrong.push(`${name}: ${got}, expected ${want}: ${now.flatMap((c) => [...c.findings, ...c.notChecked]).map((x) => x.message || x.reason).join(' | ').slice(0, 300)}`);
    else if (want === 'asks' && !report.incompleteReasons.length) wrong.push(`${name}: the verdict does not say it`);
    else if (want !== 'quiet' && kit === 'full' && !now.some((c) => [...c.findings, ...c.notChecked].some((x) => files[x.file] !== undefined && x.line > 0))) wrong.push(`${name}: no file and line`);
  }
  assert.deepEqual(wrong, []);
}

test('the small project and the Lite kit are sound by themselves', () => {
  for (const c of before.full) assert.notEqual(c.status, 'fail', c.id);
  assert.equal(before.full[0].status, 'pass');
  assert.equal(before.lite[0].status, 'not_applicable');
});

// --- check2-2 -----------------------------------------------------------------
test('a customer, a supplier or an address is no plant; a column by which policies separate is one', () => {
  each([
    ['quiet', 'customers company_no', sql('CREATE TABLE mes.customers (customer_id bigint primary key, customer_name text not null, company_no text);')],
    ['quiet', 'suppliers company_code', sql('CREATE TABLE mes.suppliers (id bigint primary key, name text, company_code text);')],
    ['quiet', 'delivery site_name', sql('CREATE TABLE mes.delivery_places (id bigint primary key, customer_id bigint, site_name text, address text);')],
    ['quiet', 'links site', sql('CREATE TABLE mes.links (id bigint primary key, site text, url text);')],
    ['quiet', '고객 법인번호', sql('CREATE TABLE mes.고객 (고객번호 bigint primary key, 고객명 text, 법인번호 text, 법인명 text, 사업장주소 text);')],
    ['quiet', 'machines', sql('CREATE TABLE mes.machine_list (machine_cd text primary key, maker_company_name text, line_no int);')],
    ['quiet', 'employees', sql('CREATE TABLE mes.employees (emp_no text primary key, org_code text, organization_id int, workspace_id int, dept text);')],
    ['quiet', 'orders', sql('CREATE TABLE mes.orders (order_no text primary key, company_id bigint, customer_site_id bigint, supplier_plant_code text);')],
    ['fail', 'plant_id', sql('CREATE TABLE mes.scrap (id bigint primary key, plant_id int);')],
    ['fail', 'site_code', sql('CREATE TABLE mes.scrap (id bigint primary key, site_code text);')],
    ['fail', 'factory_name', sql('CREATE TABLE mes.scrap (id bigint primary key, factory_name text);')],
    ['fail', '사업장코드', sql('CREATE TABLE mes.scrap (id bigint primary key, 사업장코드 text);')],
    ['fail', 'company_id by which a policy separates', sql("CREATE TABLE mes.a (id int, company_id int NOT NULL);\nALTER TABLE mes.a ENABLE ROW LEVEL SECURITY;\nALTER TABLE mes.a FORCE ROW LEVEL SECURITY;\nCREATE POLICY p ON mes.a USING (company_id = NULLIF(current_setting('app.company', true), '')::int);\nCREATE TABLE mes.b (id int, company_id int);")],
    ['fail', 'branch_no by which a policy separates', sql("CREATE TABLE mes.a (id int, branch_no int NOT NULL);\nALTER TABLE mes.a ENABLE ROW LEVEL SECURITY;\nALTER TABLE mes.a FORCE ROW LEVEL SECURITY;\nCREATE POLICY p ON mes.a USING (branch_no = NULLIF(current_setting('app.branch', true), '')::int);\nCREATE TABLE mes.b (id int, branch_no int);")],
    ['quiet', 'a policy by user', sql("CREATE TABLE mes.a (id int, created_by text, plant_id smallint);\nALTER TABLE mes.a ENABLE ROW LEVEL SECURITY;\nALTER TABLE mes.a FORCE ROW LEVEL SECURITY;\nCREATE POLICY p ON mes.a USING (created_by = current_user AND plant_id = " + P + ");\nCREATE TABLE mes.b (id int, created_by text);")],
    ['quiet', 'a policy by id', sql("CREATE TABLE mes.a (id int);\nALTER TABLE mes.a ENABLE ROW LEVEL SECURITY;\nALTER TABLE mes.a FORCE ROW LEVEL SECURITY;\nCREATE POLICY p ON mes.a USING (id = NULLIF(current_setting('app.x', true), '')::int);\nCREATE TABLE mes.b (id int);")],
  ]);
});

// --- check2-3 -----------------------------------------------------------------
test('program code that ends a protection is not_checked, whatever stands for the verb or the name', () => {
  each([
    ['asks', 'py f-string verb', { 'ops2/t.py': 'def switch(cur, table, on):\n    action = "ENABLE" if on else "DISABLE"\n    cur.execute(f"ALTER TABLE {table} {action} ROW LEVEL SECURITY")\n' }],
    ['asks', 'py format verb', { 'ops2/t.py': 'def t(c, t, on):\n    c.execute("ALTER TABLE {} {} ROW LEVEL SECURITY".format(t, "ENABLE" if on else "DISABLE"))\n' }],
    ['asks', 'py ternary', { 'ops2/t.py': `def t(c, on):\n    c.execute("ALTER TABLE ${T} " + ("ENABLE" if on else "DISABLE") + " ROW LEVEL SECURITY")\n` }],
    ['asks', 'js concat verb', { 'src/t.js': "db.query('ALTER TABLE ' + t + ' ' + action + ' ROW LEVEL SECURITY');\n" }],
    ['asks', 'js template verb', { 'src/t.js': 'db.query(`ALTER TABLE ${t} ${on ? "ENABLE" : "DISABLE"} ROW LEVEL SECURITY`);\n' }],
    ['asks', 'sh verb', { 'deploy/t.sh': `#!/bin/sh\npsql -c "ALTER TABLE ${T} $ACTION ROW LEVEL SECURITY"\n` }],
    ['asks', 'trigger verb', { 'ops2/t.py': `def t(c, a):\n    c.execute(f"ALTER TABLE ${L} {a} TRIGGER ALL")\n` }],
    ['asks', 'trigger verb and name', { 'src/t.js': 'db.query(`ALTER TABLE ${t} ${a} TRIGGER ${n}`);\n' }],
    ['asks', 'drop guard', py('op.execute("DROP FUNCTION audit.stop() CASCADE")')],
    ['asks', 'drop guard, unread name', py('op.execute(f"DROP FUNCTION {fn} CASCADE")')],
    ['asks', 'replace guard', py('op.execute("""CREATE OR REPLACE FUNCTION audit.stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$""")')],
    ['asks', 'replica for a role', py(`op.execute("ALTER ROLE mes_app_rw SET session_replication_role = 'replica'")`)],
    ['asks', 'replica for a session', py(`op.execute("SET session_replication_role = replica")`)],
    ['asks', 'replica by set_config', py(`op.execute("SELECT set_config('session_replication_role', 'replica', false)")`)],
    ['asks', 'drop ledger', py(`op.execute("DROP TABLE IF EXISTS mes.x, ${L} CASCADE")`)],
    ['asks', 'op.drop_table ledger', py('op.drop_table("trace_events", schema="audit")')],
    ['asks', 'drop chain heads', py('op.execute("DROP TABLE audit.chain_heads")')],
    ['asks', 'drop schema', py('op.execute("DROP SCHEMA audit CASCADE")')],
    ['quiet', 'enable', py(`op.execute("ALTER TABLE ${T} ENABLE ROW LEVEL SECURITY")`)],
    ['quiet', 'messages', { 'src/t.py': 'log.info(f"{table} row level security is on")\nlog.info("ALTER TABLE needs row level security")\nraise X(f"ALTER TABLE {t} failed, see row level security")\n' }],
    ['quiet', 'other statement before a message', { 'src/t.py': 'c.execute("ALTER TABLE mes.x ADD COLUMN y int")\nlog("row level security checked")\n' }],
    ['quiet', 'drop other function', py('op.execute("DROP FUNCTION mes.touch() CASCADE")')],
    ['quiet', 'replace other function', py('op.execute("""CREATE OR REPLACE FUNCTION mes.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$""")')],
    ['quiet', 'replace other function, schema unread', py('op.execute(f"""CREATE OR REPLACE FUNCTION {s}.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$""")')],
    ['quiet', 'role origin', py(`op.execute("SET session_replication_role = origin")`)],
    ['quiet', 'drop other table', py('op.execute("DROP TABLE IF EXISTS mes.old_import")\n    op.drop_table("trace_events", schema="web")')],
    ['quiet', 'drop staging table', { 'src/t.py': 'c.execute(f"DROP TABLE IF EXISTS {tmp}")\n' }],
    ['quiet', 'reset script', { 'tools/reset.sh': '#!/bin/sh\npsql -c "DROP SCHEMA audit CASCADE"\n' }],
    ['quiet', 'log with a trigger behind another statement', { 'src/t.py': 'c.execute("ALTER TABLE mes.x ADD COLUMN y int")\nlog(f"{name} trigger created")\nc.execute(f"ALTER TABLE {t} OWNER TO x")\n' }],
    ['asks', 'js one-line body', { 'src/t.js': `const f = (q) => { q('${OFF}') };\n` }],
    ['asks', 'drop_table of Rails', { 'db/migrate/1_x.rb': 'class X < ActiveRecord::Migration[7.1]\n  def up\n    drop_table :trace_events\n  end\nend\n' }],
    ['fail', 'trigger renamed, then dropped', sql(`ALTER TRIGGER trg_stop ON ${L} RENAME TO old_guard;\nDROP TRIGGER old_guard ON ${L};`)],
    ['quiet', 'trigger renamed', sql(`ALTER TRIGGER trg_stop ON ${L} RENAME TO guard;`)],
  ]);
});

// --- check2-4 -----------------------------------------------------------------
test('the way back of a migration ends where its own entry ends', () => {
  each([
    ['quiet', 'php down', { 'm/1.php': `<?php\nreturn new class {\n    public function up(): void\n    {\n        DB::statement('SELECT 1');\n    }\n    public function down(): void\n    {\n        DB::statement('${OFF}');\n    }\n};\n` }],
    ['asks', 'php up behind down', { 'm/1.php': `<?php\nreturn new class {\n    public function down(): void\n    {\n        DB::statement('SELECT 1');\n    }\n    public function up(): void\n    {\n        DB::statement('${OFF}');\n    }\n};\n` }],
    ['asks', 'switch', js(`switch (dir) {\n  case 'down':\n    await q('SELECT 1')\n    break\n  case 'up':\n    await q('${OFF}')\n}\n`)],
    ['asks', 'downgrade nested', js(`const m = { down: { sql: 'x', down: 'y' }, up: { sql: '${OFF}' } };\n`)],
    ['quiet', 'kotlin and go functions', { 'cmd/m.go': `package main\nfunc Up(tx *sql.Tx) error { return nil }\nfunc Down(tx *sql.Tx) error {\n\t_, err := tx.Exec(\`${OFF}\`)\n\treturn err\n}\n` }],
    ['asks', 'list, 2nd up', js(`module.exports = [\n  { id: 1, up: 'CREATE INDEX i ON mes.a (id)', down: 'DROP INDEX i' },\n  { id: 2, up: '${OFF}', down: 'SELECT 1' },\n];\n`)],
    ['asks', 'line per key', js(`const migrations = [\n  {\n    id: 1,\n    up: 'CREATE INDEX i ON mes.a (id)',\n    down: 'DROP INDEX i',\n  },\n  {\n    id: 2,\n    up: \`${OFF}\`,\n    down: \`SELECT 1\`,\n  },\n];\n`)],
    ['asks', 'down first, arrows', js(`module.exports = {\n  down: (q) => q.sequelize.query('SELECT 1'),\n  up: (q) => q.sequelize.query('${OFF}'),\n};\n`)],
    ['asks', 'down first, one line', js(`const m = { down: 'SELECT 1', up: '${OFF}' };\n`)],
    ['asks', 'go slice', { 'cmd/m.go': `package main\nvar ms = []M{\n {Up: "CREATE INDEX i ON a (id)", Down: "DROP INDEX i"},\n {Up: "${OFF}", Down: "SELECT 1"},\n}\n` }],
    ['asks', 'go, down first', { 'cmd/m.go': `package main\nvar m = M{Down: "SELECT 1", Up: "${OFF}"}\n` }],
    ['asks', 'go func literals', { 'cmd/m.go': `package main\nvar m = M{\n\tDown: func(tx *sql.Tx) error { _, err := tx.Exec("SELECT 1"); return err },\n\tUp: func(tx *sql.Tx) error { _, err := tx.Exec("${OFF}"); return err },\n}\n` }],
    ['asks', 'other object before', js(`const cool = { down: 5, up: 6 };\nawait db.query('${OFF}');\n`)],
    ['asks', 'methods, down first', { 'm/1.ts': `export class A {\n  async down(q: QueryRunner): Promise<void> { await q.query('SELECT 1') }\n  async up(q: QueryRunner): Promise<void> { await q.query('${OFF}') }\n}\n` }],
    ['asks', 'no semicolons', js(`exports.down = (k) => k.raw('SELECT 1')\nexports.up = (k) => k.raw('${OFF}')\n`)],
    ['asks', 'class fields', { 'm/1.ts': `class A {\n  down = async () => { await q('SELECT 1') }\n  up = async () => { await q('${OFF}') }\n}\n` }],
    ['asks', 'a call of down', js(`await m.down()\nawait db.query('${OFF}')\n`)],
    ['asks', 'chain', js(`m.down('SELECT 1').up('${OFF}');\n`)],
    ['asks', 'brackets in a string', js(`module.exports = [{ up: 'x', down: 'SELECT (1' }, { up: '${OFF}', down: 'y' }];\n`)],
    ['asks', 'word down in a string', js(`log('shutting down: now');\nawait db.query('${OFF}');\n`)],
    ['asks', 'go, two values at once', { 'cmd/w.go': `package main\nvar up, down = "${OFF}", "SELECT 1"\n` }],
    ['asks', 'java constants, down first', { 'src/W.java': `class W { static final String DOWN = "SELECT 1"; static final String UP = "${OFF}"; }\n` }],
    ['asks', 'download() is no down()', { 'src/w.ts': `export function download(q) { q("${OFF}"); }\n` }],
    ['quiet', 'list, down', js(`module.exports = [\n  { id: 1, up: 'SELECT 1', down: '${OFF}' },\n  { id: 2, up: 'CREATE INDEX i ON mes.a (id)', down: '${OFF}; SELECT 1' },\n];\n`)],
    ['quiet', 'one line, down first', js(`const m = { down: '${OFF}', up: 'SELECT 1' };\n`)],
    ['quiet', 'down with a semicolon', js(`module.exports = {\n  down: async (q) => {\n    await q('SELECT 1;');\n    await q(\`${OFF}\`);\n  },\n  up: async (q) => {\n    await q('SELECT 1');\n  },\n};\n`)],
    ['quiet', 'quoted key', js(`module.exports = { "up": "SELECT 1", "down": "${OFF}" };\n`)],
    ['quiet', 'go down', { 'cmd/m.go': `package main\nvar ms = []M{\n\t{Up: "SELECT 1", Down: \`\n${OFF};\n${OFF}\n\`},\n\t{Up: "SELECT 2", Down: "SELECT 1"},\n}\n` }],
    ['quiet', 'arrow over lines', js(`exports.up = (k) => k.raw('SELECT 1')\nexports.down = (k) =>\n  k.raw('${OFF}')\n    .then(() => 1)\n`)],
    ['quiet', 'java down', { 'M.java': `class M {\n  void down(Statement st)\n  {\n    st.execute("${OFF}");\n  }\n}\n` }],
    ['quiet', 'python dict', { 'm/list.py': `M = [{"up": "SELECT 1", "down": "${OFF}"}]\n` }],
  ]);
});

// --- check2-5 -----------------------------------------------------------------
test('the place of the word "down" decides, and a left-out file that changes a protection is told', () => {
  each([
    ['fail', 'V machine_down_events', { 'migrations/V12__machine_down_events.sql': 'CREATE TABLE mes.machine_down (id bigint primary key, plant_id smallint not null, reason text);\nGRANT SELECT ON mes.machine_down TO PUBLIC;\n' }],
    ['fail', 'V drop_all_policies', { 'migrations/V13__drop_all_policies.sql': `${OFF};\n` }],
    ['fail', 'V rollback in the name', { 'migrations/V14__rollback_rls.sql': `${OFF};\n` }],
    ['fail', 'V reset', { 'migrations/V14__reset_rls.sql': `${OFF};\n` }],
    ['fail', '05_machine_down', { 'sql/15_machine_down.sql': 'CREATE TABLE mes.machine_down (id bigint primary key, plant_id smallint not null);\n' }],
    ['fail', 'machine_down_events loose', { 'sql/machine_down_events.sql': 'CREATE TABLE mes.machine_down (id bigint primary key, plant_id smallint not null);\n' }],
    ['asks', 'loose drop_all_policies', { 'tools/drop_all_policies.sql': `${OFF};\n` }],
    ['asks', 'loose drop_all', { 'tools/drop_all.sql': `${OFF};\n` }],
    ['asks', '0012_revert_x', { 'tools/0012_revert_policies.sql': `${OFF};\n` }],
    ['asks', 'line_down without a counterpart', { 'tools/line_down.sql': `${OFF};\n` }],
    ['asks', 'program machine_down.py', { 'src/machine_down.py': `c.execute("${OFF}")\n` }],
    ['quiet', 'split machine_down', { 'migrations/V11__machine_state.sql': 'CREATE TABLE mes.machine_down (id bigint primary key, plant_id smallint not null, reason text);\n', 'migrations/V12__machine_down_rls.sql': `ALTER TABLE mes.machine_down ENABLE ROW LEVEL SECURITY;\nALTER TABLE mes.machine_down FORCE ROW LEVEL SECURITY;\nCREATE POLICY p ON mes.machine_down USING (plant_id = ${P});\n` }],
    ...['migrations/0007_x.down.sql', 'migrations/0007_down.sql', 'migrations/down/0007.sql', 'migrations/U12__x.sql', 'sql/rollback_12.sql', 'sql/13_revert.sql', 'tools/uninstall.sql', 'tools/down.sql', 'migrations/20260101-x.rollback.sql'].map((p) => ['quiet', p, { [p]: `${OFF};\n` }]),
    ['quiet', '-up and -down', { 'migrations/2026-x-up.sql': 'SELECT 1;', 'migrations/2026-x-down.sql': `${OFF};\n` }],
    ['quiet', '0007_x and 0007_x_down', { 'migrations/0007_x.sql': 'SELECT 1;', 'migrations/0007_x_down.sql': `${OFF};\n` }],
    ['quiet', 'drop_all drops everything', { 'tools/drop_all.sql': `DROP TRIGGER trg_stop ON ${L};\nDROP SCHEMA audit, mes, trace, master CASCADE;\n` }],
    ['quiet', '0007.down.js', { 'm/0007.down.js': `q('${OFF}');\n` }],
  ]);
});

// --- check2-6 -----------------------------------------------------------------
test('a Lite project with a plant column is not_checked, the kit and its site_code are not', () => {
  each([
    ['asks', 'lite plant_id', sql('ALTER TABLE trace.trace_object ADD COLUMN plant_id int NOT NULL DEFAULT 1;\nALTER TABLE trace.trace_event ADD COLUMN plant_id int NOT NULL DEFAULT 1;\nGRANT SELECT ON trace.trace_event TO PUBLIC;'), 'lite'],
    ['asks', 'lite new table', sql('CREATE TABLE trace.scrap (id bigint primary key, plant_id int not null);'), 'lite'],
    ['quiet', 'lite as it is', {}, 'lite'],
    ['quiet', 'lite, site_code as in the kit', sql('CREATE TABLE trace.scrap (id bigint primary key, site_code text not null, qty int);'), 'lite'],
    ['quiet', 'lite, customers', sql('CREATE TABLE trace.customers (id bigint primary key, company_no text, site_name text);'), 'lite'],
  ]);
});

// --- check2-7 -----------------------------------------------------------------
test('a copy of a protected table is never passed over', () => {
  each([
    ['fail', 'CTAS', sql(`CREATE TABLE mes.units_2026 AS SELECT * FROM ${T};\nGRANT SELECT ON mes.units_2026 TO mes_app_rw;`)],
    ['fail', 'CTAS alias star', sql(`CREATE TABLE mes.units_2026 AS SELECT u.* FROM ${T} u JOIN mes.shipments s ON true;`)],
    ['fail', 'CTAS list', sql(`CREATE TABLE mes.units_2026 AS SELECT u.plant_id, u.serial_no FROM ${T} AS u;`)],
    ['fail', 'AS TABLE', sql(`CREATE TABLE mes.units_2026 AS TABLE ${T};`)],
    ['fail', 'SELECT INTO', sql(`SELECT * INTO mes.units_copy FROM ${T};\nGRANT SELECT ON mes.units_copy TO trace_app;`)],
    ['asks', 'CTAS other column name', sql(`CREATE TABLE mes.units_2026 AS SELECT plant_id AS p, serial_no FROM ${T};`)],
    ['asks', 'CTAS column list', sql(`CREATE TABLE mes.units_2026 (p, s) AS SELECT plant_id, serial_no FROM ${T};`)],
    ['asks', 'CTAS without plant', sql(`CREATE TABLE mes.units_2026 AS SELECT serial_no FROM ${T};`)],
    ['asks', 'CTAS over a CTE', sql(`CREATE TABLE mes.units_2026 AS WITH x AS (SELECT * FROM ${T}) SELECT * FROM x;`)],
    ['asks', 'matview', sql(`CREATE MATERIALIZED VIEW mes.mv_units AS SELECT plant_id, serial_no FROM ${T};\nGRANT SELECT ON mes.mv_units TO mes_app_rw;`)],
    ['asks', 'matview star, file sorted first', { 'reports/mv.sql': `CREATE MATERIALIZED VIEW mes.mv_units AS SELECT * FROM ${T};\nGRANT SELECT ON mes.mv_units TO mes_app_rw;` }],
    ['asks', 'matview over a view', sql(`CREATE VIEW mes.v1 AS SELECT * FROM ${T};\nCREATE MATERIALIZED VIEW mes.mv_units AS SELECT * FROM mes.v1;`)],
    ['asks', 'matview per plant', sql(`CREATE MATERIALIZED VIEW mes.mv AS SELECT plant_id, count(*) AS n FROM ${T} GROUP BY plant_id;\nGRANT SELECT ON mes.mv TO mes_app_rw;`)],
    ['asks', 'archive in a DO block', sql(`DO $$ DECLARE y text := to_char(now(), 'YYYY'); BEGIN EXECUTE format('CREATE TABLE mes.units_%s AS SELECT * FROM ${T}', y); END $$;`)],
    ['asks', 'copy in program code', py(`op.execute("CREATE TABLE mes.units_2026 AS SELECT * FROM ${T}")`)],
    ['fail', 'rename column', sql('CREATE TABLE mes.scrap (id bigint primary key, p int);\nALTER TABLE mes.scrap RENAME COLUMN p TO plant_id;')],
    ['quiet', 'CTAS protected', sql(`CREATE TABLE mes.units_2026 AS SELECT * FROM ${T};\nALTER TABLE mes.units_2026 ENABLE ROW LEVEL SECURITY;\nALTER TABLE mes.units_2026 FORCE ROW LEVEL SECURITY;\nCREATE POLICY p ON mes.units_2026 USING (plant_id = ${P});`)],
    ['quiet', 'CTAS dropped again', sql(`CREATE TABLE mes.tmp_units AS SELECT * FROM ${T};\nDROP TABLE mes.tmp_units;`)],
    ['quiet', 'temp table', sql(`CREATE TEMP TABLE t1 AS SELECT * FROM ${T};\nSELECT * INTO TEMP t2 FROM ${T};`)],
    ['quiet', 'totals', sql(`CREATE MATERIALIZED VIEW mes.mv AS SELECT date_trunc('month', created_at) AS m, count(*) AS n FROM ${T} GROUP BY 1;\nGRANT SELECT ON mes.mv TO mes_app_rw;`)],
    ['quiet', 'matview closed', sql(`CREATE MATERIALIZED VIEW mes.mv AS SELECT plant_id, serial_no FROM ${T};\nREVOKE ALL ON mes.mv FROM PUBLIC;`)],
    ['quiet', 'copy of an open table', sql('CREATE TABLE mes.codes (code text, name text);\nCREATE TABLE mes.codes_old AS SELECT * FROM mes.codes;\nCREATE MATERIALIZED VIEW mes.mv_codes AS SELECT * FROM mes.codes;')],
    ['asks', 'matview closed and granted again', sql(`CREATE MATERIALIZED VIEW mes.mv AS SELECT plant_id, serial_no FROM ${T};\nREVOKE ALL ON mes.mv FROM PUBLIC;\nGRANT SELECT ON ALL TABLES IN SCHEMA mes TO mes_app_rw;`)],
    ['asks', 'serials per group', sql(`CREATE MATERIALIZED VIEW mes.mv AS SELECT serial_no, max(created_at) AS n FROM ${T} GROUP BY serial_no;`)],
    ['quiet', 'insert behind WITH', sql(`CREATE TABLE mes.codes (code text);\nWITH x AS (SELECT 1 AS n) INSERT INTO mes.codes SELECT n::text FROM x;`)],
    ['quiet', 'storage options', sql('CREATE TABLE mes.codes (code text);\nCREATE TABLE mes.c2 WITH (fillfactor=70) AS SELECT * FROM mes.codes;')],
    ['quiet', 'matview dropped', sql(`CREATE MATERIALIZED VIEW mes.mv AS SELECT * FROM ${T};\nDROP MATERIALIZED VIEW mes.mv;`)],
    ['quiet', 'SELECT INTO in a block', sql(`DO $$ DECLARE r record; BEGIN SELECT * INTO r FROM ${T} LIMIT 1; END $$;`)],
    ['quiet', 'rename protected column', sql(`CREATE TABLE mes.scrap (id bigint primary key, p int);\nALTER TABLE mes.scrap ENABLE ROW LEVEL SECURITY;\nALTER TABLE mes.scrap FORCE ROW LEVEL SECURITY;\nCREATE POLICY p1 ON mes.scrap USING (p = ${P});\nALTER TABLE mes.scrap RENAME COLUMN p TO plant_id;`)],
  ]);
});

test('over the whole Full kit the verdict changes with it', () => {
  const kit = scanWorkspace(path.join(__dirname, '..', 'kits', 'full')).files;
  const verdict = (files) => run([...kit, ...Object.entries(files).map(([p, text]) => F(p, text))]).verdict;
  assert.equal(verdict(sql('CREATE TABLE mes.customers (customer_id bigint PRIMARY KEY, company_no text, site_name text, 법인번호 text);')), 'pass');
  assert.equal(verdict(py('op.execute("DROP FUNCTION audit.block_audit_mutation() CASCADE")')), 'incomplete');
  assert.equal(verdict(js(`module.exports = [\n  { up: 'SELECT 1', down: 'SELECT 2' },\n  { up: '${OFF}', down: 'SELECT 1' },\n];\n`)), 'incomplete');
  assert.equal(verdict({ 'migrations/V13__drop_all_policies.sql': `${OFF};\n` }), 'fail');
});

// --- found by a second look at the changes above --------------------------------
const secured = (t, condition) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;\nALTER TABLE ${t} FORCE ROW LEVEL SECURITY;\nCREATE POLICY p_own ON ${t} USING (${condition});\n`;

test('a column is no plant column because a policy asks for the rights to a machine or a person', () => {
  const notes = 'CREATE TABLE mes.notes (id bigint primary key, plant_id smallint not null, part_no text, equip_id bigint, assigned_to text, branch_id int);\n';
  const plain = 'CREATE TABLE mes.alarms (id bigint primary key, part_no text, equip_id bigint, assigned_to text);\n';
  const rights = 'CREATE TABLE mes.rights (login text, equip_id bigint, branch_id int);\n';
  const canSee = "CREATE FUNCTION mes.can_see(p text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT current_setting('app.level', true) = p $$;\nREVOKE EXECUTE ON FUNCTION mes.can_see(text) FROM PUBLIC;\n";
  each([
    ['quiet', 'the machine of the row belongs to the plant', sql(`${notes}${secured('mes.notes', `EXISTS (SELECT 1 FROM ${T} u WHERE u.id = notes.equip_id AND u.plant_id = ${P}) AND plant_id = ${P}`)}${plain}`)],
    ['quiet', 'compared with the login', sql(`${notes}${secured('mes.notes', `plant_id = ${P} AND assigned_to = current_user`)}${plain}`)],
    ['quiet', 'compared with the user of the application', sql(`${notes}${secured('mes.notes', `plant_id = ${P} AND assigned_to = current_setting('app.user_name', true)`)}${plain}`)],
    ['quiet', 'a function that asks for a right', sql(`${canSee}${notes}${secured('mes.notes', `plant_id = ${P} AND mes.can_see(part_no)`)}${plain}`)],
    ['fail', 'compared with a setting', sql(`${notes}${secured('mes.notes', "part_no = current_setting('app.part', true)")}${plain}`)],
    ['fail', 'a branch by a list of rights', sql(`${rights}${notes}${secured('mes.notes', "EXISTS (SELECT 1 FROM mes.rights r WHERE r.login = current_user AND r.branch_id = notes.branch_id)")}`)],
  ]);
  // The kit itself reads calibrations through the plant of the equipment.
  const kit = scanWorkspace(path.join(__dirname, '..', 'kits', 'full')).files;
  assert.equal(run([...kit, F('sql/99_later.sql', 'CREATE TABLE mes.machine_alarm (id bigint PRIMARY KEY, equip_id bigint, cert_no text, calibrated_by text);')]).verdict, 'pass');
});

test('program code: more spellings of the same commands, and a loop that only switches on', () => {
  const method = (line) => ({ 'src/A.java': `class A {\n  void x(boolean on, String v) { ${line} }\n}\n` });
  each([
    ['quiet', 'ENABLE and FORCE from a list', py(`for v in ("ENABLE", "FORCE"):\n        op.execute(f"ALTER TABLE ${T} {v} ROW LEVEL SECURITY")\n\ndef downgrade():\n    op.execute("ALTER TABLE ${T} DISABLE ROW LEVEL SECURITY")`)],
    ['asks', 'a list with DISABLE', py(`for v in ("ENABLE", "FORCE", "DISABLE"):\n        op.execute(f"ALTER TABLE ${T} {v} ROW LEVEL SECURITY")`)],
    ['asks', 'String.format on one line', method('st.execute(String.format("ALTER TABLE %s %s ROW LEVEL SECURITY", t, v));')],
    ['asks', 'numbered arguments', method('st.execute(String.format("ALTER TABLE %1$s %2$s ROW LEVEL SECURITY", t, v));')],
    ['asks', 'StringBuilder', method('sb.append("ALTER TABLE ").append(t).append(on ? " ENABLE" : " DISABLE").append(" ROW LEVEL SECURITY");')],
    ['quiet', 'StringBuilder for a message', method('sb.append("trigger ").append(t).append(" row level security ok");')],
    ['asks', 'Go on one line', { 'cmd/a.go': 'package main\nfunc f() { db.Exec(fmt.Sprintf("ALTER TABLE %s %s ROW LEVEL SECURITY", t, v)) }\n' }],
    ['asks', 'batch file', { 'ops/a.bat': `psql -c "ALTER TABLE ${T} %1 ROW LEVEL SECURITY"\r\n` }],
    ['asks', 'quoted names of TypeORM', { 'm/2.ts': 'export class X {\n  async up(q: QueryRunner): Promise<void> { await q.query(`DROP TABLE "audit"."trace_events"`); }\n}\n' }],
    ['asks', 'quoted function', py("op.execute('DROP FUNCTION \"audit\".\"stop\" CASCADE')")],
    ['asks', 'DropTable of EF Core', { 'm/3.cs': 'class X : Migration {\n  protected override void Up(MigrationBuilder m)\n  {\n    m.DropTable(\n        name: "trace_events",\n        schema: "audit");\n  }\n}\n' }],
    ['quiet', 'DropTable of EF Core, another schema', { 'm/3.cs': 'class X : Migration {\n  protected override void Up(MigrationBuilder m)\n  {\n    m.DropTable(\n        name: "trace_events",\n        schema: "web");\n  }\n}\n' }],
    ['asks', 'dropTable with an object', js("exports.up = (q) => q.dropTable({ tableName: 'trace_events', schema: 'audit' });\n")],
    ['asks', 'replica as an option', { 'ops/load.sh': "#!/bin/sh\nPGOPTIONS='-c session_replication_role=replica' psql -f x.sql\n" }],
    ['asks', 'replica as an option of a pool', js("const pool = new Pool({ options: '-c session_replication_role=replica' });\n")],
    ['quiet', 'other options', js("const pool = new Pool({ options: '-c statement_timeout=5000 -c session_replication_role=origin' });\n")],
    ['quiet', 'down() in Rust', { 'm/4.rs': `impl M for X {\n    async fn up(&self, m: &S) -> Result<(), DbErr> {\n        m.run("SELECT 1").await?;\n        Ok(())\n    }\n    async fn down(&self, m: &S) -> Result<(), DbErr> {\n        m.run("${OFF}").await?;\n        Ok(())\n    }\n}\n` }],
    ['asks', 'up() behind down() in Rust', { 'm/4.rs': `impl M for X {\n    async fn down(&self, m: &S) -> Result<(), DbErr> {\n        Ok(())\n    }\n    async fn up(&self, m: &S) -> Result<(), DbErr> {\n        m.run("${OFF}").await?;\n        Ok(())\n    }\n}\n` }],
    ['quiet', '0007_x_undo next to 0007_x', { 'migrations/0007_x.sql': 'SELECT 1;', 'migrations/0007_x_undo.sql': `${OFF};\n` }],
  ]);
});

test('the upgrade scripts of the kit do not hide what a migration of the user changed', () => {
  const kit = scanWorkspace(path.join(__dirname, '..', 'kits', 'full')).files;
  const verdict = (name, text) => run([...kit, F(name, text)]).verdict;
  for (const name of ['migrations/0002_x.sql', 'db/migrations/20260301_x.sql', 'migrations/V2__x.sql']) {
    assert.equal(verdict(name, `${OFF};`), 'fail', name);
    assert.equal(verdict(name, 'CREATE TABLE mes.scrap (id int PRIMARY KEY, plant_id smallint);'), 'fail', name);
    assert.equal(verdict(name, `CREATE TABLE mes.scrap (id int PRIMARY KEY, plant_id smallint);\n${isolated('mes.scrap')}`), 'pass', name);
  }
  // A numbered step of the user that installs the protection again stays the last word.
  const back = [F('migrations/0002_load.sql', `${OFF};`), F('migrations/0003_protect.sql', '\\ir ../sql/05_rls_and_grants.sql\n')];
  assert.equal(run([...kit, ...back]).verdict, 'pass');
});
