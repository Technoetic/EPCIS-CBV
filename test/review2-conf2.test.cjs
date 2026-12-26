'use strict';

// The second review of the check: default passwords in program code, settings that
// stand inside Kubernetes and Compose files, sound files that failed, and tables made
// by other frameworks. Every rule on both sides: what is reported, what stays quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { findPasswords } = require('../lib/config.cjs');
const { evaluateControls } = require('../lib/controls.cjs');
const { scanHiddenUnicode } = require('../lib/unicode.cjs');
const { classifyFile, scanWorkspace } = require('../lib/workspace.cjs');

const full = scanWorkspace(path.resolve(__dirname, '..', 'kits', 'full'));
const F = (name, text) => ({ path: name, kind: classifyFile(name), text });
// The kit with a few files more: sound files must leave it a pass.
const add = (files) => evaluateControls({ ...full, files: [...full.files, ...Object.entries(files).map(([name, text]) => F(name, text))] });
const control = (report, id) => report.controls.find((c) => c.id === id);
const told = (report) => JSON.stringify([report.incompleteReasons, report.controls.flatMap((c) => [...c.findings, ...c.notChecked].map((x) => `${c.id} ${x.file}:${x.line} ${x.message || x.reason}`))]);

const PW = 'Nx7trace';
const py = (text) => F('app/db.py', `import os, psycopg\n${text}\n`);
const js = (text) => F('src/db.js', `const { Pool } = require('pg');\n${text}\n`);
const ts = (text) => F('src/db.ts', `import { Pool } from 'pg';\n${text}\n`);
const go = (text) => F('cmd/db.go', `import "github.com/jackc/pgx/v5"\n${text}\n`);
const compose = (text) => F('docker-compose.yml', `services:\n  db:\n    image: postgres:17\n    environment:\n      ${text}\n`);
const sh = (text) => F('deploy/run.sh', `#!/bin/sh\n${text}\n`);

function passwords(wanted, files) {
  const wrong = files.filter((f) => !!findPasswords(f).found.length !== wanted).map((f) => `${f.path}: ${f.text}`);
  assert.deepEqual(wrong, [], wanted ? 'has to be reported' : 'has to stay quiet');
}

test('T15: a default password in program code is a password', () => {
  passwords(true, [
    py(`db_password: str = "${PW}"`),
    py(`password: Annotated[str, Field(min_length=1)] = "${PW}"`),
    py(`password: SecretStr = SecretStr("${PW}")`),
    py(`password: str = Field(description='x', default="${PW}")`),
    py(`c = psycopg.connect(password=os.environ.get("DB_PASSWORD", "${PW}"))`),
    py(`password = os.getenv("DB_PASS", "${PW}")`),
    py(`pw = os.getenv(\n    "PGPASSWORD",\n    "${PW}",\n)`),
    py(`pw = os.getenv("DB_PASSWORD") or "${PW}"`),
    py(`password = os.environ["X"] if "X" in os.environ else "${PW}"`),
    py(`DB_PASSWORD = config("DB_PASSWORD", default="${PW}")`),
    py(`parser.add_argument("--db-password", default="${PW}")`),
    py(`dbPassword = "${PW}"`),
    ...['#Nx7trace', ';Nx7trace', '&Nx7trace', '@Nx7trace', "it's-me1", 'changeme'].map((v) => py(`password = "${v}"`)),
    py('c = psycopg.connect(host="db", password="Password")'),
    js(`new Pool({ password: process.env.PGPASSWORD || '${PW}' });`),
    js(`new Pool({ password: process.env['PW'] ?? "${PW}" });`),
    js(`new Pool({\n  password:\n    process.env.PW ||\n    '${PW}',\n});`),
    js(`new Pool({ password: process.env.NODE_ENV === 'production' ? process.env.PW : '${PW}' });`),
    js(`const dbPassword = '${PW}'; new Pool({ password: dbPassword });`),
    js(`const redisPassword = '${PW}';`),
    js(`const pw = getEnv('DB_PASSWORD', '${PW}');`),
    ts(`class C { private readonly dbPassword: string | undefined = '${PW}'; }`),
    go(`password := "${PW}"`),
    go(`dbPassword := getEnv("DB_PASSWORD", "${PW}")`),
    F('src/Db.cs', `using Npgsql;\nclass C { public string Password { get; set; } = "${PW}"; }\n`),
    F('src/Db.cs', `using Npgsql;\nvar p = Environment.GetEnvironmentVariable("DB_PASSWORD") ?? "${PW}";\n`),
  ]);
});

test('T15: reading a password, a label, a type and a placeholder stay quiet', () => {
  passwords(false, [
    ...[
      'password: str', 'password: str = ""', 'password: Optional[str] = None', 'password: str = os.environ["DB_PASSWORD"]',
      'password = os.environ.get("DB_PASSWORD", "")', 'password = os.environ.get("DB_PASSWORD") or ""',
      'password = Path("/run/secrets/db").read_text()', 'password = getpass("Password:")',
      'password = client.get_secret("mes/db/password", "latest")', 'password: str = Field(..., env="DB_PASSWORD")',
      'password: str = "<password>"', 'password: str = "********"', 'FIELDS = {"password": "Password"}',
      'def connect(password: Optional[str], tags: List[str] = "x"):\n    pass', 'if not password:\n    return user or "guest"',
      'if password: name = user or "guest"', 'print("DB password:", "ok")', 'cwd = os.environ.get("PWD", "/srv")', 'password = f"{os.environ[\'PW\']}"',
      'c = connect(password=os.getenv("DB_PASSWORD"), user=os.getenv("DB_USER") or "app")',
    ].map(py),
    ...[
      'new Pool({ password: process.env.PGPASSWORD });', "new Pool({ password: process.env.PGPASSWORD || '' });",
      "new Pool({ password: process.env.PGPASSWORD, user: process.env.PGUSER || 'app' });",
      "const labels = { user: 'User', password: 'Password', dbPassword: 'Password' };",
      "const routes = { forgotPassword: '/forgot-password', resetPassword: '/reset' };",
      "const names = { dbPassword: 'DB_PASSWORD' };", "const type = showPassword ? 'text' : 'password';",
      "errors.password = 'Required';", "if (password === 'x' || user === 'y') {}", 'const dbPassword = `${secret}`;',
    ].map(js),
    ...[
      "type C = { password: string; label: 'x' };", "function f(password: string, mode = 'x') {}",
      "const f = (password: string): Promise<'ok'> => go(password);", "const cols = { password: 'varchar(255)' };",
      '<input type="password" name="password" autoComplete="current-password" placeholder="Password" />;',
    ].map(ts),
  ]);
});

test('T15: a password may start with a # or a ;', () => {
  passwords(true, [
    ...[`POSTGRES_PASSWORD: "#${PW}!"`, `POSTGRES_PASSWORD: ';${PW}'`, `POSTGRES_PASSWORD: "&${PW}"`, `- POSTGRES_PASSWORD=#${PW}`, `POSTGRES_PASSWORD: \${PW:-#${PW}}`].map(compose),
    F('Dockerfile', `FROM postgres:17\nENV POSTGRES_PASSWORD "#${PW}"\n`),
    F('config/app.yml', `db:\n  host: x\n  password: "#${PW}"\n`),
    F('app.properties', `db.url=jdbc:postgresql://x\ndb.password=#${PW}\n`),
    sh(`export PGPASSWORD='#${PW}!'`),
    sh(`export PGPASSWORD="\${PGPASSWORD:-#${PW}}"`),
    sh(`echo "password: ${PW}" > /etc/app.yml`),
  ]);
  passwords(false, [
    ...['POSTGRES_PASSWORD: # set in .env', 'POSTGRES_PASSWORD: "" # set it', 'POSTGRES_PASSWORD: ${PW} # "abc"', 'POSTGRES_PASSWORD: "${PW:?set PW; it is needed}"'].map(compose),
    ...['PGPASSWORD="" psql "dbname=mes"', 'PGPASSWORD= # none', 'echo "Password: ok"'].map(sh),
    F('app.properties', 'db.url=jdbc:postgresql://x?user=a&password=&ssl=true\n'),
  ]);
});

const configMap = (data) => ({ 'k8s/pg.yaml': `kind: ConfigMap\nmetadata:\n  name: postgres-config\ndata:\n${data}` });
const command = (text) => ({ 'docker-compose.yml': `services:\n  db:\n    image: postgres:17\n    ${text}\n` });
const cluster = (section) => ({ 'k8s/cluster.yaml': `apiVersion: postgresql.cnpg.io/v1\nkind: Cluster\nspec:\n  postgresql:\n${section}` });
const OPEN = 'host all all 0.0.0.0/0 trust';

test('T03: access rules and ssl inside Kubernetes, Helm and Compose files are judged', () => {
  for (const [label, files, line] of [
    ['ConfigMap, access rules', configMap(`  pg_hba.conf: |\n    local all all peer\n    ${OPEN}\n`), 7],
    ['ConfigMap, settings', configMap('  postgresql.conf: |\n    jit = off\n    ssl = off\n'), 7],
    ['ConfigMap, patroni.yml', configMap(`  patroni.yml: |\n    postgresql:\n      pg_hba:\n        - ${OPEN}\n`), 8],
    ['Helm values', { 'helm/values.yaml': `primary:\n  pgHbaConfiguration: |-\n    ${OPEN}\n` }, 3],
    ['Helm values, settings', { 'helm/values.yaml': 'image: bitnami/postgresql\nprimary:\n  extendedConfiguration: |-\n    ssl = off\n' }, 4],
    ['CloudNativePG, access rules', cluster(`    pg_hba:\n      - ${OPEN}\n`), 6],
    ['CloudNativePG, ssl', cluster('    parameters:\n      ssl: "off"\n'), 6],
    ['Compose', command('command: postgres -c ssl=off'), 4],
    ['Compose, list', command('command: ["postgres", "-c", "password_encryption=md5"]'), 4],
    ['Compose, list over lines', command('command:\n      - postgres\n      - -c\n      - ssl=off'), 7],
    ['Compose, long option', command('command: postgres -c jit=off --ssl=off'), 4],
    ['Kubernetes arguments', { 'k8s/d.yaml': 'spec:\n  containers:\n    - image: postgres:17\n      args: ["-c", "ssl=off"]\n' }, 4],
    ['the file that hba_file names', { ...command('command: postgres -c hba_file=/etc/pg/access.conf'), 'pg/access.conf': `${OPEN}\n` }, 1],
  ]) {
    const report = add(files);
    const c = control(report, 'T03');
    assert.deepEqual([c.status, c.findings[0]?.line], ['fail', line], `${label}: ${told(report)}`);
    assert.ok(Object.keys(files).includes(c.findings[0].file), label);
  }
  for (const [label, files] of Object.entries({
    'a file that is not here': command('command: postgres -c hba_file=/etc/pg/access.conf'),
    'an alias': cluster('    pg_hba: *rules\n'),
    'a template': configMap('  pg_hba.conf: |\n    {{ .Values.hba | nindent 4 }}\n'),
    'rules as maps': cluster('    pg_hba:\n      - type: host\n        method: trust\n'),
  })) {
    const report = add(files);
    assert.deepEqual([control(report, 'T03').status, report.verdict], ['not_checked', 'incomplete'], label);
    assert.equal(control(report, 'T03').notChecked[0].file, Object.keys(files)[0], label);
  }
});

test('T03: sound settings and settings of other programs stay quiet', () => {
  for (const [label, files] of Object.entries({
    ConfigMap: configMap("  pg_hba.conf: |\n    # rules\n    hostssl all all 10.0.0.0/8 scram-sha-256\n  postgresql.conf: |\n    ssl = on\n    jit = off\n    hba_file = '/etc/pg_hba.conf'\n"),
    CloudNativePG: cluster('    parameters:\n      ssl: "on"\n    pg_hba:\n      - hostssl all all 10.0.0.0/8 scram-sha-256\n'),
    Compose: command('command: ["postgres", "-c", "config_file=/etc/postgresql/postgresql.conf", "-c", "ssl=on"]'),
    'nginx in a ConfigMap': configMap('  default.conf: |\n    ssl off;\n    proxy_pass http://postgres-ui;\n'),
    RabbitMQ: { 'helm/values.yaml': 'extendedConfiguration: |\n  listeners.ssl.default = 5671\n' },
    'another program': { 'docker-compose.yml': 'services:\n  app:\n    depends_on:\n      - postgres\n      - redis\n    command: myapp --ssl=off\n' },
    'psql -c': { 'x.sh': 'psql "host=postgres" -c "SHOW ssl"\n' },
    'a database for tests': { 'docker-compose.test.yml': 'services:\n  db:\n    image: postgres:17\n    command: postgres -c ssl=off\n    environment:\n      POSTGRES_HOST_AUTH_METHOD: trust\n' },
  })) {
    const report = add(files);
    assert.deepEqual([report.verdict, report.summary.notChecked], ['pass', 0], `${label}: ${told(report)}`);
  }
});

const quiet = (rows) => {
  for (const [label, files] of Object.entries(rows)) {
    const report = add(files);
    assert.equal(report.verdict, 'pass', `${label}: ${told(report)}`);
  }
};

test('sound test files, encrypted secrets, CI services and SQLite buffers do not fail the check', () => {
  const plant = 'CREATE TABLE expected (plant_id int, n int);\n';
  quiet({
    pgTAP: { 'tests/sql/rls_test.sql': `BEGIN;\nSELECT plan(1);\n${plant}ROLLBACK;\n` },
    'session lock': { 'tests/seed.sql': 'SELECT pg_advisory_lock(7);\n' },
    'fixture that switches the protection off': { 'test/fixtures/open.sql': 'ALTER TABLE mes.serialized_units DISABLE ROW LEVEL SECURITY;\n' },
    SealedSecret: { 'k8s/sealed.yaml': 'kind: SealedSecret\nmetadata:\n  name: postgres-auth\nspec:\n  encryptedData:\n    password: AgBy3i4OJSWK+PiTySYZZA9rO43cGDEq0Xv8e\n' },
    'GitLab service': { '.gitlab-ci.yml': 'test:\n  services:\n    - postgres:17\n  variables:\n    POSTGRES_PASSWORD: runner\n' },
    'Compose for tests': { 'docker-compose.test.yml': 'services:\n  db:\n    image: postgres:17\n    environment:\n      POSTGRES_PASSWORD: test\n' },
    'SQLite buffer': { 'edge/buffer_schema.sql': 'CREATE TABLE IF NOT EXISTS outbox (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  plant_id INTEGER NOT NULL\n);\n' },
  });
  assert.ok(add({ 'tests/sql/a.sql': plant }).notJudged.includes('tests/sql/a.sql'));
  assert.match(control(add({ '.gitlab-ci.yml': 'variables:\n  POSTGRES_PASSWORD: runner\n' }), 'T15').evidence.join(), /1 password\(s\) in test or example files not reported: \.gitlab-ci\.yml/);
});

test('the same words outside of these files are still reported', () => {
  const plant = 'CREATE TABLE mes.expected (plant_id int, n int);\n';
  for (const [id, label, files] of [
    ['T11', 'an install script includes the test folder', { 'tests/seed.sql': 'SELECT pg_advisory_lock(7);\n', 'db/install.sql': '\\ir ../tests/seed.sql\n' }],
    ['T16', 'SQL outside of the test folder', { 'sql/rls_test.sql': plant }],
    ['T16', 'AUTOINCREMENT in a comment', { 'sql/99_a.sql': `-- id INTEGER PRIMARY KEY AUTOINCREMENT\n${plant}` }],
    ['T16', 'AUTOINCREMENT next to a table of PostgreSQL', { 'sql/99_a.sql': `CREATE TABLE x (id INTEGER PRIMARY KEY AUTOINCREMENT);\n${plant}` }],
    ['T15', 'readable text below encryptedData', { 'k8s/s.yaml': `metadata:\n  name: postgres\nencryptedData:\n  password: ${PW}\n` }],
    ['T15', 'a plain Secret', { 'k8s/s.yaml': `kind: Secret\nmetadata:\n  name: postgres\nstringData:\n  password: ${PW}\n` }],
    ['T15', 'Compose of a leak test station', { 'docker-compose.leak-test.yml': `services:\n  db:\n    image: postgres:17\n    environment:\n      POSTGRES_PASSWORD: ${PW}\n` }],
  ]) {
    const report = add(files);
    assert.equal(control(report, id).status, 'fail', `${label}: ${told(report)}`);
  }
});

test('hidden characters: quiet where a script or an emoji needs them, reported elsewhere', () => {
  for (const [label, text] of Object.entries({
    'woman mechanic': '"\u{1F469}\u200d\u{1F527}"',
    'with a skin colour': '"\u{1F469}\u{1F3FD}\u200d\u{1F527}"',
    'heart on fire': '"\u2764\ufe0f\u200d\u{1F525}"',
    Thai: '"\u0e01\u0e32\u0e23\u200b\u0e15\u0e34\u0e14"',
    Arabic: '"\u200f\u062a\u062a\u0628\u0639\u200f"',
    Hebrew: '"\u05d0\u05d1\u200e 12"',
    Persian: '"\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645"',
    Hindi: '"\u0915\u094d\u200d\u0937"',
  })) assert.deepEqual(scanHiddenUnicode(text, 'a.ts'), [], label);
  for (const [label, text, point] of [
    ['override', 'SELECT \u202e1;', 'U+202E'],
    ['override in Arabic', '"\u062a\u202e\u062a"', 'U+202E'],
    ['isolate', '/* \u2066 */', 'U+2066'],
    ['inside a name', 'plant\u200bid', 'U+200B'],
    ['inside a name, Thai behind it', 'plant\u200bid -- \u0e01\u0e32\u0e23', 'U+200B'],
    ['inside a name, Arabic behind it', 'plant\u200eid -- \u062a', 'U+200E'],
    ['joiner without an emoji', 'user\u200d = 1', 'U+200D'],
    ['between Korean words', '\uacf5\uc7a5\u200b\ucf54\ub4dc', 'U+200B'],
    ['byte order mark inside', 'a\ufeffb', 'U+FEFF'],
  ]) {
    const found = scanHiddenUnicode(text, 'a.sql');
    assert.deepEqual(found.map((f) => f.codePoint), [point], label);
    assert.match(found[0].message, /delete it/);
  }
});

test('tables that other frameworks create make the result incomplete', () => {
  const rails = (call) => ({ 'db/migrate/20261201_scrap.rb': `class Scrap < ActiveRecord::Migration[7.1]\n  def change\n    ${call} do |t|\n      t.integer :plant_id\n    end\n  end\nend\n` });
  const models = (name) => ({ 'app/models.py': `class Scrap(Base):\n    __tablename__ = "${name}"\n    plant_id: Mapped[int]\nBase.metadata.create_all(engine)\n` });
  const entity = (options) => ({ 'src/scrap.entity.ts': `import { Entity } from 'typeorm';\n@Entity(${options})\nexport class Scrap { plant_id: number; }\n` });
  const drizzle = (name) => ({ 'src/schema.ts': `export const x = pgTable('${name}', { plantId: integer('plant_id') });\n` });
  for (const [label, files] of Object.entries({
    Rails: rails('create_table "mes.scrap"'),
    'Rails, symbol': rails('create_table :scrap'),
    'Rails, name from a variable': rails('create_table name'),
    SQLAlchemy: models('scrap'),
    'SQLAlchemy, models elsewhere': { 'app/init.py': 'await conn.run_sync(Base.metadata.create_all)\n' },
    Laravel: { 'database/migrations/1.php': "<?php\nSchema::create('scrap', function (Blueprint $t) { $t->integer('plant_id'); });\n" },
    GORM: { 'cmd/main.go': 'package main\nfunc f(db *gorm.DB) { db.AutoMigrate(&Scrap{}) }\n' },
    TypeORM: entity(''),
    'TypeORM, same name in another schema': entity("{ name: 'serialized_units', schema: 'hr' }"),
    Drizzle: drizzle('scrap'),
    JPA: { 'src/Scrap.java': 'import jakarta.persistence.*;\n@Entity\n@Table(name = "scrap")\npublic class Scrap {}\n' },
  })) {
    const report = add(files);
    assert.equal(report.verdict, 'incomplete', label);
    assert.ok(report.incompleteReasons.some((r) => r.startsWith('tables defined in program code') && r.includes(Object.keys(files)[0])), label);
  }
  quiet({
    'classes for tables of the kit': models('serialized_units'),
    'TypeORM for a table of the kit': entity("{ name: 'serialized_units', schema: 'mes' }"),
    'Drizzle for a table of the kit': drizzle('serialized_units'),
    'JPA for a table of the kit': { 'src/Unit.java': 'import jakarta.persistence.*;\n@Entity\n@Table(name = "serialized_units", schema = "mes")\npublic class Unit {}\n' },
    'Rails, only in a comment': { 'db/x.rb': '# create_table "scrap"\n' },
    'another Entity': { 'src/a.ts': '@Entity()\nexport class Scrap {}\n' },
  });
});

test('T15: other ways to write a default, and calls that only name a setting', () => {
  passwords(true, [
    py(`password: str = Field(\n    description="database password",\n    default="${PW}",\n)`),
    py(`password = cfg.get("db", "pw", fallback="${PW}")`),
    py(`password = config.get("db_pw", "${PW}")`),
    py('password = os.getenv("DB_SECRET", "password")'),
    ts(`const password = this.configService.get<string>('DB_PASSWORD', '${PW}');`),
    ts("const password = this.configService.get('DB_PASSWORD', 'password');"),
    ts(`const env = z.object({\n  DB_PASSWORD: z\n    .string()\n    .default('${PW}'),\n});`),
    ts(`const env = cleanEnv(process.env, { DB_PASSWORD: str({ default: '${PW}' }) });`),
    F('config/database.php', `<?php return ['pgsql' => ['driver' => 'pgsql', 'password' => '${PW}']];\n`),
    F('config/database.php', `<?php return ['pgsql' => ['driver' => 'pgsql', 'password' => env('DB_PASSWORD', '${PW}')]];\n`),
    F('src/db.rs', `use sqlx::postgres::PgConnectOptions;\nlet o = PgConnectOptions::new().password("${PW}");\n`),
    F('src/db.rs', `use tokio_postgres;\nlet p = env::var("DB_PASSWORD").unwrap_or_else(|_| "${PW}".to_string());\n`),
    sh(`: "\${PGPASSWORD:=${PW}}"`),
    sh(`export PW="\${DB_PASSWORD:-${PW}}"`),
  ]);
  passwords(false, [
    py('password = cfg.get("postgresql", "password")'),
    py('c = psycopg.connect(host=config.get("db", "host"), password=config.get("db", "pass"))'),
    py('log.info("db", extra={"password": "set" if password else "missing"})'),
    py('password: SecretStr = Field(alias="DB_PASSWORD")\nuser: str = Field(default="mes")'),
    js("new Pool({ password: config.get('db', 'password') });"),
    js("console.log({ password: cfg.password ? 'set' : 'missing', dbPassword: '[REDACTED]' });"),
    js("const names = { password: '/mes/prod/db/password' };"),
    ts("const env = z.object({ DB_PASSWORD: z.string().min(1), DB_USER: z.string().default('mes') });"),
    F('config/database.php', "<?php return ['driver' => 'pgsql', 'password' => env('DB_PASSWORD', ''), 'x' => ['password' => 'required|min:8']];\n"),
    sh(': "${PGPASSWORD:?set it}"\nexport PGPASSWORD="${PGPASSWORD:-$(cat /run/secrets/pg)}"'),
    F('grafana/ds.yaml', 'type: postgres\npassword: $__file{/run/secrets/grafana}\n'),
  ]);
  // One long word must not take seconds.
  const start = process.cpuUsage().user;
  findPasswords(js(`x = '${'-3.4.25-.75'.repeat(20000)}';`));
  assert.ok(process.cpuUsage().user - start < 3e6);
});

test('T03: access rules under any name, in a Compose file and in a script of a ConfigMap', () => {
  const inline = (name, body) => ({ 'docker-compose.yml': `services:\n  db:\n    image: postgres:17\nconfigs:\n  ${name}:\n    content: |\n${body}` });
  for (const [label, files, line] of [
    ['Compose, content', inline('rules', `      # all\n      ${OPEN}\n`), 8],
    ['Compose, settings', inline('postgresql.conf', '      jit = off\n      ssl = off\n'), 8],
    ['ConfigMap, hba.conf', configMap(`  hba.conf: |\n    ${OPEN}\n`), 6],
    ['ConfigMap, script', configMap(`  init.sh: |\n    echo "${OPEN}" >> "$PGDATA/pg_hba.conf"\n`), 6],
    ['long option with dashes', command('command: postgres --password-encryption=md5'), 4],
  ]) {
    const c = control(add(files), 'T03');
    assert.deepEqual([c.status, c.findings[0]?.line], ['fail', line], label);
  }
  quiet({
    'a text that begins with host': configMap('  README: |\n    host the database in the plant\n'),
    'content of another program': inline('prom', '      global:\n        scrape_interval: 15s\n'),
    'a sound script': configMap('  init.sh: |\n    echo "hostssl all all 10.0.0.0/8 scram-sha-256" >> "$PGDATA/pg_hba.conf"\n'),
  });
});

test('tables: names that JPA and SQLAlchemy write in other ways, SQLite buffers, a folded secret', () => {
  const jpa = (text) => ({ 'src/Unit.java': `import jakarta.persistence.*;\n${text}\n` });
  const table = '@Table(name = "serialized_units", schema = "mes")';
  const sqlalchemy = (text) => ({ 'app/models.py': `class U(Base):\n    __tablename__ = "serialized_units"\n${text}\nBase.metadata.create_all(engine)\n` });
  quiet({
    'entity with a name of its own': jpa(`@Entity(name = "Unit")\n${table}\npublic class Unit {}`),
    '@Table before @Entity': jpa(`${table}\n@Entity\npublic class Unit {}`),
    'an index first': jpa('@Entity\n@Table(indexes = {@Index(name = "ix", columnList = "plant_id")}, name = "serialized_units")\npublic class Unit {}'),
    'a subclass in the table of its parent': jpa(`@Entity\n${table}\npublic class Unit {}\n\n@Entity\n@DiscriminatorValue("S")\nclass Scrap extends Unit {}`),
    'a class for a table of the kit': { 'app/models.py': 'class Unit(Base):\n    __tablename__ = "serialized_units"\n' },
    'a class for a table that SQL creates': { 'app/models.py': 'class Log(Base):\n    __tablename__ = "machine_log"\n', 'db/V2__log.sql': 'CREATE TABLE mes.machine_log (id bigint PRIMARY KEY, note text);\n' },
    'an abstract base, and a table on the screen': { 'app/m.py': 'from rich.table import Table\nclass Base(db.Model):\n    __abstract__ = True\nview = Table("Unit", "Lot")\n' },
    'a SQLModel without a table': { 'app/m.py': 'class LogIn(SQLModel):\n    plant_id: int\n' },
    'SQLAlchemy on SQLite': { 'edge/buffer.py': 'engine = create_engine("sqlite:///buffer.db")\nclass O(Base):\n    __tablename__ = "outbox"\nBase.metadata.create_all(engine)\n' },
    'SQLite without AUTOINCREMENT': { 'edge/buffer.sql': 'PRAGMA journal_mode = WAL;\nCREATE TABLE outbox (id INTEGER PRIMARY KEY, plant_id INTEGER NOT NULL);\n' },
    'SealedSecret, folded': { 'k8s/sealed.yaml': 'kind: SealedSecret\nmetadata:\n  name: postgres\nspec:\n  encryptedData:\n    POSTGRES_PASSWORD: >-\n      AgBy3i4OJSWK+PiTySYZZA9rO43cGDEq0Xv8e\n      AgBy3i4OJSWK+PiTySYZZA9rO43cGDEq0Xv8e\n' },
  });
  for (const [label, files] of Object.entries({
    'a second entity': jpa(`@Entity\n${table}\npublic class Unit {\n}\n\n@Entity\nclass Scrap {}`),
    'joined subclass': jpa(`@Entity\n${table}\n@Inheritance(strategy = InheritanceType.JOINED)\npublic class Unit {\n}\n\n@Entity\n@DiscriminatorValue("S")\nclass Scrap extends Unit {}`),
    'sa.Table': sqlalchemy('scrap = sa.Table("scrap", Base.metadata, sa.Column("plant_id", sa.Integer))'),
    'typed name': sqlalchemy('class S(Base):\n    __tablename__: str = "scrap"'),
    'a class without create_all': { 'app/models.py': 'class Log(Base):\n    __tablename__ = "machine_log"\n    plant_id: Mapped[int]\n' },
    'sa.Table without create_all': { 'app/t.py': 'import sqlalchemy as sa\nlog = sa.Table("machine_log", metadata, sa.Column("plant_id", sa.Integer))\n' },
    'SQLModel makes the name': { 'app/m.py': 'class MachineLog(SQLModel, table=True):\n    plant_id: int\n' },
    'Flask-SQLAlchemy makes the name of the first class': { 'app/m.py': 'class MachineLog(db.Model):\n    plant_id = db.Column(db.Integer)\n\nclass Unit(db.Model):\n    __tablename__ = "serialized_units"\n' },
    'SQLite only as a default': { 'app/db.py': 'engine = create_engine(os.getenv("DATABASE_URL", "sqlite:///dev.db"))\nBase.metadata.create_all(engine)\n' },
    'a word about SQLite, address from the settings': { 'app/db.py': 'args = {"check_same_thread": False} if settings.database_url.startswith("sqlite") else {}\nBase.metadata.create_all(engine)\n' },
    Sequelize: { 'src/m.js': 'await sequelize.sync();\n' },
    Peewee: { 'app/m.py': 'db.create_tables([Scrap])\n' },
  })) assert.equal(add(files).verdict, 'incomplete', label);
});
