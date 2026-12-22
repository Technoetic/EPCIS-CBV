'use strict';

// Opt-in assurance layer (v0.10.0). Nothing here runs unless a caller asks:
// the default validate/trace output stays byte-identical to v0.9.0.
//
// Three patterns, reimplemented locally:
//  1. ASTRA-style conformance cases: each invalid document violates exactly
//     one rule and declares the expected (error code, JSON Pointer) pair.
//  2. FlashProve-style ruleset commitment: a validation receipt pins the
//     hashes of the documents, the verdict and the rules and code that
//     produced it, so a later change to any of them is detectable. This is
//     an unsigned hash commitment, not a zk proof.
//  3. SpannerCG-style blast radius: deterministic graph reachability with
//     exact/estimated accuracy tiers, census exclusion and an output
//     budget. No external graph service is involved.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { check, uri, ProfileError } = require('./profile.cjs');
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
];

function pointerOf(findingPath) {
  // documents[0].eventList[0].bizStep -> /epcisBody/eventList/0/bizStep
  const rest = findingPath.replace(/^documents\[\d+\]\./, '');
  const parts = rest.split('.').flatMap(part => {
    const m = /^([^\[]+)((?:\[\d+\])*)$/.exec(part);
    if (!m) return [part];
    return [m[1], ...[...m[2].matchAll(/\[(\d+)\]/g)].map(x => x[1])];
  });
  return '/epcisBody/' + parts.join('/');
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
const RECEIPT_SCHEMA = 'epcis/validation-receipt/1.1';
const LEGACY_RECEIPT_SCHEMA = 'epcis/validation-receipt/1.0';
const RECEIPT_LIMITS = [
  'The receipt proves which ruleset produced the verdict; it does not prove the recorded movement happened.',
  'A matching ruleset hash means the rules did not change, not that the verdict was correct.',
  'This is a SHA-256 hash commitment, not a zero-knowledge proof.',
  'The receipt is not signed. Anyone who edits it can recompute its hashes, so verify against the original documents before relying on the verdict.',
];

// Every source file the verdict passes through: review.cjs and what it
// requires. A hand-bumped version string cannot notice an edited rule.
// test/receipt-binding.test.cjs derives this list from the require graph.
const RULE_FILES = ['cbv/catalog.cjs', 'cbv/fields.cjs', 'cbv/review.cjs', 'cbv/units.cjs',
  'history.cjs', 'profile.cjs', 'validate.cjs'];

function fileDigest(rel) {
  // A checkout or copy that rewrites line endings does not change a rule.
  return 'sha256:' + sha256Hex(fs.readFileSync(path.join(__dirname, rel), 'utf8').replace(/\r\n/g, '\n'));
}

// Hash once at load so that the receipt describes the loaded rules, even if a
// file is replaced while the process is running.
const RULE_CODE = Object.freeze(Object.fromEntries(RULE_FILES.map(rel => [rel, fileDigest(rel)])));
const TERMS_DIGEST = fileDigest('cbv/terms.json');
const UNIT_TABLE_DIGEST = fileDigest('cbv/unit-table.json');

function rulesetComponents(overrides = {}) {
  return {
    terms: overrides.terms || TERMS_DIGEST,
    unitTable: overrides.unitTable || UNIT_TABLE_DIGEST,
    validator: overrides.validator || VALIDATOR_VERSION,
    conformanceCases: overrides.conformanceCases ||
      CASES.map(c => c.id + ':' + c.expect.code + ':' + c.expect.pointer),
    code: overrides.code || { ...RULE_CODE },
  };
}

const digestOf = value => 'sha256:' + sha256Hex(canonicalJson(value));

function rulesetCommitment(overrides = {}) {
  const components = rulesetComponents(overrides);
  return {
    schema: 'epcis/ruleset-commitment/1.1',
    algorithm: 'sha256',
    digest: digestOf(components),
    components,
  };
}

const COUNTS = ['valid', 'documents', 'events', 'errors', 'warnings'];

// The counts are for reading, codes names the rules that reported something,
// and report pins the complete review output including findings and usage.
function verdictSummary(report) {
  const codes = {};
  for (const { code } of report.findings) codes[code] = (codes[code] || 0) + 1;
  return { ...Object.fromEntries(COUNTS.map(k => [k, report[k]])),
    codes, omittedFindings: report.omittedFindings, report: digestOf(report) };
}

function sealOf(receipt) {
  const { digest, ...content } = receipt;
  return digestOf(content);
}

function validationReceipt(documents, mode = 'compliant', options = {}) {
  const verdict = review(documents, mode);
  const receipt = {
    schema: RECEIPT_SCHEMA,
    profile: verdict.profile,
    ruleset: rulesetCommitment(options.rulesetOverrides),
    // Parsed content, so key order and whitespace do not matter. The order of
    // the documents does: findings refer to them by index.
    documents: documents.map(digestOf),
    verdict: verdictSummary(verdict),
    limits: RECEIPT_LIMITS,
  };
  if (options.mask === true) {
    // Selective disclosure pairing: identifiers stay hashed while the
    // ruleset commitment and verdict remain checkable.
    receipt.masked = maskEvents(documents, options.maskOptions || {});
  }
  receipt.digest = sealOf(receipt);
  return { ...verdict, receipt };
}

const LEGACY_FIELDS = ['schema', 'profile', 'ruleset', 'verdict', 'limits', 'masked'];
const RECEIPT_FIELDS = [...LEGACY_FIELDS, 'documents', 'digest'];
const legacySummary = report => Object.fromEntries(COUNTS.map(k => [k, report[k]]));
const sameSummary = (legacy, verdict, report) =>
  canonicalJson(verdict) === canonicalJson(legacy ? legacySummary(report) : verdictSummary(report));

// Accepts a receipt or the whole `cbv validate --receipt` output, where the
// report printed around the receipt must be the one it describes.
function openReceipt(input) {
  const { receipt: inner, ...outer } = input && typeof input === 'object' ? input : {};
  const wrapped = !!inner && typeof inner === 'object' && !outer.ruleset;
  const receipt = wrapped ? inner : input;
  check(receipt && typeof receipt === 'object' && receipt.ruleset && typeof receipt.ruleset === 'object',
    'receipt', 'supply a validation receipt with a ruleset commitment');
  const legacy = receipt.schema === LEGACY_RECEIPT_SCHEMA;
  check(legacy || receipt.schema === RECEIPT_SCHEMA, 'receipt.schema', 'unsupported validation receipt version');
  const same = wrapped && (legacy ? sameSummary(legacy, receipt.verdict, outer) : receipt.verdict?.report === digestOf(outer));
  // Five equal counts do not show that the rest of a v0.10.0 report is intact.
  return { receipt, legacy, report: !wrapped || (legacy && same) ? 'not-checked' : same ? 'match' : 'mismatch',
    seal: legacy ? 'absent' : receipt.digest === sealOf(receipt) ? 'match' : 'mismatch' };
}

function maskedMatches(masked, documents, maskOptions) {
  try {
    return canonicalJson(masked) === canonicalJson(maskEvents(documents, maskOptions || {}));
  } catch (e) {
    // Documents that cannot be masked were not the ones behind this receipt.
    if (!(e instanceof ProfileError)) throw e;
    return false;
  }
}

// Without options.documents only the receipt itself and the current ruleset
// can be compared. With them the review runs again and must agree.
function verifyReceipt(input, overrides = {}, options = {}) {
  const { receipt, legacy, report, seal } = openReceipt(input);
  const claimed = receipt.ruleset;
  const current = rulesetCommitment(overrides || {});
  options = options || {};
  const mismatches = [];

  // v0.10.0 receipts hold no hash of the documents, the verdict or the code.
  // They fail unless the caller accepts that, or a current receipt could be
  // relabelled as an old one to skip every new check.
  const { code, ...oldComponents } = current.components;
  const expected = !legacy ? current : { schema: 'epcis/ruleset-commitment/1.0', algorithm: 'sha256',
    digest: digestOf(oldComponents), components: oldComponents };
  if (legacy && options.allowLegacy !== true) mismatches.push('legacyFormat');
  const beforeRules = mismatches.length;
  for (const [key, value] of Object.entries(expected.components)) {
    if (canonicalJson(claimed.components?.[key]) !== canonicalJson(value)) mismatches.push(key);
  }
  if (mismatches.length === beforeRules && canonicalJson(claimed) !== canonicalJson(expected)) mismatches.push('ruleset');
  const rulesetMatches = mismatches.length === beforeRules;
  const oldCode = claimed.components?.code || {};
  const changedCode = legacy ? [] : [...new Set([...Object.keys(oldCode), ...Object.keys(code)])]
    .filter(rel => oldCode[rel] !== code[rel]).sort();

  const masked = receipt.masked === undefined ? 'absent' : 'not-checked';
  const checks = { ruleset: rulesetMatches ? 'match' : 'mismatch', seal, report,
    documents: legacy ? 'absent' : 'not-checked', verdict: 'not-checked', masked };
  if (seal === 'mismatch') mismatches.push('seal');
  if (report === 'mismatch') mismatches.push('report');
  // A field that nothing checks could carry any claim.
  if (!Object.keys(receipt).every(k => (legacy ? LEGACY_FIELDS : RECEIPT_FIELDS).includes(k))) mismatches.push('unknownField');
  if (options.documents !== undefined) {
    const { documents } = options;
    check(Array.isArray(documents) && documents.length > 0, 'documents', 'supply at least one document');
    const compare = (key, same, yes = 'match') => {
      checks[key] = same ? yes : 'mismatch';
      if (!same) mismatches.push(key);
    };
    if (!legacy) compare('documents', canonicalJson(receipt.documents) === canonicalJson(documents.map(digestOf)));
    const mode = typeof receipt.profile === 'string' &&
      /^epcis\/cbv\/2\.0\/(compliant|compatible)$/.exec(receipt.profile)?.[1];
    compare('verdict', !!mode && sameSummary(legacy, receipt.verdict, review(documents, mode)), 'reproduced');
    if (masked !== 'absent') compare('masked', maskedMatches(receipt.masked, documents, options.maskOptions));
  }
  return {
    schema: 'epcis/receipt-verification/1.1',
    valid: mismatches.length === 0,
    receiptSchema: receipt.schema,
    mismatches, changedCode, checks,
    claimedDigest: claimed.digest ?? null,
    currentDigest: expected.digest,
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
  rulesetCommitment, validationReceipt, verifyReceipt, openReceipt, digestOf, RECEIPT_LIMITS, RULE_FILES,
  blastRadius, identifierKind,
};
