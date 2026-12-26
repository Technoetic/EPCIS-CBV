'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { entries, lookup, summary } = require('../kits/full/epcis/cbv/catalog.cjs');
const { classify, normalize } = require('../kits/full/epcis/cbv/fields.cjs');
const { review } = require('../kits/full/epcis/cbv/review.cjs');
const { matchParty } = require('../kits/full/epcis/cbv/party.cjs');
const { demo, render } = require('../kits/full/epcis/cbv/demo.cjs');
const { eventHash } = require('../kits/full/epcis/hash.cjs');
const { readJSON, capture } = require('../kits/full/epcis/input.cjs');
const { validateDocument } = require('../kits/full/epcis/validate.cjs');

const root = path.resolve(__dirname, '..');
const file = name => path.join(root, 'kits/full/examples/cbv', name + (name === 'entity' ? '.jsonld' : '.json'));
const sample = name => readJSON(file(name));
const first = doc => doc.epcisBody.eventList[0];
const reports = e => e.sensorElementList[0].sensorReport;
const result = (doc, mode) => review([doc], mode);
const codes = r => r.findings.map(f => f.code);

test('40 synthetic documents produce the expected per-profile outcomes and diagnostic codes', () => {
  const { verify } = require('../scripts/verify-cbv.cjs');
  const { cases, compliant, compatible } = verify();
  assert.deepEqual([cases, compliant, compatible], [40, 15, 20]);
});

test('all 180 compact terms and web IRIs are reversible. Only 106 have typed URNs', () => {
  assert.deepEqual(summary(), {
    cbv: '2.0.0', epcisContext: '2.0.1',
    groups: { BizStep: 41, Disp: 33, BTT: 13, SDT: 3, ER: 2, MeasurementType: 72, SensorAlertType: 2, Comp: 14 },
    total: 180, urnPairs: 106, addedSince122: 105, removedSince122: ['transforming'], deprecated: ['no_pedigree_match'],
  });
  for (const entry of entries) {
    assert.ok(entry.fields.length);
    assert.match(entry.labelKo, /[가-힣]/);
    for (const [form, value] of [['compact', entry.term], ['web', entry.web], ['urn', entry.urn]]) {
      if (!value) continue;
      assert.deepEqual(lookup(value), { form, entry });
      assert.equal(classify(entry.group === 'BTT' ? 'SDT' : 'BTT', value).error, 'WrongVocabulary');
    }
    if (['MeasurementType', 'SensorAlertType'].includes(entry.group)) {
      assert.equal(entry.urn, null);
      assert.equal(entry.web, 'https://ref.gs1.org/voc/' + entry.term);
    }
  }
  assert.match(lookup('killing').entry.labelKo, /RFID/);
  assert.match(lookup('disposed').entry.labelKo, /반송/);
  assert.match(lookup('reserved').entry.labelKo, /식별자/);
  for (const value of ['Shipping', 'X', '__proto__', 'toString', 'shipping ', 'transforming']) assert.equal(lookup(value), undefined);
});

test('all eight field groups round trip with explicit normalization and no mutation', () => {
  const fields = {
    BizStep: ['base', e => [e, 'bizStep']], Disp: ['base', e => [e, 'disposition']],
    BTT: ['route', e => [e.bizTransactionList[0], 'type']], SDT: ['route', e => [e.destinationList[0], 'type']],
    ER: ['fix', e => [e.errorDeclaration, 'reason']], MeasurementType: ['xyz', e => [reports(e)[0], 'type']],
    SensorAlertType: ['temp', e => [reports(e)[1], 'exception']], Comp: ['xyz', e => [reports(e)[0], 'component']],
  };
  for (const entry of entries) {
    const [name, field] = fields[entry.group];
    const doc = sample(name), [target, prop] = field(first(doc));
    const get = d => field(first(d))[0][prop];
    target[prop] = entry.urn || entry.term;
    const copy = structuredClone(doc);
    const web = normalize(doc, 'web');
    assert.deepEqual(doc, copy);
    assert.equal(get(web), entry.web);
    assert.equal(get(normalize(web, 'compact')), entry.term);
    assert.deepEqual(normalize(web, 'web'), web);
  }
});

test('normalization visits source, destination and persistent fields but never ID, action, unit or extension data', () => {
  const doc = sample('route'), e = first(doc);
  doc['@context'].push({ ext: 'https://example.org/private/' });
  e['ext:copy'] = 'shipping';
  e.sourceList = structuredClone(e.destinationList).map(({ type, destination }) => ({ type, source: destination }));
  e.bizTransactionList[0].bizTransaction = 'urn:epcglobal:cbv:bizstep:shipping';
  e.persistentDisposition = { set: ['active'], unset: ['ext:prior'] };
  const n = first(normalize(doc, 'web'));
  assert.equal(n['ext:copy'], 'shipping');
  assert.equal(n.action, e.action);
  assert.equal(n.sourceList[0].type, 'https://ref.gs1.org/cbv/SDT-owning_party');
  assert.equal(n.destinationList[1].type, 'https://ref.gs1.org/cbv/SDT-location');
  assert.equal(n.persistentDisposition.set[0], 'https://ref.gs1.org/cbv/Disp-active');
  assert.equal(n.persistentDisposition.unset[0], 'https://example.org/private/prior');
  assert.equal(n.bizTransactionList[0].bizTransaction, e.bizTransactionList[0].bizTransaction);
  const expected = structuredClone(doc);
  first(expected).persistentDisposition.unset = ['https://example.org/private/prior'];
  assert.deepEqual(normalize(normalize(doc, 'web'), 'compact'), expected);
  assert.equal(reports(first(normalize(sample('temp'), 'web')))[0].uom, 'CEL');
  assert.throws(() => normalize(doc, 'urn'));
});

test('sending, receiving and EPCIS-only policy distinguish missing, optional and external values', () => {
  for (const key of ['base', 'route', 'temp', 'xyz', 'check', 'fix']) {
    const doc = sample(key);
    assert.equal(result(doc).valid, true, key);
    assert.equal(result(normalize(doc, 'web')).valid, true, key);
  }
  const d = sample('route'), e = first(d);
  delete e.disposition;
  delete e.bizTransactionList[0].type;
  assert.equal(result(d).valid, true);
  delete e.bizStep;
  validateDocument(d);
  assert.deepEqual(codes(result(d)), ['MissingBizStep']);
  assert.equal(result(d, 'compatible').valid, true);
  e.bizStep = 'https://example.org/inspection';
  assert.equal(result(d).valid, false);
  assert.deepEqual(codes(result(d, 'compatible')), ['PrivateTerm']);
  assert.equal(result(d, 'compatible').valid, true);
  e.bizStep = 'shipping';
  e.eventID = 'https://example.org/event/E1';
  assert.deepEqual(codes(result(d)), ['EventIDShape']);
  assert.equal(result(d, 'compatible').valid, true);
  delete e.eventID;
  assert.equal(result(d, 'compatible').valid, false);
  assert.throws(() => result(d, 'off'));
});

test('no substitutions for case, URN binding, removed terms, wrong vocabulary, or reserved namespaces', () => {
  const d = sample('base'), e = first(d);
  for (const [value, code] of [
    ['Shipping', 'UnknownTerm'], ['shiping', 'UnknownTerm'], ['transforming', 'RemovedTerm'],
    ['in_transit', 'WrongVocabulary'], ['urn:epcglobal:cbv:disp:in_transit', 'WrongVocabulary'],
    ['https://ref.gs1.org/voc/Temperature', 'WrongVocabulary'], ['urn:epcglobal:cbv:bizstep:shipping', 'LegacyUrn'],
    ['urn:epcglobal:cbv:disp:quarantined', 'ReservedNamespace'], ['https://ref.gs1.org/cbv/BizStep-Shipping', 'ReservedNamespace'],
    ['HTTPS://REF.GS1.ORG./%63bv/BizStep-Unknown', 'ReservedNamespace'],
    ['ext:shipping', 'UnboundPrefix'], ['foo:shipping', 'UnboundPrefix'], [false, 'InvalidTerm'],
  ]) {
    e.bizStep = value;
    for (const mode of ['compliant', 'compatible']) {
      const r = result(d, mode);
      assert.equal(r.valid, false, String(value));
      assert.ok(codes(r).includes(code), String(value));
      assert.equal(r.findings[0].path, 'documents[0].eventList[0].bizStep');
    }
    if (code !== 'LegacyUrn') assert.throws(() => normalize(d, 'compact'));
    else assert.equal(first(normalize(d, 'compact')).bizStep, 'shipping');
  }
  e.bizStep = 'shipping';
  e.disposition = 'no_pedigree_match';
  assert.deepEqual(codes(result(d)), ['DeprecatedTerm']);
  e.bizStep = 'ext:shipping';
  d['@context'].push({ ext: 'https://ref.gs1.org/cbv/' });
  assert.ok(codes(result(d, 'compatible')).includes('ReservedNamespace'));
});

test('identifier roles and persistent completeness use field context', () => {
  const d = sample('route'), e = first(d);
  e.epcList = [e.destinationList[0].destination];
  assert.deepEqual(codes(result(d, 'compatible')), ['IdentifierRole']);
  e.epcList = ['https://id.gs1.org/414/1234567890128'];
  assert.deepEqual(codes(result(d)), ['IdentifierRole']);
  e.epcList = ['urn:epc:class:lgtin:0614141.012345.LOT'];
  assert.deepEqual(codes(result(d)), ['IdentifierRole']);
  e.epcList = first(sample('base')).epcList;
  e.readPoint.id = 'https://id.gs1.org/417/0614141000012';
  assert.deepEqual(codes(result(d)), ['IdentifierRole']);
  e.readPoint.id = e.destinationList[1].destination;
  e.destinationList[0].destination = e.readPoint.id;
  assert.deepEqual(codes(result(d)), ['LegacyPartySGLN']);
  delete e.destinationList[0].type;
  assert.equal(result(d).valid, false);
  const c = sample('check');
  first(c).persistentDisposition.set = ['completeness_verified'];
  assert.deepEqual(codes(result(c)), ['VerifyByInspection']);
  assert.equal(result(c, 'compatible').valid, true);
  first(c).persistentDisposition.set = ['completeness_inferred'];
  first(c).disposition = 'in_transit';
  assert.deepEqual(codes(result(c)), ['ReceivingInTransit']);
  assert.equal(result(c).valid, true);
  c.epcisBody.eventList[1].persistentDisposition.unset = ['completeness_verified'];
  assert.equal(result(c).valid, false);
});

test('aggregation observations never assign an ambiguous persistent state to the parent or its children', () => {
  const d = sample('base'), e = first(d);
  e.type = 'AggregationEvent';
  e.parentID = e.epcList[0];
  delete e.epcList;
  e.childEPCs = ['https://id.gs1.org/01/09520123456795/21/S1'];
  e.bizStep = 'receiving';
  e.persistentDisposition = { set: ['completeness_inferred'] };
  for (const mode of ['compatible', 'compliant']) assert.deepEqual(codes(result(d, mode)), ['AggregationStateTarget']);
  delete e.persistentDisposition;
  e.action = 'DELETE';
  e.bizStep = 'unpacking';
  e.disposition = 'completeness_verified';
  assert.equal(result(d).valid, true);
});

test('corrections keep history, detect conflicts and distinguish did_not_occur from incorrect_data', () => {
  const base = sample('base'), fix = sample('fix');
  assert.deepEqual(codes(result(fix)), ['AbsentOriginal']);
  assert.deepEqual(review([base, fix, base]).history,
    { effective: 1, replayed: 1, absentOriginals: 0, unresolvedCorrections: 0 });
  fix.epcisBody.eventList.pop();
  assert.deepEqual(codes(review([base, fix])), ['UnresolvedCorrection']);
  first(fix).errorDeclaration.reason = 'did_not_occur';
  assert.deepEqual(codes(review([base, fix])), ['DidNotOccurWithCorrection']);
  assert.equal(review([base, fix], 'compatible').valid, true);
  delete first(fix).errorDeclaration.correctiveEventIDs;
  assert.equal(review([base, fix]).valid, true);
  first(fix).action = 'DELETE';
  assert.deepEqual(codes(review([base, fix])), ['Conflict']);
});

test('measurements, alerts and components have distinct namespace, case, type and unit checks', () => {
  const d = sample('temp'), [v, alarm] = reports(first(d));
  v.uom = 'KGM';
  for (const mode of ['compliant', 'compatible']) {
    assert.deepEqual(codes(result(d, mode)), ['UnitMismatch']);
    assert.match(result(d, mode).findings[0].path, /sensorReport\[0\]\.uom$/);
  }
  v.uom = 'XYZ';
  assert.deepEqual(codes(result(d)), ['UnitNotChecked']);
  v.uom = 'CEL';
  v.type = 'https://gs1.org/voc/Temperature';
  assert.deepEqual(codes(result(d)), ['LegacyVocNamespace']);
  v.type = 'x_plant:Probe';
  assert.deepEqual(codes(result(d)), ['UnboundPrefix']);
  d['@context'].push({ x_plant: 'https://example.org/vocab/' });
  assert.equal(result(d).valid, true);
  assert.deepEqual(codes(result(d)), ['PrivateTerm']);
  v.type = 'urn:example:Probe';
  assert.deepEqual(codes(result(d)), ['MeasurementURI']);
  v.type = 'Temperature';
  alarm.exception = 'Temperature';
  assert.deepEqual(codes(result(d)), ['WrongVocabulary']);
  alarm.exception = 'ERROR_CONDITION';
  delete alarm.booleanValue;
  assert.deepEqual(codes(result(d)), ['AlertValue']);
  alarm.uriValue = 'https://example.org/reason/1';
  assert.equal(result(d).valid, true);
  delete alarm.type;
  assert.equal(result(d).valid, false);
  const a = sample('xyz');
  for (const value of ['X', 'geocoordinate', 'https://ref.gs1.org/cbv/comp-x']) {
    reports(first(a))[0].component = value;
    assert.equal(result(a, 'compatible').valid, false);
    assert.throws(() => normalize(a, 'web'));
  }
});

test('sensor references cannot collapse to the same digest by coercing non-strings', () => {
  const d = sample('temp'), r = reports(first(d))[0];
  reports(first(d)).pop();
  for (const field of ['coordinateReferenceSystem', 'chemicalSubstance', 'microorganism']) {
    r[field] = { value: 'bad' };
    assert.equal(result(d).valid, false);
    assert.throws(() => eventHash(first(d)), /absolute URI/);
    delete r[field];
  }
  r.chemicalSubstance = 'https://example.org/substance/123';
  assert.deepEqual(codes(result(d)), ['SubstanceIdentifier']);
  assert.equal(result(d, 'compatible').valid, true);
  r.chemicalSubstance = 'https://identifiers.org/inchikey:CZMRCDWAGMRECN-UGDNZRGBSA-N';
  assert.equal(result(d).valid, true);
  r.microorganism = 'https://www.ncbi.nlm.nih.gov/taxonomy/1';
  assert.deepEqual(codes(result(d)), ['ExclusiveSensorSubjects']);
  delete r.chemicalSubstance;
  assert.equal(result(d).valid, true);
  r.microorganism = 'https://example.org/other';
  assert.deepEqual(codes(result(d)), ['TaxonomyIdentifier']);
});

test('sensor components and statistics require complete pairs, preserving zeroes', () => {
  for (const [patch, id] of [
    [r => { delete r.value; }, 'UnitWithoutQuantity'], [r => { r.sDev = 0; }, 'MeanRequired'],
    [r => { r.percRank = 0; }, 'PercentilePair'], [r => { r.percValue = 0; }, 'PercentilePair'],
  ]) {
    const d = sample('temp');
    patch(reports(first(d))[0]);
    for (const mode of ['compliant', 'compatible']) assert.deepEqual(codes(result(d, mode)), [id]);
  }
  for (const field of ['value', 'uom']) {
    const d = sample('xyz');
    delete reports(first(d))[0][field];
    assert.ok(codes(result(d)).includes('ComponentFields'));
  }
  const d = sample('temp');
  Object.assign(reports(first(d))[0], { meanValue: 0, sDev: 0, percRank: 50, percValue: 0 });
  assert.equal(result(d).valid, true);
});

test('private prefixes have a safe, explicit conversion to a web URI for the SQL binding', () => {
  const d = sample('base');
  d['@context'].push({ x_partner: 'https://example.org/work/' });
  first(d).bizStep = 'x_partner:unloading';
  assert.deepEqual(codes(result(d, 'compatible')), ['CurieRequiresWeb']);
  const converted = normalize(d, 'web');
  assert.equal(first(converted).bizStep, 'https://example.org/work/unloading');
  assert.equal(first(d).bizStep, 'x_partner:unloading');
  assert.equal(result(converted, 'compatible').valid, true);
  const t = sample('temp');
  t['@context'] = d['@context'];
  reports(first(t))[0].type = 'x_partner:Probe';
  assert.equal(reports(first(normalize(t, 'web')))[0].type, 'https://example.org/work/Probe');
});

test('canonical Digital Links validate every AI/value pair and prevent ambiguous roles', () => {
  const d = sample('base');
  for (const id of ['https://id.gs1.org./417/0614141000012', 'https://id.gs1.org/%34%31%37/0614141000012',
    'https://id.gs1.org/01/10614141073464/21/', 'https://id.gs1.org/01/10614141073464/21',
    'https://id.gs1.org/01/10614141073464/21/A/21/B',
    'https://id.gs1.org/01/10614141073464/10/L1/21/', 'https://id.gs1.org/01/10614141073464/foo/1']) {
    first(d).epcList = [id];
    assert.equal(result(d, 'compatible').valid, false, id);
  }
  first(d).epcList = ['https://id.gs1.org/01/10614141073464/10/L1/21/S1'];
  assert.equal(result(d).valid, true);
});

test('selected EPC URN schemes require the documented lengths and identifying suffixes', () => {
  const d = sample('route'), e = first(d);
  for (const [id, valid] of [
    ['urn:epc:id:sgtin:0614141.012345.LOT%2F1', true], ['urn:epc:id:sgtin:0614141.012345', false],
    ['urn:epc:id:sgtin:0614141.012345.ABCDEFGHIJKLMNOPQRSTU', false],
    ['urn:epc:id:sscc:0614141.1234567890', true], ['urn:epc:id:sscc:0614141.123456789', false],
  ]) {
    e.epcList = [id];
    assert.equal(result(d).valid, valid, id);
  }
  e.epcList = [];
  e.quantityList = [{ epcClass: 'urn:epc:class:lgtin:0614141.012345.LOT', quantity: 1 }];
  assert.equal(result(d).valid, true);
  e.destinationList[0].destination = 'urn:epc:id:pgln:0614141.0001';
  e.readPoint.id = 'urn:epc:id:sgln:0614141.00001';
  assert.deepEqual(codes(result(d)), ['IdentifierSyntax', 'IdentifierSyntax']);
});

test('party match holds ambiguous identities, reserved aliases and additional RDF assertions', () => {
  const d = sample('route'), map = sample('mapping');
  const legal = sample('entity');
  for (const patch of [e => { e['@graph'] = []; }, e => { e['@included'] = [legal]; },
    e => { e.legalIdentifier['http://www.w3.org/2004/02/skos/core#notation'] = '9999'; },
    e => { e.legalIdentifier.schema['@context'] = {}; }]) {
    const e = structuredClone(legal);
    patch(e);
    assert.equal(matchParty(d, map, e).reason, 'EntityContext');
  }
  d['@context'].push({ ext: 'https://ref.gs1.org/cbv/' });
  first(d).destinationList.push({ type: 'ext:SDT-owning_party', destination: 'urn:epc:id:pgln:0614141.00002' });
  assert.equal(matchParty(d, map, legal).reason, 'ShipmentReview');
  const x = sample('route');
  first(x).epcList = [first(x).destinationList[0].destination];
  assert.equal(matchParty(x, map, legal).reason, 'ShipmentReview');
});

test('independent CBV 2.0 digests cover party order, sensor components and web equivalence', () => {
  const vectors = {
    base: ['44a6994ccc52b9f493f3353457ac46e0d4603043defcc6e74567d40a82e86c40', 293],
    route: ['9ae265d6c1ca5277c5db14246124c73b9a8e356c21c48bd05adfa4c919f364b2', 591],
    xyz: ['25a0c76b101e63aac43f9456dc3140d97e9160d3cffa14ca33473d7537efaa8e', 631],
  };
  for (const [key, [hash, bytes]] of Object.entries(vectors)) {
    const d = sample(key);
    const expected = { eventID: 'ni:///sha-256;' + hash + '?ver=CBV2.0', bytes, matches: null };
    assert.deepEqual(eventHash(first(d)), expected);
    const web = first(normalize(d, 'web'));
    web.destinationList?.reverse();
    assert.deepEqual(eventHash(web), expected);
  }
  const a = sample('xyz'), v = reports(first(a))[0];
  v.component = 'y';
  assert.notEqual(eventHash(first(a)).eventID, eventHash(first(sample('xyz'))).eventID);
  v.type = 'ext:MyQuantity';
  assert.throws(() => eventHash(first(a), { ext: 'https://example.org/' }));
  // An alarm in a sensor report. The value comes from the reference implementation.
  assert.deepEqual(eventHash(first(sample('temp'))),
    { eventID: 'ni:///sha-256;efd9beee3cdbfb17e4073dda795ca93b83942e1f65f0b30251ec4a467eeb0d73?ver=CBV2.0', bytes: 492, matches: null });
});

test('malformed input and large error counts do not echo private data or hide errors', () => {
  for (const value of [null, [], {}, 'x', { '@context': 'https://example.org/dynamic.jsonld' }]) {
    assert.equal(result(value).valid, false);
  }
  const d = sample('route');
  first(d).bizStep = 'https://example.org/private-name';
  const entries = Array(300).fill(first(d));
  d.epcisBody.eventList = [...entries, null];
  const r = result(d);
  assert.equal(r.valid, false);
  assert.equal(r.errors, 301);
  assert.equal(r.omittedFindings, 101);
  assert.doesNotMatch(JSON.stringify(r), /private-name|123456789012345675/);
});

test('party link requires the right role, version, identifier key and half-open event-time interval', () => {
  const route = sample('route'), entity = sample('entity'), map = sample('mapping');
  const row = map.rows[0];
  const link = () => matchParty(route, map, entity);
  assert.equal(link().matched, true);
  assert.equal(link().entity, entity['@id']);
  assert.equal(link().version, map.version);
  row.party = 'https://id.gs1.org/417/0614141000012';
  first(route).eventTime = '2026-11-30T15:00:00Z';
  assert.equal(link().matched, true);
  first(route).eventTime = '2027-01-01T00:00:00+09:00';
  assert.equal(link().reason, 'NoActiveMapping');
  first(route).eventTime = '2026-12-31T23:59:59.999999+09:00';
  assert.equal(link().matched, true);
  row.approved = 'true';
  assert.equal(link().reason, 'ApprovalRequired');
  row.approved = true;
  map.rows.push({ ...row, entity: row.entity + '-other' });
  assert.equal(link().reason, 'OverlappingMappings');
  map.rows.pop();
  const [owner, place] = first(route).destinationList;
  owner.type = 'possessing_party';
  assert.equal(link().reason, 'OwnerCount');
  owner.type = 'owning_party';
  first(route).destinationList.reverse();
  assert.equal(link().matched, true);
  first(route).destinationList.push(owner);
  assert.equal(link().reason, 'OwnerCount');
  first(route).destinationList.pop();
  owner.destination = place.destination;
  assert.equal(link().reason, 'OwnerKey');
  assert.throws(() => matchParty(route, { ...map, version: '' }, entity));
});

test('party match preserves leading zeros and distinguishes register, issuer, entity and local JSON-LD shape', () => {
  for (const change of [e => { e.legalIdentifier.issuedBy['@id'] += '2'; }, e => { e['@id'] += '2'; },
    e => { e.legalIdentifier.schema['@id'] += '2'; }, e => { e.legalIdentifier.notation = 42; },
    e => { e.legalIdentifier.notation = '42'; }]) {
    const entity = sample('entity');
    change(entity);
    assert.equal(matchParty(sample('route'), sample('mapping'), entity).reason, 'RegistrationMismatch');
  }
  const e = sample('entity');
  const link = () => matchParty(sample('route'), sample('mapping'), e);
  e.legalIdentifier['@context'] = 'https://example.org/other';
  assert.equal(link().reason, 'EntityContext');
  delete e.legalIdentifier;
  assert.equal(link().reason, 'RegistrationRequired');
  e['@context'] = 'https://example.org/context';
  assert.equal(link().reason, 'EntityContext');
});

test('capture uses the requested gate, preserves rejection indices and forbids partial corrections', async () => {
  let stored = [];
  const store = { async capture(doc) {
    stored = doc.epcisBody.eventList;
    return { inserted: stored.length, replayed: 0, declared: 0, errors: [] };
  } };
  const mixed = sample('temp');
  reports(first(mixed))[0].uom = 'KGM';
  mixed.epcisBody.eventList.push(first(sample('xyz')));
  await assert.rejects(capture(store, mixed, 'rollback', 'compliant'), /UnitMismatch/);
  assert.equal(stored.length, 0);
  const stats = await capture(store, mixed, 'proceed', 'compliant');
  assert.equal(stats.inserted, 1);
  assert.equal(stats.rejected, 1);
  assert.deepEqual(stats.errors, [{ index: 0, code: 'UnitMismatch', path: 'eventList[0].sensorElementList[0].sensorReport[0].uom' }]);
  assert.deepEqual(stored, sample('xyz').epcisBody.eventList);
  assert.equal((await capture(store, mixed)).inserted, 2);
  await assert.rejects(capture(store, mixed, 'rollback', 'invalid'));
  await assert.rejects(capture(store, sample('fix'), 'proceed', 'compliant'), /require rollback/);
});

test('offline HTML uses computed outcomes, no remote content, and a matching CSP hash', () => {
  const d = demo();
  assert.equal(d.cases.length, 8);
  assert.equal(d.party.matched, true);
  assert.ok(d.cases.every(c => c.original.every(r => r.valid)));
  assert.equal(d.cases[1].changed[0].valid, false);
  assert.equal(d.cases[1].changed[1].valid, true);
  assert.equal(d.cases[7].changed[1].warnings, 1);
  const html = render();
  const js = html.match(/<script>([\s\S]+?)<\/script>/)[1];
  assert.ok(html.includes("script-src 'sha256-" + createHash('sha256').update(js).digest('base64') + "'"));
  assert.doesNotMatch(html, /<script[^>]*src=|<img|innerHTML|fetch\(/i);
  assert.match(html, /EPCIS &amp; CBV/);
});

test('CLI from another directory supports lookup, filters, validation, conversion, mapping and no-clobber output', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-cbv-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  function cli(status, ...args) {
    const r = spawnSync(process.execPath, [path.join(root, 'scripts/epcis.cjs'), ...args],
      { cwd, shell: false, windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.ifError(r.error);
    assert.equal(r.status, status, args.join(' ') + ' ' + r.stderr);
    return r.stdout && JSON.parse(r.stdout);
  }
  assert.equal(cli(0, 'cbv', 'list', '--group', 'BizStep', '--search', '출하').terms.some(e => e.term === 'shipping'), true);
  assert.equal(cli(0, 'cbv', 'lookup', 'urn:epcglobal:cbv:bizstep:shipping').term, 'shipping');
  assert.equal(cli(2, 'cbv', 'lookup', 'Shipping').found, false);
  assert.equal(cli(2, 'cbv', 'lookup', 'shipping', '--group', 'Disp').code, 'WrongVocabulary');
  cli(1, 'cbv', 'list', '--group', 'Disp', '--group', 'BTT');
  cli(1, 'cbv', 'normalize', '--file', file('base'));
  cli(1, 'validate', '--file', file('base'), '--target', '1.2', '--cbv', 'compliant');
  const changed = sample('base');
  delete first(changed).bizStep;
  fs.writeFileSync(path.join(cwd, 'input.json'), JSON.stringify(changed));
  assert.equal(cli(0, 'validate', '--file', 'input.json').valid, true);
  assert.deepEqual(cli(2, 'validate', '--cbv', 'compliant', '--file', 'input.json'),
    cli(2, 'cbv', 'validate', '--file', 'input.json'));
  assert.equal(cli(0, 'cbv', 'validate', '--profile', 'compatible', '--file', 'input.json').valid, true);
  assert.equal(cli(0, 'cbv', 'validate', '--file', file('base'), '--file', file('fix')).history.effective, 1);
  assert.deepEqual(cli(0, 'cbv', 'normalize', '--file', file('base'), '--to', 'web'), normalize(sample('base'), 'web'));
  const party = ['--mapping', file('mapping'), '--entity', file('entity')];
  assert.equal(cli(0, 'cbv', 'party', '--file', file('route'), ...party).matched, true);
  assert.equal(cli(2, 'cbv', 'party', '--file', file('base'), ...party).matched, false);
  const out = cli(0, 'cbv', 'demo', '--out', 'exercise.html');
  assert.equal(fs.readFileSync(out.path, 'utf8'), render());
  cli(1, 'cbv', 'demo', '--out', 'exercise.html');
});
