'use strict';

// Local integration lab only. psql receives the statement on stdin and no
// credentials or payload on argv. The plant is fixed for the entire adapter.
const { execFile } = require('node:child_process');
const path = require('node:path');
const { check, ProfileError } = require('./profile.cjs');
const { compile } = require('./query.cjs');
const { parseJSON } = require('./input.cjs');

function parseDatabase(value) {
  const m = typeof value === 'string' &&
    /^postgres(?:ql)?:\/\/([a-zA-Z_][a-zA-Z_0-9-]{0,62})@(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/([a-zA-Z_][a-zA-Z_0-9-]{0,62})$/.exec(value);
  check(m && Number(m[3]) < 65536, 'db', 'use postgresql://user@127.0.0.1:port/database without credentials or parameters');
  return { user: m[1], host: m[2] === '[::1]' ? '::1' : m[2], port: m[3], db: m[4] };
}

function jsonValue(value) {
  // The only characters derived from the payload are the base64 alphabet.
  return "convert_from(decode('" + Buffer.from(JSON.stringify(value)).toString('base64') + "','base64'),'UTF8')::jsonb";
}

function database({ db, plant, pgBin, password = process.env.PGPASSWORD }) {
  const conn = parseDatabase(db);
  const plantID = Number(plant);
  check(/^[1-9]\d{0,4}$/.test(String(plant)) && plantID <= 32767, 'plant', 'expected a positive smallint');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|COMSPEC|WINDIR|PATHEXT|SYSTEMDRIVE|TEMP|TMP|LANG)$/i.test(key)));
  Object.assign(env, { PGCLIENTENCODING: 'UTF8', PGCONNECT_TIMEOUT: '5', PGPASSFILE: process.platform === 'win32' ? 'NUL' : '/dev/null' });
  if (password) env.PGPASSWORD = password;
  const psql = process.platform === 'win32' ? 'psql.exe' : 'psql';
  const exe = pgBin ? path.resolve(pgBin, psql) : psql;
  const args = ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=sqlstate',
    '-h', conn.host, '-p', conn.port, '-U', conn.user, '-d', conn.db];

  function execute(sql, write = false) {
    check(!write || conn.user !== 'qa_recall_ro', 'db', 'qa_recall_ro supports query and trace only');
    // Always leave the login role before reading plant data. Prefer the stock
    // query role when the session has SET permission, even for NOINHERIT logins.
    // Both role names are fixed here. A client cannot supply a SQL identifier.
    const role = write ? 'SET LOCAL ROLE mes_app_rw;\n' :
      "SELECT CASE WHEN pg_catalog.pg_has_role(SESSION_USER, 'qa_recall_ro', 'SET') " +
      "THEN 'qa_recall_ro' ELSE 'mes_app_rw' END AS query_role \\gset\n" +
      'SET LOCAL ROLE :"query_role";\n';
    const script = 'BEGIN' + (write ? '' : ' READ ONLY') + ';\n' +
      'SET LOCAL search_path = pg_catalog, pg_temp;\n' + role +
      "SET LOCAL statement_timeout = '10s';\nSET LOCAL lock_timeout = '3s';\n" +
      "SET LOCAL app.plant_id = '" + plantID + "';\n" + sql + ';\nCOMMIT;\n';
    return new Promise((resolve, reject) => {
      const child = execFile(exe, args, { env, shell: false, windowsHide: true, encoding: 'utf8', timeout: 18000,
        maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const state = /\b(22[A-Z0-9]{3}|23503|23505|42501|54000)\b/.exec(stderr)?.[1];
          const code = state === '23505' ? 'Conflict' : state === '54000' ? 'TooLarge' :
            !state || state === '42501' ? 'Unavailable' : 'InvalidInput';
          reject(new ProfileError('postgres', state ? 'statement rejected (' + state + ')' :
            'database unavailable or result too large', code));
          return;
        }
        try { resolve(parseJSON(Buffer.from(stdout), 16 * 1024 * 1024)); }
        catch { reject(new ProfileError('postgres', 'unexpected database response', 'Unavailable')); }
      });
      child.stdin.on('error', () => {}); // execFile reports the process error without leaking the statement.
      child.stdin.end(script);
    });
  }

  return {
    async ready({ write = false } = {}) {
      const ok = await execute("SELECT (current_setting('server_version_num')::int / 10000 = 17 AND " +
        "to_regprocedure('trace.capture_epcis(integer,jsonb,text)') IS NOT NULL AND " +
        "to_regprocedure('trace.query_epcis(integer,jsonb,boolean)') IS NOT NULL AND " +
        "EXISTS (SELECT FROM master.plants WHERE plant_id=" + plantID + "))::text", write);
      check(ok === true, 'db', 'expected the Full v0.3 schema and a visible plant on PostgreSQL 17');
    },
    async capture(doc, policy = 'rollback') {
      check(['rollback', 'proceed'].includes(policy), 'policy', 'expected rollback or proceed');
      return execute("SELECT row_to_json(r) FROM trace.capture_epcis(" + plantID + ',' + jsonValue(doc) + ",'" + policy + "') r", true);
    },
    async query(filter, effective = false) {
      const select = compile(filter);
      // Let PostgreSQL narrow large histories first. Remaining predicates
      // and ordering use the same implementation as local file queries.
      const core = Object.fromEntries(Object.entries(filter).filter(([k]) =>
        !/^(order|eventCountLimit|maxEventCount|EQ_persistentDisposition_|EQ_(bizTransaction|source|destination)_|(GE|LT)_errorDeclaration_Time)/.test(k)));
      const doc = await execute('SELECT trace.query_epcis(' + plantID + ',' + jsonValue(core) + ',' + (effective ? 'true' : 'false') + ')');
      const body = doc.epcisBody.queryResults.resultsBody;
      body.eventList = select(body.eventList);
      return doc;
    },
  };
}

module.exports = { database, parseDatabase };
