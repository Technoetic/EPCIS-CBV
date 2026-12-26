'use strict';

// Settings, passwords and program files that the check read wrongly or left out
// without a word, on both sides: what has to be reported and what has to stay quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { estimateCapacity } = require('../lib/capacity.cjs');
const { evaluateControls } = require('../lib/controls.cjs');
const { classifyFile, scanWorkspace } = require('../lib/workspace.cjs');
const { checkExitCode, formatCapacity, formatCheckReport } = require('../scripts/epcis.cjs');

const full = scanWorkspace(path.resolve(__dirname, '..', 'kits', 'full'));
const F = (name, text) => ({ path: name, kind: classifyFile(name), text });
const list = (files) => Object.entries(files).map(([name, text]) => F(name, text));
const evaluate = (files, options) => evaluateControls({ root: '.', files, skipped: [], skippedByReason: {}, unicodeFindings: [] }, options);
const control = (report, id) => report.controls.find((c) => c.id === id);

// [control, wanted status, label, { file: text }, line of the finding]. "quiet": pass
// or nothing to judge.
function table(rows) {
  const wrong = [];
  for (const [id, wanted, label, files, line] of rows) {
    const c = control(evaluate(list(files)), id);
    if (wanted === 'quiet' ? !['pass', 'not_applicable'].includes(c.status) : c.status !== wanted) wrong.push(`${label}: ${id} is ${c.status}, not ${wanted} ${JSON.stringify([...c.findings, ...c.notChecked])}`);
    else if (line && c.findings[0].line !== line) wrong.push(`${label}: line ${c.findings[0].line}, not ${line}`);
  }
  assert.deepEqual(wrong, []);
}

test('a profile whose tables were not found is never a pass, also without any SQL file', () => {
  const ops = list({ 'pgbouncer.ini': '[pgbouncer]\nauth_type = scram-sha-256\n', 'deploy.sh': '#!/bin/sh\necho hi\n' });
  for (const profile of ['lite', 'full', 'auto']) {
    const report = evaluate(ops, { profile });
    assert.equal(report.verdict, 'incomplete', profile);
    assert.equal(checkExitCode(report, true), 3, profile);
  }
  assert.match(evaluate(ops, { profile: 'lite' }).incompleteReasons.join(), /--profile lite was asked for/);
  // A folder of migrations names the tables of the kit, but does not hold them.
  const later = evaluate(list({ 'sql/99.sql': 'ALTER TABLE trace.trace_object ADD COLUMN note text;' }), { profile: 'lite' });
  assert.match(later.incompleteReasons.join(), /--profile lite was asked for/);
  assert.equal(evaluateControls(full, { profile: 'full' }).verdict, 'pass');
  // A pass with a control that was not judged says so in its first line.
  const files = full.files.map((f) => ({ ...f, text: f.text.replace(/^\s*jit(?: =|:) off$/m, '') }));
  const report = evaluateControls({ ...full, files });
  assert.deepEqual([report.verdict, control(report, 'T02').status], ['pass', 'not_checked']);
  assert.match(formatCheckReport(report), /^Verdict: PASS\. Nothing wrong was found, but 1 control\(s\) could not be judged/);
});

test('the exit code is 3 whenever something could not be checked, also next to a finding', () => {
  const open = F('ops/pg_hba.conf', 'host all all 0.0.0.0/0 trust');
  const lost = { skipped: [{ file: 'old.sql', reason: 'INVALID_UTF8' }], skippedByReason: { INVALID_UTF8: 1 } };
  for (const [label, workspace, plain, strict] of [
    ['sound', full, 0, 0],
    ['a finding', { ...full, files: [...full.files, open] }, 0, 2],
    ['an unread file', { ...full, ...lost }, 3, 3],
    ['both', { ...full, ...lost, files: [...full.files, open] }, 3, 2],
  ]) {
    const report = evaluateControls(workspace);
    assert.deepEqual([checkExitCode(report, false), checkExitCode(report, true)], [plain, strict], label);
  }
});

const compose = (value) => ({ 'docker-compose.yml': `services:\n  db:\n    image: postgres:17\n    environment:\n      POSTGRES_PASSWORD: ${value}\n` });
const role = (value) => ({ 'a.sql': `ALTER ROLE trace_app PASSWORD '${value}';` });
const pod = (name, value) => ({ 'k8s/db.yaml': `kind: Pod\nspec:\n  containers:\n    - name: db\n      image: postgres:17\n      env:\n        - name: ${name}\n          ${value}\n        - name: TZ\n          value: UTC\n` });

test('T15: a weak password that is set is a password', () => {
  table([
    ...['changeme', 'password', 'secret', 'postgres', 'example', 'dummy', 'your_password', '"!Qaz2wsx3edc"', '"%Qaz2wsx"', 'pw'].map((v) => ['T15', 'fail', `compose ${v}`, compose(v), 5]),
    ...['changeme', '!Qaz2wsx3edc', '%Qaz2wsx3edc', '$ecret12', ':abc123', '[abc123', 'it is long'].map((v) => ['T15', 'fail', `SQL ${v}`, role(v), 1]),
    ['T15', 'fail', 'list form with !', { 'docker-compose.yml': 'services:\n  db:\n    environment:\n      - POSTGRES_PASSWORD=!Qaz2wsx3edc\n' }, 4],
    ['T15', 'fail', 'default of a variable', compose('${POSTGRES_PASSWORD:-changeme}'), 5],
    ['T15', 'fail', 'default in Spring', { 'src/application.yml': 'spring:\n  datasource:\n    url: jdbc:postgresql://db/mes\n    password: ${DB_PASSWORD:changeme}\n' }, 4],
    ['T15', 'fail', 'block text', compose('|\n        Tr0ub4dor'), 5],
    ['T15', 'fail', 'URL', { 'app/w.py': "import psycopg\nDSN = 'postgresql://app:password@db.example.com/mes'\n" }, 2],
    ['T15', 'fail', 'words in a comment do not excuse it', { 'deploy/run.sh': '#!/bin/sh\n# the demo password was replaced on 2026-11-02\nexport PGPASSWORD=Tr0ub4dor\n' }, 3],
    ['T15', 'fail', 'JavaScript with a space', { 'db.js': "const { Pool } = require('pg');\nnew Pool({ connectionTimeoutMillis: 5, password :'secret' });\n" }, 2],
    ['T15', 'fail', 'ini with a comment behind it', { 'app.ini': '[mes]\nhost = db1\npassword = Tr0ub4dor ; since May\n' }, 3],
    ['T15', 'fail', 'ENV with a space', { Dockerfile: 'FROM postgres:17\nENV POSTGRES_PASSWORD changeme\n' }, 2],
    ['T15', 'fail', 'ALTER ROLE from a shell', { 'deploy/run.sh': 'psql -c "ALTER ROLE trace_app PASSWORD \'Tr0ub4dor\'"\n' }, 1],
  ]);
});

test('T15: Kubernetes names and values', () => {
  table([
    ['T15', 'fail', 'name, value', pod('POSTGRES_PASSWORD', 'value: Tr0ub4dor'), 8],
    ['T15', 'fail', 'weak value', pod('PGPASSWORD', 'value: "changeme"'), 8],
    ['T15', 'fail', 'value first', { 'k8s/db.yaml': 'env:\n  - value: Tr0ub4dor\n    name: POSTGRES_PASSWORD\n' }, 2],
    ['T15', 'fail', 'on one line', { 'k8s/db.yaml': 'env: [{name: POSTGRES_PASSWORD, value: Tr0ub4dor}]\n' }, 1],
    ['T03', 'fail', 'trust as a value', pod('POSTGRES_HOST_AUTH_METHOD', 'value: trust'), 8],
    ['T15', 'pass', 'from a secret', pod('POSTGRES_PASSWORD', 'valueFrom:\n            secretKeyRef: {name: db, key: password}')],
    ['T15', 'pass', 'from a secret, after another value', { 'k8s/db.yaml': 'env:\n  - name: POSTGRES_USER\n    value: mes\n  - name: POSTGRES_PASSWORD\n    valueFrom:\n      secretKeyRef:\n        name: db\n        key: password\n' }],
    ['T15', 'pass', 'Helm', pod('POSTGRES_PASSWORD', 'value: {{ .Values.db.password | quote }}')],
    ['T15', 'quiet', 'another variable', pod('POSTGRES_PASSWORD', 'value: $(DB_PASSWORD)')],
  ]);
});

test('T15: what only stands in for a password stays quiet', () => {
  table([
    ...['REPLACE_WITH_DB_PASSWORD', '<your password>', '${POSTGRES_PASSWORD}', '${POSTGRES_PASSWORD:?set it}', '${POSTGRES_PASSWORD:-}', '$POSTGRES_PASSWORD', '{{ db_password }}', '"{{ db_password }}"', '$(cat /run/secrets/db)', '%(password)s', '""', '', 'null', '!vault |\n        $ANSIBLE_VAULT;1.1', '!Ref DbPassword', '*db_password', 'ENC[AES256_GCM,data:x]'].map((v) => ['T15', 'quiet', `compose ${v}`, compose(v)]),
    ...['REPLACE_WITH_PASSWORD', '<PASSWORD>', '${PW}', '$PW'].map((v) => ['T15', 'quiet', `SQL ${v}`, role(v)]),
    ['T15', 'quiet', 'quote_literal()', { 'a.sql': "DO $ BEGIN EXECUTE 'ALTER ROLE app PASSWORD ' || quote_literal(pw) || ' VALID UNTIL ''infinity'''; EXECUTE 'ALTER ROLE app PASSWORD ''' || pw || ''''; END $;" }],
    ['T15', 'quiet', 'SQL put together in Python', { 'w.py': 'import psycopg\ncur.execute("ALTER ROLE app PASSWORD \'" + pw + "\'")\ncur.execute(f"ALTER ROLE app PASSWORD \'{pw}\'")\n' }],
    ['T15', 'quiet', 'null in a flow map', { 'docker-compose.yml': 'services: {db: {environment: {POSTGRES_PASSWORD: null}}}\n' }],
    ['T15', 'quiet', 'format()', { 'a.sql': "DO $$ BEGIN EXECUTE format('ALTER ROLE app PASSWORD %L', current_setting('x.password')); EXECUTE format('ALTER ROLE app PASSWORD ''%s''', x); END $$;" }],
    ['T15', 'quiet', 'shell', { 'run.sh': '[ -z "$PGPASSWORD" ] && exit 1\n: "${PGPASSWORD:?set it}"\nexport PGPASSWORD=`cat /run/secrets/db`\nexport PGPASSWORD="$1"\nPGPASSWORD= psql -l\npsql -v pw="$PW" -c "ALTER ROLE app PASSWORD :\'pw\'"\npsql -c "ALTER ROLE app PASSWORD \'$PW\'"\necho "${DB_PASSWORD:?set it}"\n' }],
    ['T15', 'quiet', 'PowerShell', { 'run.ps1': '$env:PGPASSWORD = Get-Content C:/secrets/db.txt\n$env:PGPASSWORD = $pw\n' }],
    ['T15', 'quiet', 'batch file', { 'run.bat': 'rem set PGPASSWORD=Tr0ub4dor\nset PGPASSWORD=%DB_PASSWORD%\nset PGPASSWORD=%1\n' }],
    ['T15', 'quiet', 'Python', { 'w.py': "import os, psycopg\npw = os.environ['PGPASSWORD']\ndsn = f\"host=db password={pw} connect_timeout=5\"\nother = 'host=db password=%s' % pw\ncur.execute('UPDATE users SET password = crypt(%s, gen_salt(8)) WHERE id = %s')\nprint('usage: postgresql://user:password@host/db')\n" }],
    ['T15', 'quiet', 'commented line of an ini file', { 'pgbouncer.ini': '[databases]\n;forcedb = host=localhost user=baz password=foo\n[pgbouncer]\nauth_type = scram-sha-256\n' }],
  ]);
});

test('T15: a bare password counts next to a database, a label does not', () => {
  table([
    ['T15', 'fail', 'host in the block', { 'config/app.yml': 'mes:\n  host: db1\n  username: app\n  password: Tr0ub4dor\n' }, 4],
    ['T15', 'fail', 'weak word in the block', { 'config/app.yml': 'mes:\n  host: db1\n  password: secret\n' }, 3],
    ['T15', 'fail', 'flow map', { 'config/app.yml': 'mes: {host: db1, password: Tr0ub4dor}\n' }, 1],
    ['T15', 'fail', 'driver elsewhere in the file', { 'config/app.yml': 'driver: org.postgresql.Driver\nlogin:\n  user: app\n  password: Tr0ub4dor\n' }, 4],
    ['T15', 'fail', 'properties', { 'app.properties': 'mes.url=//db1/mes\nmes.password=Tr0ub4dor\n' }, 2],
    ['T15', 'fail', 'ini section', { 'app.ini': '[mail]\nfrom = a@example.com\n[mes]\nserver = db1\npassword = Tr0ub4dor\n' }, 5],
    ['T15', 'fail', 'key says database', { 'app.toml': 'db_password = "Tr0ub4dor"\n' }, 1],
    ['T15', 'fail', 'Helm values', { 'values.yaml': 'postgresql:\n  auth:\n    postgresPassword: Tr0ub4dor\n' }, 3],
    ['T15', 'fail', 'a real connection in a file with a language code', { 'app_ko.properties': 'spring.datasource.url=jdbc:postgresql://db1/mes\nspring.datasource.password=Tr0ub4dor\n' }, 2],
    ['T15', 'pass', 'Korean labels', { 'web/locales/ko.yml': 'ko:\n  login:\n    username: 사용자\n    password: 비밀번호\n' }],
    ['T15', 'pass', 'Korean labels in properties', { 'web/messages_ko.properties': 'login.password=비밀번호\n' }],
    ['T15', 'pass', 'German labels of a connection form', { 'web/i18n/de.yml': 'de:\n  database:\n    host: Server\n    port: Port\n    password: Passwort\n' }],
    ['T15', 'pass', 'another block without a database', { 'config/app.yml': 'web:\n  title: MES\nlogin:\n  password: Tr0ub4dor\n' }],
    ['T15', 'pass', 'a sentence', { 'config/app.yml': 'form:\n  host: x\n  password: Enter your password\n' }],
    ['T15', 'pass', 'a switch', { 'config/app.yml': 'db:\n  host: x\n  show_password: false\n' }],
  ]);
  const c = control(evaluate(list({ 'config/app.yml': 'login:\n  password: Tr0ub4dor\n' })), 'T15');
  assert.match(c.evidence.join(), /1 password entries without a database next to them not reported: config\/app\.yml/);
});

const leak = 'import psycopg\nconn = psycopg.connect("host=192.0.2.5 dbname=mes user=edge password=Tr0ub4dor")\nconn.execute("SELECT pg_advisory_lock(7)")\nconn.execute("SET LOCAL app.plant_id = %s", (1,))\n';

test('only test folders and the names of a test runner are left out, and the report names them', () => {
  for (const name of ['edge/leak_test_uploader.py', 'edge/leak_test.py', 'edge/test_bench.py', 'edge/sample_uploader.py', 'spec_check/upload.py', 'samples/upload.py', 'demo/upload.py']) {
    const report = evaluate([F(name, leak)]);
    assert.deepEqual(['T11', 'T13', 'T15'].map((id) => control(report, id).status), ['fail', 'fail', 'fail'], name);
    assert.deepEqual(report.notJudged, [], name);
  }
  const cases = `${leak}def test_upload():\n    pass\n`;
  for (const [name, text] of [['tests/upload.py', leak], ['src/__tests__/a.js', '// x'], ['fixtures/a.py', leak], ['examples/a.py', leak], ['edge/test_upload.py', cases], ['edge/upload_test.py', cases], ['edge/conftest.py', leak], ['web/a.test.js', '// x'], ['web/a.spec.ts', '// x']]) {
    const report = evaluate([F(name, text)]);
    assert.deepEqual(report.controls.filter((c) => c.status === 'fail').map((c) => c.id), [], name);
    assert.deepEqual(report.notJudged, [name]);
    assert.ok(formatCheckReport(report).includes(`so not judged:\n  ${name}`), name);
  }
});

test('T13: psycopg2 fills in the value of SET LOCAL itself, psycopg 3 does not', () => {
  const code = (driver, sql) => ({ 'edge/w.py': `import ${driver}\nconn = ${driver}.connect(dsn, connect_timeout=5)\ncur = conn.cursor()\ncur.execute("${sql}", (7,))\n` });
  table([
    ['T13', 'pass', 'psycopg2, for the transaction', code('psycopg2', 'SET LOCAL app.plant_id = %s')],
    ['T13', 'fail', 'psycopg2, for the session', code('psycopg2', 'SET app.plant_id = %s'), 4],
    ['T13', 'fail', 'psycopg 3', code('psycopg', 'SET LOCAL app.plant_id = %s'), 4],
  ]);
});

const SOUND = "ssl = on\njit = off\ntimezone = 'UTC'\n";

test('included settings of postgresql.conf are read in order, and a lost one is not checked', () => {
  table([
    ['T03', 'fail', 'include_dir', { 'etc/postgresql.conf': "include_dir 'conf.d'\njit = off\n", 'etc/conf.d/10-ssl.conf': 'ssl = off\n' }, 1],
    ['T03', 'fail', 'absolute path', { 'etc/postgresql.conf': "include_dir = '/etc/postgresql/17/main/conf.d'\n", 'etc/conf.d/10.conf': 'ssl = off\n' }, 1],
    ['T03', 'fail', 'include', { 'etc/postgresql.conf': `${SOUND}include 'site/tls.conf'\n`, 'etc/site/tls.conf': 'ssl = off\n' }, 1],
    ['T03', 'fail', 'include in an include', { 'etc/postgresql.conf': "include 'a.conf'\n", 'etc/a.conf': "include_if_exists 'b.conf'\n", 'etc/b.conf': 'ssl = off\n' }, 1],
    ['T03', 'fail', 'the later file wins', { 'etc/postgresql.conf': `${SOUND}include_dir 'conf.d'\n`, 'etc/conf.d/10.conf': 'ssl = on\n', 'etc/conf.d/20.conf': 'ssl = off\n' }, 1],
    ['T03', 'pass', 'switched on again later', { 'etc/postgresql.conf': `${SOUND}include_dir 'conf.d'\n`, 'etc/conf.d/10.conf': 'ssl = off\n', 'etc/conf.d/20.conf': 'ssl = on\n' }],
    ['T02', 'pass', 'jit stands in the included file', { 'etc/postgresql.conf': "include_dir 'conf.d'\n", 'etc/conf.d/10.conf': SOUND }],
    ['T03', 'pass', 'files that include each other', { 'etc/postgresql.conf': `include 'postgresql.b.conf'\n${SOUND}`, 'etc/postgresql.b.conf': "include 'postgresql.conf'\n" }],
    ['T01', 'fail', 'one setting in conf.d', { 'etc/conf.d/00-param.conf': 'old_snapshot_threshold = 1h\n' }, 1],
    ['T03', 'fail', 'ssl alone in conf.d', { 'db/conf.d/ssl.conf': '# TLS\nssl = off\n' }, 2],
    ['T03', 'not_applicable', 'nginx in conf.d', { 'nginx/conf.d/ssl.conf': 'ssl off;\nssl_protocols TLSv1.2;\nssl_ciphers HIGH;\n' }],
    ['T03', 'not_applicable', 'redis in conf.d', { 'redis/conf.d/a.conf': 'port 6379\n' }],
    ['T03', 'not_applicable', 'another program in conf.d', { 'app/conf.d/a.conf': 'ssl = off\nlisten-address = 1\n' }],
  ]);
  for (const line of ["include 'site.conf'", "include_if_exists 'site.conf'", "include_dir 'conf.d'", "include_dir '/etc/postgresql/17/main/conf.d'", "include '../../x.conf'"]) {
    const report = evaluate(list({ 'etc/postgresql.conf': `${SOUND}${line}\n` }));
    for (const id of ['T01', 'T02', 'T03']) {
      const c = control(report, id);
      assert.equal(c.status, 'not_checked', `${line}: ${id}`);
      assert.deepEqual([c.notChecked[0].file, c.notChecked[0].line], ['etc/postgresql.conf', 4]);
    }
  }
});

const dcs = (parameters, rest) => ({ 'site2/patroni.yml': `scope: s2\nbootstrap:\n  dcs:\n    postgresql:\n      ${parameters}\npostgresql:\n  ${rest}\n` });
const BLOCK = 'parameters:\n        ssl: "on"\n        jit: "off"\n        timezone: UTC';
const RULES = 'pg_hba:\n    - hostssl all all 10.0.0.0/8 scram-sha-256';

test('patroni.yml in flow style is read like block style', () => {
  table([
    ['T03', 'fail', 'trust in a flow list', dcs(BLOCK, 'pg_hba: ["host all all 0.0.0.0/0 trust"]'), 10],
    ['T03', 'fail', 'over several lines, without quotes', dcs(BLOCK, 'pg_hba: [ # rules\n    hostssl all all 10.0.0.0/8 scram-sha-256,\n    host all all ::/0 trust,\n  ]'), 12],
    ['T03', 'fail', 'on the line below', dcs(BLOCK, "pg_hba:\n    ['host all all 0.0.0.0/0 trust']"), 11],
    ['T03', 'pass', 'sound flow list', dcs(BLOCK, 'pg_hba: ["hostssl all all 10.0.0.0/8 scram-sha-256", "local all all peer"]')],
    ['T21', 'pass', 'ssl in a flow map', dcs('parameters: {ssl: "on", jit: "off", timezone: UTC}', RULES)],
    ['T02', 'pass', 'jit and timezone in a flow map', dcs('parameters: {ssl: "on", jit: "off", timezone: UTC}', RULES)],
    ['T21', 'fail', 'ssl off in a flow map', dcs('parameters: {ssl: off, jit: off}', RULES), 5],
    ['T21', 'fail', 'no ssl in a flow map', dcs('parameters: {jit: off}', RULES), 5],
    ['T02', 'fail', 'timezone in a flow map over lines', dcs('parameters: {\n        ssl: on, jit: off,\n        timezone: Asia/Seoul }', RULES), 7],
    ['T21', 'pass', 'a whole file as JSON', { 'patroni.yml': '{"scope": "s", "bootstrap": {"dcs": {"postgresql": {"parameters": {"ssl": "on"}}}},\n "postgresql": {"pg_hba": ["hostssl all all 10.0.0.0/8 scram-sha-256"]}}\n' }],
    ['T21', 'pass', 'anchor in front of a block', dcs(BLOCK.replace('parameters:', 'parameters: &shared'), RULES)],
    ['T21', 'pass', 'aliases in parts nobody judges', dcs(BLOCK, `authentication: *login\n  ${RULES}\ntags: {a: *b}`)],
  ]);
});

test('alert rules in flow style are read, and what is lost is said', () => {
  table([
    ['T24', 'fail', 'old metric in a flow map', { 'alerts.yml': 'groups: [{name: a, rules: [{alert: L, expr: "pg_replication_lag > 30"}]}]\n' }, 1],
    ['T24', 'pass', 'sound rule with flow labels', { 'alerts.yml': 'groups:\n- name: a\n  rules:\n  - alert: L\n    expr: pg_replication_lag_seconds{job="x"} > 30\n    labels: {severity: page}\n' }],
    ['T24', 'not_checked', 'one rule is an alias', { 'alerts.yml': 'groups:\n- name: a\n  rules:\n  - *shared\n  - alert: L\n    expr: pg_replication_lag_seconds > 30\n' }],
  ]);
});

test('what cannot be read in patroni.yml is not checked: no finding and no pass', () => {
  for (const [label, files] of Object.entries({
    'alias for the settings': dcs('parameters: *shared', RULES),
    'merge key': dcs('parameters:\n        <<: *shared\n        jit: off', RULES),
    'template for the settings': dcs('parameters: {{ params }}', RULES),
    'alias in a flow map': dcs('parameters: {ssl: *tls, jit: off}', RULES),
    'flow map that is not closed': dcs('parameters: {ssl: "on"', RULES),
    'alias for the rules': dcs(BLOCK, 'pg_hba: *rules'),
    'alias among the rules': dcs(BLOCK, `${RULES}\n    - *more`),
    'rules as one text': dcs(BLOCK, 'pg_hba: |\n    host all all 0.0.0.0/0 trust'),
    'the whole section': { 'patroni.yml': 'scope: s\nbootstrap: *b\npostgresql: *p\n' },
  })) {
    const report = evaluate(list(files));
    for (const id of ['T02', 'T03', 'T21']) assert.equal(control(report, id).status, 'not_checked', `${label}: ${id} ${JSON.stringify(control(report, id).findings)}`);
    assert.equal(report.verdict, 'incomplete', label);
  }
  // A gap in one part says nothing about another part.
  const gap = control(evaluate(list(dcs('parameters: {jit: off}', 'pg_hba: *rules'))), 'T21');
  assert.match(gap.findings.map((f) => f.message).join(), /missing ssl/);
  const copy = evaluate(list(dcs(BLOCK, `${RULES}\n  basebackup: *copy`)));
  assert.deepEqual(['T02', 'T03', 'T21'].map((id) => control(copy, id).status), ['pass', 'pass', 'not_checked']);
  // A finding in the part that can be read stays.
  assert.equal(control(evaluate(list(dcs('parameters:\n        <<: *shared\n        ssl: off', RULES))), 'T21').status, 'fail');
});

test('capacity takes telemetry off the disk before it says how long the disk lasts', () => {
  const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 0.006, `${label}: ${actual}, by hand ${expected}`);
  // Bytes a year for one line, and telemetry: devices x 10 Hz x a day x 96 bytes x 1.8.
  const units = 3600 * 24 * 300;
  const kept = units * (260 * 1.37 + 5 * 150 * 2.65 + 12 * 95 * 1.8);
  const detached = units * (8 * 205 * 2.05 + 4 * 225 * 1.73);
  const raw = (devices) => devices * 10 * 3600 * 24 * 96 * 1.8;
  const disk = 7.68e12;

  const some = estimateCapacity({ lines: 1, telemetryDevices: 1000 }).hotTier;
  const onDisk = raw(1000) * (7 + 173 / 10);
  near(some.yearsUntilHotVolumeFull, (disk - onDisk - 2 * detached) / kept, 'years');
  near(some.range.yearsUntilHotVolumeFull[0], (disk - onDisk - 3 * detached) / (1.5 * kept), 'years, worse end');
  near(some.year15HotWithUnpartitionedTib, (2 * detached + 15 * kept + onDisk) / 2 ** 40, 'disk in year 15');
  assert.equal(some.warning, null);

  // Telemetry alone is larger than the disk: day 7 of full rows, then a tenth a day.
  const cap = estimateCapacity({ lines: 1, telemetryDevices: 3000 });
  const day = (disk - raw(3000) * 7 * 0.9) / (raw(3000) / 10 + (kept + detached) / 365);
  near(cap.hotTier.yearsUntilHotVolumeFull, day / 365, 'years when telemetry does not fit');
  assert.ok(cap.hotTier.range.headroomPct[0] < 0);
  assert.match(cap.hotTier.warning, /telemetry .* alone/i);
  assert.match(formatCapacity(cap), /^WARNING: .*telemetry/im);

  // A negative headroom always warns, and a roomy disk with telemetry does not.
  for (const telemetryDevices of [0, 50, 500, 1500, 2100, 2170, 2180, 5000]) {
    for (const hotYears of [2, 15]) {
      const { range, warning } = estimateCapacity({ lines: 2, telemetryDevices, hotYears }).hotTier;
      if (range.headroomPct[0] < 0) assert.ok(warning, `${telemetryDevices} devices, ${hotYears} years: ${range.headroomPct}`);
      assert.ok(range.yearsUntilHotVolumeFull[0] > 0 && range.yearsUntilHotVolumeFull[0] <= range.yearsUntilHotVolumeFull[1]);
    }
  }
  assert.equal(estimateCapacity({ telemetryDevices: 50, diskDecimalTb: 1000 }).hotTier.warning, null);
});
