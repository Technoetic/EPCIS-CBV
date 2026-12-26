'use strict';

// What a result says when a record is missing that would have connected the
// goods: one half of a process, or the departure of goods that turned up at
// another place. A zero has to look different from "nobody wrote it down".
// Expected answers are worked out by hand. Synthetic documents only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace, lineageLeadTime } = require('../kits/full/epcis/trace.cjs');
const { blastRadius } = require('../kits/full/epcis/assurance.cjs');

const GTIN = 'https://id.gs1.org/01/09521234543213', RAW = 'https://id.gs1.org/01/09521000000001/10/RAW1', OTHER = 'https://id.gs1.org/01/09521000000001/10/RAW2';
const unit = n => GTIN + '/21/' + n, LOT = GTIN + '/10/P1', PALLET = 'https://id.gs1.org/00/095201234567891235';
const PLANT = 'https://id.gs1.org/414/9521234000013', SHOP = 'https://id.gs1.org/414/9521234000099', DOOR = 'https://id.gs1.org/414/9521234000020';
let count = 0;
const event = (type, hour, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: '2026-12-01T' + String(hour).padStart(2, '0') + ':00:00Z', eventTimeZoneOffset: '+00:00', ...more });
const kg = (epcClass, quantity = 5) => ({ epcClass, quantity, uom: 'KGM' });
const process = (hour, more) => event('TransformationEvent', hour, { bizStep: 'commissioning', ...more });
const make = (hour, epcs, more = {}) => process(hour, { inputQuantityList: [kg(RAW)], outputEPCList: epcs, ...more });
const scan = (hour, bizStep, epcList, more = {}) => event('ObjectEvent', hour, { action: 'OBSERVE', bizStep, ...(epcList ? { epcList } : {}), ...more });
const at = (place, door = place) => ({ readPoint: { id: door }, bizLocation: { id: place } });
const run = n => ({ transformationID: 'https://example.com/run/' + n });
const doc = eventList => ({ '@context': 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld', type: 'EPCISDocument',
  schemaVersion: '2.0', creationDate: '2026-12-10T00:00:00Z', epcisBody: { eventList } });
const ask = (events, root = RAW, until) => trace(history([doc(events)]), root, until);
const reasons = list => list.map(x => x.reason);
const blast = (events, root = RAW) => reasons(blastRadius([doc(events)], { root }).alerts);
const T = hour => '2026-12-01T' + String(hour).padStart(2, '0') + ':30:00Z';

test('goods that went into a process without a product are asked about, whatever they went in as', () => {
  const arrives = scan(1, 'receiving', undefined, { quantityList: [kg(RAW, 500)] }), order = { bizTransactionList: [{ type: 'prodorder', bizTransaction: 'https://example.com/mo/7' }] };
  const part = unit('part'), half = more => process(3, { ...run(7), ...more });
  const cases = {
    'nothing else on record': [[arrives, half({ inputQuantityList: [kg(RAW)] })], RAW, RAW],
    'the products are connected by the order only': [[half({ inputQuantityList: [kg(RAW)], ...order }), scan(4, 'commissioning', [unit(1)], { action: 'ADD', ...order }), scan(5, 'shipping', [unit(1)])], RAW, RAW],
    'something made from it': [[process(2, { inputQuantityList: [kg(RAW)], outputQuantityList: [kg(LOT)] }), half({ inputQuantityList: [kg(LOT)] })], RAW, LOT],
    'a part with its own number': [[scan(1, 'receiving', [part]), half({ inputEPCList: [part] })], part, part],
    'in a container': [[event('AggregationEvent', 2, { action: 'ADD', parentID: PALLET, childQuantityList: [kg(RAW)], bizStep: 'packing' }), half({ inputEPCList: [PALLET] })], RAW, RAW],
  };
  for (const [name, [events, root, id]] of Object.entries(cases)) {
    const out = ask(events, root), used = events.find(e => e.transformationID);
    assert.deepEqual(out.alerts, [{ eventID: used.eventID, transformationID: used.transformationID, ids: [id], reason: 'PROCESS_WITHOUT_OUTPUT' }], name);
    assert.deepEqual([out.reviewRequired, blast(events, root)], [true, ['PROCESS_WITHOUT_OUTPUT']], name);
    const time = lineageLeadTime([doc(events)], root);
    assert.deepEqual([time.complete, time.leadTimeMinutes, time.missing], [false, null, [{ node: 'process:' + used.transformationID, reason: 'PROCESS_WITHOUT_OUTPUT' }]], name);
  }
});

test('a process that is recorded in two halves, destroys things or concerns other goods asks nothing', () => {
  const left = scan(6, 'shipping', [unit(1)]), into = process(2, { ...run(1), inputQuantityList: [kg(RAW)] }), out = process(3, { ...run(1), outputEPCList: [unit(1)] });
  for (const events of [[into, out, left], [{ ...out, eventTime: '2026-12-01T01:00:00Z' }, into, left],
    [make(2, [unit(1)]), process(3, { ...run(2), inputQuantityList: [kg(OTHER)] }), left],
    [make(2, [unit(1)]), process(3, { ...run(2), inputEPCList: [unit(1)], bizStep: 'destroying' })],
    [make(2, [unit(1)]), process(3, { ...run(2), inputEPCList: [unit(1)], bizStep: undefined, disposition: 'disposed' })]].map(list => list.map(e => JSON.parse(JSON.stringify(e))))) {
    assert.deepEqual([reasons(ask(events).alerts), blast(events)], [[], []]);
  }
  // Asked for the time between the two halves: the process was running.
  const between = ask([into, out, left], RAW, T(2));
  assert.deepEqual([between.alerts, reasons(between.notices)], [[], ['PROCESS_WITHOUT_OUTPUT']]);
});

test('a product of which nobody says what it was made of is asked about while the goods were at hand', () => {
  const arrives = scan(1, 'receiving', undefined, { quantityList: [kg(RAW, 500)] }), left = scan(6, 'shipping', [unit(1)]);
  const made = process(3, { ...run('T1'), outputEPCList: [unit(1)] });
  const out = ask([arrives, made, left]);
  assert.deepEqual(out.alerts, [{ eventID: made.eventID, transformationID: made.transformationID, ids: [unit(1)], reason: 'PROCESS_WITHOUT_INPUT' }]);
  assert.deepEqual([out.counts.produced, blast([arrives, made, left])], [0, ['PROCESS_WITHOUT_INPUT']]);
  // Two systems wrote the number of one process in two ways: both halves ask.
  const twoNames = [arrives, process(2, { ...run('T-1'), inputQuantityList: [kg(RAW)] }), made, left];
  assert.deepEqual([reasons(ask(twoNames).alerts), blast(twoNames)], [['PROCESS_WITHOUT_OUTPUT', 'PROCESS_WITHOUT_INPUT'], ['PROCESS_WITHOUT_OUTPUT', 'PROCESS_WITHOUT_INPUT']]);
  // The way back from a product ends there.
  assert.deepEqual(reasons(ask([made, left], unit(1)).alerts), ['PROCESS_WITHOUT_INPUT']);
  // Before the lot was there, and after all of it had been used.
  const all = scan(4, 'receiving', undefined, { quantityList: [kg(RAW)] }), used = make(5, [unit(2)]), gone = scan(7, 'shipping', [unit(2)]);
  for (const events of [[made, all, used, gone], [all, used, gone, { ...made, eventTime: '2026-12-01T08:00:00Z' }]]) {
    const quiet = ask(events);
    assert.deepEqual([quiet.alerts, reasons(quiet.notices)], [[], ['PROCESS_WITHOUT_INPUT', 'ROOT_ITSELF_MOVED']]);
  }
});

test('goods that arrive at another place have left, even if no scan says so', () => {
  const made = make(1, [unit(1)], at(PLANT)), amount = { quantityList: [{ epcClass: LOT, quantity: 40 }] };
  const lot = process(1, { inputQuantityList: [kg(RAW)], outputQuantityList: [{ epcClass: LOT, quantity: 40 }], ...at(PLANT) });
  const party = n => 'https://id.gs1.org/417/' + n, sent = { sourceList: [{ type: 'owning_party', source: party('9521234000013') }], destinationList: [{ type: 'owning_party', destination: party('9521234000099') }] };
  const cases = {
    'a serial': [[made, scan(5, 'accepting', [unit(1)], at(SHOP))], RAW, unit(1)],
    'asked by its own number': [[made, scan(5, 'receiving', [unit(1)], at(SHOP))], unit(1), unit(1)],
    'an amount of a lot': [[lot, scan(5, 'receiving', undefined, { ...amount, ...at(SHOP) })], RAW, LOT],
    'asked by the lot': [[lot, scan(5, 'receiving', undefined, { ...amount, ...at(SHOP) })], LOT, LOT],
    'on a pallet': [[made, event('AggregationEvent', 2, { action: 'ADD', parentID: PALLET, childEPCs: [unit(1)], bizStep: 'packing' }), scan(5, 'receiving', [PALLET], at(SHOP))], RAW, unit(1)],
    'first into the own store': [[made, scan(3, 'receiving', [unit(1)], at(PLANT + '/254/store')), scan(5, 'receiving', [unit(1)], at(SHOP))], RAW, unit(1)],
    'no places, but a sender': [[make(1, [unit(1)]), scan(5, 'receiving', [unit(1)], sent)], RAW, unit(1)],
  };
  for (const [name, [events, root, id]] of Object.entries(cases)) {
    const out = ask(events, root);
    assert.deepEqual(out.alerts, [{ reason: 'ARRIVED_WITHOUT_LEAVING', count: 1, examples: [id] }], name);
    assert.deepEqual([out.counts.shipped + out.counts.shippedLots, out.notLeft.examples], [0, [id]], name);
  }
  // One of two has a departure.
  const two = ask([make(1, [unit(1), unit(2)], at(PLANT)), scan(3, 'shipping', [unit(1)], at(PLANT)), scan(5, 'receiving', [unit(1), unit(2)], at(SHOP))]);
  assert.deepEqual(two.alerts, [{ reason: 'ARRIVED_WITHOUT_LEAVING', count: 1, examples: [unit(2)] }]);
});

test('an arrival at the same place, at a place that nobody named or of bought goods is no departure', () => {
  const made = make(1, [unit(1)], at(PLANT));
  const cases = {
    'the own store': [made, scan(5, 'receiving', [unit(1)], at(PLANT))],
    'another part of the own site': [make(1, [unit(1)], at(PLANT + '/254/line-1')), scan(5, 'receiving', [unit(1)], at(PLANT + '/254/store'))],
    'a door that belongs to the own site': [made, scan(2, 'storing', [unit(9)], at(PLANT, DOOR)), scan(5, 'receiving', [unit(1)], { readPoint: { id: DOOR } })],
    'no places': [make(1, [unit(1)]), scan(5, 'receiving', [unit(1)])],
  };
  for (const [name, events] of Object.entries(cases)) {
    const out = ask(events);
    assert.deepEqual([out.alerts, reasons(out.notices)], [[], ['NOT_SEEN_LEAVING', 'ARRIVED_WITHOUT_LEAVING']], name);
  }
  // Left and arrived; arrived at another plant and used there.
  assert.deepEqual(ask([made, scan(3, 'shipping', [unit(1)], at(PLANT)), scan(5, 'receiving', [unit(1)], at(SHOP))]).alerts, []);
  const used = [made, scan(3, 'receiving', [unit(1)], at(SHOP)), process(4, { inputEPCList: [unit(1)], outputEPCList: [unit(2)], ...at(SHOP) }), scan(5, 'shipping', [unit(2)], at(SHOP))];
  assert.deepEqual([ask(used).alerts, ask(used).shipped], [[], [unit(2)]]);
  // The receiver has its own papers only.
  assert.deepEqual(ask([scan(5, 'receiving', [unit(1)], { ...at(SHOP), sourceList: [{ type: 'location', source: PLANT }] })], unit(1)).alerts, []);
});

test('goods of which only the presence is known say so, so that the zeros are not read as an answer', () => {
  const here = scan(1, 'receiving', undefined, { quantityList: [kg(RAW, 500)] });
  for (const events of [[here], [scan(1, 'storing', undefined, { quantityList: [kg(RAW, 500)] })],
    [here, scan(2, 'commissioning', [unit(1)], { action: 'ADD' }), scan(3, 'shipping', [unit(1)])]]) {
    const out = ask(events);
    assert.deepEqual([out.alerts, out.notices], [[], [{ reason: 'NOT_SEEN_USED', id: RAW }]]);
  }
  // Something is known of these: used, left, or made and not seen leaving.
  assert.deepEqual(reasons(ask([here, make(2, [unit(1)]), scan(3, 'shipping', [unit(1)])]).notices), ['ROOT_ITSELF_MOVED']);
  assert.deepEqual(reasons(ask([here, scan(2, 'shipping', undefined, { quantityList: [kg(RAW, 500)] })]).notices), []);
  assert.deepEqual(reasons(ask([scan(1, 'commissioning', undefined, { action: 'ADD', quantityList: [kg(RAW, 500)] })]).notices), ['NOT_SEEN_LEAVING']);
});
