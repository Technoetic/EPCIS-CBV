'use strict';

// Readers for the files around the database: postgresql.conf, pg_hba.conf, YAML,
// and program code with its comments blanked. All of them keep line numbers.

const YES = /^(?:on|true|yes|1)$/i;
const NO = /^(?:off|false|no|0)$/i;

function stripHashComments(text) {
  return text.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, '')).join('\n');
}

// name = value, name value and name = 'value' are all valid in postgresql.conf.
function readConf(text) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const m = /^\s*([A-Za-z_][\w.]*)\s*(?:=\s*|\s+)(?:'((?:[^']|'')*)'|([^\s#']\S*))\s*(?:#.*)?$/.exec(line);
    if (m) out.push({ name: m[1].toLowerCase(), value: (m[2] ?? m[3]).trim(), line: i + 1, raw: line.trim() });
  });
  return out;
}

const PG_NAMES = /^(?:shared_buffers|listen_addresses|wal_level|work_mem|max_connections|maintenance_work_mem|effective_cache_size|password_encryption|ssl|ssl_\w+|jit|timezone|log_\w+|autovacuum\w*|statement_timeout|lock_timeout|transaction_timeout|idle_in_transaction_session_timeout|shared_preload_libraries|archive_\w+|max_wal_size|min_wal_size|synchronous_commit|hba_file|io_\w+|vacuum_\w+|old_snapshot_threshold|checkpoint_\w+|random_page_cost|superuser_reserved_connections|primary_conninfo|huge_pages)$/;

// Every *.conf used to be read as postgresql.conf, nginx and redis included.
function isPgConf(file) {
  const base = file.path.split('/').pop().toLowerCase();
  if (/postgres/.test(base)) return true;
  return new Set(readConf(file.text).filter((e) => PG_NAMES.test(e.name)).map((e) => e.name)).size >= 2;
}

// One pg_hba record, by position. A database called "trust" is not a method.
function readHbaLine(raw, line) {
  const words = raw.replace(/(^|\s)#.*$/, '').trim().match(/(?:"[^"]*"|[^\s"])+/g);
  if (!words) return null;
  const type = words[0].toLowerCase();
  if (/^include(?:_if_exists|_dir)?$/.test(type)) return { type: 'include', line, raw: raw.trim() };
  if (!/^(?:local|host|hostssl|hostnossl|hostgssenc|hostnogssenc)$/.test(type)) return null;
  const entry = { type, databases: (words[1] || '').split(','), users: (words[2] || '').split(','), line, raw: raw.trim(), address: '', mask: '' };
  let next = 3;
  if (type !== 'local') {
    entry.address = words[next++] || '';
    if (/^[\d.]+$|^[0-9a-f:]+$/i.test(words[next] || '') && /[.:]/.test(words[next])) entry.mask = words[next++];
  }
  entry.method = (words[next] || '').toLowerCase();
  const { address, mask } = entry;
  entry.everyone = /^all$/i.test(address) || /\/0$/.test(address) || /^(?:0\.0\.0\.0|::|0:0:0:0:0:0:0:0)$/.test(mask);
  entry.loopback = type === 'local' || /^(?:127\.\d+\.\d+\.\d+(?:\/(?:8|16|24|32))?|::1(?:\/128)?|localhost|samehost)$/i.test(address);
  return entry;
}

function readHba(text) {
  return text.split(/\r?\n/).map((l, i) => readHbaLine(l, i + 1)).filter(Boolean);
}

const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2');

// Block-style YAML as a flat list: { path, key, value, line }. Enough to know
// under which section a setting stands. Anchors and flow maps are left as text.
function readYaml(text) {
  const out = [];
  const stack = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:#.*)?$|^---/.test(lines[i])) continue;
    let indent = /^ */.exec(lines[i])[0].length;
    let body = lines[i].slice(indent);
    const dash = /^-(?: |$)/.test(body) ? indent : -1;
    while (/^-(?: |$)/.test(body)) {
      const skip = /^-\s*/.exec(body)[0].length;
      indent += skip;
      body = body.slice(skip);
    }
    while (stack.length && (dash >= 0 ? stack.at(-1).indent > dash : stack.at(-1).indent >= indent)) stack.pop();
    const parents = stack.map((s) => s.key);
    const m = /^("[^"]*"|'[^']*'|[^\s:#][^:]*?)\s*:(?:\s+(.*))?$/.exec(body);
    if (!m) {
      if (dash >= 0) out.push({ path: parents, key: null, value: unquote(body.replace(/\s#.*$/, '')), line: i + 1 });
      continue;
    }
    const key = unquote(m[1]);
    let value = (m[2] || '').trim();
    const comment = /^((?:"[^"]*"|'[^']*'|[^"'#]|#(?<!\s#))*)\s#.*$/.exec(value);
    if (comment) value = comment[1];
    const entry = { path: parents, key, value: unquote(value), line: i + 1 };
    if (/^[|>][+-]?\d*$/.test(value)) {
      const block = [];
      while (i + 1 < lines.length && (/^\s*$/.test(lines[i + 1]) || /^ */.exec(lines[i + 1])[0].length > indent)) block.push(lines[++i]);
      entry.value = block.join('\n');
    }
    out.push(entry);
    stack.push({ indent, key });
  }
  return out;
}

// Program text with comments (and Python docstrings) replaced by spaces, so a
// promise in a comment is not taken for code. Strings stay, positions stay.
function codeOnly(text, kind) {
  const python = kind === 'python';
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  let out = '';
  let i = 0;
  let previous = '';
  while (i < text.length) {
    const c = text[i];
    if (python ? c === '#' : c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? text.length : end;
      out += blank(text.slice(i, stop));
      i = stop;
      continue;
    }
    if (!python && c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += blank(text.slice(i, stop));
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || (!python && c === '`')) {
      const mark = python && text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + mark.length;
      while (j < text.length && !text.startsWith(mark, j)) {
        if (mark.length === 1 && mark !== '`' && text[j] === '\n') break;
        j += text[j] === '\\' ? 2 : 1;
      }
      const stop = Math.min(text.length, text.startsWith(mark, j) ? j + mark.length : j);
      const literal = text.slice(i, stop);
      const alone = /^[ \t]*$/.test(text.slice(text.lastIndexOf('\n', i - 1) + 1, i));
      const docstring = mark.length === 3 && alone && !/[(,=+[%{]/.test(previous);
      out += docstring ? blank(literal) : literal;
      previous = c;
      i = stop;
      continue;
    }
    if (!python && c === '/' && /[(,=:[!&|?{};\n]|^$/.test(previous)) {
      // A regular expression literal may hold quotes and slashes.
      const m = /^\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\//.exec(text.slice(i, i + 2000));
      if (m) {
        out += m[0];
        i += m[0].length;
        previous = '/';
        continue;
      }
    }
    if (!/\s/.test(c)) previous = c;
    out += c;
    i++;
  }
  return out;
}

function lineOf(text, at) {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < at; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

function hits(text, regex) {
  return [...text.matchAll(regex)].map((m) => ({ line: lineOf(text, m.index), match: m, snippet: m[0].replace(/\s+/g, ' ').trim().slice(0, 140) }));
}

// --- passwords written into files ------------------------------------------
const PLACEHOLDER = /^(?:change_?me\w*|replace[_-]?(?:with|me)\w*|your[_-]?\w*|example\w*|placeholder\w*|dummy|todo|tbd|x{3,}|\*+|\.{3}|redacted|<.*|\[.*\]?|%.*|\$.*|\{.*|:.*|none|null|nil|undefined|true|false|password|passwd|pwd|secret|string|text|str|required|optional|hidden|enc\(.*|vault:.*|!.*|scram-sha-256.*|md5[0-9a-f]{32})$/i;
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|spec|specs|fixtures?|examples?|samples?|mocks?|demo|\.github)(?:\/|$)|(?:^|[/_.-])(?:test|spec|fixture|example|sample|mock)(?:[_.-]|$)/i;

const isTestPath = (file) => TEST_PATH.test(file);

function literalPassword(value) {
  const v = value.trim();
  // The kits' own marker for "somebody forgot to replace this" stays a finding.
  if (/^ChangeMe_\w/.test(v)) return true;
  return v.length >= 3 && !/\s/.test(v) && !PLACEHOLDER.test(v);
}

// { found: [{ line, how }], seen, fixtures }. The value itself is never returned.
function findPasswords(file) {
  const { kind } = file;
  const program = kind === 'python' || kind === 'js_ts' || kind === 'other_code';
  let text = file.text;
  if (program) text = codeOnly(text, kind);
  else if (kind === 'sql') text = text.replace(/--[^\n]*/g, (s) => ' '.repeat(s.length)).replace(/\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, ' '));
  else text = stripHashComments(text);
  const patterns = [
    [/\bpostgres(?:ql)?(?:\+\w+)?:\/\/[^\s:/@'"]+:([^\s@'"/]+)@/gi, 'connection URL with a password'],
  ];
  if (program) {
    patterns.push([/["'][^"'\n]*\bpassword[ \t]*=[ \t]*([^\s"'&;]+)[^"'\n]*["']/gi, 'connection string with password=']);
    if (/psycopg|asyncpg|pg8000|sqlalchemy|postgres|libpq|npgsql|\bpg\b|PGPASSWORD/i.test(text)) {
      patterns.push([/\b(?:\w*_)?(?:password|passwd|pwd)["']?\]?[ \t]*[:=][ \t]*(?:[rbu]?["'])([^"'\n]+)["']/gi, 'password given as a literal']);
      patterns.push([/\bPGPASSWORD["']?\]?[ \t]*[:=][ \t]*["']([^"'\n]+)["']/g, 'PGPASSWORD given as a literal']);
    }
  } else if (kind === 'sql') {
    patterns.push([/\bpassword\s+'([^'\n]+)'/gi, 'PASSWORD literal in SQL']);
    patterns.push([/'[^'\n]*\bpassword[ \t]*=[ \t]*([^\s'&;]+)[^'\n]*'/gi, 'connection string with password=']);
  } else {
    patterns.push([/\b(?:PGPASSWORD|POSTGRES_PASSWORD|REPMGR_PASSWORD)["']?[ \t]*[:=][ \t]*["']?([^\s"'#;]+)/g, 'database password in the environment']);
    patterns.push([/(?:^|[\s;"'&])(?:--)?(?:[\w.-]*[_.-])?password["']?[ \t]*[:=][ \t]*["']?([^\s"'#;&]+)/gim, 'password written into the file']);
    if (kind === 'pgbackrest') patterns.push([/^\s*repo\d+-(?:cipher-pass|s3-key-secret|azure-key|gcs-key)[ \t]*=[ \t]*(\S+)/gim, 'repository secret written into the file']);
  }
  const found = new Map();
  let seen = false;
  for (const [regex, how] of patterns) {
    for (const h of hits(text, regex)) {
      seen = true;
      if (literalPassword(h.match[1]) && !found.has(h.line)) found.set(h.line, { line: h.line, how });
    }
  }
  for (const h of hits(file.text, /ChangeMe_[A-Za-z0-9_#!-]+/g)) {
    seen = true;
    if (!found.has(h.line)) found.set(h.line, { line: h.line, how: 'example ChangeMe_* credential left in place' });
  }
  if (/\b(?:PGPASSWORD|PASSWORD|password|passwd)\b/.test(text)) seen = true;
  const list = [...found.values()].sort((a, b) => a.line - b.line);
  const fixture = TEST_PATH.test(file.path) || /\b(?:test|demo) (?:fixture|credential|password)|fixture password/i.test(file.text);
  return fixture ? { found: [], seen, fixtures: list.length } : { found: list, seen, fixtures: 0 };
}

module.exports = { YES, NO, codeOnly, findPasswords, hits, isPgConf, isTestPath, lineOf, readConf, readHba, readHbaLine, readYaml, stripHashComments };
