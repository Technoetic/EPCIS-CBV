'use strict';

// Compact terms, typed CBV URNs and web IRIs are separate wire formats.
// scripts/verify-standards.py checks this dictionary against both GS1 files.
const names = require('./terms.json');
const CBV = 'https://ref.gs1.org/cbv/';
const VOC = 'https://ref.gs1.org/voc/';
const GROUPS = {
  BizStep: ['bizStep'],
  Disp: ['disposition', 'persistentDisposition.set[]', 'persistentDisposition.unset[]'],
  BTT: ['bizTransactionList[].type'],
  SDT: ['sourceList[].type', 'destinationList[].type'],
  ER: ['errorDeclaration.reason'],
  MeasurementType: ['sensorElementList[].sensorReport[].type'],
  SensorAlertType: ['sensorElementList[].sensorReport[].exception'],
  Comp: ['sensorElementList[].sensorReport[].component'],
};
const TERMS = Object.fromEntries(Object.keys(GROUPS).map(k => [k, Object.keys(names[k])]));
const groups = Object.keys(GROUPS);
const added = new Set(('sampling sensor_reporting available completeness_inferred completeness_verified ' +
  'conformant container_open mismatch_class mismatch_instance mismatch_quantity needs_replacement non_conformant ' +
  'unavailable cert testprd testres upevt').split(' '));

const index = new Map();
const entries = [];
for (const [group, fields] of Object.entries(GROUPS)) {
  const voc = group === 'MeasurementType' || group === 'SensorAlertType';
  for (const term of TERMS[group]) {
    const web = voc ? VOC + term : CBV + group + '-' + term;
    const urn = voc ? null : 'urn:epcglobal:cbv:' + group.toLowerCase() + ':' + term;
    const entry = { group, term, labelKo: names[group][term], fields, web, urn,
      addedSince122: voc || group === 'Comp' || added.has(term), deprecated: term === 'no_pedigree_match' };
    entries.push(entry);
    for (const [form, spelling] of [['compact', term], ['web', web], ['urn', urn]]) {
      if (spelling === null) continue;
      if (index.has(spelling)) throw new Error('Ambiguous CBV key. Scope the index by field before upgrading.');
      index.set(spelling, { entry, form });
    }
  }
}

function lookup(spelling) {
  return index.get(spelling);
}

// A URI in a reserved namespace cannot become a private term by changing
// case, percent-encoding a path segment or assigning the wrong vocabulary.
function reserved(value) {
  if (typeof value !== 'string') return false;
  if (/^(?:urn:(?:epc(?:global)?:)|(?:cbv|gs1|epcis):)/i.test(value)) return true;
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (!/^(?:(?:ref|ns|id|www)\.)?gs1\.org\.?$/i.test(url.hostname)) return false;
  return /^(?:ref|ns|id)\./i.test(url.hostname) || /^\/(?:cbv|voc|epcis)(?:\/|$)/i.test(url.pathname);
}

function summary() {
  return {
    cbv: '2.0.0', epcisContext: '2.0.1',
    groups: Object.fromEntries(groups.map(k => [k, TERMS[k].length])),
    total: entries.length, urnPairs: entries.filter(v => v.urn).length,
    addedSince122: entries.filter(v => v.addedSince122).length,
    removedSince122: ['transforming'], deprecated: entries.filter(v => v.deprecated).map(v => v.term),
  };
}

module.exports = { CBV, VOC, GROUPS, TERMS, entries, groups, lookup, reserved, summary };
