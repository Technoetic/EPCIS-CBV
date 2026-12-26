'use strict';

// The controls that are judged from SQL files. Every rule asks the Schema for
// the final state (lib/schema.cjs) or looks at one statement at a time, never at
// the text of a whole project. A rule that meets something it cannot follow
// says so with note.unsure(); it does not stay silent and it does not guess.

const { NAME, PART, closing, parts } = require('./sql.cjs');
const { bare, schemaOf } = require('./schema.cjs');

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

const TENANT = /^(?:plant|site|tenant|factory|company|org|organization|workspace)(?:_?(?:id|code|no|key))$|^(?:공장|사업장|법인)(?:_?(?:id|코드|번호))?$/;

const at = (o) => [o.file, o.line];
const short = (list, n = 5) => list.slice(0, n).join(', ') + (list.length > n ? ` and ${list.length - n} more` : '');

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
function partitions({ schema, code, note }) {
  const parents = [...schema.tables.values()].filter((t) => t.known && t.partitioned);
  const byProgram = code.find((f) => /\bpartition\s+of\b/i.test(f.code));
  for (const t of parents) {
    note.pass('T05', `${t.name}: partitioned by ${t.partitioned}, ${t.children.size} child(ren) found`);
    if (!t.children.size) {
      const undone = schema.unresolved.find((u) => u.topic === 'partition');
      if (undone) note.unsure('T05', `a script creates partitions, but not visibly for ${t.name}`, ...at(undone));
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
      const unique = [...schema.indexes.values()].filter((i) => i.unique && i.table === t.name && i.columns.includes(child) && i.columns.every((c) => c === child || TENANT.test(c)));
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
const always = (s) => s !== null && (/^\(* ?(?:true|1 = 1) ?\)*$/.test(s) || /(?:^| )or \(* ?(?:true|1 = 1)(?: |\)|$)/.test(s));

function castsBareSetting(text) {
  for (const m of text.matchAll(/\bcurrent_setting \(/g)) {
    const end = closing(text, m.index + m[0].length - 1);
    if (end === -1) continue;
    const next = text.slice(end + 1).replace(/^(?: \))+/, '');
    if (/^ :: (?!text|varchar|character varying|citext)/.test(next) || / as (?!text|varchar)\w+ \)/.test(` ${next.trimStart()}`.slice(0, 24))) return true;
  }
  return false;
}

function rowSecurity({ schema, profile, sql, code, note }) {
  const kit = profile === 'full' || profile === 'mixed';
  const ledgers = new Set(ledgerTables(schema).map((t) => t.name));
  const tables = [...schema.tables.values()].filter((t) => !ledgers.has(t.name));
  const secured = tables.filter((t) => t.rls || t.force || t.policies.size || schema.undone(`rls:${t.name}`));
  for (const u of schema.unresolved.filter((x) => /row level security|policy/i.test(x.sql))) note.unsure('T16', 'row level security is switched by a script whose tables cannot be read', ...at(u));
  for (const f of code) if (/\benable\s+row\s+level\s+security\b/i.test(f.code)) note.unsure('T16', 'row level security set from program code is not read', f.path, 1);
  if (!sql.length) {
    note.absent('T16', 'no SQL file was read');
    if (kit) note.unsure('T16', `the ${profile} profile was asked for, but no SQL file was read`);
    return;
  }
  if (profile === 'lite' && !secured.length) return note.absent('T16', 'the Lite profile is for one site and has no row level security');
  if (!secured.length) {
    const shared = tables.filter((t) => t.known && !t.parent && [...t.columns.keys()].some((c) => TENANT.test(c)));
    if (kit) note.finding('T16', sql[0].path, 1, 'Full multi-plant profile missing Row-Level Security (RLS) configuration');
    else if (shared.length) note.unsure('T16', `${short(shared.map((t) => t.name))}: a plant or site column but no row level security; whether plants must be kept apart cannot be read`, ...at(shared[0]));
    else note.absent('T16', 'no row level security and no plant, site or tenant column');
    return;
  }
  note.pass('T16', `Checked ${secured.length} table(s) with row level security`);

  const limited = new Set();
  const columns = new Set();
  for (const t of secured) {
    for (const p of t.policies.values()) {
      if (!/current_setting|current_user|session_user|auth\.|jwt/.test(`${p.using} ${p.check}`)) continue;
      p.roles.forEach((r) => limited.add(r));
      for (const c of t.columns.keys()) if (TENANT.test(c) && `${p.using}`.includes(c)) columns.add(c);
    }
  }
  const tenant = (t) => [...t.columns.keys()].find((c) => TENANT.test(c) || columns.has(c));
  const dropped = (key) => schema.undone(key);
  for (const t of secured) {
    const off = dropped(`rls:${t.name}`);
    if (!t.rls) {
      if (off) note.finding('T16', ...at(off), `${t.name}: row level security is switched off again`);
      else note.finding('T16', ...at([...t.policies.values()][0] || t), `${t.name} has a policy or FORCE, but ENABLE ROW LEVEL SECURITY is missing, so neither works`);
      continue;
    }
    if (!t.force) {
      const no = dropped(`force:${t.name}`);
      const text = `Missing FORCE ROW LEVEL SECURITY on ${t.name}${no ? ' (switched off again)' : ''}`;
      if (kit || no) note.finding('T16', ...at(no || t), text);
      else note.unsure('T16', `${text}: the table owner sees every row; whether the application connects as the owner cannot be read`, ...at(t));
    }
    const gone = !t.policies.size && dropped(`policy:${t.name}`);
    if (gone) note.finding('T16', ...at(gone), `${t.name}: its policy is dropped, so application roles see nothing or need a bypass`);
    const list = [...t.policies.values()];
    const strict = list.some((p) => p.restrictive && !always(p.using));
    for (const p of list) {
      const open = !p.restrictive && (always(p.using) || (p.command !== 'select' && always(p.check)));
      if (open && !strict) {
        const reach = p.roles.includes('public') || p.roles.some((r) => limited.has(r) && !schema.onlyOwner(r));
        if (reach && (tenant(t) || !t.known || p.command === 'all')) note.finding('T16', ...at(p), `Policy ${p.name} on ${t.name} lets ${p.roles.join(', ')} see every row (its condition is always true)`);
      }
      if (castsBareSetting(`${p.using} ${p.check}`)) note.finding('T16', ...at(p), `Policy ${p.name} on ${t.name} is missing NULLIF(current_setting(...), '') guard (fails on PgBouncer reused connections)`);
    }
    for (const key of [`rls:${t.name}`, `force:${t.name}`]) {
      const d = schema.doubt(key);
      if (d) note.unsure('T16', `another file switches row level security of ${t.name} off, and the files do not say which runs last`, ...at(d));
    }
  }
  // Tables with the same plant column that nobody protects.
  const bareTables = tables.filter((t) => !t.rls && !secured.includes(t) && (t.known ? !!tenant(t) : kit && ['mes.material_lots', ...FULL_TABLES].includes(t.name)));
  const leaves = bareTables.filter((t) => t.parent && [...t.grants].some(([r, p]) => p.size && r !== 'postgres'));
  for (const t of leaves) note.finding('T16', ...at(t), `Partition ${t.name} is granted directly but has no row level security of its own`);
  const open = bareTables.filter((t) => !t.parent);
  if (open.length && kit) for (const t of open) note.finding('T16', ...at(t), `${t.name} has a plant column but no row level security (must cover all plant_id tables and leaf partitions)`);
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
    if (!own && ![...t.columns.keys()].some((c) => TENANT.test(c))) {
      note.pass('T17', `${t.name}: no plant column, so nothing to keep apart`);
      continue;
    }
    note.pass('T17', `${t.name}: read-only row level security checked`);
    const off = schema.undone(`rls:${t.name}`);
    if (!t.rls) note.finding('T17', ...at(off || t), `${t.name} ${off ? 'switches off its' : 'is missing'} read-only plant_isolation_read RLS (cross-plant audit leakage)`);
    if (t.force) {
      const text = `Do NOT enable FORCE ROW LEVEL SECURITY on ${t.name} (blocks SECURITY DEFINER audit trigger owner)`;
      if (own) note.finding('T17', ...at(schema.history.get(`force:${t.name}`)?.at(-1) || t), text);
      else note.unsure('T17', `${text}, unless the owner has a policy of its own`, ...at(t));
    }
    for (const p of t.policies.values()) {
      if (p.restrictive) continue;
      if (always(p.using)) note.finding('T17', ...at(p), `Policy ${p.name} on ${t.name} shows every plant's audit rows (its condition is always true)`);
      else if (p.command !== 'select' && own) note.finding('T17', ...at(p), `Policy ${p.name} on ${t.name} must be FOR SELECT only`);
    }
    const d = schema.doubt(`rls:${t.name}`);
    if (d) note.unsure('T17', `another file switches row level security of ${t.name} off, and the files do not say which runs last`, ...at(d));
  }
  for (const t of ledgers) {
    const stopped = new Set();
    let passive = null;
    for (const trg of t.triggers.values()) {
      if (!trg.enabled || trg.when) continue;
      const f = schema.fn(trg.fn);
      const body = f && !f.stub && f.bodies.length ? f.bodies.flatMap((b) => b.statements).map((s) => s.code).join(' ; ') : null;
      const raises = body === null ? null : /\braise (?:exception|'|sqlstate|\w+ using)|\braise \w+ ?(?:;|$)/.test(body.replace(/\braise (?:notice|warning|info|log|debug)\b/g, '')) || (trg.row && /\breturn null\b/.test(body));
      if (raises === false) {
        if (trg.events.has('update') || trg.events.has('delete') || trg.events.has('truncate')) passive = trg;
        continue;
      }
      if (trg.timing !== 'before' && raises !== true) continue;
      for (const e of trg.events) if (e !== 'truncate' || !trg.row) stopped.add(e);
      const d = schema.doubt(`trigger:${t.name}.${trg.name}`);
      if (d) note.unsure('T19', `another file removes trigger ${trg.name}, and the files do not say which runs last`, ...at(d));
    }
    for (const e of t.rules || []) stopped.add(e);
    const missing = ['update', 'delete', 'truncate'].filter((e) => !stopped.has(e));
    note.pass('T19', `${t.name}: ${t.triggers.size} trigger(s) read`);
    if (!missing.length) continue;
    const off = [...t.triggers.values()].map((x) => schema.undone(`trigger:${t.name}.${x.name}`)).find(Boolean) || schema.undone(`trigger:${t.name}`);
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
function definerFunctions({ schema, code, note }) {
  const list = [...schema.functions.values()].flat().filter((f) => f.definer);
  for (const u of schema.unresolved.filter((x) => /security definer|search_path/i.test(x.sql))) note.unsure('T18', 'a script changes functions this check cannot name', ...at(u));
  for (const f of code) if (/\bsecurity\s+definer\b/i.test(f.code)) note.unsure('T18', 'a SECURITY DEFINER function inside program code is not read', f.path, 1);
  if (!list.length) return note.absent('T18', 'no SECURITY DEFINER function in the SQL files');
  note.pass('T18', `Checked ${list.length} SECURITY DEFINER function(s)`);
  for (const f of list) {
    const label = `${f.name}(${f.args.join(', ')})`;
    const p = Array.isArray(f.path) ? f.path.map((s) => s.toLowerCase()).filter(Boolean) : f.path;
    if (p === 'current') note.unsure('T18', `${label}: search_path FROM CURRENT depends on the session that installs it`, ...at(f));
    else if (p === null) {
      const inside = f.bodies.some((b) => /\bsearch_path\b/i.test(b.text));
      if (inside) note.unsure('T18', `${label} sets search_path inside its body, which is not followed`, ...at(f));
      else note.finding('T18', ...at(schema.undone(`path:${f.name}`) || f), `SECURITY DEFINER function ${label} has no fixed search_path; use SET search_path = pg_catalog, pg_temp`);
    } else {
      const own = p.filter((s) => s !== 'pg_catalog' && s !== 'pg_temp');
      if (p.includes('public') || p.includes('$user')) note.finding('T18', ...at(f), `SECURITY DEFINER search_path of ${label} includes writable schema ${p.includes('public') ? 'public' : '"$user"'}; restrict to pg_catalog, pg_temp`);
      else if (p.includes('pg_temp') ? p.at(-1) !== 'pg_temp' : own.length) note.finding('T18', ...at(f), `SECURITY DEFINER search_path of ${label} must name pg_temp last, or a caller's temporary table is found first`);
    }
    const reset = p !== null && schema.doubt(`path:${f.name}`);
    if (reset) note.unsure('T18', `another file resets the search_path of ${label}, and the files do not say which runs last`, ...at(reset));
    const key = `public:${f.name}(${f.args.join()})`;
    if (f.public) note.finding('T18', ...at(schema.undone(key) || f), `${label} is missing REVOKE EXECUTE FROM PUBLIC${schema.undone(key) ? ' (granted to PUBLIC again)' : ''}: any role can run it with the owner's rights`);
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

const RULES = [compatibility, partitions, calibrationAndMounting, shipmentsAndCorrections, recursion, rework, locks, gs1, rowSecurity, auditLedger, definerFunctions, passwordLookup];

module.exports = { FULL_TABLES, LITE_TABLES, RULES, parameterProblem };
