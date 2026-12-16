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

const HELP = [
  'EPCIS & CBV • GS1 EPCIS 2.0 • JSON to stdout',
  '  epcis cbv list|lookup|validate|normalize|party|demo [--help]',
  '  epcis demo [--out new.html]',
  '  epcis validate --file document.json [--file another.json] [--target 1.2 | --cbv compliant|compatible]',
  '  epcis hash --file document.json [--index 0]',
  '  epcis trace --root URI [--at instant] (--file document.json ... | DB)',
  '  epcis query [--where query.json] [--effective] (--file document.json ... | DB)',
  '  epcis capture --file document.json [--policy rollback|proceed] [--cbv compliant|compatible] DB',
  '  epcis serve [--port 0] [--cbv compliant|compatible] DB',
  'DB = --db postgresql://user@127.0.0.1:port/database --plant ID [--pg-bin directory]',
  'Use qa_recall_ro for query or trace. Capture and serve require mes_app_rw.',
  'Use only local lab databases. Supply PGPASSWORD via the environment.',
  'Serve additionally needs PGTRACE_EPCIS_TOKEN and optionally PGTRACE_EPCIS_READ_TOKEN.',
].join('\n');

const flags = {
  demo: ['out'], validate: ['file', 'target', 'cbv'], hash: ['file', 'index'],
  trace: ['file', 'root', 'at'], query: ['file', 'where', 'effective'],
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
    if (key === 'effective' || key === 'json') opts[key] = true;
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

function output(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function run(argv) {
  if (argv[0] === 'cbv') return require('./cbv/cli.cjs').run(argv.slice(1));
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) return console.log(HELP);
  const [command, ...args] = argv;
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
      const digest = eventHash(events[Number(opts.index)], ext);
      if (digest.matches === false) process.exitCode = 2;
      return output(digest);
    }
    const hashes = events.map(ev => eventHash(ev, ext));
    if (hashes.some(x => x.matches === false)) process.exitCode = 2;
    return output(hashes);
  }
  if (command === 'query') {
    let where = opts.where ? readJSON(opts.where) : {};
    if (where?.name && where.query && Object.keys(where).length === 2) where = where.query;
    if (db) return output(await db.query(where, opts.effective));
    const h = history(docs);
    check(!opts.effective || !h.unresolved.length, 'correctiveEventIDs', 'include missing corrective events for the effective view');
    return output(queryDocument(h.context, compile(where)(opts.effective ? h.effective : h.raw)));
  }
  const h = history(db ? [await db.query({})] : docs);
  if (command === 'trace') return output(trace(h, opts.root, opts.at));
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
module.exports = { run, report, example, legacyRisks, commands: Object.freeze(['cbv', ...Object.keys(flags)]) };
