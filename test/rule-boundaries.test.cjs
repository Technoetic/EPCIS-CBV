'use strict';

// Both sides of the conditions that scripts/verify-planted.cjs showed no
// other test was watching. Each valid row differs from an invalid one in the
// single property under test.
const test = require('node:test');
const assert = require('node:assert/strict');
const { review } = require('../kits/full/epcis/cbv/review.cjs');
const { normalize } = require('../kits/full/epcis/cbv/fields.cjs');
const { byTime, sameContent, uri } = require('../kits/full/epcis/profile.cjs');
const { validateDocument, validateEvent, envelope } = require('../kits/full/epcis/validate.cjs');
const { history } = require('../kits/full/epcis/history.cjs');

const CONTEXT = 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld';
const SERIAL = 'https://id.gs1.org/01/09520123456795/21/1001';
const CHILD = 'https://id.gs1.org/01/09520123456795/21/1002';
const LOT = 'https://id.gs1.org/01/09520123456795/10/R7';
const SSCC = 'https://id.gs1.org/00/095201234567891235';
const ASSET = 'https://id.gs1.org/8004/9520123ASSET1';
const PLACE = 'https://id.gs1.org/414/1234567890128';
const PARTY = 'https://id.gs1.org/417/0614141000012';
const ID = 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab7000aa';
const OTHER = 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab7000bb';
const WHEN = '2026-12-16T13:00:00+09:00';

const event = (changes = {}) => {
  const e = { type: 'ObjectEvent', eventID: ID, eventTime: WHEN, eventTimeZoneOffset: '+09:00', action: 'OBSERVE',
    bizStep: 'shipping', disposition: 'in_transit', epcList: [SERIAL], ...changes };
  for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
  return e;
};
const packed = (type, changes) => event({ type, epcList: undefined, parentID: SSCC, childEPCs: [CHILD], ...changes });
const transformed = changes => event({ type: 'TransformationEvent', action: undefined, epcList: undefined,
  inputQuantityList: [{ epcClass: LOT, quantity: 1 }], outputEPCList: [SERIAL], ...changes });
const measured = report => event({ sensorElementList: [{ sensorReport: [report] }] });
const document = (...eventList) => ({ '@context': [CONTEXT], type: 'EPCISDocument', schemaVersion: '2.0',
  creationDate: '2026-12-16T17:30:00+09:00', epcisBody: { eventList } });
const answer = (...eventList) => ({ ...document(), type: 'EPCISQueryDocument',
  epcisBody: { queryResults: { queryName: 'q', resultsBody: { eventList } } } });
const codes = (e, mode) => review([document(e)], mode).findings.map(f => f.code);

test('an identifier outside its field role is named by the role it does have', () => {
  for (const [changes, expected] of [
    [{ epcList: [SSCC] }, []], [{ epcList: [ASSET] }, []],
    [{ readPoint: { id: PLACE } }, []],
    [{ readPoint: { id: SSCC } }, ['IdentifierRole']], [{ readPoint: { id: ASSET } }, ['IdentifierRole']],
    // GS1 keys this profile does not classify are left alone.
    [{ readPoint: { id: 'https://id.gs1.org/253/9520123000019DOC' } }, []],
    // Only a party written as an SGLN is a legacy spelling. A place where an
    // object belongs, or an object where a party belongs, is an error.
    [{ epcList: ['urn:epc:id:sgln:0614141.00001.0'] }, ['IdentifierRole']],
    [{ destinationList: [{ type: 'owning_party', destination: SERIAL }] }, ['IdentifierRole']],
    [{ destinationList: [{ type: 'owning_party', destination: PLACE }] }, ['IdentifierRole']],
    [{ destinationList: [{ type: 'owning_party', destination: 'urn:epc:id:sgln:0614141.00001.0' }] }, ['LegacyPartySGLN']],
    // An empty reference is allowed for a location number only.
    [{ readPoint: { id: 'urn:epc:id:sgln:061414100001..0' } }, []],
    [{ epcList: ['urn:epc:id:sgtin:0614141012345..A'] }, ['IdentifierSyntax']],
  ]) assert.deepEqual(codes(event(changes)), expected, JSON.stringify(changes));
});

test('only an association may have a location as its parent', () => {
  assert.deepEqual(codes(packed('AssociationEvent', { parentID: PLACE })), []);
  assert.deepEqual(codes(packed('AssociationEvent', { parentID: PARTY })), ['IdentifierRole']);
  assert.deepEqual(codes(packed('AggregationEvent', { parentID: PLACE })), ['IdentifierRole']);
  assert.deepEqual(codes(packed('AggregationEvent', {})), []);
});

test('completeness is verified on unpacking and inferred by observation', () => {
  const unpack = { action: 'DELETE', bizStep: 'unpacking', disposition: 'completeness_verified' };
  const inferred = { set: ['completeness_inferred'] };
  for (const [e, expected] of [
    [packed('AggregationEvent', unpack), []],
    [packed('AggregationEvent', { ...unpack, action: 'OBSERVE' }), ['CompletenessUse']],
    [packed('AggregationEvent', { ...unpack, bizStep: 'packing' }), ['CompletenessUse']],
    [event(unpack), ['CompletenessUse']],
    [packed('AggregationEvent', { ...unpack, disposition: 'completeness_inferred' }), ['CompletenessUse']],
    [event({ persistentDisposition: inferred }), []],
    [event({ action: 'ADD', persistentDisposition: inferred }), ['InferByObservation']],
    [transformed({ persistentDisposition: inferred }), ['InferByObservation']],
    [event({ bizStep: 'inspecting', persistentDisposition: { set: ['completeness_verified'] } }), []],
    [transformed({ bizStep: 'inspecting', persistentDisposition: { set: ['completeness_verified'] } }), ['VerifyByInspection']],
  ]) {
    assert.deepEqual(codes(e), expected);
    // A received message is reported for review, not refused.
    const received = review([document(e)], 'compatible');
    assert.deepEqual([received.valid, received.warnings], [true, expected.length]);
  }
});

test('received messages keep partner-specific sensor values as warnings', () => {
  for (const [report, code] of [
    [{ type: 'Temperature', value: 4, uom: 'CEL', chemicalSubstance: 'https://example.org/water' }, 'SubstanceIdentifier'],
    [{ type: 'Temperature', value: 4, uom: 'CEL', microorganism: 'https://example.org/mould' }, 'TaxonomyIdentifier'],
    [{ type: 'Temperature', exception: 'ALARM_CONDITION' }, 'AlertValue'],
    [{ type: 'Temperature', exception: 'ALARM_CONDITION', booleanValue: true, uriValue: 'https://example.org/a' }, 'AlertValue'],
  ]) {
    assert.equal(review([document(measured(report))]).valid, false, code);
    const received = review([document(measured(report))], 'compatible');
    assert.equal(received.valid, true, code);
    assert.deepEqual(received.findings.map(f => [f.code, f.severity]), [[code, 'warning']]);
  }
});

test('review needs at least one document and also reads query answers', () => {
  for (const bad of [[], undefined, 'x', { length: 1 }]) assert.throws(() => review(bad), /at least one document/);
  const doc = answer(event());
  assert.equal(review([doc]).valid, true);
  assert.equal(history([doc]).raw.length, 1);
  assert.equal(normalize(doc, 'web').epcisBody.queryResults.resultsBody.eventList[0].bizStep,
    'https://ref.gs1.org/cbv/BizStep-shipping');
  // Stored input is a plain document. An answer is not evidence of capture.
  assert.throws(() => validateDocument(doc), /expected EPCISDocument/);
});

test('normalization rewrites extension values only when a web form is requested', () => {
  const doc = document(event({ bizStep: 'ext:unloading', disposition: 'https://example.org/held' }));
  doc['@context'].push({ ext: 'https://example.org/work/' });
  const [compact, web] = ['compact', 'web'].map(to => normalize(doc, to).epcisBody.eventList[0]);
  assert.deepEqual([compact.bizStep, compact.disposition], ['ext:unloading', 'https://example.org/held']);
  assert.deepEqual([web.bizStep, web.disposition], ['https://example.org/work/unloading', 'https://example.org/held']);
  assert.throws(() => normalize(document(event({ bizStep: 'Shipping' })), 'web'),
    e => e.code === 'UnknownTerm' && e.reason === 'UnknownTerm');
});

test('the envelope requires its type, version and event limit', () => {
  const doc = document(event());
  assert.throws(() => envelope({ ...doc, type: 'Other' }), /expected EPCISDocument/);
  assert.throws(() => envelope({ ...doc, schemaVersion: '1.2' }), /schemaVersion 2.0/);
  assert.throws(() => envelope({ ...answer(event()), schemaVersion: '1.2' }, true), /schemaVersion 2.0/);
  const many = n => Array(n).fill(null);
  assert.equal(envelope(document(...many(1000))).events.length, 1000);
  assert.throws(() => envelope(document(...many(1001))), e => e.code === 'TooLarge');
  assert.equal(envelope(answer(...many(10000)), true).events.length, 10000);
  assert.throws(() => envelope(answer(...many(10001)), true), e => e.code === 'TooLarge');
  assert.equal(envelope(answer(), true).events.length, 0);
  assert.throws(() => envelope(document()), /non-empty/);
});

test('sensor values keep their JSON types and consistent statistics', () => {
  const ok = { type: 'Temperature', value: 4, uom: 'CEL' };
  for (const good of [ok, { ...ok, minValue: 4, maxValue: 4 }, { ...ok, minValue: 3, maxValue: 5 }, { ...ok, meanValue: 4, sDev: 0 },
    { ...ok, booleanValue: false }, { ...ok, stringValue: '' }, { ...ok, hexBinaryValue: '' }, { ...ok, hexBinaryValue: '0aFF' },
    { ...ok, time: WHEN }]) validateEvent(measured(good));
  for (const bad of [{ type: '' }, { type: 7 }, { ...ok, uom: 'cel' }, { ...ok, uom: 7 }, { ...ok, value: '4' }, { ...ok, percRank: null },
    { ...ok, minValue: 5, maxValue: 4 }, { ...ok, meanValue: 4, sDev: -1 }, { ...ok, booleanValue: 'true' }, { ...ok, stringValue: 4 },
    { ...ok, hexBinaryValue: 10 }, { ...ok, hexBinaryValue: '0a1' }, { ...ok, time: '2026-12-16T13:00:01+09:00' }]) {
    assert.throws(() => validateEvent(measured(bad)), e => e.code === 'InvalidInput', JSON.stringify(bad));
  }
});

test('event fields that carry no usable assertion are refused', () => {
  const ext = { ext: 'https://example.org/' };
  validateEvent(event({ 'ext:note': 'x' }), ext);
  assert.throws(() => validateEvent(event({ 'ext:note': { nested: true } }), ext), /scalar extensions/);
  assert.throws(() => validateEvent(event({ persistentDisposition: {} })), /set or unset/);
  const ilmd = { 'ext:batch': 'B1' };
  validateEvent(event({ action: 'ADD', ilmd }), ext);
  validateEvent(transformed({ ilmd }), ext);
  assert.throws(() => validateEvent(event({ ilmd }), ext), /ILMD needs/);
  assert.throws(() => validateEvent(event({ action: 'DELETE', ilmd }), ext), /ILMD needs/);
});

test('a declaration follows its event and never names that event as the replacement', () => {
  const declare = (declarationTime, ...correctiveEventIDs) => event({ errorDeclaration: { declarationTime, reason: 'incorrect_data',
    ...(correctiveEventIDs.length ? { correctiveEventIDs } : {}) } });
  validateEvent(declare(WHEN, OTHER));
  assert.throws(() => validateEvent(declare('2026-12-16T12:59:59+09:00')), /precedes/);
  assert.throws(() => validateEvent(declare(WHEN, ID)), /self correction/);
  assert.throws(() => history([document(event(), declare(WHEN, OTHER)), document(declare(WHEN))]),
    e => e.code === 'Conflict' && /declaration/.test(e.reason));
});

test('a repeated event may write zero with or without a sign and nothing else may differ', () => {
  const at = value => document(measured({ type: 'Temperature', value, uom: 'CEL' }));
  assert.equal(history([at(-0), at(0)]).replayed, 1);
  assert.equal(history([at(4), at(4)]).replayed, 1);
  for (const other of [4, '0', false]) {
    const changed = at(0);
    changed.epcisBody.eventList[0].sensorElementList[0].sensorReport[0].value = other;
    assert.equal(sameContent(at(-0), changed), false);
  }
  assert.throws(() => history([at(-0), at(4)]), e => e.code === 'Conflict');
});

test('events at one instant sort by ID with the original before its declaration', () => {
  const a = event(), b = event({ eventID: OTHER }), later = event({ eventTime: '2026-12-16T13:00:00.000001+09:00' });
  const declaration = { ...a, errorDeclaration: {} };
  assert.ok(byTime(a, later) < 0 && byTime(later, a) > 0);
  assert.ok(byTime(a, b) < 0 && byTime(b, a) > 0);
  assert.ok(byTime(a, declaration) < 0 && byTime(declaration, a) > 0);
  assert.equal(byTime(a, a), 0);
});

test('a GS1 field is beyond this version only where the standard allows more fields', () => {
  const problem = changes => { try { return void validateDocument(document(event(changes))); } catch (e) { return [e.code, /write ext:x$/.test(e.reason)]; } };
  assert.equal(problem({}), undefined);
  for (const field of ['gs1:x', 'cbvmda:x']) assert.deepEqual(problem({ [field]: 1 }), ['Unsupported', true]);
  assert.deepEqual(problem({ 'nope:x': 1 }), ['InvalidInput', false]);
  assert.deepEqual(problem({ quantityList: [{ epcClass: LOT, 'gs1:x': 1 }] }), ['InvalidInput', false]);
});

test('a term in its URN spelling is refused with the word that JSON uses', () => {
  const step = bizStep => () => validateDocument(document(event({ bizStep })));
  step('shipping')();
  assert.throws(step('urn:epcglobal:cbv:bizstep:shipping'), /Write shipping,/);
  assert.throws(step('urn:epcglobal:cbv:disp:in_transit'), e => !/Write/.test(e.reason));
});

test('a URI is bounded, parseable and correctly escaped', () => {
  const sized = n => 'https://example.org/'.padEnd(n, 'a');
  assert.equal(uri(sized(1000)).length, 1000);
  for (const bad of [sized(1001), 'https://example.org/%zz', 'https://[bad', 'example', 7]) assert.throws(() => uri(bad), /absolute URI/);
});
