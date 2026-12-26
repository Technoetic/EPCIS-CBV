'use strict';

// The controls that are judged from SQL files. Every rule asks the Schema for
// the final state (lib/schema.cjs) or looks at one statement at a time, never at
// the text of a whole project. A rule that meets something it cannot follow
// says so with note.unsure(); it does not stay silent and it does not guess.

const { NAME, PART, closing, parts, readSql } = require('./sql.cjs');
const { BLANK, bare, mayBeBack, schemaOf, wayBack } = require('./schema.cjs');
const { isTestPath, lineOf, stripHashComments } = require('./config.cjs');

const FULL_TABLES = ['mes.serialized_units', 'trace.operation_executions', 'trace.unit_genealogy', 'audit.trace_events'];
const LITE_TABLES = ['trace.trace_object', 'trace.trace_event', 'trace.genealogy_edge'];
const LEDGER = 'audit.trace_events';
const HEADS = 'audit.chain_heads';

// Gone in PostgreSQL 17 or earlier / added after 17. A server refuses to start on them.
const REMOVED = new Set(['vacuum_defer_cleanup_age', 'old_snapshot_threshold', 'promote_trigger_file', 'db_user_namespace',
  'trace_recovery_messages', 'force_parallel_mode', 'stats_temp_directory', 'operator_precedence_warning',
  'vacuum_cleanup_index_scale_factor', 'wal_keep_segments', 'default_with_oids']);
const NEWER = new Set(['io_method', 'io_workers', 'io_max_concurrency', 'io_max_combine_limit', 'md5_password_warnings',
  'autovacuum_worker_slots', 'autovacuum_vacuum_max_threshold', 'vacuum_max_eager_freeze_failure_rate', 'track_cost_delay_timing',
  'log_lock_failures', 'idle_replication_slot_timeout', 'max_active_replication_origins', 'oauth_validator_libraries',
  'ssl_groups', 'ssl_tls13_ciphers', 'extension_control_path', 'file_copy_method']);

// A column that says to which plant a row belongs, as plant_id, "plantId", PLANT_CD, site_code or 공장코드.
const TENANT = /^(?:plant|tenant|factory)(?:_?(?:id|idx|code|cd|no|num|key|seq|uid|uuid|nm|name))?$|^site_?(?:id|idx|code|cd|no|num|key|seq|uid|uuid)$|^(?:공장|사업장)_?(?:id|idx|code|cd|no|key|nm|name|코드|번호|명|이름|구분)?$/;
// These describe a customer, a supplier or an address as often as the owner of the
// row. They count where a policy of the project keeps rows apart by them.
const ORG = /^(?:company|org|organization|workspace)_?(?:id|idx|code|cd|no|num|key|seq|uid|uuid)$|^site(?:_?(?:nm|name))?$|^법인_?(?:id|idx|code|cd|no|key|nm|name|코드|번호|명|이름|구분)?$/;
const ALIKE = /(?:^|_)(?:plant|tenant|factory|facility|werks)(?:_|$|id|cd|code|no)|(?:^|_)site_?(?:id|cd|code|no)$|공장|사업장/;
const NOT_ALIKE = /(?:^|_)(?:url|uri|count|cnt|qty|date|dt|time|at|type|desc|description|address|addr|status|memo|note|remark|on|off)(?:_|$)|^facility_?(?:nm|name)$|주소|전화|연락처|팩스|우편|일자|날짜|비고|상태|유형/;
// The plant of somebody else.
const OTHERS = /(?:^|_)(?:customer|cust|client|buyer|supplier|vendor|maker|manufacturer|partner|carrier)_|(?:^|_)(?:delivery|ship_?to)_?site|고객|거래처|협력|납품|공급/;
// A policy by one of these keeps users or single rows apart, not plants.
const PERSONAL = /^(?:id|uuid|uid|key|code|name|no|status|type|role)$|user|owner|login|creat|author|worker|operator|employee|member|email|작업자|사용자|사번|사원/;
// A part of a company, by which users are often kept apart through a list of rights.
const UNIT = /(?:^|_)(?:branch|store|warehouse|region|division|department|dept|subsidiary)(?:_?(?:id|idx|code|cd|no|num|key|nm|name))?$|^(?:지점|지사|지역|창고|부서|사업부)_?(?:id|코드|번호|명|이름|구분)?$/;
// The user as a person: the login, or a setting that carries it.
const PERSON = /\b(?:current_user|session_user|current_role)\b|\bauth\.uid \( \)|\bcurrent_setting \( '[^']*(?:user|login|emp|actor|role|member|person)[^']*'[^()]*\)/gi;
const snake = (c) => c.replace(/"/g, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase();
const isTenant = (c) => TENANT.test(snake(c));
const isOrg = (c) => ORG.test(snake(c));
const looksTenant = (c, type = '') => ALIKE.test(snake(c)) && !NOT_ALIKE.test(snake(c)) && !OTHERS.test(snake(c)) && !/^(?:bool|date|time|numeric|double|real|json|bytea)/.test(type);

const at = (o) => [o.file, o.line];
const short = (list, n = 5) => list.slice(0, n).join(', ') + (list.length > n ? ` and ${list.length - n} more` : '');

// --- SQL inside program code and shell files -----------------------------------
const HOLE = '\ue000'; // stands for a value that the program puts in
const ROW_LEVEL = `(?:enable|disable|no\\s+force|force)\\s+row\\s+level\\s+security`;
const SWITCH = `(?:enable|disable)\\s+(?:(?:replica|always)\\s+)?trigger\\s+[^\\s;"'\`]+`;
const COMMANDS = [
  `\\balter\\s+table\\s(?:(?!\\balter\\s+table\\b)[^;]){1,300}?\\b(?:${ROW_LEVEL}|${SWITCH})(?:\\s*,\\s*(?:${ROW_LEVEL}|${SWITCH}))*`,
  `\\b${ROW_LEVEL}`,
  // The verb is a value of the program.
  `\\balter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?[^\\s;"'\`]+\\s+${HOLE}+\\s+(?:row\\s+level\\s+security|(?:(?:replica|always)\\s+)?trigger\\s+[^\\s;"'\`]+)`,
  `(?<=["'\`]\\s*)${HOLE}+\\s+row\\s+level\\s+security(?=\\s*[;,"'\`])`,
  '\\b(?:create|alter|drop)\\s+policy\\s+(?:if\\s+exists\\s+)?[^\\s;]+\\s+on\\s+[^\\s;]+',
  '\\bdrop\\s+trigger\\s+(?:if\\s+exists\\s+)?[^\\s;]+\\s+on\\s+[^\\s;]+',
  '\\bcreate\\s+(?:or\\s+replace\\s+)?(?:constraint\\s+)?trigger\\s[^;]{1,300}?\\son\\s+[^\\s;]+',
  '\\b(?:grant|revoke)\\s[^;"\'`]{1,120}?\\son\\s[^;]{1,300}?\\s(?:to|from)\\s+(?:[^;"\'`]*,\\s*)?public\\b',
  '\\b(?:create|alter)\\s+(?:role|user)\\s+[^\\s;]+\\s[^;"\'`]{0,200}?\\b(?:bypassrls|superuser)\\b',
  '\\balter\\s+(?:function|procedure|routine)\\s[^;]{1,300}?\\b(?:reset\\s+(?:search_path|all)|set\\s+search_path\\s+(?:=|to)\\s+[^\\s;"\'`]+|security\\s+definer)\\b',
].map((source) => new RegExp(source, 'gi'));

// ALTER TABLE x ... ROW LEVEL SECURITY with an expression of the language for the verb.
const PUT_IN = /\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?([^\s;"'`+()]+)([^;]{1,160}?)\b(row\s+level\s+security|trigger\s+[^\s;"'`)]+)/gi;
const COPY = /\b(?:create\s+(?:unlogged\s+)?table\s[^;"'`]{1,200}?\bas\s*\(?\s*(?:select|table|with)\b|create\s+materialized\s+view\b)[^;"'`]*/gi;

// The end of a string that starts at `i`. A lone quote ends with its line.
function stringEnd(text, i) {
  const mark = text.startsWith(text[i].repeat(3), i) ? text[i].repeat(3) : text[i];
  let deep = 0;
  for (let j = i + mark.length; j < text.length; j++) {
    if (text[j] === '\\') j++;
    else if (mark === '`' && text.startsWith('${', j)) deep++;
    else if (deep) deep -= text[j] === '}' ? 1 : 0;
    else if (text.startsWith(mark, j)) return j + mark.length;
    else if (mark.length === 1 && mark !== '`' && text[j] === '\n') return i + 1;
  }
  return i + 1;
}

// The way back of a migration is not run on the way forward: downgrade() of
// Alembic, reverse_sql of Django, exports.down, down() of a class, Down() of C#,
// the field down of an entry in a list. It ends where its own entry ends.
function withoutDown(text, kind) {
  const blank = (x) => x.replace(/[^\n]/g, ' ');
  let out = text;
  if (kind === 'python') out = text.replace(/\breverse_sql\s*=\s*[([]?\s*(?:[rbuf]{0,2}(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')\s*,?\s*)+/gi, blank).replace(/^([ \t]*)(?:async[ \t]+)?def[ \t]+(?:downgrade\w*|down|backwards?|reverse\w*)\b[^\n]*(?:\n(?:\1[ \t]+[^\n]*|[ \t\r]*))*/gm, blank);
  else if (kind !== 'js_ts' && kind !== 'other_code') return text;
  else out = text.replace(/^([ \t]*)def[ \t]+(?:self\.)?down\b[\s\S]*?^\1end\b/gm, blank);
  if (!/\bdown/i.test(out)) return out;
  const field = /[ \t]*(?:=>|:=|:(?!:)|=(?!=))/y;
  const word = /down(?:_?\d\w*)?(?![\w$])/iy;
  const at = (regex, i) => {
    regex.lastIndex = i;
    return regex.exec(out)?.[0];
  };
  // From `i` to the end of a value: the comma, semicolon or bracket that does not
  // belong to it, or the line behind which another statement of the same depth starts.
  const valueEnd = (i, margin) => {
    let depth = 0;
    let last = '';
    for (; i < out.length; i++) {
      const x = out[i];
      if ('"\'`'.includes(x)) {
        i = stringEnd(out, i) - 1;
        last = x;
      } else if ('([{'.includes(x)) depth++;
      else if (')]}'.includes(x)) {
        if (!depth--) return i;
        last = x;
      } else if (!depth && (x === ',' || x === ';')) return i;
      else if (!depth && x === '\n' && last && !/[=>+(,:?&|]/.test(last)) {
        const next = /^\s*?\n?([ \t]*)(\S)/.exec(out.slice(i + 1, i + 400));
        if (!next || (next[1].length <= margin && !/[.+?:&|{)\]]/.test(next[2]))) return i;
      }
      if (/\S/.test(x)) last = x;
    }
    return i;
  };
  const bracket = (i) => {
    let depth = 0;
    for (; i < out.length; i++) {
      if ('"\'`'.includes(out[i])) i = stringEnd(out, i) - 1;
      else if ('([{'.includes(out[i])) depth++;
      else if (')]}'.includes(out[i]) && !--depth) return i + 1;
    }
    return i;
  };
  for (let i = 0; i < out.length; i++) {
    let start = -1;
    let end = i;
    if ('"\'`'.includes(out[i])) {
      end = stringEnd(out, i);
      if (end > i + 1 && /^down(?:_?\d\w*)?$/i.test(out.slice(i + 1, end - 1)) && at(field, end)) start = end;
    } else if (kind !== 'python' && /d/i.test(out[i]) && !/[\w$]/.test(out[i - 1] || '') && at(word, i)) {
      end = i + at(word, i).length;
      const assigned = at(field, end);
      // up, down := "...", "..." of Go: the values stand in another order.
      if (assigned && !(/:?=$/.test(assigned) && /^\s*(?:(?:var|let|const)\s+)?(?:\w+\s*,\s*)+$/.test(out.slice(out.lastIndexOf('\n', i) + 1, i)))) start = end;
      else if (/^[ \t]*(?:<\w+>)?\(/.test(out.slice(end, end + 40))) {
        const close = bracket(out.indexOf('(', end));
        const body = /^\s*(?::\s*[\w.<>[\]| ]+|->[^{;]{1,120}|throws\s+[\w., ]+|(?:const|noexcept|error|\([^()]*\))\s*)?\s*(\{|=>|=(?!=))/.exec(out.slice(close, close + 200));
        const stop = !body ? close : body[1] === '{' ? bracket(close + body[0].length - 1) : valueEnd(close + body[0].length, out.slice(out.lastIndexOf('\n', i) + 1, i).search(/\S|$/));
        out = out.slice(0, i) + blank(out.slice(i, stop)) + out.slice(stop);
        i = stop - 1;
        continue;
      }
    }
    if (start === -1) {
      i = Math.max(i, end - 1);
      continue;
    }
    const margin = /^[ \t]*/.exec(out.slice(out.lastIndexOf('\n', i) + 1))[0].length;
    const stop = valueEnd(start + at(field, start).length, margin);
    out = out.slice(0, i) + blank(out.slice(i, stop)) + out.slice(stop);
    i = stop - 1;
  }
  return out;
}

// One text without the seams of the language: "a " + "b", {name}, $NAME. Same length.
function flat(text) {
  const same = (c) => (x) => x.replace(c === ' ' ? /[^\n]/g : /[\s\S]/g, c);
  return text.replace(/^[ \t]*--[^\n]*/gm, same(' '))
    // "audit"."trace_events" is one name, append("a").append(b) one text.
    .replace(/\\?"([\w$]+)\\?"\.\\?"([\w$]+)\\?"/g, (x, a, b) => `${a}.${b}`.padEnd(x.length))
    .replace(/\.append\(([^()"?]*\?\s*"\s*\w+(?: force)?\s*"\s*:\s*"\s*\w+(?: force)?\s*")\s*\)/gi, (x) => `.append(v${x.slice(9, -1).replace(/[^\n]/g, ' ')})`)
    .replace(/\)\s*\.append\(/gi, (x) => `+${same(' ')(x.slice(1))}`)
    .replace(/\\(["'`])/g, ' $1').replace(/\\[nrt]/g, '  ')
    .replace(/(["'`])[ \t]*(?:[+.&\\]|\|\|)?[ \t]*\r?\n?[ \t]*(?:(?:[+.&]|\|\|)[ \t]*)?[rbuf$@]{0,2}\1/gi, same(' '))
    .replace(/["'`]\s*(?:[+.&]|\|\|)\s*[\w.()[\]$]+(?:\s*(?:[+.&]|\|\|)\s*[rbuf$@]{0,2}["'`])?/gi, same(HOLE))
    // { up: 'ALTER ...' } and a body on one line are no placeholders.
    .replace(/[$#]?\{[^{}\n]{0,80}\}/g, (x) => (/\b(?:alter|create|drop|grant|revoke|set|enable|disable|force)\s+\w|\btable_?name\s*:|session_replication_role/i.test(x) ? x : same(HOLE)(x)))
    .replace(/\$\([^()\n]{0,80}\)|%\(\w+\)s|%(?:\d+\$)?[sdvq]|%[~*\d]+(?=[\s"])|%\w+%|\$\w+/g, same(HOLE));
}

// Which statement stands in program code can be read, when it runs cannot: what
// it changes is marked, so that neither a pass nor a finding rests on it.
function programs({ files, code, schema }) {
  const shell = files.filter((f) => ['shell', 'docker', 'yaml'].includes(f.kind) && !isTestPath(f.path)).map((f) => {
    const text = stripHashComments(f.text).replace(/(^|\s)--\s[^\n]*/g, '$1');
    return { path: f.path, kind: f.kind, code: text, lineOf: (index) => lineOf(text, index) };
  });
  const all = new Set([...code, ...shell].map((f) => f.path));
  schema.programs = [...code, ...shell].filter((f) => !wayBack(f.path, all));
  schema.ledgerDoubts = [];
  for (const f of schema.programs) {
    if (!/row\s|policy|trigger|public|bypassrls|superuser|search_path|definer|drop|replace\s+(?:function|procedure)|session_replication_role|\bas\s*\(?\s*(?:select|table|with)\b/i.test(f.code)) continue;
    // for verb in ('ENABLE', 'FORCE'): the program puts in nothing but these two.
    const ahead = withoutDown(f.code, f.kind);
    const on = /(["'])enable\1\s*,\s*(["'])force\2|(["'])force\3\s*,\s*(["'])enable\4/i.test(ahead) && !/\bdisable\b|\bno\s+force\b/i.test(ahead);
    const verb = on ? 'ENABLE' : 'DISABLE';
    let text = flat(ahead);
    f.forward = text;
    ledgerCommands(f, text, schema);
    for (const m of text.matchAll(COPY)) {
      const st = readSql(m[0].replace(new RegExp(`${HOLE}+`, 'g'), BLANK), f.path, f.lineOf(m.index) - 1).statements[0];
      const as = st?.tokens.findIndex((t) => t.type === 'word' && t.value === 'as');
      if (as > 0) schema.leaveCopy(st.tokens.slice(as + 1), st, 'program code');
    }
    for (const regex of COMMANDS) {
      text = text.replace(regex, (found, index) => {
        const words = found.replace(new RegExp(`${HOLE}+`, 'g'), BLANK).replace(/["'`)\],]+$/, '');
        const sql = (/^(?:enable|disable|no|force|unknown_name)\b/i.test(words) ? `ALTER TABLE ${BLANK} ${words}` : words)
          .replace(new RegExp(`\\b${BLANK}(?=\\s+(?:row\\s+level|(?:(?:replica|always)\\s+)?trigger)\\b)`, 'i'), (x, k, whole) => (/\btable\s+(?:if\s+exists\s+)?(?:only\s+)?$/i.test(whole.slice(0, k)) ? `${x} ${verb}` : verb));
        for (const st of readSql(sql, f.path, f.lineOf(index) - 1).statements.slice(0, 1)) schema.possible(st, 'program code');
        return found.replace(/[^\n]/g, ' ');
      });
    }
    for (const m of text.matchAll(PUT_IN)) {
      const [, table, gap, what] = m;
      if (!new RegExp(`["'\`+${HOLE}]`).test(gap) || /\b(?:add|alter|drop|column|set|owner|rename|validate|attach|detach|cluster|create|execute|query|raw|sql|log\w*|print\w*|raise|throw)\b|\)\s*\n/i.test(gap)) continue;
      for (const st of readSql(`ALTER TABLE ${table.replace(new RegExp(`${HOLE}+`, 'g'), BLANK)} ${verb} ${what.replace(new RegExp(`${HOLE}+`, 'g'), BLANK)}`, f.path, f.lineOf(m.index) - 1).statements.slice(0, 1)) schema.possible(st, 'program code');
    }
  }
}

// What takes the protection of a ledger away without naming one of its triggers.
function ledgerCommands(f, text, schema) {
  const ledgers = ledgerTables(schema);
  if (!ledgers.length) return;
  const where = (index) => ({ file: f.path, line: f.lineOf(index) });
  const read = (name) => name.replace(new RegExp(`${HOLE}+`, 'g'), BLANK).replace(/["\\`]/g, '').toLowerCase();
  // Can this name, which may hold a blank, be the name of that object?
  const fits = (name, real) => {
    const [x, y] = [name, real].map((n) => [schemaOf(n), bare(n)]);
    const same = (p, q) => new RegExp(`^${p.split(BLANK).map((z) => z.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(q);
    return (!x[0] || !y[0] || same(x[0], y[0])) && same(x[1], y[1]);
  };
  const guards = (name, st, what) => {
    for (const t of ledgers) for (const g of t.triggers.values()) if (name === null || fits(name, g.fn)) schema.mark(`trigger:${t.name}.${g.name}`, { ...st, what });
  };
  const gone = (name, index, what) => {
    // A script that sets a database back to nothing drops the ledger with the rest.
    const t = !mayBeBack(f.path) && ledgers.find((x) => fits(name, x.name));
    if (t) schema.ledgerDoubts.push({ ...where(index), reason: `program code ${what} ${t.name}; whether the ledger stays cannot be read` });
  };
  for (const m of text.matchAll(/\bdrop\s+(?:function|procedure|routine)\s+(?:if\s+exists\s+)?([^;]{1,300})/gi)) {
    const list = m[1].split(/["'`]\s*[,)]/)[0];
    for (const x of list.replace(/\([^()]*\)/g, '').split(',')) {
      const name = read(/^\s*([^\s;()]+)/.exec(x)?.[1] || '');
      // Without CASCADE PostgreSQL does not drop a function that a trigger uses.
      if (name && (bare(name) !== BLANK || /\bcascade\b/i.test(list))) guards(name, where(m.index), 'drops its function');
    }
  }
  for (const m of text.matchAll(/\bcreate\s+or\s+replace\s+(?:function|procedure)\s+([^\s;(]+)/gi)) guards(read(m[1]), where(m.index), 'replaces its function');
  for (const m of text.matchAll(/\bset\s+(?:local\s+|session\s+)?session_replication_role\s*(?:=|to)\s*["'\\]*([^\s"'\\;]+)|\bset_config\s*\(\s*["'\\]*session_replication_role["'\\]*\s*,\s*["'\\]*([^\s"'\\,;]+)|(?:-c\s*|--)session_replication_role=([^\s"'\\,;]+)/gi)) {
    if (!/^(?:origin|local|default)$/i.test(m[1] || m[2] || m[3])) guards(null, where(m.index), 'sets session_replication_role, which stops ordinary triggers,');
  }
  for (const m of text.matchAll(/\bdrop\s+table\s+(?:if\s+exists\s+)?([^;"'`)]{1,300})/gi)) {
    for (const x of m[1].split(',')) {
      const name = read(/^\s*(\S+)/.exec(x)?.[1] || '');
      if (name && bare(name) !== BLANK || schemaOf(name) && schemaOf(name) !== BLANK) gone(name, m.index, 'drops');
    }
  }
  for (const m of text.matchAll(/\bdrop_?table(?:_?if_?exists)?\s*\(?\s*\{?\s*(?:(?:table_?)?name\s*[:=]\s*)?[:"'`]([\w.]+)["'`]?([^);]{0,120})/gi)) gone(read(`${/\bschema\s*[=:]\s*["'](\w+)/.exec(m[2])?.[1] || ''}.${m[1]}`.replace(/^\./, '')), m.index, 'drops');
  for (const m of text.matchAll(/\bdrop\s+schema\s+(?:if\s+exists\s+)?([^;"'`)]{1,200})/gi)) {
    for (const x of m[1].split(',')) gone(`${read(/^\s*(\S+)/.exec(x)?.[1] || '')}.${BLANK}`, m.index, 'drops the schema of');
  }
}

const DOES = {
  rls: ['switches row level security off', 'switches row level security on'], force: ['takes FORCE ROW LEVEL SECURITY away', 'sets FORCE ROW LEVEL SECURITY'],
  policy: ['drops a policy'], policies: ['creates or changes a policy'], trigger: ['removes or disables a trigger', 'creates a trigger'],
  public: ['grants rights to PUBLIC', 'revokes rights from PUBLIC'], tables: ['grants a table to PUBLIC'], path: ['resets a search_path', 'sets a search_path'],
  definer: ['makes a SECURITY DEFINER function'], role: ['gives a role BYPASSRLS or SUPERUSER'], index: ['drops an index or a constraint'],
  partition: ['', 'creates partitions'], any: ['runs a command whose text cannot be read'],
};
const told = (u) => `${u.how} ${DOES[u.kind][u.adds ? 1 : 0]}${u.names ? ` (${short(u.names)})` : ''}, which this check cannot follow`;

// T19 is not a blocking control. That something about the ledger could not be
// followed must reach the verdict all the same.
function blind(schema, note, id, reason, where) {
  note.unsure(id, reason, ...at(where));
  if (id === 'T19' && !schema.order.problems.some((p) => p.file === where.file && p.line === where.line)) schema.order.problems.push({ file: where.file, line: where.line, message: reason });
}

function parameterProblem(name) {
  if (REMOVED.has(name)) return `Removed PG 16/17 parameter will abort startup: ${name}`;
  if (NEWER.has(name)) return `PostgreSQL 18-only parameter incompatible with PG 17: ${name}`;
  return null;
}

// --- T01 ---------------------------------------------------------------------
function compatibility({ schema, sql, note }) {
  if (!sql.length) return;
  note.pass('T01', `Read ${schema.statements.length} statement(s) in ${sql.length} SQL file(s) for PG 17 compatibility`);
  const own = [...schema.functions.keys()].filter((n) => bare(n) === 'uuidv7').map(schemaOf);
  const paths = schema.statements.filter((s) => /\bsearch_path (?:=|to) /.test(s.code) && !/^create /.test(s.code)).map((s) => s.text).join('\n');
  const reachable = own.some((s) => s === 'public' || new RegExp(`\\b${s}\\b`).test(paths));
  for (const st of schema.statements) {
    const { code } = st;
    const add = (index, message) => note.finding('T01', st.file, st.lineAt(index), message);
    const once = (regex, message) => {
      const m = regex.exec(code);
      if (m) add(m.index, message);
    };
    once(/\bwithout overlaps\b/, 'WITHOUT OVERLAPS is PG 18+; use btree_gist EXCLUDE USING gist in PG 17');
    once(/\bforeign key \( (?:[^)]* )?period /, 'PERIOD FOREIGN KEY is PG 18+; use calibration BEFORE INSERT/UPDATE trigger in PG 17');
    once(/\breturning with \( (?:old|new) as\b/, 'RETURNING WITH (OLD AS ...) is PG 18+; use PG 17 CTE RETURNING');
    once(/\b(?:from|join) (?:pg_catalog\.)?pg_aios\b/, 'pg_aios view is PG 18+; not available in PG 17');
    once(/\) not enforced\b/, 'NOT ENFORCED constraints are PG 18+');
    if (/\bpg_stat_checkpointer\b/.test(code)) {
      for (const m of code.matchAll(/\b(?:num_done|slru_written)\b/g)) add(m.index, `pg_stat_checkpointer.${m[0]} was added in PG 18; omit on PG 17`);
    }
    for (const m of code.matchAll(/(?:^|[^.\w])uuidv7 \(/g)) {
      if (reachable || /\b(?:function|routine) $/.test(code.slice(0, m.index + 1))) continue;
      add(m.index, 'Unqualified uuidv7() is PG 18 built-in; use trace.uuidv7() in PG 17');
    }
    for (const m of code.matchAll(/\bgenerated always as \(/g)) {
      const end = closing(code, m.index + m[0].length - 1);
      if (end !== -1 && !/^\) stored\b/.test(code.slice(end))) add(m.index, 'A generated column without STORED is a VIRTUAL column (PG 18+); PG 17 requires STORED');
    }
    // RETURNING old.x: PG 18, unless OLD is a trigger record or somebody's alias.
    const back = / returning ((?:.*[ (,])?(?:old|new)\.)/.exec(code);
    const record = / returns trigger\b/.test(st.owner?.code || '');
    const alias = / (?:old|new) (?:set|on|where|using|as|,|\)|join|left|inner) |(?:from|join|update) (?:\S+ )?(?:as )?(?:old|new)(?: |$)/.test(code);
    if (back && !record && !alias) add(back.index, 'RETURNING old.x / new.x is PG 18+; use PG 17 CTE RETURNING');
    const set = new RegExp(`^(?:alter system |alter (?:role|user|database) .+? )?set (?:local |session )?(${PART}) (?:=|to) `).exec(code);
    const wrong = set && parameterProblem(set[1]);
    if (wrong) add(0, wrong);
  }
}

// --- T05, T06 ----------------------------------------------------------------
function partitions({ schema, note }) {
  const parents = [...schema.tables.values()].filter((t) => t.known && t.partitioned);
  const byProgram = schema.programs.find((f) => /\bpartition\s+of\b/i.test(f.code));
  for (const t of parents) {
    note.pass('T05', `${t.name}: partitioned by ${t.partitioned}, ${t.children.size} child(ren) found`);
    if (!t.children.size) {
      const undone = schema.unresolved.find((u) => u.kind === 'partition' || (u.kind === 'any' && !u.table));
      if (undone) note.unsure('T05', `a script creates partitions or runs SQL that cannot be read, but not visibly for ${t.name}`, ...at(undone));
      else if (byProgram) note.unsure('T05', `${byProgram.path} creates partitions; whether for ${t.name} cannot be read`, byProgram.path, 1);
      else note.finding('T05', ...at(t), `${t.name} is partitioned but no child partition is created (first INSERT will fail with SQLSTATE 23514)`);
    }
    for (const s of t.storage || []) {
      note.finding('T05', ...at(s), `PostgreSQL rejects storage parameters on the partitioned parent ${t.name}; iterate pg_partition_tree() leaf partitions`);
    }
  }
  if (!parents.length) note.absent('T05', 'no partitioned table in the SQL files');

  const partman = schema.statements.filter((s) => /\b(?:create_parent|create_sub_parent|show_partitions|part_config\w*|run_maintenance\w*|partition_data_\w+) ?(?:\(|$| )/.test(s.code) && /partman|create_parent|show_partitions|part_config/.test(s.code));
  const partial = [...schema.indexes.values()].filter((i) => i.only);
  if (partman.length || partial.length) note.pass('T06', `Read ${partman.length} pg_partman statement(s) and ${partial.length} ON ONLY index(es)`);
  else note.absent('T06', 'no pg_partman call and no ON ONLY index');
  for (const st of partman) {
    if (/\bcreate_(?:sub_)?parent \(/.test(st.code)) {
      const values = st.strings();
      if (values.some((v) => /^(?:native|partman)$/i.test(v))) note.finding('T06', ...at(st), "pg_partman 5.x removed p_type 'native'/'partman'; use p_type => 'range'");
      const word = values.find((v) => /^(?:yearly|quarterly|monthly|weekly|daily|hourly|half-hour|quarter-hour)$/i.test(v));
      if (word) note.finding('T06', ...at(st), `pg_partman 5.x removed the interval '${word}'; use an interval such as p_interval => '1 month'`);
    }
    if (/\bchild_(?:tablename|schemaname)\b/.test(st.code)) note.finding('T06', ...at(st), 'partman.show_partitions() returns partition_schemaname, partition_tablename (not child_tablename)');
  }
  if (partman.some((s) => s.code.includes('create_parent'))) {
    for (const st of schema.statements) {
      const m = /\w+_p\d{4}_\d{2}(?!\d)/.exec(st.text);
      if (m) note.finding('T06', st.file, st.lineAt(m.index), `pg_partman 5.x monthly suffix is _pYYYYMMDD (not _pYYYY_MM): ${m[0]}`);
    }
  }
  for (const i of partial) {
    const t = schema.tables.get(i.table);
    const known = t ? [...t.children].filter((c) => !c.startsWith('(')) : [];
    const scripted = schema.statements.some((s) => s.strings().some((v) => /attach\s+partition/i.test(v) && v.includes(bare(i.name))) &&
      (s.strings().some((v) => v === i.table || v === bare(i.table)) || !/pg_partition_tree/.test(s.code)));
    if (scripted) continue;
    const missing = known.filter((c) => !i.attached.has(c));
    const blind = [...i.attached].filter((a) => a.startsWith('?')).length;
    if (!i.attached.size) note.finding('T06', ...at(i), `ON ONLY index ${i.name}: no leaf index is attached, so it never becomes valid (attach ALL leaf partitions)`);
    else if (missing.length > blind) note.finding('T06', ...at(i), `ON ONLY index ${i.name}: not attached for ${short(missing)}`);
    else if (t && known.length !== t.children.size) note.unsure('T06', `partitions of ${i.table} are created by a script; whether every one has an attached index cannot be read`, ...at(i));
  }
}

// --- T07 ---------------------------------------------------------------------
const RANGE = /^(?:tstzrange|tsrange|daterange|int4range|int8range|numrange)\b/;

function calibrationAndMounting({ schema, profile, sql, note }) {
  if (profile === 'lite') return note.absent('T07', 'the Lite profile has no calibration or mounting table');
  // Outside the kit a missing constraint may be somebody's decision.
  const wrong = profile === 'unknown' ? (...a) => note.unsure('T07', a[2], a[0], a[1]) : (...a) => note.finding('T07', ...a);
  let seen = 0;
  for (const t of schema.tables.values()) {
    if (!t.known) continue;
    const cols = [...t.columns];
    if (/calib|교정/.test(bare(t.name))) {
      const ranges = cols.filter(([, type]) => RANGE.test(type)).map(([n]) => n);
      const edges = cols.filter(([n, type]) => /^(?:date|timestamp)/.test(type) && /valid|from|until|start|end|due|expire|유효|시작|종료|만료/.test(n));
      const gone = (t.removed || []).find((c) => c.kind === 'exclude');
      if (ranges.length || gone) {
        seen++;
        const guard = t.constraints.find((c) => c.kind === 'exclude' && c.columns.some((x) => / with =$/.test(x)) && c.columns.some((x) => ranges.some((r) => x === `${r} with &&`)));
        if (!guard) wrong(...at(gone?.by || t), `${t.name} ${gone ? 'loses its' : 'is missing a'} btree_gist EXCLUDE USING gist (equipment WITH =, period WITH &&)`);
        else {
          note.pass('T07', `${t.name}: overlapping periods are excluded`);
          const doubt = guard.name && schema.doubt(`constraint:${t.name}.${guard.name}`);
          if (doubt) note.unsure('T07', `another file drops constraint ${guard.name}, and the files do not say which runs last`, ...at(doubt));
        }
      } else if (edges.length > 1) {
        seen++;
        note.unsure('T07', `${t.name} keeps its period in ${edges.map(([n]) => n).join('/')}; only range columns with EXCLUDE are understood`, ...at(t));
      }
    }
    const child = cols.find(([n]) => /child\w*(?:unit|serial)|(?:unit|serial)\w*child|하위.*(?:시리얼|제품)/.test(n))?.[0];
    if (child && cols.some(([n]) => /parent|상위/.test(n)) && cols.some(([n]) => /status|state|unmount|removed|상태|탈거/.test(n))) {
      seen++;
      const unique = [...schema.indexes.values()].filter((i) => i.unique && i.table === t.name && i.columns.includes(child) && i.columns.every((c) => c === child || isTenant(c) || isOrg(c)));
      const gone = [...schema.history].find(([k, e]) => k.startsWith('index:') && !e.at(-1).on && e.length > 1 && schemaOf(k.slice(6)) === schemaOf(t.name) && /mount|child/.test(k));
      if (!unique.length) wrong(...at(gone?.[1].at(-1) || t), `${t.name} is missing a partial unique index on (${child}) for mounted links, so one part can be mounted twice`);
      else if (unique.every((i) => i.where && !/mounted|active|current|install|is null|장착|true/i.test(i.where))) note.unsure('T07', `the condition of ${unique[0].name} is not understood`, ...at(unique[0]));
      else {
        note.pass('T07', `${t.name}: ${unique[0].name} allows one mounted parent per part`);
        const doubt = schema.doubt(`index:${unique[0].name}`);
        if (doubt) note.unsure('T07', `another file drops index ${unique[0].name}, and the files do not say which runs last`, ...at(doubt));
      }
    }
  }
  for (const u of schema.unresolved) if (seen && u.kind === 'index' && u.name.includes(BLANK)) note.unsure('T07', told(u), ...at(u));
  const own = schema.statements.some((s) => s.code.includes('remove_columnstore_policy'));
  if (!own && schema.statements.some((s) => s.code.includes('tsdb.hypertable'))) {
    for (const st of schema.statements) {
      if (/\badd_compression_policy \(/.test(st.code)) note.finding('T07', ...at(st), 'TimescaleDB 2.23+ auto-creates columnstore policy on tsdb.hypertable; use remove_columnstore_policy + add_columnstore_policy');
    }
  }
  if (!seen && sql.length && profile !== 'unknown') note.unsure('T07', 'no calibration-period or part-mounting table was found in this Full project');
  else if (!seen) note.absent('T07', 'no calibration-period or part-mounting table was found');
}

// --- T08 ---------------------------------------------------------------------
function shipmentsAndCorrections({ schema, profile, sql, note }) {
  const known = (n) => schema.tables.get(n)?.known;
  const doubtful = (names) => names.map((n) => schema.doubt(`table:${n}`)).find(Boolean);
  if (!sql.length) {
    note.absent('T08', 'no SQL file was read');
    if (profile !== 'unknown') note.unsure('T08', `the ${profile} profile was asked for, but no SQL file was read`);
    return;
  }
  const first = sql[0].path;
  if (profile !== 'lite') {
    const tables = [...schema.tables.values()].filter((t) => t.known);
    const has = (t, re) => [...t.columns.keys()].some((c) => re.test(c));
    const head = known('mes.shipments') ? 'mes.shipments' : tables.find((t) => /ship|deliver|출하|납품/.test(bare(t.name)) && has(t, /customer|cust_|고객|거래처/))?.name;
    const units = known('mes.shipment_units') ? 'mes.shipment_units' : tables.find((t) => t.name !== head && has(t, /ship|deliver|출하|납품/) && has(t, /unit|serial|시리얼/) && /ship|deliver|출하|납품/.test(bare(t.name)))?.name;
    if (head && units) {
      note.pass('T08', `${head} and ${units} link shipped units to customers`);
      const d = doubtful([head, units]);
      if (d) note.unsure('T08', 'another file drops a shipment table, and the files do not say which runs last', ...at(d));
    } else if (profile === 'unknown') note.absent('T08', 'no pair of tables that links shipped units to customers was recognised');
    else {
      const gone = schema.undone('table:mes.shipments') || schema.undone('table:mes.shipment_units');
      note.finding('T08', ...(gone ? at(gone) : [first, 1]), `Full profile ${gone ? 'drops' : 'is missing'} mes.shipments / mes.shipment_units tables required for customer recall notification`);
    }
  }
  if (profile === 'lite' || profile === 'mixed') {
    const view = schema.views.get('trace.v_effective_event');
    if (known('trace.event_correction') && view?.code.includes('event_correction')) note.pass('T08', 'trace.event_correction and trace.v_effective_event found');
    else {
      const gone = schema.undone('table:trace.event_correction') || schema.undone('view:trace.v_effective_event');
      note.finding('T08', ...(gone ? at(gone) : [first, 1]), 'Lite profile missing append-only trace.event_correction table and trace.v_effective_event view');
    }
    if (schema.defaultPrivileges) note.pass('T08', 'ALTER DEFAULT PRIVILEGES found');
    else note.finding('T08', first, 1, 'Lite schema missing ALTER DEFAULT PRIVILEGES so future tables/views inherit trace_writer/trace_reader grants');
  }
}

// --- T09 ---------------------------------------------------------------------
const COUNTER = /^(?:depth|level|lvl|hop|hops|hop_count|depth_no|tree_level|단계|깊이)$/;

// The CTEs of one WITH RECURSIVE. null when the text does not follow the grammar.
function recursiveCtes(code, from) {
  const out = [];
  let i = from;
  for (;;) {
    const head = new RegExp(`^(${PART})(?: \\(([^()]*)\\))? as (?:not )?(?:materialized )?\\(`).exec(code.slice(i));
    if (!head) return null;
    const open = i + head[0].length - 1;
    const end = closing(code, open);
    if (end === -1) return null;
    const cte = { name: head[1], at: i, columns: head[2] ? head[2].split(',').map((c) => c.trim()) : [], from: open + 1, to: end, cycle: null, search: null };
    i = end + 1;
    const search = new RegExp(`^ search (breadth|depth) first by (?:${NAME}(?: , )?)+ set ${PART}`).exec(code.slice(i));
    if (search) {
      cte.search = search[1];
      i += search[0].length;
    }
    const cycle = new RegExp(`^ cycle ((?:${NAME}(?: , )?)+) set ${PART}(?: to \\S+(?: \\S+)? default \\S+)? using ${PART}`).exec(code.slice(i));
    if (cycle) {
      cte.cycle = cycle[1].split(' , ');
      i += cycle[0].length;
    }
    out.push(cte);
    if (!code.startsWith(' , ', i)) return out;
    i += 3;
  }
}

function judgeRecursion(st, cte) {
  const { code } = st;
  const problems = [];
  const self = `(?:${PART}\\.)?${cte.name.replace(/[$]/g, '\\$')}`;
  const terms = [];
  const kinds = [];
  let start = cte.from;
  let depth = 0;
  for (let i = cte.from; i < cte.to; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')') depth--;
    else if (!depth && code.startsWith(' union ', i)) {
      const all = code.startsWith(' union all ', i);
      terms.push([start, i]);
      kinds.push(all ? 'all' : 'distinct');
      start = i + (all ? 11 : code.startsWith(' union distinct ', i) ? 16 : 7);
      i = start - 1;
    }
  }
  terms.push([start, cte.to]);
  const uses = new RegExp(`(?:\\b(?:from|join) |, )(?:lateral |only )?${self}(?: (?:as )?(${PART}))?(?= |$)`);
  const texts = terms.map(([a, b]) => code.slice(a, b).trim());
  const index = texts.findIndex((t, i) => i > 0 && uses.test(t));
  if (index === -1) return { problems, recursive: false };
  const term = texts[index];
  const say = (message) => problems.push({ message, line: st.lineAt(cte.at) });
  if (cte.search === 'depth' && cte.cycle) say('Avoid combining SEARCH DEPTH FIRST with CYCLE (computes duplicate path arrays); ORDER BY cycle path instead');
  if (terms.length > 2 && (cte.cycle || cte.search)) say('Multi-anchor UNION ALL directly before CYCLE fails in PostgreSQL; wrap anchors in SELECT ... FROM (...) a');

  const select = /^\(? ?select (?:distinct )?/.exec(term);
  const fromAt = select ? (() => {
    let d = term.startsWith('(') ? -1 : 0;
    for (let i = 0; i < term.length; i++) {
      if (term[i] === '(') d++;
      else if (term[i] === ')') d--;
      else if (d === 0 && term.startsWith(' from ', i)) return i;
    }
    return -1;
  })() : -1;
  const fields = fromAt === -1 ? null : parts(term, select[0].length, fromAt).map(([a, b]) => term.slice(a, b).replace(/ as [^ ]+$/, ''));
  const rest = fromAt === -1 ? term : term.slice(fromAt);
  const alias = uses.exec(term)?.[1];
  const aliasName = alias && !/^(?:join|left|right|inner|cross|full|where|on|group|order|limit|natural)$/.test(alias) ? alias : cte.name;
  const others = (rest.match(/\b(?:from|join) /g) || []).length > 1 || /^ from [^()]*? , /.test(rest.split(/ where | on /)[0]);

  const counters = new Set(cte.columns.filter((c) => COUNTER.test(c)));
  fields?.forEach((f, i) => {
    const m = new RegExp(`^(?:${PART}\\.)?(${PART}) \\+ 1$`).exec(f);
    if (m) counters.add(m[1]).add(cte.columns[i] || m[1]);
  });
  for (const w of ['depth', 'level', 'lvl', 'hop_count']) counters.add(w);
  const names = [...counters].map((c) => c.replace(/[$"]/g, '\\$&')).join('|');
  const cut = new RegExp(`(?:^|[ (.])(?:${names}) (?:<|<=) (\\S+)|(?:^|[ (])(\\S+) (?:>|>=) (?:${PART}\\.)?(?:${names})(?: |$)`).exec(rest);
  const joined = others || cte.cycle;
  const limit = cut && (cut[1] || cut[2]);
  let capped = false;
  if (cut && joined) {
    if (/^\d+$/.test(limit)) {
      capped = true;
      say('Fixed recursive depth can silently truncate recall results. Use finite keys or CYCLE.');
    } else return { problems, recursive: true, unsure: `recursion stops at a depth given by ${limit}; whether that cuts off results cannot be read`, line: st.lineAt(cte.at) };
  }
  if (cte.cycle) {
    if (cte.cycle.every((c) => COUNTER.test(bare(c)))) say('CYCLE looks only at a counter that always changes, so it never finds a cycle');
    return { problems, recursive: true };
  }
  if (capped) return { problems, recursive: true };

  // A list of visited nodes that grows and is compared with the next node.
  const compares = /(?:<>|!=) all \(|\bnot (?:\( ?)?[^()]*(?:\([^()]*\) ?)?= any \(|\bnot (?:\( ?)?[\w.]+ (?:@>|&&|like) |\b(?:strpos|position) \(/.test(rest) || /\bnot in \( select unnest \(/.test(rest);
  const grows = /\|\||\barray_(?:append|prepend|cat) \(/.test(term.slice(0, fromAt === -1 ? undefined : fromAt));
  if (compares && grows) return { problems, recursive: true };
  if (!others) {
    // A series over itself: it ends if the step has a condition.
    if (/ where /.test(rest)) return { problems, recursive: true };
    say('Recursive query needs CYCLE or a recognized finite identity UNION: nothing ends this series');
    return { problems, recursive: true };
  }
  if (kinds[index - 1] === 'distinct') {
    const plain = new RegExp(`^\\(?(?: ?${NAME}(?:\\.\\*)?| ?-?\\d+(?:\\.\\d+)?| ?'[^']*')\\)?(?: :: [\\w. \\[\\]]+)?$`);
    const fresh = (f) => !f.startsWith(`${aliasName}.`) && !/^-?\d|^'/.test(f) && !cte.columns.includes(f);
    if (!fields) return { problems, recursive: true, unsure: 'the recursive step has a form this check does not follow', line: st.lineAt(cte.at) };
    const odd = fields.filter((f) => !plain.test(f));
    if (!odd.length) {
      if (fields.some(fresh)) return { problems, recursive: true };
      say('Recursive query needs CYCLE or a recognized finite identity UNION: the step returns the same row again');
      return { problems, recursive: true };
    }
    if (!odd.some((f) => / [+*-] |\|\||\b(?:nextval|random|gen_random_uuid|array_append|array_agg)\b/.test(f))) {
      return { problems, recursive: true, unsure: `UNION compares computed values (${short(odd, 2)}); whether they stay finite cannot be read`, line: st.lineAt(cte.at) };
    }
  }
  // JOIN t ON t.rn = w.rn + 1 walks along a number and ends by itself.
  if (new RegExp(`(?:${NAME}) = ${aliasName}\\.${PART} \\+ 1\\b|${aliasName}\\.${PART} \\+ 1 = ${NAME}`).test(rest)) {
    return { problems, recursive: true, unsure: 'the step follows a running number; whether that number is unique cannot be read', line: st.lineAt(cte.at) };
  }
  say('Recursive query needs CYCLE or a recognized finite identity UNION');
  return { problems, recursive: true };
}

function recursion({ schema, code, note }) {
  let count = 0;
  for (const st of schema.statements) {
    for (const m of st.code.matchAll(/\bwith recursive /g)) {
      const ctes = recursiveCtes(st.code, m.index + m[0].length);
      if (!ctes) {
        note.unsure('T09', 'a WITH RECURSIVE of this form cannot be followed', st.file, st.lineAt(m.index));
        continue;
      }
      for (const cte of ctes) {
        const r = judgeRecursion(st, cte);
        if (!r.recursive) continue;
        count++;
        for (const p of r.problems) note.finding('T09', st.file, p.line, p.message);
        if (r.unsure) note.unsure('T09', r.unsure, st.file, r.line);
      }
    }
    if (/^create (?:or replace )?(?:temp |temporary )?recursive view /.test(st.code)) note.unsure('T09', 'CREATE RECURSIVE VIEW is not followed', ...at(st));
    if (/\b(?:execute|format \(|:=)/.test(st.code) && st.strings().some((s) => /\bwith\s+recursive\b/i.test(s))) note.unsure('T09', 'a recursive query is put together at run time', ...at(st));
  }
  if (count) note.pass('T09', `Followed ${count} recursive quer${count === 1 ? 'y' : 'ies'}`);
  else note.absent('T09', 'no recursive query in the SQL files');
  for (const f of code) if (/\bwith\s+recursive\b/i.test(f.code)) note.unsure('T09', 'a recursive query inside program code is not read', f.path, 1);
}

// --- T10 ---------------------------------------------------------------------
function rework({ schema, profile, note }) {
  const link = (name, st) => {
    const t = schema.find(schema.tables, name);
    const cols = t ? [...t.columns.keys()] : [];
    return (cols.some((c) => /parent/.test(c)) && cols.some((c) => /child/.test(c))) || /geneal|mount|assembl|계보|장착/.test(bare(name)) || /unmount|탈거/i.test(st.text);
  };
  let seen = 0;
  const bodies = new Map();
  for (const st of schema.statements) {
    const { code } = st;
    const updates = [...code.matchAll(new RegExp(`(?:^|\\( |\\bthen |\\bloop |\\bbegin )update (?:only )?(${NAME}) `, 'g'))].filter((m) => link(m[1], st));
    const inserts = [...code.matchAll(new RegExp(`\\binsert into (${NAME}) `, 'g'))].filter((m) => link(m[1], st));
    const swap = updates.some((u) => /unmount|remov|replac|detach|탈거|교체/i.test(st.text.slice(u.index)));
    if (st.owner) {
      const b = bodies.get(st.owner) || { st: st.owner, update: false, insert: false };
      if (swap && !inserts.length) b.update = true;
      if (inserts.length && !updates.length) b.insert = true;
      bodies.set(st.owner, b);
    }
    if (!swap || !inserts.length) continue;
    for (const ins of inserts) {
      const upd = updates.find((u) => bare(u[1]) === bare(ins[1]));
      if (!upd) continue;
      seen++;
      const line = st.lineAt(ins.index);
      const cte = new RegExp(`(${PART})(?: \\([^()]*\\))? as (?:not )?(?:materialized )?$`).exec(code.slice(0, upd.index))?.[1];
      let end = ins.index;
      for (let d = 0; end < code.length; end++) {
        if (code[end] === '(') d++;
        else if (code[end] === ')' && d-- === 0) break;
      }
      const insert = code.slice(ins.index, end);
      const guard = cte && new RegExp(`\\b(?:from|join) ${cte}\\b`).test(insert);
      if (!cte) note.unsure('T10', 'the order of removal and remounting in this statement is not followed', st.file, line);
      else if (!guard) note.finding('T10', st.file, line, `Rework remount INSERT must use SELECT ... WHERE EXISTS (SELECT 1 FROM ${cte}) to prevent silent double-mount`);
      else if (new RegExp(`\\bnot exists \\( select [^()]*\\bfrom ${cte}\\b`).test(insert)) note.finding('T10', st.file, line, `The remount runs when NOTHING was removed: NOT EXISTS (SELECT ... FROM ${cte}) is the wrong way round`);
      else if (/^insert into \S+(?: \([^()]*\))? values \(/.test(insert)) note.unsure('T10', 'INSERT ... VALUES with a subquery adds a row even when nothing was removed, unless a NOT NULL column stops it', st.file, line);
      else note.pass('T10', `${ins[1]}: the new part is mounted only if the old one was removed`);
    }
  }
  for (const b of bodies.values()) {
    if (!b.update || !b.insert) continue;
    seen++;
    note.unsure('T10', 'a function removes and mounts in separate statements; its control flow is not followed', ...at(b.st));
  }
  if (!seen) note.absent('T10', profile === 'full' || profile === 'mixed' ? 'no statement that replaces a mounted part' : 'no statement that replaces a mounted part was recognised');
}

// --- T11 ---------------------------------------------------------------------
function locks({ schema, code, note }) {
  const session = /\bpg_(?:try_)?advisory_lock(?:_shared)?\s*\(/gi;
  const any = /\bpg_(?:try_)?advisory_(?:xact_)?lock(?:_shared)?\s*\(/i;
  const message = (m) => `Session-level ${m.replace(/\s*\($/, '')} leaks under PgBouncer transaction pooling; use pg_advisory_xact_lock`;
  let seen = 0;
  for (const st of schema.statements) {
    if (any.test(st.code)) seen++;
    for (const m of st.code.matchAll(session)) note.finding('T11', st.file, st.lineAt(m.index), message(m[0]));
  }
  for (const f of code) {
    if (any.test(f.code)) seen++;
    for (const m of f.code.matchAll(session)) note.finding('T11', f.path, f.lineOf(m.index), message(m[0]));
  }
  for (const f of [...schema.functions.values()].flat()) {
    const size = f.stub ? null : /(?:^|[ ,])(\w*(?:block|chunk)_size|\w*블록\w*)\b/.exec(f.params)?.[1];
    if (!size || !/alloc|serial|block|seq|채번/.test(bare(f.name))) continue;
    seen++;
    const body = f.bodies.flatMap((b) => b.statements).map((s) => s.code).join(' ; ');
    if (!f.bodies.length) note.unsure('T11', `the body of ${f.name} cannot be read`, ...at(f));
    else if (!new RegExp(`\\b${size} (?:<= 0|< 1|> 0|>= 1|not between 1 )|(?:0 >=|1 >|0 <|1 <=) ${size}\\b|\\b${size} between 1 `).test(body)) {
      note.finding('T11', ...at(f), `${f.name} missing ${size} <= 0 validation (zero/negative block corrupts counter)`);
    }
  }
  if (seen) note.pass('T11', `Read ${seen} advisory lock or serial-block statement(s)`);
  else note.absent('T11', 'no advisory lock and no serial-block function');
}

// --- T12 ---------------------------------------------------------------------
function gs1({ schema, profile, note }) {
  let seen = 0;
  for (const st of schema.statements) {
    if (/\bgs1_yymmdd_to_date \(/.test(st.code)) seen++;
    for (const m of st.code.matchAll(/\bto_(?:date|timestamp) \(/g)) {
      const open = m.index + m[0].length - 1;
      const end = closing(st.code, open);
      const args = end === -1 ? [] : parts(st.code, open + 1, end).map(([a, b]) => st.text.slice(a, b));
      if (!/^'YYMMDD'/i.test(args[1] || '')) continue;
      seen++;
      note.finding('T12', st.file, st.lineAt(m.index), `${m[0].slice(0, -2)}(..., 'YYMMDD') silently turns DD=00 into day 1; use mes.gs1_yymmdd_to_date()`);
    }
    if (profile === 'lite' && /\bfrom trace\.trace_object\b.* for (?:no key )?update\b/.test(st.code)) {
      seen++;
      note.finding('T12', ...at(st), 'Lite trace_writer has no UPDATE privilege so SELECT ... FOR UPDATE on trace.trace_object fails; use pg_advisory_xact_lock');
    }
  }
  const parsers = [...schema.functions].filter(([n]) => /pars\w*gs1|gs1\w*pars/.test(bare(n)));
  for (const [name, list] of parsers) {
    const real = list.filter((f) => !f.stub);
    if (!real.length) continue;
    seen++;
    const body = real.flatMap((f) => f.bodies).flatMap((b) => b.statements).map((s) => s.code).join(' ; ');
    const missing = [
      [/\bvalid_gtin14 \( \w+ \)/, 'GTIN check digit'],
      [/\blength \( \w+ \) not between 1 and 20\b/, 'AI 10/21 length 1-20'],
      [/\b\w+ \? \w+/, 'duplicate AI'],
    ].filter(([re]) => !re.test(body)).map(([, label]) => label);
    if (!missing.length) note.pass('T12', `${name}: check digit, lengths and duplicate AIs are checked`);
    else if (bare(name) === 'parse_gs1_barcode') note.finding('T12', ...at(real[0]), `Verify GTIN check digits, AI 10/21 lengths and duplicate AIs in the Full parser (not found: ${missing.join(', ')})`);
    else note.unsure('T12', `${name} looks like a GS1 parser, but not like the kit's; its checks are not recognised`, ...at(real[0]));
  }
  if (schema.tables.get('trace.trace_object')) seen++;
  if (seen) note.pass('T12', `Read ${seen} GS1 or Lite writer statement(s)`);
  else note.absent('T12', 'no GS1 barcode function and no YYMMDD conversion was recognised');
}

// --- T16 ---------------------------------------------------------------------
const SESSION = /\bcurrent_setting \(|\bcurrent_user\b|\bsession_user\b|\bcurrent_role\b|\bauth\.\w+ \(|jwt/;

// What the condition of a policy does for a table:
//   open     true for every row                 closed   true for none
//   missing  true for every row as long as the session has not set its plant
//   bound    compares the plant column with the session or with a subquery
//   unknown  anything else
function judge(condition, t, plant, schema) {
  if (condition === null || condition === undefined) return null;
  const columns = [...t.columns.keys()];
  const simple = (x) => x.replace(/^(?:\( )+|(?: \))+$/g, '').replace(/ :: [\w. ]+$/, '').replace(/^.*\.(?=[^.]+$)/, '').trim();
  const isPlant = (x) => plant.includes(simple(x)) || plant.some((c) => new RegExp(`^(?:cast|lower|upper|trim|btrim) \\( (?:\\w+\\.)*${c.replace(/[$"]/g, '\\$&')} (?:as \\w+ )?\\)$`).test(x));
  const mentions = (x) => plant.some((c) => new RegExp(`(?:^|[ .])${c.replace(/[$]/g, '\\$&')}(?: |$)`).test(x));
  const asks = (x) => SESSION.test(x) || /\bselect\b/.test(x) || [...x.matchAll(new RegExp(`(${NAME}) \\(`, 'g'))].some(([, name]) =>
    (schema.find(schema.functions, name) || []).some((f) => (f.bodies || []).some((b) => b.statements.some((q) => SESSION.test(q.code)))));
  const say = (text) => {
    let x = text.trim();
    const mask = () => x.replace(/'[^']*'/g, (q) => `'${'~'.repeat(q.length - 2)}'`);
    while (x[0] === '(' && closing(mask(), 0) === x.length - 1) x = x.slice(1, -1).trim();
    const cutAt = (word, code = mask()) => parts(code, 0, code.length, word).map(([a, b]) => x.slice(a, b));
    if (/^case /.test(x)) return 'unknown';
    const either = cutAt(' or ').map((p, i, all) => (all.length > 1 ? say(p) : null));
    if (either.length > 1) {
      const rest = either.filter((v) => v !== 'closed');
      if (!rest.length) return 'closed';
      return ['open', 'missing', 'unknown'].find((v) => rest.includes(v)) || 'bound';
    }
    const every = cutAt(' and ', mask().replace(/ between (\S+) and /g, (q) => q.replace(' and ', ' ... ')));
    if (every.length > 1) {
      const all = every.map(say);
      return ['closed', 'bound', 'unknown'].find((v) => all.includes(v)) || (all.includes('missing') ? 'missing' : 'open');
    }
    let m;
    if (/^not /.test(x)) return { open: 'closed', closed: 'open' }[say(x.slice(4))] || 'unknown';
    if ((m = /^(.+) :: bool(?:ean)?$/.exec(x) || /^cast \( (.+) as bool(?:ean)? \)$/.exec(x) || /^bool(?:ean)? ('[^']*')$/.exec(x))) x = m[1].replace(/^\( (.*) \)$/, '$1').trim();
    if (/^(?:true|1|'(?:t|tr|tru|true|y|ye|yes|on|1)')$/i.test(x)) return 'open';
    if (/^(?:false|0|'(?:f|fa|fal|fals|false|n|no|of|off|0)')$/i.test(x)) return 'closed';
    if ((m = /^(.+) is not null$/.exec(x))) {
      const type = t.columns.get(simple(m[1]));
      return isPlant(m[1]) || (type && / not null\b|\bprimary key\b/.test(type)) ? 'open' : 'unknown';
    }
    if (/\bcurrent_setting \(/.test(x) && !mentions(x) && (/ (?:is null|= '')$/.test(x) || /^'' = /.test(x))) return 'missing';
    for (const mark of [' = ', ' is not distinct from ', ' in ', ' @> ', ' <@ ']) {
      const sides = cutAt(mark);
      if (sides.length !== 2) continue;
      const [a, b] = sides;
      if (mark !== ' in ' && (a === b || (simple(a) === simple(b) && columns.includes(simple(a))))) return 'open';
      if (mark === ' = ' && [a, b].every((v) => /^(?:'[^']*'|-?\d+)$/.test(v))) return 'closed';
      for (const [one, other] of [[a, b], [b, a]]) {
        if (!isPlant(one) && !(/^\( |^array \[/.test(one) && mentions(one) && !SESSION.test(one))) continue;
        if (!/\bselect\b/.test(other) && mentions(other)) return SESSION.test(other) ? 'missing' : 'unknown';
        return asks(other) ? 'bound' : 'unknown';
      }
    }
    if ((m = /^exists \( (select .*) \)$/.exec(x))) return SESSION.test(m[1]) || (/ where /.test(m[1]) && mentions(m[1])) ? 'bound' : 'unknown';
    if (new RegExp(`^${NAME} \\(`).test(x) && closing(mask(), mask().indexOf('(')) === x.length - 1 && mentions(x) && !SESSION.test(x) && asks(x)) return 'bound';
    return 'unknown';
  };
  return say(condition);
}
// The columns by which a policy of this project keeps rows apart, whatever their name.
const NO_FUNCTIONS = { functions: new Map(), find: () => null };
function separators(schema) {
  if (schema.separators) return schema.separators;
  const out = new Set();
  for (const t of schema.tables.values()) {
    for (const p of t.policies.values()) {
      for (const text of [p.using, p.check]) {
        if (!text || (/\bselect\b/.test(text) && !SESSION.test(text))) continue;
        // A subquery or a function may ask for the rights to one machine or document,
        // and a comparison with the user finds the user's own rows. There only the
        // column of a company or a part of it says that tables are kept apart.
        const direct = /\bselect\b.* from /.test(text) ? '' : text.replace(PERSON, "'nobody'");
        for (const c of t.columns.keys()) {
          if (isTenant(c) || PERSONAL.test(snake(c))) continue;
          const group = isOrg(c) || UNIT.test(snake(c));
          const named = new RegExp(`(?:^|[ .])${c.replace(/[$]/g, '\\$&')}(?= |$)`).test(text);
          if (named && (group || SESSION.test(direct)) && (group ? judge(text, t, [c], schema) : judge(direct, t, [c], NO_FUNCTIONS)) === 'bound') out.add(c);
        }
      }
    }
  }
  schema.separators = out;
  return out;
}
const lets = (verdict) => verdict === 'open' || verdict === 'missing';
const because = (verdict) => (verdict === 'missing' ? 'its condition is true as long as the session has not set a plant' : 'its condition is always true');

function castsBareSetting(text) {
  for (const m of text.matchAll(/\bcurrent_setting \(/g)) {
    const end = closing(text, m.index + m[0].length - 1);
    if (end === -1) continue;
    const next = text.slice(end + 1).replace(/^(?: \))+/, '');
    if (/^ :: (?!text|varchar|character varying|citext)/.test(next) || / as (?!text|varchar)\w+ \)/.test(` ${next.trimStart()}`.slice(0, 24))) return true;
  }
  return false;
}

function rowSecurity({ schema, profile, sql, note }) {
  const kit = profile === 'full' || profile === 'mixed';
  const ledgers = new Set(ledgerTables(schema).map((t) => t.name));
  const tables = [...schema.tables.values()].filter((t) => !ledgers.has(t.name));
  const secured = tables.filter((t) => t.rls || t.force || t.policies.size || schema.undone(`rls:${t.name}`));
  const alike = (t) => [...t.columns].find(([c, type]) => looksTenant(c, type))?.[0];
  const concerned = kit || secured.length > 0 || tables.some((t) => t.known && [...t.columns.keys()].some(isTenant));
  for (const u of schema.unresolved) {
    if (!['rls', 'force', 'policy', 'policies', 'role', 'tables', 'any'].includes(u.kind)) continue;
    if (u.names && u.names.every((n) => ledgers.has(n))) continue;
    if (u.adds && !u.marked && u.how !== 'program code') continue;
    // A later statement that names the table settled it.
    if (u.how !== 'program code' && ['rls', 'force', 'policy'].includes(u.kind) && u.names?.every((n) => schema.tables.has(n) && !schema.maybe(`${u.kind}:${n}`))) continue;
    if (u.adds && !u.marked && u.names?.every((n) => schema.tables.has(n))) continue;
    if (u.kind === 'any' && !concerned) continue;
    if (u.kind === 'tables' && (u.how !== 'program code' || (u.names && !secured.some((t) => u.names.includes(t.name))))) continue;
    note.unsure('T16', told(u), ...at(u));
  }
  if (!sql.length) {
    note.absent('T16', 'no SQL file was read');
    if (kit) note.unsure('T16', `the ${profile} profile was asked for, but no SQL file was read`);
    return;
  }
  // Every table of the Lite kit has site_code; it is the one site and no second plant.
  const plantOf = (t) => [...t.columns.keys()].find((c) => isTenant(c) && !(profile === 'lite' && c === 'site_code')) || (alike(t) === 'site_code' && profile === 'lite' ? null : alike(t));
  if (profile === 'lite' && !secured.length && !tables.some((t) => t.known && plantOf(t))) return note.absent('T16', 'the Lite profile is for one site and has no row level security');
  if (!secured.length) {
    const shared = tables.filter((t) => t.known && !t.parent && plantOf(t));
    const perhaps = tables.map((t) => schema.maybe(`rls:${t.name}`)).find(Boolean);
    if (kit && perhaps) note.unsure('T16', 'no row level security in the SQL files; another script may set it', ...at(perhaps));
    else if (kit) note.finding('T16', sql[0].path, 1, 'Full multi-plant profile missing Row-Level Security (RLS) configuration');
    else if (shared.length) note.unsure('T16', `${short(shared.map((t) => `${t.name} (${plantOf(t)})`))}: a plant or site column but no row level security; whether plants must be kept apart cannot be read`, ...at(shared[0]));
    else note.absent('T16', 'no row level security and no plant, site or tenant column');
    return;
  }
  note.pass('T16', `Checked ${secured.length} table(s) with row level security`);

  const limited = new Set();
  const columns = separators(schema);
  for (const t of secured) {
    for (const p of t.policies.values()) {
      if (!SESSION.test(`${p.using} ${p.check}`)) continue;
      p.roles.forEach((r) => limited.add(r));
    }
  }
  const tenant = (t) => [...t.columns.keys()].find((c) => isTenant(c) || columns.has(c));
  const plants = (t) => [...t.columns.keys()].filter((c) => isTenant(c) || columns.has(c));
  const dropped = (key) => schema.undone(key);
  for (const t of secured) {
    const off = dropped(`rls:${t.name}`);
    const on = schema.maybe(`rls:${t.name}`);
    if (!t.rls) {
      if (on) note.unsure('T16', `${t.name}: whether row level security is on cannot be read`, ...at(on));
      else if (off) note.finding('T16', ...at(off), `${t.name}: row level security is switched off again`);
      else note.finding('T16', ...at([...t.policies.values()][0] || t), `${t.name} has a policy or FORCE, but ENABLE ROW LEVEL SECURITY is missing, so neither works`);
      continue;
    }
    const forced = schema.maybe(`force:${t.name}`);
    if (forced) note.unsure('T16', `${t.name}: whether FORCE ROW LEVEL SECURITY is set cannot be read`, ...at(forced));
    else if (!t.force) {
      const no = dropped(`force:${t.name}`);
      const text = `Missing FORCE ROW LEVEL SECURITY on ${t.name}${no ? ' (switched off again)' : ''}`;
      if (kit || no) note.finding('T16', ...at(no || t), text);
      else note.unsure('T16', `${text}: the table owner sees every row; whether the application connects as the owner cannot be read`, ...at(t));
    }
    const gone = !t.policies.size && dropped(`policy:${t.name}`);
    if (gone) note.finding('T16', ...at(gone), `${t.name}: its policy is dropped, so application roles see nothing or need a bypass`);
    const list = [...t.policies.values()];
    const own = plants(t).length ? plants(t) : [...t.columns.keys()].filter(isOrg);
    const read = new Map(list.map((p) => [p, { using: judge(p.using, t, own, schema), check: p.command === 'select' ? null : judge(p.check, t, own, schema) }]));
    for (const p of list) {
      const { using, check } = read.get(p);
      // A restrictive policy is combined with AND and holds the others back.
      const held = list.some((r) => r.restrictive && !lets(read.get(r).using) && ['all', p.command].includes(r.command) && (r.roles.includes('public') || p.roles.every((x) => r.roles.includes(x))));
      const reach = p.roles.includes('public') || p.roles.some((r) => limited.has(r) && !schema.onlyOwner(r));
      if (!p.restrictive && !held && reach) {
        const who = p.roles.join(', ');
        if (lets(using) || lets(check)) {
          if (own.length || !t.known || p.command === 'all') note.finding('T16', ...at(p), `Policy ${p.name} on ${t.name} lets ${who} ${lets(using) ? 'see' : 'write'} every row (${because(lets(using) ? using : check)})`);
        } else if (own.length && [using, check].includes('unknown')) {
          note.unsure('T16', `policy ${p.name} on ${t.name} does not compare ${own[0]} with the session or a subquery in a way this check reads; whether it keeps plants apart is open`, ...at(p));
        }
      }
      if (castsBareSetting(`${p.using} ${p.check}`)) note.finding('T16', ...at(p), `Policy ${p.name} on ${t.name} is missing NULLIF(current_setting(...), '') guard (fails on PgBouncer reused connections)`);
    }
    for (const key of [`rls:${t.name}`, `force:${t.name}`]) {
      const d = schema.doubt(key);
      if (d) note.unsure('T16', `another file switches row level security of ${t.name} off, and the files do not say which runs last`, ...at(d));
    }
  }
  // Copies of the rows of a protected table. A table that shows its plant column is
  // judged below like any other table.
  const copied = (c, name) => {
    const from = schema.origins(c.sources).find((t) => t.rls || t.policies.size);
    if (!from || (name && schema.closed(name))) return null;
    const plain = (x) => x.star || isTenant(x.name || '') || (x.column && (isTenant(x.column) || columns.has(x.column) || /serial|(?:^|_)lot|(?:^|_)unit_id$|^id$|hash|시리얼|로트/.test(x.column)));
    return c.totals && !c.items.some(plain) ? null : from.name;
  };
  for (const c of schema.copies.values()) {
    if (c.table ? !tables.includes(c.table) || c.table.rls || c.table.policies.size || (c.table.known && tenant(c.table)) : !schema.views.has(c.name)) continue;
    const from = copied(c, c.table?.name || c.name);
    if (!from) continue;
    note.unsure('T16', c.table ? `${c.table.name} is filled from ${from}, which is kept apart by plant, and has no row level security; whether plants must be kept apart in the copy cannot be read`
      : `materialized view ${c.name} holds rows of ${from}, which is kept apart by plant; PostgreSQL has no row level security for it, so whoever may read it sees every plant`, ...at(c));
  }
  for (const u of schema.unresolved) {
    const from = u.kind === 'copy' && copied(u.copy);
    if (from) note.unsure('T16', `${u.how} copies rows of ${from}, which is kept apart by plant; whether the copy is protected cannot be read`, ...at(u));
  }
  // Tables with the same plant column that nobody protects.
  const bareTables = tables.filter((t) => !t.rls && !secured.includes(t) && (t.known ? !!tenant(t) : kit && ['mes.material_lots', ...FULL_TABLES].includes(t.name)));
  const leaves = bareTables.filter((t) => t.parent && !schema.maybe(`rls:${t.name}`) && [...t.grants].some(([r, p]) => p.size && r !== 'postgres'));
  for (const t of leaves) note.finding('T16', ...at(t), `Partition ${t.name} is granted directly but has no row level security of its own`);
  const open = bareTables.filter((t) => !t.parent && !schema.maybe(`rls:${t.name}`));
  for (const t of bareTables.filter((x) => schema.maybe(`rls:${x.name}`))) note.unsure('T16', `${t.name} has a plant column; whether row level security is on cannot be read`, ...at(schema.maybe(`rls:${t.name}`)));
  const similar = tables.filter((t) => t.known && !t.rls && !t.parent && !secured.includes(t) && !tenant(t) && alike(t));
  if (similar.length) note.unsure('T16', `${short(similar.map((t) => `${t.name} (${alike(t)})`))}: the column looks like a plant column, but there is no row level security`, ...at(similar[0]));
  if (open.length && kit) for (const t of open) note.finding('T16', ...at(t), !t.known || isTenant(tenant(t)) ? `${t.name} has a plant column but no row level security (must cover all plant_id tables and leaf partitions)` : `${t.name} has ${tenant(t)}, by which other tables here are kept apart, but no row level security`);
  else if (open.length) note.unsure('T16', `${short(open.map((t) => t.name))}: a plant or site column but no row level security, unlike other tables here`, ...at(open[0]));

  for (const r of schema.roles.values()) {
    if (!r.bypass && !r.superuser) continue;
    const named = secured.some((t) => [...t.policies.values()].some((p) => p.roles.includes(r.name)));
    const granted = secured.some((t) => t.grants.get(r.name)?.size);
    if (named || (granted && r.login)) note.finding('T16', ...(r.at ? at(r.at) : [sql[0].path, 1]), `Role ${r.name} has ${r.bypass ? 'BYPASSRLS' : 'SUPERUSER'}, so row level security does not apply to it`);
  }
  for (const r of schema.roles.values()) {
    const d = !r.bypass && schema.doubt(`bypass:${r.name}`);
    if (d) note.unsure('T16', `another file gives ${r.name} BYPASSRLS, and the files do not say which runs last`, ...at(d));
  }
}

// --- T17, T19 ----------------------------------------------------------------
function ledgerTables(schema) {
  return [...schema.tables.values()].filter((t) => {
    if (t.name === LEDGER || t.name === HEADS) return true;
    const c = [...t.columns.keys()];
    return (c.some((n) => /^(?:prev|previous|prior)\w*hash$|이전.*해시/.test(n)) && c.filter((n) => /hash|해시/.test(n)).length > 1) || (c.includes('last_hash') && c.some((n) => /last_(?:seq|no|id)/.test(n)));
  });
}
const isHeads = (t) => t.name === HEADS || (t.name !== LEDGER && t.columns.has('last_hash'));

function auditLedger({ schema, profile, sql, note }) {
  const all = ledgerTables(schema);
  const ledgers = all.filter((t) => !isHeads(t) && (t.known || t.name === LEDGER));
  if (!ledgers.length) {
    const alike = [...schema.tables.values()].find((t) => t.known && !t.parent && /audit|ledger|journal|감사/.test(t.name));
    const why = profile === 'lite' ? 'the Lite profile corrects events instead of keeping an audit ledger' : 'no audit ledger with a hash chain';
    for (const id of ['T17', 'T19']) {
      note.absent(id, why);
      if (alike && profile !== 'lite') note.unsure(id, `${alike.name} looks like an audit table, but it has no hash chain this check knows`, ...at(alike));
      else if (profile === 'full' && sql.length) note.unsure(id, 'audit.trace_events was not found in this Full project');
    }
    return;
  }
  for (const t of all) {
    const own = t.name === LEDGER || t.name === HEADS;
    if (!t.known && !own) continue;
    const plant = [...t.columns.keys()].filter((c) => isTenant(c) || separators(schema).has(c));
    if (!own && !plant.length) {
      note.pass('T17', `${t.name}: no plant column, so nothing to keep apart`);
      continue;
    }
    note.pass('T17', `${t.name}: read-only row level security checked`);
    const off = schema.undone(`rls:${t.name}`);
    const perhaps = ['rls', 'force', 'policy'].map((k) => schema.maybe(`${k}:${t.name}`)).find(Boolean) || schema.unresolved.find((u) => ['policies', 'any'].includes(u.kind) && (!u.names || u.names.includes(t.name)));
    if (perhaps) note.unsure('T17', `whether ${t.name} keeps its read-only row level security cannot be read: a script changes it in a way this check cannot follow`, ...at(perhaps));
    else if (!t.rls) note.finding('T17', ...at(off || t), `${t.name} ${off ? 'switches off its' : 'is missing'} read-only plant_isolation_read RLS (cross-plant audit leakage)`);
    if (t.force) {
      const text = `Do NOT enable FORCE ROW LEVEL SECURITY on ${t.name} (blocks SECURITY DEFINER audit trigger owner)`;
      if (own) note.finding('T17', ...at(schema.history.get(`force:${t.name}`)?.at(-1) || t), text);
      else note.unsure('T17', `${text}, unless the owner has a policy of its own`, ...at(t));
    }
    for (const p of t.policies.values()) {
      if (p.restrictive) continue;
      const verdict = judge(p.using, t, plant, schema);
      if (lets(verdict)) note.finding('T17', ...at(p), `Policy ${p.name} on ${t.name} shows every plant's audit rows (${because(verdict)})`);
      else if (verdict === 'unknown' && plant.length) note.unsure('T17', `policy ${p.name} on ${t.name} does not compare ${plant[0]} with the session or a subquery in a way this check reads`, ...at(p));
      else if (p.command !== 'select' && own) note.finding('T17', ...at(p), `Policy ${p.name} on ${t.name} must be FOR SELECT only`);
    }
    const d = schema.doubt(`rls:${t.name}`);
    if (d) note.unsure('T17', `another file switches row level security of ${t.name} off, and the files do not say which runs last`, ...at(d));
  }
  // A function that raises can still have a door in it: a branch that lets the
  // change through on a condition other than which statement it is.
  const door = (f, trg) => {
    const text = f.bodies.flatMap((b) => b.statements).map((s) => s.code).join(' ; ');
    return (trg.row ? /\breturn (?!null\b)\w/ : /\breturn\b/).test(text) &&
      [...text.matchAll(/\b(?:if|elsif|case|when)\b(.*?)\bthen\b/g)].some((m) => !/\btg_op\b/.test(m[1]));
  };
  for (const d of schema.ledgerDoubts) blind(schema, note, 'T19', d.reason, d);
  for (const t of ledgers) {
    const stopped = new Set();
    let passive = null;
    for (const trg of t.triggers.values()) {
      if (!trg.enabled || trg.when) continue;
      const perhaps = schema.maybe(`trigger:${t.name}.${trg.name}`);
      const f = schema.fn(trg.fn);
      const body = f && !f.stub && f.bodies.length ? f.bodies.flatMap((b) => b.statements).map((s) => s.code).join(' ; ') : null;
      const raises = body === null ? null : /\braise (?:exception|'|sqlstate|\w+ using)|\braise \w+ ?(?:;|$)/.test(body.replace(/\braise (?:notice|warning|info|log|debug)\b/g, '')) || (trg.row && /\breturn null\b/.test(body));
      if (raises === false) {
        if (trg.events.has('update') || trg.events.has('delete') || trg.events.has('truncate')) passive = trg;
        continue;
      }
      if (trg.timing !== 'before' && raises !== true) continue;
      if (raises && door(f, trg)) blind(schema, note, 'T19', `trigger ${trg.name} stops changes to ${t.name} only on a condition: ${f.name}() can also let them through`, f);
      for (const e of trg.events) if (e !== 'truncate' || !trg.row) stopped.add(e);
      if (perhaps) blind(schema, note, 'T19', `whether trigger ${trg.name} still protects ${t.name} cannot be read: a script ${perhaps.what || 'removes or disables it'} in a way this check cannot follow`, perhaps);
      const d = schema.doubt(`trigger:${t.name}.${trg.name}`);
      if (d) note.unsure('T19', `another file removes trigger ${trg.name}, and the files do not say which runs last`, ...at(d));
    }
    for (const e of t.rules || []) stopped.add(e);
    const missing = ['update', 'delete', 'truncate'].filter((e) => !stopped.has(e));
    note.pass('T19', `${t.name}: ${t.triggers.size} trigger(s) read`);
    const unread = schema.unresolved.find((u) => u.kind === 'any' && (!u.names || u.names.includes(t.name)));
    if (unread) blind(schema, note, 'T19', `whether the triggers of ${t.name} stay cannot be read: ${told(unread)}`, unread);
    if (!missing.length) continue;
    const later = schema.maybe(`trigger:${t.name}`) || [...t.triggers.values()].map((x) => schema.maybe(`trigger:${t.name}.${x.name}`)).find(Boolean);
    if (later) {
      blind(schema, note, 'T19', `whether ${t.name} has its ${missing.join('/').toUpperCase()} block trigger cannot be read: a script changes triggers in a way this check cannot follow`, later);
      continue;
    }
    // A trigger that was dropped is not in t.triggers any more, only in the history.
    const off = [...schema.history.keys()].filter((k) => k.startsWith(`trigger:${t.name}.`)).map((k) => schema.undone(k)).find(Boolean) || schema.undone(`trigger:${t.name}`);
    const text = `${t.name} missing BEFORE ${missing.join('/').toUpperCase()} block trigger${off ? ' (switched off or dropped again)' : passive ? ` (${passive.fn} does not raise an exception)` : ''}`;
    if (t.name === LEDGER || off) note.finding('T19', ...at(off || t), text);
    else note.unsure('T19', `${text}; whether privileges alone keep it append-only cannot be read`, ...at(t));
  }
  const names = ledgers.map((t) => bare(t.name));
  const heads = all.filter(isHeads).map((t) => bare(t.name));
  const chain = schema.statements.find((s) => !s.owner && (/\bexpected_prev/.test(s.code) || /\blag \( \w*hash\b/.test(s.code)) && names.some((n) => s.code.includes(n)));
  const tail = schema.statements.some((s) => /<>|is distinct from|!=/.test(s.code) && names.some((n) => s.code.includes(n)) && (heads.some((n) => s.code.includes(n)) || /\blast_(?:hash|seq)\b/.test(s.code)) && /\bselect\b/.test(s.code) && !/^(?:insert|update) /.test(s.code));
  if (chain && !tail) note.finding('T19', ...at(chain), 'Audit verification checks chain links but misses audit.chain_heads tail-truncation / sequence-gap check');
}

// --- T18 ---------------------------------------------------------------------
function definerFunctions({ schema, note }) {
  const list = [...schema.functions.values()].flat().filter((f) => f.definer);
  for (const u of schema.unresolved) if (u.kind === 'definer' || (u.kind === 'any' && !u.table && list.length)) note.unsure('T18', told(u), ...at(u));
  for (const f of schema.programs) {
    const text = f.forward || f.code;
    const m = /\bsecurity\s+definer\b/i.exec(text);
    if (m) note.unsure('T18', 'a SECURITY DEFINER function inside program code is not read', f.path, f.lineOf(m.index));
  }
  if (!list.length) return note.absent('T18', 'no SECURITY DEFINER function in the SQL files');
  note.pass('T18', `Checked ${list.length} SECURITY DEFINER function(s)`);
  for (const f of list) {
    const label = `${f.name}(${f.args.join(', ')})`;
    const p = Array.isArray(f.path) ? f.path.map((s) => s.toLowerCase()).filter(Boolean) : f.path;
    const pinned = schema.maybe(`path:${f.name}`);
    if (pinned) note.unsure('T18', `whether ${label} has a fixed search_path cannot be read: a script changes it in a way this check cannot follow`, ...at(pinned));
    if (p === 'current') note.unsure('T18', `${label}: search_path FROM CURRENT depends on the session that installs it`, ...at(f));
    else if (p === null) {
      const inside = f.bodies.some((b) => /\bsearch_path\b/i.test(b.text));
      if (inside) note.unsure('T18', `${label} sets search_path inside its body, which is not followed`, ...at(f));
      else if (!pinned) note.finding('T18', ...at(schema.undone(`path:${f.name}`) || f), `SECURITY DEFINER function ${label} has no fixed search_path; use SET search_path = pg_catalog, pg_temp`);
    } else {
      const own = p.filter((s) => s !== 'pg_catalog' && s !== 'pg_temp');
      if (p.includes('public') || p.includes('$user')) note.finding('T18', ...at(f), `SECURITY DEFINER search_path of ${label} includes writable schema ${p.includes('public') ? 'public' : '"$user"'}; restrict to pg_catalog, pg_temp`);
      else if (p.includes('pg_temp') ? p.at(-1) !== 'pg_temp' : own.length) note.finding('T18', ...at(f), `SECURITY DEFINER search_path of ${label} must name pg_temp last, or a caller's temporary table is found first`);
    }
    const reset = p !== null && schema.doubt(`path:${f.name}`);
    if (reset) note.unsure('T18', `another file resets the search_path of ${label}, and the files do not say which runs last`, ...at(reset));
    const key = `public:${f.name}(${f.args.join()})`;
    const granted = schema.maybe(key);
    if (granted) note.unsure('T18', `whether PUBLIC can run ${label} cannot be read: a script changes that right in a way this check cannot follow`, ...at(granted));
    else if (f.public) note.finding('T18', ...at(schema.undone(key) || f), `${label} is missing REVOKE EXECUTE FROM PUBLIC${schema.undone(key) ? ' (granted to PUBLIC again)' : ''}: any role can run it with the owner's rights`);
    const d = !f.public && schema.doubt(key);
    if (d) note.unsure('T18', `another file grants ${label} to PUBLIC, and the files do not say which runs last`, ...at(d));
  }
}

// --- T20, the SQL half ---------------------------------------------------------
function passwordLookup({ schema, note }) {
  for (const f of [...schema.functions.values()].flat()) {
    const body = f.bodies.flatMap((b) => b.statements).map((s) => s.code).join(' ; ');
    if (!/\bpg_(?:authid|shadow)\b/.test(body) || !/\b(?:rolpassword|passwd)\b/.test(body)) continue;
    note.pass('T20', `${f.name}: reads password hashes for PgBouncer`);
    const missing = [];
    if (!/\bnot (?:\w+\.)?(?:rolsuper|usesuper)\b|\b(?:rolsuper|usesuper) (?:= false|is false|is not true)\b/.test(body)) missing.push('NOT rolsuper');
    if (!/\b(?:rolvaliduntil|valuntil)\b/.test(body) || !/\bnow \( \)|\bcurrent_timestamp\b|\bclock_timestamp \( \)/.test(body)) missing.push('rolvaliduntil < now() expiration check');
    if (missing.length) note.finding('T20', ...at(f), `${f.name} must enforce ${missing.join(' and ')}`);
  }
}

const RULES = [programs, compatibility, partitions, calibrationAndMounting, shipmentsAndCorrections, recursion, rework, locks, gs1, rowSecurity, auditLedger, definerFunctions, passwordLookup];

module.exports = { FULL_TABLES, LITE_TABLES, RULES, parameterProblem };
