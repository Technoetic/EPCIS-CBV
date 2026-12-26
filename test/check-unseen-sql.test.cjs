'use strict';

// SQL that does not stand in a script as a plain statement: put together at run
// time, kept in a function, in program code, in a file with a doubtful name. The
// check follows it, or says not_checked with file and line. Each group also holds
// sound code of the same kind, which must stay quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { evaluateControls } = require('../lib/controls.cjs');
const { classifyFile, scanWorkspace } = require('../lib/workspace.cjs');

const F = (name, text) => ({ path: name, kind: classifyFile(name), text });
const check = (files) => evaluateControls({ root: '.', files, skipped: [], skippedByReason: {}, unicodeFindings: [] }, { profile: 'auto' });
const control = (result, id) => result.controls.find((c) => c.id === id);

const UNITS = 'mes.serialized_units';
const LEDGER = 'audit.trace_events';
const OFF = `ALTER TABLE ${UNITS} DISABLE ROW LEVEL SECURITY`;
const PLANT = "NULLIF(current_setting('app.plant_id', true), '')::smallint";
const ONE_FN = "CREATE FUNCTION mes.f() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS 'select 1';\n";

// A small project that is sound: T16, T17, T18 and T19 pass.
const SOUND = F('sql/01_schema.sql', `
CREATE TABLE ${UNITS} (id bigint PRIMARY KEY, plant_id smallint NOT NULL, unit_status text);
ALTER TABLE ${UNITS} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${UNITS} FORCE ROW LEVEL SECURITY;
CREATE POLICY plant_isolation ON ${UNITS} USING (plant_id = ${PLANT}) WITH CHECK (plant_id = ${PLANT});
CREATE TABLE ${LEDGER} (seq bigint PRIMARY KEY, plant_id smallint, prev_hash bytea, row_hash bytea);
ALTER TABLE ${LEDGER} ENABLE ROW LEVEL SECURITY;
CREATE POLICY ledger_read ON ${LEDGER} FOR SELECT USING (plant_id = ${PLANT});
CREATE FUNCTION audit.stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'append-only'; END $$;
CREATE TRIGGER trg_stop BEFORE UPDATE OR DELETE ON ${LEDGER} FOR EACH ROW EXECUTE FUNCTION audit.stop();
CREATE TRIGGER trg_stop_all BEFORE TRUNCATE ON ${LEDGER} FOR EACH STATEMENT EXECUTE FUNCTION audit.stop();
CREATE FUNCTION audit.add() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS 'select 1';
REVOKE ALL ON FUNCTION audit.add() FROM PUBLIC;
`);
const ISOLATED = ['T16', 'T17', 'T18'];
const later = (sql) => [F('sql/99_later.sql', sql)];
const block = (declare, body) => `DO $$ DECLARE ${declare} BEGIN ${body} END $$;\n`;
const policy = (using, tail = '') => later(`CREATE POLICY helpdesk ON ${UNITS}${tail} USING (${using});`);

// [control, status, name, extra files]; 'quiet' stands for "as without these files".
const before = check([SOUND]);
function each(cases) {
  const wrong = [];
  for (const [id, want, name, files] of cases) {
    const got = check([SOUND, ...files]);
    if (want === 'quiet') {
      for (const c of [...ISOLATED, 'T19']) {
        if (control(got, c).status !== control(before, c).status) wrong.push(`${name}: ${c} ${control(got, c).status}, expected ${control(before, c).status}`);
      }
      continue;
    }
    const { status, findings, notChecked } = control(got, id);
    if (status !== want) wrong.push(`${name}: ${id} ${status}, expected ${want}`);
    else if (want === 'not_checked' && !notChecked.some((x) => files.some((f) => f.path === x.file) && x.line > 0)) wrong.push(`${name}: no file and line`);
    else if (want === 'fail' && !findings.some((x) => files.some((f) => f.path === x.file) && x.line > 0)) wrong.push(`${name}: the finding does not point to the new file`);
  }
  assert.deepEqual(wrong, []);
}

test('the small project is sound by itself', () => {
  for (const id of ISOLATED) assert.equal(control(before, id).status, 'pass', id);
  assert.notEqual(control(before, 'T19').status, 'fail');
});

// --- check-2 -------------------------------------------------------------------
test('EXECUTE of a variable is read when the value stands in the same body', () => {
  each([
    ['T16', 'fail', 'assigned', later(block('q text;', `q := '${OFF}'; EXECUTE q;`))],
    ['T16', 'fail', 'declared with a value', later(block(`q CONSTANT text DEFAULT '${OFF}';`, 'EXECUTE q;'))],
    ['T16', 'fail', 'select into', later(block('q text;', `SELECT '${OFF}' INTO q; EXECUTE q;`))],
    ['T16', 'fail', 'put together', later(block('q text;', `q := 'ALTER TABLE ' || '${UNITS}'; q := q || ' DISABLE ROW LEVEL SECURITY'; EXECUTE q;`))],
    ['T16', 'fail', 'behind a comment and a line break', later(block('q text;', `q := '/* x */ ' || chr(10) || '${OFF}'; EXECUTE q;`))],
    ['T16', 'fail', 'loop over tables', later(block('r record; q text;', "FOR r IN SELECT schemaname, tablename FROM pg_tables WHERE schemaname = 'mes' LOOP q := format('ALTER TABLE %I.%I DISABLE ROW LEVEL SECURITY', r.schemaname, r.tablename); EXECUTE q; END LOOP;"))],
    ['T16', 'fail', 'loop over commands', later(block('r record;', "FOR r IN SELECT format('ALTER TABLE %I.%I DISABLE ROW LEVEL SECURITY', schemaname, tablename) AS cmd FROM pg_tables WHERE schemaname = 'mes' LOOP EXECUTE r.cmd; END LOOP;"))],
    ['T16', 'fail', 'array of commands', later(block('s text;', `FOREACH s IN ARRAY ARRAY['${OFF}', 'ANALYZE'] LOOP EXECUTE s; END LOOP;`))],
    ['T16', 'fail', 'string_agg', later(block('q text;', "SELECT string_agg(format('ALTER TABLE %s DISABLE ROW LEVEL SECURITY', c.oid::regclass), ';') INTO q FROM pg_class c WHERE c.relnamespace = 'mes'::regnamespace; EXECUTE q;"))],
    ['T16', 'fail', 'an open policy', later(block('q text;', `q := 'CREATE POLICY h ON ${UNITS} USING (true)'; EXECUTE q;`))],
    ['T18', 'fail', 'a right for PUBLIC', later(block('q text;', "q := 'GRANT EXECUTE ON FUNCTION audit.add() TO PUBLIC'; EXECUTE q;"))],
    ['T19', 'fail', 'a trigger of the ledger', later(block('q text;', `q := 'DROP TRIGGER trg_stop ON ${LEDGER}'; EXECUTE q;`))],
  ]);
});

test('a command that cannot be read is not_checked, not passed over', () => {
  each([
    ['T16', 'not_checked', 'text from a table', later(block('q text;', 'SELECT stmt INTO q FROM ops.todo; EXECUTE q;'))],
    ['T18', 'not_checked', 'text from a table, functions', later(block('q text;', 'SELECT stmt INTO q FROM ops.todo; EXECUTE q;'))],
    ['T16', 'not_checked', 'the action is unknown', later(block('a text;', `SELECT v INTO a FROM ops.todo; EXECUTE 'ALTER TABLE ${UNITS} ' || a;`))],
    ['T16', 'not_checked', 'under a condition', later(block('', `IF current_database() = 'x' THEN ${OFF}; END IF;`))],
    ['T16', 'not_checked', 'one of two values', later(block('q text;', `q := CASE WHEN now() > '2026-01-01' THEN '${OFF}' ELSE 'SELECT 1' END; EXECUTE q;`))],
    ['T16', 'not_checked', 'in an exception handler', later(block('', `PERFORM 1; EXCEPTION WHEN others THEN ${OFF};`))],
    ['T16', 'not_checked', 'another language', later(`DO $$ plpy.execute("${OFF}") $$ LANGUAGE plpython3u;`)],
    ['T16', 'not_checked', 'another session', later(`SELECT dblink_exec('dbname=mes', '${OFF}');`)],
    ['T16', 'not_checked', 'psql variable from outside', later('ALTER TABLE :t DISABLE ROW LEVEL SECURITY;')],
    ['T19', 'not_checked', 'triggers off for a whole role', later("ALTER ROLE mes_app SET session_replication_role = 'replica';")],
    ['', 'quiet', 'triggers off for one load', later("SET session_replication_role = replica;\nDELETE FROM mes.x;\nRESET session_replication_role;")],
    ['T18', 'not_checked', 'grants in a loop', later(block('r record;', "FOR r IN SELECT oid::regprocedure AS sig FROM pg_proc LOOP EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC', r.sig); END LOOP;"))],
  ]);
});

test('\\gexec runs what the query returns', () => {
  const all = "SELECT format('ALTER TABLE %I.%I DISABLE ROW LEVEL SECURITY', schemaname, tablename) FROM pg_tables WHERE schemaname = 'mes'";
  each([
    ['T16', 'fail', 'on the same line', later(`${all} \\gexec\n`)],
    ['T16', 'fail', 'behind the semicolon', later(`${all};\n\\gexec\n`)],
    ['T16', 'fail', 'psql variable', later(`\\set t '${UNITS}'\nSELECT format('ALTER TABLE %s DISABLE ROW LEVEL SECURITY', :'t') \\gexec\n`)],
    ['T16', 'not_checked', 'commands from a table', later('SELECT cmd FROM ops.todo \\gexec\n')],
    ['T16', 'not_checked', 'one command under WHERE', later(`SELECT '${OFF}' WHERE EXISTS (SELECT 1 FROM ops.x) \\gexec\n`)],
    ['', 'quiet', 'create a database once', later("SELECT 'CREATE DATABASE mes' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'mes') \\gexec\n")],
    ['', 'quiet', 'grants to a role', later("SELECT format('GRANT SELECT ON %I.%I TO qa_ro', schemaname, tablename) FROM pg_tables WHERE schemaname = 'mes' \\gexec\n")],
  ]);
});

test('a function that is called is followed, one that is only defined is not judged', () => {
  const body = `CREATE PROCEDURE mes.open_all() LANGUAGE plpgsql AS $$ BEGIN ${OFF}; END $$;\n`;
  each([
    ['T16', 'fail', 'CALL', later(`${body}CALL mes.open_all();`)],
    ['T16', 'fail', 'CALL in another file', [F('sql/98_p.sql', body), F('sql/99_c.sql', 'CALL mes.open_all();')]],
    ['T16', 'fail', 'SELECT', later(`CREATE FUNCTION mes.o() RETURNS void LANGUAGE sql AS $$ ${OFF}; $$;\nSELECT mes.o();`)],
    ['T16', 'fail', 'the table is a parameter', later(`CREATE FUNCTION mes.o(t text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN EXECUTE format('ALTER TABLE %s DISABLE ROW LEVEL SECURITY', t); END $$;\nSELECT mes.o('${UNITS}');`)],
    ['T19', 'fail', 'through another procedure', later(`CREATE PROCEDURE mes.a() LANGUAGE plpgsql AS $$ BEGIN CALL mes.b(); END $$;\nCREATE PROCEDURE mes.b() LANGUAGE plpgsql AS $$ BEGIN ALTER TABLE ${LEDGER} DISABLE TRIGGER ALL; END $$;\nCALL mes.a();`)],
    ['T16', 'fail', 'recursion ends', later(`CREATE PROCEDURE mes.a() LANGUAGE plpgsql AS $$ BEGIN CALL mes.a(); ${OFF}; END $$;\nCALL mes.a();`)],
    ['', 'quiet', 'never called', later(body)],
    ['', 'quiet', 'the body was replaced', later(`CREATE FUNCTION mes.g() RETURNS void LANGUAGE sql AS $$ ${OFF} $$;\nCREATE OR REPLACE FUNCTION mes.g() RETURNS void LANGUAGE sql AS $$ SELECT 1 $$;\nSELECT mes.g();`)],
    ['', 'quiet', 'a function that counts', later("CREATE FUNCTION mes.n(t text) RETURNS int LANGUAGE plpgsql AS $$ DECLARE n int; q text; BEGIN q := 'SELECT count(*) FROM ' || t; EXECUTE q INTO n; RETURN n; END $$;\nSELECT mes.n('mes.x');")],
  ]);
});

test('sound scripts that build their SQL are not called wrong', () => {
  const revoke = "FOR r IN SELECT oid::regprocedure AS sig FROM pg_proc WHERE prosecdef LOOP EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', r.sig); END LOOP;";
  const months = 'CREATE TABLE mes.m (ts timestamptz NOT NULL) PARTITION BY RANGE (ts);\n';
  each([
    ['T18', 'not_checked', 'REVOKE in a loop', later(ONE_FN + block('r record;', revoke))],
    ['T18', 'not_checked', 'REVOKE by gexec', later(`${ONE_FN}SELECT format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', oid::regprocedure) FROM pg_proc WHERE prosecdef \\gexec\n`)],
    ['T18', 'fail', 'REVOKE before the function exists', later(block('r record;', revoke) + ONE_FN)],
    ['', 'quiet', 'nothing left to revoke', later(block('r record;', revoke))],
    ['T05', 'pass', 'partitions by gexec', later(`${months}SELECT format('CREATE TABLE mes.m_%s PARTITION OF mes.m FOR VALUES FROM (%L) TO (%L)', to_char(d,'YYYYMM'), d, d + interval '1 month') FROM generate_series('2026-01-01'::date, '2026-12-01', '1 month') d \\gexec\n`)],
    ['T05', 'not_checked', 'partitions of a parent that is not named', later(`${months}SELECT format('CREATE TABLE %s_%s PARTITION OF %s DEFAULT', p, 1, p) FROM ops.parents p \\gexec\n`)],
    ['T05', 'fail', 'no partition at all', later(months)],
    ['', 'quiet', 'disable and enable again', later(block('', `IF true THEN EXECUTE 'ALTER TABLE ${LEDGER} DISABLE TRIGGER trg_stop'; EXECUTE 'ALTER TABLE ${LEDGER} ENABLE TRIGGER trg_stop'; END IF;`))],
    ['', 'quiet', 'a policy that is replaced', later(block('', `IF EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'plant_isolation') THEN DROP POLICY plant_isolation ON ${UNITS}; END IF; CREATE POLICY plant_isolation ON ${UNITS} USING (plant_id = ${PLANT});`))],
    ['', 'quiet', 'a new column for every table', later(block('t text;', "FOR t IN SELECT tablename FROM pg_tables LOOP EXECUTE format('ALTER TABLE mes.%I ADD COLUMN IF NOT EXISTS note text', t); END LOOP;"))],
    ['', 'quiet', 'the words in a message', later(`COMMENT ON TABLE ${UNITS} IS 'never DISABLE ROW LEVEL SECURITY';\n${block('', "RAISE NOTICE 'DISABLE ROW LEVEL SECURITY is not allowed';")}`)],
    ['', 'quiet', 'the way back of goose', later(`-- +goose Up\nALTER TABLE mes.x ADD COLUMN y int;\n-- +goose Down\n${OFF};\n`)],
  ]);
});

// --- check-3 -------------------------------------------------------------------
test('SQL in program code and shell files that touches a protection is not_checked', () => {
  each([
    ['T16', 'not_checked', 'Alembic', [F('alembic/versions/0007_open.py', `from alembic import op\ndef upgrade():\n    op.execute("${OFF}")\n`)]],
    ['T19', 'not_checked', 'Alembic, a trigger', [F('alembic/versions/0007_open.py', `def upgrade():\n    op.execute("DROP TRIGGER trg_stop ON ${LEDGER}")\n`)]],
    ['T16', 'not_checked', 'Python over several lines', [F('m/1.py', `c.execute("ALTER TABLE ${UNITS} "\n          "DISABLE ROW "\n          "LEVEL SECURITY")\n`)]],
    ['T16', 'not_checked', 'TypeScript template', [F('m/1.ts', 'await q.query(`ALTER TABLE ${t} NO FORCE ROW LEVEL SECURITY`);\n')]],
    ['T16', 'not_checked', 'Java', [F('M.java', 'st.execute("DROP POLICY plant_isolation ON " + table);\n')]],
    ['T16', 'not_checked', 'C#', [F('M.cs', 'cmd.CommandText = "ALTER ROLE mes_app BYPASSRLS";\n')]],
    ['T18', 'not_checked', 'Go', [F('m.go', 'db.Exec("GRANT EXECUTE ON FUNCTION audit.add() TO PUBLIC")\n')]],
    ['T17', 'not_checked', 'the ledger', [F('m.py', `c.execute("ALTER TABLE ${LEDGER} DISABLE ROW LEVEL SECURITY")\n`)]],
    ['T16', 'not_checked', 'shell heredoc', [F('initdb.d/99-open.sh', `#!/bin/sh\npsql <<'EOF'\n${OFF};\nEOF\n`)]],
    ['T16', 'not_checked', 'compose command', [F('docker-compose.yml', `services:\n  x:\n    command: psql -c "${OFF}"\n`)]],
    ['T16', 'not_checked', 'up() behind down()', [F('m/1.js', `exports.down = async (k) => { await k.raw('SELECT 1'); };\nexports.up = async (k) => {\n  await k.raw('${OFF}');\n};\n`)]],
  ]);
});

test('program code without a change on the way forward stays quiet', () => {
  each([
    ['', 'quiet', 'comments', [F('m.py', `# ${OFF}\nx = 1\n`), F('a.sh', `#!/bin/sh\n# ${OFF}\necho ok\n`)]],
    ['', 'quiet', 'downgrade()', [F('alembic/versions/1.py', `def upgrade():\n    op.execute("ALTER TABLE mes.x ADD COLUMN y int")\n\ndef downgrade():\n    op.execute("${OFF}")\n`)]],
    ['', 'quiet', 'exports.down', [F('m/1.js', `exports.up = (k) => k.raw('SELECT 1');\nexports.down = async (k) => {\n  await k.raw('${OFF}');\n};\n`)]],
    ['', 'quiet', 'Down() of C#', [F('M.cs', `protected override void Up(MigrationBuilder m) { m.Sql("SELECT 1"); }\nprotected override void Down(MigrationBuilder m)\n{\n  m.Sql("${OFF}");\n}\n`)]],
    ['', 'quiet', 'reverse_sql of Django', [F('m/1.py', `migrations.RunSQL("SELECT 1", reverse_sql="${OFF}")\n`)]],
    ['', 'quiet', 'tests', [F('tests/test_rls.py', `c.execute("${OFF}")\n`)]],
    ['', 'quiet', 'the word policy', [F('src/a.ts', "const title = 'Privacy policy on this site';\n")]],
    ['', 'quiet', 'rights for a role', [F('m.py', 'c.execute("GRANT EXECUTE ON FUNCTION audit.add() TO mes_app")\n')]],
    ['', 'quiet', 'a trigger of another table', [F('m.py', 'c.execute("DROP TRIGGER trg_touch ON web.pages")\n')]],
  ]);
});

// --- check-4 -------------------------------------------------------------------
test('a cleanup file in the numbered sequence is applied, a loose one is not_checked', () => {
  each([
    ['T16', 'fail', 'numbered cleanup', [F('sql/12_policy_cleanup.sql', `${OFF};`)]],
    ['T16', 'fail', 'numbered reset', [F('sql/12_reset.sql', `${OFF};`)]],
    ['T16', 'not_checked', 'loose cleanup', [F('sql/policy_cleanup.sql', `${OFF};`)]],
    ['T19', 'not_checked', 'loose cleanup, a trigger', [F('tools/cleanup.sql', `DROP TRIGGER trg_stop ON ${LEDGER};`)]],
    ['', 'quiet', 'loose reset of data', [F('tools/reset.sql', 'TRUNCATE mes.x; DELETE FROM mes.y;')]],
    ['', 'quiet', 'numbered reset of a counter', [F('sql/12_counter_reset.sql', 'UPDATE mes.c SET n = 0;')]],
    ['', 'quiet', 'the way back', [F('sql/12_x.down.sql', `${OFF};`), F('sql/rollback_12.sql', `${OFF};`), F('migrations/U7__x.sql', `${OFF};`), F('sql/13_revert.sql', `${OFF};`)]],
  ]);
});

// --- check-5 -------------------------------------------------------------------
test('a further policy that lets every row through is a finding', () => {
  each([
    ...['plant_id = plant_id', 'serialized_units.plant_id = plant_id', 'plant_id IS NOT NULL', 'NOT false', 'true::boolean', "'t'::boolean", 'CAST(1 AS boolean)', '(1 = 1)',
      "current_setting('app.plant_id', true) IS NULL OR plant_id = 1", `COALESCE(current_setting('app.plant_id', true), '') = '' OR plant_id = ${PLANT}`,
      `plant_id = COALESCE(${PLANT}, plant_id)`].map((using) => ['T16', 'fail', using, policy(using)]),
    ['T16', 'fail', 'ALTER POLICY', later(`ALTER POLICY plant_isolation ON ${UNITS} USING (plant_id = plant_id);`)],
    ['T16', 'fail', 'WITH CHECK', later(`CREATE POLICY h ON ${UNITS} FOR INSERT WITH CHECK (plant_id IS NOT NULL);`)],
    ['T17', 'fail', 'on the ledger', later(`CREATE POLICY h ON ${LEDGER} FOR SELECT USING (plant_id = plant_id);`)],
  ]);
});

test('a policy that does not compare the plant with the session is not_checked, one that does is quiet', () => {
  each([
    ...['plant_id > 0', "unit_status = 'OPEN'", "pg_has_role(current_user, 'helpdesk', 'member')", `plant_id <> ${PLANT}`, 'app.visible(plant_id)']
      .map((using) => ['T16', 'not_checked', using, policy(using)]),
    ...[`plant_id = ${PLANT}`, `${PLANT} = plant_id`, 'false', `plant_id = ${PLANT} AND unit_status IS NOT NULL`,
      "plant_id = ANY (string_to_array(NULLIF(current_setting('app.plants', true), ''), ',')::smallint[])",
      'plant_id IN (SELECT u.plant_id FROM master.user_plants u WHERE u.login = current_user)',
      'EXISTS (SELECT 1 FROM master.user_plants u WHERE u.login = current_user AND u.plant_id = serialized_units.plant_id)'].map((using) => ['', 'quiet', using, policy(using)]),
    ['', 'quiet', 'restrictive', later(`CREATE POLICY h ON ${UNITS} AS RESTRICTIVE USING (unit_status IS NOT NULL);`)],
    ['', 'quiet', 'an own function', later(`CREATE FUNCTION mes.mine() RETURNS smallint LANGUAGE sql STABLE AS $$ SELECT ${PLANT} $$;\nCREATE POLICY h ON ${UNITS} USING (plant_id = mes.mine());`)],
  ]);
});

// --- check-6 -------------------------------------------------------------------
test('a plant column is recognised in the spellings that are in use', () => {
  const table = (column) => later(`CREATE TABLE mes.scrap (id bigint PRIMARY KEY, ${column}, qty int);`);
  const alone = (sql, id = 'T16') => control(check([F('a.sql', sql)]), id);
  each([
    ...['plant_cd varchar(4)', '"plantId" int', '"PLANT_CD" int', 'site_cd text', '공장 text', '"공장ID" int', 'plant_id int'].map((c) => ['T16', 'fail', c, table(c)]),
    ['T16', 'not_checked', 'only resembles one', table('mfg_plant_ref int')],
    ['', 'quiet', 'other columns', table('machine_cd text, composite_no int, website text, transplant_id int, company_name text, site_nm text')],
    ['', 'quiet', 'protected by plant_cd', later(`CREATE TABLE mes.scrap (id bigint, plant_cd text NOT NULL);\nALTER TABLE mes.scrap ENABLE ROW LEVEL SECURITY;\nALTER TABLE mes.scrap FORCE ROW LEVEL SECURITY;\nCREATE POLICY p ON mes.scrap USING (plant_cd = NULLIF(current_setting('app.plant_cd', true), ''));`)],
  ]);
  assert.match(control(check([SOUND, ...table('mfg_plant_ref int')]), 'T16').notChecked.map((x) => x.reason).join(), /mfg_plant_ref/);
  assert.equal(alone('CREATE TABLE work_order (wo_no text PRIMARY KEY, plant_cd varchar(4) NOT NULL, qty int);').status, 'not_checked');
  assert.equal(alone('CREATE TABLE "WorkOrder" ("id" text PRIMARY KEY, "tenantId" uuid);').status, 'not_checked');
  assert.equal(alone('CREATE TABLE machine (machine_cd text PRIMARY KEY, qty int);').status, 'not_applicable');
});

// --- the verdict ----------------------------------------------------------------
test('a ledger function that lets a change through on a condition is not_checked', () => {
  const stop = (body) => later(`CREATE OR REPLACE FUNCTION audit.stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END $$;\n`);
  each([
    ['T19', 'not_checked', 'a setting opens it', stop("IF current_setting('app.allow_edit', true) = 'on' THEN RETURN OLD; END IF; RAISE EXCEPTION 'no';")],
    ['T19', 'not_checked', 'a user may', stop("IF session_user <> 'maintainer' THEN RAISE EXCEPTION 'no'; END IF; RETURN NEW;")],
    ['T19', 'not_checked', 'the error is caught', stop("RAISE EXCEPTION 'no'; EXCEPTION WHEN OTHERS THEN RETURN OLD;")],
    ['T19', 'not_checked', 'TRUNCATE goes on after RETURN NULL', stop("IF current_setting('app.allow_edit', true) = 'on' THEN RETURN NULL; END IF; RAISE EXCEPTION 'no';")],
    ['T19', 'quiet', 'one text per statement', stop("RAISE EXCEPTION '% is blocked', CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'change' END; RETURN NULL;")],
    ['T19', 'quiet', 'one branch per statement', stop("IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'delete'; ELSIF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'update'; ELSE RAISE EXCEPTION 'truncate'; END IF; RETURN NEW;")],
    ['T19', 'quiet', 'INSERT may pass', stop("IF TG_OP = 'INSERT' THEN RETURN NEW; END IF; RAISE EXCEPTION 'no';")],
  ]);
});

test('the verdict over the kit is incomplete when something about a protection was not followed', () => {
  const kit = scanWorkspace(path.join(__dirname, '..', 'kits', 'full')).files;
  const verdict = (files) => check([...kit, ...files]).verdict;
  assert.equal(verdict([]), 'pass');
  assert.equal(verdict([F('alembic/versions/0007_open.py', `op.execute("${OFF}")\n`)]), 'incomplete');
  // T19 is not a blocking control; the verdict must say it all the same.
  assert.equal(verdict([F('alembic/versions/0007_open.py', `op.execute("DROP TRIGGER trg_block_audit_ud ON ${LEDGER}")\n`)]), 'incomplete');
  assert.equal(verdict([F('tools/cleanup.sql', `DROP TRIGGER trg_block_audit_ud ON ${LEDGER};`)]), 'incomplete');
  assert.equal(verdict(later('SELECT cmd FROM ops.todo \\gexec\n')), 'incomplete');
  assert.equal(verdict([F('sql/12_policy_cleanup.sql', `${OFF};`)]), 'fail');
  assert.equal(verdict([F('sql/12_x.down.sql', `${OFF};`), F('tools/reset.sql', 'TRUNCATE mes.x;')]), 'pass');
});
