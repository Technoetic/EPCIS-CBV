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
      'if password: name = user or "guest"', 'cwd = os.environ.get("PWD", "/srv")', 'password = f"{os.environ[\'PW\']}"',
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
