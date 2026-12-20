'use strict';

const { check, ProfileError } = require('../profile.cjs');
const { envelope, validateEvent } = require('../validate.cjs');
const { history } = require('../history.cjs');
const { lookup } = require('./catalog.cjs');
const { walk, classify } = require('./fields.cjs');

const UUID = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[14][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^ni:\/\/\/sha-256;[0-9a-f]{64}\?ver=CBV2\.0$/;
const code = value => lookup(value)?.entry.term;
const { unitDecision, version: unitVersion } = require('./units.cjs');

function modeName(mode) {
  check(mode === 'compliant' || mode === 'compatible', 'cbv', 'expected compliant or compatible');
  return mode;
}

// Selected TDS 2.3 identity patterns only. Prefix allocations and issuer
// authority cannot be inferred from the component lengths.
function hasValidComponents(id) {
  const m = /^urn:epc:(id|class):(sgtin|lgtin|sscc|sgln|pgln):(.+)$/i.exec(id);
  if (!m) return true;
  const [, kind, scheme, body] = m;
  if ((kind === 'class') !== (scheme === 'lgtin')) return false;
  const pieces = /^(\d+)\.(\d*)(?:\.(.+))?$/.exec(body);
  if (!pieces) return false;
  const [, prefix, ref, tail] = pieces;
  const gln = scheme === 'sgln' || scheme === 'pgln';
  if (prefix.length + ref.length !== (gln ? 12 : scheme === 'sscc' ? 17 : 13)) return false;
  if (!gln && !ref) return false;
  if (scheme === 'sscc' || scheme === 'pgln') return tail === undefined;
  return !!tail && /^(?:[A-Za-z0-9!'()*+,.:;=_-]|%[0-9a-fA-F]{2}){1,20}$/.test(tail);
}

function identityRole(id) {
  if (/^urn:epc:id:pgln:/i.test(id)) return 'party';
  if (/^urn:epc:id:sgln:/i.test(id) || /^geo:/i.test(id)) return 'place';
  if (/^urn:epc:tag:/i.test(id)) return 'tag';
  if (/^urn:epc:(?:class|idpat):/i.test(id)) return 'class';
  if (/^urn:epc:id:/i.test(id)) return 'object';
  const url = new URL(id);
  if (url.hostname !== 'id.gs1.org') return;
  const ai = url.pathname.split('/')[1];
  if (ai === '417') return 'party';
  if (ai === '414') return 'place';
  if (ai === '01') return /\/(?:21|235)\//.test(url.pathname) ? 'object' : 'class';
  if (ai === '00' || ai === '8004') return 'object';
}

function roles(event, at, issue) {
  function expect(value, expected, path) {
    if (!hasValidComponents(value)) {
      issue('IdentifierSyntax', path, 'Check the EPC scheme, numeric component lengths and suffix.');
      return;
    }
    const actual = identityRole(value);
    if (actual && actual !== expected) {
      if (expected === 'party' && actual === 'place' && /^urn:epc:id:sgln:/i.test(value)) {
        issue('LegacyPartySGLN', path, 'Review the legacy party assignment. Never infer ownership from a place.', true);
      } else {
        issue('IdentifierRole', path, 'Expected ' + expected + ' identifier, received ' + actual + '.');
      }
    }
  }
  for (const k of ['epcList', 'inputEPCList', 'outputEPCList', 'childEPCs']) {
    event[k]?.forEach((v, i) => expect(v, 'object', at(k) + '[' + i + ']'));
  }
  for (const k of ['quantityList', 'inputQuantityList', 'outputQuantityList', 'childQuantityList']) {
    event[k]?.forEach((v, i) => expect(v.epcClass, 'class', at(k) + '[' + i + '].epcClass'));
  }
  if (event.parentID) {
    // An AssociationEvent may explicitly associate a child with a location.
    if (!(event.type === 'AssociationEvent' && identityRole(event.parentID) === 'place')) {
      expect(event.parentID, 'object', at('parentID'));
    }
  }
  for (const k of ['readPoint', 'bizLocation']) if (event[k]) expect(event[k].id, 'place', at(k + '.id'));
  for (const k of ['source', 'destination']) {
    event[k + 'List']?.forEach((row, i) => {
      const role = code(row.type);
      if (role) expect(row[k], role === 'location' ? 'place' : 'party', at(k + 'List') + '[' + i + '].' + k);
    });
  }
}

function physicalMeaning(event, at, issue, strict, unitChecks) {
  const step = code(event.bizStep);
  if (code(event.errorDeclaration?.reason) === 'did_not_occur' && event.errorDeclaration.correctiveEventIDs?.length) {
    issue('DidNotOccurWithCorrection', at('errorDeclaration.correctiveEventIDs'),
      'A did_not_occur declaration cannot name replacements in the sending profile.', !strict);
  }
  if (step === 'receiving' && code(event.disposition) === 'in_transit') {
    issue('ReceivingInTransit', at('disposition'), 'Confirm the post-receipt state with the trading partner.', true);
  }
  const disposition = code(event.disposition);
  if (disposition === 'completeness_inferred' || (disposition === 'completeness_verified' &&
    !(event.type === 'AggregationEvent' && event.action === 'DELETE' && step === 'unpacking'))) {
    issue('CompletenessUse', at('disposition'), 'Use verified on unpacking DELETE or set persistent completeness on the appropriate observation.', !strict);
  }
  event.persistentDisposition?.set?.forEach((value, i) => {
    const d = code(value);
    const path = at('persistentDisposition.set') + '[' + i + ']';
    if (d === 'completeness_verified' && !(event.type === 'ObjectEvent' && step === 'inspecting')) {
      issue('VerifyByInspection', path, 'Verify the presence of every child during inspection.', !strict);
    }
    if (d === 'completeness_inferred' && !(event.type === 'ObjectEvent' && event.action === 'OBSERVE')) {
      issue('InferByObservation', path, 'This profile records an inferred parent via ObjectEvent OBSERVE.', !strict);
    }
  });
  event.sensorElementList?.forEach((element, i) => {
    element.sensorReport.forEach((r, j) => {
      const base = at('sensorElementList') + '[' + i + '].sensorReport[' + j + ']';
      const measurement = lookup(r.type)?.entry;
      // EPCIS 2.0.1 section 7.3.7.1.2. Check field presence, not truthiness.
      if ('component' in r && (!('value' in r) || !('uom' in r))) {
        issue('ComponentFields', base + '.component', 'A component requires a numeric value and unit.');
      }
      if ('sDev' in r && !('meanValue' in r)) {
        issue('MeanRequired', base + '.sDev', 'Include meanValue with the standard deviation.');
      }
      if (('percRank' in r) !== ('percValue' in r)) {
        issue('PercentilePair', base, 'Supply percRank and percValue together.');
      }
      if ('uom' in r && !['value', 'minValue', 'maxValue', 'meanValue', 'percValue'].some(k => k in r)) {
        issue('UnitWithoutQuantity', base + '.uom', 'Omit the unit when there is no measured quantity.');
      }
      if ('microorganism' in r && 'chemicalSubstance' in r) {
        issue('ExclusiveSensorSubjects', base, 'Use separate reports for a microorganism and a substance.');
      }
      if (r.uom && measurement?.group === 'MeasurementType') {
        const decision = unitDecision(measurement.term, r.uom);
        if (unitChecks) {
          unitChecks.checked++;
          unitChecks[decision]++;
        }
        if (decision !== 'matched') {
          const conflict = decision === 'conflicts';
          issue(conflict ? 'UnitMismatch' : 'UnitNotChecked', base + '.uom',
            conflict ? 'Unit has an incompatible dimension.' : 'Pair outside the reviewed unit table.', !conflict);
        }
      }
      if (r.chemicalSubstance && !/^https:\/\/identifiers\.org\/inchikey:[A-Z]{14}-[A-Z]{10}-[A-Z]$/.test(r.chemicalSubstance)) {
        issue('SubstanceIdentifier', base + '.chemicalSubstance', 'Check the InChIKey URI against CBV 8.10.', !strict);
      }
      if (r.microorganism && !/^https:\/\/www\.ncbi\.nlm\.nih\.gov\/taxonomy\/[1-9]\d*$/.test(r.microorganism)) {
        issue('TaxonomyIdentifier', base + '.microorganism', 'Check the taxonomy URI against CBV 8.11.', !strict);
      }
      if ('exception' in r && (('booleanValue' in r) === ('uriValue' in r))) {
        issue('AlertValue', base + '.exception', 'Provide one booleanValue or uriValue for the alert.', !strict);
      }
    });
  });
}


const advice = {
  InvalidTerm: 'A vocabulary term must be a non-empty string.',
  RemovedTerm: 'transforming is absent from CBV 2.0. Choose the actual business step.',
  WrongVocabulary: 'This term belongs to a different vocabulary.',
  LegacyUrn: 'Use cbv normalize for an explicit conversion to the EPCIS JSON binding.',
  LegacyVocNamespace: 'Check the vocabulary version. This profile uses https://ref.gs1.org/voc/.',
  ReservedNamespace: 'Do not mint or change a term in a reserved namespace.',
  UnknownTerm: 'Check spelling, case and field. No automatic substitution was made.',
  UnboundPrefix: 'Declare a supported extension prefix in the document context.',
  MeasurementURI: 'Use a web URI or a bound extension prefix for a custom measurement.',
};

function inspect(event, ext, path, mode, issue, seen, unitChecks) {
  const strict = mode === 'compliant';
  const at = k => path + '.' + k;
  const blocked = new Set();
  walk(event, path, (obj, key, group, where) => {
    const { entry, form, error, expanded } = classify(group, obj[key], ext);
    if (error || form === 'urn') {
      const id = error || 'LegacyUrn';
      blocked.add(where);
      issue(id, where, group + '. ' + advice[id]);
    } else if (expanded && obj[key].startsWith('x_') && group !== 'MeasurementType') {
      blocked.add(where);
      issue('CurieRequiresWeb', where, 'Use cbv normalize --to web for this prefix before capture.');
    } else if (!entry) {
      issue('PrivateTerm', where, group + '. Confirm the definition and authority with the partner.',
        !strict || group === 'MeasurementType');
    } else {
      seen?.(entry, form);
      if (entry.deprecated) issue('DeprecatedTerm', where, 'Retained for older messages. Review before reuse.', true);
    }
  });
  // CBV 2.0 p.44 describes inferred aggregation observations. EPCIS
  // 2.0.1 p.63 supplies no persistent-state target for an AggregationEvent.
  if (event?.type === 'AggregationEvent' && Object.hasOwn(event, 'persistentDisposition')) {
    issue('AggregationStateTarget', at('persistentDisposition'),
      'No unambiguous state target in EPCIS 2.0.1. Keep the evidence and agree on a target with the partner.');
    return;
  }
  try {
    validateEvent(event, ext, path);
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    if (!blocked.has(e.path)) issue('EPCISProfile', e.path, e.reason);
    return;
  }
  if (!event.bizStep && strict) issue('MissingBizStep', at('bizStep'), 'Supply the business step for each outgoing event.');
  if (!UUID.test(event.eventID) && !HASH.test(event.eventID)) {
    issue('EventIDShape', at('eventID'), 'Use a UUID v1 or v4 URN or a CBV 2.0 Event Hash ID.', !strict);
  }
  roles(event, at, issue);
  physicalMeaning(event, at, issue, strict, unitChecks);
}

function enforce(event, ext, path, mode) {
  inspect(event, ext, path, modeName(mode), (id, where, message, warning) => {
    if (!warning) throw new ProfileError(where, id + ' — ' + message, id);
  });
}

// Keep counts exact but bound diagnostic output. Never echo identifiers, raw
// extension values, messages from third parties or complete events.
function review(documents, mode = 'compliant') {
  modeName(mode);
  check(Array.isArray(documents) && documents.length > 0, 'documents', 'supply at least one document');
  const findings = [], usage = new Map();
  const unitChecks = { version: unitVersion, checked: 0, matched: 0, conflicts: 0, unverified: 0 };
  let events = 0, errors = 0, warnings = 0;
  function report(code, path, message, warning = false) {
    if (warning) warnings++;
    else errors++;
    if (findings.length < 200) findings.push({ severity: warning ? 'warning' : 'error', code, path, message });
  }
  function count(entry, form) {
    if (!usage.has(entry.term)) usage.set(entry.term, { group: entry.group, term: entry.term, compact: 0, web: 0 });
    usage.get(entry.term)[form]++;
  }
  documents.forEach((doc, i) => {
    const root = 'documents[' + i + '].';
    let data;
    try {
      data = envelope(doc, true);
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      report('EPCISProfile', root + e.path, e.reason);
      return;
    }
    events += data.events.length;
    data.events.forEach((event, j) => inspect(event, data.ext, root + 'eventList[' + j + ']', mode, report, count, unitChecks));
  });
  let historySummary = null;
  if (!errors) {
    try {
      const h = history(documents);
      historySummary = { effective: h.effective.length, replayed: h.replayed,
        absentOriginals: h.absentOriginals.length, unresolvedCorrections: h.unresolved.length };
      if (h.absentOriginals.length) report('AbsentOriginal', 'errorDeclaration', 'Include originals for a complete audit.', true);
      if (h.unresolved.length) report('UnresolvedCorrection', 'correctiveEventIDs', 'Load missing replacements before tracing.', true);
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      report(e.code, e.path, e.reason);
    }
  }
  return { profile: 'epcis/cbv/2.0/' + mode, scope: 'local checks only', valid: !errors,
    documents: documents.length, events, errors, warnings, findings,
    ...(unitChecks.checked ? { unitChecks } : {}),
    omittedFindings: errors + warnings - findings.length, usage: [...usage.values()], history: historySummary };
}

module.exports = { modeName, enforce, review };
