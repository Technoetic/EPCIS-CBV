'use strict';

// Opt-in assurance layer (v0.10.0). Nothing here runs unless a caller asks:
// the default validate/trace output stays byte-identical to v0.9.0.
//
// Three patterns, reimplemented locally:
//  1. ASTRA-style conformance cases: each invalid document violates exactly
//     one rule and declares the expected (error code, JSON Pointer) pair.
//  2. FlashProve-style ruleset commitment: a validation receipt pins the
//     hash of the rules that produced the verdict, so a later ruleset
//     change is detectable. This is a hash commitment, not a zk proof.
//  3. SpannerCG-style blast radius: deterministic graph reachability with
//     exact/estimated accuracy tiers, census exclusion and an output
//     budget. No external graph service is involved.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { check, uri } = require('./profile.cjs');
const { review } = require('./cbv/review.cjs');
const { history } = require('./history.cjs');
const { canonicalJson, maskEvents } = require('./dte.cjs');

const sha256Hex = text => createHash('sha256').update(text).digest('hex');
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------
// 1. Conformance suite
// ---------------------------------------------------------------------------

const SERIAL = 'https://id.gs1.org/01/09520123456795/21/1001';
const LOT = 'https://id.gs1.org/01/09520123456795/10/R7';
const SSCC = 'https://id.gs1.org/00/095201234567891235';

function baseDocument() {
  return {
    '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld'],
    type: 'EPCISDocument',
    schemaVersion: '2.0',
    creationDate: '2026-12-16T17:30:00+09:00',
    epcisBody: {
      eventList: [{
        type: 'ObjectEvent',
        eventID: 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab7000aa',
        eventTime: '2026-12-16T13:00:00+09:00',
        eventTimeZoneOffset: '+09:00',
        action: 'OBSERVE',
        bizStep: 'shipping',
        disposition: 'in_transit',
        epcList: [SERIAL],
      }],
    },
  };
}

const ev = doc => doc.epcisBody.eventList[0];
const EVENT = '/epcisBody/eventList/0/';
const REPORT = EVENT + 'sensorElementList/0/sensorReport/0';
const EXT = 'https://example.org/vocab/';
const OTHER_ID = 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab7000bb';
const sense = report => doc => { ev(doc).sensorElementList = [{ sensorReport: [report] }]; };
const declaration = (reason, ...correctiveEventIDs) => ({ declarationTime: '2026-12-16T14:00:00+09:00', reason,
  ...(correctiveEventIDs.length ? { correctiveEventIDs } : {}) });

// Each case mutates the valid base document in exactly one place. The
// expected pair is the single error the compliant review must report.
const CASES = [
  { id: 'unknown-bizstep', rule: 'CBV code value must exist in its vocabulary',
    expect: { code: 'UnknownTerm', pointer: '/epcisBody/eventList/0/bizStep' },
    mutate: doc => { ev(doc).bizStep = 'teleporting'; } },
  { id: 'wrong-vocabulary-disposition', rule: 'A term from another vocabulary is not a disposition',
    expect: { code: 'WrongVocabulary', pointer: '/epcisBody/eventList/0/disposition' },
    mutate: doc => { ev(doc).disposition = 'shipping'; } },
  { id: 'missing-bizstep', rule: 'Compliant profile requires a business step on every event',
    expect: { code: 'MissingBizStep', pointer: '/epcisBody/eventList/0/bizStep' },
    mutate: doc => { delete ev(doc).bizStep; } },
  { id: 'unit-dimension-mismatch', rule: 'Sensor unit dimension must match the measurement type',
    expect: { code: 'UnitMismatch', pointer: '/epcisBody/eventList/0/sensorElementList/0/sensorReport/0/uom' },
    mutate: doc => {
      ev(doc).sensorElementList = [{ sensorReport: [{ type: 'Voltage', value: 3.3, uom: 'CEL' }] }];
    } },
  { id: 'component-without-unit', rule: 'A sensor component requires a numeric value and a unit',
    expect: { code: 'ComponentFields', pointer: '/epcisBody/eventList/0/sensorElementList/0/sensorReport/0/component' },
    mutate: doc => {
      ev(doc).sensorElementList = [{ sensorReport: [{ type: 'Temperature', value: 4, component: 'x' }] }];
    } },
  { id: 'unknown-event-type', rule: 'Event type must be one of the five EPCIS event types',
    expect: { code: 'EPCISProfile', pointer: '/epcisBody/eventList/0/type' },
    mutate: doc => { ev(doc).type = 'TeleportEvent'; } },
  { id: 'duplicate-epc', rule: 'An EPC list must not repeat a member',
    expect: { code: 'EPCISProfile', pointer: '/epcisBody/eventList/0/epcList' },
    mutate: doc => { ev(doc).epcList = [SERIAL, SERIAL]; } },
  { id: 'negative-quantity', rule: 'A quantity must be a positive count or amount',
    expect: { code: 'EPCISProfile', pointer: '/epcisBody/eventList/0/quantityList/0' },
    mutate: doc => { ev(doc).quantityList = [{ epcClass: LOT, quantity: -1 }]; } },
  { id: 'lot-in-epclist', rule: 'A class identifier must not appear where an object identifier is required',
    expect: { code: 'IdentifierRole', pointer: '/epcisBody/eventList/0/epcList/0' },
    mutate: doc => { ev(doc).epcList = [LOT]; } },
  { id: 'receiving-in-transit', rule: 'Receiving with an in_transit disposition needs partner confirmation',
    expect: { code: 'ReceivingInTransit', pointer: '/epcisBody/eventList/0/disposition' },
    mutate: doc => { ev(doc).bizStep = 'receiving'; },
    severity: 'warning' },
  // Every code the review can report has a case below or above, so that a
  // rule that is renamed, disabled or downgraded fails the suite.
  { id: 'empty-bizstep', rule: 'A vocabulary term is a non-empty string',
    expect: { code: 'InvalidTerm', pointer: EVENT + 'bizStep' },
    mutate: doc => { ev(doc).bizStep = ''; } },
  { id: 'removed-bizstep', rule: 'A term removed from CBV 2.0 is not accepted',
    expect: { code: 'RemovedTerm', pointer: EVENT + 'bizStep' },
    mutate: doc => { ev(doc).bizStep = 'transforming'; } },
  { id: 'typed-urn-bizstep', rule: 'A typed CBV URN is not an EPCIS JSON spelling',
    expect: { code: 'LegacyUrn', pointer: EVENT + 'bizStep' },
    mutate: doc => { ev(doc).bizStep = 'urn:epcglobal:cbv:bizstep:shipping'; } },
  { id: 'minted-gs1-term', rule: 'A term cannot be minted in a GS1 namespace',
    expect: { code: 'ReservedNamespace', pointer: EVENT + 'bizStep' },
    mutate: doc => { ev(doc).bizStep = 'https://ref.gs1.org/cbv/BizStep-teleporting'; } },
  { id: 'prefix-into-gs1-namespace', rule: 'An extension prefix cannot reach a GS1 namespace',
    expect: { code: 'ReservedNamespace', pointer: EVENT + 'bizStep' },
    mutate: doc => {
      doc['@context'].push({ ext: 'https://ref.gs1.org/cbv/' });
      ev(doc).bizStep = 'ext:BizStep-shipping';
    } },
  { id: 'undeclared-prefix', rule: 'An extension prefix must be declared in the context',
    expect: { code: 'UnboundPrefix', pointer: EVENT + 'bizStep' },
    mutate: doc => { ev(doc).bizStep = 'ext:teleporting'; } },
  { id: 'unsupported-prefix', rule: 'Only ext and x_name prefixes are extension prefixes',
    expect: { code: 'UnboundPrefix', pointer: EVENT + 'bizStep' },
    mutate: doc => { ev(doc).bizStep = 'foo:teleporting'; } },
  { id: 'curie-bizstep', rule: 'A CURIE outside measurements is normalized to a web URI before capture',
    expect: { code: 'CurieRequiresWeb', pointer: EVENT + 'bizStep' },
    mutate: doc => {
      doc['@context'].push({ x_partner: EXT });
      ev(doc).bizStep = 'x_partner:unloading';
    } },
  { id: 'private-bizstep', rule: 'A private term is held for the partner when sending',
    expect: { code: 'PrivateTerm', pointer: EVENT + 'bizStep' },
    mutate: doc => { ev(doc).bizStep = EXT + 'unloading'; } },
  { id: 'deprecated-disposition', rule: 'A deprecated term is reported for review',
    expect: { code: 'DeprecatedTerm', pointer: EVENT + 'disposition' },
    mutate: doc => { ev(doc).disposition = 'no_pedigree_match'; },
    severity: 'warning' },
  { id: 'legacy-voc-measurement', rule: 'A measurement uses the ref.gs1.org vocabulary',
    expect: { code: 'LegacyVocNamespace', pointer: REPORT + '/type' },
    mutate: sense({ type: 'https://gs1.org/voc/Temperature', value: 4, uom: 'CEL' }) },
  { id: 'urn-measurement', rule: 'A custom measurement is a web URI or a declared CURIE',
    expect: { code: 'MeasurementURI', pointer: REPORT + '/type' },
    mutate: sense({ type: 'urn:example:Probe', value: 4 }) },
  { id: 'short-sscc', rule: 'EPC URN components have the lengths of their scheme',
    expect: { code: 'IdentifierSyntax', pointer: EVENT + 'epcList/0' },
    mutate: doc => { ev(doc).epcList = ['urn:epc:id:sscc:0614141.123456789']; } },
  { id: 'party-named-by-sgln', rule: 'A party named by a location number is reported for review',
    expect: { code: 'LegacyPartySGLN', pointer: EVENT + 'destinationList/0/destination' },
    mutate: doc => {
      ev(doc).destinationList = [{ type: 'owning_party', destination: 'urn:epc:id:sgln:0614141.00001.0' }];
    },
    severity: 'warning' },
  { id: 'opaque-event-id', rule: 'An event ID is a UUID URN or a CBV event hash',
    expect: { code: 'EventIDShape', pointer: EVENT + 'eventID' },
    mutate: doc => { ev(doc).eventID = 'https://example.org/event/E1'; } },
  { id: 'inferred-current-completeness', rule: 'Completeness is current only when verified on unpacking',
    expect: { code: 'CompletenessUse', pointer: EVENT + 'disposition' },
    mutate: doc => { ev(doc).disposition = 'completeness_inferred'; } },
  { id: 'verified-without-inspection', rule: 'Persistent verified completeness requires an inspection',
    expect: { code: 'VerifyByInspection', pointer: EVENT + 'persistentDisposition/set/0' },
    mutate: doc => { ev(doc).persistentDisposition = { set: ['completeness_verified'] }; } },
  { id: 'inferred-without-observation', rule: 'Persistent inferred completeness requires an observation',
    expect: { code: 'InferByObservation', pointer: EVENT + 'persistentDisposition/set/0' },
    mutate: doc => {
      ev(doc).action = 'ADD';
      ev(doc).persistentDisposition = { set: ['completeness_inferred'] };
    } },
  { id: 'aggregation-persistent-state', rule: 'An aggregation has no unambiguous persistent state target',
    expect: { code: 'AggregationStateTarget', pointer: EVENT + 'persistentDisposition' },
    mutate: doc => {
      const { epcList, ...event } = ev(doc);
      doc.epcisBody.eventList[0] = { ...event, type: 'AggregationEvent', parentID: SSCC, childEPCs: epcList,
        persistentDisposition: { set: ['completeness_inferred'] } };
    } },
  { id: 'deviation-without-mean', rule: 'A standard deviation needs its mean',
    expect: { code: 'MeanRequired', pointer: REPORT + '/sDev' },
    mutate: sense({ type: 'Temperature', value: 4, uom: 'CEL', sDev: 0 }) },
  { id: 'percentile-without-rank', rule: 'A percentile needs both its rank and its value',
    expect: { code: 'PercentilePair', pointer: REPORT },
    mutate: sense({ type: 'Temperature', percValue: 4, uom: 'CEL' }) },
  { id: 'unit-without-quantity', rule: 'A unit needs a measured quantity',
    expect: { code: 'UnitWithoutQuantity', pointer: REPORT + '/uom' },
    mutate: sense({ type: 'Temperature', uom: 'CEL' }) },
  { id: 'unreviewed-unit', rule: 'A unit outside the reviewed table is reported for review',
    expect: { code: 'UnitNotChecked', pointer: REPORT + '/uom' },
    mutate: sense({ type: 'Temperature', value: 4, uom: 'XYZ' }),
    severity: 'warning' },
  { id: 'organism-and-substance', rule: 'One report describes a microorganism or a substance',
    expect: { code: 'ExclusiveSensorSubjects', pointer: REPORT },
    mutate: sense({ type: 'Temperature', value: 4, uom: 'CEL',
      microorganism: 'https://www.ncbi.nlm.nih.gov/taxonomy/1',
      chemicalSubstance: 'https://identifiers.org/inchikey:CZMRCDWAGMRECN-UGDNZRGBSA-N' }) },
  { id: 'unregistered-substance', rule: 'A substance is an InChIKey URI',
    expect: { code: 'SubstanceIdentifier', pointer: REPORT + '/chemicalSubstance' },
    mutate: sense({ type: 'Temperature', value: 4, uom: 'CEL', chemicalSubstance: EXT + 'water' }) },
  { id: 'unregistered-organism', rule: 'A microorganism is an NCBI taxonomy URI',
    expect: { code: 'TaxonomyIdentifier', pointer: REPORT + '/microorganism' },
    mutate: sense({ type: 'Temperature', value: 4, uom: 'CEL', microorganism: EXT + 'mould' }) },
  { id: 'alert-without-value', rule: 'An alert carries one boolean or URI value',
    expect: { code: 'AlertValue', pointer: REPORT + '/exception' },
    mutate: sense({ type: 'Temperature', exception: 'ALARM_CONDITION' }) },
  { id: 'invalid-creation-date', rule: 'The document envelope is checked before its events',
    expect: { code: 'EPCISProfile', pointer: '/creationDate' },
    mutate: doc => { doc.creationDate = '2026-02-30T00:00:00Z'; } },
  { id: 'did-not-occur-with-correction', rule: 'An event that did not occur has no replacement',
    expect: { code: 'DidNotOccurWithCorrection', pointer: EVENT + 'errorDeclaration/correctiveEventIDs' },
    mutate: doc => { ev(doc).errorDeclaration = declaration('did_not_occur', OTHER_ID); } },
  // Findings about the combined history have no single place in a document.
  { id: 'declaration-without-original', rule: 'A declaration without its original is reported for review',
    expect: { code: 'AbsentOriginal', pointer: null },
    mutate: doc => { ev(doc).errorDeclaration = declaration('incorrect_data'); },
    severity: 'warning' },
  { id: 'missing-replacement', rule: 'A correction that names an absent event is reported for review',
    expect: { code: 'UnresolvedCorrection', pointer: null },
    mutate: doc => {
      doc.epcisBody.eventList.push({ ...ev(doc), errorDeclaration: declaration('incorrect_data', OTHER_ID) });
    },
    severity: 'warning' },
  { id: 'event-id-reused', rule: 'One event ID cannot hold two different events',
    expect: { code: 'Conflict', pointer: null },
    mutate: doc => { doc.epcisBody.eventList.push({ ...ev(doc), disposition: 'in_progress' }); } },
];

function pointerOf(findingPath) {
  // documents[0].eventList[0].bizStep -> /epcisBody/eventList/0/bizStep
  // documents[0].creationDate -> /creationDate. A finding about the combined
  // history of all documents (correctiveEventIDs) points into none of them.
  const rest = findingPath.replace(/^documents\[\d+\]\./, '');
  if (rest === findingPath) return null;
  const parts = rest.split('.').flatMap(part => {
    const m = /^([^\[]+)((?:\[\d+\])*)$/.exec(part);
    if (!m) return [part];
    return [m[1], ...[...m[2].matchAll(/\[(\d+)\]/g)].map(x => x[1])];
  });
  return (parts[0] === 'eventList' ? '/epcisBody/' : '/') + parts.join('/');
}

function conformanceCases() {
  return CASES.map(({ id, rule, expect, severity }) =>
    ({ id, rule, expect, severity: severity || 'error' }));
}

function runConformance() {
  const base = review([baseDocument()], 'compliant');
  const results = CASES.map(c => {
    const doc = baseDocument();
    c.mutate(doc);
    const report = review([doc], 'compliant');
    const severity = c.severity || 'error';
    const hits = report.findings.filter(f => f.severity === severity);
    const others = report.findings.filter(f => f.severity !== severity);
    const matched = hits.length === 1 && hits[0].code === c.expect.code &&
      pointerOf(hits[0].path) === c.expect.pointer;
    // Single-rule isolation: no other finding of either severity.
    const isolated = hits.length === 1 && others.length === 0;
    return { id: c.id, rule: c.rule, expect: c.expect, severity,
      actual: hits.map(f => ({ code: f.code, pointer: pointerOf(f.path) })),
      extraFindings: others.map(f => ({ severity: f.severity, code: f.code, pointer: pointerOf(f.path) })),
      pass: matched && isolated };
  });
  return {
    schema: 'epcis/conformance/1.0',
    profile: 'epcis/cbv/2.0/compliant',
    baseValid: base.valid && base.errors === 0 && base.warnings === 0,
    cases: results.length,
    passed: results.filter(r => r.pass).length,
    results,
  };
}

// ---------------------------------------------------------------------------
// 2. Ruleset commitment receipt
// ---------------------------------------------------------------------------

const VALIDATOR_VERSION = 'epcis-assurance/1.0.0';
const RECEIPT_LIMITS = [
  'The receipt proves which ruleset produced the verdict; it does not prove the recorded movement happened.',
  'A matching ruleset hash means the rules did not change, not that the verdict was correct.',
  'This is a SHA-256 hash commitment, not a zero-knowledge proof.',
];

function fileDigest(rel) {
  return 'sha256:' + sha256Hex(fs.readFileSync(path.join(__dirname, rel), 'utf8'));
}

function rulesetComponents(overrides = {}) {
  return {
    terms: overrides.terms || fileDigest('cbv/terms.json'),
    unitTable: overrides.unitTable || fileDigest('cbv/unit-table.json'),
    validator: overrides.validator || VALIDATOR_VERSION,
    conformanceCases: overrides.conformanceCases ||
      CASES.map(c => c.id + ':' + c.expect.code + ':' + c.expect.pointer),
  };
}

function rulesetCommitment(overrides = {}) {
  const components = rulesetComponents(overrides);
  return {
    schema: 'epcis/ruleset-commitment/1.0',
    algorithm: 'sha256',
    digest: 'sha256:' + sha256Hex(canonicalJson(components)),
    components,
  };
}

function validationReceipt(documents, mode = 'compliant', options = {}) {
  const verdict = review(documents, mode);
  const receipt = {
    schema: 'epcis/validation-receipt/1.0',
    profile: verdict.profile,
    ruleset: rulesetCommitment(options.rulesetOverrides),
    verdict: { valid: verdict.valid, documents: verdict.documents, events: verdict.events,
      errors: verdict.errors, warnings: verdict.warnings },
    limits: RECEIPT_LIMITS,
  };
  if (options.mask === true) {
    // Selective disclosure pairing: identifiers stay hashed while the
    // ruleset commitment and verdict remain checkable.
    receipt.masked = maskEvents(documents, options.maskOptions || {});
  }
  return { ...verdict, receipt };
}

function verifyReceipt(receipt, overrides = {}) {
  check(receipt && typeof receipt === 'object' && receipt.ruleset,
    'receipt', 'supply a validation receipt with a ruleset commitment');
  const current = rulesetCommitment(overrides);
  const claimed = receipt.ruleset;
  const mismatches = [];
  for (const key of Object.keys(current.components)) {
    if (canonicalJson(claimed.components?.[key]) !== canonicalJson(current.components[key])) {
      mismatches.push(key);
    }
  }
  if (claimed.digest !== current.digest && !mismatches.length) mismatches.push('digest');
  return {
    schema: 'epcis/receipt-verification/1.0',
    valid: mismatches.length === 0,
    mismatches,
    claimedDigest: claimed.digest ?? null,
    currentDigest: current.digest,
    limits: RECEIPT_LIMITS,
  };
}

// ---------------------------------------------------------------------------
// 3. Blast radius with accuracy tiers
// ---------------------------------------------------------------------------

function identifierKind(id) {
  if (/^https:\/\/id\.gs1\.org\/01\/\d+\/(21|235)\//.test(id) ||
      /^urn:epc:id:(sgtin|sscc|grai|giai):/i.test(id) ||
      /^https:\/\/id\.gs1\.org\/(00|8004)\//.test(id)) return 'serial';
  if (/^https:\/\/id\.gs1\.org\/01\/\d+\/10\//.test(id) ||
      /^urn:epc:class:/i.test(id)) return 'lot';
  return 'other';
}

function blastRadius(documents, options = {}) {
  const root = options.root;
  uri(root, 'root');
  const budget = options.budget === undefined ? 1000 : options.budget;
  check(Number.isSafeInteger(budget) && budget >= 1, 'budget', 'expected a positive integer output budget');
  const exclude = options.exclude || [];
  check(Array.isArray(exclude) && exclude.every(x => typeof x === 'string' && x),
    'exclude', 'expected an array of identifier prefixes to exclude from the census');
  const excluded = id => exclude.some(prefix => id.startsWith(prefix));
  check(!excluded(root), 'root', 'the root identifier is excluded from the census');

  const h = history(documents);
  check(!h.unresolved.length, 'correctiveEventIDs',
    'include the missing corrective events before computing a blast radius');

  // Deterministic adjacency. An edge is exact only when both ends are
  // serialised identifiers; any class/lot hop makes the path estimated.
  const adjacency = new Map();
  const censusExcluded = new Set();
  function link(from, to, eventID, via) {
    if (from === to) return;
    for (const id of [from, to]) if (excluded(id)) censusExcluded.add(id);
    if (excluded(from) || excluded(to)) return;
    if (!adjacency.has(from)) adjacency.set(from, []);
    adjacency.get(from).push({ to, eventID, via,
      exact: identifierKind(from) === 'serial' && identifierKind(to) === 'serial' });
  }
  const serialsOf = (ev, key) => ev[key] || [];
  const classesOf = (ev, key) => (ev[key] || []).map(q => q.epcClass);
  for (const ev of h.effective) {
    if (ev.type === 'TransformationEvent') {
      const inputs = [...serialsOf(ev, 'inputEPCList'), ...classesOf(ev, 'inputQuantityList')];
      const outputs = [...serialsOf(ev, 'outputEPCList'), ...classesOf(ev, 'outputQuantityList')];
      for (const from of inputs) for (const to of outputs) link(from, to, ev.eventID, 'transformation');
    } else if (ev.type === 'AggregationEvent' || ev.type === 'AssociationEvent') {
      if (!ev.parentID || ev.action === 'OBSERVE') continue;
      const children = [...serialsOf(ev, 'childEPCs'), ...classesOf(ev, 'childQuantityList')];
      for (const child of children) {
        link(ev.parentID, child, ev.eventID, 'aggregation');
        link(child, ev.parentID, ev.eventID, 'aggregation');
      }
    }
  }
  for (const edges of adjacency.values()) {
    edges.sort((a, b) => compareText(a.to, b.to) || compareText(a.eventID, b.eventID));
  }

  const rootKind = identifierKind(root);
  const seen = new Map([[root, { id: root, depth: 0, tier: rootKind === 'serial' ? 'exact' : 'estimated',
    via: null, eventID: null, from: null }]]);
  const queue = [root];
  let truncated = false;
  for (let qi = 0; qi < queue.length; qi++) {
    const from = queue[qi];
    const here = seen.get(from);
    for (const edge of adjacency.get(from) || []) {
      if (seen.has(edge.to)) continue;
      if (seen.size - 1 >= budget) { truncated = true; continue; }
      seen.set(edge.to, { id: edge.to, depth: here.depth + 1,
        tier: here.tier === 'exact' && edge.exact ? 'exact' : 'estimated',
        via: edge.via, eventID: edge.eventID, from });
      queue.push(edge.to);
    }
  }
  const affected = [...seen.values()].filter(x => x.id !== root)
    .sort((a, b) => a.depth - b.depth || compareText(a.id, b.id));
  return {
    schema: 'epcis/blast-radius/1.0',
    root, rootKind,
    counts: {
      affected: affected.length,
      exact: affected.filter(x => x.tier === 'exact').length,
      estimated: affected.filter(x => x.tier === 'estimated').length,
      censusExcluded: censusExcluded.size,
    },
    budget, truncated,
    affected,
    limits: [
      'Exact means every hop joined serialised identifiers; estimated paths cross a lot/class boundary and name candidates, not confirmed units.',
      'Reachability covers transformation and aggregation edges in the supplied documents only.',
    ],
  };
}

module.exports = {
  conformanceCases, runConformance,
  rulesetCommitment, validationReceipt, verifyReceipt, RECEIPT_LIMITS,
  blastRadius, identifierKind,
};
