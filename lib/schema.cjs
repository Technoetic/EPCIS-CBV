'use strict';

// What the SQL files of a project leave behind when they run in order: tables,
// constraints, indexes, triggers, policies, functions, roles. A later statement
// overrides an earlier one, so a rule asks for the final state and not whether
// a word occurs somewhere. Nothing is executed and nothing is guessed: what
// cannot be followed is kept in `unresolved` and in `doubt()`.

const path = require('node:path');
const { HOLE, NAME, closing, parts, readSql, split, texts } = require('./sql.cjs');

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'variant' });
const numbered = /^[A-Za-z]?_?\d/;
// Scripts that take the schema away again are not part of building it. "down" is
// also a machine that stands still, so the place of the word decides.
const BACK_FOLDER = /^(?:(?:db|sql|schema|migrat\w*)[._-]?)?(?:down|rollbacks?|reverts?|teardown|uninstall|undo)$/i;
const BACK_FILE = /^(?:\d+[._-])?down(?:[._-]?\d+)?$|\.(?:down|rollback|revert|undo)$|^(?:rollback|revert|teardown|uninstall)(?:[._-]|$)|[._-](?:rollback|revert|teardown|uninstall)$/i;
// Flyway: V and R files are always a step forward, U files the way back.
const STEP = /^(?:V\d[\w.]*__|R__)/i;
const UNDO = /^U\d[\w.]*__/i;
// "policy cleanup" may be a step forward, "reset" the way back to an empty database.
const EITHER = /(?:^|[._-])(?:reset|cleanup|rollback|revert|teardown|uninstall|drop[_-]?(?:all|schema|tables|db|database))(?:[._-]|$)|[._-]down$/i;
const stem = (file) => file.replace(/\.\w+$/, '');

// Is this file the way back of another one? `all` holds the paths next to which
// x_down is read as the counterpart of x or x_up.
function wayBack(file, all = new Set()) {
  const names = file.split('/');
  const name = names.pop();
  if (names.some((d) => BACK_FOLDER.test(d)) || UNDO.test(name)) return true;
  if (STEP.test(name)) return false;
  if (BACK_FILE.test(stem(name))) return true;
  const last = /^(.+)[_-](?:down|undo)(\.\w+)$/i.exec(file);
  return !!last && ['', '_up', '-up', '_UP', '-UP', '.up'].some((up) => all.has(last[1] + up + last[2]));
}
const mayBeBack = (file) => {
  const names = file.split('/');
  const name = names.pop();
  return names.some((d) => EITHER.test(d)) || (!STEP.test(name) && EITHER.test(stem(name)));
};

// Words that change a protection, and the stand-in for a name that cannot be read.
const PROTECTS = /row\s+level\s+security|\bpolicy\b|\btrigger\b|security\s+definer|search_path|bypassrls|superuser|partition|constraint|\bindex\b|\b(?:to|from)\s+public\b/i;
const BLANK = 'unknown_name';
const fill = (sql) => sql.replace(/\bfor\s+%s/i, 'FOR ALL').replace(/'%[IsL]'/g, `'${BLANK}'`).replace(/%[IsL]/g, BLANK);
// Does this text copy rows into a new table?
const COPIES = /\bcreate\s+(?:unlogged\s+)?table\b[^;]*?\bas\s*\(?\s*(?:select|table|with)\b|\bcreate\s+materialized\s+view\b/i;
// Losing one of these under a condition is not the same as losing it.
const HARMS = new Set(['rls', 'force', 'policy', 'trigger', 'public', 'path']);
// Functions that hand their text to another session.
const REMOTE = /\b(?:dblink|dblink_exec|dblink_send_query|cron\.schedule|cron\.schedule_in_database|query_to_xml|run_command_on_\w+) \(/;
// Is this act of ALTER TABLE left open by the text that was read?
const OPEN_ACT = /^\s*alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?\S+\s+%[IsL]/i;

const re = (source, flags) => new RegExp(source.replace(/@N/g, NAME), flags);
const bare = (name) => name.slice(name.lastIndexOf('.') + 1);
const schemaOf = (name) => (name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : '');

const TYPES = new Map(Object.entries({
  int: 'integer', int4: 'integer', int2: 'smallint', int8: 'bigint', varchar: 'character varying', char: 'character',
  bpchar: 'character', timestamptz: 'timestamp with time zone', timestamp: 'timestamp without time zone',
  timetz: 'time with time zone', time: 'time without time zone', bool: 'boolean', decimal: 'numeric',
  float8: 'double precision', float: 'double precision', float4: 'real', 'timestamp with time zone': 'timestamp with time zone',
  'double precision': 'double precision', 'character varying': 'character varying', 'bit varying': 'bit varying',
  'timestamp without time zone': 'timestamp without time zone', 'time with time zone': 'time with time zone',
  'time without time zone': 'time without time zone',
}));

const BUILTIN = new Set([...TYPES.values(), 'text', 'uuid', 'json', 'jsonb', 'bytea', 'date', 'interval', 'numeric', 'name', 'inet', 'xml', 'oid', 'regclass']);

// Do two argument lists name the same function? A type of the project may be
// written with or without its schema; two built-in types are never the same.
function sameArgs(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i] || bare(x) === bare(b[i]) || !(BUILTIN.has(x.replace('[]', '')) && BUILTIN.has(b[i].replace('[]', ''))));
}

// Identity of a function argument: its type, without mode, name, default or length.
function argType(code) {
  let words = code.replace(/ (?:default|=) .*$/, '').replace(/ ?\( [^)]*\)/g, '').replace(/ ?\[ ?\d* ?\]/g, '[]').trim().split(' ');
  if (words[0] === 'out') return null;
  if (['in', 'inout', 'variadic'].includes(words[0])) words = words.slice(1);
  const array = words.at(-1)?.endsWith('[]') ? '[]' : '';
  const whole = words.join(' ').replace(/\[\]$/, '');
  if (words.length > 1 && !TYPES.has(whole)) words = words.slice(1);
  const type = words.join(' ').replace(/\[\]$/, '').replace(/^pg_catalog\./, '');
  return (TYPES.get(type) || type) + array;
}

// The expression and the name of one item in a SELECT list.
function unnamed(item) {
  const [expression, name] = split(item, 'as');
  if (name?.length === 1) return [expression, name[0].value];
  const last = item.at(-1);
  if (item.length > 1 && ['word', 'name'].includes(last.type) && (item.at(-2).value === ')' || item.at(-2).type !== 'mark')) return [item.slice(0, -1), last.value];
  return [item, null];
}

// Where the SELECT starts that gives the rows, behind a WITH and outside brackets.
function lastSelect(tokens) {
  let depth = 0;
  let found = -1;
  tokens.forEach((t, i) => {
    if (t.value === '(' && t.type === 'mark') depth++;
    else if (t.value === ')' && t.type === 'mark') depth--;
    else if (!depth && t.type === 'word' && t.value === 'select') found = i;
  });
  return found;
}

// goose, sql-migrate and dbmate keep the way back in the same file, behind a comment.
function forward(text) {
  if (!/^--[ \t]*(?:\+goose|\+migrate|migrate:)[ \t]*down\b/im.test(text)) return text;
  return text.replace(/^--[ \t]*(?:\+goose|\+migrate|migrate:)[ \t]*down\b[\s\S]*?(?=^--[ \t]*(?:\+goose|\+migrate|migrate:)[ \t]*up\b|(?![\s\S]))/gim, (x) => x.replace(/[^\n]/g, ' '));
}

function runOrder(files) {
  const parsed = new Map();
  for (const f of files) parsed.set(f.path, { ...readSql(forward(f.text), f.path), path: f.path });
  const included = new Set();
  const missing = [];
  const target = (from, inc) => {
    const clean = inc.target.replace(/\\/g, '/');
    const near = path.posix.normalize(path.posix.join(path.posix.dirname(from), clean));
    const top = path.posix.normalize(clean);
    return parsed.has(near) ? near : parsed.has(top) ? top : null;
  };
  for (const f of parsed.values()) {
    for (const inc of f.includes) {
      const to = target(f.path, inc);
      if (to) included.add(to);
      else missing.push({ file: f.path, line: inc.line, message: `included file not found: ${inc.target}` });
    }
  }
  const byPath = [...parsed.keys()].sort((a, b) => {
    const x = a.split('/');
    const y = b.split('/');
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const d = collator.compare(x[i], y[i]);
      if (d) return d;
    }
    return x.length - y.length;
  });
  const migration = (p) => p.split('/').slice(0, -1).some((d) => /^(?:migrations?|upgrades?|versions)$/i.test(d));
  const all = new Set(byPath);
  const reverse = byPath.filter((p) => !included.has(p) && wayBack(p, all));
  const leftOut = byPath.filter((p) => !included.has(p) && !reverse.includes(p) && mayBeBack(p) && !inSequence(p));
  const notApplied = byPath.filter((p) => reverse.includes(p) || leftOut.includes(p));
  // Does the number of this file put it between its neighbours, as one more step?
  function inSequence(p) {
    const number = (x) => /^[A-Za-z]?_?(\d+)/.exec(path.posix.basename(x))?.[1];
    const folder = path.posix.dirname(p);
    // 05_machine_down.sql that makes a table is about a machine, not a way back.
    if (/[._-]down\.\w+$/i.test(p) && parsed.get(p).statements.some((st) => /^create (?:unlogged )?table /.test(st.code))) return true;
    if (!number(p) || folder.split('/').some((d) => EITHER.test(d))) return false;
    const others = byPath.filter((x) => x !== p && path.posix.dirname(x) === folder && number(x) && !wayBack(x, all));
    if (!others.length || others.some((x) => Number(number(x)) === Number(number(p)))) return false;
    const names = (x, regex) => parsed.get(x).statements.map((st) => re(regex).exec(st.code)?.[1]).filter(Boolean).map(bare);
    const made = new Set(others.flatMap((x) => names(x, '^create (?:unlogged )?table (?:if not exists )?(@N)')));
    return !parsed.get(p).statements.some((st) => /^drop schema /.test(st.code)) && !names(p, '^drop table (?:if exists )?(@N)').some((n) => made.has(n));
  }
  const roots = byPath.filter((p) => !included.has(p) && !notApplied.includes(p));
  const installs = roots.filter((p) => !migration(p) && parsed.get(p).includes.length);
  const rest = roots.filter((p) => !migration(p) && !installs.includes(p));
  const steps = [];
  const installed = new Set();
  function expand(p, stack, note) {
    const f = parsed.get(p);
    if (note) installed.add(p);
    let from = 0;
    for (const inc of f.includes) {
      steps.push({ file: p, statements: f.statements.slice(from, inc.at) });
      from = inc.at;
      const to = target(p, inc);
      if (to && !stack.includes(to)) expand(to, [...stack, to], note);
    }
    steps.push({ file: p, statements: f.statements.slice(from) });
  }
  for (const p of installs) {
    steps.push({ session: true });
    expand(p, [p], true);
  }
  // Next to an install script, migrations bring an older database to the state the
  // install script gives, so a loose patch file is read after them. Without one,
  // migrations change what the other files built.
  const later = roots.filter(migration);
  // An upgrade script that reads the installed files once more comes before the
  // user's own migrations: it does not undo what they changed. One with a number in
  // its name keeps the place that the number gives.
  const again = (p) => !numbered.test(path.posix.basename(p)) && parsed.get(p).includes.some((inc) => installed.has(target(p, inc)));
  const upgrades = later.filter(again);
  for (const p of installs.length ? [...upgrades, ...later.filter((x) => !upgrades.includes(x)), ...rest] : [...rest, ...later]) {
    steps.push({ session: true });
    expand(p, [p], false);
  }
  // Is the order of two files written down (an install script, or numbers in the
  // names), or is it only the order in which this program happened to sort them?
  function known(a, b) {
    if (a === b || (installed.has(a) && installed.has(b))) return true;
    if (migration(a) !== migration(b)) {
      const other = migration(a) ? b : a;
      return installed.has(other) || (!installs.length && !numbered.test(path.posix.basename(other)));
    }
    const x = a.split('/');
    const y = b.split('/');
    let i = 0;
    while (x[i] === y[i]) i++;
    return numbered.test(x[i] || '') && numbered.test(y[i] || '');
  }
  return { steps, known, missing, notApplied, leftOut, problems: [...parsed.values()].flatMap((f) => f.problems), parsed };
}

function searchPath(st, from) {
  const out = [];
  let rest = st.text.slice(from);
  if (/^from current\b/.test(rest)) return 'current';
  for (;;) {
    const m = /^(?:'([^']*)'|"([^"]*)"|([\w$\u0080-\uffff]+))/.exec(rest);
    if (!m) return out;
    out.push(m[1] ?? m[2] ?? m[3]);
    rest = rest.slice(m[0].length);
    if (!rest.startsWith(' , ')) return out;
    rest = rest.slice(3);
  }
}

class Schema {
  constructor(files) {
    this.tables = new Map();
    this.indexes = new Map();
    this.functions = new Map();
    this.views = new Map();
    this.copies = new Map(); // tables and materialized views that are filled by a query
    this.revoked = new Map();
    this.defaultGrants = false; // new tables are granted to somebody by themselves
    this.viewGrants = new Map();
    this.inside = 0; // the body of a function or a DO block
    this.roles = new Map();
    this.history = new Map();
    this.unresolved = [];
    this.statements = [];
    this.makers = new Set();
    this.owners = new Set();
    this.publicExecute = true;
    this.defaultPrivileges = 0;
    this.path = null;
    this.variables = new Map(); // of the program that is being followed
    this.uncertain = false; // inside IF, CASE or an exception handler
    this.running = [];
    this.marks = 0;
    this.order = runOrder(files);
    for (const step of this.order.steps) {
      if (step.session) {
        this.path = null;
        continue;
      }
      for (const st of step.statements) this.apply(st);
    }
    // The file of a copy may stand before the file of its source.
    for (const c of this.copies.values()) if (c.table && this.tables.get(c.name) === c.table) this.fillCopy(c);
    for (const p of this.order.leftOut) this.skipped(this.order.parsed.get(p).statements);
    // Every statement once, in file order, for the rules about queries. Bodies too.
    for (const f of this.order.parsed.values()) this.collect(f.statements, null);
  }

  collect(statements, owner) {
    for (const st of statements) {
      this.statements.push(st);
      st.owner = owner;
      for (const body of st.bodies) this.collect(body.statements, st);
    }
  }

  // --- names and history ---------------------------------------------------
  full(name) {
    return name.includes('.') ? name : `${this.path?.[0] || 'public'}.${name}`;
  }

  find(map, name) {
    if (map.has(name)) return map.get(name);
    if (name.includes('.')) return undefined;
    for (const s of [...(this.path || []), 'public']) if (map.has(`${s}.${name}`)) return map.get(`${s}.${name}`);
    const same = [...map.keys()].filter((k) => bare(k) === name);
    return same.length === 1 ? map.get(same[0]) : undefined;
  }

  // on: true (there), false (taken away) or null (a statement that could not be
  // followed may have changed it; a later statement that names it settles it).
  log(key, on, st) {
    if (!this.history.has(key)) this.history.set(key, []);
    this.history.get(key).push({ on, file: st.file, line: st.line, what: st.what });
  }

  // A protection counts only if no other file that may run later takes it away.
  doubt(key) {
    const events = this.history.get(key) || [];
    const last = events.at(-1);
    if (!last?.on) return null;
    return events.find((e, i) => e.on === false && e.file !== last.file && !this.order.known(e.file, last.file) &&
      !events.slice(i + 1).some((later) => later.on && later.file === e.file)) || null;
  }

  // The statement that took a protection away, for the message.
  undone(key) {
    const last = this.history.get(key)?.at(-1);
    return last?.on === false ? last : null;
  }

  // The statement that may have changed it without being understood.
  maybe(key) {
    const last = this.history.get(key)?.at(-1);
    return last?.on === null ? last : null;
  }

  table(name, st) {
    let t = this.find(this.tables, name);
    if (!t) {
      const key = this.full(name);
      t = {
        name: key, known: false, file: st.file, line: st.line, columns: new Map(), constraints: [], children: new Set(),
        policies: new Map(), triggers: new Map(), grants: new Map(), rls: false, force: false, partitioned: null, parent: null,
      };
      this.tables.set(key, t);
    }
    return t;
  }

  role(name) {
    if (!this.roles.has(name)) this.roles.set(name, { name, login: null, bypass: false });
    return this.roles.get(name);
  }

  // Owns the objects and cannot log in: no application works as this role.
  onlyOwner(name) {
    return this.owners.has(name) && this.roles.get(name)?.login === false;
  }

  fn(name, args) {
    const list = this.find(this.functions, name);
    if (!list) return null;
    if (args) {
      const exact = list.find((f) => f.args.join() === args.join());
      if (exact) return exact;
      const alike = list.filter((f) => f.anyArgs || sameArgs(f.args, args));
      return alike.length === 1 ? alike[0] : null;
    }
    return list.length === 1 ? list[0] : null;
  }

  // "a.f ( int , text ) , a.g" in a GRANT, REVOKE, ALTER or DROP.
  signatures(code) {
    return parts(code, 0, code.length).map(([a, b]) => {
      const m = re('^(@N)(?: \\((.*)\\))?$').exec(code.slice(a, b));
      if (!m) return null;
      const args = m[2] === undefined ? null : parts(m[2], 0, m[2].length).map(([x, y]) => argType(m[2].slice(x, y))).filter(Boolean);
      return { name: m[1], args };
    }).filter(Boolean);
  }

  stub(sig, st) {
    const found = this.fn(sig.name, sig.args);
    if (found) return found;
    const name = this.full(sig.name);
    const f = { name, args: sig.args || [], anyArgs: !sig.args, stub: true, file: st.file, line: st.line, definer: false, path: null, public: this.publicExecute, bodies: [], returns: '' };
    if (!this.functions.has(name)) this.functions.set(name, []);
    this.functions.get(name).push(f);
    return f;
  }

  // --- statements ----------------------------------------------------------
  apply(st) {
    const { code } = st;
    let m;
    if (/ : (?:['"\w]|$)|^: /.test(code) && !/^(?:select|insert|update|delete|with|copy) /.test(code)) {
      // A psql variable whose value is not in this file.
      const sql = st.text.replace(/ ?(?<!:): (?:'[^']*'|"[^"]*"|[\w]+)(?: \. ([\w"]+))?/g, (all, rest) => (rest ? ` %s.${rest}` : ' %s')).trim();
      if (/^%s/.test(sql) || PROTECTS.test(sql)) {
        this.generate({ list: [sql], every: true, from: '' }, st, [], '');
        return;
      }
    }
    if (st.gexec) {
      this.gexec(st);
      return;
    }
    if (this.uncertain && this.effects(st).some((e) => !e.adds && HARMS.has(e.kind))) {
      this.possible(st);
      return;
    }
    // For every new session of a role or a database: ordinary triggers do not fire.
    if (/^alter (?:database|role|user|system) .*\bset session_replication_role /.test(code) && /replica\b/i.test(st.text.split(' session_replication_role ')[1] || '')) {
      for (const t of this.tables.values()) for (const g of t.triggers.values()) this.mark(`trigger:${t.name}.${g.name}`, st);
      return;
    }
    if ((m = /^set (?:local |session )?search_path (?:=|to) /.exec(code))) {
      const value = searchPath(st, m[0].length).filter?.((s) => s !== 'pg_catalog' && s !== '');
      this.path = value?.length ? value : null;
    } else if (/^reset (?:search_path|all)$/.test(code)) this.path = null;
    else if ((m = re('^(?:set (?:local |session )?role|create schema .*?authorization|alter (?:table|schema) .* owner to) (@N)$').exec(code))) this.owners.add(m[1]);
    else if (/^create (?:or replace )?(?:function|procedure) /.test(code)) this.createFunction(st);
    else if (/^create (?:(?:global|local) )?(?:temp |temporary )table /.test(code)) return;
    else if (/^create (?:unlogged |foreign )?table /.test(code)) this.createTable(st);
    else if (/^create (?:unique )?index /.test(code)) this.createIndex(st);
    else if (/^create (?:or replace )?(?:constraint )?trigger /.test(code)) this.createTrigger(st);
    else if ((m = re('^alter trigger (@N) on (@N) rename to (@N)$').exec(code))) {
      const t = this.table(m[2], st);
      const trg = t.triggers.get(m[1]);
      if (trg) {
        t.triggers.delete(trg.name);
        t.triggers.set(m[3], Object.assign(trg, { name: m[3] }));
        this.log(`trigger:${t.name}.${m[3]}`, true, st);
      }
    } else if (/^create policy /.test(code)) this.createPolicy(st);
    else if (/^alter policy /.test(code)) this.alterPolicy(st);
    else if ((m = re('^create (?:or replace )?rule @N as on (update|delete) to (@N)').exec(code))) {
      (this.table(m[2], st).rules ||= []).push(m[1]);
    } else if ((m = re('^create (?:or replace )?(?:temp |temporary )?(?:recursive |materialized )?view (?:if not exists )?(@N)').exec(code))) {
      this.views.set(this.full(m[1]), st);
      if (/^create materialized /.test(code)) {
        const query = st.tokens.slice(st.tokens.findIndex((t) => t.type === 'word' && t.value === 'as') + 1);
        if (m[1].includes(BLANK)) this.leaveCopy(query, st, 'SQL put together at run time');
        else this.copy(this.full(m[1]), st, query, null);
      }
      this.log(`view:${this.full(m[1])}`, true, st);
    } else if ((m = re('^(create|alter) (role|user|group) (?:if not exists )?(@N)(.*)$').exec(code))) {
      if (!/^ (?:in database \S+ )?(?:set|reset) /.test(m[4])) this.setRole(m, st);
    } else if (/^alter (?:foreign )?table /.test(code)) this.alterTable(st);
    else if ((m = re('^alter index (?:if exists )?(@N) attach partition (@N)$').exec(code))) {
      const parent = this.find(this.indexes, m[1]);
      const child = this.find(this.indexes, m[2]);
      if (parent) parent.attached.add(child ? child.table : `?${m[2]}`);
    } else if ((m = re('^alter (?:function|procedure|routine) (@N)(?: \\(| )').exec(code))) this.alterFunction(st, m[1]);
    else if (/^alter default privileges\b/.test(code)) {
      this.defaultPrivileges++;
      if (/ grant (?:.* )?(?:select|all)\b.* on tables to /.test(code)) this.defaultGrants = true;
      // PostgreSQL ignores a per-schema REVOKE of the built-in PUBLIC grant.
      if (/ revoke (?:execute|all|all privileges) on (?:functions|routines) from (?:.*, )?public\b/.test(code) && !/ in schema /.test(code)) this.publicExecute = false;
      if (/ grant (?:execute|all|all privileges) on (?:functions|routines) to (?:.*, )?public\b/.test(code)) this.publicExecute = true;
    } else if (/^(?:grant|revoke) /.test(code)) this.privileges(st);
    else if (/^drop /.test(code)) this.drop(st);
    else if (/^do\b/.test(code)) {
      const other = / language (?!plpgsql\b)/.test(code);
      for (const body of st.bodies) {
        if (!other) this.program(body.statements);
        else if (PROTECTS.test(body.text)) this.leave({ kind: 'any', adds: false, names: null }, st, 'a DO block in another language');
      }
    } else if (/^(?:select|call|with|perform|insert|update) |:= /.test(code)) {
      this.call(st);
      this.selectInto(st);
    }
  }

  // What one statement does to a protection: { kind, adds, name, names, unread }.
  // `names` are the tables, null when the statement does not say which.
  effects(st) {
    const { code } = st;
    const out = [];
    let m;
    const add = (kind, adds, table, name) => {
      const blank = !table || table.includes(BLANK);
      out.push({ kind, adds, name, names: blank ? null : [table], unread: blank || !!name?.includes(BLANK) });
    };
    if ((m = re('^alter (?:foreign )?table (?:if exists )?(?:only )?(@N) (.*)$').exec(code))) {
      for (const x of m[2].matchAll(/\b(enable|disable) row level security/g)) add('rls', x[1] === 'enable', m[1]);
      for (const x of m[2].matchAll(/\b(no )?force row level security/g)) add('force', !x[1], m[1]);
      for (const x of m[2].matchAll(re('\\b(enable|disable) (?:(replica|always) )?trigger (@N)', 'g'))) add('trigger', x[1] === 'enable' && x[2] !== 'replica', m[1], x[3]);
      if (!out.length && / row level security/.test(m[2])) add('rls', false, m[1]);
      if ((m = re('^drop constraint (?:if exists )?(@N)').exec(m[2]))) add('index', false, null, m[1]);
    } else if ((m = re('^(create|alter|drop) policy (?:if exists )?(@N) on (@N)').exec(code))) add(m[1] === 'drop' ? 'policy' : 'policies', false, m[3], m[1] === 'drop' ? m[2] : undefined);
    else if ((m = re('^drop trigger (?:if exists )?(@N) on (@N)').exec(code))) add('trigger', false, m[2], m[1]);
    else if ((m = re('^create (?:or replace )?(?:constraint )?trigger @N .*? on (@N)(?: |$)').exec(code))) add('trigger', true, m[1]);
    else if ((m = re('^grant .* on (?:table )?(@N)(?: , .*)? to (?:.* , )?public(?: |$)').exec(code)) && !/ on (?:schema|function|procedure|routine|sequence|type|database|language|all) /.test(code)) add('tables', false, m[1]);
    else if ((m = re('^(grant|revoke) .* on (?:function|procedure|routine|all functions|all routines|all procedures) (.+?) (?:to|from) (?:.* )?public(?: |$)').exec(code))) {
      out.push({ kind: 'public', adds: m[1] === 'revoke', name: m[2], names: null, unread: m[2].includes(BLANK) });
    } else if ((m = re('^alter (?:function|procedure|routine) (@N)(.*)$').exec(code))) {
      const say = (kind, adds) => out.push({ kind, adds, name: m[1] + m[2].replace(/\).*$/, ')'), names: null, unread: m[1].includes(BLANK) });
      if (/ set search_path /.test(m[2])) say('path', true);
      if (/ reset (?:search_path|all)\b/.test(m[2])) say('path', false);
      if (/ security definer\b/.test(m[2])) say('definer', false);
    } else if ((m = re('^create (?:or replace )?(?:function|procedure) (@N) .* security definer\\b').exec(code))) out.push({ kind: 'definer', adds: false, name: m[1], names: null, unread: m[1].includes(BLANK) });
    else if ((m = re('^(?:create|alter) (?:role|user|group) (@N) .*\\b(?:bypassrls|superuser)\\b').exec(code))) out.push({ kind: 'role', adds: false, name: m[1], names: null, unread: m[1].includes(BLANK) });
    else if ((m = re('^drop index (?:concurrently )?(?:if exists )?(@N)').exec(code))) add('index', false, null, m[1]);
    return out;
  }

  // A statement that may or may not run, or that does not say on what it runs.
  // It changes nothing here; every protection that it can reach is marked.
  possible(st, how = 'a statement under a condition') {
    for (const e of this.effects(st)) {
      const found = e.names?.map((n) => this.find(this.tables, n));
      const tables = found ? found.filter(Boolean) : [...this.tables.values()];
      const before = this.marks;
      for (const t of tables) {
        if (e.kind === 'rls' && t.rls !== e.adds) this.mark(`rls:${t.name}`, st);
        else if (e.kind === 'force' && t.force !== e.adds) this.mark(`force:${t.name}`, st);
        else if (e.kind === 'policy' && t.policies.size && (e.name.includes(BLANK) || t.policies.has(e.name))) this.mark(`policy:${t.name}`, st);
        else if (e.kind === 'trigger' && e.adds) this.mark(`trigger:${t.name}`, st);
        else if (e.kind === 'trigger') {
          for (const g of t.triggers.values()) if (e.name.includes(BLANK) || ['all', 'user', g.name].includes(e.name)) this.mark(`trigger:${t.name}.${g.name}`, st);
        }
      }
      if (e.kind === 'public' || e.kind === 'path') {
        const named = e.unread ? null : this.signatures(e.name).map((s) => this.fn(s.name, s.args));
        for (const f of [...this.functions.values()].flat()) {
          if (named && !named.includes(f)) continue;
          if (e.kind === 'public' && f.public === e.adds) this.mark(`public:${f.name}(${f.args.join()})`, st);
          if (e.kind === 'path' && !f.path === e.adds) this.mark(`path:${f.name}`, st);
        }
      }
      this.leave({ kind: e.kind, adds: e.adds, names: found ? found.map((t, i) => t?.name || this.full(e.names[i])) : null, name: e.name, marked: this.marks > before }, st, how);
    }
  }

  mark(key, st) {
    this.marks++;
    this.log(key, null, st);
  }

  leave(entry, st, how) {
    if (this.unresolved.some((u) => u.kind === entry.kind && u.adds === entry.adds && u.file === st.file && u.line === st.line && String(u.names) === String(entry.names))) return;
    this.unresolved.push({ ...entry, file: st.file, line: st.line, how });
  }

  // A script that is not applied, although its name does not settle that it takes
  // the schema away. Only what it takes away counts, and not on what it drops.
  skipped(statements) {
    const gone = statements.flatMap((st) => re('^drop (?:table|schema) (?:if exists )?(.+?)(?: cascade| restrict)?$').exec(st.code)?.[1].split(' , ') || []);
    const each = (list) => {
      for (const st of list) {
        if (/^do\b/.test(st.code)) st.bodies.forEach((b) => each(b.statements));
        const run = /^(?:.* )?execute (.*)$/.test(st.code) && !/^create /.test(st.code);
        if (run || st.gexec) for (const text of st.strings()) if (PROTECTS.test(text)) readSql(fill(text), st.file, st.line - 1).statements.forEach((x) => one(x));
        one(st);
      }
    };
    const one = (st) => {
      const list = this.effects(st);
      if (list.length && list.every((e) => e.adds || (e.names && e.names.every((n) => gone.includes(n) || gone.includes(schemaOf(n)))))) return;
      this.possible(st, 'a script that is left out because of its name');
    };
    each(statements);
  }

  createTable(st) {
    const { code, text } = st;
    const m = re('^create (?:unlogged |foreign )?table (if not exists )?(@N)').exec(code);
    if (!m) return;
    const name = this.full(m[2]);
    const as = split(st.tokens, 'as');
    const query = as.length > 1 && !/ partition of /.test(code) && ['select', 'with', 'table', '('].includes(as[1][0]?.value) ? st.tokens.slice(st.tokens.indexOf(as[1][0])) : null;
    if (query && name.includes(BLANK)) {
      this.leaveCopy(query, st, 'SQL put together at run time');
      return;
    }
    const old = this.tables.get(name);
    if (old?.known && m[1]) return;
    const t = this.table(name, st);
    Object.assign(t, { known: true, file: st.file, line: st.line });
    this.log(`table:${name}`, true, st);
    let at = m[0].length + 1;
    const of = re('^partition of (@N)').exec(code.slice(at));
    if (of) {
      at += of[0].length + 1;
      const parent = this.table(of[1], st);
      parent.children.add(name);
      t.parent = parent.name;
      for (const [k, v] of parent.columns) t.columns.set(k, v);
    }
    if (code[at] === '(') {
      const end = closing(code, at);
      for (const [a, b] of parts(code, at + 1, end === -1 ? code.length : end)) this.element(t, code.slice(a, b), text.slice(a, b), st);
      at = end === -1 ? code.length : end + 1;
    }
    const inherits = re(' inherits \\( (@N)').exec(code.slice(at));
    if (inherits) for (const [k, v] of this.table(inherits[1], st).columns) t.columns.set(k, v);
    const by = / partition by (range|list|hash) /.exec(code.slice(at - 1) + ' ');
    if (by) t.partitioned = by[1];
    if (query) {
      const list = as[0].findIndex((x) => x.value === '(');
      this.copy(name, st, query, t, list === -1 || as[0][list - 1].value === 'with' ? [] : split(as[0].slice(list + 1, -1), ',').map((x) => x[0]?.value));
    }
  }

  // --- copies of rows -------------------------------------------------------
  // SELECT ... INTO name FROM ... of a script. In a body INTO fills a variable.
  selectInto(st) {
    if (this.inside || !/^(?:select|with) .* into /.test(st.code)) return;
    const [head, into] = split(st.tokens, 'into');
    const m = re('^(?:unlogged )?(?:table )?(@N)(?: |$)').exec(into ? new st.constructor(into, st.file, st.lineOf).code : '');
    if (!m || /^(?:temp|temporary)$/.test(m[1]) || ['insert', 'merge'].includes(head.at(-1)?.value)) return;
    const name = this.full(m[1]);
    const t = this.table(name, st);
    Object.assign(t, { known: true, file: st.file, line: st.line });
    this.log(`table:${name}`, true, st);
    const from = into.findIndex((x) => x.type === 'word' && x.value === 'from');
    this.copy(name, st, [...head, ...(from === -1 ? [] : into.slice(from))], t);
  }

  copy(name, st, query, table, names = []) {
    const c = { name, table, file: st.file, line: st.line, names, ...this.query(query, st) };
    this.copies.set(name, c);
    if (table) this.fillCopy(c);
    return c;
  }

  // A copy whose own name is not in the files.
  leaveCopy(query, st, how) {
    this.unresolved.push({ kind: 'copy', adds: false, names: null, copy: this.query(query, st), file: st.file, line: st.line, how });
  }

  // What a query takes from where: its items, the names behind FROM and JOIN, and
  // whether it gives totals instead of the rows themselves.
  query(tokens, st) {
    const { code } = new st.constructor(tokens, st.file, st.lineOf);
    const sources = [...code.matchAll(re('\\b(?:from|join|table) (?:only |lateral )?((?:@N(?: (?:as )?[\\w$]+)? , )*@N)', 'g'))].flatMap((m) => m[1].split(' , ').map((x) => x.split(' ')[0]));
    let list = tokens;
    while (list[0]?.value === '(' && list[0].type === 'mark') list = list.slice(1);
    if (list[0]?.value === 'table') return { sources, items: [{ star: true, of: null }], direct: sources, aliases: new Map(), totals: false };
    const at = lastSelect(list);
    const ends = ['where', 'group', 'order', 'limit', 'union', 'having'];
    const [head, behind = []] = split(list.slice(at + 1), 'from');
    const select = split(head, ...ends)[0];
    if (select[0]?.value === 'distinct') select.splice(0, select[1]?.value === 'on' ? select.findIndex((x) => x.value === ')') + 1 : 1);
    const from = split(behind, ...ends)[0];
    const rest = from.length ? new st.constructor(from, st.file, st.lineOf).code : '';
    const aliases = new Map();
    for (const m of ` , ${rest}`.matchAll(re('(?:,|\\bjoin) (?:only |lateral )?(@N)(?: (?:as )?(?!(?:on|join|left|right|inner|cross|full|natural|using|where)\\b)([\\w$]+))?(?= |$)', 'g'))) aliases.set(m[2] || bare(m[1]), m[1]);
    const items = split(select, ',').filter((x) => x.length).map((item) => {
      if (item.at(-1).value === '*' && (item.length === 1 || item.at(-2).value === '.')) return { star: true, of: item.length === 1 ? null : item[0].value };
      const [expression, name] = unnamed(item);
      const plain = split(expression, '::')[0];
      const column = plain.length === 1 || (plain.length % 2 && plain.every((x, i) => i % 2 === 0 || x.value === '.')) ? plain.at(-1) : null;
      return { name: name || column?.value || plain[0]?.value, column: column?.type === 'string' ? null : column?.value, words: expression.filter((x) => x.type !== 'string').map((x) => x.value) };
    });
    const totals = / group by /.test(code) || items.every((x) => !x.star && /^(?:count|sum|avg|min|max)$/.test(x.words[0]));
    return { sources, items, direct: [...aliases.values()], aliases, totals };
  }

  // The columns of a table that a query filled. `vague`: its columns come from a
  // subquery, a view or a table that is not here.
  fillCopy(c) {
    const { table: t } = c;
    c.vague = false;
    let i = 0;
    const add = (name, type) => {
      const own = c.names[i++] || name;
      if (own && !c.filled) t.columns.set(own, type);
    };
    const known = (name) => this.find(this.tables, name);
    for (const item of c.items) {
      if (!item.star) {
        const from = item.column && c.direct.map(known).find((x) => x?.columns.has(item.column));
        add(item.name, from ? from.columns.get(item.column).split(' ')[0] : 'unknown');
        continue;
      }
      const list = item.of ? [c.aliases.get(item.of) || item.of] : c.direct;
      for (const name of list) {
        const from = known(name);
        if (!from?.columns.size) c.vague = true;
        else for (const [k, type] of from.columns) add(k, type.replace(/ (?:primary key|references|unique|generated|default|check)\b.*$/, ''));
      }
    }
    // Later statements may drop or rename a column: do not put it back.
    if (!c.vague) c.filled = true;
  }

  // The tables behind the sources of a copy, through views and other copies.
  origins(names, seen = new Set()) {
    return names.flatMap((n) => {
      const t = this.find(this.tables, n);
      const key = t?.name || [...this.views.keys()].find((k) => this.views.get(k) === this.find(this.views, n));
      if (!key || seen.has(key)) return [];
      seen.add(key);
      const c = this.copies.get(key);
      const view = !t && !c && this.views.get(key);
      const next = c ? c.sources : view ? this.query(view.tokens.slice(view.tokens.findIndex((x) => x.type === 'word' && x.value === 'as') + 1), view).sources : [];
      return [...(t ? [t] : []), ...this.origins(next, seen)];
    });
  }

  // Nobody but the owner reads it, and a REVOKE says so.
  closed(name) {
    const grants = this.tables.get(name)?.grants || this.viewGrants.get(name) || new Map();
    const from = this.revoked.get(name);
    return !!from && (!this.defaultGrants || from.some((r) => r !== 'public')) && ![...grants].some(([role, p]) => p.size && role !== 'postgres');
  }

  // RENAME COLUMN reaches the partitions, constraints, indexes and policies too.
  renameColumn(t, from, to) {
    for (const child of t.children) if (this.tables.has(child)) this.renameColumn(this.tables.get(child), from, to);
    if (!t.columns.has(from)) return;
    t.columns = new Map([...t.columns].map(([k, v]) => [k === from ? to : k, v]));
    const swap = (x) => x && x.replace(new RegExp(`(^|[ .(])${from.replace(/[$]/g, '\\$&')}(?=[ ),]|$)`, 'g'), (all, before) => before + to);
    for (const c of t.constraints) Object.assign(c, { columns: c.columns.map(swap), code: swap(c.code) });
    for (const i of this.indexes.values()) if (i.table === t.name) Object.assign(i, { columns: i.columns.map(swap), where: swap(i.where) });
    for (const p of t.policies.values()) Object.assign(p, { using: swap(p.using), check: swap(p.check) });
  }

  // One column or table constraint, from CREATE TABLE or ALTER TABLE ADD.
  element(t, code, text, st) {
    const like = re('^like (@N)').exec(code);
    if (like) {
      for (const [k, v] of this.table(like[1], st).columns) t.columns.set(k, v);
      return;
    }
    const named = re('^constraint (@N) ').exec(code);
    const from = named ? named[0].length : 0;
    const kind = /^(primary key|unique|check|foreign key|exclude)\b/.exec(code.slice(from))?.[1];
    if (kind) {
      const open = code.indexOf('(', from);
      const end = open === -1 ? -1 : closing(code, open);
      const item = { name: named?.[1] || null, kind, code: code.slice(from), text: text.slice(from), file: st.file, line: st.line };
      item.columns = end === -1 ? [] : parts(code, open + 1, end).map(([a, b]) => code.slice(a, b));
      item.to = re(' references (@N)').exec(code)?.[1];
      t.constraints.push(item);
      if (item.name) this.log(`constraint:${t.name}.${item.name}`, true, st);
      return;
    }
    const col = re('^(@N) (.+)$').exec(code);
    if (!col) return;
    t.columns.set(col[1], col[2]);
    const to = re(' references (@N)').exec(code)?.[1];
    if (to) t.constraints.push({ name: null, kind: 'foreign key', code, text, columns: [col[1]], to, file: st.file, line: st.line });
    if (/ (?:unique|primary key)\b/.test(code)) t.constraints.push({ name: null, kind: 'unique', code, text, columns: [col[1]], file: st.file, line: st.line });
  }

  alterTable(st) {
    const { code, text } = st;
    const m = re('^alter (?:foreign )?table (?:if exists )?(?:only )?(@N)(?: \\*)? ').exec(code);
    if (!m || / all in tablespace /.test(code)) return;
    const t = this.table(m[1], st);
    for (const [a, b] of parts(code, m[0].length, code.length)) {
      const act = code.slice(a, b);
      let x;
      if ((x = /^(enable|disable) row level security$/.exec(act))) {
        t.rls = x[1] === 'enable';
        this.log(`rls:${t.name}`, t.rls, st);
      } else if ((x = /^(no )?force row level security$/.exec(act))) {
        t.force = !x[1];
        this.log(`force:${t.name}`, t.force, st);
      } else if ((x = re('^(enable|disable) (?:(replica|always) )?(trigger|rule) (@N)$').exec(act))) {
        if (x[3] === 'rule') continue;
        // ENABLE REPLICA fires only while replicating: off for everyday work.
        const on = x[1] === 'enable' && x[2] !== 'replica';
        for (const trg of t.triggers.values()) {
          if (!['all', 'user'].includes(x[4]) && trg.name !== x[4]) continue;
          trg.enabled = on;
          this.log(`trigger:${t.name}.${trg.name}`, on, st);
        }
        if (!t.triggers.size && !on) this.log(`trigger:${t.name}`, false, st);
      } else if ((x = re('^attach partition (@N)').exec(act))) {
        const child = this.table(x[1], st);
        t.children.add(child.name);
        child.parent = t.name;
      } else if ((x = re('^detach partition (@N)').exec(act))) t.children.delete(this.table(x[1], st).name);
      else if (/^set \(/.test(act)) (t.storage ||= []).push({ file: st.file, line: st.lineAt(a), code: act });
      else if ((x = re('^drop constraint (?:if exists )?(@N)').exec(act))) this.dropConstraint(t, x[1], st);
      else if ((x = re('^drop (?:column )?(?:if exists )?(@N)').exec(act))) this.dropColumn(t, x[1], st);
      else if ((x = re('^rename (?:column )?(@N) to (@N)$').exec(act))) this.renameColumn(t, x[1], x[2]);
      else if ((x = re('^rename to (@N)$').exec(act))) {
        this.tables.delete(t.name);
        t.name = `${schemaOf(t.name)}.${bare(x[1])}`;
        this.tables.set(t.name, t);
      } else if ((x = /^add (?:column )?(?:if not exists )?/.exec(act))) {
        this.element(t, act.slice(x[0].length), text.slice(a + x[0].length, b), st);
      }
    }
  }

  // PostgreSQL drops the constraints and indexes over a column together with it.
  dropColumn(t, name, st) {
    t.columns.delete(name);
    const uses = (c) => c === name || c.startsWith(`${name} `);
    for (const c of t.constraints.filter((x) => x.columns.some(uses))) {
      t.constraints.splice(t.constraints.indexOf(c), 1);
      (t.removed ||= []).push({ ...c, by: { file: st.file, line: st.line } });
      if (c.name) this.log(`constraint:${t.name}.${c.name}`, false, st);
    }
    for (const i of [...this.indexes.values()].filter((x) => x.table === t.name && x.columns.some(uses))) {
      this.indexes.delete(i.name);
      this.log(`index:${i.name}`, false, st);
    }
  }

  dropConstraint(t, name, st) {
    let i = t.constraints.findIndex((c) => c.name === name);
    if (i === -1) {
      // PostgreSQL names an unnamed one after its kind: table_columns_excl.
      const kind = { excl: 'exclude', key: 'unique', fkey: 'foreign key', pkey: 'primary key', check: 'check' }[/_([a-z]+)\d*$/.exec(name)?.[1]];
      i = t.constraints.findIndex((c) => !c.name && c.kind === kind);
    }
    if (i !== -1) (t.removed ||= []).push({ ...t.constraints.splice(i, 1)[0], by: { file: st.file, line: st.line } });
    this.log(`constraint:${t.name}.${name}`, false, st);
  }

  createIndex(st) {
    const { code } = st;
    const m = re('^create (unique )?index (?:concurrently )?(?:if not exists )?(?:(@N) )?on (only )?(@N) (?:using (\\w+) )?\\(').exec(code);
    if (!m) return;
    const t = this.table(m[4], st);
    const open = m[0].length - 1;
    const end = closing(code, open);
    const name = `${schemaOf(t.name)}.${bare(m[2] || `index_at_${st.file}_${st.line}`)}`;
    this.indexes.set(name, {
      name, unique: !!m[1], only: !!m[3], table: t.name, attached: new Set(), file: st.file, line: st.line,
      columns: parts(code, open + 1, end).map(([a, b]) => code.slice(a, b)),
      where: / where (.*)$/.exec(st.text.slice(end))?.[1] || '',
    });
    this.log(`index:${name}`, true, st);
  }

  createTrigger(st) {
    const m = re('^create (?:or replace )?(?:constraint )?trigger (@N) (before|after|instead of) (.+?) on (@N) (.*?)execute (?:function|procedure) (@N)').exec(st.code);
    if (!m) return;
    const t = this.table(m[4], st);
    const trg = {
      name: m[1], timing: m[2], events: new Set(m[3].split(' or ').map((e) => e.trim())), row: /for (?:each )?row/.test(m[5]),
      when: /(?:^| )when \(/.test(m[5]), fn: m[6], enabled: true, file: st.file, line: st.line,
    };
    t.triggers.set(trg.name, trg);
    this.log(`trigger:${t.name}.${trg.name}`, true, st);
    this.log(`trigger:${t.name}`, true, st);
  }

  policyParts(st, rest) {
    const clause = (word) => {
      const at = st.code.indexOf(` ${word} (`, st.code.length - rest.length - 1);
      if (at === -1) return null;
      const open = at + word.length + 2;
      return st.text.slice(open + 1, closing(st.code, open)).trim();
    };
    return { clause, to: / to (.+?)(?= using \(| with check \(|$)/.exec(rest)?.[1] };
  }

  // ALTER POLICY replaces only what it names.
  alterPolicy(st) {
    const m = re('^alter policy (@N) on (@N)(.*)$').exec(st.code);
    const t = m && this.table(m[2], st);
    const p = t?.policies.get(m[1]);
    if (!p) return;
    const renamed = re('^ rename to (@N)$').exec(m[3]);
    if (renamed) {
      t.policies.delete(p.name);
      p.name = renamed[1];
      t.policies.set(p.name, p);
      return;
    }
    const { clause, to } = this.policyParts(st, m[3]);
    Object.assign(p, { file: st.file, line: st.line });
    if (to) p.roles = to.split(' , ');
    p.using = clause('using') ?? p.using;
    p.check = clause('with check') ?? p.check;
  }

  createPolicy(st) {
    const m = re('^create policy (@N) on (@N)(.*)$').exec(st.code);
    if (!m) return;
    const t = this.table(m[2], st);
    const { clause, to } = this.policyParts(st, m[3]);
    t.policies.set(m[1], {
      name: m[1], command: / for (all|select|insert|update|delete)\b/.exec(m[3])?.[1] || 'all',
      restrictive: / as restrictive\b/.test(m[3]), roles: to ? to.split(' , ') : ['public'],
      using: clause('using'), check: clause('with check'), file: st.file, line: st.line,
    });
    this.log(`policy:${t.name}`, true, st);
  }

  createFunction(st) {
    const { code } = st;
    const m = re('^create (or replace )?(?:function|procedure) (@N) \\(').exec(code);
    if (!m) return;
    const open = m[0].length - 1;
    const end = closing(code, open);
    if (end === -1) return;
    const args = parts(code, open + 1, end).map(([a, b]) => argType(code.slice(a, b))).filter(Boolean);
    const name = this.full(m[2]);
    const rest = code.slice(end);
    const at = / set search_path (?:=|to) | set search_path from current/.exec(rest);
    const now = {
      name, args, anyArgs: false, stub: false, file: st.file, line: st.line, st, params: code.slice(open + 1, end).trim(),
      returns: re(' returns (?:setof )?(@N)').exec(rest)?.[1] || '', definer: / security definer\b/.test(rest),
      path: !at ? null : at[0].endsWith('current') ? 'current' : searchPath(st, end + at.index + at[0].length), bodies: st.bodies,
    };
    const list = this.functions.get(name) || [];
    const old = list.find((f) => f.args.join() === args.join()) || list.find((f) => f.stub && (f.anyArgs || sameArgs(f.args, args)));
    if (old) {
      if (old.stub) {
        now.definer ||= old.definer;
        now.path ??= old.path;
      } else {
        // REPLACE keeps the privileges and drops attributes that are not repeated.
        if (old.definer && now.definer && old.path && !now.path) this.log(`path:${name}`, false, st);
      }
      Object.assign(old, now);
    } else {
      now.public = this.publicExecute;
      list.push(now);
      this.functions.set(name, list);
    }
    if (now.path) this.log(`path:${name}`, true, st);
    if (/partition of\b/i.test(st.bodies.map((b) => b.text).join('\n'))) {
      this.makers.add(bare(name));
      const names = st.bodies.flatMap((b) => b.statements).flatMap((s) => s.strings());
      if (!this.markChildren(names)) this.leave({ kind: 'partition', adds: true, names: null }, st, 'a function');
    }
  }

  alterFunction(st, name) {
    const open = st.code.indexOf('(');
    const end = open === -1 ? -1 : closing(st.code, open);
    const head = end === -1 ? name : st.code.slice(st.code.indexOf(name), end + 1);
    const f = this.stub(this.signatures(head)[0] || { name, args: null }, st);
    const rest = st.code.slice(end === -1 ? st.code.indexOf(name) + name.length : end + 1);
    const base = st.code.length - rest.length;
    if (/ security definer\b/.test(rest)) f.definer = true;
    if (/ security invoker\b/.test(rest)) f.definer = false;
    const at = / set search_path (?:=|to) | set search_path from current/.exec(rest);
    if (at) {
      f.path = at[0].endsWith('current') ? 'current' : searchPath(st, base + at.index + at[0].length);
      this.log(`path:${f.name}`, true, st);
    }
    if (/ reset (?:search_path|all)\b/.test(rest)) {
      f.path = null;
      this.log(`path:${f.name}`, false, st);
    }
  }

  setRole(m, st) {
    const r = this.role(m[3]);
    const word = (w) => new RegExp(` ${w}\\b`).test(m[4]);
    if (word('login') || (m[1] === 'create' && m[2] === 'user' && !word('nologin'))) r.login = true;
    else if (word('nologin') || m[1] === 'create') r.login = false;
    for (const [on, off] of [['bypassrls', 'nobypassrls'], ['superuser', 'nosuperuser']]) {
      if (!word(on) && !word(off)) continue;
      const set = word(on) && !word(off);
      r[on === 'bypassrls' ? 'bypass' : 'superuser'] = set;
      if (on === 'bypassrls') {
        r.at = { file: st.file, line: st.line };
        this.log(`bypass:${r.name}`, !set, st);
      }
    }
  }

  privileges(st) {
    const m = /^(grant|revoke) (?:grant option for )?(.+?) on (.+?) (?:to|from) (.+?)(?: with grant option| granted by .*| cascade| restrict)?$/.exec(st.code);
    if (!m) return;
    const [, verb, privs, object, who] = m;
    const roles = who.split(' , ').map((r) => r.replace(/^group /, ''));
    const all = /^all (tables|functions|procedures|routines) in schema (.+)$/.exec(object);
    const kind = /^(function|procedure|routine) (.+)$/.exec(object);
    if (kind || (all && all[1] !== 'tables')) {
      if (!roles.includes('public') || !/^(?:execute|all(?: privileges)?)$/.test(privs)) return;
      const list = kind ? this.signatures(kind[2]).map((s) => this.stub(s, st))
        : [...this.functions.values()].flat().filter((f) => all[2].split(' , ').includes(schemaOf(f.name)));
      for (const f of list) {
        f.public = verb === 'grant';
        this.log(`public:${f.name}(${f.args.join()})`, !f.public, st);
      }
      return;
    }
    if (/^(?:schema|database|sequence|all sequences|type|domain|language|parameter|tablespace|foreign|large)\b/.test(object)) return;
    const names = all ? [] : object.replace(/^table /, '').split(' , ');
    const views = [...this.views].filter(([k, v]) => (all ? all[2].split(' , ').includes(schemaOf(k)) : names.some((n) => this.find(this.views, n) === v)));
    const list = [...views.map(([k]) => {
      if (!this.viewGrants.has(k)) this.viewGrants.set(k, new Map());
      return { name: k, grants: this.viewGrants.get(k) };
    }), ...(all ? [...this.tables.values()].filter((t) => all[2].split(' , ').includes(schemaOf(t.name)))
      : names.filter((n) => !this.find(this.views, n)).map((n) => this.table(n, st)))];
    const words = privs.replace(/ \( [^)]*\)/g, '').split(' , ').map((p) => p.replace(' privileges', ''));
    for (const t of list) {
      if (verb === 'revoke' && (words.includes('all') || words.includes('select'))) this.revoked.set(t.name, [...(this.revoked.get(t.name) || []), ...roles]);
      for (const r of roles) {
        const has = t.grants.get(r) || new Set();
        for (const w of words) {
          if (verb === 'grant') for (const p of w === 'all' ? ['select', 'insert', 'update', 'delete', 'truncate'] : [w]) has.add(p);
          else if (w === 'all') has.clear();
          else has.delete(w);
        }
        t.grants.set(r, has);
      }
    }
  }

  drop(st) {
    const m = /^drop (table|foreign table|view|materialized view|index|function|procedure|routine|schema|trigger|policy) (?:concurrently )?(?:if exists )?(.+?)(?: cascade| restrict)?$/.exec(st.code);
    if (!m) return;
    const [, kind, rest] = m;
    const on = re('^(@N) on (@N)$').exec(rest);
    if (kind === 'trigger' && on) {
      const t = this.find(this.tables, on[2]);
      t?.triggers.delete(on[1]);
      this.log(`trigger:${t?.name || this.full(on[2])}.${on[1]}`, false, st);
      if (!t?.triggers.size) this.log(`trigger:${t?.name || this.full(on[2])}`, false, st);
    } else if (kind === 'policy' && on) {
      const t = this.find(this.tables, on[2]);
      t?.policies.delete(on[1]);
      this.log(`policy:${t?.name || this.full(on[2])}`, false, st);
    } else if (kind.endsWith('table')) {
      for (const n of rest.split(' , ')) {
        const t = this.find(this.tables, n);
        this.log(`table:${t?.name || this.full(n)}`, false, st);
        if (!t) continue;
        this.tables.delete(t.name);
        for (const p of this.tables.values()) p.children.delete(t.name);
      }
    } else if (kind.endsWith('view') || kind === 'index') {
      const map = kind === 'index' ? this.indexes : this.views;
      for (const n of rest.split(' , ')) {
        const hit = this.find(map, n);
        const key = hit ? [...map.keys()].find((k) => map.get(k) === hit) : this.full(n);
        map.delete(key);
        this.log(`${kind === 'index' ? 'index' : 'view'}:${key}`, false, st);
      }
    } else if (kind === 'schema') {
      for (const s of rest.split(' , ')) {
        for (const [prefix, map] of [['table', this.tables], ['index', this.indexes], ['view', this.views], ['function', this.functions]]) {
          for (const key of [...map.keys()].filter((k) => schemaOf(k) === s)) {
            map.delete(key);
            this.log(`${prefix}:${key}`, false, st);
          }
        }
      }
    } else if (/^(?:function|procedure|routine)$/.test(kind)) {
      for (const sig of this.signatures(rest)) {
        const f = this.fn(sig.name, sig.args);
        if (!f) continue;
        if (/ cascade$/.test(st.code)) {
          for (const t of this.tables.values()) {
            for (const trg of [...t.triggers.values()].filter((x) => this.fn(x.fn) === f)) {
              t.triggers.delete(trg.name);
              this.log(`trigger:${t.name}.${trg.name}`, false, st);
              if (!t.triggers.size) this.log(`trigger:${t.name}`, false, st);
            }
          }
        }
        const list = this.functions.get(f.name);
        list.splice(list.indexOf(f), 1);
        if (!list.length) this.functions.delete(f.name);
      }
    }
  }

  // --- programs (DO blocks) and dynamic SQL --------------------------------
  markChildren(names) {
    let hit = false;
    const parents = names.flatMap((n) => [n, .../\bpartition\s+of\s+([\w.]+)/i.exec(n)?.slice(1) || []]);
    for (const t of this.tables.values()) {
      if (!t.partitioned || !parents.some((n) => n === t.name || n === bare(t.name))) continue;
      t.children.add('(created by a script)');
      hit = true;
    }
    return hit;
  }

  call(st) {
    const partman = /\bcreate_parent \(/.test(st.code);
    if (partman || (this.makers.size && [...this.makers].some((f) => st.code.includes(`${f} (`)))) this.markChildren(st.strings());
    if (REMOTE.test(st.code)) {
      for (const sql of st.strings()) if (PROTECTS.test(sql)) for (const x of readSql(sql, st.file, st.line - 1).statements) this.possible(x, 'a command given to another session');
    }
    if (!this.functions.size) return;
    for (const m of st.code.matchAll(re('(@N) \\(', 'g'))) {
      const list = (this.find(this.functions, m[1]) || []).filter((f) => this.changes(f));
      if (!list.length) continue;
      const open = m.index + m[0].length - 1;
      const args = split(st.between(open + 1, closing(st.code, open)), ',').filter((a) => a.length);
      const fits = list.filter((f) => f.args.length === args.length);
      for (const f of fits.length ? fits : list) this.invoke(f, args, st);
    }
  }

  // Does a function that is called change a protection, itself or through another?
  changes(f, seen = new Set()) {
    if (seen.has(f)) return false;
    seen.add(f);
    return (f.bodies || []).some((b) => /\bexecute\b/i.test(b.text) || PROTECTS.test(b.text) || (/\b(?:call|perform|select)\b/i.test(b.text) && b.statements.some((x) =>
      [...x.code.matchAll(re('(@N) \\(', 'g'))].some((m) => (this.find(this.functions, m[1]) || []).some((g) => this.changes(g, seen))))));
  }

  // Follow the body of a function that a script calls, with the values it gives.
  invoke(f, args, st) {
    if (this.running.includes(f) || this.running.length > 8) return;
    const { variables, path: before, uncertain } = this;
    const own = new Map();
    const head = f.st.between(f.st.code.indexOf('(') + 1, closing(f.st.code, f.st.code.indexOf('(')));
    split(head, ',').filter((p) => p.length && p[0].value !== 'out').forEach((p, i) => {
      const [name] = ['in', 'inout', 'variadic'].includes(p[0].value) && p.length > 2 ? p.slice(1) : p;
      const named = args.find((a) => a[0].value === name.value && ['=>', ':='].includes(a[1]?.value));
      const at = split(p, 'default', '=');
      const given = named ? named.slice(2) : args[i]?.[1]?.value === '=>' ? null : args[i];
      const value = given ? texts(given, variables) : at[1] ? texts(at[1], new Map()) : null;
      if (!value) return;
      own.set(name.value, value);
      own.set(`$${i + 1}`, value);
    });
    this.variables = own;
    this.running.push(f);
    for (const b of f.bodies) {
      if (/ language sql\b/.test(f.st.code)) for (const x of b.statements) this.apply(x);
      else if (/ language (?!plpgsql\b)/.test(f.st.code)) this.leave({ kind: 'any', adds: false, names: null }, st, 'a function in another language');
      else this.program(b.statements, `${f.st.text.slice(0, f.st.code.indexOf(' returns '))} ${st.text}`);
    }
    this.running.pop();
    Object.assign(this, { variables, path: before, uncertain });
  }

  // SELECT ... \gexec: every value of the result is a statement.
  gexec(st) {
    const text = (tokens) => (tokens.length ? new st.constructor(tokens, st.file, st.lineOf).text : '');
    for (const query of split(st.tokens, 'union')) {
      const from = lastSelect(query);
      if (from === -1) {
        const strings = query.filter((t) => t.type === 'string');
        if (strings.length) this.generate({ list: strings.map((t) => t.value), every: true, from: '' }, st, [], '');
        else this.generate({ list: ['%s'], every: true, from: '' }, st, [text(query)], '');
        continue;
      }
      const [list, ...rest] = split(query.slice(from + 1), 'from', 'where', 'order', 'group', 'limit');
      const after = text(query.slice(from + 1 + list.length)) || (from ? text(query.slice(0, from)) : '');
      const where = this.uncertain;
      // One fixed statement with a WHERE runs or does not run.
      this.uncertain ||= query.slice(from + 1 + list.length)[0]?.value === 'where' && rest.length > 0;
      for (const item of split(list, ',')) this.generate(texts(unnamed(item)[0], this.variables), st, [after], '');
      this.uncertain = where;
    }
  }

  // A DO block or the body of a function that is called, with what the variables
  // of the program hold: a command is often written into one before it is run.
  program(statements, given = '') {
    const outer = this.variables;
    const { uncertain } = this;
    this.inside++;
    this.variables = new Map(outer);
    const loops = [];
    const branches = [];
    let handler = false;
    let declared = given;
    let started = false;
    const top = (code, from, word) => {
      let depth = 0;
      for (let i = from; i < code.length; i++) {
        if (code[i] === '(') depth++;
        else if (code[i] === ')') depth--;
        else if (!depth && code.startsWith(word, i)) return i;
      }
      return -1;
    };
    const next = () => {
      const b = branches.at(-1);
      b.ends.push(this.variables);
      this.variables = new Map(b.before);
    };
    const join = () => {
      const b = branches.pop();
      b.ends.push(this.variables);
      if (!b.otherwise) b.ends.push(b.before);
      const all = new Map();
      for (const name of new Set(b.ends.flatMap((v) => [...v.keys()]))) {
        const seen = [...new Set(b.ends.map((v) => v.get(name)))];
        all.set(name, seen.length === 1 ? seen[0] : { list: [...new Set(seen.flatMap((v) => v?.list || ['%s']))], every: false, from: seen.map((v) => v?.from || '').join(' ') });
      }
      this.variables = all;
    };
    for (const st of statements) {
      if (!started && !/(?:^| )begin(?: |$)/.test(st.code)) {
        declared += ` ${st.text}`;
        const tokens = st.tokens[0].value === 'declare' ? st.tokens.slice(1) : st.tokens;
        const [, value] = split(tokens, ':=', 'default', '=');
        if (value) this.variables.set(tokens[0].value, texts(value, this.variables));
        continue;
      }
      started = true;
      let at = 0;
      for (;;) {
        const rest = st.code.slice(at);
        let m;
        if ((m = /^(?:begin|else|declare|exception|loop)(?: |$)/.exec(rest))) {
          if (m[0].startsWith('loop')) loops.push('');
          else if (m[0].startsWith('exception')) handler = true;
          else if (m[0].startsWith('else') && branches.length) {
            next();
            branches.at(-1).otherwise = true;
          }
          at += m[0].length;
        } else if ((m = /^(?:if|elsif|elseif|when|case) /.exec(rest))) {
          const then = top(st.code, at, ' then ');
          if (then === -1) break;
          if (/^(?:if|case)/.test(m[0])) branches.push({ before: new Map(this.variables), ends: [], otherwise: false });
          else if (branches.length) next();
          at = then + 6;
        } else if (/^(?:for|foreach|while) /.test(rest)) {
          const loop = top(st.code, at, ' loop ');
          if (loop === -1) break;
          loops.push(st.text.slice(at, loop));
          this.runs(st.between(at, loop), st.text.slice(at, loop));
          at = loop + 6;
        } else if (/^end loop/.test(rest)) {
          loops.pop();
          break;
        } else if (/^end (?:if|case)/.test(rest)) {
          if (branches.length) join();
          break;
        } else {
          if (/^end(?: |$)/.test(rest)) handler = false;
          break;
        }
        if (at >= st.code.length) break;
      }
      const skip = st.starts.findIndex((x) => x >= at);
      if (skip === -1) continue;
      const inner = skip ? new st.constructor(st.tokens.slice(skip), st.file, st.lineOf) : st;
      this.uncertain = uncertain || handler || branches.length > 0;
      this.assign(inner);
      if (/^execute /.test(inner.code)) this.dynamic(inner, loops, declared);
      else this.apply(inner);
    }
    this.inside--;
    this.uncertain = uncertain;
    this.variables = outer;
  }

  // FOR name IN SELECT ... and FOREACH name IN ARRAY ...: what the loop variable holds.
  runs(tokens, text) {
    const at = tokens.findIndex((t) => t.value === 'in' && t.type === 'word');
    if (at === -1) return;
    const names = split(tokens.slice(1, at), ',').map((n) => n.map((t) => t.value).join(''));
    for (const key of [...this.variables.keys()]) if (names.some((n) => key === n || key.startsWith(`${n}.`))) this.variables.delete(key);
    if (tokens[0].value === 'foreach') {
      const value = texts(tokens.slice(at + 2), this.variables);
      const list = value.list.flatMap((v) => (/^\{.*\}$/s.test(v) ? v.slice(1, -1).split(',') : [v]));
      this.variables.set(names[0], { list, every: value.every, from: value.from });
      return;
    }
    let query = tokens.slice(at + 1);
    if (query[0]?.value === '(') query = query.slice(1);
    const select = lastSelect(query);
    if (select !== -1) this.columns(split(query.slice(query[select + 1]?.value === 'distinct' ? select + 2 : select + 1), 'from', 'where', 'order', 'limit', 'union')[0], names, text);
  }

  // SELECT list -> variables: r.name for a record, or one variable for each column.
  columns(list, names, from) {
    split(list, ',').forEach((item, i) => {
      if (!item.length) return;
      const [expression, name] = unnamed(item);
      const value = { ...texts(expression, this.variables), from };
      if (names[i] && (names.length > 1 || i === 0)) this.variables.set(names[i], value);
      if (names.length === 1) this.variables.set(`${names[0]}.${name || (expression.length < 4 ? expression.at(-1).value : expression[0].value)}`, value);
    });
  }

  // name := expression, and SELECT expression INTO name.
  assign(st) {
    const { tokens } = st;
    const dot = tokens[1]?.value === '.' ? 3 : 1;
    if ([':=', '='].includes(tokens[dot]?.value)) {
      this.variables.set(tokens.slice(0, dot).map((t) => t.value).join(''), texts(tokens.slice(dot + 1), this.variables));
    } else if (tokens[0].value === 'select' && / into /.test(st.code)) {
      const from = split(tokens.slice(1), 'from', 'where')[0];
      const [list, into] = split(from, 'into');
      const target = into || split(tokens, 'into')[1] || [];
      const names = split(split(target[0]?.value === 'strict' ? target.slice(1) : target, 'from', 'where')[0], ',').map((n) => n.map((t) => t.value).join(''));
      this.columns(list, names, st.text);
    }
  }

  dynamic(st, loops, declared) {
    const expression = split(st.tokens.slice(1), 'using', 'into')[0];
    this.generate(texts(expression, this.variables), st, loops, declared);
  }

  // Statements that a script puts together and runs.
  generate(value, st, loops, declared) {
    const { uncertain } = this;
    if (!value.every && value.list.length > 1) this.uncertain = true;
    for (const template of new Set(value.list)) this.command(template, value.from, st, loops, declared);
    this.uncertain = uncertain;
  }

  command(given, from, st, loops, declared) {
    const template = given.replace(/^\s*(?:\/\*.*?\*\/\s*)+/s, '');
    const how = 'SQL put together at run time';
    const give = (sql) => {
      for (const x of readSql(sql, st.file, st.line - 1).statements) {
        if (this.effects(x).some((e) => e.unread && e.kind !== 'policies')) this.possible(x, how);
        else this.apply(x);
      }
    };
    const blind = /^\s*(?:(?:alter|create|drop)\s+)?%[IsL]/i.test(template);
    if (blind || OPEN_ACT.test(template)) {
      // The command itself is unknown. The texts around it may tell what it is about.
      const near = /^\s*%/.test(template) ? [...new Set([st.text, from, ...loops].join(' ').match(/'[^']+'/g) || [])].map((x) => x.slice(1, -1)).filter((x) => /^\s*(?:alter|create|drop|grant|revoke)\s+\w+\s+\S/i.test(x)) : [];
      for (const sql of near.filter((x) => PROTECTS.test(x))) for (const x of readSql(fill(sql), st.file, st.line - 1).statements) this.possible(x, how);
      const table = blind ? null : readSql(fill(template)).statements[0]?.code.split(' ').find((w, i) => i > 1 && !['if', 'exists', 'only'].includes(w));
      const known = table && !table.includes(BLANK) && this.find(this.tables, table);
      if (!near.length) this.leave({ kind: 'any', adds: false, names: known ? [known.name] : null, table: !blind }, st, how);
      return;
    }
    const copies = COPIES.test(template);
    if (!PROTECTS.test(template) && !copies) return;
    if (copies || !HOLE.test(template)) {
      give(copies ? fill(template) : template);
      return;
    }
    if (/partition of\b/i.test(template)) {
      const fixed = re('partition of (@N)(?: |$)').exec(readSql(template.replace(/%[IsL]/g, 'unknown_name')).statements[0]?.code || '')?.[1];
      const names = [...loops, declared, from, st.text].join(' ').match(/'[^']+'/g)?.map((x) => x.slice(1, -1)) || [];
      if (!this.markChildren([fixed || '', ...names])) this.leave({ kind: 'partition', adds: true, names: null }, st, how);
      return;
    }
    const slot = /\b(on|table(?:\s+if\s+exists)?(?:\s+only)?)\s+((?:%[Is]|[\w"]+)\.%[Is]|%[Is](?:\.%[Is])?)(?![\w.])/i;
    if (!slot.test(template) || /\bon\s+%[Is]\s+(?:function|procedure|routine)/i.test(template)) {
      give(fill(template));
      return;
    }
    const targets = this.targets([...loops, from], declared);
    if (!targets) {
      give(fill(template));
      return;
    }
    const { uncertain } = this;
    if (!targets.sure) this.uncertain = true;
    for (const t of targets) give(fill(template.replace(slot, (all, word) => `${word} ${t.name}`)));
    this.uncertain = uncertain;
  }

  // The default partition of a parent. One that a script made is not in the
  // files; it stands with the columns and the protection of its parent.
  defaultOf(parent) {
    const name = `${parent.name}_default`;
    if (!this.tables.has(name)) {
      this.tables.set(name, {
        ...parent, name, partitioned: null, parent: parent.name, children: new Set(), constraints: [],
        columns: new Map(parent.columns), policies: new Map(parent.policies), triggers: new Map(parent.triggers), grants: new Map(),
      });
    }
    return this.tables.get(name);
  }

  // Which tables does a loop run over? Only what the loop itself says. `sure` is
  // false when it also has a condition that is not followed here.
  targets(loops, declared) {
    let text = loops.join(' ');
    if (!/'/.test(text)) text += ` ${declared}`;
    const patterns = [];
    text = text.replace(/([\w.]+) (not )?like '([^']*)'/g, (all, column, no, pattern) => {
      const regex = new RegExp(`^${pattern.replace(/\\([_%])|[.*+?^${}()|[\]\\]/g, (x, plain) => plain || `\\${x}`).replace(/%/g, '.*').replace(/_/g, '.')}$`);
      if (/schema|nsp/.test(column)) patterns.push((t) => regex.test(schemaOf(t.name)) === !no);
      else patterns.push((t) => regex.test(bare(t.name)) === !no);
      return 'true';
    });
    const not = [...text.matchAll(/(?:<>|!=|not in \() ?((?:'[^']*'(?: , )?)+)/g)].map((m) => m[1]).join(' ');
    const list = (x) => (x.match(/'[^']+'/g) || []).map((y) => y.slice(1, -1));
    const except = new Set(list(not));
    const strings = list(text).filter((x) => !except.has(x));
    const column = /(?:attname|column_name) = '([^']+)'/.exec(text)?.[1];
    const all = [...this.tables.values()].filter((t) => !except.has(bare(t.name)) && !except.has(schemaOf(t.name)) && patterns.every((p) => p(t)));
    const schemas = new Set(strings.filter((x) => x !== column && [...this.tables.values()].some((t) => schemaOf(t.name) === x)));
    const secured = /\brelrowsecurity\b/.test(text) && !/\bnot (?:\w+\.)?relrowsecurity\b|\brelrowsecurity (?:=|is) /.test(text);
    const inSchema = all.filter((t) => (!schemas.size || schemas.has(schemaOf(t.name))) && (!secured || t.rls));
    const give = (found) => Object.assign(found, { sure: !/\bexists \(|\bilike\b|\bsimilar to\b| !?~\*? |\bor\b|\blimit\b/.test(text) });
    if (column) return give(inSchema.filter((t) => t.columns.has(column)));
    const named = all.filter((t) => strings.some((x) => x === t.name || x === bare(t.name)));
    if (named.length) return give(/\bpartdefid\b/.test(text) ? named.map((t) => this.defaultOf(t)) : named);
    if ((schemas.size || patterns.length) && /pg_class|pg_tables|information_schema.tables|pg_stat/.test(text)) return give(inSchema);
    return null;
  }
}

module.exports = { BLANK, Schema, bare, mayBeBack, schemaOf, wayBack };
