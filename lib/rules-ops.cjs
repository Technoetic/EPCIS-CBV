'use strict';

// The controls that are judged from configuration files and program code.
// Settings are read as name and value (the last one wins, as in PostgreSQL),
// pg_hba records by position and YAML by its section, not as words in a text.

const path = require('node:path');
const { YES, NO, envPairs, findPasswords, hits, isPgConf, isTestSettings, lineOf, readConf, readHba, readHbaLine, readYaml, stripHashComments } = require('./config.cjs');
const { parameterProblem } = require('./rules-sql.cjs');

const under = (entry, ...path) => path.every((p, i) => entry.path[entry.path.length - path.length + i] === p);
const cut = (s) => s.replace(/\s+/g, ' ').trim().slice(0, 140);
const some = (list) => list.slice(0, 5).join(', ') + (list.length > 5 ? ` and ${list.length - 5} more` : '');
const EXPORTER = /postgres(?:ql)?[_-]exporter/i;

// The files that an include line of postgresql.conf reads; none when they are
// not part of the project. An absolute path is looked for by its end, and next to
// the file that names it (conf.d stands there on Debian).
function includeTargets(files, from, { name, value }) {
  const { join, dirname, basename } = path.posix;
  const target = value.replace(/\\/g, '/').replace(/\/+$/, '');
  const absolute = /^(?:[A-Za-z]:)?\//.test(target);
  const near = join(dirname(from), absolute ? basename(target) : target);
  const end = target.replace(/^[A-Za-z]:/, '');
  const pick = (of) => {
    const exact = absolute ? files.filter((f) => `/${of(f)}`.endsWith(end)) : [];
    return exact.length ? exact : files.filter((f) => of(f) === near);
  };
  if (name !== 'include_dir') return pick((f) => f.path).slice(0, 1);
  // PostgreSQL reads the *.conf files of the folder in the order of their names.
  const inside = pick((f) => dirname(f.path));
  const folder = inside.length ? dirname(inside[0].path) : null;
  return inside.filter((f) => dirname(f.path) === folder && f.path.endsWith('.conf') && !basename(f.path).startsWith('.'))
    .sort((a, b) => (basename(a.path) < basename(b.path) ? -1 : 1));
}

// The settings of one postgresql.conf with its includes, in the order in which the
// server reads them.
function followIncludes(files, root, gaps) {
  const read = new Set();
  const expand = (f, depth) => {
    read.add(f.path);
    return readConf(f.text).flatMap((e) => {
      if (!/^include(?:_dir|_if_exists)?$/.test(e.name)) return [{ ...e, file: f.path, set: root.path }];
      const targets = includeTargets(files, f.path, e);
      if (!targets.length || depth > 10) gaps.push({ file: f.path, line: e.line, raw: e.raw });
      return targets.filter((t) => !read.has(t.path) && depth <= 10).flatMap((t) => expand(t, depth + 1));
    });
  };
  return { settings: expand(root, 0), read };
}

// Parts of patroni.yml that the rules below judge. Everything else in the file
// (logins, tags, the watchdog) may be written in any way.
const PATRONI_PARTS = new Set(['bootstrap', 'dcs', 'postgresql', 'parameters', 'pg_hba', 'initdb', 'basebackup']);
function patroniGaps(entries) {
  return entries.filter((e) => {
    const full = e.key === null || e.key === '<<' ? e.path : [...e.path, e.key];
    const other = full.findIndex((k) => !PATRONI_PARTS.has(k));
    if (other !== -1 && full[other - 1] !== 'parameters') return false;
    return e.unread || (/^(?:pg_hba|parameters)$/.test(e.key) && e.value && !e.flow);
  });
}

// Settings of PostgreSQL inside other YAML: a file kept in a ConfigMap, the values of a
// Helm chart, the section of an operator (CloudNativePG, Zalando, Crunchy).
const HBA_TEXT = /pg_hba|^pgHba(?:Configuration)?$|^hba$/i;
const METHOD = /^(?:trust|reject|scram-sha-256|md5|password|peer|cert|ident|gss|sspi|ldap|radius|pam|bsd|oauth)$/;
// Access rules under any name: every line is one.
function onlyRules(text) {
  const lines = stripHashComments(text).split('\n').filter((l) => l.trim());
  const rules = readHba(text);
  return rules.length > 0 && rules.length === lines.length && rules.every((r) => r.type === 'include' || METHOD.test(r.method));
}
const CONF_TEXT = /^(?:postgresql)?(?:extended)?Conf(?:iguration)?$/i;
const AN_INNER_FILE = /\.ya?ml$|^SPILO_CONFIGURATION$/i;
function settingsInYaml(f, entries, out, moved = 0, depth = 0) {
  const lists = new Map();
  const named = /postgres|pg_?hba|timescale/i.test(`${f.path}\n${f.text}`);
  const lost = (e, what) => out.lost.push({ file: f.path, line: e.line + moved, text: `${what} in a form that this check does not read (an alias, a template or one text)` });
  for (const e of entries) {
    const line = e.line + moved;
    const parent = e.path.at(-1);
    // The text of a file: a block (|), or one line with \n in it.
    const text = e.block ? e.value : e.quoted && /\\n/.test(e.value) ? e.value.replace(/\\n/g, '\n') : e.value;
    const at = (n) => (e.block ? line + n : line);
    if (e.block && onlyRules(text)) out.hba.push({ file: f.path, managed: false, entries: readHba(text).map((r) => ({ ...r, line: at(r.line) })) });
    else if (e.key !== null && !e.flow && HBA_TEXT.test(e.key) && !/file|path|secret|name|mode|enabled/i.test(e.key) && e.value) {
      if (e.unread || /\{\{/.test(text)) lost(e, `${e.key}: the access rules are written`);
      else if (e.block || e.quoted || readHbaLine(text, 1)) out.hba.push({ file: f.path, managed: false, entries: readHba(text).map((r) => ({ ...r, line: at(r.line) })) });
    } else if (parent === 'pg_hba' || parent === 'pgHba') {
      const id = e.path.join('\n');
      if (!lists.has(id)) lists.set(id, { file: f.path, managed: false, entries: [] });
      lists.get(id).entries.push((e.key === null && !e.unread && readHbaLine(e.value, line)) || { type: 'unread', line, raw: e.key || e.value });
    } else if (e.key !== null && (under(e, 'postgresql', 'parameters') || (parent === 'postgresql.conf' && !e.block))) {
      if (e.unread && /^(?:ssl|password_encryption|<<)$/.test(e.key)) lost(e, `${e.key}: the setting is written`);
      else if (!e.unread && !e.flow) out.settings.push({ name: e.key.toLowerCase(), value: e.value, line, file: f.path, set: `${f.path}:${line}` });
    } else if ((e.key === 'parameters' && parent === 'postgresql') || e.key === 'postgresql.conf' || (e.key !== null && /\.conf$/i.test(e.key)) || (e.key === 'content' && e.block) || (CONF_TEXT.test(e.key || '') && e.value && named)) {
      if (e.flow || !e.value) continue;
      if (e.unread) {
        if (/^(?:parameters|postgresql\.conf)$/.test(e.key)) lost(e, `${e.key}: the settings are written`);
        continue;
      }
      if (e.key === 'parameters') {
        lost(e, 'parameters: the settings are written');
        continue;
      }
      // A key such as tls.conf says little: then every line has to be a setting.
      const short = CONF_TEXT.test(e.key) || !/postgres/i.test(e.key);
      if (short && !isPgConf({ path: `${named ? 'conf.d' : 'x'}/${e.key}`, text })) continue;
      if (/^\s*(?:(?:ssl|password_encryption|hba_file|include\w*)\b.*\{\{|\{\{-?\s*(?:include|tpl|toYaml|\.))/m.test(text)) lost(e, `${e.key}: some settings are written`);
      for (const s of readConf(text)) out.settings.push({ ...s, line: at(s.line), file: f.path, set: `${f.path}:${line}`, include: /^include/.test(s.name) });
    } else if (e.block && depth < 3 && AN_INNER_FILE.test(e.key || '') && /pg_hba|parameters|\.conf/.test(text)) {
      settingsInYaml(f, readYaml(text), out, line, depth + 1);
    }
  }
  out.hba.push(...lists.values());
}

// postgres -c name=value in a command. Only what T03 judges, and the files it names.
function commandLine(f) {
  const text = stripHashComments(f.text);
  if (!/postgres|timescale|\bpg_ctl\b/i.test(text)) return [];
  const gap = '(?:["\',\\s\\\\]|-(?=\\s)){0,80}';
  const pair = '(ssl|password[_-]encryption|hba[_-]file|config[_-]file)\\s*=\\s*(?:\\\\?["\'])?([^\\s"\',\\]\\\\]+)';
  const argument = '(?:-[A-Za-z]\\b|--?[\\w-]+(?:=[^\\s"\',\\]]+)?|[\\w.]+=[^\\s"\',\\]]+|/[\\w./-]+)';
  return [...hits(text, new RegExp(`(?<![\\w-])-c${gap}${pair}`, 'gi')), ...hits(text, new RegExp(`\\bpostgres(?:${gap}${argument}){0,40}?${gap}\\s["']?--${pair}`, 'gi'))]
    .map((h) => ({ name: h.match[1].toLowerCase().replace(/-/g, '_'), value: h.match[2], file: f.path, line: lineOf(text, h.match.index + h.match[0].lastIndexOf(h.match[1])), raw: h.snippet }));
}

// Everything the rules below share, read once.
function readOps({ files, schema }) {
  const of = (...kinds) => files.filter((f) => kinds.includes(f.kind));
  const yaml = new Map();
  const tree = (f) => {
    if (!yaml.has(f.path)) yaml.set(f.path, readYaml(f.text));
    return yaml.get(f.path);
  };
  const patroni = files.filter((f) => f.kind === 'patroni' || (f.kind === 'yaml' && /^(?:bootstrap|postgresql):/m.test(f.text) && /^(?:scope|bootstrap):/m.test(f.text)));
  const own = files.filter((f) => ['docker', 'yaml', 'shell', 'systemd'].includes(f.kind) && !isTestSettings(f.path));
  const flags = own.flatMap(commandLine);
  const base = (p) => path.posix.basename(p.replace(/\\/g, '/'));
  const started = new Set(flags.filter((s) => s.name === 'config_file').map((s) => base(s.value)));
  const conf = of('pg_conf').filter((f) => isPgConf(f) || started.has(base(f.path)));
  const inner = { settings: [], hba: [], lost: [] };
  for (const f of own) {
    if (['docker', 'yaml'].includes(f.kind) && !patroni.includes(f) && /pg_?hba|\bhba\b|postgresql|\.conf\b|Configuration\b|\bcontent:\s*[|>]|^\s*host(?:no)?(?:ssl)?\s+\S+\s+\S+\s+\S/im.test(f.text)) settingsInYaml(f, tree(f), inner);
  }
  const hidden = patroni.flatMap((f) => patroniGaps(tree(f)).map((e) => ({ file: f.path, line: e.line, parts: [...e.path, e.key], text: `${e.key ?? e.path.at(-1) ?? 'the file'} is written in a form of YAML that this check does not read` })));

  // Server settings: { name, value, file, line, from }
  const settings = [];
  // A file that another one includes is judged there, where a later line may win.
  const includes = [];
  const reads = conf.map((f) => ({ f, ...followIncludes(files, f, []) }));
  const included = new Set(reads.flatMap(({ f, read }) => [...read].filter((p) => p !== f.path)));
  const covered = new Set();
  for (const { f } of [...reads.filter((r) => !included.has(r.f.path)), ...reads.filter((r) => included.has(r.f.path))]) {
    if (covered.has(f.path)) continue;
    const r = followIncludes(files, f, includes);
    for (const p of r.read) covered.add(p);
    settings.push(...r.settings);
  }
  for (const f of patroni) {
    for (const e of tree(f)) if (e.key && !e.unread && !e.flow && under(e, 'postgresql', 'parameters')) settings.push({ name: e.key.toLowerCase(), value: e.value, line: e.line, file: f.path, set: `${f.path}#${e.path[0]}` });
  }
  for (const s of inner.settings) {
    if (s.include) includes.push({ file: s.file, line: s.line, raw: s.raw });
    else settings.push(s);
  }
  for (const st of schema.statements) {
    const m = /^alter system set (\w+) (?:=|to) (.+)$/.exec(st.text);
    if (m) settings.push({ name: m[1], value: m[2].replace(/^'(.*)'$/, '$1'), file: st.file, line: st.line, set: 'ALTER SYSTEM' });
  }
  const last = new Map();
  for (const s of settings) last.set(`${s.set}\n${s.name}`, s);

  // Access rules, one list per file that a server would load.
  const hba = [];
  // hba_file may name a file that is not called pg_hba.conf.
  const elsewhere = [...last.values(), ...flags].filter((s) => /^(?:hba|config)_file$/.test(s.name) && !/^(?:pg_hba|postgresql)\.conf$/.test(base(s.value)));
  const rulesAt = new Set(elsewhere.filter((s) => s.name === 'hba_file').map((s) => base(s.value)));
  for (const f of files) if (f.kind === 'pg_hba' || rulesAt.has(base(f.path))) hba.push({ file: f.path, entries: readHba(f.text), managed: true });
  for (const s of elsewhere) {
    if (!files.some((f) => base(f.path) === base(s.value))) inner.lost.push({ file: s.file, line: s.line, text: `${s.name} = ${cut(s.value)}: this file is not among the files that were read` });
  }
  hba.push(...inner.hba);
  for (const f of patroni) {
    for (const section of ['postgresql', 'bootstrap']) {
      const entries = tree(f).filter((e) => e.path.at(-1) === 'pg_hba' && e.path[0] === section && (e.key || e.value))
        .map((e) => (e.key === null && !e.unread && readHbaLine(e.value, e.line)) || { type: 'unread', line: e.line, raw: e.key || e.value });
      if (entries.length) hba.push({ file: f.path, entries, managed: section === 'postgresql' });
    }
  }
  for (const f of [...of('shell', 'docker'), ...own.filter((x) => x.kind === 'yaml' && !patroni.includes(x))]) {
    const entries = f.text.split(/\r?\n/).map((l, i) => (/pg_hba/.test(l) && !/^\s*#/.test(l) ? readHbaLine(/\b(host(?:ssl|nossl)?\s+[^"'\\]+)/.exec(l)?.[1] || '', i + 1) : null)).filter((e) => e?.method);
    if (entries.length) hba.push({ file: f.path, entries, managed: false });
  }
  return { of, tree, patroni, conf, settings: [...last.values()], flags, hba, includes, hidden, lost: inner.lost };
}

// --- T01, T02, T03: server settings and access ----------------------------------
function transport({ name, value, file, line }, note) {
  if (name === 'password_encryption' && !/^scram-sha-256$/i.test(value)) note.finding('T03', file, line, `password_encryption = ${cut(value)} is deprecated; use scram-sha-256`);
  if (name === 'ssl' && NO.test(value)) note.finding('T03', file, line, 'ssl = off disables transport encryption');
}

function serverSettings({ ops, note }) {
  const files = new Set(ops.settings.map((s) => s.file));
  if (files.size) {
    note.pass('T01', `Read ${ops.settings.length} server setting(s)`);
    note.pass('T02', `Read ${ops.settings.length} server setting(s) from ${files.size} file(s)`);
    note.pass('T03', `Read TLS and password settings from ${files.size} file(s)`);
  } else note.absent('T02', 'no postgresql.conf, patroni.yml or ALTER SYSTEM');
  for (const s of ops.settings) {
    const at = [s.file, s.line];
    const wrong = parameterProblem(s.name);
    if (wrong) note.finding('T01', ...at, wrong);
    if (/^(?:statement|lock|transaction)_timeout$/.test(s.name) && !/^0\s*(?:ms|s|min|h|d)?$/.test(s.value)) {
      note.finding('T02', ...at, `Global timeout affects DBA/migration sessions; move to ALTER ROLE ... SET: ${s.name} = ${cut(s.value)}`);
    }
    if (s.name === 'jit' && YES.test(s.value)) note.finding('T02', ...at, 'jit = on can introduce compilation stalls on partitioned OLTP queries; set jit = off');
    if (s.name === 'timezone' && !/^(?:UTC|Etc\/UTC|GMT|Etc\/GMT|UCT|Etc\/UCT|Zulu|Etc\/Zulu|Universal|Etc\/Universal|\+?00(?::00)?|0)$/i.test(s.value)) {
      note.finding('T02', ...at, `Non-UTC server timezone risks DST aggregation drift: timezone = ${cut(s.value)}`);
    }
    transport(s, note);
  }
  for (const s of ops.flags) {
    note.pass('T03', `${s.file}: settings in the command line read`);
    transport(s, note);
  }
  for (const g of ops.lost) note.unsure('T03', g.text, g.file, g.line);
  for (const g of ops.includes) {
    for (const id of ['T01', 'T02', 'T03']) note.unsure(id, `${cut(g.raw)}: the included settings are not among the files that were read`, g.file, g.line);
  }
  for (const g of ops.hidden) {
    if (g.parts.includes('initdb') || g.parts.includes('basebackup')) continue;
    for (const id of ['T02', 'T03']) note.unsure(id, g.text, g.file, g.line);
  }
  if (files.size && !ops.settings.some((s) => s.name === 'jit')) note.unsure('T02', 'jit is not set in the files read, and PostgreSQL switches it on by default', [...files][0], 1);
}

function accessRules({ ops, files, note }) {
  let rules = 0;
  const inTests = new Set();
  for (const { file, entries } of ops.hba) {
    for (const e of entries) {
      const at = [file, e.line];
      if (e.type === 'include') {
        note.unsure('T03', `${cut(e.raw)}: included access rules are not followed`, ...at);
        continue;
      }
      if (e.type === 'unread') {
        note.unsure('T03', `access rule not understood: ${cut(e.raw)}`, ...at);
        continue;
      }
      rules++;
      if (e.method === 'reject') continue;
      const weak = /^(?:md5|trust|password)$/.test(e.method);
      if (weak) note.finding('T03', ...at, `Weak pg_hba auth method (require scram-sha-256/peer): ${cut(e.raw)}`);
      else if (!METHOD.test(e.method)) note.unsure('T03', `access rule not understood: ${cut(e.raw)}`, ...at);
      if (e.everyone) note.finding('T03', ...at, `Overly broad network CIDR in pg_hba.conf: ${cut(e.raw)}`);
      if (/^host(?:nossl)?$/.test(e.type) && (!e.loopback || weak)) note.finding('T03', ...at, `Unencrypted host rule in pg_hba.conf; require hostssl: ${cut(e.raw)}`);
    }
  }
  for (const f of files.filter((x) => ['docker', 'yaml', 'shell', 'systemd'].includes(x.kind))) {
    const set = hits(stripHashComments(f.text), /\bPOSTGRES_HOST_AUTH_METHOD["']?\s*[:=]\s*["']?(\w[\w-]*)/g).map((h) => ({ line: h.line, value: h.match[1] }));
    if (f.kind !== 'shell' && f.kind !== 'systemd') set.push(...envPairs(ops.tree(f)).filter((p) => p.name === 'POSTGRES_HOST_AUTH_METHOD'));
    for (const { line, value } of set) {
      rules++;
      if (isTestSettings(f.path)) {
        if (/^(?:trust|md5|password)$/.test(value)) inTests.add(f.path);
        continue;
      }
      if (/^(?:trust|md5|password)$/.test(value)) note.finding('T03', f.path, line, `POSTGRES_HOST_AUTH_METHOD = ${value} opens the database to every host; use scram-sha-256`);
    }
  }
  if (inTests.size) note.pass('T03', `POSTGRES_HOST_AUTH_METHOD in test or example files not reported: ${some([...inTests])}`);
  if (rules) note.pass('T03', `Read ${rules} access rule(s)`);
  else note.absent('T03', 'no pg_hba rules and no server settings');
}

// --- T04 ---------------------------------------------------------------------
function hostSetup({ ops, files, note }) {
  const services = files.filter((f) => ['systemd', 'docker', 'shell'].includes(f.kind) && EXPORTER.test(stripHashComments(f.text)));
  let seen = 0;
  const local = services.filter((f) => {
    const text = stripHashComments(f.text);
    const host = /(?:--datasource\.uri[=\s]+|DATA_SOURCE_(?:URI|NAME)["']?\s*[:=]\s*)["']?(?:postgres(?:ql)?:\/\/)?(?:[^@\s"']*@)?(?:host=)?([\w.\-[\]:]+?)(?::\d+)?(?:[/?\s"']|$)/.exec(text)?.[1];
    return !host || /^(?:127\.|localhost$|\[?::1\]?$|x$)/.test(host);
  });
  if (local.length) {
    seen++;
    const lists = ops.hba.filter((h) => h.managed);
    if (!lists.length) note.unsure('T04', 'postgres_exporter runs on the database host, but no access rules were read', local[0].path, 1);
    for (const { file, entries } of lists) {
      let answer = 'missing';
      for (const e of entries) {
        if (e.type === 'include' || e.type === 'unread') answer = 'unknown';
        if (!['host', 'hostssl'].includes(e.type) || !(e.loopback || e.everyone)) continue;
        if (!e.users.some((u) => /^all$|export|monitor|metric|prom|telemetr|stat/i.test(u.replace(/"/g, '')))) continue;
        answer = e.method === 'reject' ? e : 'ok';
        break;
      }
      if (answer === 'missing') note.finding('T04', file, 1, 'postgres_exporter service detected without 127.0.0.1/32 hostssl rule in pg_hba.conf');
      else if (answer === 'unknown') note.unsure('T04', 'the rule for postgres_exporter may stand in an included file', file, 1);
      else if (answer !== 'ok') note.finding('T04', file, answer.line, 'An earlier reject rule shuts out postgres_exporter on 127.0.0.1');
    }
  }
  for (const f of files.filter((x) => ['shell', 'fstab', 'systemd', 'docker', 'yaml'].includes(x.kind))) {
    const text = stripHashComments(f.text);
    if (f.kind === 'fstab' || /\bmount\b.*\bxfs\b|\bmkfs\.xfs\b|shared_memory_size_in_huge_pages/.test(text)) seen++;
    for (const h of hits(text, /\bnobarrier\b/g)) {
      seen++;
      note.finding('T04', f.path, h.line, 'XFS nobarrier option was removed in Linux 4.19 and risks corruption');
    }
    for (const h of hits(text, /\bpostgres\b[^\n]*\s-D\s*(\S+)[^\n]*-C\s+shared_memory_size_in_huge_pages/g)) {
      if (!h.match[1].includes('/etc/')) note.finding('T04', f.path, h.line, 'Use SHOW shared_memory_size_in_huge_pages on running server or /etc/postgresql/17/main when stopped');
    }
  }
  if (seen) note.pass('T04', 'Compared exporter access, mount options and HugePages commands');
  else note.absent('T04', 'no local postgres_exporter, mount option or HugePages command');
}

// --- T13, T14, T15: program code -------------------------------------------------
const DRIVER = /\b(?:psycopg2?|asyncpg|pg8000|sqlalchemy)\b|\brequire\(\s*['"](?:pg|postgres|pg-promise)['"]\s*\)|\bfrom\s+['"](?:pg|postgres|pg-promise)['"]/;

// Java, C#, Go and others are searched for passwords and locks only.
const OTHER_DRIVER = /jdbc:postgresql|org\.postgresql|\bNpgsql\b|\bjackc\/pgx|\blib\/pq\b|\bpg_p?connect\s*\(|pgsql:|\bPG\.connect\b|tokio_postgres/;

function unreadLanguages({ code, note }) {
  const other = code.filter((f) => f.kind === 'other_code' && OTHER_DRIVER.test(f.code));
  if (!other.length) return;
  const names = other.slice(0, 3).map((f) => f.path).join(', ') + (other.length > 3 ? ` and ${other.length - 3} more` : '');
  for (const id of ['T13', 'T15']) note.unsure(id, `${names}: connects to PostgreSQL in a language this check does not read (only Python and JavaScript/TypeScript)`, other[0].path, 1);
}

function plantContext({ code, schema, note }) {
  const context = schema.statements.some((s) => /^create policy /.test(s.code) || s.owner) && [...schema.tables.values()].some((t) => [...t.policies.values()].some((p) => /current_setting/.test(p.using || '')));
  let seen = 0;
  for (const f of code) {
    // psycopg2 writes the values into the text before it sends it.
    const client = /\bpsycopg2\b/.test(f.code) && !/\b(?:psycopg|asyncpg)\b/.test(f.code);
    for (const h of hits(f.code, /\bset\s+(?:local\s+|session\s+)?\w+\.\w+\s*(?:=|\bto\b)\s*(?:%s|%\(\w+\)s|\$\d+|\?|:\w+)/gi)) {
      seen++;
      if (client && /^set\s+local\b/i.test(h.match[0])) note.pass('T13', `${f.path}: the plant is bound to the transaction with SET LOCAL (psycopg2 fills in the value itself)`);
      else if (client) note.finding('T13', f.path, h.line, "SET without LOCAL keeps the plant for the whole session, so the next user of a pooled connection inherits it; use set_config('app.plant_id', %s, true)");
      else note.finding('T13', f.path, h.line, "Parameterized SET LOCAL fails in psycopg 3/pg (42601); use SELECT set_config('app.plant_id', %s, true)");
    }
    for (const h of hits(f.code, /\bset\s+(?:local\s+|session\s+)\w+\.\w+\s*(?:=|\bto\b)\s*(?:\{|\$\{|['"]\s*(?:\+|%|\.format))/gi)) {
      seen++;
      note.unsure('T13', 'a value is pasted into SET as text; whether it is checked first cannot be read', f.path, h.line);
    }
    for (const h of hits(f.code, /\bset_config\(\s*\\?['"]\w+\.\w+\\?['"]\s*,((?:[^()]|\([^()]*\))*?),\s*(\w+)\s*\)/gi)) {
      seen++;
      if (/^false$/i.test(h.match[2])) note.finding('T13', f.path, h.line, 'set_config(..., false) keeps the plant for the whole session, so the next user of a pooled connection inherits it; use true');
      else if (/^true$/i.test(h.match[2])) note.pass('T13', `${f.path}: the plant is bound to the transaction with set_config(..., true)`);
      else note.unsure('T13', 'the third argument of set_config is not a constant', f.path, h.line);
    }
  }
  if (seen) return;
  const writer = code.find((f) => f.kind !== 'other_code' && DRIVER.test(f.code) && /\b(?:insert\s+into|copy\s+\w|update\s+\w+[\w.]*\s+set)\b/i.test(f.code));
  note.absent('T13', 'no program code that sets a plant for row level security');
  if (writer && context) note.unsure('T13', `${writer.path} writes to PostgreSQL and the policies need a plant, but no set_config was found`, writer.path, 1);
}

function edgeBuffer({ code, note }) {
  let seen = 0;
  for (const f of code.filter((x) => x.kind === 'python' && /\bsqlite3\b/.test(x.code))) {
    const direct = /\bfrom\s+sqlite3\s+import\b[^\n]*\bconnect\b/.test(f.code);
    const name = /\bimport\s+sqlite3\s+as\s+(\w+)/.exec(f.code)?.[1] || 'sqlite3';
    const calls = hits(f.code, direct ? /(?<![\w.])connect\s*\(([^\n]*)/g : new RegExp(`\\b${name}\\.connect\\s*\\(([^\\n]*)`, 'g')).filter((h) => !/:memory:|mode=ro\b/.test(h.match[1]));
    if (!calls.length) continue;
    const reads = /\bselect\b/i.test(f.code) && !/\b(?:insert|update|delete|replace|create)\s+(?:or\s+\w+\s+)?(?:into|table|from|\w+\s+set)\b/i.test(f.code) && !/\bbegin\b/i.test(f.code);
    if (reads) continue;
    seen++;
    const line = calls[0].line;
    if (!/\bjournal_mode\s*=\s*['"]?WAL\b/i.test(f.code)) note.finding('T14', f.path, line, 'Edge SQLite buffer missing PRAGMA journal_mode = WAL');
    const wait = /\bbusy_timeout\s*=\s*(\S)/i.exec(f.code);
    const own = calls.some((h) => /\btimeout\s*=\s*(?:0*[1-9]|0*\.\d*[1-9]|[A-Za-z_])/.test(h.match[1]));
    if (!own && (!wait || wait[1] === '0')) note.finding('T14', f.path, line, 'Edge SQLite buffer missing PRAGMA busy_timeout (risks immediate SQLITE_BUSY)');
    if (!/\bBEGIN\s+IMMEDIATE\b/i.test(f.code)) note.finding('T14', f.path, line, 'Edge SQLite buffer missing BEGIN IMMEDIATE write transaction');
    if (!/\bmakedirs\s*\(|\.mkdir\s*\(/.test(f.code)) note.finding('T14', f.path, line, 'Edge SQLite buffer does not auto-create parent directory before sqlite3.connect()');
  }
  const other = code.find((f) => /\baiosqlite\b|\bbetter-sqlite3\b|\bnode:sqlite\b|\bsqlite:\/\/\/|require\(\s*['"]sqlite3?['"]\s*\)|\bfrom\s+['"]sqlite3?['"]/.test(f.code));
  if (other) note.unsure('T14', `${other.path}: a SQLite client this check does not read (only the sqlite3 module of Python)`, other.path, 1);
  if (seen) note.pass('T14', `Read ${seen} SQLite edge buffer worker(s)`);
  else note.absent('T14', 'no Python program that writes a local SQLite buffer');
}

// The arguments of a call, up to its closing bracket.
function callArguments(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0) return code.slice(open + 1, i);
  }
  return code.slice(open + 1);
}

function connections({ code, files, note }) {
  let seen = 0;
  for (const f of code.filter((x) => x.kind === 'python')) {
    const direct = /\bfrom\s+psycopg2?\s+import\b[^\n]*\bconnect\b/.test(f.code);
    const calls = hits(f.code, direct ? /(?<![\w.])connect\s*\(/g : /\bpsycopg2?\.(?:(?:Async)?Connection\.)?connect\s*\(/g);
    if (!calls.length) continue;
    seen++;
    // Judge every call. A parameter or a second call of the same file that is
    // named connect_timeout does not limit this one.
    const given = calls.map((h) => callArguments(f.code, h.match.index + h.match[0].length - 1));
    const elsewhere = given.reduce((text, args) => (args ? text.replace(args, () => ' ') : text), f.code);
    const inSettings = /\bPGCONNECT_TIMEOUT\b|\bconnect_timeout\s*=\s*[\d{%]|["']connect_timeout["']/.test(elsewhere);
    calls.forEach((h, i) => {
      if (inSettings || /\bconnect_timeout\b/.test(given[i])) return;
      if (/\*\*\w/.test(given[i]) || /\bconnect_timeout\s*=(?!=)/.test(elsewhere)) note.unsure('T15', 'the settings given to psycopg.connect() are not followed, so connect_timeout may be missing', f.path, h.line);
      else note.finding('T15', f.path, h.line, 'psycopg.connect() missing connect_timeout (stalled proxy can freeze flush loop)');
    });
    const copy = /\bCOPY\s+_stg_/i.exec(f.code);
    if (/\bCOPY\s+_stg_meas/i.test(f.code) && /\bINSERT\s+INTO\s+trace\.test_measurements/i.test(f.code) &&
        (!/\btrace\.ingest_receipts\b/i.test(f.code) || !/\bIS\s+DISTINCT\s+FROM\b/i.test(f.code) || !/\bINSERT\s+INTO\s+measurement_conflicts\b/i.test(f.code))) {
      note.finding('T15', f.path, lineOf(f.code, copy.index), 'Measurement retries need cross-partition receipts, content comparison and durable quarantine');
    }
    if (copy && !/\bON\s+CONFLICT[\s\S]*?DO\s+NOTHING\b/i.test(f.code)) note.finding('T15', f.path, lineOf(f.code, copy.index), 'Staging COPY merge missing ON CONFLICT ... DO NOTHING idempotency guard');
  }
  // Pools, SQLAlchemy and the JavaScript drivers take the limit in other ways.
  for (const f of code) {
    const at = f.kind === 'js_ts'
      ? DRIVER.test(f.code) && /\bnew\s+(?:\w+\.)?(?:Pool|Client)\s*\(/.exec(f.code)
      : f.kind === 'python' && /\bpsycopg|\bpostgres/.test(f.code) && /\b(?:\w*ConnectionPool|create_(?:async_)?engine)\s*\(/.exec(f.code);
    if (!at) continue;
    seen++;
    if (!/connect_timeout|connectionTimeoutMillis|PGCONNECT_TIMEOUT/.test(f.code)) note.unsure('T15', 'no connection time limit was seen for this client; whether it is set elsewhere cannot be read', f.path, lineOf(f.code, at.index));
  }
  const kinds = ['python', 'js_ts', 'other_code', 'sql', 'shell', 'yaml', 'docker', 'patroni', 'pgbackrest', 'pgbouncer', 'systemd', 'pg_conf', 'prometheus', 'app_conf'];
  let read = 0;
  let fixtures = 0;
  let alone = 0;
  const [inTests, elsewhere] = [[], []];
  for (const f of files.filter((x) => kinds.includes(x.kind))) {
    const r = findPasswords(f);
    if (r.seen) read++;
    fixtures += r.fixtures;
    alone += r.alone;
    if (r.fixtures) inTests.push(f.path);
    if (r.alone) elsewhere.push(f.path);
    for (const p of r.found) note.finding('T15', f.path, p.line, `Credential written into the file (${p.how}); inject via environment/secret manager`);
  }
  if (!seen && !read) note.absent('T15', 'no psycopg connection and no file that names a password');
  else note.pass('T15', `Read ${seen} PostgreSQL client(s) and ${read} file(s) that name a password`);
  if (fixtures) note.pass('T15', `${fixtures} password(s) in test or example files not reported: ${some(inTests)}`);
  if (alone) note.pass('T15', `${alone} password entries without a database next to them not reported: ${some(elsewhere)}`);
}

// --- T20 ---------------------------------------------------------------------
function pooler({ ops, files, note }) {
  for (const f of ops.of('pgbouncer')) {
    const values = new Map();
    f.text.split(/\r?\n/).forEach((l, i) => {
      const m = /^\s*(%include|[a-z_]+)(?:\s*=\s*|\s+)(.*?)\s*(?:[;#].*)?$/.exec(l);
      if (m) values.set(m[1], { value: m[2].replace(/^'(.*)'$/, '$1'), line: i + 1 });
    });
    const v = (k) => values.get(k)?.value;
    if (!values.size) continue;
    note.pass('T20', `${f.path}: PgBouncer settings read`);
    if (values.has('%include')) note.unsure('T20', '%include: the included PgBouncer file is not followed', f.path, values.get('%include').line);
    const auth = v('auth_type');
    if (/^(?:md5|trust|any|plain)$/i.test(auth || '')) note.finding('T20', f.path, values.get('auth_type').line, `PgBouncer auth_type must be scram-sha-256 (is ${auth})`);
    else if (auth === 'hba') note.unsure('T20', 'auth_type = hba: the access rules of PgBouncer are not followed', f.path, values.get('auth_type').line);
    else if (!auth && values.has('pool_mode') && values.has('listen_addr')) note.unsure('T20', 'auth_type is not set; PgBouncer then uses md5', f.path, 1);
    if (/^transaction$/i.test(v('pool_mode') || '') && v('server_reset_query') && v('server_reset_query_always') !== '1') {
      note.finding('T20', f.path, values.get('server_reset_query').line, 'server_reset_query is ignored in pool_mode = transaction; remove to avoid false security assumptions');
    }
  }
  for (const f of files.filter((x) => ['docker', 'shell', 'yaml'].includes(x.kind))) {
    for (const h of hits(stripHashComments(f.text), /\bpgbouncer(?:_version)?(?:["']?\s*[:=]\s*["']?|[_@-])v?(\d+)\.(\d+)(?:\.(\d+))?/gi)) {
      note.pass('T20', `${f.path}: PgBouncer version read`);
      const [, a, b, c] = h.match.map(Number);
      if (a < 1 || (a === 1 && (b < 26 || (b === 26 && c < 1)))) note.finding('T20', f.path, h.line, `PgBouncer version below 1.26.1 is exposed to CVE-2026-107350: ${h.snippet}`);
      else if (a === 1 && b === 26 && Number.isNaN(c)) note.unsure('T20', `${h.snippet}: 1.26 may be 1.26.0, which is exposed to CVE-2026-107350`, f.path, h.line);
    }
  }
  note.absent('T20', 'no PgBouncer file, version or password lookup function');
}

// --- T21 ---------------------------------------------------------------------
function patroniSetup({ ops, note }) {
  for (const f of ops.patroni) {
    const tree = ops.tree(f);
    note.pass('T21', `${f.path}: TLS, pg_hba and WAL directory checked`);
    // What could not be read may hold the thing that seems to be missing.
    const gaps = ops.hidden.filter((g) => g.file === f.path);
    for (const g of gaps) note.unsure('T21', g.text, g.file, g.line);
    const hides = (...elsewhere) => gaps.some((g) => !g.parts.some((p) => elsewhere.includes(p)));
    const sections = tree.filter((e) => e.key === 'parameters' && e.path.at(-1) === 'postgresql');
    const ssl = tree.filter((e) => e.key === 'ssl' && under(e, 'postgresql', 'parameters'));
    const settingsHidden = hides('pg_hba', 'initdb', 'basebackup');
    if (!sections.length && !settingsHidden) note.unsure('T21', `${f.path} has no postgresql.parameters, so TLS may be set elsewhere`, f.path, 1);
    else if (!ssl.length && !settingsHidden) note.finding('T21', f.path, sections[0].line, 'patroni.yml missing ssl: on inside bootstrap.dcs.postgresql.parameters');
    for (const e of ssl) if (!e.unread && !YES.test(e.value)) note.finding('T21', f.path, e.line, `patroni.yml sets ssl: ${cut(e.value)}; the cluster runs without TLS`);
    const hba = tree.filter((e) => e.key === 'pg_hba');
    const once = hba.find((e) => e.path.length === 1 && e.path[0] === 'bootstrap');
    if (once && !hides('parameters', 'initdb', 'basebackup') && !hba.some((e) => e.path.at(-1) === 'postgresql')) note.finding('T21', f.path, once.line, 'Use postgresql.pg_hba instead of one-shot bootstrap.pg_hba so Patroni continuously manages HBA rules');
    const names = (e) => e.key === 'waldir' || (e.key === null && /^(?:--)?waldir\b/.test(e.value));
    const first = tree.find((e) => names(e) && e.path.includes('initdb'));
    const copy = tree.find((e) => e.key === 'basebackup');
    if (first && !hides('parameters', 'pg_hba') && !tree.some((e) => names(e) && e.path.includes('basebackup'))) {
      if (copy) note.finding('T21', f.path, copy.line, 'patroni.yml initdb sets waldir but basebackup lacks waldir (rebuilt standbys would place WAL inside PGDATA)');
      else note.unsure('T21', 'initdb sets waldir, but there is no basebackup section to compare', f.path, first.line);
    }
  }
  if (!ops.patroni.length) note.absent('T21', 'no Patroni file');
}

// --- T22 ---------------------------------------------------------------------
function backup({ ops, files, note }) {
  for (const f of ops.of('keepalived')) {
    for (const h of hits(stripHashComments(f.text), /\bauth_pass\s+("[^"]*"|'[^']*'|\S+)/g)) {
      const pass = h.match[1].replace(/^(["'])(.*)\1$/, '$2');
      note.pass('T22', `${f.path}: auth_pass length checked`);
      if (pass.length > 8 || /[#!]/.test(pass)) note.finding('T22', f.path, h.line, `Keepalived auth_pass has ${pass.length} characters or contains #/! (silently truncated after 8)`);
    }
  }
  for (const f of ops.of('pgbackrest')) {
    const rows = f.text.split(/\r?\n/).map((l, i) => ({ m: /^\s*([\w-]+)\s*=\s*(.*?)\s*$/.exec(l), line: i + 1 })).filter((r) => r.m).map((r) => ({ key: r.m[1], value: r.m[2], line: r.line }));
    const value = (k) => rows.findLast((r) => r.key === k);
    note.pass('T22', `${f.path}: retention, compression and host split checked`);
    for (const r of rows) {
      if (r.key === 'compress-type' && r.value === 'zstd') note.finding('T22', f.path, r.line, 'pgBackRest uses compress-type=zst (zstd is invalid)');
      const repo = /^(repo\d+)-retention-full$/.exec(r.key)?.[1];
      if (!repo) continue;
      const days = value(`${repo}-retention-full-type`)?.value === 'time';
      if (Number(r.value) < (days ? 28 : 5)) note.finding('T22', f.path, r.line, days ? `${r.key}=${r.value} days is shorter than the 28-day PITR window` : `${r.key} < 5 yields a 21-28 day fluctuating PITR window; set 5 for guaranteed 28 days`);
    }
    if (/^\s*\[global:archive-push\]/m.test(f.text)) {
      const mixed = rows.find((r) => /^pg\d+-host$/.test(r.key));
      if (mixed) note.finding('T22', f.path, mixed.line, 'Do not mix pg1-host (backup repo host stanza) and [global:archive-push] (DB node config) in one pgbackrest.conf');
    }
  }
  for (const f of files.filter((x) => ['pgbackrest', 'shell', 'docker', 'yaml', 'systemd', 'patroni'].includes(x.kind))) {
    const text = stripHashComments(f.text);
    if (f.kind !== 'pgbackrest' && /\bpgbackrest\b[^\n]*\brestore\b/.test(text)) note.pass('T22', `${f.path}: restore command checked`);
    for (const h of hits(text, /--recovery-option(?:=|\s+)["']?archive_mode=off/gi)) note.finding('T22', f.path, h.line, 'Use dedicated pgBackRest restore flag --archive-mode=off instead of --recovery-option="archive_mode=off"');
  }
  note.absent('T22', 'no Keepalived password, pgBackRest file or restore command');
}

// --- T23, T24 ----------------------------------------------------------------
function monitoring({ ops, files, note }) {
  for (const f of files.filter((x) => ['systemd', 'docker', 'yaml', 'shell'].includes(x.kind))) {
    const text = stripHashComments(f.text);
    if (!EXPORTER.test(text)) continue;
    note.pass('T23', `${f.path}: exporter settings read`);
    for (const h of hits(text, /\b(?:PG_EXPORTER_\w+|DATA_SOURCE_URI)\b/g)) note.finding('T23', f.path, h.line, 'Deprecated postgres_exporter env var; switch to --datasource.* / --collector.* CLI flags');
    for (const h of hits(text, /--datasource\.uri(?:=|\s+)["']?postgres(?:ql)?:\/\//gi)) note.finding('T23', f.path, h.line, '--datasource.uri expects host:port/db?params without the postgresql:// scheme prefix');
  }
  note.absent('T23', 'no postgres_exporter service');

  for (const f of ops.of('prometheus', 'yaml')) {
    const text = stripHashComments(f.text);
    if (!/\bpg_\w+/.test(text) || !/\bexpr\s*:/.test(text)) continue;
    const rules = ops.tree(f).filter((e) => e.key === 'expr');
    const lost = ops.tree(f).find((e) => e.unread && (e.key === 'expr' ? /^[*!]/.test(e.value) : /^(?:groups|rules)$/.test(e.key ?? e.path.at(-1))));
    if (lost && rules.length) note.unsure('T24', 'some alert expressions cannot be read (an alias, a template or flow-style YAML)', f.path, lost.line);
    if (!rules.length) {
      note.unsure('T24', `${f.path}: the alert expressions cannot be read (flow-style YAML)`, f.path, 1);
      continue;
    }
    note.pass('T24', `${f.path}: ${rules.length} alert expression(s) read`);
    for (const r of rules) {
      const expr = stripHashComments(r.value);
      if (/\bpg_replication_lag\b/.test(expr)) note.finding('T24', f.path, r.line, 'Use pg_replication_lag_seconds (pg_replication_lag is not emitted by default replication collector)');
      if (!/\bpg_replication_slots_active\b/.test(expr) || !/\bpg_replication_is_replica\b/.test(expr)) continue;
      if (/\bignoring\s*\(/.test(expr)) note.unsure('T24', 'the join uses ignoring(...); whether the remaining labels match cannot be read', f.path, r.line);
      else if (!/\b(?:and|unless)\s+on\s*\([^)]*\binstance\b[^)]*\)/i.test(expr)) note.finding('T24', f.path, r.line, 'Missing on (instance) join between pg_replication_slots_active and pg_replication_is_replica (alert never fires)');
    }
  }
  note.absent('T24', 'no Prometheus rule about PostgreSQL');
}

const RULES = [serverSettings, accessRules, hostSetup, unreadLanguages, plantContext, edgeBuffer, connections, pooler, patroniSetup, backup, monitoring];

module.exports = { RULES, readOps };
