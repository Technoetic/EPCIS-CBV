'use strict';

// Questions of time: what happens at one and the same instant, what was already
// gone, what came back, and from when on a container can hide affected goods.
// Every history is small enough to work the answer out by hand, and each rule
// is tested on both sides: the history that needs a question and the normal one
// beside it that must stay quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace, lineageLeadTime } = require('../kits/full/epcis/trace.cjs');
const { blastRadius } = require('../kits/full/epcis/blast.cjs');
const { weightedBlastRadius } = require('../kits/full/epcis/lineage.cjs');
const { statusBasis } = require('../kits/full/epcis/basis.cjs');
const { capture } = require('../kits/full/epcis/input.cjs');

const item = n => 'https://id.gs1.org/01/' + ['09521234543213', '09521000000001', '09521000000018', '09521000000025'][n];
const unit = n => item(0) + '/21/' + n;
const RAW = item(1) + '/10/RAW1', PART = item(1) + '/10/PART2', BOUGHT = item(2) + '/10/SCREW', LOT = item(3) + '/10/L1';
const BOX = 'https://id.gs1.org/00/095212345678901235', PALLET = 'https://id.gs1.org/00/095201234567891235';
const CRATE = 'https://id.gs1.org/8003/09521234000037X9';
const OWN = 'https://example.com/steps/moulding';

let count = 0;
// 'H:MM' on the first day, or 'D H:MM'.
const clock = at => {
  const [, day = '1', hour, minute = '00'] = /^(?:(\d+) )?(\d+)(?::(\d\d))?$/.exec(String(at));
  return '2026-12-' + day.padStart(2, '0') + 'T' + hour.padStart(2, '0') + ':' + minute + ':00Z';
};
const event = (type, at, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: clock(at), eventTimeZoneOffset: '+00:00', ...more });
const amount = (epcClass, quantity, uom) => ({ epcClass, quantity, ...(uom ? { uom } : {}) });
const some = epcClass => amount(epcClass, 5, 'KGM');
const split = (list, serials, amounts) => {
  const a = list.filter(x => typeof x === 'string'), b = list.filter(x => typeof x !== 'string');
  return { ...(a.length ? { [serials]: a } : {}), ...(b.length ? { [amounts]: b } : {}) };
};
const make = (at, inputs, outputs, more = {}) => event('TransformationEvent', at,
  { ...split(inputs, 'inputEPCList', 'inputQuantityList'), ...split(outputs, 'outputEPCList', 'outputQuantityList'), bizStep: 'commissioning', ...more });
const pack = (at, parentID, children, more = {}) => event('AggregationEvent', at,
  { action: 'ADD', parentID, ...split(children, 'childEPCs', 'childQuantityList'), bizStep: 'packing', ...more });
const unpack = (at, parentID, children = []) => event('AggregationEvent', at,
  { action: 'DELETE', parentID, ...split(children, 'childEPCs', 'childQuantityList'), bizStep: 'unpacking' });
const scan = (at, bizStep, things, more = {}) => event('ObjectEvent', at,
  { action: 'OBSERVE', bizStep, ...split(things, 'epcList', 'quantityList'), ...more });

const doc = events => ({ '@context': ['https://ref.gs1.org/standards/epcis/epcis-context.jsonld', { ext: 'https://example.com/epcis#' }], type: 'EPCISDocument',
  schemaVersion: '2.0', creationDate: '2026-12-20T00:00:00Z', epcisBody: { eventList: events } });
const run = (events, root = RAW) => trace(history([doc(events)]), root);
const blast = (events, root = RAW) => blastRadius([doc(events)], { root });
const reasons = list => list.map(a => a.reason);
const alerts = out => reasons(out.alerts), notices = out => reasons(out.notices);
const reached = (out, relation) => out.affected.filter(x => x.relation === relation).map(x => x.id).sort();
const shipped = (out, id) => out.lots.find(l => l.id === id)?.shipped.map(x => x.quantity) ?? [];
// Two events at one instant must not depend on which ID is smaller.
const swapped = (events, a, b) => events.map((ev, i) => (i === a || i === b ? { ...ev, eventID: events[i === a ? b : a].eventID } : ev));

test('a crate that is emptied and refilled within one minute holds the new load', () => {
  const events = [make('1', [some(PART)], [unit(1)]), make('1', [some(RAW)], [unit(2)]), pack('2', CRATE, [unit(1)]), scan('3', 'shipping', [CRATE]),
    scan('9', 'receiving', [CRATE]), unpack('10', CRATE), pack('10', CRATE, [unit(2)]), scan('11', 'shipping', [CRATE])];
  for (const list of [events, swapped(events, 5, 6)]) {
    const out = run(list);
    assert.deepEqual([out.shipped, alerts(out)], [[unit(2)], []]);
    const wide = blast(list);
    assert.deepEqual([reached(wide, 'material'), reached(wide, 'co-packed'), wide.reviewRequired], [[unit(2)], [], false]);
    // The other raw lot went into the first load only.
    assert.deepEqual(run(list, PART).shipments.map(s => s.eventTime.slice(11, 13)), ['03']);
    const basis = statusBasis([doc(list)], { root: RAW });
    assert.equal(JSON.stringify(basis).includes(unit(1)), false);
  }

  // Poured instead: the product was made from the new load only.
  const poured = [...events.slice(0, 7), make('12', [CRATE], [unit(9)]), scan('13', 'shipping', [unit(9)])];
  for (const list of [poured, swapped(poured, 5, 6)]) {
    assert.deepEqual([run(list).shipped, alerts(run(list))], [[unit(9)], []]);
    assert.deepEqual(reached(blast(list), 'material'), [unit(2), unit(9)]);
    assert.equal(blast(list).reviewRequired, false);
    assert.equal(run(list, PART).shipped.includes(unit(9)), false);
    assert.deepEqual(lineageLeadTime([doc(list)], RAW).criticalPath.map(x => [x.from, x.to]), [[RAW, unit(2)], [unit(2), unit(9)]]);
  }

  // Amounts of one lot: 60 left, came back and were taken out, 40 went in.
  const lots = [make('1', [some(RAW)], [amount(LOT, 100)]), pack('2', CRATE, [amount(LOT, 60)]), scan('3', 'shipping', [CRATE]),
    unpack('10', CRATE), pack('10', CRATE, [amount(LOT, 40)]), scan('11', 'shipping', [CRATE])];
  assert.deepEqual(shipped(run(lots), LOT), [100]);
  assert.deepEqual(shipped(run(swapped(lots, 3, 4)), LOT), [100]);

  // The same order holds for what belongs to a business transaction.
  const order = 'https://example.com/order/1', book = (at, action, epcList) => event('TransactionEvent', at,
    { action, bizTransactionList: [{ type: 'po', bizTransaction: order }], ...(epcList ? { epcList } : {}) });
  const booked = [make('1', [some(RAW)], [unit(1), unit(2)]), book('2', 'ADD', [unit(1)]), book('5', 'DELETE'), book('5', 'ADD', [unit(2)])];
  for (const list of [booked, swapped(booked, 2, 3)]) assert.deepEqual(run(list).transactions.map(x => x.members), [[unit(2)]]);
});

test('at one instant a removal that names its goods takes out what was put in with it', () => {
  const start = [make('1', [some(RAW)], [unit(1), unit(2)])];
  const both = [...start, pack('10', CRATE, [unit(1), unit(2)]), unpack('10', CRATE, [unit(1)]), scan('11', 'shipping', [CRATE])];
  assert.deepEqual([run(both).shipped, alerts(run(both))], [[unit(2)], []]);
  // It was inside before and is exchanged for another one.
  const change = [...start, pack('9', CRATE, [unit(1)]), unpack('10', CRATE, [unit(1)]), pack('10', CRATE, [unit(2)]), scan('11', 'shipping', [CRATE])];
  for (const list of [change, swapped(change, 2, 3)]) assert.deepEqual([run(list).shipped, alerts(run(list))], [[unit(2)], []]);
});

test('nothing was known inside and one instant fills and empties: the load stays and a person decides', () => {
  const events = [make('1', [some(RAW)], [unit(1)]), make('1', [some(PART)], [unit(2)]),
    pack('10', CRATE, [unit(1)]), unpack('10', CRATE), scan('11', 'shipping', [CRATE])];
  const out = run(events);
  assert.deepEqual([out.shipped, alerts(out)], [[unit(1)], ['ORDER_AT_SAME_TIME_UNKNOWN']]);
  assert.deepEqual([out.alerts[0].container, out.alerts[0].ids], [CRATE, [unit(1)]]);
  assert.deepEqual(alerts(blast(events)), ['ORDER_AT_SAME_TIME_UNKNOWN']);
  // It does not concern the root of the other product.
  assert.equal(run(events, PART).alerts.some(a => a.reason === 'ORDER_AT_SAME_TIME_UNKNOWN'), false);
  assert.equal(alerts(blast(events, PART)).includes('ORDER_AT_SAME_TIME_UNKNOWN'), false);
});

test('a container shows what was in it until it was unpacked at that moment, and leaving then is a question', () => {
  const start = [make('1', [some(RAW)], [unit(1)]), pack('2', CRATE, [unit(1)])];
  const arrive = [...start, scan('3', 'shipping', [CRATE]), scan('8', 'receiving', [CRATE]), unpack('8', CRATE)];
  assert.deepEqual([run(arrive).received, alerts(run(arrive))], [[unit(1)], []]);
  const nested = [...start, pack('2:30', PALLET, [CRATE]), scan('3', 'shipping', [PALLET]), scan('8', 'receiving', [PALLET]), unpack('8', PALLET), unpack('8', CRATE)];
  assert.deepEqual([run(nested).received, alerts(run(nested))], [[unit(1)], []]);
  const lots = [make('1', [some(RAW)], [amount(LOT, 60)]), pack('2', CRATE, [amount(LOT, 60)]), scan('3', 'shipping', [CRATE]),
    scan('8', 'receiving', [CRATE]), unpack('8', CRATE, [amount(LOT, 40)])];
  assert.deepEqual(run(lots).lots.find(l => l.id === LOT).received.map(x => x.quantity), [60]);

  // The crate comes back empty and is filled in the minute of its arrival.
  const back = [...arrive, make('9', [some(RAW)], [unit(2)]), scan('10', 'receiving', [CRATE]), pack('10', CRATE, [unit(2)])];
  assert.deepEqual([run(back).received, alerts(run(back))], [[unit(1)], []]);

  const leave = [...start, unpack('3', CRATE), scan('3', 'shipping', [CRATE])];
  const out = run(leave);
  assert.deepEqual([out.shipped, out.alerts], [[], [{ eventID: leave[3].eventID, reason: 'ORDER_AT_SAME_TIME_UNKNOWN', ids: [unit(1)] }]]);
  // Delivered within one minute, or by a system that keeps the day only. The crate was in use before.
  const used = [make('1', [some(PART)], [unit(8)]), pack('2', CRATE, [unit(8)]), unpack('3', CRATE)];
  const oneDay = [...used, make('4', [some(RAW)], [unit(1)]), pack('5', CRATE, [unit(1)]), scan('5', 'shipping', [CRATE]), scan('5', 'receiving', [CRATE])];
  assert.deepEqual(alerts(run([...oneDay, unpack('5', CRATE, [unit(1)])])), ['ORDER_AT_SAME_TIME_UNKNOWN']);
  const emptied = run([...oneDay, unpack('5', CRATE)]);
  assert.deepEqual([emptied.shipped, alerts(emptied).includes('ORDER_AT_SAME_TIME_UNKNOWN')], [[unit(1)], true]);
  assert.deepEqual([run([...oneDay, unpack('5:01', CRATE)]).shipped, alerts(run([...oneDay, unpack('5:01', CRATE)]))], [[unit(1)], []]);
  // Quiet: a minute later it is empty, and goods that are seen leaving answer the question.
  assert.deepEqual(alerts(run([...start, unpack('3', CRATE), scan('3:01', 'shipping', [CRATE])])), []);
  assert.deepEqual(alerts(run([...leave, scan('5', 'shipping', [unit(1)])])), []);
  assert.deepEqual(alerts(run([make('1', [some(RAW)], [unit(5)]), make('1', [some(PART)], [unit(1)]), ...leave.slice(1), scan('6', 'shipping', [unit(5)])])), []);
});

test('a step outside the standard asks only about goods of which nobody knows where they are', () => {
  const unknown = out => out.alerts.filter(a => a.reason === 'UNKNOWN_BUSINESS_STEP');
  const made = make('1', [some(RAW)], [unit(1), unit(2)]);
  const open = run([made, scan('2', OWN, [unit(1), unit(2)]), scan('3', 'shipping', [unit(1)])]);
  assert.deepEqual(unknown(open).map(a => [a.bizStep, a.count, a.ids]), [[OWN, 1, [unit(2)]]]);
  assert.equal(notices(open).includes('UNKNOWN_BUSINESS_STEP'), false);

  // Everything left, was used, or ended: the step cannot change the answer.
  const step = scan('2', OWN, [unit(1), unit(2)]);
  for (const rest of [[scan('3', 'shipping', [unit(1), unit(2)])], [make('3', [unit(1), unit(2)], [unit(9)]), scan('4', 'shipping', [unit(9)])],
    [scan('3', 'shipping', [unit(1)]), scan('3', 'destroying', [unit(2)], { action: 'DELETE' })],
    [pack('3', BOX, [unit(1), unit(2)]), scan('4', 'departing', [BOX])]]) {
    const out = run([made, step, ...rest]);
    assert.deepEqual([alerts(out), out.notices.find(n => n.reason === 'UNKNOWN_BUSINESS_STEP')?.count], [[], 2]);
  }
  // Neither a process nor packing moves anything, also when the goods are still there.
  for (const events of [[make('1', [some(RAW)], [unit(1)], { bizStep: OWN })], [make('1', [some(RAW)], [unit(1)]), pack('2', CRATE, [unit(1)], { bizStep: OWN })],
    [scan('1', OWN, [some(RAW)], { action: 'ADD' }), make('2', [some(RAW)], [unit(1)])]]) {
    assert.deepEqual([unknown(run(events)), notices(run(events)).includes('UNKNOWN_BUSINESS_STEP')], [[], true]);
  }
  // A sign of transport on it makes packing a question again.
  const moving = pack('2', CRATE, [unit(1), unit(2)], { bizStep: OWN, disposition: 'in_transit' });
  assert.equal(unknown(run([made, moving])).length, 1);
  // Lots are compared by amount: 60 of 100 have left, then all of them.
  const lot = [make('1', [some(RAW)], [amount(LOT, 100)]), scan('2', OWN, [amount(LOT, 100)]), scan('3', 'shipping', [amount(LOT, 60)])];
  assert.deepEqual(unknown(run(lot)).map(a => a.ids), [[LOT]]);
  assert.deepEqual(unknown(run([...lot, scan('4', 'shipping', [amount(LOT, 40)])])), []);
});

test('goods that left by another route do not go into a process with their old crate without a question', () => {
  const start = [make('1', [some(RAW)], [unit(1)]), make('1', [some(PART)], [unit(9)]), pack('2', CRATE, [unit(1)])];
  const pour = [pack('5', CRATE, [unit(9)]), make('6', [CRATE], [unit(20)]), scan('7', 'shipping', [unit(20)])];
  const out = run([...start, pack('3', BOX, [unit(1)]), scan('4', 'shipping', [BOX]), ...pour]);
  assert.deepEqual(out.alerts.map(a => [a.reason, a.id, a.container]), [['LEFT_BEFORE_USE', unit(1), CRATE]]);
  // Quiet: taken out on record, or came back and was put in again.
  assert.deepEqual(alerts(run([...start, unpack('3', CRATE, [unit(1)]), pack('3', BOX, [unit(1)]), scan('4', 'shipping', [BOX]), ...pour])), []);
  const again = run([...start, unpack('3', CRATE), pack('3', BOX, [unit(1)]), scan('4', 'shipping', [BOX]), scan('4:30', 'receiving', [BOX]), unpack('4:40', BOX), pack('4:50', CRATE, [unit(1)]), ...pour]);
  assert.deepEqual([again.shipped, alerts(again)], [[unit(1), unit(20)], []]);
});

test('a container that left and is filled again without being emptied on record asks once', () => {
  const start = [make('1', [some(RAW)], [unit(1)]), make('1', [some(PART)], [unit(2), unit(3)]), pack('2', CRATE, [unit(1)]), scan('3', 'shipping', [CRATE])];
  const next = [scan('5', 'receiving', [CRATE]), pack('6', CRATE, [unit(2)]), scan('7', 'shipping', [CRATE])];
  const out = run([...start, ...next, pack('8', CRATE, [unit(3)]), scan('9', 'shipping', [CRATE])]);
  assert.deepEqual(out.alerts.map(a => [a.reason, a.id, a.left, a.ids]), [['OLD_LOAD_MAY_REMAIN', CRATE, start[3].eventID, [unit(1)]]]);
  assert.equal(out.shipments.length, 3); // the old load is listed as before
  assert.deepEqual(alerts(run([...start, pack('6', CRATE, [unit(2)]), make('7', [CRATE], [unit(20)])])), ['OLD_LOAD_MAY_REMAIN']);

  // Quiet: emptied on record, by the whole or by name.
  for (const empty of [unpack('4', CRATE), unpack('4', CRATE, [unit(1)]), unpack('6', CRATE)]) assert.deepEqual(alerts(run([...start, empty, ...next])), []);
  // Quiet: shipping and then departing, and a pallet that a DC sends on unopened.
  assert.deepEqual(alerts(run([...start, scan('3:10', 'departing', [CRATE])])), []);
  assert.deepEqual(alerts(run([...start, scan('5', 'receiving', [CRATE]), scan('6', 'shipping', [CRATE])])), []);
  // Quiet: the receiver uses the load, with and without a record that it arrived.
  assert.deepEqual(alerts(run([...start, scan('5', 'receiving', [CRATE]), make('7', [CRATE], [unit(20)])])), []);
  assert.deepEqual(alerts(run([...start, make('7', [CRATE], [unit(20)])])), []);
  // Quiet: the old load had nothing to do with the root.
  assert.equal(run([make('1', [some(RAW)], [unit(1)]), make('1', [some(PART)], [unit(2)]), pack('2', CRATE, [unit(2)]), scan('3', 'shipping', [CRATE]),
    pack('6', CRATE, [unit(1)]), scan('7', 'shipping', [CRATE])]).reviewRequired, false);
});

test('a product that came back is affected from the repair on, not before', () => {
  const events = [make('1', [some(RAW)], [unit(1)]), scan('3', 'shipping', [unit(1)]), scan('2 3', 'receiving', [unit(1)]),
    make('2 5', [unit(1), some(PART)], [unit(1)], { bizStep: 'repairing' }), scan('2 9', 'shipping', [unit(1)]), scan('2 20', 'receiving', [unit(1)])];
  const out = run(events, PART);
  assert.deepEqual(out.shipments.map(s => s.eventID), [events[4].eventID]);
  assert.deepEqual(out.receipts.map(s => s.eventID), [events[5].eventID]);
  assert.deepEqual([out.produced, out.shipped, alerts(out)], [[unit(1)], [unit(1)], []]);
  // The first raw lot is in both shipments.
  assert.equal(run(events).shipments.length, 2);
  assert.equal(run(events).reviewRequired, false);

  // Used as a tool before the repair: what was made then is not affected.
  const tool = [make('1', [some(RAW)], [unit(1)]), make('2', [unit(1), some(BOUGHT)], [unit(1), unit(5)]), make('4', [unit(1), some(PART)], [unit(1)]),
    make('6', [unit(1), some(BOUGHT)], [unit(1), unit(6)]), scan('8', 'shipping', [unit(5), unit(6)])];
  assert.deepEqual([run(tool, PART).shipped, alerts(run(tool, PART))], [[unit(6)], []]);
  assert.deepEqual(reached(blast(tool, PART), 'material'), [unit(1), unit(6)]);
  assert.deepEqual(reached(blastRadius([doc(tool)], { root: PART, level: 'strict' }), 'material').includes(unit(5)), false);
  assert.deepEqual(weightedBlastRadius([doc(tool)], { root: PART }).affected.filter(x => x.relation === 'material').map(x => x.id).sort(), [unit(1), unit(6)]);

  // The input of the first process was written down after its product had left: a question, as before.
  const id = 'https://example.com/batch/7';
  const late = [make('1', [some(RAW)], [unit(1)], { transformationID: id }), scan('3', 'shipping', [unit(1)]),
    event('TransformationEvent', '5', { inputQuantityList: [some(PART)], transformationID: id, bizStep: 'commissioning' })];
  assert.deepEqual([run(late, PART).shipped, alerts(run(late, PART))], [[unit(1)], ['LATE_TRANSFORMATION_INPUT']]);
});

test('a lot that a process made first is affected from then on, also when some of it goes back in', () => {
  const run1 = { transformationID: 'https://example.com/process/8' }, use = make('3', [amount(LOT, 5)], [unit(1)]);
  // One process in two events: the lot comes out at 1, and two pieces of it go in again at 5.
  const made = [make('1', [some(RAW)], [amount(LOT, 30)], run1), use, make('5', [amount(LOT, 2)], [unit(2)], run1)];
  assert.deepEqual(reached(blast(made), 'material'), [LOT, unit(1), unit(2)].sort());
  assert.deepEqual(run(made).produced, [unit(1), unit(2)]);
  // The lot was there before, and two pieces of it are repaired with the root at 5.
  const repaired = [make('1', [some(PART)], [amount(LOT, 30)]), use, make('5', [some(RAW), amount(LOT, 2)], [amount(LOT, 2)], run1)];
  assert.deepEqual(reached(blast(repaired), 'material'), [LOT]);
  assert.deepEqual(run(repaired).produced, []);
});

test('a part that was taken off before the product went into the batch is not affected', () => {
  const more = { transformationID: 'https://example.com/process/9' };
  const events = off => [make('1', [some(PART)], [unit(5), unit(6)]), pack('2', unit(5), [unit(6)]), make('3', [some(RAW)], [], more), unpack(off, unit(5), [unit(6)]), make('5', [unit(5)], [unit(5)], more)];
  assert.deepEqual(blast(events('4')).affected.map(x => [x.id, x.relation]), [[unit(5), 'material']]);
  assert.deepEqual(blast(events('6')).affected.map(x => [x.id, x.relation]), [[unit(5), 'material'], [unit(6), 'contents']]);
});

test('a drum that was used up can be emptied on paper and filled again at one instant', () => {
  const start = [make('1', [some(RAW)], [unit(1)]), make('1', [some(PART)], [unit(3)]), pack('2', CRATE, [unit(1)]), make('3', [CRATE], [unit(2)])];
  for (const [name, events, found] of [
    ['emptied by name and filled', [unpack('4', CRATE, [unit(1)]), pack('4', CRATE, [unit(3)])], []],
    ['filled before it was emptied', [pack('3:30', CRATE, [unit(3)]), unpack('4', CRATE, [unit(1)])], ['PACKING_NOT_RECORDED']],
  ]) {
    for (const list of [[...start, ...events], swapped([...start, ...events], 4, 5)]) assert.deepEqual([alerts(blast(list)), reached(blast(list), 'co-packed')], [found, []], name);
  }
});

test('the critical path runs through the root, with one more bought-in part at every step', () => {
  // Finished on day 1, 5, 6 and 11 at 08:00. Between them: 4, 1 and 5 days.
  const days = [1, 5, 6, 11], minutes = [0, 5760, 1440, 7200];
  const stage = n => item(3) + '/10/STAGE' + n, part = n => item(2) + '/10/PART' + n;
  for (const steps of [2, 3, 4]) {
    const events = Array.from({ length: steps }, (_, i) => make(days[i] + ' 8',
      [amount(i ? stage(i) : RAW, 10), amount(part(i + 1), 400)], [amount(stage(i + 1), 10)]));
    const out = lineageLeadTime([doc(events)], RAW);
    assert.equal(out.complete, true);
    assert.equal(out.leadTimeMinutes, minutes.slice(0, steps).reduce((a, b) => a + b, 0));
    assert.deepEqual(out.criticalPath.map(x => [x.from, x.to, x.minutes]),
      Array.from({ length: steps }, (_, i) => [i ? stage(i) : RAW, stage(i + 1), minutes[i]]));
  }
});

test('a container with unknown contents matters only while affected goods can be in it', () => {
  const made = make('5', [some(RAW)], [unit(1)]), gone = scan('9', 'shipping', [unit(1)]);
  const unknown = (events, list = alerts) => list(run(events)).filter(x => x === 'NO_KNOWN_CONTENTS').length;
  // The pallet of a supplier and an old departure, both before anything of the root existed.
  for (const early of [scan('1', 'receiving', [PALLET]), scan('1', 'shipping', [PALLET])]) {
    assert.deepEqual([unknown([early, scan('2', 'receiving', [some(RAW)]), made, gone]), unknown([early, made, gone], notices)], [0, 1]);
  }
  // It left while the product was somewhere in the plant, and the product was never seen again.
  const all = scan('2', 'receiving', [some(RAW)]), pallet = scan('7', 'shipping', [PALLET]);
  assert.equal(unknown([all, made, pallet]), 1);
  // Everything that was made has left, been used or ended.
  assert.equal(unknown([all, made, pallet, gone]), 0);
  assert.equal(unknown([all, made, pallet, make('8', [unit(1)], [unit(2)]), scan('9', 'shipping', [unit(2)])]), 0);
  assert.equal(unknown([all, made, pallet, scan('8', 'destroying', [unit(1)], { action: 'DELETE' })]), 0);
  // The root itself was received, 500, and only 5 of it were used: the rest may be in it.
  const root = scan('2', 'receiving', [amount(RAW, 500, 'KGM')]);
  assert.equal(unknown([root, made, pallet, gone]), 1);
  assert.equal(unknown([root, make('5', [amount(RAW, 500, 'KGM')], [unit(1)]), pallet, gone]), 0);
  // A drum of unknown contents went into a process. Affected goods could be in it, or not.
  const drum = [scan('3', 'receiving', [PALLET]), make('4', [PALLET], [unit(30)])];
  assert.equal(alerts(run([...drum, made, gone])).includes('UNKNOWN_INPUT_CONTENTS'), false);
  assert.equal(alerts(run([made, make('7', [PALLET], [unit(30)])])).includes('UNKNOWN_INPUT_CONTENTS'), true);
});

test('goods that arrived can go on from that place, unless a later scan shows where they went', () => {
  const at = (n, door = '') => ({ readPoint: { id: 'https://id.gs1.org/414/' + ['', '9521234000013', '9521234000020', '9521234000037'][n] + door } });
  const hall = n => ({ bizLocation: at(n).readPoint });
  // The raw lot came in full and was used in full, so only its products can be anywhere.
  const all = [scan('1', 'receiving', [amount(RAW, 5, 'KGM')], at(1)), make('2', [some(RAW)], [unit(1)], at(1)),
    scan('3', 'shipping', [unit(1)], at(1)), scan('4', 'receiving', [unit(1)], at(2, '/254/A'))];
  const asks = (...rest) => alerts(run([...all, ...rest]));
  const pallet = (where, step = 'shipping') => scan('6', step, [PALLET], where);
  // A pallet of unknown contents leaves the warehouse where the product arrived, by any of its doors.
  assert.deepEqual(asks(pallet(at(2, '/254/B'))), ['NO_KNOWN_CONTENTS']);
  assert.deepEqual(asks(pallet(at(2), OWN)), ['NO_KNOWN_CONTENTS']);
  assert.deepEqual(asks(pallet({})), ['NO_KNOWN_CONTENTS']); // nobody says from where
  // Another door with a number of its own, which some event names together with the hall.
  const linked = [scan('4', 'receiving', [unit(8)], { ...at(2), ...hall(2) }), scan('5', 'storing', [unit(8)], { ...at(3), ...hall(2) })];
  assert.deepEqual(asks(...linked, pallet(at(3))), ['NO_KNOWN_CONTENTS']);
  // Quiet: it leaves another site, it arrives, or the product is seen going on, used or ended.
  for (const quiet of [[pallet(at(1))], [pallet(at(3))], [pallet(at(2), 'receiving')], [pallet(at(2)), scan('7', 'shipping', [unit(1)], at(2))],
    [pallet(at(2)), scan('7', 'receiving', [unit(1)], at(3))], [pallet(at(2)), make('7', [unit(1)], [unit(2)], at(2)), scan('8', 'shipping', [unit(2)], at(2))],
    [pallet(at(2)), scan('7', 'destroying', [unit(1)], { action: 'DELETE' })]]) {
    const out = run([...all, ...quiet]);
    assert.deepEqual([alerts(out), notices(out).includes('NO_KNOWN_CONTENTS')], [[], true]);
  }

  // It is loaded there or on its way again, and no scan says that it left or arrived.
  assert.deepEqual(asks(scan('6', 'loading', [unit(1)], at(2))), ['PREPARED_NOT_SHIPPED']);
  assert.deepEqual(asks(scan('6', 'transporting', [unit(1)], at(2))), ['POSSIBLE_SHIPMENT']);
  for (const next of ['departing', 'receiving']) assert.deepEqual(asks(scan('6', 'loading', [unit(1)], at(2)), scan('7', next, [unit(1)], at(3))), []);
  // A private step after the arrival is a notice: the list of arrivals says where the product is.
  const own = run([...all, scan('6', OWN, [unit(1)], at(2))]);
  assert.deepEqual([alerts(own), notices(own).includes('UNKNOWN_BUSINESS_STEP')], [[], true]);

  // The warehouse sends goods on by lot and amount. The serial can be one of them only if it is there.
  const lotOf1 = item(0) + '/10/B7', packed = scan('2:30', 'commissioning', [unit(1)], { action: 'ADD', ilmd: { 'ext:lotNumber': 'B7' } });
  const some2 = where => run([...all.slice(0, 2), packed, ...all.slice(2), scan('6', 'shipping', [amount(lotOf1, 2)], where)]);
  assert.deepEqual(alerts(some2(at(2))), ['LOT_SHIPMENT_MAY_INCLUDE_SERIAL']);
  // Without a place on record it may be the same warehouse.
  assert.deepEqual([alerts(some2(at(1))), alerts(some2({}))], [[], ['LOT_SHIPMENT_MAY_INCLUDE_SERIAL']]);

  // The same for amounts: 100 arrived and 60 of them went on, or all of them.
  const lots = [all[0], make('2', [some(RAW)], [amount(LOT, 100)], at(1)), scan('3', 'shipping', [amount(LOT, 100)], at(1)), scan('4', 'receiving', [amount(LOT, 100)], at(2))];
  const onward = (n, where) => alerts(run([...lots, scan('5', 'shipping', [amount(LOT, n)], at(2)), pallet(where)]));
  assert.deepEqual([onward(60, at(2)), onward(60, at(1)), onward(100, at(2))], [['NO_KNOWN_CONTENTS'], [], []]);
});

test('a lot on two lines of one list is one amount, and the database asks for one line', async () => {
  const bags = make('1', [amount(RAW, 25.1, 'KGM'), amount(RAW, 30.2, 'KGM')], [amount(LOT, 40), amount(LOT, 60)]);
  const events = [bags, pack('2', CRATE, [amount(LOT, 10), amount(LOT, 20)]), scan('3', 'shipping', [CRATE]), scan('4', 'shipping', [amount(LOT, 30), amount(LOT, 40)])];
  const out = run(events), row = out.lots.find(l => l.id === LOT);
  assert.deepEqual([row.produced, row.shipped].map(list => list.map(x => x.quantity)), [[100], [100]]);
  assert.equal(out.reviewRequired, false);
  assert.deepEqual(reached(blast(events), 'material'), [LOT]);
  const mixed = [scan('0', 'receiving', [amount(RAW, 500, 'KGM'), amount(PART, 500, 'KGM')]),
    make('1', [amount(RAW, 25.1, 'KGM'), amount(RAW, 30.2, 'KGM'), amount(PART, 55.3, 'KGM')], [amount(LOT, 110.6, 'KGM')])];
  assert.equal(weightedBlastRadius([doc(mixed)], { root: RAW }).affected.find(x => x.id === LOT).fraction, 0.5);
  // Two units cannot be added up, and stay two entries.
  const units = run([make('1', [some(RAW)], [amount(LOT, 40), amount(LOT, 60, 'KGM')])]);
  assert.deepEqual(units.lots.find(l => l.id === LOT).produced.map(x => [x.quantity, x.uom ?? null]), [[40, null], [60, 'KGM']]);
  // A serial is one thing and cannot be listed twice.
  assert.throws(() => run([make('1', [some(RAW)], [unit(1), unit(1)])]), /duplicate list member/);

  const sent = [], store = { async capture(d) { sent.push(...d.epcisBody.eventList); return { inserted: 1, replayed: 0, declared: 0, rejected: 0, errors: [] }; } };
  await assert.rejects(capture(store, doc([bags])), e => e.code === 'Unsupported' && e.path === 'eventList[0].inputQuantityList' && /Add the amounts up/.test(e.message));
  assert.deepEqual(sent, []);
  const plain = make('2', [some(RAW)], [unit(1)]), stats = await capture(store, doc([bags, plain]), 'proceed');
  assert.deepEqual([sent.map(e => e.eventID), stats.errors.map(e => [e.index, e.code])], [[plain.eventID], [[0, 'Unsupported']]]);
});
