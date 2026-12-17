'use strict';

const path = require('node:path');
const { check, ProfileError } = require('./profile.cjs');
const { readJSON } = require('./input.cjs');
const { history } = require('./history.cjs');
const { foldState } = require('./fold.cjs');
const { compile, queryDocument } = require('./query.cjs');
const {
  toDigitalLink, toUrn, translate, inspectIdentifier, schemes,
} = require('./digitallink.cjs');
const {
  wrapDte, verifyDte, maskEvents, verifyConnectivity, collectIdentifiers,
} = require('./dte.cjs');
const {
  queryWindowDisclosure, disclosureForLocalQuery,
  lotCooccurrence, identifierRetirementChain, sensorTraceAnomaly,
} = require('./contracts.cjs');

function output(value) {
  console.log(JSON.stringify(value, null, 2));
}

function readFiles(files, min = 1, max = 16) {
  check(Array.isArray(files) && files.length >= min && files.length <= max, 'file',
    min === max ? `supply exactly ${min} document` : `supply ${min}..${max} documents`, 'InvalidInput');
  return files.map(file => ({ file, doc: readJSON(file) }));
}

function parseArgs(args, { values = [], bools = [], repeat = [] } = {}) {
  const opts = Object.create(null);
  const reps = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    check(arg.startsWith('--'), 'option', 'unexpected argument: ' + arg, 'InvalidInput');
    const key = arg.slice(2);
    check([...values, ...bools].includes(key), 'option', 'unknown option: ' + arg, 'InvalidInput');
    if (bools.includes(key)) {
      check(!(key in opts), 'option', 'repeated option: ' + arg, 'InvalidInput');
      opts[key] = true;
    } else {
      const value = args[++i];
      check(value !== undefined && !value.startsWith('--'), key, 'value required', 'InvalidInput');
      if (repeat.includes(key)) {
        if (!reps[key]) reps[key] = [];
        reps[key].push(value);
      } else {
        check(!(key in opts), 'option', 'repeated option: ' + arg, 'InvalidInput');
        opts[key] = value;
      }
    }
  }
  return { opts, reps };
}

function gcpOptions(opts, reps) {
  const options = {};
  if (opts['gcp-length'] !== undefined) {
    const n = Number(opts['gcp-length']);
    check(Number.isSafeInteger(n), 'gcp-length', 'expected an integer', 'InvalidInput');
    options.gcpLength = n;
  }
  if (opts['gcp-table'] !== undefined) options.gcpTable = readJSON(opts['gcp-table']);
  if (reps['gcp-prefix'] && reps['gcp-prefix'].length) {
    const table = { ...(options.gcpTable || {}) };
    for (const item of reps['gcp-prefix']) {
      const m = /^(\d{6,12})=(\d{1,2})$/.exec(item);
      check(m, 'gcp-prefix', 'use <6..12-digit prefix>=<GCP length>', 'InvalidInput');
      table[m[1]] = Number(m[2]);
    }
    options.gcpTable = table;
  }
  return options;
}

function runDl(args) {
  check(args.length > 0, 'dl', 'use dl translate|validate|schemes', 'InvalidInput');
  const sub = args[0];
  if (sub === 'schemes') {
    output({ profile: 'epcis/digital-link/1.0', count: schemes().length, schemes: schemes() });
    return;
  }
  check(['translate', 'validate'].includes(sub), 'dl', 'use dl translate|validate|schemes', 'InvalidInput');
  const rest = args.slice(1);
  let positional = null;
  const filtered = [];
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--') && positional === null && i === 0 && sub === 'translate') {
      positional = rest[i]; continue;
    }
    filtered.push(rest[i]);
  }
  const { opts, reps } = parseArgs(filtered, {
    values: ['value', 'to', 'gcp-length', 'gcp-table'], bools: ['json'], repeat: ['gcp-prefix'],
  });
  const value = positional ?? opts.value;
  check(typeof value === 'string' && value.length > 0, 'value', 'supply --value or a positional identifier', 'InvalidInput');
  const gcp = gcpOptions(opts, reps);
  if (sub === 'translate') {
    check(['dl', 'urn'].includes(opts.to), 'to', 'supply --to dl or --to urn', 'InvalidInput');
    try {
      const result = translate(value, { to: opts.to, ...gcp });
      output(result);
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      output({ ok: false, code: e.code || 'InvalidInput', reason: e.reason || e.message });
      process.exitCode = 2;
    }
    return;
  }
  const result = inspectIdentifier(value, gcp);
  output(result);
  if (!result.ok) process.exitCode = 2;
}

function runFold(args) {
  const { opts, reps } = parseArgs(args, {
    values: ['file', 'at', 'as-of-record-time'], bools: ['json'], repeat: ['file'],
  });
  const files = reps.file || [];
  const docs = readFiles(files).map(x => x.doc);
  const folded = foldState(docs, { eventTime: opts.at, recordTime: opts['as-of-record-time'] });
  output({
    profile: 'epcis/fold-state/1.0',
    asOf: folded.asOf,
    counts: folded.bitemporal.counts,
    stateDigest: folded.bitemporal.stateDigest,
    effectiveEventIDs: folded.bitemporal.effectiveEventIDs,
    reviewRequired: folded.unresolved.length > 0 || folded.absentOriginals.length > 0,
    effective: folded.effective,
    declarations: folded.raw.filter(e => e.errorDeclaration),
    absentOriginals: folded.absentOriginals,
    unresolvedCorrections: folded.unresolved,
    ignored: folded.bitemporal.ignored,
    unknownRecordTime: folded.bitemporal.unknownRecordTime,
    unresolvedDetails: folded.bitemporal.unresolvedDetails,
    absentOriginalDetails: folded.bitemporal.absentOriginalDetails,
  });
  if (folded.unresolved.length || folded.absentOriginals.length) process.exitCode = 2;
}

function runDte(args) {
  check(args.length > 0, 'dte', 'use dte wrap|verify|mask|prove', 'InvalidInput');
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === 'wrap') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'id', 'issuer', 'issuer-name', 'valid-from', 'valid-until', 'name', 'untp-context'],
      bools: ['json'], repeat: ['file'],
    });
    check(reps.file && reps.file.length, 'file', 'supply 1..16 EPCIS documents', 'InvalidInput');
    check(opts.id, 'id', 'supply --id <credential URI>', 'InvalidInput');
    check(opts.issuer, 'issuer', 'supply --issuer <DID>', 'InvalidInput');
    check(opts['issuer-name'], 'issuer-name', 'supply --issuer-name <name>', 'InvalidInput');
    const docs = readFiles(reps.file).map(x => x.doc);
    const credential = wrapDte(docs, {
      id: opts.id, issuer: opts.issuer, issuerName: opts['issuer-name'],
      name: opts.name, validFrom: opts['valid-from'], validUntil: opts['valid-until'],
      untpContext: opts['untp-context'],
    });
    output(credential);
    return;
  }
  if (sub === 'verify') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'source'], bools: ['json'], repeat: ['file', 'source'],
    });
    const files = reps.file || [];
    readFiles(files, 1, 1);
    const credential = readJSON(files[0]);
    const sourceDocs = reps.source && reps.source.length ? readFiles(reps.source).map(x => x.doc) : undefined;
    const report = verifyDte(credential, sourceDocs ? { documents: sourceDocs } : {});
    output(report);
    if (!report.valid) process.exitCode = 2;
    return;
  }
  if (sub === 'mask') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'party-map'], bools: ['json'], repeat: ['file'],
    });
    const files = reps.file || [];
    const docs = readFiles(files).map(x => x.doc);
    const partyMap = opts['party-map'] ? readJSON(opts['party-map']) : {};
    check(partyMap && typeof partyMap === 'object' && !Array.isArray(partyMap), 'party-map',
      'expected a JSON object mapping identifier URI to DID', 'InvalidInput');
    output(maskEvents(docs, { partyMap }));
    return;
  }
  if (sub === 'prove') {
    const { opts, reps } = parseArgs(rest, {
      values: ['masked', 'original', 'uri'], bools: ['json'], repeat: ['original', 'uri'],
    });
    check(opts.masked, 'masked', 'supply --masked <masked.json>', 'InvalidInput');
    const masked = readJSON(opts.masked);
    const candidates = reps.uri && reps.uri.length
      ? reps.uri
      : collectIdentifiers(readFiles(reps.original || []).map(x => x.doc));
    const result = verifyConnectivity(masked, candidates);
    output(result);
    if (!result.linked) process.exitCode = 2;
    return;
  }
  throw new ProfileError('dte', 'use dte wrap|verify|mask|prove', 'InvalidInput');
}

function numberOpt(opts, key) {
  if (opts[key] === undefined) return undefined;
  const n = Number(opts[key]);
  check(Number.isFinite(n), key, 'expected a number', 'InvalidInput');
  return n;
}

function runContracts(args) {
  check(args.length > 0, 'contracts',
    'use contracts lotCooccurrence|identifierRetirementChain|queryWindowDisclosure|sensorTraceAnomaly', 'InvalidInput');
  const name = args[0], rest = args.slice(1);
  if (name === 'lotCooccurrence') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'root', 'ge-event-time', 'lt-event-time', 'min-count', 'rare-threshold',
        'resources', 'at', 'as-of-record-time'], bools: ['json'], repeat: ['file'],
    });
    const docs = readFiles(reps.file || []).map(x => x.doc);
    const window = (opts['ge-event-time'] || opts['lt-event-time'])
      ? { ge: opts['ge-event-time'], lt: opts['lt-event-time'] } : undefined;
    const resources = opts.resources ? opts.resources.split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const minCount = numberOpt(opts, 'min-count');
    const rareThreshold = numberOpt(opts, 'rare-threshold');
    const result = lotCooccurrence(docs, {
      root: opts.root, window, resources,
      ...(minCount !== undefined ? { minCount } : {}),
      ...(rareThreshold !== undefined ? { rareThreshold } : {}),
      ...((opts.at !== undefined || opts['as-of-record-time'] !== undefined)
        ? { fold: { eventTime: opts.at, recordTime: opts['as-of-record-time'] } } : {}),
    });
    output(result);
    return;
  }
  if (name === 'identifierRetirementChain') {
    const { opts, reps } = parseArgs(rest, {
      values: ['identifier', 'term-group', 'term', 'event-id', 'file'], bools: ['json'], repeat: ['file'],
    });
    const input = {};
    if (opts.identifier !== undefined) input.identifier = opts.identifier;
    if (opts.term !== undefined) input.term = { group: opts['term-group'], value: opts.term };
    if (opts['event-id'] !== undefined) input.eventID = opts['event-id'];
    check(Object.keys(input).length > 0, 'contracts',
      'supply --identifier, --term or --event-id', 'InvalidInput');
    const docs = reps.file && reps.file.length ? readFiles(reps.file).map(x => x.doc) : [];
    const result = identifierRetirementChain(input, { documents: docs });
    output(result);
    return;
  }
  if (name === 'queryWindowDisclosure') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'where', 'at', 'as-of-record-time'], bools: ['effective', 'json'], repeat: ['file'],
    });
    const docs = readFiles(reps.file || []).map(x => x.doc);
    const where = opts.where ? readJSON(opts.where) : {};
    const h = (opts.at !== undefined || opts['as-of-record-time'] !== undefined)
      ? foldState(docs, { eventTime: opts.at, recordTime: opts['as-of-record-time'] })
      : history(docs);
    if (opts.effective) check(!h.unresolved.length, 'correctiveEventIDs', 'include missing corrective events for the effective view', 'InvalidInput');
    const events = opts.effective ? h.effective : h.raw;
    const resultEvents = compile(where)(events);
    const doc = queryDocument(h.context, resultEvents);
    doc.disclosure = disclosureForLocalQuery(where, events, resultEvents, { effective: !!opts.effective });
    output(doc);
    return;
  }
  if (name === 'sensorTraceAnomaly') {
    const { opts, reps } = parseArgs(rest, {
      values: ['file', 'root', 'ge-event-time', 'lt-event-time', 'window-size', 'step', 'k',
        'distance', 'normalize', 'min-points', 'threshold', 'time-gap-factor', 'at', 'as-of-record-time'],
      bools: ['json'], repeat: ['file'],
    });
    const docs = readFiles(reps.file || []).map(x => x.doc);
    const window = (opts['ge-event-time'] || opts['lt-event-time'])
      ? { ge: opts['ge-event-time'], lt: opts['lt-event-time'] } : undefined;
    const numeric = {};
    for (const key of ['window-size', 'step', 'k', 'min-points', 'threshold', 'time-gap-factor']) {
      const v = numberOpt(opts, key);
      if (v !== undefined) numeric[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    }
    const result = sensorTraceAnomaly(docs, {
      root: opts.root, window,
      distance: opts.distance, normalize: opts.normalize,
      ...numeric,
      ...((opts.at !== undefined || opts['as-of-record-time'] !== undefined)
        ? { fold: { eventTime: opts.at, recordTime: opts['as-of-record-time'] } } : {}),
    });
    output(result);
    return;
  }
  throw new ProfileError('contracts', 'unknown contract: ' + name, 'InvalidInput');
}

function runExtra(command, args) {
  if (command === 'dl') return runDl(args);
  if (command === 'fold') return runFold(args);
  if (command === 'dte') return runDte(args);
  if (command === 'contracts') return runContracts(args);
  throw new ProfileError('epcis', 'unknown command', 'InvalidInput');
}

module.exports = { runExtra, runDl, runFold, runDte, runContracts };
