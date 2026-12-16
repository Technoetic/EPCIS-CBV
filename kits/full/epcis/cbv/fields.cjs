'use strict';

const { check, ProfileError, uri } = require('../profile.cjs');
const { envelope, validateEvent } = require('../validate.cjs');
const { lookup, reserved } = require('./catalog.cjs');

// Visit vocabulary fields only. Attributes like source, eventID, deviceID,
// uom, action, transaction IDs and extension values have different semantics.
function walk(event, path, visit) {
  function field(obj, key, group, base = path) {
    if (obj && typeof obj === 'object' && Object.hasOwn(obj, key)) {
      visit(obj, key, group, base + '.' + key);
    }
  }
  const each = (arr, fn) => { if (Array.isArray(arr)) arr.forEach(fn); };
  field(event, 'bizStep', 'BizStep');
  field(event, 'disposition', 'Disp');
  for (const op of ['set', 'unset']) {
    const values = event?.persistentDisposition?.[op];
    each(values, (_, i) => visit(values, i, 'Disp', path + '.persistentDisposition.' + op + '[' + i + ']'));
  }
  for (const key of ['bizTransactionList', 'sourceList', 'destinationList']) {
    each(event?.[key], (v, i) => field(v, 'type', key === 'bizTransactionList' ? 'BTT' : 'SDT', path + '.' + key + '[' + i + ']'));
  }
  field(event?.errorDeclaration, 'reason', 'ER', path + '.errorDeclaration');
  each(event?.sensorElementList, (element, i) => {
    each(element?.sensorReport, (r, j) => {
      const root = path + '.sensorElementList[' + i + '].sensorReport[' + j + ']';
      field(r, 'type', 'MeasurementType', root);
      field(r, 'exception', 'SensorAlertType', root);
      field(r, 'component', 'Comp', root);
    });
  });
}

function classify(group, value, ext = {}) {
  const hit = lookup(value);
  if (hit) return hit.entry.group === group ? hit : { error: 'WrongVocabulary', expected: group, actual: hit.entry.group };
  if (value === 'transforming' || value === 'urn:epcglobal:cbv:bizstep:transforming' ||
      value === 'https://ref.gs1.org/cbv/BizStep-transforming') return { error: 'RemovedTerm' };
  if (typeof value !== 'string' || !value) return { error: 'InvalidTerm' };
  if (value.startsWith('https://gs1.org/voc/')) return { error: 'LegacyVocNamespace' };
  if (reserved(value)) return { error: 'ReservedNamespace' };
  // An extension prefix may contain underscores. It is not a URI scheme.
  const curie = /^(ext|x_[a-zA-Z0-9_]{1,30}):(.+)$/.exec(value);
  if (curie && !Object.hasOwn(ext, curie[1])) return { error: 'UnboundPrefix' };
  const expanded = curie ? ext[curie[1]] + curie[2] : value;
  if (curie && reserved(expanded)) return { error: 'ReservedNamespace' };
  try {
    uri(expanded);
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    return { error: 'UnknownTerm' };
  }
  if (!curie && !/^https?:\/\/[^/]/.test(value)) {
    if (group === 'MeasurementType') return { error: 'MeasurementURI' };
    if (!/^urn:[a-z0-9-]+:.+/i.test(value)) return { error: 'UnboundPrefix' };
  }
  return { form: 'extension', expanded: curie ? expanded : undefined };
}

// Explicit conversion is separate from validation. In particular the typed
// legacy URN can be looked up even where the EPCIS JSON binding rejects it.
function normalize(doc, to) {
  check(['compact', 'web'].includes(to), 'to', 'expected compact or web');
  const copy = structuredClone(doc);
  const { events, ext } = envelope(copy, true);
  events.forEach((event, i) => {
    const base = 'eventList[' + i + ']';
    walk(event, base, (obj, key, group, path) => {
      const { entry, error, expanded } = classify(group, obj[key], ext);
      check(!error, path, error || 'unrecognized term', error);
      if (entry) obj[key] = to === 'compact' ? entry.term : entry.web;
      else if (expanded && to === 'web') obj[key] = expanded;
    });
    validateEvent(event, ext, base);
  });
  return copy;
}

module.exports = { walk, classify, normalize };
