'use strict';

// What the SQL files of a project leave behind when they run in order: tables,
// constraints, indexes, triggers, policies, functions, roles. A later statement
// overrides an earlier one, so a rule asks for the final state and not whether
// a word occurs somewhere. Nothing is executed and nothing is guessed: what
// cannot be followed is kept in `unresolved` and in `doubt()`.

const path = require('node:path');
const { NAME, closing, parts, readSql } = require('./sql.cjs');

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'variant' });
const numbered = /^[A-Za-z]?_?\d/;
// Scripts that take the schema away again are not part of building it.
const REVERSE = /(?:^|[._-])(?:down|rollback|revert|teardown|uninstall|reset|cleanup|drop[_-]?(?:all|schema|tables|db|database))(?:[._-]|$)|^U\d[\w.]*__/i;

const re = (source) => new RegExp(source.replace(/@N/g, NAME));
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

function runOrder(files) {
  const parsed = new Map();
  for (const f of files) parsed.set(f.path, { ...readSql(f.text, f.path), path: f.path });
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
  const notApplied = byPath.filter((p) => !included.has(p) && p.split('/').some((s) => REVERSE.test(s)));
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
  for (const p of installs.length ? [...later, ...rest] : [...rest, ...later]) {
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
  return { steps, known, missing, notApplied, problems: [...parsed.values()].flatMap((f) => f.problems), parsed };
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
    this.roles = new Map();
    this.history = new Map();
    this.unresolved = [];
    this.statements = [];
    this.makers = new Set();
    this.owners = new Set();
    this.publicExecute = true;
    this.defaultPrivileges = 0;
    this.path = null;
    this.order = runOrder(files);
    for (const step of this.order.steps) {
      if (step.session) {
        this.path = null;
        continue;
      }
      for (const st of step.statements) this.apply(st);
    }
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

  log(key, on, st) {
    if (!this.history.has(key)) this.history.set(key, []);
    this.history.get(key).push({ on, file: st.file, line: st.line });
  }

  // A protection counts only if no other file that may run later takes it away.
  doubt(key) {
    const events = this.history.get(key) || [];
    const last = events.at(-1);
    if (!last?.on) return null;
    return events.find((e, i) => !e.on && e.file !== last.file && !this.order.known(e.file, last.file) &&
      !events.slice(i + 1).some((later) => later.on && later.file === e.file)) || null;
  }

  // The statement that took a protection away, for the message.
  undone(key) {
    const last = this.history.get(key)?.at(-1);
    return last && !last.on ? last : null;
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
    else if (/^create policy /.test(code)) this.createPolicy(st);
    else if (/^alter policy /.test(code)) this.alterPolicy(st);
    else if ((m = re('^create (?:or replace )?rule @N as on (update|delete) to (@N)').exec(code))) {
      (this.table(m[2], st).rules ||= []).push(m[1]);
    } else if ((m = re('^create (?:or replace )?(?:temp |temporary )?(?:recursive |materialized )?view (?:if not exists )?(@N)').exec(code))) {
      this.views.set(this.full(m[1]), st);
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
      // PostgreSQL ignores a per-schema REVOKE of the built-in PUBLIC grant.
      if (/ revoke (?:execute|all|all privileges) on (?:functions|routines) from (?:.*, )?public\b/.test(code) && !/ in schema /.test(code)) this.publicExecute = false;
      if (/ grant (?:execute|all|all privileges) on (?:functions|routines) to (?:.*, )?public\b/.test(code)) this.publicExecute = true;
    } else if (/^(?:grant|revoke) /.test(code)) this.privileges(st);
    else if (/^drop /.test(code)) this.drop(st);
    else if (/^do\b/.test(code)) for (const body of st.bodies) this.program(body.statements);
    else if (/^(?:select|call|with|perform) /.test(code)) this.call(st);
  }

  createTable(st) {
    const { code, text } = st;
    const m = re('^create (?:unlogged |foreign )?table (if not exists )?(@N)').exec(code);
    if (!m) return;
    const name = this.full(m[2]);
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
      if (!this.markChildren(names)) this.unresolved.push({ topic: 'partition', file: st.file, line: st.line, sql: '' });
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
    const list = all ? [...this.tables.values()].filter((t) => all[2].split(' , ').includes(schemaOf(t.name)))
      : object.replace(/^table /, '').split(' , ').filter((n) => !this.find(this.views, n)).map((n) => this.table(n, st));
    const words = privs.replace(/ \( [^)]*\)/g, '').split(' , ').map((p) => p.replace(' privileges', ''));
    for (const t of list) {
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
    if (!partman && !(this.makers.size && [...this.makers].some((f) => st.code.includes(`${f} (`)))) return;
    this.markChildren(st.strings());
  }

  program(statements) {
    const loops = [];
    let declared = '';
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
    for (const st of statements) {
      if (!started && !/(?:^| )begin(?: |$)/.test(st.code)) {
        declared += ` ${st.text}`;
        continue;
      }
      started = true;
      let at = 0;
      for (;;) {
        const rest = st.code.slice(at);
        let m;
        if ((m = /^(?:begin|else|declare|exception|loop)(?: |$)/.exec(rest))) {
          if (m[0].startsWith('loop')) loops.push('');
          at += m[0].length;
        } else if (/^(?:if|elsif|elseif|when) /.test(rest)) {
          const then = top(st.code, at, ' then ');
          if (then === -1) break;
          at = then + 6;
        } else if (/^(?:for|foreach|while) /.test(rest)) {
          const loop = top(st.code, at, ' loop ');
          if (loop === -1) break;
          loops.push(st.text.slice(at, loop));
          at = loop + 6;
        } else if (/^end loop/.test(rest)) {
          loops.pop();
          break;
        } else break;
        if (at >= st.code.length) break;
      }
      const skip = st.starts.findIndex((s) => s >= at);
      if (skip === -1) continue;
      const inner = skip ? new st.constructor(st.tokens.slice(skip), st.file, st.lineOf) : st;
      if (/^execute /.test(inner.code)) this.dynamic(inner, loops, declared);
      else this.apply(inner);
    }
  }

  dynamic(st, loops, declared) {
    const tokens = st.tokens.slice(1).filter((t) => t.value !== '(');
    const literal = (t) => t.type === 'string' || t.type === 'body';
    let template = '';
    let args = '';
    if (tokens[0]?.value === 'format' && tokens[1] && literal(tokens[1])) {
      template = tokens[1].value.replace(/%\d+\$/g, '%');
      args = st.text;
    } else {
      // 'ALTER TABLE ' || quote_ident(t) || ' ENABLE ...'
      let gap = false;
      for (const t of tokens) {
        if (t.value === 'using' || t.value === 'into') break;
        if (literal(t)) {
          template += (gap ? '%s' : '') + t.value;
          gap = false;
        } else if (t.value !== '||') gap = true;
      }
      if (gap) template += '%s';
    }
    if (!/row level security|policy|trigger|security definer|search_path|bypassrls|partition|constraint|index|(?:to|from) public/i.test(template)) return;
    const give = (sql) => {
      for (const s of readSql(sql, st.file, st.line - 1).statements) this.apply(s);
    };
    if (!/%[IsL]/.test(template)) {
      give(template);
      return;
    }
    if (/partition of\b/i.test(template)) {
      const fixed = re('partition of (@N)(?: |$)').exec(readSql(template.replace(/%[IsL]/g, 'unknown_name')).statements[0]?.code || '')?.[1];
      const names = [...loops, declared, args].join(' ').match(/'[^']+'/g)?.map((s) => s.slice(1, -1)) || [];
      if (!this.markChildren([fixed || '', ...names])) this.unresolved.push({ topic: 'partition', file: st.file, line: st.line, sql: template });
      return;
    }
    const slot = /\b(on|table(?:\s+if\s+exists)?(?:\s+only)?)\s+((?:%[Is]|[\w"]+)\.%[Is]|%[Is])/i;
    const fill = (sql) => sql.replace(/\bfor\s+%s/i, 'FOR ALL').replace(/%[IsL]/g, 'unknown_name');
    if (!slot.test(template)) {
      give(fill(template));
      return;
    }
    const targets = this.targets(loops, declared);
    if (!targets) {
      this.unresolved.push({ topic: 'dynamic', file: st.file, line: st.line, sql: template });
      return;
    }
    for (const t of targets) give(fill(template.replace(slot, (all, word) => `${word} ${t.name}`)));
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

  // Which tables does a loop run over? Only what the loop itself says.
  targets(loops, declared) {
    let text = loops.join(' ');
    if (!/'/.test(text)) text += ` ${declared}`;
    const not = [...text.matchAll(/(?:<>|!=|not in \(|not like) ?((?:'[^']*'(?: , )?)+)/g)].map((m) => m[1]).join(' ');
    const list = (s) => (s.match(/'[^']+'/g) || []).map((x) => x.slice(1, -1));
    const except = new Set(list(not));
    const strings = list(text).filter((s) => !except.has(s));
    const column = /(?:attname|column_name) = '([^']+)'/.exec(text)?.[1];
    const all = [...this.tables.values()].filter((t) => !except.has(bare(t.name)) && !except.has(schemaOf(t.name)));
    const schemas = new Set(strings.filter((s) => s !== column && all.some((t) => schemaOf(t.name) === s)));
    const secured = /\brelrowsecurity\b/.test(text) && !/\bnot (?:\w+\.)?relrowsecurity\b|\brelrowsecurity (?:=|is) /.test(text);
    const inSchema = all.filter((t) => (!schemas.size || schemas.has(schemaOf(t.name))) && (!secured || t.rls));
    if (column) return inSchema.filter((t) => t.columns.has(column));
    const named = all.filter((t) => strings.some((s) => s === t.name || s === bare(t.name)));
    if (named.length) return /\bpartdefid\b/.test(text) ? named.map((t) => this.defaultOf(t)) : named;
    if (schemas.size && /pg_class|pg_tables|information_schema.tables|pg_stat/.test(text)) return inSchema;
    return null;
  }
}

module.exports = { Schema, bare, schemaOf };
