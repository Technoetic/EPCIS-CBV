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
// The rest of the settings of PostgreSQL 17 and its neighbours, by family.
const PG_MORE = /^(?:include|include_if_exists|include_dir|port|allow_\w+|application_name|array_nulls|authentication_timeout|backend_flush_after|backslash_quote|backtrace_functions|bgwriter_\w+|block_size|bonjour\w*|bytea_output|client_(?:connection_check_interval|encoding|min_messages)|cluster_name|commit_(?:delay|siblings|timestamp_buffers)|compute_query_id|config_file|constraint_exclusion|cpu_(?:index_tuple|operator|tuple)_cost|createrole_self_grant|default_with_oids|extension_control_path|file_copy_method|oauth_validator_libraries|operator_precedence_warning|cursor_tuple_fraction|data_directory|data_sync_retry|datestyle|db_user_namespace|deadlock_timeout|debug_\w+|default_(?:statistics_target|table_access_method|tablespace|text_search_config|toast_compression|transaction_\w+)|dynamic_(?:library_path|shared_memory_type)|effective_io_concurrency|enable_\w+|escape_string_warning|event_(?:source|triggers)|exit_on_error|external_pid_file|extra_float_digits|force_parallel_mode|from_collapse_limit|fsync|full_page_writes|geqo\w*|gin_\w+|gss_accept_delegation|hash_mem_multiplier|hot_standby\w*|huge_page_size|icu_validation_level|ident_file|idle_(?:session|replication_slot)_timeout|intervalstyle|jit_\w+|join_collapse_limit|krb_\w+|lc_\w+|lo_compat_privileges|local_preload_libraries|logging_collector|logical_decoding_work_mem|maintenance_io_concurrency|max_(?:files_per_process|function_args|index_keys|locks_per_transaction|logical_replication_workers|notify_queue_pages|parallel_\w+|pred_locks_per_\w+|prepared_transactions|replication_slots|slot_wal_keep_size|stack_depth|standby_\w+_delay|sync_workers_per_subscription|wal_senders|worker_processes|active_replication_origins)|md5_password_warnings|min_(?:dynamic_shared_memory|parallel_\w+_scan_size)|multixact_\w+|notify_buffers|parallel_\w+|plan_cache_mode|post_auth_delay|pre_auth_delay|primary_slot_name|promote_trigger_file|quote_all_identifiers|recovery_\w+|remove_temp_files_after_crash|reserved_connections|restart_after_crash|restore_command|restrict_nonsystem_relation_kind|row_security|scram_iterations|search_path|seq_page_cost|serializable_buffers|session_\w+|shared_memory_type|standard_conforming_strings|stats_\w+|subtransaction_buffers|summarize_wal|sync_replication_slots|synchronize(?:d_standby_slots|_seqscans)|synchronous_standby_names|syslog_\w+|tcp_\w+|temp_(?:buffers|file_limit|tablespaces)|timezone_abbreviations|trace_\w+|track_\w+|transaction_(?:buffers|deferrable|isolation|read_only)|transform_null_equals|unix_socket_\w+|update_process_title|wal_\w+|xml(?:binary|option)|zero_damaged_pages)$/;

// Every *.conf used to be read as postgresql.conf, nginx and redis included.
function isPgConf(file) {
  const parts = file.path.toLowerCase().split('/');
  if (/postgres/.test(parts.at(-1))) return true;
  const lines = stripHashComments(file.text).split('\n').filter((l) => l.trim());
  // nginx ends its lines with ; or {, and mysql and php have [sections].
  if (lines.some((l) => /[;{}]\s*$|^\s*\[[^\]]*\]\s*$/.test(l))) return false;
  const found = readConf(file.text);
  if (new Set(found.filter((e) => PG_NAMES.test(e.name)).map((e) => e.name)).size >= 2) return true;
  // conf.d often holds one setting per file, so there every line has to be one.
  if (!/conf\.d$/.test(parts.at(-2) || '') || found.length !== lines.length) return false;
  const core = found.filter((e) => !e.name.includes('.'));
  return core.some((e) => e.name !== 'port') && core.every((e) => PG_NAMES.test(e.name) || PG_MORE.test(e.name));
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

const PLAIN = /(?:[^\s,[\]{}:#&*!|>'"%@`]|:(?![\s,[\]{}]))(?:[^,[\]{}:#]|:(?![\s,[\]{}])|(?<=\S)#)*/y;

// A flow collection, [a, b] or {k: v}, that starts at `start`. Returns the value
// and where it ends, or null when it holds more than plain and quoted values.
function readFlow(text, start) {
  let i = start;
  let depth = 0;
  const take = (regex) => {
    regex.lastIndex = i;
    const m = regex.exec(text);
    if (m) i = regex.lastIndex;
    return m;
  };
  const gap = () => take(/(?:\s|(?<=\s)#[^\n]*)*/y);
  const scalar = () => {
    let m = take(/"((?:[^"\\]|\\[^])*)"/y);
    if (m) return m[1].replace(/\\(["\\/])/g, '$1');
    m = take(/'((?:[^']|'')*)'/y);
    if (m) return m[1].replace(/''/g, "'");
    m = take(PLAIN);
    return m ? m[0].trim().replace(/\s*\n\s*/g, ' ') : null;
  };
  const node = () => {
    gap();
    const at = i;
    const open = text[i];
    if (open !== '{' && open !== '[') {
      if (/[,\]}]/.test(open || '')) return { at, value: '' };
      const other = take(/[*!][^,[\]{}\n]*/y);
      if (other) return { at, value: other[0].trim(), unread: true };
      const value = scalar();
      return value === null ? null : { at, value, quoted: /["']/.test(open) };
    }
    if (++depth > 50) return null;
    const close = open === '{' ? '}' : ']';
    const items = [];
    i++;
    for (;;) {
      gap();
      if (text[i] === close) {
        i++;
        depth--;
        return { at, items };
      }
      let key = null;
      const from = i;
      if (open === '{') {
        key = scalar();
        if (key === null) return null;
        gap();
        if (text[i] === ':') i++;
        else if (!/[,}]/.test(text[i] || '')) return null;
      }
      const value = node();
      if (!value) return null;
      items.push({ key, value, at: from });
      gap();
      if (text[i] === ',') i++;
      else if (text[i] !== close) return null;
    }
  };
  const value = node();
  return value && { value, end: i };
}

// YAML as a flat list: { path, key, value, line, item }. Enough to know under
// which section a setting stands; `item` tells the entries of a list apart.
// `unread` marks a value this reader does not follow: an alias, a tag, a template
// or a flow collection that is not plain. Whoever needs it has to say so.
function readYaml(source) {
  const out = [];
  const stack = [];
  const items = new Map();
  const lines = source.split(/\r?\n/);
  const text = lines.join('\n');
  const starts = [0];
  for (const line of lines) starts.push(starts.at(-1) + line.length + 1);
  const lineAt = (at) => {
    let low = 0;
    let high = lines.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= at) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const spread = (path, node) => {
    for (const { key, value, at } of node.items) {
      const deeper = !!value.items;
      if (key === null && deeper) spread(path, value);
      else {
        out.push({ path, key, value: deeper ? '' : value.value, line: lineAt(key === null ? value.at : at) + 1, item: node.at, flow: deeper, quoted: value.quoted, unread: value.unread });
        if (deeper) spread([...path, key], value);
      }
    }
  };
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
    const place = parents.join('\n');
    if (dash >= 0) items.set(place, i + 1);
    const item = items.get(place);
    // Reads a flow collection and moves on to its last line, or past it.
    const flow = (at, path, entry, limit) => {
      const read = readFlow(text, at);
      const last = read && lineAt(read.end - 1);
      if (read && /^\s*(?:\s#.*)?$/.test(lines[last].slice(read.end - starts[last]))) {
        if (entry.key !== null) out.push({ ...entry, flow: true });
        spread(path, read.value);
        i = last;
        return;
      }
      out.push({ ...entry, unread: true });
      while (i + 1 < lines.length && (/^\s*(?:$|[}\]])/.test(lines[i + 1]) || /^ */.exec(lines[i + 1])[0].length > limit)) i++;
    };
    if (/^(?:\{(?!\{)|\[)/.test(body)) {
      flow(starts[i] + indent, parents, { path: parents, key: null, value: body, line: i + 1, item }, indent - 1);
      continue;
    }
    const m = /^("[^"]*"|'[^']*'|[^\s:#][^:]*?)\s*:(?:\s+(.*))?$/.exec(body);
    if (!m) {
      if (dash >= 0) out.push({ path: parents, key: null, value: unquote(body.replace(/\s#.*$/, '')), line: i + 1, item, unread: /^(?:[*!]|\{\{)/.test(body) });
      continue;
    }
    const key = unquote(m[1]);
    let value = (m[2] || '').trim().replace(/^(?:(?:&\S+|!!\w+)(?:\s+|$))+/, '');
    const entry = { path: parents, key, value, line: i + 1, item };
    stack.push({ indent, key });
    if (/^(?:\{(?!\{)|\[)/.test(value)) {
      flow(starts[i] + lines[i].indexOf(value, indent + m[1].length), [...parents, key], entry, indent);
      continue;
    }
    const comment = /^((?:"[^"]*"|'[^']*'|[^"'#]|#(?<!\s#))*)\s#.*$/.exec(value);
    if (comment) value = comment[1];
    entry.value = unquote(value);
    entry.quoted = /^["']/.test(value);
    entry.unread = /^(?:[*!]|\{\{)/.test(value);
    if (/^[|>][+-]?\d*$/.test(value)) {
      const block = [];
      while (i + 1 < lines.length && (/^\s*$/.test(lines[i + 1]) || /^ */.exec(lines[i + 1])[0].length > indent)) block.push(lines[++i]);
      entry.value = block.join('\n');
      entry.block = true;
    }
    out.push(entry);
  }
  return out;
}

// Kubernetes writes a variable as two entries: name: X and value: Y.
function envPairs(entries) {
  const pairs = new Map();
  for (const e of entries) {
    if (e.key !== 'name' && e.key !== 'value') continue;
    const id = `${e.path.join('\n')}\n\n${e.item}`;
    if (!pairs.has(id)) pairs.set(id, {});
    pairs.get(id)[e.key] ??= e;
  }
  return [...pairs.values()].filter((p) => p.name && p.value && !p.value.flow)
    .map((p) => ({ name: p.name.value, value: p.value.value, line: p.value.line, quoted: p.value.quoted, unread: p.value.unread }));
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
// Folders of tests and examples, and names that only a test runner uses.
const TEST_FOLDER = /(?:^|\/)(?:tests?|__tests__|__mocks__|fixtures?|examples?|\.github)\//i;
const TEST_NAME = /(?:^|\/)(?:conftest\.py|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+_test\.go|[^/]+_spec\.rb)$/i;
// test_x.py and x_test.py: "test" is also a word of the shop floor (leak_test.py),
// so the text has to look like a test as well.
const PYTHON_TEST = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/i;
const PYTHON_CASES = /^\s*(?:import|from)\s+(?:pytest|unittest)\b|^\s*(?:async\s+)?def\s+test_|^\s*class\s+\w*Test/m;

// Settings that only a test runner starts: treated like .github. The names have to be
// the usual ones, because a leak test is part of the shop floor.
const TEST_SETTINGS = /(?:^|\/)(?:(?:[\w-]*\.)?gitlab-ci|azure-pipelines|bitbucket-pipelines|\.travis|\.drone|(?:docker-)?compose[._-](?:tests?|testing|ci|e2e)(?:\.override)?)\.ya?ml$/i;
const isTestPath = (file, text) => TEST_FOLDER.test(file) || TEST_NAME.test(file) || (PYTHON_TEST.test(file) && (text === undefined || PYTHON_CASES.test(text)));

// What stands in for a password: a marker somebody still has to fill in, or the
// place where the password is kept. Nothing else does. "changeme" and "password"
// are passwords, because a database that was started with them accepts them.
const STAND_IN = /^(?:REPLACE_WITH_\w*$|<[^<>\n]+>|<%|\{\{|\{[A-Za-z_][\w.-]*\}|\$\(|%\([\w.]+\)|%(?:\d+\$)?[sIL](?!\w)|%[,;.)]?$|ENC[([]|\$__(?:file|env|vault)\{|vault:|op:\/\/|SCRAM-SHA-256\$\d+:|md5[0-9a-f]{32}$)/i;
// Not values but types, switches, masks and labels, where the key alone does not
// prove that a database password is set.
const LOOSE_WORD = /^(?:none|null|nil|undefined|true|false|yes|no|on|off|string|text|str|required|optional|hidden|prompt|redacted|\*+|\.{3}|x{3,}|비밀번호.*|암호.*|패스워드.*|パスワード.*|密码.*|密碼.*|пароль.*)$/i;
// In program code also: a label (password: 'Password'), a column type, the name of
// the variable or the field where the password is found, a CSS selector, a word in a
// log (password: x ? 'set' : 'missing').
const CODE_WORD = /^(?:(?:Password|Passwort|Kennwort|Passcode|Contraseña|Senha|Wachtwoord|Hasło|Heslo|Lösenord|Adgangskode|Passord|Salasana|Parola|Şifre)[:*?]?|(?:var)?char(?:\(\d+\))?|VARCHAR|TEXT|[#.][\w-]*[Pp]assword|N\/A|n\/a|(?:un)?set|missing|present|empty|configured|provided|[[(][A-Za-z ]+[\])]|\/?(?:[\w-]+[./])+(?:[\w-]*[_-])?[Pp]assword|[*•●·-]+)$/;
const VARIABLE_NAME = /^[A-Z][A-Z0-9]*_(?:[A-Z0-9]+_)*(?:PASSWORD|PASSWD|PWD)(?:_FILE)?$/;
// newPassword is a password in a script that changes one, showPassword never is.
const SCREEN_NAME = /(?:(?:^|[_$])(?:confirm|repeat|retype|verify|forgot|forgotten|reset|show|hide|toggle|wrong|invalid|incorrect|missing|empty|enter|is|has|no)|Confirm|Repeat|Retype|Verify|Forgot|Forgotten|Reset|Show|Hide|Toggle|Wrong|Invalid|Incorrect|Missing|Empty|Enter|Is|Has|No)(?=[A-Z])/;
// The call a password is given to: there even 'Password' is one.
const CONNECTS = /(?:\bnew\s+(?:[\w.]+\.)?(?:Pool|Client|Sequelize|DataSource)|\b(?:\w*[cC]onnect|ConnectionPool|create_pool|createPool|create_(?:async_)?engine))\s*\((?:[^()]|\([^()]*\))*$/;
const YAML_KINDS = new Set(['yaml', 'docker', 'patroni', 'prometheus']);

// A default inside a reference is used as soon as the variable is not set:
// ${PW:-changeme} in a shell or compose file, ${PW:changeme} in Spring.
function defaultOf(v, kind) {
  const m = /^\$\{(?:\w+:[-=]|[A-Z_][A-Z0-9_]*[-=])([^}]*)/.exec(v) ||
    (kind !== 'shell' && /^\$\{(?!(?:env|file|directory|sys|cmd|ssm|vault|secrets?\w*|aws\w*|gcp\w*|azure\w*):)[\w.-]+:(?![?+])([^}]*)/.exec(v));
  return m ? m[1].replace(/^(["'])(.*)\1$/, '$2') : null;
}

// `value` begins at `at`. `sure` means that the key itself sets a database password.
function isWritten(text, at, value, { kind, path, sure, literal }) {
  const program = kind === 'python' || kind === 'js_ts' || kind === 'other_code';
  let v = value;
  // The kits' own marker for "somebody forgot to replace this" stays a finding.
  if (/^ChangeMe_\w/.test(v)) return true;
  // A minified file has one line of megabytes; the near end is enough.
  const start = Math.max(text.lastIndexOf('\n', at - 1) + 1, at - 300);
  const eol = text.indexOf('\n', at);
  const quote = (program ? /["'`]/ : /["']/).test(text[at - 1] || '') ? text[at - 1] : '';
  let rest = text.slice(at, Math.min(eol === -1 ? text.length : eol, at + 300)).trim();
  if (quote && rest.includes(quote)) rest = rest.slice(0, rest.indexOf(quote));
  if (!quote && kind === 'app_conf') rest = rest.replace(/\s+;.*$/, '');
  const before = text.slice(start, quote ? at - 1 : at);
  if (YAML_KINDS.has(kind) && !quote && /:[ \t]*(?:&\w+[ \t]+)?$/.test(before)) {
    // An alias, a map, a list, a tag with its operand (!vault |, !Ref X) or nothing.
    if (/^(?:[*{[]|!\S+\s+\S|(?:~|null)(?:[\s,}\]]|$))/i.test(rest)) return false;
    if (/^[|>][-+\d]*$/.test(rest)) {
      rest = eol === -1 ? '' : text.slice(eol + 1, eol + 300).split('\n', 1)[0].trim();
      v = rest;
      if (!v) return false;
    }
  }
  if (/^\$\{/.test(v)) {
    v = defaultOf(v, kind);
    if (!v || /^\$/.test(v)) return false;
    rest = v;
  }
  if (STAND_IN.test(v) || STAND_IN.test(rest)) return false;
  // 'ALTER ROLE x PASSWORD ' || quote_literal(pw): the text goes on outside the quotes.
  if (/^(?:\s*\|\||["'`]|\s+\+\s)/.test(v)) return false;
  if (program) {
    if (literal ? /^(?:\{[^}]*(?:\}|$)|\$(?:\d+|[A-Z_][A-Z0-9_]*)$|\?$|%[a-z](?!\w))/.test(v) || (quote === '`' && v.includes('${'))
      : /^(?:\{|\$(?:\d+|[A-Z_][A-Z0-9_]*)$|[:@]\w+$|\?\d*$|%[a-z](?!\w))/.test(v) || (!quote && /^[\w.]+\(/.test(v))) return false;
    if (kind === 'other_code' && /^\$\w+$/.test(v)) return false;
  } else if (kind === 'shell') {
    // PASSWORD :'pw' is a variable of psql.
    if (/^[$`]/.test(v) || /\s:["']$/.test(text.slice(start, at))) return false;
    if (/\.(?:bat|cmd)$/i.test(path) && /^(?:%[^%\s]+%?|!\w+!)$/.test(v)) return false;
    // PowerShell has to quote a text, so anything else is an expression.
    if (/\.ps1$/i.test(path) && !quote && /=[ \t]*$/.test(before) && /^\s*\$/.test(before)) return false;
    if (!/\.ps1$/i.test(path) && !quote && /=[ \t]+$/.test(before)) return false;
  } else if (/^\$[A-Z_][A-Z0-9_]*$/.test(v) || (kind === 'docker' && /^\$[A-Za-z_]\w*$/.test(v)) || (!quote && /^:\w+$/.test(v))) return false;
  if (sure) return true;
  if (literal && CODE_WORD.test(v) && !CONNECTS.test(text.slice(Math.max(0, at - 400), at - 1))) return false;
  const whole = quote || (kind !== 'shell' && kind !== 'systemd' && /^\s*(?:-\s+)?["']?[\w.-]*["']?\s*[:=][ \t]*$/.test(before));
  return !LOOSE_WORD.test(v) && !(whole && /\s/.test(rest));
}

// A bare "password" in a settings file may belong to anything. It is reported when
// the block or the file also names a database.
const DATABASE = /postgres|timescale|mysql|mariadb|sqlserver|mssql|\boracle\b|mongodb|\bredis\b|\bjdbc:|data-?source|(?<![a-z])db_?name\b|\bdriver(?:-?class(?:-?name)?)?["']?\s*[:=]|(?<![a-z])(?:db|database|pg)[._-]?(?:host|port|user|url|name|server)/i;
const DATABASE_KEY = /(?:^|[._-])(?:db|database|pg|psql|sql|jdbc|dsn)(?:[._-]|$)/i;
const NEXT_TO_IT = /^(?:host(?:name)?|server|address|port|url|uri|dsn|driver.*|db.*|database.*|jdbc.*|datasource.*)$/i;
// Translations: "password: Passwort" next to "server: Server" is a label.
const LABELS = /(?:^|\/)(?:locales?|i18n|l10n|lang|langs|languages?|translations?)\/|(?:^|\/)(?:(?:messages|labels|strings|translations?)(?:[_.-]\w{2}(?:[_-]\w{2,4})?)?|(?:[\w-]+[_.])?(?:ko|en|ja|zh|de|fr|es|it|pt|ru|vi|th|id|pl|nl|tr|cs|hu|uk|ar|he|hi|sv|da|fi|nb|ro|bg)(?:[_-][a-z]{2,4})?)\.(?:ya?ml|properties|ini|toml)$/i;

function settingsContext(file, text) {
  if (LABELS.test(file.path)) {
    const real = /\bjdbc:|postgres(?:ql)?:\/\/|org\.postgresql/i.test(text);
    return () => real;
  }
  if (DATABASE.test(text)) return () => true;
  if (file.kind !== 'app_conf') {
    let places = null;
    let lines = null;
    return (name, line) => {
      if (!places) {
        const entries = readYaml(file.text);
        places = new Set(entries.filter((e) => NEXT_TO_IT.test(e.key || '')).map((e) => e.path.join('\n')));
        lines = new Map(entries.filter((e) => /password$/i.test(e.key || '')).map((e) => [e.line, e.path]));
      }
      const own = lines.get(line);
      return DATABASE_KEY.test(name) || (!!own && (own.some((p) => DATABASE_KEY.test(p)) || places.has(own.join('\n'))));
    };
  }
  const lines = text.split('\n');
  const blocks = [];
  const named = new Set();
  let section = '';
  lines.forEach((l, i) => {
    section = /^\s*\[+([^\]]*)\]+\s*$/.exec(l)?.[1] ?? section;
    const key = /^\s*["']?([\w.-]+)["']?\s*[:=]/.exec(l)?.[1];
    const cut = key ? key.lastIndexOf('.') + 1 : 0;
    const block = `${section}\n${key ? key.slice(0, cut) : ''}`;
    blocks[i + 1] = { section, block };
    if (key && NEXT_TO_IT.test(key.slice(cut))) named.add(block);
  });
  return (name, line) => {
    const { section: of, block } = blocks[line];
    return DATABASE_KEY.test(name) || DATABASE_KEY.test(of) || named.has(block);
  };
}

const ENVIRONMENT = '(?:PGPASSWORD|POSTGRES_PASSWORD|POSTGRESQL_(?:\\w+_)?PASSWORD|REPMGR_PASSWORD)';
const SET_PASSWORD = '\\bpassword\\s+(?:E|U&)?\'{1,2}([^\'\\n]+)\'';
// A value in a settings file: up to the closing quote, or one word. Without quotes
// a # is part of it only directly behind the = (a comment needs a space in front).
const SETTING = '(?:(?:&\\w+|!!str)[ \\t]+)?(?:(?<mark>["\'])(?<quoted>(?:(?!\\k<mark>)[^\\n])+)\\k<mark>|["\']?(?<plain>\\$\\{[^}\\n]*\\}?|(?:(?<==)#)?[^\\s"\'#;&]+))';

// Program code: the ways to write a password that a connection then uses.
const WORD = '(?:[Pp]ass[Ww]ord|PASSWORD|[Pp]asswd|PASSWD|[Pp]wd|PWD)';
const NAME = `(?<!\\?\\s*)(?<![\\w$])(?<key>(?:\\w*_|PG|pg|\\w*[a-z0-9])?${WORD})`;
// The name of a variable or a setting. PWD alone is the current folder.
// The length is limited, because a drawing or a packed font is one long word.
const VARIABLE = '(?<key>(?:[\\w.:-]{0,80}[_.:-]|PG|pg|\\w{0,60}[a-z0-9])?(?:[Pp]assword|PASSWORD|[Pp]asswd|PASSWD)|\\w{1,60}_(?:pwd|PWD))';
const LITERAL = '(?:[rRbBuUfF]{0,2})(?<mark>["\'`])(?<quoted>(?:(?!\\k<mark>)(?:\\\\.|[^\\\\\\n]))+)\\k<mark>';
// password: str = , password: Optional[str] = , password?: string = , Password { get; set; } =
const TYPE = '&?[\\w.]+(?:\\[(?:[^\\[\\]\\n]|\\[[^\\[\\]\\n]*\\])*\\]|<[^>\\n]*>)?\\??';
const SET = `(?:["']?\\]?[ \\t]*(?::?=(?![=>~])|:(?![:=]))|[?!]?[ \\t]*:[ \\t]*${TYPE}(?:[ \\t]*\\|[ \\t]*${TYPE})*[ \\t]*=(?![=>])|[ \\t]+string[ \\t]*=(?!=)|\\s*\\{\\s*get;[^}\\n]*\\}\\s*=)`;
// What may stand between the name and the default: process.env.X, get("a", 1), a === 'b'.
const FIRST = '(?:[^\\n;,"\'`(){}=]|===?|"[^"\\n]*"|\'[^\'\\n]*\'|\\((?:[^()\\n]|\\([^()\\n]*\\))*\\)){1,200}?';
const OTHERWISE = '(?:\\|\\|=?|\\?\\?=?|\\?:)';
// getenv, os.environ.get, ENV.fetch, config.get, getOrDefault ...
const FROM_ENV = '[eE]nv|ENV|[pP]ropert|[dD]efault|[vV]ar';
const FROM_FILE = '[cC]onf|[cC]fg|[sS]etting|[fF]etch';
const reads = (names) => `(?:${names})\\w{0,40}(?:\\(\\))?(?:\\.\\w+)?(?:<[\\w |]+>)?\\(\\s*`;
const READS = reads(`${FROM_ENV}|${FROM_FILE}`);
const TEXT = '["\'][\\w.:-]+["\']';
// config.get("db", "password") names a section and a key, not a default.
const NO_KEY = '(?!["\'`][\\w.-]*(?:[Pp]ass(?:[Ww]or[dt])?|PASS(?:WORD)?|[Pp]wd|PWD|[Pp]w|PW)["\'`])';
const SECOND = '\\s*,\\s*(?:(?:default|fallback|defaultValue)\\s*[=:]\\s*)?';
const CODE_PATTERNS = ['python', 'js_ts', 'other_code'].reduce((all, kind) => {
  // "if password:" is no assignment in Python, and a line ends there.
  const name = kind === 'python' ? `(?<!\\b(?:if|elif|while|not|and|or)\\s+)${NAME}` : NAME;
  const set = kind === 'python' ? `(?:["']\\]?[ \\t]*:|["']?\\]?[ \\t]*:?=(?![=>~])|[ \\t]*:[ \\t]*${TYPE}(?:[ \\t]*\\|[ \\t]*${TYPE})*[ \\t]*=(?!=))[ \\t]*` : `${SET}\\s*`;
  const or = kind === 'python' ? '(?:\\bor\\b|\\belse\\b)' : `(?:${OTHERWISE}|\\bor\\b|\\?|:)`;
  all[kind] = [
    [new RegExp(`${name}${set}(?:(?:\\w+\\.)?(?:Secret(?:Str|Bytes)?|Field|field|str|String)\\(\\s*(?:(?:[^()"']|"[^"\\n]*"|'[^'\\n]*'){0,300}?\\bdefault\\s*=\\s*)?){0,2}${LITERAL}`, 'dg'), 'password given as a literal'],
    [new RegExp(`${name}${set}${FIRST}\\s*${or}\\s*${LITERAL}`, 'dg'), 'a default password written into the code'],
    // The variable is named on the right: os.environ.get("DB_PASSWORD") or "x"
    [new RegExp(`(?<![\\w$])${VARIABLE}["']?[\\])!]*\\s*(?:${OTHERWISE}|\\bor\\b|\\.(?:unwrap_or(?:_else)?|orElse|getOrElse)\\((?:\\s*\\|\\w*\\|)?)\\s*${LITERAL}`, 'dg'), 'a default password written into the code'],
    // getenv("DB_PASSWORD", "x") under all its names, and options of a command line.
    [new RegExp(`${READS}(?:${TEXT}\\s*,\\s*)?["']${VARIABLE}["']${SECOND}${LITERAL}`, 'dg'), 'a default password written into the code'],
    // The configparser of Python takes a default by name only: get("db", "pw", fallback="x").
    [new RegExp(`${name}${set}(?:[\\w.$]|::)*?(?:${[
      `${reads(kind === 'python' ? FROM_ENV : `${FROM_ENV}|${FROM_FILE}`)}${TEXT}${SECOND}${kind === 'python' ? '' : NO_KEY}`,
      `${READS}["'][\\w.:-]*(?:[Pp]ass|PASS|[Pp]w|PW)[\\w.:-]*["']${SECOND}`,
      `${kind === 'python' ? '[cC]onfig\\(\\s*' : READS}${TEXT}\\s*,\\s*`,
      `${READS}${TEXT}(?:\\s*,\\s*${TEXT})?\\s*,\\s*(?:default|fallback|defaultValue)\\s*[=:]\\s*`,
    ].filter((p, i) => i !== 2 || kind === 'python').join('|')})${LITERAL}`, 'dg'), 'a default password written into the code'],
    // The description of a setting: z.string().default("x"), str({ default: "x" }).
    [new RegExp(`${NAME}["']?\\s*:\\s*(?:[\\w.]|\\((?:[^()\\n]|\\([^()\\n]*\\))*\\)|\\s(?=\\s*\\.)){1,200}?\\.default\\(\\s*${LITERAL}`, 'dg'), 'a default password written into the code'],
    [new RegExp(`${NAME}["']?\\s*:\\s*(?:[\\w.]+\\(\\s*)?\\{[^{}]{0,300}?\\bdefault\\s*:\\s*${LITERAL}`, 'dg'), 'a default password written into the code'],
    [new RegExp(`["']--(?<key>(?:[\\w-]*-)?password)["'][^()\\n]{0,200}\\bdefault\\s*[=:]\\s*${LITERAL}`, 'dg'), 'a default password written into the code'],
  ];
  return all;
}, {});
// c.setPassword("x"), options.password("x"), p.put("password", "x"), 'password' => 'x'.
CODE_PATTERNS.other_code.push(...[
  `\\.(?<key>setPassword|password)\\(\\s*${LITERAL}`,
  `\\.put\\(\\s*["']${VARIABLE}["']\\s*,\\s*${LITERAL}`,
  `["']${VARIABLE}["']\\s*=>\\s*(?!["'](?:hashed|encrypted|required|nullable|sometimes|string|confirmed)\\b)${LITERAL}`,
].map((p) => [new RegExp(p, 'dg'), 'password given as a literal']));

// { dbPassword: 'DB_PASSWORD' } says where the password is found, and showPassword is
// a switch of a form.
function isOtherName(key, value) {
  const camel = /[a-z0-9](?:Password|Passwd|Pwd)$/.test(key);
  const plain = (s) => s.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return VARIABLE_NAME.test(value) || (camel && (SCREEN_NAME.test(key) || plain(key) === plain(value)));
}

// print("password:", "x"): the quote behind the name ends a text, it does not begin one.
function endsText(text, at) {
  const start = text.lastIndexOf('\n', at - 1) + 1;
  if (at - start > 2000) return false;
  let open = '';
  for (let i = start; i < at; i++) {
    if (text[i] === '\\') i++;
    else if (open ? text[i] === open : /["'`]/.test(text[i])) open = open ? '' : text[i];
  }
  return open === text[at];
}

// { found: [{ line, how }], seen, fixtures, alone }. The value itself is never returned.
function findPasswords(file) {
  const { kind } = file;
  const program = kind === 'python' || kind === 'js_ts' || kind === 'other_code';
  const compose = kind === 'docker' && /\.ya?ml$/i.test(file.path);
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  let text = file.text;
  if (program) text = codeOnly(text, kind);
  else if (kind === 'sql') text = text.replace(/--[^\n]*/g, blank).replace(/\/\*[\s\S]*?\*\//g, blank);
  else text = stripHashComments(text);
  if (['app_conf', 'pgbouncer', 'pgbackrest'].includes(kind)) text = text.replace(/^[ \t]*[;!].*$/gm, blank);
  if (/\.(?:bat|cmd)$/i.test(file.path)) text = text.replace(/^[ \t]*(?:rem\b|::).*$/gim, blank);
  // [pattern, what it is, the key alone sets a database password]
  const patterns = [
    [/\bpostgres(?:ql)?(?:\+\w+)?:\/\/[^\s:/@'"]+:([^\s@'"/]+)@/dgi, 'connection URL with a password'],
  ];
  if (program) {
    patterns.push([/["'][^"'\n]*\bpassword[ \t]*=[ \t]*([^\s"'&;]+)[^"'\n]*["']/dgi, 'connection string with password=']);
    if (/psycopg|asyncpg|pg8000|sqlalchemy|postgres|libpq|npgsql|\bpgx?\b|\blib\/pq\b|\bpg_p?connect\b|\bpgsql:|["']pgsql["']|PGPASSWORD/i.test(text)) {
      patterns.push(...CODE_PATTERNS[kind]);
      patterns.push([/\bPGPASSWORD["']?\]?[ \t]*[:=][ \t]*["']([^"'\n]+)["']/dg, 'PGPASSWORD given as a literal', true]);
    }
  } else if (kind === 'sql') {
    patterns.push([new RegExp(SET_PASSWORD, 'dgi'), 'PASSWORD literal in SQL', true]);
    patterns.push([/'[^'\n]*\bpassword[ \t]*=[ \t]*([^\s'&;]+)[^'\n]*'/dgi, 'connection string with password=']);
  } else {
    patterns.push([new RegExp(`(?<!\\$\\{?)\\b${ENVIRONMENT}["']?[ \\t]*[:=][ \\t]*${SETTING}`, 'dg'), 'database password in the environment', true]);
    patterns.push([new RegExp(`(?:^|[\\s;"'&?,]|(?<!\\$)\\{)(?:--)?(?<key>(?:[\\w.-]*[_.-])?password)["']?[ \\t]*[:=][ \\t]*${SETTING}`, 'dgim'), 'password written into the file']);
    patterns.push([new RegExp(`(?:^|[\\s;"'&?,]|(?<!\\$)\\{)(?<key>(?:[\\w.-]*[_.-])?(?:db|database|postgres|postgresql|pg|replication|repmgr)Password)["']?[ \\t]*[:=][ \\t]*${SETTING}`, 'dgm'), 'password written into the file']);
    if (kind === 'docker' && !compose) patterns.push([new RegExp(`^\\s*ENV\\s+${ENVIRONMENT}[ \\t]+${SETTING}`, 'dgim'), 'database password in the environment', true]);
    // : "${PGPASSWORD:=x}", and a default that goes into a variable of another name.
    if (kind === 'shell') patterns.push([/\$\{\w*PASSWORD:?[-=]["']?([^}\n"']+)["']?\}/dg, 'a default password written into the file']);
    if (kind === 'pgbackrest') patterns.push([/^\s*repo\d+-(?:cipher-pass|s3-key-secret|azure-key|gcs-key)[ \t]*=[ \t]*(\S+)/dgim, 'repository secret written into the file']);
  }
  if (kind !== 'sql') patterns.push([new RegExp(`\\b(?:alter|create)\\s+(?:role|user)\\b[^\\n;]{0,300}?${SET_PASSWORD}`, 'dgi'), 'PASSWORD literal in SQL', true]);
  const found = new Map();
  let seen = false;
  let alone = 0;
  // A SealedSecret is encrypted so that it can be kept here. A short or readable value
  // below encryptedData is none.
  const sealed = new Set(!YAML_KINDS.has(kind) || !/encryptedData/.test(text) ? [] : readYaml(file.text)
    .filter((e) => e.path.at(-1) === 'encryptedData' && /^[A-Za-z0-9+/]{32,}={0,2}$/.test(e.value.replace(/\s+/g, ''))).flatMap((e) => (e.block ? [e.line, e.line + 1] : [e.line])));
  const near = kind === 'yaml' || kind === 'prometheus' || kind === 'app_conf' || compose ? settingsContext(file, text) : () => true;
  for (const [regex, how, sure] of patterns) {
    for (const h of hits(text, regex)) {
      const { match } = h;
      const { key, quoted } = match.groups || {};
      const group = !match.groups ? 1 : quoted === undefined ? 'plain' : 'quoted';
      const at = (match.groups ? match.indices.groups : match.indices)[group][0];
      const value = (match.groups || match)[group];
      seen = true;
      // UPDATE users SET password = ... is a column, not a connection.
      if (how.startsWith('connection string') && /\b(?:select|update|insert|where)\b/i.test(match[0])) continue;
      // The form in which manuals write a URL.
      if (program && how.startsWith('connection URL') && /:\/\/(?:user(?:name)?):(?:pass(?:word)?|pwd)@(?:host(?:name)?|server|db_?host)\b/i.test(text.slice(match.index, at + 80))) continue;
      const line = lineOf(text, at);
      if (sealed.has(line)) continue;
      const literal = program && !!match.groups;
      if (literal && (isOtherName(key, value) || endsText(text, at - 1))) continue;
      // echo "Password: ok" is a message, as long as it does not go into a file.
      if (kind === 'shell' && key && /^[ \t]*(?:echo|printf|read|Write-(?:Host|Output))\b[^>|;&]*$/i.test(text.split('\n', line).at(-1))) continue;
      if (found.has(line) || !isWritten(text, at, value, { kind, path: file.path, sure: !!sure, literal })) continue;
      if (key && !near(key, line)) alone++;
      else found.set(line, { line, how });
    }
  }
  if (YAML_KINDS.has(kind)) {
    for (const p of envPairs(readYaml(file.text))) {
      const sure = new RegExp(`^${ENVIRONMENT}$`).test(p.name);
      if (!sure && !/(?:^|_)PASSWORD$/.test(p.name)) continue;
      seen = true;
      const value = p.value.trim();
      if (found.has(p.line) || !value || p.unread) continue;
      const mark = p.quoted ? '"' : '';
      if (!isWritten(`value: ${mark}${value}${mark}`, 7 + mark.length, value, { kind, path: file.path, sure })) continue;
      if (sure || near(p.name, p.line)) found.set(p.line, { line: p.line, how: 'database password in the environment' });
      else alone++;
    }
  }
  for (const h of hits(file.text, /ChangeMe_[A-Za-z0-9_#!-]+/g)) {
    seen = true;
    if (!found.has(h.line)) found.set(h.line, { line: h.line, how: 'example ChangeMe_* credential left in place' });
  }
  if (/\b(?:PGPASSWORD|PASSWORD|password|passwd)\b/.test(text)) seen = true;
  const list = [...found.values()].sort((a, b) => a.line - b.line);
  return isTestPath(file.path, file.text) || isTestSettings(file.path) ? { found: [], seen, fixtures: list.length, alone: 0 } : { found: list, seen, fixtures: 0, alone };
}

const isTestSettings = (file) => isTestPath(file) || TEST_SETTINGS.test(file);

module.exports = { YES, NO, codeOnly, envPairs, findPasswords, hits, isPgConf, isTestPath, isTestSettings, lineOf, readConf, readHba, readHbaLine, readYaml, stripHashComments };
