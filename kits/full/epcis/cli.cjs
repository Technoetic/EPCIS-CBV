'use strict';

const path = require('node:path');
const { check, ProfileError } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { readJSON, capture } = require('./input.cjs');
const { compile, queryDocument } = require('./query.cjs');
const { trace } = require('./trace.cjs');
const { eventHash } = require('./hash.cjs');
const { database } = require('./postgres.cjs');
const { envelope } = require('./validate.cjs');
const { foldState } = require('./fold.cjs');
const { queryWindowDisclosure, disclosureForLocalQuery } = require('./contracts.cjs');

const HELP = [
  'EPCIS & CBV • GS1 EPCIS 2.0 • JSON to stdout',
  '  epcis cbv list|lookup|validate|normalize|party|demo [--help]',
  '  epcis demo [--out new.html]',
  '  epcis validate --file document.json [--file another.json] [--target 1.2 | --cbv compliant|compatible]',
  '  epcis hash --file document.json [--index 0]',
  '  epcis trace --root URI [--at instant] [--as-of-record-time instant] [--disclosure] [--single-parent] [--lead-time] [--fail-on-review] (--file document.json ... | DB)',
  '  epcis query [--where query.json] [--effective] [--disclosure] [--budget-milestones] (--file document.json ... | DB)',
  '  epcis fold --file document.json ... [--at instant] [--as-of-record-time instant]',
  '  epcis dl translate --value IDENTIFIER --to dl|urn [--gcp-length N] [--gcp-prefix P=L]',
  '  epcis dl validate --value IDENTIFIER [--gcp-length N]',
  '  epcis dte wrap|verify|secret|mask|prove [--help]',
  '  epcis contracts lotCooccurrence|identifierRetirementChain|queryWindowDisclosure|sensorTraceAnomaly|lineageLeadTime|conformanceSuite|validationReceipt|verifyReceipt|withdrawalImpact|blastRadius|weightedBlastRadius|judgmentProfile|judgmentStaleness|evidenceCoverage|tableReport|signArtifact|verifyArtifact|transparencyLog|transparencyReceipt|transparencyConsistency|verifyTransparency|convertUnit|auditUnit|statusBasis',
  '  epcis capture --file document.json [--policy rollback|proceed] [--cbv compliant|compatible] DB',
  '  epcis serve [--port 0] [--cbv compliant|compatible] DB',
  'DB = --db postgresql://user@127.0.0.1:port/database --plant ID [--pg-bin directory]',
  'Use qa_recall_ro for query or trace. Capture and serve require mes_app_rw.',
  'Use only local lab databases. Supply PGPASSWORD via the environment.',
  'Serve additionally needs PGTRACE_EPCIS_TOKEN and optionally PGTRACE_EPCIS_READ_TOKEN.',
].join('\n');

const flags = {
  demo: ['out'], validate: ['file', 'target', 'cbv'], hash: ['file', 'index'],
  trace: ['file', 'root', 'at', 'as-of-record-time', 'disclosure', 'single-parent', 'lead-time', 'fail-on-review', 'envelope', 'budget-milestones'],
  query: ['file', 'where', 'effective', 'disclosure', 'envelope', 'budget-milestones'],
  capture: ['file', 'policy', 'cbv'], serve: ['port', 'cbv'],
};
const dbOptions = ['db', 'plant', 'pg-bin'];

function options(command, args) {
  check(Object.hasOwn(flags, command), 'epcis', 'unknown command, see --help');
  const accepts = [...flags[command], 'json'];
  if (['serve', 'capture', 'query', 'trace'].includes(command)) accepts.push(...dbOptions);
  const opts = Object.create(null);
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const key = arg.slice(2);
    check(arg.startsWith('--') && accepts.includes(key) && !(key in opts), 'epcis', 'invalid or repeated option');
    if (key === 'effective' || key === 'json' || key === 'disclosure' || key === 'envelope' ||
        key === 'budget-milestones' || key === 'lead-time' || key === 'single-parent' || key === 'fail-on-review') opts[key] = true;
    else {
      const value = args[++i];
      check(value && !value.startsWith('--'), key, 'value required');
      if (key === 'file') files.push(value);
      else opts[key] = value;
    }
  }
  if (dbOptions.some(k => k in opts) || ['capture', 'serve'].includes(command)) {
    check(opts.db && opts.plant && (command === 'capture' || !files.length), 'db', 'specify one source and supply both --db and --plant');
  }
  if (['capture', 'hash'].includes(command)) check(files.length === 1, 'file', 'supply exactly one document');
  if (command !== 'demo' && !opts.db) check(files.length && files.length <= 16, 'file', 'supply 1..16 documents');
  return { opts, files };
}

function example() {
  const sample = key => readJSON(path.join(__dirname, '..', 'examples', 'epcis', key + '.json'));
  const doc = sample('r7'), events = doc.epcisBody.eventList;
  const root = events[0].inputQuantityList[0].epcClass;
  const original = history([doc]);
  const delayed = history([{ ...doc, epcisBody: { eventList: events.filter((_, i) => i !== 3) } }]);
  const corrected = history([doc, doc, sample('r7-correction')]);
  const shipment = compile({ EQ_bizStep: ['shipping'] });
  return {
    fixture: 'R7', events: original.raw.length,
    matches: compile(sample('r7-query'))(original.raw).length,
    shippingHash: eventHash(events[5]),
    lateDelete: { before: trace(delayed, root).shipped, after: trace(original, root).shipped },
    correction: { replayed: corrected.replayed, shippingHistory: shipment(corrected.raw).length,
      effectiveShipments: shipment(corrected.effective).length },
    recall: trace(corrected, root),
  };
}

function legacyRisks(events) {
  return events.flatMap((ev, index) => {
    const features = ['sensorElementList', 'persistentDisposition', 'certificationInfo'].filter(k => k in ev);
    if (ev.type === 'AssociationEvent') features.push(ev.type);
    return features.length ? [{ index, features }] : [];
  });
}

// One row per event, so that one event nobody can hash does not hide the rest.
function hashRow(event, ext, index) {
  if (event?.errorDeclaration) {
    return { index, status: 'declaration', reason: 'a declaration keeps the ID of the event it corrects, so there is nothing to compute' };
  }
  try {
    const digest = eventHash(event, ext);
    const foreign = digest.matches === null && /^ni:/i.test(event.eventID);
    return { index, status: foreign ? 'unsupported' : digest.matches === null ? 'no-hash-id' : digest.matches ? 'match' : 'mismatch', ...digest,
      ...(foreign && { path: 'eventID', reason: 'only SHA-256 IDs of CBV 2.0 can be compared' }) };
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    return { index, status: 'unsupported', code: e.code, path: e.path, reason: e.reason };
  }
}

function hashExit(rows) {
  if (rows.some(x => x.status === 'mismatch')) return 2;
  return rows.some(x => x.status === 'unsupported') || rows.every(x => x.status === 'declaration') ? 3 : 0;
}

function output(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function run(argv) {
  if (argv[0] === 'cbv') return require('./cbv/cli.cjs').run(argv.slice(1));
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) return console.log(HELP);
  const [command, ...args] = argv;
  if (['dl', 'fold', 'dte', 'contracts'].includes(command)) {
    return require('./extras.cjs').runExtra(command, args);
  }
  const { opts, files } = options(command, args);
  if (command === 'demo') {
    if (!opts.out) return output(example());
    check(path.extname(opts.out).toLowerCase() === '.html', 'out', 'use a new HTML file');
    const render = require('./report.cjs').render;
    const fixture = key => readJSON(path.join(__dirname, '..', 'examples', 'epcis', key + '.json'));
    const html = render(fixture('r7'), fixture('r7-correction'));
    require('node:fs').writeFileSync(opts.out, html, { flag: 'wx', encoding: 'utf8' });
    return output({ fixture: 'R7', path: path.resolve(opts.out) });
  }
  if (opts.cbv) {
    require('./cbv/review.cjs').modeName(opts.cbv);
    check(!opts.target, 'target', 'run the 1.2 loss review separately from CBV checks');
  }
  const docs = files.map(readJSON);
  if (command === 'validate' && opts.cbv) return require('./cbv/cli.cjs').validate(docs, opts.cbv);
  const db = opts.db && database({ db: opts.db, plant: opts.plant, pgBin: opts['pg-bin'] });
  if (command === 'serve') {
    const server = await require('./http.cjs').listen(db, { port: opts.port, cbv: opts.cbv,
      token: process.env.PGTRACE_EPCIS_TOKEN, readToken: process.env.PGTRACE_EPCIS_READ_TOKEN });
    return output({ url: 'http://127.0.0.1:' + server.address().port, plant: Number(opts.plant) });
  }
  if (db) await db.ready({ write: command === 'capture' });
  if (command === 'capture') {
    const stats = await capture(db, docs[0], opts.policy, opts.cbv);
    if (stats.rejected) process.exitCode = 2;
    return output(stats);
  }
  if (command === 'hash') {
    const { events, ext } = envelope(docs[0], true);
    if (opts.index !== undefined) {
      check(/^(0|[1-9]\d*)$/.test(opts.index) && Number(opts.index) < events.length, 'index', 'out of range');
      const row = hashRow(events[Number(opts.index)], ext, Number(opts.index));
      process.exitCode = hashExit([row]);
      return output(row);
    }
    const rows = events.map((ev, i) => hashRow(ev, ext, i));
    process.exitCode = hashExit(rows);
    return output(rows);
  }
  if (command === 'query') {
    let where = opts.where ? readJSON(opts.where) : {};
    if (where?.name && where.query && Object.keys(where).length === 2) where = where.query;
    if (db) {
      if (!opts.disclosure) return output(await db.query(where, opts.effective));
      compile(where);
      const base = Object.fromEntries(Object.entries(where).filter(([k]) =>
        !/^(order|eventCountLimit|maxEventCount)/.test(k)));
      const rawDoc = await db.query(base, opts.effective);
      const matched = rawDoc.epcisBody.queryResults.resultsBody.eventList;
      const resultEvents = compile(where)(matched);
      const doc = { ...rawDoc, epcisBody: { queryResults: { queryName: rawDoc.epcisBody.queryResults.queryName,
        resultsBody: { eventList: resultEvents } } } };
      const ignoredBySql = Object.keys(base).filter(k =>
        /^(EQ_persistentDisposition_|EQ_(bizTransaction|source|destination)_|(GE|LT)_errorDeclaration_Time)/.test(k));
      doc.disclosure = disclosureForLocalQuery(where, matched, resultEvents, {
        effective: !!opts.effective, appliedBy: 'cli+sql', sqlScanLimit: 10000, ignoredBySql,
        ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
        ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}),
      });
      return output(doc);
    }
    const h = history(docs);
    check(!opts.effective || !h.unresolved.length, 'correctiveEventIDs', 'include missing corrective events for the effective view');
    const events = opts.effective ? h.effective : h.raw;
    const resultEvents = compile(where)(events);
    const doc = queryDocument(h.context, resultEvents);
    if (opts.disclosure) doc.disclosure = disclosureForLocalQuery(where, events, resultEvents,
      { effective: !!opts.effective,
        ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
        ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}) });
    return output(doc);
  }
  const inputDocs = db ? [await db.query({})] : docs;
  let h = history(inputDocs);
  if (command === 'trace') {
    const asOfRecord = opts['as-of-record-time'];
    if (asOfRecord !== undefined) h = foldState(inputDocs, { eventTime: opts.at, recordTime: asOfRecord });
    const result = trace(h, opts.root, opts.at, { leadTime: opts['lead-time'] === true,
      singleParent: opts['single-parent'] === true, disclosure: opts.disclosure === true });
    if (opts.disclosure) {
      result.disclosure = queryWindowDisclosure({
        filtersApplied: [
          { param: 'root', value: opts.root },
          ...(opts.at !== undefined ? [{ param: 'at', value: opts.at }] : []),
          ...(asOfRecord !== undefined ? [{ param: 'as_of_record_time', value: asOfRecord }] : []),
        ],
        order: null,
        eventWindow: opts.at !== undefined ? { at: opts.at } : null,
        recordWindow: asOfRecord !== undefined ? { at: asOfRecord } : null,
        effective: true, limits: {}, truncated: false, appliedBy: 'cli',
        warnings: result.alerts.map(({ reason, ...details }) => ({ code: reason, ...details })),
        ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
        ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}),
      });
    }
    output(result);
    if (result.reviewRequired) {
      const reasons = [...new Set(result.alerts.map(a => a.reason))];
      console.error('epcis: review required — ' + reasons.length + ' reason(s): ' + reasons.join(', '));
      if (opts['fail-on-review']) process.exitCode = 2;
    }
    return undefined;
  }
  const result = { profile: 'pg-traceability/epcis/2.0', valid: true, documents: docs.length,
    assertionsAndDeclarations: h.raw.length, effective: h.effective.length, replayed: h.replayed,
    absentOriginals: h.absentOriginals, unresolvedCorrections: h.unresolved,
    byType: Object.fromEntries([...new Set(h.raw.map(e => e.type))].map(k => [k, h.raw.filter(e => e.type === k).length])) };
  if (opts.target) {
    check(opts.target === '1.2', 'target', 'only the optional 1.2 loss review is supported');
    result.lossReview = { target: '1.2', conversionPerformed: false, risks: docs.map(d => legacyRisks(envelope(d, true).events)) };
    if (result.lossReview.risks.some(x => x.length)) process.exitCode = 2;
  }
  return output(result);
}

function report(error) {
  console.error(error instanceof ProfileError ? error.message : error.code || 'EPCIS operation failed');
  process.exitCode = 1;
}

if (require.main === module) run(process.argv.slice(2)).catch(report);
module.exports = { run, report, example, legacyRisks, commands: Object.freeze(['cbv', 'dl', 'fold', 'dte', 'contracts', ...Object.keys(flags)]) };
