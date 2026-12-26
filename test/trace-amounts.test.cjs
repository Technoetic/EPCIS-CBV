'use strict';

// Amounts that may stand for affected goods, and one balance per lot. Every
// rule is tried from both sides: the records that must be asked about, and the
// normal records next to them that must stay quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { statusBasis } = require('../kits/full/epcis/basis.cjs');
const { blastRadius } = require('../kits/full/epcis/blast.cjs');

const digit = text => text + (10 - [...text].reverse().reduce((sum, d, i) => sum + d * (i % 2 ? 1 : 3), 0) % 10) % 10;
const item = (n, indicator = 0) => 'https://id.gs1.org/01/' + digit(indicator + '9529999' + String(n).padStart(5, '0'));
const lot = (n, name, indicator) => item(n, indicator) + '/10/' + name, serial = (n, name) => item(n) + '/21/' + name;
const pallet = n => 'https://id.gs1.org/00/' + digit('09529999' + String(n).padStart(9, '0')), crate = n => 'https://id.gs1.org/8003/09529999000774C' + n;

// RAW goes into PART (a lot by amount) or into UNITS (serials without a lot).
const RAW = lot(90001, 'R1'), OTHER_RAW = lot(90002, 'R2'), PART = lot(20001, 'L1'), CASES = lot(20001, 'L1', 1);
const UNITS = ['1', '2', '3'].map(n => serial(10001, n)), UNIT_LOT = lot(10001, 'L1'), NEXT = serial(10003, 'X'), P = pallet(1), P2 = pallet(2), C = crate(1), C2 = crate(2);

let count = 0;
const event = (type, hour, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: new Date(Date.UTC(2026, 11, 1) + Math.round(hour * 3600000)).toISOString().replace('.000Z', 'Z'), eventTimeZoneOffset: '+00:00', ...more });
const q = (epcClass, quantity, uom) => ({ epcClass, ...(quantity === undefined ? {} : { quantity }), ...(uom ? { uom } : {}) }), kg = (epcClass, n = 10) => q(epcClass, n, 'KGM');
const lists = (list, epcs, amounts) => ({ ...(list.some(x => typeof x === 'string') ? { [epcs]: list.filter(x => typeof x === 'string') } : {}),
  ...(list.some(x => x.epcClass) ? { [amounts]: list.filter(x => x.epcClass) } : {}) });
const make = (hour, inputs, outputs, more) => event('TransformationEvent', hour, { ...lists(inputs, 'inputEPCList', 'inputQuantityList'), ...lists(outputs, 'outputEPCList', 'outputQuantityList'), bizStep: 'commissioning', ...more });
const pack = (hour, parentID, ...inside) => event('AggregationEvent', hour, { action: 'ADD', parentID, ...lists(inside, 'childEPCs', 'childQuantityList'), bizStep: 'packing' });
const unpack = (hour, parentID, ...out) => event('AggregationEvent', hour, { action: 'DELETE', parentID, ...lists(out, 'childEPCs', 'childQuantityList'), bizStep: 'unpacking' });
const scan = (hour, bizStep, ...what) => event('ObjectEvent', hour, { action: 'OBSERVE', bizStep, ...lists(what, 'epcList', 'quantityList') });
const order = (hour, more, ...what) => event('TransactionEvent', hour, { action: 'ADD', bizStep: 'shipping', ...lists(what, 'epcList', 'quantityList'),
  bizTransactionList: [{ type: 'desadv', bizTransaction: 'https://example.com/da/1' }], ...more });
const doc = events => ({ '@context': ['https://ref.gs1.org/standards/epcis/epcis-context.jsonld', { ext: 'https://example.com/ext/' }],
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-10T00:00:00Z', epcisBody: { eventList: events } });
const reasons = out => out.alerts.map(a => a.reason).sort();
const run = (events, root = RAW) => trace(history([doc(events)]), root), blast = (events, root = RAW) => blastRadius([doc(events)], { root });
const left = (out, id = PART) => out.lots.find(l => l.id === id).shipped.map(x => x.quantity);
// Every row: what is recorded, the reasons of trace, and the reasons of blast
// radius where they are part of the rule.
function table(rows) {
  for (const [name, events, asked, blasted] of rows) {
    assert.deepEqual(reasons(run(events)), asked, name);
    if (blasted) assert.deepEqual(reasons(blast(events)), blasted, name + ', blast radius');
  }
}

const serials = make(1, [kg(RAW)], UNITS), three = q(UNIT_LOT, 3), ship = (hour, ...what) => scan(hour, 'shipping', ...what);

test('a lot by amount may be the serials whose lot nobody recorded', () => {
  table([
    ['leaves', [serials, ship(3, three)], ['LOT_SHIPMENT_MAY_INCLUDE_SERIAL'], ['LOT_MAY_INCLUDE_SERIAL']],
    ['leaves on a pallet', [serials, pack(2, P, three), ship(3, P)], ['LOT_SHIPMENT_MAY_INCLUDE_SERIAL'], ['LOT_MAY_INCLUDE_SERIAL']],
    ['arrives', [serials, scan(3, 'receiving', three)], ['LOT_RECEIPT_MAY_INCLUDE_SERIAL'], ['LOT_MAY_INCLUDE_SERIAL']],
    ['goes into the next process', [serials, make(2, [three], [NEXT]), ship(3, NEXT)], ['LOT_INPUT_MAY_INCLUDE_SERIAL'], ['LOT_MAY_INCLUDE_SERIAL']],
    ['one of them is still here', [serials, ship(2, ...UNITS.slice(1)), ship(3, three)], ['LOT_SHIPMENT_MAY_INCLUDE_SERIAL'], ['LOT_MAY_INCLUDE_SERIAL']],
    ['a departure of them was void', [serials, ship(2, ...UNITS), scan(2.5, 'void_shipping', ...UNITS), ship(3, three)], ['LOT_SHIPMENT_MAY_INCLUDE_SERIAL'], ['LOT_MAY_INCLUDE_SERIAL']],
    ['a second plant uses them under the lot', [serials, ship(2, ...UNITS), scan(3, 'receiving', ...UNITS), make(4, [three], [NEXT]), ship(5, NEXT)], ['LOT_INPUT_MAY_INCLUDE_SERIAL'], ['LOT_MAY_INCLUDE_SERIAL']],
  ]);
  const { alerts } = run([serials, ship(2, UNITS[0]), ship(3, three)]);
  assert.deepEqual([alerts[0].id, alerts[0].candidates, alerts[0].examples], [UNIT_LOT, 2, UNITS.slice(1)]);
});

test('no question about a lot when the way of every affected serial is known', () => {
  table([
    ['left by number', [serials, ship(2, ...UNITS), ship(3, three)], [], []],
    ['left by number later', [serials, ship(3, three), ship(4, ...UNITS)], [], []],
    ['left in a box', [serials, pack(2, P, ...UNITS), ship(2.5, P), ship(3, three)], [], []],
    ['used by number', [serials, make(2, UNITS, [NEXT]), ship(3, three, NEXT)], [], []],
    ['destroyed', [serials, event('ObjectEvent', 2, { action: 'DELETE', bizStep: 'destroying', epcList: UNITS }), ship(3, three)], [], []],
    ['the lot left before they were made', [ship(0.5, three), serials], []],
    ['the lot was made of something else', [make(0.5, [kg(OTHER_RAW)], [three]), serials, ship(3, three)], [], []],
    ['they have a lot of their own', [make(1, [kg(RAW)], UNITS, { ilmd: { 'ext:lotNumber': 'L7' } }), ship(3, three)], [], []],
    ['another item', [serials, ship(3, q(lot(10002, 'L1'), 3))], [], []],
  ]);
});

test('goods recorded by item only and by lot or serial elsewhere give one word in both reports', () => {
  const plain = make(1, [kg(RAW)], [q(item(10001), 100)]), named = q(UNIT_LOT, 100), word = ['CLASS_WITHOUT_LOT'];
  table([
    ['a lot leaves', [plain, ship(3, named)], word, word],
    ['a lot leaves on a pallet', [plain, pack(2, P, named), ship(3, P)], word, word],
    ['a serial leaves', [plain, ship(3, UNITS[0])], word, word],
    ['a lot is used', [plain, make(2, [named], [NEXT]), ship(3, NEXT)], word, word],
    ['a serial is used', [plain, make(2, [UNITS[0]], [NEXT]), ship(3, NEXT)], word, word],
    ['all of it left by item', [plain, ship(2, q(item(10001), 100)), ship(3, named)], []],
    ['the lot was made of something else', [plain, make(1.5, [kg(OTHER_RAW)], [named]), ship(3, named)], [], []],
    ['the serial was made of something else', [plain, make(1.5, [kg(OTHER_RAW)], [UNITS[0]]), ship(3, UNITS[0])], [], []],
    ['another item', [plain, ship(3, serial(10002, '1'))], [], []],
  ]);
  const [found] = run([plain, ship(3, named)]).alerts;
  assert.deepEqual([found.id, found.other], [item(10001), UNIT_LOT]);
  // The other way round, a lot that has left is not in a later amount without lot.
  const parts = make(1, [kg(RAW)], [named]), loose = q(item(10001), 60);
  table([
    ['the lot is still here', [parts, ship(3, loose)], ['CLASS_SHIPMENT_WITHOUT_LOT']],
    ['the lot has left', [parts, ship(2, named), ship(3, loose)], []],
    ['the lot was not made yet', [ship(0.5, loose), parts], []],
  ]);
});

const parts = make(1, [kg(RAW)], [q(PART, 500)]), hundred = make(1, [kg(RAW)], [q(PART, 100)]), ten = q(CASES, 10);

test('cases by amount are asked about like a case with a serial number', () => {
  const unknown = ['NO_KNOWN_CONTENTS'];
  table([
    ['leave', [parts, ship(3, ten)], unknown, unknown],
    ['leave without a lot number', [parts, ship(3, q(item(20001, 1), 10))], unknown, unknown],
    ['leave on a pallet', [parts, pack(2, P, ten), ship(3, P)], unknown, unknown],
    ['arrive', [parts, scan(3, 'receiving', ten)], unknown, unknown],
    ['are used', [parts, make(3, [ten], [NEXT]), ship(4, NEXT)], unknown, unknown],
    ['hold something nobody named', [parts, ship(3, q(lot(20077, 'Z9', 1), 10))], [], []],
    ['were packed by a recorded process', [parts, make(2, [q(PART, 500)], [ten]), ship(3, ten)], [], []],
    ['were made of something else', [parts, make(2, [kg(OTHER_RAW)], [ten]), ship(3, ten)], [], []],
    ['belong to parts that were made of something else', [parts, make(1.5, [kg(OTHER_RAW)], [q(lot(20002, 'L2'), 500)]), ship(3, q(lot(20002, 'L2', 1), 10))], [], []],
    ['leave after all parts have left', [parts, ship(2, q(PART, 500)), ship(3, ten)], []],
    ['are bought, arrive and are used', [parts, scan(2, 'receiving', q(lot(20077, 'Z9', 1), 10)), make(3, [q(lot(20077, 'Z9', 1), 10)], [NEXT]), ship(4, NEXT)], [], []],
  ]);
  const [found] = run([parts, ship(3, ten)]).alerts, [same] = blast([parts, ship(3, ten)]).alerts;
  assert.deepEqual([found.id, found.candidates], [CASES, [{ id: PART, why: 'same item inside, same lot number' }]]);
  assert.deepEqual([same.id, same.candidates], [found.id, found.candidates]);
});

test('a pallet and its amount in one event, and the pallet at the gate, are one load', () => {
  const load = pack(2, P, q(PART, 100)), both = ship(3, P, q(PART, 100)), gate = scan(4, 'departing', P);
  for (const [name, events, amounts] of [
    ['gate afterwards', [parts, load, both, gate], [100]],
    ['gate before', [parts, load, scan(2.5, 'departing', P), both], [100]],
    ['all that was made', [hundred, load, both, gate], [100]],
    ['named only when it was loaded', [parts, load, scan(3, 'loading', P, q(PART, 100)), gate], [100]],
    ['packs and ships in one event', [parts, { ...pack(2, P, q(PART, 100)), bizStep: 'shipping' }, gate], [100]],
    ['packs the rest and ships in one event', [parts, pack(1.5, P, q(PART, 50)), { ...pack(2, P, q(PART, 100)), bizStep: 'shipping' }, gate], [150]],
    ['order with the pallet', [parts, load, order(3, { parentID: P }, q(PART, 100)), gate], [100]],
    ['two boxes on the pallet', [parts, pack(1.5, P2, q(PART, 60)), pack(1.6, pallet(3), q(PART, 40)), pack(2, P, P2, pallet(3)), both, gate], [100]],
    ['40 dropped and 40 added on the way', [parts, pack(2, C, q(PART, 100)), ship(3, C), unpack(4, C, q(PART, 40)), scan(5, 'receiving', C), pack(6, C, q(PART, 40)), ship(7, C)], [140]],
  ]) {
    const out = run(events);
    assert.deepEqual([left(out), out.alerts], [amounts, []], name);
  }
  assert.ok(run([parts, load, both, gate]).notices.some(n => n.reason === 'LOT_NAMED_WITH_ITS_CONTAINER'));
  // The amount itself was scanned, so the state does not rest on the packing alone.
  const { entities } = statusBasis([doc([parts, load, both, gate])], { root: RAW });
  assert.equal(entities.find(e => e.id === PART).operationalRoles.shipmentBasis, 'direct-class-observation');
});

test('one amount on two kinds of record may be counted twice', () => {
  const amount = q(PART, 100), load = pack(2, P, amount), gate = scan(3, 'departing', P), twice = ['LOT_MAY_BE_COUNTED_TWICE'];
  table([
    ['dock and order', [parts, ship(3, amount), order(3.1, {}, amount)], twice],
    ['pallet, then the amount', [parts, load, gate, ship(3.2, amount)], twice],
    ['the amount, then the pallet', [parts, load, ship(2.5, amount), gate], twice],
    ['two pallets and one line of the order', [parts, pack(2, P, q(PART, 50)), pack(2, P2, q(PART, 50)), scan(3, 'departing', P), scan(3.1, 'departing', P2), order(3.2, {}, amount)], twice],
    ['another amount', [parts, load, gate, ship(3.2, q(PART, 70))], []],
    ['two equal pallets', [parts, load, pack(2, P2, amount), ship(3, P), scan(4, 'departing', P2)], []],
    // What has left cannot be packed. An order can be older than the packing.
    ['the amount leaves, then a pallet is packed', [parts, ship(1.5, amount), load, gate], []],
    ['the amount leaves, then the pallet is filled up', [parts, pack(2, P, q(PART, 60)), ship(2.2, amount), pack(2.5, P, q(PART, 40)), gate], []],
    ['the order, then the pallet is packed', [parts, order(1.5, {}, amount), load, gate], twice],
    ['two equal shipments of one kind', [parts, ship(3, amount), ship(9, amount)], []],
    ['came back in between', [parts, load, gate, scan(4, 'receiving', P), unpack(5, P), ship(6, amount)], []],
    // Three pallets of different days are not the line of an order that came much later.
    ['loads of other days', [parts, pack(2, P, q(PART, 50)), pack(2, P2, q(PART, 50)), pack(2, pallet(3), q(PART, 70)), ship(3, P), ship(4, P2), ship(5, pallet(3)), order(6, {}, amount)], []],
  ]);
});

test('a void takes back one record, and a second one of the same goods is asked about', () => {
  const amount = q(PART, 100), load = pack(2, P, amount), gate = scan(3, 'departing', P), off = (hour, ...what) => scan(hour, 'void_shipping', ...what), ask = ['REVIEW_VOID_SHIPPING'];
  const units = make(1, [kg(RAW)], UNITS), inside = pack(2, P, ...UNITS);
  table([
    ['at two steps', [parts, ship(3, amount), scan(3.5, 'departing', amount), off(4, amount)], ask],
    ['the amount, then its pallet; the amount is void', [parts, load, ship(2.5, amount), gate, off(4, amount)], ask],
    ['the amount, then its pallet; the pallet is void', [parts, load, ship(2.5, amount), gate, off(4, P)], ask],
    ['a part of it is void', [parts, load, ship(2.5, amount), gate, off(4, q(PART, 30))], ask],
    ['an order and two scans; one scan is void', [parts, order(3, {}, amount), ship(3.1, q(PART, 40)), ship(3.2, q(PART, 60)), off(4, q(PART, 40))], ask],
    ['a crate, then its pallet; the crate is void', [parts, pack(2, C, amount), pack(2.1, P, C), ship(3, C), scan(3.5, 'departing', P), off(4, C)], ask],
    ['a serial, then its pallet; the serial is void', [units, inside, ship(2.5, UNITS[0]), gate, off(4, UNITS[0])], ask],
    // Two voids take back both records, and what comes after a void is new.
    ['a void for each step', [parts, ship(3, amount), scan(3.5, 'departing', amount), off(4, amount), off(4.1, amount)], []],
    ['void, then the next step', [parts, ship(3, amount), off(3.5, amount), scan(4, 'departing', amount)], []],
    ['two equal shipments of one kind', [parts, ship(3, amount), ship(5, amount), off(6, amount)], []],
    ['came back in between', [parts, ship(3, amount), scan(4, 'receiving', amount), scan(5, 'departing', amount), off(6, amount)], []],
    ['its pallet had arrived', [parts, pack(2, C, amount), pack(2.1, P, C), ship(3, P), scan(4, 'receiving', P), ship(5, C), off(6, C)], []],
    ['another amount', [parts, load, gate, ship(3.2, q(PART, 70)), off(4, q(PART, 70))], []],
    ['loaded, shipped, void', [parts, scan(2, 'loading', amount), ship(3, amount), off(4, amount)], []],
    ['packed after the first had left', [parts, ship(1.5, amount), load, gate, off(4, P)], []],
  ]);
});

test('what is still in one container has not left or been used in another', () => {
  const amount = q(PART, 100), own = 'https://example.com/steps/gate', loads = [parts, pack(2, P, amount), pack(2, P2, amount)];
  table([
    ['loaded, and another one leaves', [...loads, scan(3, 'loading', P), ship(4, P2)], ['PREPARED_NOT_SHIPPED']],
    ['in transport, and another one leaves', [...loads, scan(3, 'transporting', P), ship(4, P2)], ['POSSIBLE_SHIPMENT']],
    ['another one has left, then in transport', [...loads, ship(3, P2), scan(4, 'transporting', P)], ['POSSIBLE_SHIPMENT']],
    ['at a step of the plant, and another one is used', [...loads, scan(3, own, P), make(4, [P2], [NEXT]), ship(9, NEXT)], ['UNKNOWN_BUSINESS_STEP']],
    ['loaded and emptied, and the goods leave in another one', [parts, pack(2, P, amount), scan(3, 'loading', P), unpack(3.5, P), pack(4, P2, amount), ship(5, P2)], []],
    ['loaded, and it leaves by amount', [parts, pack(2, P, amount), scan(3, 'loading', P), ship(4, amount)], []],
    ['loaded by amount, and it leaves in a pallet', [parts, scan(2, 'loading', amount), pack(3, P, amount), ship(4, P)], []],
    ['at a step of the plant, and then used', [parts, pack(2, P, amount), scan(3, own, P), make(4, [P], [NEXT]), ship(9, NEXT)], []],
    // 30 and 70 leave, each seen at two steps: that is 100, and not 130.
    ['more was loaded than left', [parts, scan(2, 'loading', q(PART, 130)), pack(2.5, P, q(PART, 30)), pack(2.5, P2, q(PART, 70)), ship(3, P), ship(3.1, P2), scan(3.2, 'departing', P)], ['PREPARED_NOT_SHIPPED']],
    ['as much was loaded as left', [parts, scan(2, 'loading', amount), pack(2.5, P, q(PART, 30)), pack(2.5, P2, q(PART, 70)), ship(3, P), ship(3.1, P2), scan(3.2, 'departing', P)], []],
  ]);
});

test('a lot that moves thousands of times is read in seconds', () => {
  const events = [make(1, [kg(RAW)], [q(PART, 1e6)])];
  for (let i = 0; i < 1200; i++) for (const [j, step] of ['departing', 'receiving', 'shipping', 'receiving'].entries()) events.push(scan(2 + (4 * i + j) / 600, step, q(PART, 100)));
  const docs = []; for (let i = 0; i < events.length; i += 900) docs.push(doc(events.slice(i, i + 900)));
  const start = Date.now(), out = trace(history(docs), RAW);
  assert.deepEqual([left(out), out.alerts], [[240000], []]);
  assert.ok(Date.now() - start < 8000, 'took ' + (Date.now() - start) + ' ms');
});

test('a container that leaves full on paper after its lot was used by name', () => {
  const inbound = (id, hour = 0) => [pack(hour, id, kg(RAW, 500)), scan(hour + 0.5, 'receiving', id)], use = (n = 500) => make(1, [kg(RAW, n)], [NEXT]), out = ship(9, NEXT);
  table([
    ['the empty crate goes back', [...inbound(C), use(), ship(3, C), out], ['GONE_BEFORE_SCAN']],
    ['a part of it was used', [...inbound(C), use(300), ship(3, C), out], ['GONE_BEFORE_SCAN']],
    ['both crates go back', [...inbound(C), ...inbound(C2, 0.1), use(), ship(3, C2), ship(4, C), out], ['GONE_BEFORE_SCAN']],
    ['one of two crates goes back full', [...inbound(C), ...inbound(C2, 0.1), use(), ship(3, C2), out], []],
    ['the crate was emptied on record', [...inbound(C), unpack(0.8, C), use(), ship(3, C), out], []],
    ['used before it was packed', [scan(0, 'receiving', kg(RAW, 1000)), use(), pack(2, C, kg(RAW, 500)), ship(3, C), out], []],
    ['nobody recorded how much there was', [pack(0, C, kg(RAW, 500)), use(), ship(3, C), out], ['USED_LOT_MAY_REMAIN']],
    ['all parts were in the crate', [hundred, pack(2, C, q(PART, 100)), make(3, [q(PART, 100)], [NEXT]), ship(4, C), out], ['GONE_BEFORE_SCAN']],
    ['the crate left before its lot was used elsewhere', [hundred, pack(2, C, q(PART, 100)), ship(3, C), make(4, [q(PART, 100)], [NEXT]), out], []],
  ]);
  const [found] = run([...inbound(C), use(), ship(3, C), out]).alerts;
  assert.deepEqual([found.id, found.container], [RAW, C]);
});

test('one balance per lot in time order: what came back or was used elsewhere does not count twice', () => {
  const go = (hour, n, step = 'shipping') => scan(hour, step, q(PART, n)), use = (hour, n) => make(hour, [q(PART, n)], [NEXT]), more = ['LOT_LEFT_MORE_THAN_MADE'];
  table([
    ['a second plant receives and uses it', [hundred, go(2, 100), go(5, 100, 'receiving'), use(6, 100), ship(8, NEXT)], []],
    ['a second plant uses it without a receipt', [hundred, go(2, 100), use(6, 100), ship(8, NEXT)], []],
    ['a pallet goes to the second plant', [hundred, pack(1.5, P, q(PART, 100)), ship(2, P), scan(5, 'receiving', P), unpack(5.5, P), use(6, 100), ship(8, NEXT)], []],
    ['30 come back and are reworked', [hundred, go(2, 100), go(3, 30, 'receiving'), make(4, [q(PART, 30)], [q(lot(20002, 'L2'), 30)]), ship(5, q(lot(20002, 'L2'), 30))], []],
    ['60 leave and are used, 40 leave', [hundred, go(2, 60), use(3, 60), go(4, 40)], []],
    ['output booked in the evening', [hundred, go(3, 150), make(5, [kg(RAW)], [q(PART, 100)])], []],
    ['a drum feeds two batches, the rest leaves', [hundred, pack(2, C, q(PART, 40)), make(3, [C], [NEXT]), make(4, [C], [serial(10003, 'Y')]), go(5, 60), ship(6, NEXT, serial(10003, 'Y'))], []],
    ['made in kilograms, shipped in grams', [make(1, [kg(RAW)], [kg(PART, 100)]), ship(3, q(PART, 90000, 'GRM'))], []],
    ['one time for the whole day', [hundred, go(2, 100), go(2, 100, 'receiving'), go(2, 80)], []],
    ['60 and 60 of 100', [hundred, go(2, 60), go(3, 60)], more],
    ['60 used and 60 shipped of 100', [hundred, use(2, 60), go(3, 60)], more],
    ['30 come back and 40 leave', [hundred, go(2, 100), go(3, 30, 'receiving'), go(4, 40)], more],
    ['60 leave and are used, 50 leave', [hundred, go(2, 60), use(3, 60), go(4, 50)], more],
    ['two pallets of 60', [hundred, pack(2, P, q(PART, 60)), pack(2, P2, q(PART, 60)), ship(3, P, P2)], more],
  ]);
  const events = [hundred, go(2, 100), go(3, 30, 'receiving'), go(4, 40)], [found] = run(events).alerts;
  assert.deepEqual(found, { id: PART, reason: 'LOT_LEFT_MORE_THAN_MADE', eventID: events[3].eventID, made: 100, used: 0, shipped: 140, returned: 30 });
});

test('a load that was repacked on its way is counted at each scan, and that is said', () => {
  const way = made => [made, pack(2, P, q(PART, 100)), ship(3, P), scan(5, 'receiving', P), unpack(6, P), pack(7, P2, q(PART, 100)), ship(8, P2), scan(9, 'receiving', P2)];
  for (const made of [parts, hundred]) {
    const out = run(way(made));
    assert.deepEqual([left(out), out.alerts, out.notices.some(n => n.reason === 'LOT_COUNTED_AT_EACH_SCAN' && n.scans === 2)], [[200], [], true]);
  }
  // The same pallet, forwarded unopened, stays one load.
  const same = run([parts, pack(2, P, q(PART, 100)), ship(3, P), scan(5, 'receiving', P), ship(8, P), scan(9, 'receiving', P)]);
  assert.deepEqual([left(same), same.alerts, same.notices.map(n => n.reason), same.lots.find(l => l.id === PART).notLeft], [[100], [], ['NOT_SEEN_LEAVING'], [{ quantity: 400, uom: null }]]);
});
