'use strict';

// What counts as leaving and arriving, what is only said, and what has to be
// reviewed. The expected answers follow the definitions of the business steps
// in CBV 2.0 section 7.1 and are worked out by hand for each small history.
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');

const GTIN = '09521234543213', OTHER = '09521000000001';
const unit = n => 'https://id.gs1.org/01/' + GTIN + '/21/' + n;
const RAW = 'https://id.gs1.org/01/' + OTHER + '/10/RAW1';
const BOX = 'https://id.gs1.org/00/095212345678901235', PALLET = 'https://id.gs1.org/00/095201234567891235';
const CRATE = 'https://id.gs1.org/8003/09521234000037X9';

let count = 0;
const event = (type, hour, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: '2026-12-01T' + String(hour).padStart(2, '0') + ':00:00Z', eventTimeZoneOffset: '+00:00', ...more });
const make = (hour, output, input = { inputQuantityList: [{ epcClass: RAW, quantity: 5, uom: 'KGM' }] }, more = {}) =>
  event('TransformationEvent', hour, { ...input, ...(Array.isArray(output) ? { outputEPCList: output } : output), bizStep: 'commissioning', ...more });
const pack = (hour, action, parentID, childEPCs, more = {}) => event('AggregationEvent', hour,
  { action, parentID, ...(childEPCs ? { childEPCs } : {}), bizStep: action === 'DELETE' ? 'unpacking' : 'packing', ...more });
const scan = (hour, bizStep, epcList, more = {}) => event('ObjectEvent', hour,
  { action: 'OBSERVE', ...(bizStep ? { bizStep } : {}), ...(epcList ? { epcList } : {}), ...more });
const doc = events => ({ '@context': 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld', type: 'EPCISDocument',
  schemaVersion: '2.0', creationDate: '2026-12-10T00:00:00Z', epcisBody: { eventList: events } });
const run = (events, root = RAW, options) => trace(history([doc(events)]), root, undefined, options);
const alerts = out => out.alerts.map(a => a.reason);
const notices = out => out.notices.map(a => a.reason);
const spellings = s => [s, 'https://ref.gs1.org/cbv/BizStep-' + s, 'cbv:BizStep-' + s];

test('goods leave by shipping, departing or consigning, and arrive by receiving, arriving or accepting', () => {
  for (const step of ['shipping', 'departing', 'consigning'].flatMap(spellings)) {
    const out = run([make(1, [unit(1), unit(2)]), scan(3, step, [unit(1)])]);
    assert.deepEqual([out.shipped, out.received, alerts(out)], [[unit(1)], [], []], step);
    assert.equal(out.shipments[0].bizStep, step.replace(/^.*BizStep-/, ''));
  }
  for (const step of ['receiving', 'arriving', 'accepting'].flatMap(spellings)) {
    const out = run([make(1, [unit(1)]), scan(3, 'shipping', [unit(1)]), scan(4, step, [unit(1)])]);
    assert.deepEqual([out.shipped, out.received, alerts(out)], [[unit(1)], [unit(1)], []], step);
  }
});

test('two leaving scans of one thing are one shipped thing, and both scans stay visible', () => {
  const out = run([make(1, [unit(1)]), pack(2, 'ADD', BOX, [unit(1)]), scan(3, 'departing', [BOX]), scan(4, 'shipping', [BOX])]);
  assert.equal(out.counts.shipped, 1);
  assert.deepEqual(out.shipments.map(s => s.bizStep), ['departing', 'shipping']);
  assert.equal(out.reviewRequired, false);
});

test('loading and staging come before leaving: they are not a shipment, and nothing after them is said', () => {
  for (const step of ['loading', 'staging_outbound']) {
    const out = run([make(1, [unit(1), unit(2)]), scan(3, step, [unit(1), unit(2)])]);
    assert.equal(out.counts.shipped, 0);
    assert.deepEqual(out.alerts, [{ reason: 'PREPARED_NOT_SHIPPED', count: 2, examples: out.alerts[0].examples }]);
    assert.deepEqual(out.alerts[0].examples.map(x => [x.id, x.bizStep]), [[unit(1), step], [unit(2), step]]);
    assert.deepEqual(alerts(run([make(1, [unit(1)]), scan(3, step, [unit(1)]), scan(4, 'departing', [unit(1)])])), []);
    // It went into a later process instead, which the trace follows.
    assert.deepEqual(alerts(run([make(1, [unit(1)]), scan(3, step, [unit(1)]), make(4, [unit(9)], { inputEPCList: [unit(1)] })])), []);
  }
  // The departure was declared not to have happened: that answers the loading.
  const left = scan(4, 'shipping', [unit(1)]);
  const declared = reason => ({ ...left, errorDeclaration: { declarationTime: '2026-12-01T05:00:00Z', reason } });
  const events = [make(1, [unit(1)]), scan(3, 'loading', [unit(1)]), left];
  assert.deepEqual(alerts(run([...events, declared('did_not_occur')])), []);
  assert.deepEqual(alerts(run([...events, declared('incorrect_data')])), ['PREPARED_NOT_SHIPPED']);
});

test('a step nobody can read, a scan without a step and other signs of transport are said', () => {
  const made = make(1, [unit(1), unit(2)]);
  const own = run([made, scan(3, 'https://example.com/steps/gate-out', [unit(1), unit(2)])]);
  assert.deepEqual([own.counts.shipped, alerts(own)], [0, ['UNKNOWN_BUSINESS_STEP']]);
  assert.equal(own.alerts[0].count, 2);
  assert.equal(own.alerts[0].bizStep, 'https://example.com/steps/gate-out');
  assert.deepEqual(alerts(run([made, scan(3, null, [unit(1)])])), ['OBSERVED_WITHOUT_STEP']);
  assert.deepEqual(alerts(run([made, scan(3, null, [unit(1)]), scan(4, 'shipping', [unit(1)])])), []);
  for (const more of [{ disposition: 'in_transit' }, { bizTransactionList: [{ type: 'desadv', bizTransaction: 'https://example.com/da/1' }] }]) {
    const out = run([made, scan(3, null, [unit(1)], more)]);
    assert.deepEqual([out.counts.shipped, alerts(out)], [0, ['POSSIBLE_SHIPMENT']]);
  }
  assert.deepEqual(alerts(run([made, scan(3, 'transporting', [unit(1)])])), ['POSSIBLE_SHIPMENT']);
  const sold = run([made, scan(3, 'retail_selling', [unit(1)])]);
  assert.deepEqual([alerts(sold), notices(sold)], [[], ['LEFT_BY_OTHER_STEP', 'NOT_SEEN_LEAVING']]);
  // Every product is in one place only: the sold one is not looked for in the stock.
  assert.deepEqual([sold.notLeft, sold.notices[0].examples.map(x => x.id)], [{ things: 1, lots: 0, used: 0, ended: 0, examples: [unit(2)] }, [unit(1)]]);
  const all = run([made, scan(2, null, [unit(1)]), scan(3, 'inspecting', [unit(1), unit(2)]), scan(4, 'shipping', [unit(1)])]);
  assert.deepEqual(all.steps, [{ bizStep: null, things: 1, lots: 0 }, { bizStep: 'commissioning', things: 2, lots: 1 },
    { bizStep: 'inspecting', things: 2, lots: 0 }, { bizStep: 'shipping', things: 1, lots: 0 }]);
});

test('a lot that a shop sold in part still has a rest, and the till and the door are not added up', () => {
  const LOT = 'https://id.gs1.org/01/' + GTIN + '/10/L1', amount = quantity => ({ quantityList: [{ epcClass: LOT, quantity, uom: 'C62' }] });
  const made = make(1, { outputQuantityList: [{ epcClass: LOT, quantity: 20, uom: 'C62' }] });
  const at = (...scans) => {
    const out = run([made, ...scans]), sale = out.notices.find(x => x.reason === 'LEFT_BY_OTHER_STEP').examples[0];
    return [sale.quantity, sale.bizStep, out.notLeft.lots, alerts(out)];
  };
  assert.deepEqual(at(scan(2, 'retail_selling', null, amount(6)), scan(3, 'retail_selling', null, amount(4))), [10, 'retail_selling', 1, []]);
  assert.deepEqual(at(scan(2, 'retail_selling', null, amount(10)), scan(3, 'entering_exiting', null, amount(10))), [10, 'retail_selling', 1, []]);
  assert.deepEqual(at(scan(2, 'retail_selling', null, amount(12)), scan(3, 'retail_selling', null, amount(8))), [20, 'retail_selling', 0, []]);
});

test('what was asked about is marked when it moved itself, and stays counted', () => {
  const LOT = 'https://id.gs1.org/01/' + GTIN + '/10/L1', raw = { quantityList: [{ epcClass: RAW, quantity: 10, uom: 'KGM' }] };
  const root = out => out.notices.filter(x => x.reason === 'ROOT_ITSELF_MOVED');
  // The supplier ships the material, we receive it and make two products. Neither leaves.
  const bought = run([scan(1, 'shipping', null, raw), scan(2, 'receiving', null, raw), make(3, [unit(1), unit(2)])]);
  assert.deepEqual([bought.counts.shipped, bought.counts.shippedLots, bought.counts.receivedLots, bought.notLeft.things], [0, 1, 1, 2]);
  assert.deepEqual([root(bought), alerts(bought)], [[{ reason: 'ROOT_ITSELF_MOVED', id: RAW, countedIn: ['shippedLots', 'receivedLots'] }], []]);
  assert.deepEqual(bought.lots.map(x => [x.id, x.isRoot]), [[RAW, true]]);
  // A part of the material was sold on. That has to stay visible.
  const resold = run([make(1, { outputQuantityList: [{ epcClass: LOT, quantity: 3, uom: 'C62' }] }), scan(2, 'shipping', null, raw)]);
  assert.deepEqual([resold.lots.map(x => [x.id, x.isRoot, x.shipped.length]), root(resold)[0].countedIn], [[[RAW, true, 1], [LOT, undefined, 0]], ['shippedLots']]);
  // Asked about a finished lot there is nothing to mix it up with, and no zero.
  const finished = run([make(1, { outputQuantityList: [{ epcClass: LOT, quantity: 3, uom: 'C62' }] }),
    scan(2, 'shipping', null, { quantityList: [{ epcClass: LOT, quantity: 3, uom: 'C62' }] })], LOT);
  assert.deepEqual([finished.counts.shippedLots, root(finished)], [1, []]);
});

test('CBV 2.0 void_shipping cancels a scan or part of it, and only when one scan can be meant', () => {
  const ten = Array.from({ length: 10 }, (_, i) => unit(i)), three = ten.slice(0, 3);
  for (const step of ['shipping', 'departing', 'consigning']) {
    // The definition's own example: three out of ten were not shipped.
    const out = run([make(1, ten), scan(3, step, ten), scan(4, 'void_shipping', three)]);
    assert.deepEqual([out.shipped, alerts(out)], [ten.slice(3), []], step);
    assert.deepEqual([out.voided[0].cancelled, out.voided[0].partial], [three, true]);
    assert.deepEqual(out.shipments[0].voidedBy, [out.voided[0].eventID]);
    const whole = run([make(1, ten), scan(3, step, ten), scan(4, 'void_shipping', ten)]);
    assert.deepEqual([whole.shipped, whole.shipments, alerts(whole), whole.voided.length], [[], [], [], 1], step);
  }
  const two = run([make(1, ten), scan(3, 'departing', ten), scan(4, 'shipping', ten), scan(5, 'void_shipping', three)]);
  assert.deepEqual([two.counts.shipped, alerts(two)], [10, ['REVIEW_VOID_SHIPPING']]);
  // A thing named by its box, a box that changed since, and a scan that came too early.
  const boxed = [make(1, ten), pack(2, 'ADD', BOX, ten)];
  assert.deepEqual(alerts(run([...boxed, scan(3, 'shipping', [BOX]), scan(5, 'void_shipping', three)])), ['REVIEW_VOID_SHIPPING']);
  const changed = run([...boxed, scan(3, 'shipping', [BOX, PALLET]), pack(4, 'DELETE', BOX, three), scan(5, 'void_shipping', [BOX])]);
  assert.ok(alerts(changed).includes('REVIEW_VOID_SHIPPING'));
  assert.equal(changed.counts.shipped, 10);
  const early = run([make(1, ten), scan(3, 'void_shipping', three), scan(4, 'shipping', ten)]);
  assert.deepEqual([early.counts.shipped, alerts(early)], [10, ['REVIEW_VOID_SHIPPING']]);
  // Somebody else's void is not mentioned.
  assert.deepEqual(alerts(run([make(1, ten), scan(3, 'shipping', ten), scan(4, 'void_shipping', [unit('X')])])), []);
});

test('a shipment recorded on another type of event counts when it touches the goods', () => {
  const order = [{ type: 'po', bizTransaction: 'https://example.com/po/1' }];
  const cases = {
    'AggregationEvent ADD': () => pack(3, 'ADD', BOX, [unit(1)], { bizStep: 'shipping' }),
    'AggregationEvent OBSERVE': () => pack(3, 'OBSERVE', BOX, [unit(1)], { bizStep: 'departing' }),
    'TransactionEvent ADD': () => event('TransactionEvent', 3, { action: 'ADD', epcList: [unit(1)], bizTransactionList: order, bizStep: 'shipping' }),
    'ObjectEvent DELETE': () => scan(3, 'shipping', [unit(1)], { action: 'DELETE' }),
  };
  for (const [name, build] of Object.entries(cases)) {
    const out = run([make(1, [unit(1), unit(2)]), build()]);
    assert.deepEqual([out.shipped, alerts(out)], [[unit(1)], []], name);
    assert.equal(out.shipments[0].eventType + ' ' + out.shipments[0].action, name);
    assert.ok(notices(out).includes('MOVEMENT_ON_OTHER_EVENT'), name);
  }
  // Taking goods out of an order does not say that they left, and a process has
  // two sides. Both are said when they touch the goods, and only then.
  const undo = id => event('TransactionEvent', 3, { action: 'DELETE', epcList: [id], bizTransactionList: order, bizStep: 'shipping' });
  const added = event('TransactionEvent', 2, { action: 'ADD', epcList: [unit(1)], bizTransactionList: order });
  const odd = run([make(1, [unit(1)]), added, undo(unit(1))]);
  assert.deepEqual([odd.shipped, alerts(odd)], [[], ['UNSUPPORTED_SHIPMENT_OBSERVATION']]);
  assert.deepEqual(alerts(run([make(1, [unit(1)]), make(3, [unit(2)], { inputEPCList: [unit(1)] }, { bizStep: 'shipping' })])),
    ['UNSUPPORTED_SHIPMENT_OBSERVATION']);
  const strange = [undo(unit(70)), pack(3, 'ADD', CRATE, [unit(71)], { bizStep: 'shipping' }), pack(4, 'DELETE', CRATE, [unit(72)]),
    pack(5, 'DELETE', CRATE), scan(6, 'https://example.com/steps/x', [unit(73)]), scan(6, null, [unit(74)]), scan(7, 'loading', [unit(75)])];
  const clean = run([make(1, [unit(1)]), scan(2, 'shipping', [unit(1)]), ...strange]);
  assert.deepEqual([clean.shipped, clean.alerts], [[unit(1)], []]);
});

test('a box used as an input brings what is in it, once per filling', () => {
  const first = make(1, [unit(1)]);
  const nested = run([first, pack(2, 'ADD', CRATE, [unit(1)]), pack(3, 'ADD', BOX, [CRATE]), make(4, [unit(9)], { inputEPCList: [BOX] }),
    scan(5, 'shipping', [unit(9)])]);
  assert.deepEqual([nested.produced, nested.shipped, alerts(nested)], [[unit(1), unit(9)], [unit(9)], []]);
  assert.deepEqual(nested.transformations[1].contents.map(x => [x.id, x.container]), [[unit(1), BOX]]);
  // The crate is filled again with goods that have nothing to do with the root.
  const again = [first, pack(2, 'ADD', CRATE, [unit(1)]), make(3, [unit(9)], { inputEPCList: [CRATE] }),
    pack(4, 'ADD', CRATE, [unit(50)]), make(5, [unit(60)], { inputEPCList: [CRATE] }), scan(6, 'shipping', [unit(9), unit(60)])];
  const refilled = run(again);
  assert.deepEqual([refilled.produced, refilled.shipped, alerts(refilled)], [[unit(1), unit(9)], [unit(9)], []]);
  // Without a filling in between the second process got something from the same goods.
  const twice = run(again.filter((_, i) => i !== 3));
  assert.deepEqual([twice.shipped, alerts(twice)], [[unit(60), unit(9)], ['CONTENTS_USED_TWICE']]);
  // Emptying the crate on paper afterwards is ordinary, and so is sending it back empty.
  assert.deepEqual(alerts(run([...again.slice(0, 3), pack(4, 'DELETE', CRATE), scan(5, 'shipping', [CRATE, unit(9)])])), []);
  // Taken out before: it did not go in.
  assert.deepEqual(run([first, pack(2, 'ADD', CRATE, [unit(1)]), pack(3, 'DELETE', CRATE, [unit(1)]), make(4, [unit(9)], { inputEPCList: [CRATE] })]).produced, [unit(1)]);
  for (const id of [BOX, CRATE]) {
    const input = { inputEPCList: [id], inputQuantityList: [{ epcClass: RAW, quantity: 1, uom: 'KGM' }] };
    assert.deepEqual(alerts(run([make(1, [unit(9)], input)])), [], 'the product is reached anyway');
    assert.deepEqual(alerts(run([first, make(3, [unit(9)], { inputEPCList: [id] })])), ['UNKNOWN_INPUT_CONTENTS'], id);
  }
});

test('a part attached to an assembly leaves with it', () => {
  const attach = (hour, action) => event('AssociationEvent', hour, { action, parentID: unit(50), childEPCs: [unit(1)], bizStep: 'assembling' });
  const base = [make(1, [unit(1)]), attach(2, 'ADD')];
  const out = run([...base, pack(3, 'ADD', BOX, [unit(50)]), scan(4, 'shipping', [BOX]), scan(5, 'receiving', [BOX])]);
  assert.deepEqual([out.shipped, out.received, alerts(out)], [[unit(1)], [unit(1)], []]);
  assert.deepEqual(out.shipments[0].inferred, [{ id: unit(1), container: BOX, packingEvents: [out.shipments[0].inferred[0].packingEvents[0], base[1].eventID], kind: 'attached' }]);
  assert.deepEqual(out.associations, [{ parent: unit(50), members: [unit(1)] }]);
  const removed = run([...base, attach(3, 'DELETE'), scan(4, 'shipping', [unit(50)])]);
  assert.deepEqual([removed.shipped, alerts(removed)], [[], []]);
});

test('a box whose contents nobody recorded is said once, and a product that leaves alone is not', () => {
  const made = make(1, [unit(1)]);
  for (const id of [BOX, CRATE, 'urn:epc:id:grai:9521234.00003.X9', 'https://example.com/totes/7', 'urn:epc:id:ginc:9521234.G7']) {
    const out = run([made, scan(3, 'shipping', [id])]);
    assert.deepEqual([out.counts.shipped, alerts(out)], [0, ['NO_KNOWN_CONTENTS']], id);
  }
  assert.deepEqual(alerts(run([made, scan(3, 'shipping', [unit(1)]), scan(3, 'shipping', [unit(40)])])), []);
  const three = run([made, scan(3, 'shipping', [BOX]), scan(4, 'departing', [BOX]), scan(5, 'shipping', [PALLET])]);
  assert.deepEqual([three.alerts.length, three.alerts[0].count, three.alerts[0].examples.length], [1, 3, 3]);
  // Written into the box a minute after the box had gone.
  const late = run([made, pack(2, 'ADD', BOX, [unit(40)]), scan(3, 'shipping', [BOX]), pack(4, 'ADD', BOX, [unit(1)])]);
  assert.deepEqual([late.counts.shipped, alerts(late)], [0, ['PACKED_AFTER_LEAVING']]);
  // Seen inside, but never recorded as put in.
  const seen = run([made, pack(2, 'ADD', BOX, [unit(40)]), pack(3, 'OBSERVE', BOX, [unit(1)]), scan(4, 'shipping', [BOX])]);
  assert.deepEqual([seen.counts.shipped, alerts(seen)], [0, ['OBSERVED_NOT_PACKED']]);
  for (const before of [[pack(2, 'ADD', CRATE, [unit(40)])], [pack(2, 'ADD', CRATE, [unit(40)]), pack(2, 'DELETE', CRATE)]]) {
    const used = run([made, ...before, pack(3, 'OBSERVE', CRATE, [unit(1)]), make(4, [unit(9)], { inputEPCList: [CRATE] }), scan(5, 'shipping', [unit(9)])]);
    assert.deepEqual([used.counts.shipped, alerts(used)], [0, ['OBSERVED_NOT_PACKED']]);
  }
  // The only record is a gate step of the company's own.
  assert.deepEqual(alerts(run([made, scan(3, 'https://example.com/steps/gate-out', [BOX])])), ['NO_KNOWN_CONTENTS']);
});

test('ordinary work raises no alert, and what it leaves open is a notice', () => {
  const out = run([make(1, [unit(1), unit(2), unit(3)]), pack(2, 'ADD', BOX, [unit(1), unit(2)]), pack(3, 'ADD', PALLET, [BOX]),
    pack(3, 'OBSERVE', PALLET, [BOX]), scan(4, 'loading', [PALLET]), scan(5, 'shipping', [PALLET]), scan(6, 'arriving', [PALLET]),
    pack(7, 'DELETE', PALLET), pack(8, 'DELETE', BOX), scan(9, 'accepting', [unit(1), unit(2)])]);
  assert.deepEqual([out.shipped, out.received, out.alerts, out.reviewRequired], [[unit(1), unit(2)], [unit(1), unit(2)], [], false]);
  assert.deepEqual(notices(out).sort(), ['DELETE_ALL', 'NOT_SEEN_LEAVING', 'OBSERVATION_ONLY']);
  assert.equal(out.notices.find(n => n.reason === 'DELETE_ALL').count, 2);
  assert.deepEqual(out.notLeft, { things: 1, lots: 0, used: 0, ended: 0, examples: [unit(3)] });
  // An emptying of a box with unknown contents matters when the box had moved.
  assert.deepEqual(alerts(run([make(1, [unit(1)]), pack(3, 'DELETE', BOX), scan(4, 'shipping', [unit(1)])])), []);
  assert.deepEqual(alerts(run([make(1, [unit(1)]), scan(2, 'receiving', [BOX]), pack(3, 'DELETE', BOX)])), ['NO_KNOWN_CONTENTS', 'UNMATCHED_DELETE_ALL']);
});

test('records that contradict each other are said, each with its own reason', () => {
  const made = make(1, [unit(1)]), later = { transformationID: 'https://example.com/run/1' }, order = [{ type: 'po', bizTransaction: 'https://example.com/po/1' }];
  const end = event('ObjectEvent', 3, { action: 'DELETE', epcList: [unit(1)], bizStep: 'destroying' });
  const wrong = scan(3, 'shipping', [unit(1)], { errorDeclaration: { declarationTime: '2026-12-01T05:00:00Z', reason: 'incorrect_data' } });
  const cases = {
    OUTPUT_AFTER_SCAN: [scan(1, 'shipping', [unit(1)]), make(3, [unit(1)])],
    LATE_TRANSFORMATION_INPUT: [make(1, [unit(1)], {}, later), scan(2, 'shipping', [unit(1)]), make(3, {}, undefined, later)],
    GONE_BEFORE_SCAN: [made, end, scan(4, 'shipping', [unit(1)])],
    'GONE_BEFORE_SCAN in a box': [made, pack(2, 'ADD', BOX, [unit(1)]), end, scan(4, 'shipping', [BOX])],
    PACKING_CYCLE: [made, pack(2, 'ADD', BOX, [PALLET, unit(1)]), pack(3, 'ADD', PALLET, [BOX]), scan(4, 'shipping', [BOX])],
    'UNMATCHED_DELETE from a box': [made, pack(2, 'ADD', BOX, [unit(2)]), pack(3, 'DELETE', BOX, [unit(1)])],
    'UNMATCHED_DELETE from an order': [made, event('TransactionEvent', 3, { action: 'DELETE', epcList: [unit(1)], bizTransactionList: order })],
    'UNKNOWN_INPUT_CONTENTS of a box in a box': [made, pack(2, 'ADD', PALLET, [BOX]), make(4, [unit(9)], { inputEPCList: [PALLET] })],
    MISSING_ORIGINALS: [made, wrong],
  };
  for (const [name, events] of Object.entries(cases)) assert.deepEqual(alerts(run(events)), [name.split(' ')[0]], name);
  const parents = [made, pack(2, 'ADD', BOX, [unit(1)]), pack(3, 'ADD', PALLET, [unit(1)]), scan(4, 'shipping', [BOX])];
  assert.deepEqual([alerts(run(parents)), notices(run(parents))], [[], ['PACKING_PARENT_CONFLICT']]);
  assert.deepEqual(alerts(run(parents, RAW, { singleParent: true })), ['PACKING_PARENT_CONFLICT']);
  assert.deepEqual(notices(run([made, scan(3, 'receiving', [unit(1)])])), ['NOT_SEEN_LEAVING', 'ARRIVED_WITHOUT_LEAVING']);
  assert.deepEqual(notices(run([made, pack(2, 'ADD', CRATE, [unit(1)]), pack(3, 'DELETE', CRATE, [unit(1)]), scan(4, 'shipping', [CRATE, unit(1)])])), ['EMPTY_CONTAINER_SCANNED']);
  // Asked for a whole item: its lots are other names, and what they reached is not in the answer.
  const item = 'https://id.gs1.org/01/' + OTHER;
  const wide = run([make(1, [unit(1)], { inputQuantityList: [{ epcClass: item, quantity: 5 }] }), make(2, [unit(2)])], item);
  assert.deepEqual([wide.produced, wide.alerts], [[unit(1)], [{ reason: 'CLASS_ROOT_NOT_EXPANDED', count: 1, examples: [RAW] }]]);
});

test('every spelling of one thing is one thing, and only unreadable names near the goods are alerts', () => {
  const urn = n => 'urn:epc:id:sgtin:9521234.054321.' + n, own = n => 'https://brand.example.com/p/01/' + GTIN + '/21/' + n;
  const out = run([make(1, [urn(1), own(2), unit(3)]), scan(3, 'shipping', [own(1), unit(2) + '?linkType=all', urn(3)])], 'urn:epc:class:lgtin:9521000.000000.RAW1');
  assert.deepEqual([out.root, out.shipped, alerts(out)], [RAW, [unit(1), unit(2), unit(3)], []]);
  assert.ok(out.aliases.some(a => a.from === urn(1) && a.to === unit(1)));
  const broken = 'urn:epc:id:sgtin:bad.value.1';
  const near = run([make(1, [unit(1)]), pack(2, 'ADD', BOX, [unit(1), broken])]);
  assert.deepEqual(near.alerts.map(a => [a.reason, a.id]), [['UNRESOLVED_EPC_SCHEME', broken]]);
  const far = run([make(1, [unit(1)]), scan(2, 'inspecting', [broken])]);
  assert.deepEqual([alerts(far), notices(far).includes('UNRESOLVED_EPC_SCHEME')], [[], true]);
});

test('a root that is not in the documents is said, with names that the reader may have meant', () => {
  const lot = (gtin, n) => 'https://id.gs1.org/01/' + gtin + '/10/' + n;
  const out = run([make(1, [unit(1)])], lot(OTHER, 'raw1'));
  assert.deepEqual(out.alerts, [{ reason: 'ROOT_NOT_OBSERVED', candidates: [{ id: RAW, why: 'other letter case' }] }]);
  assert.deepEqual(run([make(1, [unit(1)])], lot(GTIN, 'RAW1')).alerts[0].candidates, [{ id: RAW, why: 'same number, other item' }, { id: unit(1), why: 'same item' }]);
  assert.deepEqual(run([make(1, [unit(1)])], 'https://example.com/none').alerts, [{ reason: 'ROOT_NOT_OBSERVED' }]);
});
